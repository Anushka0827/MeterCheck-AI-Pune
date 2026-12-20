/**
 * @file public/js/pune-on-ground.js
 * @description Pure browser-and-Node compatible ES module encoding real on-ground Pune &
 * Pimpri-Chinchwad (PCMC) commuter auto-rickshaw scenarios:
 * 1. Daytime 1.5x ("half-return / दीडपट") illegal surcharge detection
 * 2. Traffic-detour / alternate Google Maps route fare band classification
 * 3. Messy Indian vehicle registration normalization & Pune/PCMC RTO jurisdiction resolution
 * 4. Unified on-ground context aggregator for UI & fare dispute agent
 *
 * Zero Node-only imports; depends solely on `./tariff-engine.js`.
 */

import { calculateFare, DEFAULT_TARIFF_CONFIG } from './tariff-engine.js';

export const PUNE_RTO_WHATSAPP_HELPLINE = '918275330101';

/**
 * Official Indian State & Union Territory 2-letter registration prefixes
 * (including legacy prefixes OR, UA, TS, DD, DN alongside OD, UK, TG, LA).
 */
export const VALID_INDIAN_STATE_CODES = Object.freeze(
  new Set([
    'AN',
    'AP',
    'AR',
    'AS',
    'BR',
    'CG',
    'CH',
    'DD',
    'DL',
    'DN',
    'GA',
    'GJ',
    'HP',
    'HR',
    'JH',
    'JK',
    'KA',
    'KL',
    'LA',
    'LD',
    'MH',
    'ML',
    'MN',
    'MP',
    'MZ',
    'NL',
    'OD',
    'OR',
    'PB',
    'PY',
    'RJ',
    'SK',
    'TG',
    'TN',
    'TR',
    'TS',
    'UA',
    'UK',
    'UP',
    'WB',
  ]),
);

const DAYTIME_HALF_RETURN_MIN_RATIO = 1.42;
const DAYTIME_HALF_RETURN_MAX_RATIO = 1.62;
const DAYTIME_HALF_RETURN_MIN_EXTRA_RUPEES = 15;

const RTO_DAYTIME_RETURN_RULE_NOTE =
  'Pune & Pimpri-Chinchwad (PCMC) RTO rules do NOT permit a 50% daytime return-fare ("half-return" / दीडपट, 1.5×) surcharge. Only official night surcharges apply: +25% inside PMC/PCMC municipal limits (12:00 am–5:00 am) and +40% outside municipal limits (11:00 pm–5:00 am).';

// Standard Indian registration after stripping separators: SS + D{1,2} + L{1,3} + N{1,4}
const STANDARD_SERIES_PLATE_RE = /^([A-Z]{2})(\d{1,2})([A-Z]{1,3})(\d{1,4})$/;

// Standard Indian registration without series letters (separated): SS + sep* + D{1,2} + sep+ + N{1,4}
const NO_SERIES_SEPARATED_RE = /^([A-Z]{2})[\s.\-–—]*(\d{1,2})[\s.\-–—]+(\d{1,4})$/;

// Standard Indian registration without series letters (compact): SS + D{2} + N{4}
const NO_SERIES_COMPACT_RE = /^([A-Z]{2})(\d{2})(\d{4})$/;

// Bharat (BH) national registration after stripping separators: YY + BH + N{4} + L{1,2}
const BHARAT_PLATE_RE = /^(\d{2})BH(\d{4})([A-Z]{1,2})$/;

/**
 * Detect unauthorized daytime "half-return / one-and-a-half (`दीडपट`, 1.5x)" demands.
 *
 * At Pune IT parks (Hinjewadi, Kharadi, Magarpatta), Pune Airport, and railway stands,
 * drivers frequently demand ~1.5x during daytime claiming an empty return trip.
 * Under Pune & PCMC RTO tariff rules, daytime return-fare surcharges are illegal;
 * only official night surcharges (+25% urban 12–5 am, +40% outside limits 11 pm–5 am) apply.
 *
 * @param {object} params
 * @param {number} [params.distanceKm]
 * @param {number} params.asked
 * @param {number} params.tariffFare
 * @param {number} params.hour
 * @param {'urban' | 'rural'} [params.zone='urban']
 * @returns {{
 *   detected: boolean,
 *   ratio: number,
 *   extraDemandedRupees: number,
 *   code: 'daytime_half_return' | null,
 *   title: { en: string, mr: string, hi: string },
 *   explanation: { en: string, mr: string, hi: string },
 *   rtoRuleNote: string,
 * }}
 */
export function detectReturnFareDemand({
  distanceKm,
  asked,
  tariffFare,
  hour,
  zone = 'urban',
} = {}) {
  const cleanZone = zone === 'rural' ? 'rural' : 'urban';
  const askedNum = Number(asked);
  const tariffNum = Number(tariffFare);
  const hourNum = typeof hour === 'number' && Number.isFinite(hour) ? Math.floor(hour) : Number(hour);
  const distNum = Number(distanceKm);

  const validTariff = Number.isFinite(tariffNum) && tariffNum > 0;
  const validAsked = asked !== null && asked !== undefined && asked !== '' && Number.isFinite(askedNum) && askedNum >= 0;
  const validHour =
    hour !== null &&
    hour !== undefined &&
    hour !== '' &&
    Number.isFinite(hourNum) &&
    hourNum >= 0 &&
    hourNum <= 23;

  const isDaytime =
    validHour && (cleanZone === 'urban' ? hourNum >= 5 : hourNum >= 5 && hourNum < 23);

  const exactRatio = validTariff && validAsked ? Number((askedNum / tariffNum).toFixed(6)) : 0;
  const ratio = validTariff && validAsked ? Number((askedNum / tariffNum).toFixed(3)) : 0;
  const rawDiff = validTariff && validAsked ? Number((askedNum - tariffNum).toFixed(2)) : 0;
  const extraDemandedRupees = Math.max(0, rawDiff);

  const detected = Boolean(
    isDaytime &&
      validTariff &&
      validAsked &&
      exactRatio >= DAYTIME_HALF_RETURN_MIN_RATIO &&
      exactRatio <= DAYTIME_HALF_RETURN_MAX_RATIO &&
      rawDiff >= DAYTIME_HALF_RETURN_MIN_EXTRA_RUPEES,
  );

  if (detected) {
    const hasDist = Number.isFinite(distNum) && distNum > 0;
    const distEn = hasDist ? ` for ${distNum} km` : '';
    const distMr = hasDist ? ` (${distNum} किमी साठी)` : '';
    const distHi = hasDist ? ` (${distNum} किमी के लिए)` : '';

    return {
      detected: true,
      ratio,
      extraDemandedRupees,
      code: 'daytime_half_return',
      title: {
        en: 'Illegal daytime 1.5× ("half-return / दीडपट") demand',
        mr: 'दिवसा बेकायदेशीर दीडपट (१.५× / रिटर्न भाडे) मागणी',
        hi: 'दिन में अवैध डेढ़ गुना (1.5× / दीडपट रिटर्न भाड़ा) की मांग',
      },
      explanation: {
        en: `Driver asked ₹${askedNum}${distEn} against the ₹${tariffNum} official daytime tariff (+₹${extraDemandedRupees}, ${ratio}×). Pune & PCMC RTO rules do NOT permit a 50% daytime return-fare ("दीडपट") surcharge — only official night surcharges (+25% urban 12:00 am–5:00 am, +40% outside limits 11:00 pm–5:00 am) apply.`,
        mr: `अधिकृत दिवसाचे भाडे ₹${tariffNum} असताना${distMr} चालकाने ₹${askedNum} (+₹${extraDemandedRupees}, ${ratio}×) मागितले आहेत. पुणे आणि पिंपरी-चिंचवड आरटीओ नियमांनुसार दिवसा ५०% रिटर्न भाडे ('दीडपट') आकारण्यास परवानगी नाही; फक्त अधिकृत रात्रीचा अधिभार (शहरात रात्री १२ ते पहाटे ५ दरम्यान +२५%, मनपा हद्दीबाहेर रात्री ११ ते पहाटे ५ दरम्यान +४०%) लागू होतो.`,
        hi: `आधिकारिक दिन के किराये ₹${tariffNum} के मुकाबले${distHi} ड्राइवर ने ₹${askedNum} (+₹${extraDemandedRupees}, ${ratio}×) मांगे हैं। पुणे व पिंपरी-चिंचवड आरटीओ नियमों के तहत दिन में 50% रिटर्न भाड़ा ('दीडपट') वसूलना अवैध है; केवल आधिकारिक रात्रि अधिभार (शहर सीमा में रात 12–5 बजे +25%, बाहरी सीमा में रात 11–5 बजे +40%) लागू होता है।`,
      },
      rtoRuleNote: RTO_DAYTIME_RETURN_RULE_NOTE,
    };
  }

  return {
    detected: false,
    ratio,
    extraDemandedRupees,
    code: null,
    title: {
      en: 'No daytime 1.5× return-fare surcharge detected',
      mr: 'दिवसाची दीडपट (१.५×) रिटर्न भाडे मागणी आढळली नाही',
      hi: 'दिन में 1.5× रिटर्न भाड़े की मांग नहीं पाई गई',
    },
    explanation: {
      en: 'Quote is not flagged as an illegal daytime 1.5× ("दीडपट") return-fare demand. Pune & PCMC RTO rules do NOT allow a 50% daytime return surcharge; only official night surcharges (+25% urban 12:00 am–5:00 am, +40% outside limits 11:00 pm–5:00 am) apply.',
      mr: 'मागितलेली रक्कम दिवसाच्या बेकायदेशीर दीडपट (१.५×) रिटर्न भाड्याशी जुळत नाही. पुणे व पिंपरी-चिंचवड आरटीओ नियमांनुसार दिवसा ५०% रिटर्न भाडे अनुज्ञेय नाही; फक्त रात्रीचा अधिकृत अधिभार (शहरात १२–५ दरम्यान +२५%, हद्दीबाहेर ११–५ दरम्यान +४०%) लागू होतो.',
      hi: 'मांगी गई राशि दिन के अवैध 1.5× (दीडपट) रिटर्न भाड़े के रूप में चिह्नित नहीं है। पुणे व पीसीएमसी आरटीओ नियमों में दिन का 50% रिटर्न शुल्क मान्य नहीं है; केवल आधिकारिक रात्रि अधिभार (शहरी 12–5 बजे +25%, बाहरी सीमा 11–5 बजे +40%) लागू होता है।',
    },
    rtoRuleNote: RTO_DAYTIME_RETURN_RULE_NOTE,
  };
}

/**
 * Evaluate whether a driver's demanded fare can be explained by a longer valid
 * Google Maps / traffic-detour alternate route, or exceeds all valid routes.
 *
 * @param {object} params
 * @param {number} params.distanceKm
 * @param {number | null | undefined} [params.maxAlternateKm]
 * @param {number} params.asked
 * @param {number} [params.nightFactor=1]
 * @param {number} [params.bags=0]
 * @param {typeof DEFAULT_TARIFF_CONFIG} [config=DEFAULT_TARIFF_CONFIG]
 * @returns {{
 *   status: 'within_shortest_tariff' | 'explained_by_alternate_route' | 'exceeds_all_valid_routes',
 *   shortestDistanceKm: number,
 *   maxAlternateDistanceKm: number,
 *   shortestTariffFare: number,
 *   alternateRouteTariffFare: number,
 *   overLongestRouteRupees: number,
 *   summary: { en: string, mr: string, hi: string },
 * }}
 */
export function evaluateRouteDetourBand(
  { distanceKm, maxAlternateKm, asked, nightFactor = 1, bags = 0 } = {},
  config = DEFAULT_TARIFF_CONFIG,
) {
  const shortestDistanceKm = Number(distanceKm);
  if (!Number.isFinite(shortestDistanceKm) || shortestDistanceKm <= 0) {
    throw new RangeError('Distance must be a positive number');
  }

  const askedAmount = Number(asked);
  if (
    asked === null ||
    asked === undefined ||
    asked === '' ||
    !Number.isFinite(askedAmount) ||
    askedAmount < 0
  ) {
    throw new RangeError('Amount asked must be 0 or greater.');
  }

  const parsedAlternate =
    maxAlternateKm !== null &&
    maxAlternateKm !== undefined &&
    maxAlternateKm !== '' &&
    Number.isFinite(Number(maxAlternateKm))
      ? Number(maxAlternateKm)
      : shortestDistanceKm;

  const maxAlternateDistanceKm = Math.max(shortestDistanceKm, parsedAlternate);
  const shortestTariffFare = calculateFare(shortestDistanceKm, nightFactor, bags, config);
  const alternateRouteTariffFare = calculateFare(
    maxAlternateDistanceKm,
    nightFactor,
    bags,
    config,
  );

  const tolerance = config?.appRules?.withinTariffToleranceRupees ?? 2;

  if (askedAmount <= shortestTariffFare + tolerance) {
    return {
      status: 'within_shortest_tariff',
      shortestDistanceKm,
      maxAlternateDistanceKm,
      shortestTariffFare,
      alternateRouteTariffFare,
      overLongestRouteRupees: 0,
      summary: {
        en: `Asked ₹${askedAmount} is within the shortest route tariff (${shortestDistanceKm} km = ₹${shortestTariffFare}).`,
        mr: `मागितलेले ₹${askedAmount} सर्वात जवळच्या मार्गाच्या अधिकृत भाड्यात (${shortestDistanceKm} किमी = ₹${shortestTariffFare}) बसते.`,
        hi: `मांगे गए ₹${askedAmount} सबसे छोटे मार्ग के आधिकारिक किराये (${shortestDistanceKm} किमी = ₹${shortestTariffFare}) के भीतर हैं।`,
      },
    };
  }

  if (askedAmount <= alternateRouteTariffFare + tolerance) {
    return {
      status: 'explained_by_alternate_route',
      shortestDistanceKm,
      maxAlternateDistanceKm,
      shortestTariffFare,
      alternateRouteTariffFare,
      overLongestRouteRupees: 0,
      summary: {
        en: `Asked ₹${askedAmount} is above the shortest ${shortestDistanceKm} km route (₹${shortestTariffFare}), but aligns with the valid ${maxAlternateDistanceKm} km alternate route tariff (₹${alternateRouteTariffFare}) if traffic required a detour. Check the live meter reading.`,
        mr: `मागितलेले ₹${askedAmount} जवळच्या ${shortestDistanceKm} किमी मार्गापेक्षा (₹${shortestTariffFare}) जास्त आहे, पण ट्रॅफिक वळणामुळे ${maxAlternateDistanceKm} किमी पर्यायी मार्ग घेतल्यास अधिकृत भाड्याशी (₹${alternateRouteTariffFare}) सुसंगत आहे. मीटर रीडिंग तपासा.`,
        hi: `मांगे गए ₹${askedAmount} सबसे छोटे ${shortestDistanceKm} किमी मार्ग (₹${shortestTariffFare}) से अधिक हैं, पर ट्रैफिक डायवर्जन के कारण ${maxAlternateDistanceKm} किमी वैकल्पिक मार्ग के आधिकारिक किराये (₹${alternateRouteTariffFare}) के भीतर हैं। मीटर रीडिंग अवश्य जांचें।`,
      },
    };
  }

  const overLongestRouteRupees = Number((askedAmount - alternateRouteTariffFare).toFixed(2));

  return {
    status: 'exceeds_all_valid_routes',
    shortestDistanceKm,
    maxAlternateDistanceKm,
    shortestTariffFare,
    alternateRouteTariffFare,
    overLongestRouteRupees,
    summary: {
      en: `Asked ₹${askedAmount} exceeds even the longest valid ${maxAlternateDistanceKm} km alternate route tariff (₹${alternateRouteTariffFare}) by ₹${overLongestRouteRupees} (shortest ${shortestDistanceKm} km tariff is ₹${shortestTariffFare}).`,
      mr: `मागितलेले ₹${askedAmount} सर्वात लांब वैध ${maxAlternateDistanceKm} किमी पर्यायी मार्गाच्या भाड्यापेक्षाही (₹${alternateRouteTariffFare}) ₹${overLongestRouteRupees} ने जास्त आहे (जवळचा ${shortestDistanceKm} किमी मार्ग ₹${shortestTariffFare}).`,
      hi: `मांगे गए ₹${askedAmount} सबसे लंबे वैध ${maxAlternateDistanceKm} किमी वैकल्पिक मार्ग के किराये (₹${alternateRouteTariffFare}) से भी ₹${overLongestRouteRupees} अधिक हैं (सबसे छोटा ${shortestDistanceKm} किमी मार्ग ₹${shortestTariffFare})।`,
    },
  };
}

/**
 * Build the invalid/empty return shape for `resolvePuneRtoJurisdiction`.
 * @param {string | null} warning
 */
function buildInvalidJurisdictionResult(warning = null) {
  return {
    validFormat: false,
    normalizedPlate: null,
    rtoCode: null,
    rtoOffice: null,
    jurisdiction: null,
    isLocalPuneAutoPermit: false,
    whatsappHelpline: PUNE_RTO_WHATSAPP_HELPLINE,
    warning,
  };
}

/**
 * Parse messy Indian vehicle registration strings, normalize to standard
 * `XX-00-XX-0000` (or `XX-00-0000` when no series letters), and resolve
 * Pune / Pimpri-Chinchwad RTO jurisdiction and permit warnings.
 *
 * @param {unknown} plateInput
 * @returns {{
 *   validFormat: boolean,
 *   normalizedPlate: string | null,
 *   rtoCode: string | null,
 *   rtoOffice: string | null,
 *   jurisdiction: string | null,
 *   isLocalPuneAutoPermit: boolean,
 *   whatsappHelpline: string,
 *   warning: string | null,
 * }}
 */
export function resolvePuneRtoJurisdiction(plateInput) {
  if (plateInput === null || plateInput === undefined) {
    return buildInvalidJurisdictionResult(null);
  }
  if (typeof plateInput !== 'string') {
    return buildInvalidJurisdictionResult(
      'Unrecognized vehicle registration format; verify plate letters and digits.',
    );
  }

  const trimmed = plateInput.trim();
  if (trimmed.length === 0) {
    return buildInvalidJurisdictionResult(null);
  }

  const invalidWarning =
    'Unrecognized vehicle registration format; verify plate letters and digits.';

  if (trimmed.length > 32 || !/^[A-Za-z0-9\s.\-–—]+$/.test(trimmed)) {
    return buildInvalidJurisdictionResult(invalidWarning);
  }

  const upperTrimmed = trimmed.toUpperCase();
  const compact = upperTrimmed.replace(/[\s.\-–—]+/g, '');

  // Reject masked X-placeholders such as MH-12-XX-XXXX
  if (/X{3,}/.test(compact)) {
    return buildInvalidJurisdictionResult(invalidWarning);
  }

  // Check Bharat (BH) national private registration series (e.g. 24-BH-1234-AB)
  const bhMatch = compact.match(BHARAT_PLATE_RE);
  if (bhMatch) {
    const [, yearCode, numberPart, seriesSuffix] = bhMatch;
    const yearNum = Number.parseInt(yearCode, 10);
    const serialNum = Number.parseInt(numberPart, 10);
    if (yearNum < 21 || serialNum < 1 || seriesSuffix === 'XX') {
      return buildInvalidJurisdictionResult(invalidWarning);
    }
    return {
      validFormat: true,
      normalizedPlate: `${yearCode}-BH-${numberPart}-${seriesSuffix}`,
      rtoCode: 'BH',
      rtoOffice: 'Bharat Series Registration (BH)',
      jurisdiction: 'All-India Private (Non-Transport)',
      isLocalPuneAutoPermit: false,
      whatsappHelpline: PUNE_RTO_WHATSAPP_HELPLINE,
      warning:
        'Out-of-state registration; commercial auto-rickshaws require a valid Maharashtra permit.',
    };
  }

  let stateCode = null;
  let districtRaw = null;
  let seriesLetters = '';
  let numberRaw = null;

  const stdMatch = compact.match(STANDARD_SERIES_PLATE_RE);
  if (stdMatch) {
    [, stateCode, districtRaw, seriesLetters, numberRaw] = stdMatch;
  } else {
    const sepNoSeriesMatch = upperTrimmed.match(NO_SERIES_SEPARATED_RE);
    if (sepNoSeriesMatch) {
      [, stateCode, districtRaw, numberRaw] = sepNoSeriesMatch;
    } else {
      const compactNoSeriesMatch = compact.match(NO_SERIES_COMPACT_RE);
      if (compactNoSeriesMatch) {
        [, stateCode, districtRaw, numberRaw] = compactNoSeriesMatch;
      }
    }
  }

  if (!stateCode || !VALID_INDIAN_STATE_CODES.has(stateCode)) {
    return buildInvalidJurisdictionResult(invalidWarning);
  }

  const districtNum = Number.parseInt(districtRaw, 10);
  const serialNum = Number.parseInt(numberRaw, 10);
  if (districtNum < 1 || districtNum > 99 || serialNum < 1 || serialNum > 9999) {
    return buildInvalidJurisdictionResult(invalidWarning);
  }

  const paddedDistrict = districtRaw.padStart(2, '0');
  const paddedNumber = numberRaw.padStart(4, '0');
  const rtoCode = `${stateCode}-${paddedDistrict}`;
  const normalizedPlate = seriesLetters
    ? `${rtoCode}-${seriesLetters}-${paddedNumber}`
    : `${rtoCode}-${paddedNumber}`;

  if (rtoCode === 'MH-12') {
    return {
      validFormat: true,
      normalizedPlate,
      rtoCode: 'MH-12',
      rtoOffice: 'Pune Regional Transport Office (Sangam Bridge)',
      jurisdiction: 'Pune City (PMC)',
      isLocalPuneAutoPermit: true,
      whatsappHelpline: PUNE_RTO_WHATSAPP_HELPLINE,
      warning: null,
    };
  }

  if (rtoCode === 'MH-14') {
    return {
      validFormat: true,
      normalizedPlate,
      rtoCode: 'MH-14',
      rtoOffice: 'Pimpri-Chinchwad RTO (Purnanagar, Chinchwad)',
      jurisdiction: 'Pimpri-Chinchwad (PCMC)',
      isLocalPuneAutoPermit: true,
      whatsappHelpline: PUNE_RTO_WHATSAPP_HELPLINE,
      warning: null,
    };
  }

  if (stateCode === 'MH') {
    return {
      validFormat: true,
      normalizedPlate,
      rtoCode,
      rtoOffice: 'Maharashtra RTO (' + rtoCode + ')',
      jurisdiction: 'Outside PMC/PCMC',
      isLocalPuneAutoPermit: false,
      whatsappHelpline: PUNE_RTO_WHATSAPP_HELPLINE,
      warning: 'Registered outside MH-12/MH-14; verify local permit if plying inside Pune/PCMC.',
    };
  }

  return {
    validFormat: true,
    normalizedPlate,
    rtoCode,
    rtoOffice: `Out-of-State RTO (${rtoCode})`,
    jurisdiction: 'Outside Maharashtra',
    isLocalPuneAutoPermit: false,
    whatsappHelpline: PUNE_RTO_WHATSAPP_HELPLINE,
    warning:
      'Out-of-state registration; commercial auto-rickshaws require a valid Maharashtra permit.',
  };
}

/**
 * Convenience aggregator combining `detectReturnFareDemand`, `evaluateRouteDetourBand`
 * (when `routeBand?.maxDistanceKm` is present), and `resolvePuneRtoJurisdiction(vehicleNumber)`
 * into a unified on-ground context payload for the MeterCheck UI and fare agent.
 *
 * @param {object} params
 * @param {object} params.evaluation - Output from `evaluateRide(...)`
 * @param {{ maxDistanceKm?: number, minDistanceKm?: number, alternativeCount?: number, trafficDelayMinutes?: number } | null} [params.routeBand=null]
 * @param {string} [params.vehicleNumber='']
 * @param {typeof DEFAULT_TARIFF_CONFIG} [config=DEFAULT_TARIFF_CONFIG]
 * @returns {{
 *   returnFareCheck: ReturnType<typeof detectReturnFareDemand>,
 *   detourCheck: ReturnType<typeof evaluateRouteDetourBand> | null,
 *   jurisdiction: ReturnType<typeof resolvePuneRtoJurisdiction>,
 *   actionableInsights: Array<{
 *     code: string,
 *     severity: 'info' | 'warning' | 'alert',
 *     text: string,
 *     message: { en: string, mr: string, hi: string },
 *   }>,
 * }}
 */
export function analyzeOnGroundContext(
  { evaluation, routeBand = null, vehicleNumber = '' } = {},
  config = DEFAULT_TARIFF_CONFIG,
) {
  if (!evaluation || typeof evaluation !== 'object') {
    throw new TypeError('analyzeOnGroundContext requires a ride evaluation object.');
  }

  const returnFareCheck = detectReturnFareDemand({
    distanceKm: evaluation.distanceKm,
    asked: evaluation.asked,
    tariffFare: evaluation.tariffFare,
    hour: evaluation.hour,
    zone: evaluation.zone || 'urban',
  });

  const hasValidRouteBand =
    routeBand !== null &&
    typeof routeBand === 'object' &&
    routeBand.maxDistanceKm !== null &&
    routeBand.maxDistanceKm !== undefined &&
    routeBand.maxDistanceKm !== '' &&
    Number.isFinite(Number(routeBand.maxDistanceKm)) &&
    Number(routeBand.maxDistanceKm) > 0;

  const detourCheck = hasValidRouteBand
    ? evaluateRouteDetourBand(
        {
          distanceKm: evaluation.distanceKm,
          maxAlternateKm: Number(routeBand.maxDistanceKm),
          asked: evaluation.asked,
          nightFactor: evaluation.nightFactor ?? 1,
          bags: evaluation.bags ?? 0,
        },
        config,
      )
    : null;

  const jurisdiction = resolvePuneRtoJurisdiction(vehicleNumber);

  const actionableInsights = [];

  if (returnFareCheck.detected) {
    actionableInsights.push({
      code: 'daytime_half_return',
      severity: 'alert',
      text: returnFareCheck.explanation.en,
      message: returnFareCheck.explanation,
    });
  }

  // Urban 11:00–11:59 pm premature night surcharge check (when not already caught as 1.5x return)
  if (
    !returnFareCheck.detected &&
    (evaluation.zone || 'urban') === 'urban' &&
    evaluation.hour === 23 &&
    Number.isFinite(Number(evaluation.tariffFare)) &&
    Number(evaluation.tariffFare) > 0 &&
    Number(evaluation.asked) >= Math.round(Number(evaluation.tariffFare) * 1.2)
  ) {
    const premMsg = {
      en: `Inside Pune/PCMC municipal limits at 11:00–11:59 pm, regular daytime tariff (₹${evaluation.tariffFare}) applies. Urban +25% night surcharge starts strictly at 12:00 am midnight.`,
      mr: `पुणे/पिंपरी-चिंचवड मनपा हद्दीत रात्री ११:०० ते ११:५९ दरम्यान नियमित दिवसाचे भाडे (₹${evaluation.tariffFare}) लागू होते. शहरातील +२५% रात्रीचा अधिभार रात्री ठीक १२:०० नंतरच सुरू होतो.`,
      hi: `पुणे/पीसीएमसी सीमा के भीतर रात 11:00–11:59 बजे नियमित दिन का किराया (₹${evaluation.tariffFare}) लागू होता है। शहरी +25% रात्रि अधिभार ठीक रात 12:00 बजे शुरू होता है।`,
    };
    actionableInsights.push({
      code: 'premature_urban_night',
      severity: 'warning',
      text: premMsg.en,
      message: premMsg,
    });
  }

  if (detourCheck) {
    if (detourCheck.status === 'explained_by_alternate_route') {
      actionableInsights.push({
        code: 'explained_by_alternate_route',
        severity: 'info',
        text: detourCheck.summary.en,
        message: detourCheck.summary,
      });
    } else if (detourCheck.status === 'exceeds_all_valid_routes') {
      actionableInsights.push({
        code: 'exceeds_all_valid_routes',
        severity: 'alert',
        text: detourCheck.summary.en,
        message: detourCheck.summary,
      });
    }
  }

  if (jurisdiction.validFormat) {
    if (jurisdiction.isLocalPuneAutoPermit) {
      const localMsg = {
        en: `Vehicle ${jurisdiction.normalizedPlate} falls under ${jurisdiction.rtoOffice} (${jurisdiction.jurisdiction}). RTO WhatsApp helpline: ${jurisdiction.whatsappHelpline}.`,
        mr: `वाहन ${jurisdiction.normalizedPlate} हे ${jurisdiction.rtoOffice} (${jurisdiction.jurisdiction}) अंतर्गत येते. आरटीओ व्हॉट्सॲप तक्रार क्रमांक: ${jurisdiction.whatsappHelpline}.`,
        hi: `वाहन ${jurisdiction.normalizedPlate} ${jurisdiction.rtoOffice} (${jurisdiction.jurisdiction}) के अंतर्गत पंजीकृत है। आरटीओ व्हाट्सएप हेल्पलाइन: ${jurisdiction.whatsappHelpline}।`,
      };
      actionableInsights.push({
        code: 'local_pune_rto',
        severity: 'info',
        text: localMsg.en,
        message: localMsg,
      });
    } else if (jurisdiction.warning) {
      const warnMsg = {
        en: `${jurisdiction.normalizedPlate} (${jurisdiction.rtoOffice}): ${jurisdiction.warning}`,
        mr: `${jurisdiction.normalizedPlate} (${jurisdiction.rtoOffice}): हे वाहन पुणे/पिंपरी-चिंचवड (MH-12/MH-14) बाहेरील नोंदणीकृत आहे; स्थानिक परवाना तपासा.`,
        hi: `${jurisdiction.normalizedPlate} (${jurisdiction.rtoOffice}): यह वाहन पुणे/पीसीएमसी (MH-12/MH-14) के बाहर पंजीकृत है; स्थानीय परमिट की जांच करें।`,
      };
      actionableInsights.push({
        code: 'permit_jurisdiction_warning',
        severity: 'warning',
        text: warnMsg.en,
        message: warnMsg,
      });
    }
  } else if (jurisdiction.warning) {
    const invalidMsg = {
      en: jurisdiction.warning,
      mr: 'वाहन क्रमांकाचे स्वरूप ओळखता आले नाही; कृपया नंबर प्लेटवरील अक्षरे व अंक पुन्हा तपासा.',
      hi: 'वाहन पंजीकरण संख्या का प्रारूप मान्य नहीं है; कृपया नंबर प्लेट के अक्षर और अंक जांचें।',
    };
    actionableInsights.push({
      code: 'invalid_plate_format',
      severity: 'warning',
      text: invalidMsg.en,
      message: invalidMsg,
    });
  }

  return {
    returnFareCheck,
    detourCheck,
    jurisdiction,
    actionableInsights,
  };
}
