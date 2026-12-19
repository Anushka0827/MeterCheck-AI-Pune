/**
 * @file lib/fare-agent.js
 * @description Agentic fare & cab-dispute investigator for MeterCheck AI (Pune & PCMC).
 * Core Principle: "Gemini reasons. Deterministic software calculates. Verified sources establish the rules."
 *
 * Implements:
 * - Real multi-turn Gemini `generateContent` function calling (`lookup_pune_driving_route`,
 *   `calculate_official_auto_fare`, `evaluate_cab_dispute`) with bounded retries & timeouts.
 * - Deterministic fallback when `GEMINI_API_KEY` is absent and structured numeric context is complete.
 * - Localized RTO / consumer complaint drafting (`en`, `mr`, `hi`) with exact `₹` arithmetic.
 * - Strict PII & secret redaction discipline (never logs queries, locations, plates, or complaint text).
 */

import {
  LANGUAGE_METADATA,
  SUPPORTED_LANGUAGES,
  defaultAppConfig,
} from '../config/app-config.js';
import {
  DEFAULT_TARIFF_CONFIG,
  buildComplaint,
  evaluateRide,
  formatRideDateTime,
} from '../public/js/tariff-engine.js';
import { detectPuneAutoGroundPatterns, evaluateCabDispute } from './cab-dispute-rules.js';
import { fetchWithReliability } from './fetch-with-retry.js';
import { defaultLogger, startTimer } from './logger.js';
import { computeDrivingRoute } from './maps-service.js';

export const SUPPORTED_MODES = Object.freeze(['auto', 'cab']);
const MAX_QUERY_CHARS = 1200;
const MAX_TOOL_TURNS = 3;

export const AGENT_TOOL_DECLARATIONS = Object.freeze([
  {
    name: 'lookup_pune_driving_route',
    description:
      'Look up driving distance in kilometres and estimated duration between two Pune or Pimpri-Chinchwad locations.',
    parameters: {
      type: 'OBJECT',
      properties: {
        origin: {
          type: 'STRING',
          description: 'Pickup landmark, station, or area in Pune / PCMC.',
        },
        destination: {
          type: 'STRING',
          description: 'Drop landmark, station, or area in Pune / PCMC.',
        },
      },
      required: ['origin', 'destination'],
    },
  },
  {
    name: 'calculate_official_auto_fare',
    description:
      'Deterministically calculate the official 1 Sep 2026 Pune & PCMC RTO auto-rickshaw tariff, +10% fair route limit, meter calibration status, and Pune ground patterns. Always call this for auto-rickshaw disputes instead of doing mental math.',
    parameters: {
      type: 'OBJECT',
      properties: {
        distanceKm: {
          type: 'NUMBER',
          description: 'Driving distance in kilometres (> 0).',
        },
        asked: {
          type: 'NUMBER',
          description: 'Fare amount demanded by the auto driver in INR (₹, >= 0).',
        },
        rideDateTime: {
          type: 'STRING',
          description:
            'Optional local ride date-time in ISO format YYYY-MM-DDTHH:mm (e.g. "2026-12-19T23:30").',
        },
        zone: {
          type: 'STRING',
          enum: ['urban', 'rural'],
          description:
            '"urban" inside Pune/PCMC municipal limits (night +25% 00:00–05:00), or "rural" outside municipal limits (night +40% 23:00–05:00).',
        },
        bags: {
          type: 'INTEGER',
          description: 'Number of large luggage pieces (60×40 cm or bigger, ₹3 per piece).',
        },
        meter: {
          type: 'NUMBER',
          nullable: true,
          description: 'Displayed meter reading in INR (₹), or null if not provided.',
        },
      },
      required: ['distanceKm', 'asked'],
    },
  },
  {
    name: 'evaluate_cab_dispute',
    description:
      'Deterministically evaluate an app-cab or local cab fare dispute against the upfront booked fare, extra AC surcharge demands, or off-app cash coercion. Framed as consumer-protection & aggregator booking analysis (never auto RTO meter law).',
    parameters: {
      type: 'OBJECT',
      properties: {
        distanceKm: {
          type: 'NUMBER',
          nullable: true,
          description: 'Optional trip distance in kilometres if known.',
        },
        upfrontAppFare: {
          type: 'NUMBER',
          description: 'Upfront fare shown in the booking app or pre-agreed cab fare in INR (₹, > 0).',
        },
        asked: {
          type: 'NUMBER',
          description: 'Total fare demanded by the cab driver in INR (₹, >= 0).',
        },
        acSurchargeDemanded: {
          type: 'BOOLEAN',
          description: 'True if the driver demanded extra money for AC or refused included AC.',
        },
        offAppDemand: {
          type: 'BOOLEAN',
          description:
            'True if the driver demanded cancelling the app trip, paying off-app, or extra cash above the app bill.',
        },
      },
      required: ['upfrontAppFare', 'asked'],
    },
  },
]);

function createHttpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function parseOptionalNumber(val, fieldName, { min = 0, allowZero = true } = {}) {
  if (val === undefined || val === null || val === '') return null;
  if (typeof val === 'boolean') {
    throw createHttpError(400, `Invalid numeric value for ${fieldName}.`);
  }
  const num = Number(val);
  if (!Number.isFinite(num)) {
    throw createHttpError(400, `Invalid numeric value for ${fieldName}.`);
  }
  if (allowZero ? num < min : num <= min) {
    throw createHttpError(
      400,
      `${fieldName} must be ${allowZero ? `${min} or greater` : `greater than ${min}`}.`,
    );
  }
  return num;
}

function normalizeZone(rawZone) {
  return rawZone === 'rural' ? 'rural' : 'urban';
}

function normalizeConfidence(rawConfidence, fallback = 'high') {
  if (rawConfidence === 'high' || rawConfidence === 'medium' || rawConfidence === 'low') {
    return rawConfidence;
  }
  return fallback;
}

function describeCabViolationsEn(flags = []) {
  const map = {
    unauthorized_ac_surcharge: 'Unauthorized extra AC surcharge demanded',
    off_app_coercion: 'Off-app / extra cash demand beyond booked fare',
    unreceipted_toll: 'Unreceipted toll/parking demand',
    above_booked_fare: 'Demanded amount exceeds +10% booked fare variance',
  };
  return flags.length > 0 ? flags.map((f) => map[f] || f).join('; ') : 'None flagged';
}

function describeCabViolationsMr(flags = []) {
  const map = {
    unauthorized_ac_surcharge: 'एसी (AC) साठी अनधिकृत अतिरिक्त पैशांची मागणी',
    off_app_coercion: 'ॲपबाहेर रोख पैसे / बुकिंगपेक्षा जादा भाड्याची सक्ती',
    unreceipted_toll: 'पावतीशिवाय टोल किंवा पार्किंग शुल्काची मागणी',
    above_booked_fare: 'बुक केलेल्या भाड्यापेक्षा १०% सवलत मर्यादेबाहेर मागणी',
  };
  return flags.length > 0 ? flags.map((f) => map[f] || f).join('; ') : 'कोणताही नियमभंग आढळला नाही';
}

function describeCabViolationsHi(flags = []) {
  const map = {
    unauthorized_ac_surcharge: 'एसी (AC) के लिए अनधिकृत अतिरिक्त शुल्क की मांग',
    off_app_coercion: 'ऐप के बाहर नकद भुगतान / बुकिंग से अधिक किराये का दबाव',
    unreceipted_toll: 'बिना रसीद टोल या पार्किंग शुल्क की मांग',
    above_booked_fare: 'बुक किए गए किराये की +10% सीमा से अधिक मांग',
  };
  return flags.length > 0 ? flags.map((f) => map[f] || f).join('; ') : 'कोई उल्लंघन चिह्नित नहीं';
}

/**
 * Build a ready-to-send Pune RTO / Transport WhatsApp complaint draft in `en`, `mr`, or `hi`
 * using exact deterministic `₹` numbers.
 *
 * @param {object} params
 * @param {object} params.evaluation
 * @param {'auto' | 'cab'} [params.mode='auto']
 * @param {'en' | 'mr' | 'hi'} [params.language='en']
 * @param {string} [params.vehicleNumber='']
 * @param {string} [params.route='']
 * @param {string} [params.rideDateTime='']
 * @param {string} [params.passengerName='']
 * @param {string} [params.passengerMobile='']
 * @returns {{ message: string, whatsappUrl: string }}
 */
export function buildLocalizedRtoComplaint({
  evaluation,
  mode = 'auto',
  language = 'en',
  vehicleNumber = '',
  route = '',
  rideDateTime = '',
  passengerName = '',
  passengerMobile = '',
} = {}) {
  if (!evaluation || typeof evaluation !== 'object') {
    return { message: '', whatsappUrl: '' };
  }

  const resolvedMode = evaluation.mode === 'cab' || mode === 'cab' ? 'cab' : 'auto';
  const resolvedLang = SUPPORTED_LANGUAGES.includes(language) ? language : 'en';
  const whatsappNumber = DEFAULT_TARIFF_CONFIG.rto.whatsappNumber || '918275330101';

  if (resolvedMode === 'auto' && resolvedLang === 'en') {
    const safeEval = {
      distanceKm: evaluation.distanceKm ?? 'N/A',
      zone: evaluation.zone || 'urban',
      nightFactor: evaluation.nightFactor || 1,
      bags: evaluation.bags ?? 0,
      ...evaluation,
      meter: evaluation.meter || {
        provided: false,
        meter: null,
        calibrated: null,
        flags: [],
      },
    };
    return buildComplaint(
      {
        evaluation: safeEval,
        vehicleNumber: String(vehicleNumber || ''),
        route: String(route || ''),
        rideDateTime: String(rideDateTime || ''),
        passengerName: String(passengerName || ''),
        passengerMobile: String(passengerMobile || ''),
      },
      DEFAULT_TARIFF_CONFIG,
    );
  }

  const cleanVehicle = String(vehicleNumber || '').trim();
  const cleanRoute = String(route || '').trim();
  const cleanName = String(passengerName || '').trim();
  const cleanMobile = String(passengerMobile || '').trim();
  const formattedTime = formatRideDateTime(rideDateTime);

  let lines;

  if (resolvedMode === 'cab') {
    const distancePart =
      evaluation.distanceKm !== null && evaluation.distanceKm !== undefined
        ? `${evaluation.distanceKm} km`
        : null;
    const excessAboveBooked = Math.max(0, Number(evaluation.overTariff || 0));
    const flags = Array.isArray(evaluation.flags) ? evaluation.flags : [];

    if (resolvedLang === 'mr') {
      lines = [
        'पुणे आरटीओ / परिवहन तक्रार कक्ष — कॅब (Cab) अतिरिक्त भाडे व नियमभंग तक्रार',
        '',
        `प्रवाशाचे नाव: ${cleanName || '[तुमचे नाव]'}`,
        `मोबाईल क्रमांक: ${cleanMobile || '[तुमचा मोबाईल क्रमांक]'}`,
        `वाहन क्रमांक: ${cleanVehicle || '[वाहन क्र., उदा. MH-12-XX-XXXX]'}`,
        `प्रवास मार्ग: ${cleanRoute || '[पिकअप ते ड्रॉप ठिकाण]'}`,
        `तारीख व वेळ: ${formattedTime}`,
        ...(distancePart ? [`अंतर: ${distancePart}`] : []),
        `बुक केलेले ॲप / निश्चित भाडे: ₹${evaluation.tariffFare} (१०% सवलतीसह कमाल ₹${evaluation.fairLimit})`,
        `चालकाने मागितलेली रक्कम: ₹${evaluation.asked}`,
        `अतिरिक्त मागणी: ₹${excessAboveBooked}`,
        `नोंदवलेला प्रकार: ${describeCabViolationsMr(flags)}`,
        '',
        `तपशील: कॅब चालकाने बुक केलेल्या ₹${evaluation.tariffFare} भाड्याऐवजी ₹${evaluation.asked} ची मागणी केली. (टीप: ही तक्रार ग्राहक संरक्षण व कॅब बुकिंग नियमांनुसार आहे; रिक्षा मीटर दरपत्रक कॅबला लागू नसते.) कृपया योग्य ती कारवाई करावी.`,
        '',
        '[कृपया पाठवण्यापूर्वी वाहन नंबर प्लेट आणि ॲप बुकिंग पावतीचा स्क्रीनशॉट जोडावा.]',
      ];
    } else if (resolvedLang === 'hi') {
      lines = [
        'पुणे आरटीओ / परिवहन शिकायत प्रकोष्ठ — कैब (Cab) अधिक किराया शिकायत',
        '',
        `यात्री का नाम: ${cleanName || '[आपका नाम]'}`,
        `मोबाइल नंबर: ${cleanMobile || '[आपका मोबाइल नंबर]'}`,
        `वाहन नंबर: ${cleanVehicle || '[वाहन नंबर, जैसे MH-12-XX-XXXX]'}`,
        `रूट (मार्ग): ${cleanRoute || '[पिकअप से ड्रॉप स्थान]'}`,
        `तारीख और समय: ${formattedTime}`,
        ...(distancePart ? [`दूरी: ${distancePart}`] : []),
        `बुक किया गया ऐप किराया: ₹${evaluation.tariffFare} (+10% सीमा तक ₹${evaluation.fairLimit})`,
        `ड्राइवर द्वारा मांगी गई राशि: ₹${evaluation.asked}`,
        `अतिरिक्त मांग: ₹${excessAboveBooked}`,
        `प्रमुख उल्लंघन: ${describeCabViolationsHi(flags)}`,
        '',
        `विवरण: कैब ड्राइवर ने बुक किए गए ₹${evaluation.tariffFare} किराये के बजाय ₹${evaluation.asked} की मांग की। (नोट: यह शिकायत उपभोक्ता संरक्षण एवं एग्रीगेटर बुकिंग शर्तों के अंतर्गत है, ऑटो मीटर दरों के अंतर्गत नहीं।) कृपया उचित कार्रवाई करें।`,
        '',
        '[कृपया भेजने से पहले कैब की नंबर प्लेट और ऐप बुकिंग स्क्रीनशॉट संलग्न करें।]',
      ];
    } else {
      lines = [
        'Pune RTO / Transport Helpline — Cab Fare Overcharge & Booking Violation Complaint',
        '',
        `Name: ${cleanName || '[Your Name]'}`,
        `Mobile: ${cleanMobile || '[Your Mobile Number]'}`,
        `Cab Vehicle Number: ${cleanVehicle || '[Vehicle No., e.g. MH-12-XX-XXXX]'}`,
        `Route: ${cleanRoute || '[Pickup to Drop location]'}`,
        `Date & Time: ${formattedTime}`,
        ...(distancePart ? [`Distance: ${distancePart}`] : []),
        `Upfront Booked Fare: ₹${evaluation.tariffFare} (Fair variance limit up to ₹${evaluation.fairLimit})`,
        `Amount Demanded by Driver: ₹${evaluation.asked}`,
        `Excess Above Booked Fare: ₹${excessAboveBooked}`,
        `Reported Issues: ${describeCabViolationsEn(flags)}`,
        '',
        `Description: Cab driver demanded ₹${evaluation.asked} against the upfront booked fare of ₹${evaluation.tariffFare} (${evaluation.verdictLabel}). Note: Submitted as a cab booking / consumer grievance alongside aggregator support (auto-rickshaw meter tariff cards do not govern cabs). Requesting appropriate transport department action.`,
        '',
        '[Please attach a photo of the cab number plate and booking fare screenshot before sending.]',
      ];
    }
  } else if (resolvedLang === 'mr') {
    const zoneLabelMr =
      evaluation.zone === 'rural' ? 'महापालिका हद्दीबाहेर' : 'पुणे / पिंपरी-चिंचवड महापालिका हद्दीत';
    const nightPct = Math.round(((evaluation.nightFactor || 1) - 1) * 100);
    const nightNoteMr = nightPct > 0 ? ` (${nightPct}% रात्रीचा अधिभार लागू)` : '';
    const meterObj = evaluation.meter || { provided: false };
    const meterLineMr = meterObj.provided
      ? `₹${meterObj.meter} (${
          meterObj.calibrated
            ? meterObj.flags?.length
              ? 'मीटर तपासणी आवश्यक / संशयास्पद'
              : 'कॅलिब्रेटेड मीटर'
            : 'जुन्या दराचे / अद्ययावत नसलेले मीटर — २८ फेब्रुवारी २०२७ पर्यंत अधिकृत भाडेपत्रक लागू'
        })`
      : 'नोंदवलेले नाही';
    const diffLineMr =
      evaluation.overFairLimit > 0
        ? `योग्य मर्यादेपेक्षा ₹${evaluation.overFairLimit} जास्त (मूळ आरटीओ दरापेक्षा ₹${evaluation.overTariff} जास्त)`
        : evaluation.overTariff > 0
          ? `मूळ आरटीओ दरापेक्षा ₹${evaluation.overTariff} जास्त (१०% मार्ग सवलतीच्या आत)`
          : '₹0 (अधिकृत दराच्या आत)';

    lines = [
      'पुणे आरटीओ (Pune RTO) — ऑटो-रिक्षा अतिरिक्त भाडे तक्रार',
      '',
      `प्रवाशाचे नाव: ${cleanName || '[तुमचे नाव]'}`,
      `मोबाईल क्रमांक: ${cleanMobile || '[तुमचा मोबाईल क्रमांक]'}`,
      `रिक्षा क्रमांक: ${cleanVehicle || '[वाहन क्र., उदा. MH-12-XX-XXXX]'}`,
      `प्रवास मार्ग: ${cleanRoute || '[पिकअप ते ड्रॉप ठिकाण]'}`,
      `तारीख व वेळ: ${formattedTime}`,
      `अंतर: ${evaluation.distanceKm ?? 'N/A'} किमी | क्षेत्र: ${zoneLabelMr}${nightNoteMr}`,
      `मोठे साहित्य (६०×४० सेमी+): ${evaluation.bags ?? 0}`,
      `पुणे आरटीओ अधिकृत भाडे (१ सप्टेंबर २०२६ दरपत्रक): ₹${evaluation.tariffFare} (१०% मार्ग सवलतीसह ₹${evaluation.fairLimit} पर्यंत योग्य)`,
      `चालकाने मागितलेले भाडे: ₹${evaluation.asked}`,
      `मीटरवरील रक्कम: ${meterLineMr}`,
      `भाड्यातील फरक: ${diffLineMr}`,
      '',
      `तपशील: ${evaluation.distanceKm ?? 'N/A'} किमी प्रवासासाठी अधिकृत पुणे आरटीओ भाडे ₹${evaluation.tariffFare} असताना रिक्षा चालकाने ₹${evaluation.asked} ची मागणी केली. कृपया पुणे आरटीओ नियमांनुसार योग्य ती कारवाई करावी.`,
      '',
      '[कृपया पाठवण्यापूर्वी रिक्षाच्या नंबर प्लेटचा फोटो सोबत जोडावा.]',
    ];
  } else {
    // resolvedLang === 'hi' && resolvedMode === 'auto'
    const zoneLabelHi =
      evaluation.zone === 'rural' ? 'नगर निगम सीमा के बाहर' : 'पुणे / पिंपरी-चिंचवड शहर सीमा के भीतर';
    const nightPct = Math.round(((evaluation.nightFactor || 1) - 1) * 100);
    const nightNoteHi = nightPct > 0 ? ` (${nightPct}% रात्रि अधिभार लागू)` : '';
    const meterObj = evaluation.meter || { provided: false };
    const meterLineHi = meterObj.provided
      ? `₹${meterObj.meter} (${
          meterObj.calibrated
            ? meterObj.flags?.length
              ? 'मीटर रीडिंग संदिग्ध / जांच आवश्यक'
              : 'कैलिब्रेटेड मीटर'
            : 'अकैलिब्रेटेड मीटर — 28 फरवरी 2027 तक आधिकारिक टैरिफ कार्ड लागू'
        })`
      : 'दर्ज नहीं किया गया';
    const diffLineHi =
      evaluation.overFairLimit > 0
        ? `उचित सीमा से ₹${evaluation.overFairLimit} अधिक (मूल आरटीओ दर से ₹${evaluation.overTariff} अधिक)`
        : evaluation.overTariff > 0
          ? `मूल आरटीओ दर से ₹${evaluation.overTariff} अधिक (10% रूट मार्जिन के भीतर)`
          : '₹0 (आधिकारिक दर के भीतर)';

    lines = [
      'पुणे आरटीओ (Pune RTO) — ऑटो-रिक्शा अधिक किराया शिकायत',
      '',
      `यात्री का नाम: ${cleanName || '[आपका नाम]'}`,
      `मोबाइल नंबर: ${cleanMobile || '[आपका मोबाइल नंबर]'}`,
      `ऑटो वाहन नंबर: ${cleanVehicle || '[वाहन नंबर, जैसे MH-12-XX-XXXX]'}`,
      `रूट (मार्ग): ${cleanRoute || '[पिकअप से ड्रॉप स्थान]'}`,
      `तारीख और समय: ${formattedTime}`,
      `दूरी: ${evaluation.distanceKm ?? 'N/A'} किमी | क्षेत्र: ${zoneLabelHi}${nightNoteHi}`,
      `बड़े बैग (60×40 सेमी+): ${evaluation.bags ?? 0}`,
      `पुणे आरटीओ आधिकारिक किराया (1 सितंबर 2026 दर): ₹${evaluation.tariffFare} (10% रूट छूट सहित ₹${evaluation.fairLimit} तक उचित)`,
      `ड्राइवर द्वारा मांगा गया किराया: ₹${evaluation.asked}`,
      `मीटर रीडिंग: ${meterLineHi}`,
      `किराये में अंतर: ${diffLineHi}`,
      '',
      `विवरण: ${evaluation.distanceKm ?? 'N/A'} किमी यात्रा के लिए पुणे आरटीओ का आधिकारिक किराया ₹${evaluation.tariffFare} होने पर भी ऑटो ड्राइवर ने ₹${evaluation.asked} की मांग की। कृपया पुणे आरटीओ नियमों के तहत कार्रवाई करें।`,
      '',
      '[कृपया भेजने से पहले ऑटो-रिक्शा की नंबर प्लेट की फोटो संलग्न करें।]',
    ];
  }

  const message = lines.join('\n');
  const whatsappUrl = `https://wa.me/${whatsappNumber}?text=${encodeURIComponent(message)}`;
  return { message, whatsappUrl };
}

function classifyDiscrepancy({ mode, evaluation, groundPatterns = [], routeProvider = null }) {
  if (!evaluation) {
    return {
      classification: 'insufficient_trip_parameters',
      confidence: 'low',
      uncertaintyNote:
        'Exact fare comparison requires trip distance (or pickup/drop) and demanded amount for autos, or booked app fare and demanded amount for cabs.',
    };
  }

  if (mode === 'cab') {
    const flags = evaluation.flags || [];
    let classification = 'within_booked_cab_fare';
    if (flags.includes('unauthorized_ac_surcharge')) {
      classification = 'unauthorized_ac_surcharge';
    } else if (flags.includes('off_app_coercion')) {
      classification = 'off_app_fare_coercion';
    } else if (evaluation.verdictCode === 'overcharge') {
      classification = 'above_booked_cab_fare';
    } else if (evaluation.verdictCode === 'minor_variance') {
      classification = 'minor_cab_fare_variance';
    }

    return {
      classification,
      confidence: 'high',
      uncertaintyNote:
        'Cab analysis compares the driver demand against your upfront booked fare (+10% traffic/waiting buffer) under consumer & aggregator norms; Pune RTO auto-rickshaw meter rates do not govern cabs.',
    };
  }

  const hasHalfReturn = groundPatterns.some((p) => p.code === 'daytime_half_return');
  const hasPrematureNight = groundPatterns.some((p) => p.code === 'premature_urban_night');
  const isUnrecalibrated = evaluation.meter?.status === 'unrecalibrated';
  const hasFastMeter = evaluation.meter?.flags?.some((f) => f.code === 'fast_meter');

  let classification = 'within_official_tariff';
  if (evaluation.verdictCode === 'overcharge') {
    if (isUnrecalibrated) {
      classification = 'overcharge_unrecalibrated_meter';
    } else if (hasHalfReturn) {
      classification = 'overcharge_daytime_half_return';
    } else if (hasPrematureNight) {
      classification = 'overcharge_premature_urban_night';
    } else if (hasFastMeter) {
      classification = 'overcharge_suspected_fast_meter';
    } else {
      classification = 'auto_fare_overcharge';
    }
  } else if (evaluation.verdictCode === 'above_tariff') {
    classification = 'minor_route_or_waiting_variance';
  } else if (isUnrecalibrated) {
    classification = 'within_tariff_unrecalibrated_meter';
  }

  const routeSourceText = routeProvider
    ? `Driving distance (${evaluation.distanceKm} km) grounded via ${routeProvider}; +10% route margin applied.`
    : 'Distance relies on shortest driving route / user input; +10% route margin is a practical traffic detour allowance, not statutory law.';

  return {
    classification,
    confidence: 'high',
    uncertaintyNote: routeSourceText,
  };
}

function buildLocalizedCitations({ mode, language, evaluation, groundPatterns = [] }) {
  if (mode === 'cab') {
    if (language === 'mr') {
      return [
        {
          title: 'कॅब ॲग्रीगेटर बुकिंग व ग्राहक संरक्षण तत्त्वे',
          detail:
            'ॲप-आधारित किंवा प्री-बुक केलेल्या एसी कॅबसाठी बुकिंगवेळी दाखवलेले भाडे लागू राहते; रिक्षा मीटर दरपत्रक कॅबला लागू नसते आणि एसीसाठी वेगळे पैसे मागता येत नाहीत.',
        },
        {
          title: 'पुणे आरटीओ व परिवहन तक्रार कक्ष (8275330101)',
          detail:
            'ॲप सपोर्टसोबतच फसवणूक किंवा जबरदस्तीच्या भाडे मागणीबाबत वाहन क्रमांकासह पुणे आरटीओ WhatsApp हेल्पलाईनवर तक्रार नोंदवता येते.',
        },
      ];
    }
    if (language === 'hi') {
      return [
        {
          title: 'कैब एग्रीगेटर बुकिंग एवं उपभोक्ता संरक्षण दिशानिर्देश',
          detail:
            'ऐप-आधारित या प्री-बुक एसी कैब में बुकिंग के समय दिखाया गया किराया लागू होता है; ऑटो-रिक्शा मीटर टैरिफ कार्ड कैब पर लागू नहीं होता और एसी के लिए अलग शुल्क नहीं मांगा जा सकता।',
        },
        {
          title: 'पुणे आरटीओ एवं परिवहन हेल्पलाइन (8275330101)',
          detail:
            'ऐप शिकायत के साथ-साथ वाहन नंबर और बुकिंग स्क्रीनशॉट के साथ पुणे आरटीओ WhatsApp हेल्पलाइन पर शिकायत दर्ज की जा सकती है।',
        },
      ];
    }
    return [
      {
        title: 'Aggregator Upfront Fare & Consumer Protection Guidance',
        detail:
          'App-based and pre-booked cabs follow upfront booked fare terms (not Pune RTO auto-rickshaw meter cards). Extra off-app cash or separate AC surcharges on AC bookings violate aggregator booking terms.',
      },
      {
        title: 'Pune RTO & Transport Grievance Helpline (8275330101)',
        detail:
          'Keep your booking screenshot and vehicle registration number to report coercive overcharging to both your cab app and Pune RTO.',
      },
    ];
  }

  const isUnrecalibrated = evaluation?.meter?.status === 'unrecalibrated';
  const hasPrematureNight = groundPatterns.some((p) => p.code === 'premature_urban_night');
  const hasHalfReturn = groundPatterns.some((p) => p.code === 'daytime_half_return');

  if (language === 'mr') {
    const list = [
      {
        title: 'पुणे व पिंपरी-चिंचवड आरटीओ रिक्षा दरपत्रक (१ सप्टेंबर २०२६ पासून लागू)',
        detail:
          'पहिले १.५ किमी ₹30 + पुढील प्रत्येक किमी ₹20; महापालिका हद्दीत रात्रीचा +२५% अधिभार फक्त ००:०० ते ०५:०० दरम्यान लागू (हद्दीबाहेर २३:०० ते ०५:०० दरम्यान +४०%).',
      },
    ];
    if (isUnrecalibrated) {
      list.push({
        title: 'अद्ययावत नसलेल्या मीटरसाठी अधिकृत भाडेपत्रक नियम',
        detail:
          'मीटर अद्याप नवीन दराने कॅलिब्रेट झाले नसल्यास २८ फेब्रुवारी २०२७ पर्यंत अधिकृत आरटीओ दरपत्रकानुसार भाडे आकारणे ग्राह्य आहे.',
      });
    }
    if (hasHalfReturn || hasPrematureNight) {
      list.push({
        title: 'पुणे आरटीओ नियम — दिवसा दीडपट व रात्रीच्या वेळेची मर्यादा',
        detail:
          'महापालिका हद्दीत दिवसा दीडपट (1.5×) भाडे मागणे बेकायदेशीर आहे आणि रात्री १२ पूर्वी शहरी रात्रीचा अधिभार लागू होत नाही.',
      });
    }
    return list;
  }

  if (language === 'hi') {
    const list = [
      {
        title: 'पुणे एवं पिंपरी-चिंचवड आरटीओ ऑटो टैरिफ (1 सितंबर 2026 से लागू)',
        detail:
          'पहले 1.5 किमी ₹30 + अतिरिक्त प्रति किमी ₹20; शहर सीमा में +25% रात्रि अधिभार केवल 00:00–05:00 बजे लागू होता है (सीमा बाहर 23:00–05:00 बजे +40%)।',
      },
    ];
    if (isUnrecalibrated) {
      list.push({
        title: 'अकैलिब्रेटेड मीटर हेतु अस्थायी टैरिफ कार्ड नियम',
        detail:
          'यदि मीटर अभी नए दर पर री-कैलिब्रेट नहीं हुआ है, तो 28 फरवरी 2027 तक आधिकारिक टैरिफ कार्ड मान्य है।',
      });
    }
    if (hasHalfReturn || hasPrematureNight) {
      list.push({
        title: 'पुणे आरटीओ नियम — दिन में 1.5× (हाफ-रिटर्न) और रात्रि समय सीमा',
        detail:
          'शहर सीमा में दिन के समय 1.5× किराया मांगना अमान्य है और रात 12 बजे से पहले शहरी रात्रि शुल्क लागू नहीं होता।',
      });
    }
    return list;
  }

  const list = [
    {
      title: 'Pune & PCMC RTO Auto Tariff (Effective 1 Sep 2026)',
      detail:
        '₹30 first 1.5 km + ₹20/km extra; urban night +25% applies 00:00–05:00 only (outside municipal limits: +40% from 23:00–05:00); ₹3 per large bag (60×40 cm+).',
    },
  ];
  if (isUnrecalibrated) {
    list.push({
      title: 'Unrecalibrated Meter Transition Rule (Valid until 28 Feb 2027)',
      detail:
        'When a meter still displays pre-revision rates, the official 1 Sep 2026 Pune RTO tariff card governs until recalibration (window open until 28 Feb 2027).',
    });
  }
  if (hasHalfReturn || hasPrematureNight) {
    list.push({
      title: 'Pune RTO Commuter Protection — Daytime Half-Return & Urban Midnight Cutoff',
      detail:
        'Daytime 1.5× ("half-return / दीडपट") demands are unauthorized inside city limits, and urban night surcharge begins strictly at 00:00 midnight, not 11:00 pm.',
    });
  }
  return list;
}

function buildLocalizedSummaryAndActions({
  mode,
  language,
  evaluation,
  groundPatterns = [],
}) {
  if (!evaluation) {
    if (language === 'mr') {
      return {
        summary:
          'अचूक भाडे पडताळणीसाठी कृपया प्रवासाचे अंतर (किंवा पिकअप आणि ड्रॉप ठिकाण) आणि चालकाने मागितलेली रक्कम नमूद करा.',
        recommendedActions: [
          'पिकअप आणि ड्रॉप ठिकाण किंवा अंतर (किमी) आणि चालकाने मागितलेले भाडे प्रविष्ट करा.',
        ],
      };
    }
    if (language === 'hi') {
      return {
        summary:
          'सटीक किराया जांच के लिए कृपया यात्रा की दूरी (या पिकअप और ड्रॉप स्थान) और ड्राइवर द्वारा मांगी गई राशि दर्ज करें।',
        recommendedActions: [
          'पिकअप/ड्रॉप स्थान या दूरी (किमी) और मांगा गया किराया दर्ज करें।',
        ],
      };
    }
    return {
      summary:
        'Please share the trip distance (or pickup and drop locations) and the fare demanded so MeterCheck AI can run the official deterministic check.',
      recommendedActions: [
        'Enter pickup & drop locations (or distance in km) along with the amount asked by the driver.',
      ],
    };
  }

  if (mode === 'cab') {
    const flags = evaluation.flags || [];
    const hasAc = flags.includes('unauthorized_ac_surcharge');
    const hasOffApp = flags.includes('off_app_coercion');
    const excess = Math.max(0, evaluation.overTariff);

    if (language === 'mr') {
      const summary =
        evaluation.verdictCode === 'within_booking'
          ? `तुमचे बुक केलेले कॅब भाडे ₹${evaluation.tariffFare} आहे आणि चालकाने मागितलेले ₹${evaluation.asked} हे सामान्य मर्यादेत आहे. (टीप: कॅबसाठी ॲप बुकिंग नियम लागू होतात, रिक्षा मीटर कायदा नाही.)`
          : `बुक केलेले कॅब भाडे ₹${evaluation.tariffFare} (१०% सवलतीसह ₹${evaluation.fairLimit}) असताना ₹${evaluation.asked} मागणे हे ₹${excess} जादा आहे.${hasAc ? ' एसीसाठी अतिरिक्त पैसे मागणे अयोग्य आहे.' : ''}${hasOffApp ? ' ॲपबाहेर जादा पैशांची मागणी नियमबाह्य आहे.' : ''}`;
      const actions = [
        `कॅब ॲपमधील अधिकृत बिल ₹${evaluation.tariffFare} दाखवा आणि ॲपद्वारेच पेमेंट करा (पावतीशिवाय अतिरिक्त पैसे देऊ नका).`,
        'चालकाने एसीसाठी वेगळे पैसे किंवा ॲपबाहेर रोख रक्कम मागितल्यास बुकिंग स्क्रीनशॉट व वाहन क्रमांकासह ॲप सपोर्ट आणि पुणे आरटीओ WhatsApp (8275330101) वर तक्रार करा.',
      ];
      return { summary, recommendedActions: actions };
    }

    if (language === 'hi') {
      const summary =
        evaluation.verdictCode === 'within_booking'
          ? `आपका बुक किया गया कैब किराया ₹${evaluation.tariffFare} है और मांगी गई राशि ₹${evaluation.asked} उचित बुकिंग सीमा में है। (नोट: कैब पर एग्रीगेटर बुकिंग नियम लागू होते हैं, ऑटो मीटर दरें नहीं।)`
          : `बुक किए गए कैब किराये ₹${evaluation.tariffFare} (+10% सीमा ₹${evaluation.fairLimit}) के मुकाबले ₹${evaluation.asked} मांगना ₹${excess} अधिक है।${hasAc ? ' एसी के लिए अलग शुल्क मांगना अनुचित है।' : ''}${hasOffApp ? ' ऐप के बाहर अतिरिक्त भुगतान का दबाव गलत है।' : ''}`;
      const actions = [
        `ऐप में दिखाया गया ₹${evaluation.tariffFare} किराया दिखाएं और केवल आधिकारिक ऐप बिल या रसीद वाले टोल का ही भुगतान करें।`,
        'यदि ड्राइवर अतिरिक्त एसी शुल्क या ऑफ-ऐप नकद पर अड़ा रहे, तो वाहन नंबर और स्क्रीनशॉट के साथ ऐप सपोर्ट एवं पुणे आरटीओ WhatsApp (8275330101) पर शिकायत भेजें।',
      ];
      return { summary, recommendedActions: actions };
    }

    const summary =
      evaluation.verdictCode === 'within_booking'
        ? `Against your upfront booked cab fare of ₹${evaluation.tariffFare}, asking ₹${evaluation.asked} is within normal booking tolerance. (Consumer & aggregator booking check; auto-rickshaw RTO meter tariffs do not apply to cabs.)`
        : `Against your upfront booked cab fare of ₹${evaluation.tariffFare} (fair variance limit ₹${evaluation.fairLimit}), demanding ₹${evaluation.asked} is ₹${excess} above the booked fare (${evaluation.verdictLabel}).${hasAc ? ' Extra AC surcharge demands on an AC cab booking are unauthorized.' : ''}${hasOffApp ? ' Off-app cash coercion violates aggregator terms.' : ''}`;
    const actions = [
      `Pay via the official app invoice (booked at ₹${evaluation.tariffFare}) and request official receipts for any legitimate toll or parking charges.`,
      'Report unauthorized AC surcharge or off-app cash demands in your ride-hailing app and optionally forward the pre-filled grievance to Pune RTO WhatsApp (8275330101).',
    ];
    return { summary, recommendedActions: actions };
  }

  // Auto mode
  const hasHalfReturn = groundPatterns.some((p) => p.code === 'daytime_half_return');
  const hasPrematureNight = groundPatterns.some((p) => p.code === 'premature_urban_night');
  const isUnrecalibrated = evaluation.meter?.status === 'unrecalibrated';
  const nightActive = evaluation.nightFactor > 1;
  const nightPct = Math.round((evaluation.nightFactor - 1) * 100);

  if (language === 'mr') {
    const patternNote = hasPrematureNight
      ? ' रात्री १२ वाजेपूर्वी शहरात रात्रीचा २५% अधिभार लागू होत नाही.'
      : hasHalfReturn
        ? ' दिवसा दीडपट (1.5×) भाडे मागणे पुणे आरटीओ नियमांविरुद्ध आहे.'
        : nightActive
          ? ` (${nightPct}% रात्रीचा अधिभार समाविष्ट.)`
          : '';
    const meterNote = isUnrecalibrated
      ? ` मीटर (₹${evaluation.meter.meter}) अद्याप जुन्या दरावर असल्याने २८ फेब्रुवारी २०२७ पर्यंत अधिकृत दरपत्रक लागू राहते.`
      : '';
    const summary =
      evaluation.verdictCode === 'within_tariff'
        ? `${evaluation.distanceKm} किमी प्रवासासाठी अधिकृत पुणे आरटीओ भाडे ₹${evaluation.tariffFare} (१०% मार्ग सवलतीसह ₹${evaluation.fairLimit} पर्यंत योग्य) आहे. चालकाने मागितलेले ₹${evaluation.asked} योग्य मर्यादेत आहे.${patternNote}${meterNote}`
        : `${evaluation.distanceKm} किमी प्रवासासाठी अधिकृत पुणे आरटीओ भाडे ₹${evaluation.tariffFare} (१०% मार्ग सवलतीसह ₹${evaluation.fairLimit} पर्यंत योग्य) आहे. ₹${evaluation.asked} मागणे हे योग्य मर्यादेपेक्षा ₹${evaluation.overFairLimit} जादा आहे.${patternNote}${meterNote}`;

    const actions =
      evaluation.verdictCode === 'within_tariff'
        ? [
            `अधिकृत १ सप्टेंबर २०२६ पुणे आरटीओ दरपत्रकानुसार ₹${evaluation.asked} (योग्य मर्यादा ₹${evaluation.fairLimit}) अदा करा.`,
          ]
        : [
            `१ सप्टेंबर २०२६ पुणे आरटीओ दरपत्रकानुसार अधिकृत भाडे ₹${evaluation.tariffFare} (१०% सवलतीसह कमाल ₹${evaluation.fairLimit}) दाखवा.`,
            `चालकाने ₹${evaluation.asked} साठी आग्रह धरल्यास वाहन क्रमांक सुरक्षितपणे नोंदवा आणि खालील तयार पुणे आरटीओ WhatsApp तक्रार (8275330101) पाठवा.`,
          ];
    return { summary, recommendedActions: actions };
  }

  if (language === 'hi') {
    const patternNote = hasPrematureNight
      ? ' शहर सीमा में रात 12 बजे से पहले +25% रात्रि शुल्क लागू नहीं होता।'
      : hasHalfReturn
        ? ' दिन के समय 1.5× (हाफ-रिटर्न) किराया मांगना पुणे आरटीओ नियमों के विरुद्ध है।'
        : nightActive
          ? ` (+${nightPct}% रात्रि अधिभार शामिल।)`
          : '';
    const meterNote = isUnrecalibrated
      ? ` मीटर (₹${evaluation.meter.meter}) अकैलिब्रेटेड होने से 28 फरवरी 2027 तक आधिकारिक टैरिफ कार्ड लागू है।`
      : '';
    const summary =
      evaluation.verdictCode === 'within_tariff'
        ? `${evaluation.distanceKm} किमी यात्रा के लिए आधिकारिक पुणे आरटीओ किराया ₹${evaluation.tariffFare} (10% रूट मार्जिन सहित ₹${evaluation.fairLimit} तक उचित) है। मांगी गई राशि ₹${evaluation.asked} उचित सीमा में है।${patternNote}${meterNote}`
        : `${evaluation.distanceKm} किमी यात्रा के लिए आधिकारिक पुणे आरटीओ किराया ₹${evaluation.tariffFare} (10% रूट मार्जिन सहित ₹${evaluation.fairLimit} तक उचित) है। ₹${evaluation.asked} मांगना उचित सीमा से ₹${evaluation.overFairLimit} अधिक है।${patternNote}${meterNote}`;

    const actions =
      evaluation.verdictCode === 'within_tariff'
        ? [
            `1 सितंबर 2026 पुणे आरटीओ दर के अनुसार ₹${evaluation.asked} (उचित सीमा ₹${evaluation.fairLimit}) का भुगतान करें।`,
          ]
        : [
            `ड्राइवर को 1 सितंबर 2026 पुणे आरटीओ टैरिफ कार्ड दिखाएं: आधिकारिक किराया ₹${evaluation.tariffFare} (उचित सीमा ₹${evaluation.fairLimit})।`,
            `यदि ड्राइवर ₹${evaluation.asked} पर अड़ा रहे, तो सुरक्षित रूप से वाहन नंबर नोट करें और नीचे तैयार पुणे आरटीओ WhatsApp शिकायत (8275330101) भेजें।`,
          ];
    return { summary, recommendedActions: actions };
  }

  // English ('en')
  const patternNote = hasPrematureNight
    ? ' Inside city limits, no urban night surcharge applies at 11:00–11:59 pm (+25% starts strictly at 00:00 midnight).'
    : hasHalfReturn
      ? ' Daytime 1.5× ("half-return / दीडपट") demands are unauthorized under Pune RTO rules.'
      : nightActive
        ? ` (+${nightPct}% night surcharge included.)`
        : '';
  const meterNote = isUnrecalibrated
    ? ` Meter reading (₹${evaluation.meter.meter}) appears unrecalibrated; official tariff card applies until 28 Feb 2027.`
    : '';
  const summary =
    evaluation.verdictCode === 'within_tariff'
      ? `For a ${evaluation.distanceKm} km ${evaluation.zone} trip, the official Pune RTO tariff is ₹${evaluation.tariffFare} (fair up to ₹${evaluation.fairLimit}). Asking ₹${evaluation.asked} is within the fair limit.${patternNote}${meterNote}`
      : `For a ${evaluation.distanceKm} km ${evaluation.zone} trip, the official Pune RTO tariff is ₹${evaluation.tariffFare} (fair up to ₹${evaluation.fairLimit}). Asking ₹${evaluation.asked} is ₹${evaluation.overFairLimit} above the fair limit (${evaluation.verdictLabel}).${patternNote}${meterNote}`;

  const actions =
    evaluation.verdictCode === 'within_tariff'
      ? [
          isUnrecalibrated
            ? `Pay according to the official 1 Sep 2026 tariff card (₹${evaluation.tariffFare}, fair up to ₹${evaluation.fairLimit}) since the meter (₹${evaluation.meter.meter}) is not yet recalibrated.`
            : `₹${evaluation.asked} aligns with the official Pune RTO tariff (₹${evaluation.tariffFare}, fair up to ₹${evaluation.fairLimit}).`,
        ]
      : [
          isUnrecalibrated
            ? `Pay according to the official 1 Sep 2026 tariff card (₹${evaluation.tariffFare}, fair up to ₹${evaluation.fairLimit}) since the meter (₹${evaluation.meter.meter}) appears unrecalibrated.`
            : `Show the official 1 Sep 2026 Pune RTO calculation: ₹${evaluation.tariffFare} base tariff (fair up to ₹${evaluation.fairLimit} with +10% route allowance).`,
          `If the driver insists on ₹${evaluation.asked}, record the vehicle plate safely and submit the pre-filled Pune RTO WhatsApp complaint (8275330101).`,
        ];

  return { summary, recommendedActions: actions };
}

function buildSystemInstruction(language, mode) {
  const langMeta = LANGUAGE_METADATA[language] || LANGUAGE_METADATA.en;
  return [
    'You are MeterCheck AI, the official-tariff-grounded commuter assistant for Pune & Pimpri-Chinchwad (PCMC).',
    'Core Principle: "Gemini reasons. Deterministic software calculates. Verified sources establish the rules."',
    'STRICT RULES:',
    '1. NEVER do mental arithmetic for official fares, percentages, or surcharges. ALWAYS invoke the deterministic tools.',
    '2. If pickup (origin) and drop (destination) places are mentioned without distanceKm, call `lookup_pune_driving_route` first.',
    '3. For mode="auto", call `calculate_official_auto_fare` as soon as `distanceKm` and `asked` are available.',
    '4. For mode="cab", call `evaluate_cab_dispute` as soon as `upfrontAppFare` and `asked` are available. NEVER invent auto-rickshaw RTO meter laws for cabs — frame cab checks strictly as consumer-protection & aggregator upfront-booking analysis.',
    '5. Verified Pune & PCMC Auto Rules (effective 1 Sep 2026): ₹30 first 1.5 km + ₹20/km extra; urban +25% night surcharge applies ONLY 00:00–05:00 (not 11:00 pm!); outside municipal limits +40% applies 23:00–05:00; large luggage ₹3/bag; unrecalibrated meters use official tariff card until 28 Feb 2027; daytime 1.5x ("half-return / दीडपट") demands are unauthorized.',
    `6. Write all human-facing fields (\`summary\`, \`citations\`, \`recommendedActions\`, \`discrepancy.uncertaintyNote\`) in ${langMeta.label} (${langMeta.nativeLabel}, code "${language}"), keeping exact ₹ numbers (e.g., ₹124) from the deterministic tool output.`,
    `7. Current mode is "${mode}". Once tool calls complete, respond ONLY with a valid JSON object (no markdown fences) matching:`,
    '{"summary":"...","extractedParams":{"origin":"","destination":"","distanceKm":null,"asked":null,"meter":null,"upfrontAppFare":null,"acSurchargeDemanded":false,"offAppDemand":false,"zone":"urban","bags":0,"rideDateTime":"","vehicleNumber":""},"discrepancy":{"classification":"...","confidence":"high","uncertaintyNote":"..."},"citations":[{"title":"...","detail":"..."}],"recommendedActions":["..."]}',
  ].join('\n');
}

function buildUserPrompt({ query, mode, language, context }) {
  const safeContextSnapshot = {
    mode,
    language,
    origin: String(context.origin || ''),
    destination: String(context.destination || ''),
    distanceKm: context.distanceKm ?? null,
    asked: context.asked ?? null,
    meter: context.meter ?? null,
    upfrontAppFare: context.upfrontAppFare ?? null,
    acSurchargeDemanded: Boolean(context.acSurchargeDemanded),
    offAppDemand: Boolean(context.offAppDemand),
    unreceiptedToll: Boolean(context.unreceiptedToll),
    rideDateTime: String(context.rideDateTime || ''),
    zone: normalizeZone(context.zone),
    bags: Number(context.bags || 0),
    hasVehicleNumber: Boolean(String(context.vehicleNumber || '').trim()),
  };

  return [
    query ? `Passenger query: ${query}` : 'Passenger submitted structured ride details for verification.',
    `Structured form context JSON: ${JSON.stringify(safeContextSnapshot)}`,
  ].join('\n\n');
}

function parseModelJsonOrText(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    return null;
  }
  const trimmed = rawText.trim();
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  try {
    const parsed = JSON.parse(unfenced);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    // Try extracting the outermost JSON object if surrounded by prose
    const firstBrace = unfenced.indexOf('{');
    const lastBrace = unfenced.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      try {
        const subParsed = JSON.parse(unfenced.slice(firstBrace, lastBrace + 1));
        if (subParsed && typeof subParsed === 'object' && !Array.isArray(subParsed)) {
          return subParsed;
        }
      } catch {
        // Fall back to treating rawText as plain-text summary
      }
    }
  }

  return { summary: trimmed };
}

function formatAutoEvaluationPayload(evalResult, groundPatterns = []) {
  return {
    distanceKm: evalResult.distanceKm,
    fairDistanceKm: evalResult.fairDistanceKm,
    zone: evalResult.zone,
    hour: evalResult.hour,
    nightFactor: evalResult.nightFactor,
    bags: evalResult.bags,
    tariffFare: evalResult.tariffFare,
    fairLimit: evalResult.fairLimit,
    withinMax: evalResult.withinMax,
    aboveMax: evalResult.aboveMax,
    asked: evalResult.asked,
    verdictCode: evalResult.verdictCode,
    verdictLabel: evalResult.verdictLabel,
    verdictTone: evalResult.verdictTone,
    overFairLimit: evalResult.overFairLimit,
    overTariff: evalResult.overTariff,
    meter: evalResult.meter,
    ...(groundPatterns.length > 0 ? { patterns: groundPatterns } : {}),
  };
}

/**
 * Investigate an auto-rickshaw or cab fare dispute via Gemini tool calling
 * over deterministic Pune RTO & cab-dispute rules, or via deterministic fallback
 * when `apiKey` is absent and structured numeric inputs are complete.
 *
 * @param {object} [params]
 * @param {string} [params.query='']
 * @param {'en' | 'mr' | 'hi'} [params.language='en']
 * @param {'auto' | 'cab'} [params.mode='auto']
 * @param {Record<string, unknown>} [params.context={}]
 * @param {string} [params.apiKey='']
 * @param {string} [params.mapsApiKey='']
 * @param {string} [params.model]
 * @param {typeof fetch} [params.fetchFn=fetch]
 * @param {number} [params.timeoutMs]
 * @param {number} [params.maxRetries]
 * @param {number} [params.baseDelayMs]
 * @param {ReturnType<import('./logger.js').createLogger>} [params.logger]
 */
export async function investigateFareDispute({
  query = '',
  language = 'en',
  mode = 'auto',
  context = {},
  apiKey = '',
  mapsApiKey = '',
  model = defaultAppConfig.gemini.agentModel,
  fetchFn = fetch,
  timeoutMs = defaultAppConfig.timeouts.geminiAgentMs,
  maxRetries = defaultAppConfig.retries.maxRetries,
  baseDelayMs = defaultAppConfig.retries.baseDelayMs,
  logger = defaultLogger,
} = {}) {
  const totalTimer = startTimer();

  const normalizedLang =
    language === undefined || language === null
      ? 'en'
      : typeof language === 'string'
        ? language.trim().toLowerCase()
        : '';
  if (!SUPPORTED_LANGUAGES.includes(normalizedLang)) {
    throw createHttpError(
      400,
      `Unsupported language "${String(language)}". Supported languages: en, mr, hi.`,
    );
  }

  const normalizedMode =
    mode === undefined || mode === null
      ? 'auto'
      : typeof mode === 'string'
        ? mode.trim().toLowerCase()
        : '';
  if (!SUPPORTED_MODES.includes(normalizedMode)) {
    throw createHttpError(400, `Unsupported mode "${String(mode)}". Supported modes: auto, cab.`);
  }

  if (context !== undefined && context !== null && (typeof context !== 'object' || Array.isArray(context))) {
    throw createHttpError(400, '`context` must be a JSON object.');
  }
  const safeContext = context && typeof context === 'object' ? context : {};

  if (query !== undefined && query !== null && typeof query !== 'string') {
    throw createHttpError(400, '`query` must be a string.');
  }
  const cleanQuery = String(query || '').trim();
  if (cleanQuery.length > MAX_QUERY_CHARS) {
    throw createHttpError(400, `\`query\` must not exceed ${MAX_QUERY_CHARS} characters.`);
  }

  // Validate optional numeric fields in context
  const rawDistance = safeContext.distanceKm;
  const ctxDistanceKm =
    normalizedMode === 'cab' && (rawDistance === 0 || rawDistance === '0')
      ? null
      : parseOptionalNumber(rawDistance, 'context.distanceKm', {
          min: 0,
          allowZero: normalizedMode === 'cab',
        });
  const ctxAsked = parseOptionalNumber(safeContext.asked, 'context.asked', {
    min: 0,
    allowZero: true,
  });
  const ctxMeter = parseOptionalNumber(safeContext.meter, 'context.meter', {
    min: 0,
    allowZero: true,
  });
  const ctxUpfrontFare = parseOptionalNumber(
    safeContext.upfrontAppFare,
    'context.upfrontAppFare',
    { min: 0, allowZero: true },
  );
  const ctxBags =
    parseOptionalNumber(safeContext.bags, 'context.bags', { min: 0, allowZero: true }) ?? 0;
  const ctxZone = normalizeZone(safeContext.zone);
  const ctxRideDateTime =
    typeof safeContext.rideDateTime === 'string' ? safeContext.rideDateTime.trim() : '';
  const ctxOrigin = typeof safeContext.origin === 'string' ? safeContext.origin.trim() : '';
  const ctxDestination =
    typeof safeContext.destination === 'string' ? safeContext.destination.trim() : '';
  const ctxVehicleNumber =
    typeof safeContext.vehicleNumber === 'string' ? safeContext.vehicleNumber.trim() : '';
  const ctxPassengerName =
    typeof safeContext.passengerName === 'string' ? safeContext.passengerName.trim() : '';
  const ctxPassengerMobile =
    typeof safeContext.passengerMobile === 'string' ? safeContext.passengerMobile.trim() : '';
  const ctxAcSurcharge = Boolean(safeContext.acSurchargeDemanded);
  const ctxOffAppDemand = Boolean(safeContext.offAppDemand);
  const ctxUnreceiptedToll = Boolean(safeContext.unreceiptedToll);

  const hasCompleteAutoNumeric =
    ctxDistanceKm !== null && ctxDistanceKm > 0 && ctxAsked !== null && ctxAsked >= 0;
  const hasCompleteCabNumeric =
    ctxUpfrontFare !== null && ctxUpfrontFare > 0 && ctxAsked !== null && ctxAsked >= 0;
  const hasCompleteNumericContext =
    normalizedMode === 'cab' ? hasCompleteCabNumeric : hasCompleteAutoNumeric;

  if (!cleanQuery && !hasCompleteNumericContext) {
    throw createHttpError(
      400,
      normalizedMode === 'cab'
        ? 'Provide a query or complete cab context (`upfrontAppFare` > 0 and `asked` >= 0).'
        : 'Provide a query or complete auto context (`distanceKm` > 0 and `asked` >= 0).',
    );
  }

  const cleanApiKey = String(apiKey || '').trim();

  // Deterministic fallback when GEMINI_API_KEY is absent
  if (!cleanApiKey) {
    if (!hasCompleteNumericContext) {
      throw createHttpError(503, 'Server GEMINI_API_KEY is not configured.');
    }

    const toolTimer = startTimer();
    let evaluation;
    let groundPatterns = [];

    if (normalizedMode === 'cab') {
      evaluation = evaluateCabDispute({
        distanceKm: ctxDistanceKm,
        upfrontAppFare: ctxUpfrontFare,
        asked: ctxAsked,
        acSurchargeDemanded: ctxAcSurcharge,
        offAppDemand: ctxOffAppDemand,
        unreceiptedToll: ctxUnreceiptedToll,
      });
      logger.traceToolCall({
        toolName: 'deterministic_fallback',
        args: {
          mode: 'cab',
          upfrontAppFare: ctxUpfrontFare,
          asked: ctxAsked,
          acSurchargeDemanded: ctxAcSurcharge,
          offAppDemand: ctxOffAppDemand,
        },
        status: 'ok',
        durationMs: toolTimer(),
        resultSummary: {
          tariffFare: evaluation.tariffFare,
          fairLimit: evaluation.fairLimit,
          verdictCode: evaluation.verdictCode,
          flags: evaluation.flags,
        },
      });
    } else {
      const rideEval = evaluateRide({
        distanceKm: ctxDistanceKm,
        asked: ctxAsked,
        rideDateTime: ctxRideDateTime || undefined,
        zone: ctxZone,
        bags: ctxBags,
        meter: ctxMeter,
      });
      groundPatterns = detectPuneAutoGroundPatterns({
        evaluation: rideEval,
        asked: rideEval.asked,
        hour: rideEval.hour,
        zone: rideEval.zone,
      });
      evaluation = formatAutoEvaluationPayload(rideEval, groundPatterns);
      logger.traceToolCall({
        toolName: 'deterministic_fallback',
        args: {
          mode: 'auto',
          distanceKm: ctxDistanceKm,
          asked: ctxAsked,
          zone: ctxZone,
          bags: ctxBags,
        },
        status: 'ok',
        durationMs: toolTimer(),
        resultSummary: {
          tariffFare: evaluation.tariffFare,
          fairLimit: evaluation.fairLimit,
          verdictCode: evaluation.verdictCode,
          meterStatus: evaluation.meter.status,
          patternCodes: groundPatterns.map((p) => p.code),
        },
      });
    }

    const routeString =
      ctxOrigin && ctxDestination
        ? `${ctxOrigin} to ${ctxDestination}`
        : String(safeContext.route || '').trim();

    const { summary, recommendedActions } = buildLocalizedSummaryAndActions({
      mode: normalizedMode,
      language: normalizedLang,
      evaluation,
      groundPatterns,
    });
    const citations = buildLocalizedCitations({
      mode: normalizedMode,
      language: normalizedLang,
      evaluation,
      groundPatterns,
    });
    const discrepancy = classifyDiscrepancy({
      mode: normalizedMode,
      evaluation,
      groundPatterns,
    });
    const complaintDraft = buildLocalizedRtoComplaint({
      evaluation,
      mode: normalizedMode,
      language: normalizedLang,
      vehicleNumber: ctxVehicleNumber,
      route: routeString,
      rideDateTime: ctxRideDateTime,
      passengerName: ctxPassengerName,
      passengerMobile: ctxPassengerMobile,
    });

    const extractedParams =
      normalizedMode === 'cab'
        ? {
            origin: ctxOrigin,
            destination: ctxDestination,
            distanceKm: ctxDistanceKm,
            upfrontAppFare: ctxUpfrontFare,
            asked: ctxAsked,
            acSurchargeDemanded: ctxAcSurcharge,
            offAppDemand: ctxOffAppDemand,
            unreceiptedToll: ctxUnreceiptedToll,
            rideDateTime: ctxRideDateTime,
            ...(ctxVehicleNumber ? { vehicleNumber: ctxVehicleNumber } : {}),
          }
        : {
            origin: ctxOrigin,
            destination: ctxDestination,
            distanceKm: ctxDistanceKm,
            asked: ctxAsked,
            meter: ctxMeter,
            zone: ctxZone,
            bags: ctxBags,
            rideDateTime: ctxRideDateTime,
            ...(ctxVehicleNumber ? { vehicleNumber: ctxVehicleNumber } : {}),
          };

    const toolsInvoked = ['deterministic_fallback'];
    logger.info('agent.assist.completed', {
      language: normalizedLang,
      mode: normalizedMode,
      toolsInvoked,
      durationMs: totalTimer(),
    });

    return {
      language: normalizedLang,
      mode: normalizedMode,
      summary,
      extractedParams,
      evaluation,
      discrepancy,
      citations,
      recommendedActions,
      complaintDraft,
      toolsInvoked,
    };
  }

  // Real Gemini Function Calling Loop (up to MAX_TOOL_TURNS tool execution turns)
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model,
  )}:generateContent`;

  const state = {
    origin: ctxOrigin,
    destination: ctxDestination,
    distanceKm: ctxDistanceKm,
    asked: ctxAsked,
    meter: ctxMeter,
    upfrontAppFare: ctxUpfrontFare,
    acSurchargeDemanded: ctxAcSurcharge,
    offAppDemand: ctxOffAppDemand,
    unreceiptedToll: ctxUnreceiptedToll,
    zone: ctxZone,
    bags: ctxBags,
    rideDateTime: ctxRideDateTime,
    vehicleNumber: ctxVehicleNumber,
    routeProvider: null,
    autoEvaluation: null,
    groundPatterns: [],
    cabEvaluation: null,
  };

  const toolsInvoked = [];
  const recordTool = (name) => {
    if (!toolsInvoked.includes(name)) {
      toolsInvoked.push(name);
    }
  };

  async function executeDeclaredTool(callName, rawArgs) {
    const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
    const toolTimer = startTimer();

    if (callName === 'lookup_pune_driving_route') {
      const originArg = String(args.origin || state.origin || '').trim();
      const destArg = String(args.destination || state.destination || '').trim();
      try {
        const routeRes = await computeDrivingRoute({
          origin: originArg,
          destination: destArg,
          apiKey: mapsApiKey,
          fetchFn,
          timeoutMs: defaultAppConfig.timeouts.mapsRouteMs,
          maxRetries,
          baseDelayMs,
        });
        state.origin = routeRes.originLabel || originArg || state.origin;
        state.destination = routeRes.destinationLabel || destArg || state.destination;
        state.distanceKm = routeRes.distanceKm;
        state.routeProvider = routeRes.provider;

        logger.traceToolCall({
          toolName: callName,
          args: { origin: '[present]', destination: '[present]' },
          status: 'ok',
          durationMs: toolTimer(),
          resultSummary: {
            provider: routeRes.provider,
            distanceKm: routeRes.distanceKm,
            durationMinutes: routeRes.durationMinutes,
          },
        });

        return {
          provider: routeRes.provider,
          distanceKm: routeRes.distanceKm,
          durationMinutes: routeRes.durationMinutes,
          durationText: routeRes.durationText,
          originLabel: routeRes.originLabel,
          destinationLabel: routeRes.destinationLabel,
        };
      } catch (err) {
        logger.traceToolCall({
          toolName: callName,
          args: { origin: '[present]', destination: '[present]' },
          status: 'error',
          durationMs: toolTimer(),
          error: err,
        });
        return { error: err.message || 'Unable to compute driving route.' };
      }
    }

    if (callName === 'calculate_official_auto_fare') {
      try {
        const distanceKm = Number(args.distanceKm ?? state.distanceKm);
        const asked = Number(args.asked ?? state.asked);
        const rideDateTime =
          typeof args.rideDateTime === 'string' && args.rideDateTime.trim()
            ? args.rideDateTime.trim()
            : state.rideDateTime;
        const zone = args.zone ? normalizeZone(args.zone) : state.zone;
        const bags =
          args.bags !== undefined && args.bags !== null ? Number(args.bags) : state.bags;
        const meter =
          args.meter !== undefined && args.meter !== null && args.meter !== ''
            ? Number(args.meter)
            : state.meter;

        const rideEval = evaluateRide({
          distanceKm,
          asked,
          rideDateTime: rideDateTime || undefined,
          zone,
          bags,
          meter,
        });
        const patterns = detectPuneAutoGroundPatterns({
          evaluation: rideEval,
          asked: rideEval.asked,
          hour: rideEval.hour,
          zone: rideEval.zone,
        });

        state.distanceKm = rideEval.distanceKm;
        state.asked = rideEval.asked;
        state.zone = rideEval.zone;
        state.bags = rideEval.bags;
        state.meter = rideEval.meter.provided ? rideEval.meter.meter : null;
        if (rideDateTime) state.rideDateTime = rideDateTime;
        state.autoEvaluation = rideEval;
        state.groundPatterns = patterns;

        logger.traceToolCall({
          toolName: callName,
          args: { distanceKm, asked, zone, bags },
          status: 'ok',
          durationMs: toolTimer(),
          resultSummary: {
            distanceKm: rideEval.distanceKm,
            tariffFare: rideEval.tariffFare,
            fairLimit: rideEval.fairLimit,
            verdictCode: rideEval.verdictCode,
            meterStatus: rideEval.meter.status,
            patternCodes: patterns.map((p) => p.code),
          },
        });

        return {
          ...formatAutoEvaluationPayload(rideEval, patterns),
          groundPatterns: patterns,
        };
      } catch (err) {
        logger.traceToolCall({
          toolName: callName,
          args: { distanceKm: args.distanceKm, asked: args.asked },
          status: 'error',
          durationMs: toolTimer(),
          error: err,
        });
        return { error: err.message || 'Invalid auto fare parameters.' };
      }
    }

    if (callName === 'evaluate_cab_dispute') {
      try {
        const distanceKm = args.distanceKm ?? state.distanceKm ?? null;
        const upfrontAppFare = Number(args.upfrontAppFare ?? state.upfrontAppFare);
        const asked = Number(args.asked ?? args.demandedAmount ?? state.asked);
        const acSurchargeDemanded = Boolean(
          args.acSurchargeDemanded ?? args.acRefusedOrExtraCharged ?? state.acSurchargeDemanded,
        );
        const offAppDemand = Boolean(args.offAppDemand ?? state.offAppDemand);
        const unreceiptedToll = Boolean(args.unreceiptedToll ?? state.unreceiptedToll);

        const cabEval = evaluateCabDispute({
          distanceKm,
          upfrontAppFare,
          asked,
          acSurchargeDemanded,
          offAppDemand,
          unreceiptedToll,
        });

        state.distanceKm = cabEval.distanceKm;
        state.upfrontAppFare = cabEval.tariffFare;
        state.asked = cabEval.asked;
        state.acSurchargeDemanded = acSurchargeDemanded;
        state.offAppDemand = offAppDemand;
        state.unreceiptedToll = unreceiptedToll;
        state.cabEvaluation = cabEval;

        logger.traceToolCall({
          toolName: callName,
          args: { upfrontAppFare, asked, acSurchargeDemanded, offAppDemand },
          status: 'ok',
          durationMs: toolTimer(),
          resultSummary: {
            tariffFare: cabEval.tariffFare,
            fairLimit: cabEval.fairLimit,
            verdictCode: cabEval.verdictCode,
            flags: cabEval.flags,
          },
        });

        return cabEval;
      } catch (err) {
        logger.traceToolCall({
          toolName: callName,
          args: { upfrontAppFare: args.upfrontAppFare, asked: args.asked },
          status: 'error',
          durationMs: toolTimer(),
          error: err,
        });
        return { error: err.message || 'Invalid cab dispute parameters.' };
      }
    }

    logger.traceToolCall({
      toolName: callName,
      args: {},
      status: 'error',
      durationMs: toolTimer(),
      error: new Error(`Unknown tool "${callName}"`),
    });
    return { error: `Unknown tool "${callName}".` };
  }

  const contents = [
    {
      role: 'user',
      parts: [
        {
          text: buildUserPrompt({
            query: cleanQuery,
            mode: normalizedMode,
            language: normalizedLang,
            context: {
              origin: ctxOrigin,
              destination: ctxDestination,
              distanceKm: ctxDistanceKm,
              asked: ctxAsked,
              meter: ctxMeter,
              upfrontAppFare: ctxUpfrontFare,
              acSurchargeDemanded: ctxAcSurcharge,
              offAppDemand: ctxOffAppDemand,
              unreceiptedToll: ctxUnreceiptedToll,
              rideDateTime: ctxRideDateTime,
              zone: ctxZone,
              bags: ctxBags,
              vehicleNumber: ctxVehicleNumber,
            },
          }),
        },
      ],
    },
  ];

  let finalModelText = '';

  for (let turn = 0; turn <= MAX_TOOL_TURNS; turn += 1) {
    const allowTools = turn < MAX_TOOL_TURNS;
    const requestBody = {
      systemInstruction: {
        parts: [{ text: buildSystemInstruction(normalizedLang, normalizedMode) }],
      },
      contents,
      ...(allowTools
        ? {
            tools: [{ functionDeclarations: AGENT_TOOL_DECLARATIONS }],
          }
        : {}),
      generationConfig: {
        temperature: defaultAppConfig.gemini.generation.agent.temperature,
        maxOutputTokens: defaultAppConfig.gemini.generation.agent.maxOutputTokens,
      },
    };

    const callTimer = startTimer();
    let response;
    try {
      response = await fetchWithReliability(
        endpoint,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': cleanApiKey,
          },
          body: JSON.stringify(requestBody),
        },
        {
          fetchFn,
          timeoutMs,
          maxRetries,
          baseDelayMs,
        },
      );
    } catch (err) {
      const statusCode = err.isTimeout ? 504 : err.statusCode || 502;
      logger.logGeminiCall({
        operation: 'agent.assist',
        model,
        durationMs: callTimer(),
        statusCode,
        error: err,
      });
      const wrapped = createHttpError(
        statusCode,
        statusCode === 504
          ? 'Upstream Gemini agent request timed out.'
          : 'Unable to reach Gemini agent service.',
      );
      throw wrapped;
    }

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      const mappedStatus =
        response.status === 429 ? 429 : response.status === 504 ? 504 : 502;
      const upstreamErr = createHttpError(
        mappedStatus,
        `Gemini agent request failed (${response.status}): ${errText.slice(0, 180) || response.statusText}`,
      );
      logger.logGeminiCall({
        operation: 'agent.assist',
        model,
        durationMs: callTimer(),
        statusCode: response.status,
        retryCount: response.retryCount || 0,
        error: upstreamErr,
      });
      throw upstreamErr;
    }

    const payload = await response.json();
    const usageMetadata = payload?.usageMetadata || null;
    logger.logGeminiCall({
      operation: 'agent.assist',
      model,
      durationMs: callTimer(),
      statusCode: 200,
      retryCount: response.retryCount || 0,
      usageMetadata,
    });

    const candidateContent = payload?.candidates?.[0]?.content;
    const parts = Array.isArray(candidateContent?.parts) ? candidateContent.parts : [];
    const functionCallParts = parts.filter(
      (part) => part && typeof part.functionCall === 'object' && part.functionCall?.name,
    );

    if (allowTools && functionCallParts.length > 0) {
      const functionResponseParts = [];
      for (const part of functionCallParts) {
        const fc = part.functionCall;
        recordTool(fc.name);
        const resultObj = await executeDeclaredTool(fc.name, fc.args || {});
        functionResponseParts.push({
          functionResponse: {
            ...(fc.id ? { id: fc.id } : {}),
            name: fc.name,
            response: resultObj,
          },
        });
      }

      // Preserve model content parts verbatim (including Gemini 2.5 thoughtSignatures if present)
      contents.push({
        role: candidateContent?.role || 'model',
        parts,
      });
      contents.push({
        role: 'user',
        parts: functionResponseParts,
      });
      continue;
    }

    finalModelText = parts
      .filter((part) => !part?.thought && typeof part?.text === 'string')
      .map((part) => part.text)
      .join('\n')
      .trim();
    break;
  }

  const modelParsed = parseModelJsonOrText(finalModelText) || {};
  const modelExtracted =
    modelParsed.extractedParams && typeof modelParsed.extractedParams === 'object'
      ? modelParsed.extractedParams
      : {};

  // Merge non-math extracted entities if not already resolved by tools/context
  const finalOrigin = state.origin || String(modelExtracted.origin || '').trim();
  const finalDestination = state.destination || String(modelExtracted.destination || '').trim();
  const finalVehicleNumber =
    state.vehicleNumber || String(modelExtracted.vehicleNumber || '').trim();
  const finalRideDateTime =
    state.rideDateTime || String(modelExtracted.rideDateTime || '').trim();

  // Safety net: if Gemini extracted numeric values without calling the calculation tool, compute deterministically
  let evaluation = null;
  if (normalizedMode === 'cab') {
    if (!state.cabEvaluation) {
      const candidateUpfront = state.upfrontAppFare ?? Number(modelExtracted.upfrontAppFare);
      const candidateAsked = state.asked ?? Number(modelExtracted.asked);
      if (
        Number.isFinite(candidateUpfront) &&
        candidateUpfront > 0 &&
        Number.isFinite(candidateAsked) &&
        candidateAsked >= 0
      ) {
        state.cabEvaluation = evaluateCabDispute({
          distanceKm: state.distanceKm ?? modelExtracted.distanceKm ?? null,
          upfrontAppFare: candidateUpfront,
          asked: candidateAsked,
          acSurchargeDemanded: Boolean(
            state.acSurchargeDemanded || modelExtracted.acSurchargeDemanded,
          ),
          offAppDemand: Boolean(state.offAppDemand || modelExtracted.offAppDemand),
          unreceiptedToll: Boolean(state.unreceiptedToll || modelExtracted.unreceiptedToll),
        });
        state.upfrontAppFare = state.cabEvaluation.tariffFare;
        state.asked = state.cabEvaluation.asked;
      }
    }
    evaluation = state.cabEvaluation;
  } else {
    if (!state.autoEvaluation) {
      const candidateDistance = state.distanceKm ?? Number(modelExtracted.distanceKm);
      const candidateAsked = state.asked ?? Number(modelExtracted.asked);
      if (
        Number.isFinite(candidateDistance) &&
        candidateDistance > 0 &&
        Number.isFinite(candidateAsked) &&
        candidateAsked >= 0
      ) {
        const rideEval = evaluateRide({
          distanceKm: candidateDistance,
          asked: candidateAsked,
          rideDateTime: finalRideDateTime || undefined,
          zone: state.zone || normalizeZone(modelExtracted.zone),
          bags: state.bags ?? Number(modelExtracted.bags || 0),
          meter: state.meter ?? modelExtracted.meter ?? null,
        });
        state.autoEvaluation = rideEval;
        state.groundPatterns = detectPuneAutoGroundPatterns({
          evaluation: rideEval,
          asked: rideEval.asked,
          hour: rideEval.hour,
          zone: rideEval.zone,
        });
        state.distanceKm = rideEval.distanceKm;
        state.asked = rideEval.asked;
      }
    }
    if (state.autoEvaluation) {
      evaluation = formatAutoEvaluationPayload(state.autoEvaluation, state.groundPatterns);
    }
  }

  const fallbackNarrative = buildLocalizedSummaryAndActions({
    mode: normalizedMode,
    language: normalizedLang,
    evaluation,
    groundPatterns: state.groundPatterns,
  });
  const fallbackCitations = buildLocalizedCitations({
    mode: normalizedMode,
    language: normalizedLang,
    evaluation,
    groundPatterns: state.groundPatterns,
  });
  const fallbackDiscrepancy = classifyDiscrepancy({
    mode: normalizedMode,
    evaluation,
    groundPatterns: state.groundPatterns,
    routeProvider: state.routeProvider,
  });

  const summary =
    typeof modelParsed.summary === 'string' && modelParsed.summary.trim().length > 0
      ? modelParsed.summary.trim()
      : fallbackNarrative.summary;

  const modelDiscrepancy =
    modelParsed.discrepancy && typeof modelParsed.discrepancy === 'object'
      ? modelParsed.discrepancy
      : {};
  const discrepancy = {
    classification:
      typeof modelDiscrepancy.classification === 'string' &&
      modelDiscrepancy.classification.trim()
        ? modelDiscrepancy.classification.trim()
        : typeof modelParsed.discrepancyClassification === 'string' &&
            modelParsed.discrepancyClassification.trim()
          ? modelParsed.discrepancyClassification.trim()
          : fallbackDiscrepancy.classification,
    confidence: normalizeConfidence(
      modelDiscrepancy.confidence ?? modelParsed.confidence,
      fallbackDiscrepancy.confidence,
    ),
    uncertaintyNote:
      typeof modelDiscrepancy.uncertaintyNote === 'string' &&
      modelDiscrepancy.uncertaintyNote.trim()
        ? modelDiscrepancy.uncertaintyNote.trim()
        : typeof modelParsed.uncertaintyNote === 'string' && modelParsed.uncertaintyNote.trim()
          ? modelParsed.uncertaintyNote.trim()
          : fallbackDiscrepancy.uncertaintyNote,
  };

  const citations =
    Array.isArray(modelParsed.citations) &&
    modelParsed.citations.length > 0 &&
    modelParsed.citations.every(
      (c) => c && typeof c.title === 'string' && typeof c.detail === 'string',
    )
      ? modelParsed.citations.map((c) => ({
          title: c.title.trim(),
          detail: c.detail.trim(),
        }))
      : fallbackCitations;

  const recommendedActions =
    Array.isArray(modelParsed.recommendedActions) &&
    modelParsed.recommendedActions.length > 0 &&
    modelParsed.recommendedActions.every((a) => typeof a === 'string' && a.trim().length > 0)
      ? modelParsed.recommendedActions.map((a) => a.trim())
      : fallbackNarrative.recommendedActions;

  const routeLabel =
    finalOrigin && finalDestination
      ? `${finalOrigin} to ${finalDestination}`
      : String(safeContext.route || '').trim();

  const complaintDraft = buildLocalizedRtoComplaint({
    evaluation,
    mode: normalizedMode,
    language: normalizedLang,
    vehicleNumber: finalVehicleNumber,
    route: routeLabel,
    rideDateTime: finalRideDateTime,
    passengerName: ctxPassengerName,
    passengerMobile: ctxPassengerMobile,
  });

  const extractedParams =
    normalizedMode === 'cab'
      ? {
          origin: finalOrigin,
          destination: finalDestination,
          distanceKm: state.distanceKm,
          upfrontAppFare: state.upfrontAppFare,
          asked: state.asked,
          acSurchargeDemanded: state.acSurchargeDemanded,
          offAppDemand: state.offAppDemand,
          unreceiptedToll: state.unreceiptedToll,
          rideDateTime: finalRideDateTime,
          ...(finalVehicleNumber ? { vehicleNumber: finalVehicleNumber } : {}),
        }
      : {
          origin: finalOrigin,
          destination: finalDestination,
          distanceKm: state.distanceKm,
          asked: state.asked,
          meter: state.meter,
          zone: state.zone,
          bags: state.bags,
          rideDateTime: finalRideDateTime,
          ...(finalVehicleNumber ? { vehicleNumber: finalVehicleNumber } : {}),
        };

  logger.info('agent.assist.completed', {
    language: normalizedLang,
    mode: normalizedMode,
    toolsInvoked,
    durationMs: totalTimer(),
  });

  return {
    language: normalizedLang,
    mode: normalizedMode,
    summary,
    extractedParams,
    evaluation,
    discrepancy,
    citations,
    recommendedActions,
    complaintDraft,
    toolsInvoked,
  };
}
