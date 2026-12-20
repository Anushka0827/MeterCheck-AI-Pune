/**
 * @file lib/fare-agent.js
 * @description Multi-turn agentic fare & cab-dispute investigator for MeterCheck AI (Pune & PCMC).
 * Core Principle: "Gemini reasons. Deterministic software calculates. Verified sources establish the rules."
 *
 * Implements:
 * - 10 validated Gemini function-calling tools (`resolve_location`, `calculate_route`,
 *   `retrieve_tariff`, `calculate_expected_fare`, `extract_meter_reading`,
 *   `extract_vehicle_number`, `update_journey`, `investigate_discrepancy`,
 *   `prepare_complaint`, `retrieve_saved_journeys`).
 * - Canonical multi-turn `journeyState` management (partial deltas, location invalidation,
 *   luggage steppers, night hours, auto/cab strict separation, stateless undo history).
 * - Resilient deterministic NLU + real-routing fallback when `GEMINI_API_KEY` is absent or
 *   upstream Gemini fails, supporting English, Marathi, Hindi, Hinglish, and Marathi-English.
 * - Strict PII & secret redaction discipline (never logs queries, locations, plates, or complaints).
 */

import {
  LANGUAGE_METADATA,
  SUPPORTED_LANGUAGES,
  defaultAppConfig,
} from '../config/app-config.js';
import {
  OUTCOME_CODES,
  applyJourneyDelta,
  calculateExpectedFareForJourney,
  createInitialJourneyState,
  investigateJourneyDiscrepancy,
} from '../public/js/journey-state.js';
import { resolvePuneRtoJurisdiction } from '../public/js/pune-on-ground.js';
import {
  DEFAULT_TARIFF_CONFIG,
  buildComplaint,
  evaluateRide,
  formatRideDateTime,
} from '../public/js/tariff-engine.js';
import { detectPuneAutoGroundPatterns, evaluateCabDispute } from './cab-dispute-rules.js';
import { fetchWithReliability } from './fetch-with-retry.js';
import { readMeterWithGemini, validateOcrPayload } from './gemini-ocr.js';
import { defaultLogger, startTimer } from './logger.js';
import {
  computeDrivingRoute,
  detectPuneMunicipalZone,
  reverseGeocodeCoords,
  searchPlaces,
} from './maps-service.js';
import { parseIndianPlate, readPlateWithGemini } from './plate-ocr.js';

export const SUPPORTED_MODES = Object.freeze(['auto', 'cab']);
const MAX_QUERY_CHARS = 1200;
const MAX_TOOL_TURNS = 4;
const MAX_SERIALIZED_UNDO_HISTORY = 8;
const DEVANAGARI_DIGITS = '०१२३४५६७८९';

export const AGENT_TOOL_DECLARATIONS = Object.freeze([
  {
    name: 'resolve_location',
    description:
      'Resolve a Pune or Pimpri-Chinchwad landmark/place query via autocomplete search, or reverse-geocode GPS coordinates (lat, lng) into a readable Pune area name.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: {
          type: 'STRING',
          description: 'Place name or landmark query in Pune / PCMC (e.g. "Swargate", "Karve Nagar").',
        },
        lat: {
          type: 'NUMBER',
          nullable: true,
          description: 'Optional latitude for reverse geocoding.',
        },
        lng: {
          type: 'NUMBER',
          nullable: true,
          description: 'Optional longitude for reverse geocoding.',
        },
      },
    },
  },
  {
    name: 'calculate_route',
    description:
      'Compute road driving distance (km), estimated duration, coordinates, alternate route band, and municipal zone (PMC/PCMC urban vs outside rural) between pickup and destination.',
    parameters: {
      type: 'OBJECT',
      properties: {
        pickup: {
          type: 'STRING',
          description: 'Pickup landmark, station, or area in Pune / PCMC.',
        },
        destination: {
          type: 'STRING',
          description: 'Destination landmark, station, or area in Pune / PCMC.',
        },
      },
      required: ['pickup', 'destination'],
    },
  },
  {
    name: 'retrieve_tariff',
    description:
      'Retrieve the verified Pune & PCMC RTO 1 Sep 2026 auto-rickshaw tariff rules or cab upfront-booking consumer verification rules.',
    parameters: {
      type: 'OBJECT',
      properties: {
        vehicleCategory: {
          type: 'STRING',
          enum: ['auto', 'cab'],
          description: 'Vehicle category ("auto" or "cab").',
        },
      },
    },
  },
  {
    name: 'calculate_expected_fare',
    description:
      'Deterministically compute the expected fare and breakdown for the journey. Works with distanceKm ONLY for auto-rickshaws (amount demanded is NOT required) or upfrontAppFare for cabs. Never applies auto RTO tariffs to cabs.',
    parameters: {
      type: 'OBJECT',
      properties: {
        distanceKm: {
          type: 'NUMBER',
          nullable: true,
          description: 'Road distance in kilometres (> 0). Optional if already calculated in journey state.',
        },
        vehicleCategory: {
          type: 'STRING',
          enum: ['auto', 'cab'],
          description: 'Vehicle category ("auto" or "cab").',
        },
        municipalZone: {
          type: 'STRING',
          enum: ['urban', 'rural'],
          description: '"urban" inside Pune/PCMC limits, or "rural" outside municipal limits.',
        },
        rideDateTime: {
          type: 'STRING',
          description: 'Local ride date-time in ISO format YYYY-MM-DDTHH:mm.',
        },
        luggageCount: {
          type: 'INTEGER',
          description: 'Count of large luggage pieces (60x40 cm+, ₹3 each for auto).',
        },
        upfrontAppFare: {
          type: 'NUMBER',
          nullable: true,
          description: 'Upfront fare shown in cab booking app in INR (₹, required for cab expected fare).',
        },
        additionalCharges: {
          type: 'NUMBER',
          description: 'Verified receipted toll or parking charges in INR (₹).',
        },
      },
    },
  },
  {
    name: 'extract_meter_reading',
    description:
      'Extract the displayed Rupee (₹) fare from a passenger-uploaded auto-rickshaw meter photo in request context using Gemini Vision OCR without guessing.',
    parameters: {
      type: 'OBJECT',
      properties: {
        confirmExtraction: {
          type: 'BOOLEAN',
          description: 'Set true to run OCR on the meter photo attached in request context.',
        },
      },
    },
  },
  {
    name: 'extract_vehicle_number',
    description:
      'Extract or normalize an Indian vehicle registration number (e.g. MH-12-AB-1234) from a number plate photo in request context or raw plate text.',
    parameters: {
      type: 'OBJECT',
      properties: {
        rawPlateText: {
          type: 'STRING',
          nullable: true,
          description: 'Optional raw registration string mentioned by passenger if no photo was uploaded.',
        },
      },
    },
  },
  {
    name: 'update_journey',
    description:
      'Apply partial conversational updates to the canonical journey state (change pickup, destination, rideDateTime/night hour, add/remove luggage, switch auto/cab, update meterReading or amountDemanded, change language, or undo/reset).',
    parameters: {
      type: 'OBJECT',
      properties: {
        action: {
          type: 'STRING',
          enum: ['update', 'undo', 'reset'],
          description: '"update" (default) to modify fields, "undo" to revert last change, or "reset" to clear journey.',
        },
        pickup: { type: 'STRING', nullable: true },
        destination: { type: 'STRING', nullable: true },
        distanceKm: { type: 'NUMBER', nullable: true },
        rideDateTime: { type: 'STRING', nullable: true },
        municipalZone: { type: 'STRING', enum: ['urban', 'rural'], nullable: true },
        luggageCount: { type: 'INTEGER', nullable: true },
        luggageDelta: {
          type: 'INTEGER',
          nullable: true,
          description: 'Relative bag count adjustment (e.g. +2 for "add 2 bags", -1 for "remove 1 bag").',
        },
        vehicleCategory: { type: 'STRING', enum: ['auto', 'cab'], nullable: true },
        meterReading: { type: 'NUMBER', nullable: true },
        amountDemanded: { type: 'NUMBER', nullable: true },
        upfrontAppFare: { type: 'NUMBER', nullable: true },
        additionalCharges: { type: 'NUMBER', nullable: true },
        acSurchargeDemanded: { type: 'BOOLEAN', nullable: true },
        vehicleRegistration: { type: 'STRING', nullable: true },
        preferredLanguage: { type: 'STRING', enum: ['en', 'hi', 'mr'], nullable: true },
      },
    },
  },
  {
    name: 'investigate_discrepancy',
    description:
      'Run deterministic non-accusatory discrepancy verification comparing expected fare, displayed meter reading, and amount demanded across the 6 official outcome categories.',
    parameters: {
      type: 'OBJECT',
      properties: {
        amountDemanded: {
          type: 'NUMBER',
          nullable: true,
          description: 'Total fare demanded by the driver in INR (₹).',
        },
        meterReading: {
          type: 'NUMBER',
          nullable: true,
          description: 'Displayed auto-rickshaw meter reading in INR (₹).',
        },
        upfrontAppFare: {
          type: 'NUMBER',
          nullable: true,
          description: 'Upfront booked cab fare in INR (₹).',
        },
        additionalCharges: {
          type: 'NUMBER',
          nullable: true,
          description: 'Verified receipted toll/parking charges in INR (₹).',
        },
        acSurchargeDemanded: {
          type: 'BOOLEAN',
          nullable: true,
          description: 'True if cab driver demanded an unauthorized extra AC surcharge.',
        },
      },
    },
  },
  {
    name: 'prepare_complaint',
    description:
      'Prepare an editable, localized Pune RTO / Transport WhatsApp (918275330101) grievance draft with exact deterministic figures. Never auto-submits.',
    parameters: {
      type: 'OBJECT',
      properties: {
        language: {
          type: 'STRING',
          enum: ['en', 'mr', 'hi'],
          description: 'Language for the complaint draft.',
        },
        vehicleRegistration: {
          type: 'STRING',
          nullable: true,
          description: 'Optional vehicle registration number.',
        },
      },
    },
  },
  {
    name: 'retrieve_saved_journeys',
    description:
      'Retrieve opt-in saved journeys for the authenticated user session so the passenger can reference or compare past Pune rides.',
    parameters: {
      type: 'OBJECT',
      properties: {
        limit: {
          type: 'INTEGER',
          description: 'Maximum number of recent saved journeys to return (1-25).',
        },
      },
    },
  },
]);

/**
 * Pune & Pimpri-Chinchwad multilingual gazetteer for deterministic NLU and offline route fallback.
 */
const PUNE_GAZETTEER = Object.freeze([
  {
    canonical: 'Hinjewadi Phase 3',
    lat: 18.5825,
    lng: 73.6889,
    patterns: [/hinj[ea]wadi\s*phase\s*3/i, /हिंजवडी\s*फेज\s*3/i],
  },
  {
    canonical: 'Hinjewadi Phase 2',
    lat: 18.5973,
    lng: 73.7186,
    patterns: [/hinj[ea]wadi\s*phase\s*2/i, /हिंजवडी\s*फेज\s*2/i],
  },
  {
    canonical: 'Hinjewadi Phase 1',
    lat: 18.5913,
    lng: 73.7389,
    patterns: [/hinj[ea]wadi\s*phase\s*1/i, /हिंजवडी\s*फेज\s*1/i],
  },
  {
    canonical: 'Hinjewadi',
    lat: 18.5913,
    lng: 73.7389,
    patterns: [/\bhinj[ea]wadi\b/i, /हिंजवडी/, /हिंजेवाडी/],
  },
  {
    canonical: 'Shivajinagar Metro Station',
    lat: 18.5314,
    lng: 73.8446,
    patterns: [/shivajinagar\s*metro(?:\s*station)?/i, /शिवाजीनगर\s*मेट्रो/],
  },
  {
    canonical: 'Shivajinagar',
    lat: 18.5314,
    lng: 73.8446,
    patterns: [/\bshivaji\s*nagar\b/i, /\bshivajinagar\b/i, /शिवाजीनगर/, /शिवाजी\s*नगर/],
  },
  {
    canonical: 'Pune Railway Station',
    lat: 18.5289,
    lng: 73.8744,
    patterns: [/pune\s*(?:railway\s*)?station/i, /पुणे\s*(?:रेल्वे\s*)?स्टेशन/],
  },
  {
    canonical: 'Swargate',
    lat: 18.5018,
    lng: 73.8636,
    patterns: [/\bswargate(?:\s*bus\s*stand)?\b/i, /स्वारगेट/],
  },
  {
    canonical: 'Kothrud',
    lat: 18.5074,
    lng: 73.8077,
    patterns: [/\bkothrud(?:\s*stand|\s*depot)?\b/i, /कोथरूड/, /कोथरुड/],
  },
  {
    canonical: 'Karve Nagar',
    lat: 18.4896,
    lng: 73.8199,
    patterns: [/\bkarve\s*nagar\b/i, /\bkarvenagar\b/i, /कर्वे\s*नगर/, /कर्वेनगर/],
  },
  {
    canonical: 'Hadapsar',
    lat: 18.5089,
    lng: 73.9259,
    patterns: [/\bhadapsar(?:\s*gadital)?\b/i, /हडपसर/],
  },
  {
    canonical: 'Magarpatta',
    lat: 18.5158,
    lng: 73.9272,
    patterns: [/\bmagarpatta(?:\s*city)?\b/i, /मगरपट्टा/],
  },
  {
    canonical: 'Kharadi',
    lat: 18.5515,
    lng: 73.9498,
    patterns: [/\bkharadi(?:\s*eon(?:\s*it\s*park)?)?\b/i, /खराडी/],
  },
  {
    canonical: 'Viman Nagar',
    lat: 18.5679,
    lng: 73.9143,
    patterns: [/\bviman\s*nagar\b/i, /\bvimannagar\b/i, /विमान\s*नगर/, /विमाननगर/],
  },
  {
    canonical: 'Pune Airport',
    lat: 18.5821,
    lng: 73.9197,
    patterns: [/\b(?:pune\s*)?airport\b/i, /\blohegaon\b/i, /विमानतळ/, /एयरपोर्ट/, /लोहगाव/],
  },
  {
    canonical: 'Wakad',
    lat: 18.5987,
    lng: 73.7604,
    patterns: [/\bwakad(?:\s*chowk)?\b/i, /वाकड/],
  },
  {
    canonical: 'Baner',
    lat: 18.559,
    lng: 73.7868,
    patterns: [/\bbaner(?:\s*road)?\b/i, /बाणेर/, /बानेर/],
  },
  {
    canonical: 'Balewadi',
    lat: 18.5756,
    lng: 73.7722,
    patterns: [/\bbalewadi\b/i, /बालेवाडी/],
  },
  {
    canonical: 'Aundh',
    lat: 18.558,
    lng: 73.8075,
    patterns: [/\baundh\b/i, /औंध/],
  },
  {
    canonical: 'Pashan',
    lat: 18.5415,
    lng: 73.7925,
    patterns: [/\bpashan\b/i, /पाषाण/],
  },
  {
    canonical: 'Bavdhan',
    lat: 18.5135,
    lng: 73.7799,
    patterns: [/\bbavdhan\b/i, /बावधन/],
  },
  {
    canonical: 'Warje',
    lat: 18.4865,
    lng: 73.7968,
    patterns: [/\bwarje\b/i, /वारजे/],
  },
  {
    canonical: 'Katraj',
    lat: 18.4529,
    lng: 73.8652,
    patterns: [/\bkatraj(?:\s*chowk)?\b/i, /कात्रज/],
  },
  {
    canonical: 'Deccan Gymkhana',
    lat: 18.5167,
    lng: 73.8415,
    patterns: [/\bdeccan(?:\s*gymkhana)?\b/i, /डेक्कन/],
  },
  {
    canonical: 'FC Road',
    lat: 18.5236,
    lng: 73.8416,
    patterns: [/\bfc\s*road\b/i, /\bfergusson\s*college\s*road\b/i, /एफसी\s*रोड/],
  },
  {
    canonical: 'JM Road',
    lat: 18.5223,
    lng: 73.8474,
    patterns: [/\bjm\s*road\b/i, /जेएम\s*रोड/],
  },
  {
    canonical: 'Koregaon Park',
    lat: 18.5362,
    lng: 73.894,
    patterns: [/\bkoregaon\s*park\b/i, /कोरेगाव\s*पार्क/],
  },
  {
    canonical: 'Kalyani Nagar',
    lat: 18.5463,
    lng: 73.9033,
    patterns: [/\bkalyani\s*nagar\b/i, /कल्याणी\s*नगर/],
  },
  {
    canonical: 'Camp',
    lat: 18.5136,
    lng: 73.8789,
    patterns: [/\bpune\s*camp\b/i, /\bmg\s*road\b/i, /कॅम्प/],
  },
  {
    canonical: 'Yerwada',
    lat: 18.5529,
    lng: 73.8796,
    patterns: [/\byerwada\b/i, /\byerawada\b/i, /येरवडा/],
  },
  {
    canonical: 'Pimpri',
    lat: 18.6298,
    lng: 73.7997,
    patterns: [/\bpimpri\b/i, /पिंपरी/],
  },
  {
    canonical: 'Chinchwad',
    lat: 18.6492,
    lng: 73.7707,
    patterns: [/\bchinchwad\b/i, /चिंचवड/],
  },
  {
    canonical: 'Akurdi',
    lat: 18.6505,
    lng: 73.7785,
    patterns: [/\bakurdi\b/i, /आकुर्डी/],
  },
  {
    canonical: 'Nigdi',
    lat: 18.6656,
    lng: 73.7709,
    patterns: [/\bnigdi\b/i, /निगडी/],
  },
  {
    canonical: 'Bhosari',
    lat: 18.6298,
    lng: 73.8477,
    patterns: [/\bbhosari\b/i, /भोसरी/],
  },
  {
    canonical: 'Pimple Saudagar',
    lat: 18.5982,
    lng: 73.7924,
    patterns: [/\bpimple\s*saudagar\b/i, /पिंपळे\s*सौदागर/],
  },
  {
    canonical: 'Wagholi',
    lat: 18.5808,
    lng: 73.9787,
    patterns: [/\bwagholi\b/i, /वाघोली/],
  },
  {
    canonical: 'Kondhwa',
    lat: 18.4771,
    lng: 73.8907,
    patterns: [/\bkondhwa\b/i, /कोंढवा/],
  },
  {
    canonical: 'Sinhagad Road',
    lat: 18.4795,
    lng: 73.8245,
    patterns: [/\bsinhagad\s*road\b/i, /सिंहगड\s*रोड/],
  },
  {
    canonical: 'Chakan',
    lat: 18.7606,
    lng: 73.8636,
    patterns: [/\bchakan\b/i, /चाकण/],
  },
]);

const KNOWN_CORRIDOR_KM = Object.freeze({
  'Swargate->Kothrud': 6.8,
  'Kothrud->Swargate': 6.8,
  'Swargate->Karve Nagar': 6.4,
  'Karve Nagar->Swargate': 6.4,
  'Shivajinagar->Kothrud': 6.2,
  'Kothrud->Shivajinagar': 6.2,
  'Shivajinagar Metro Station->Kothrud': 6.2,
  'Baner->Kothrud': 8.4,
  'Kothrud->Baner': 8.4,
  'Hinjewadi->Hadapsar': 26,
  'Hinjewadi Phase 1->Hadapsar': 26,
  'Hadapsar->Hinjewadi': 26,
  'Pune Railway Station->Hinjewadi': 18.5,
  'Hinjewadi->Pune Railway Station': 18.5,
  'Swargate->Pune Airport': 13.4,
  'Pune Airport->Swargate': 13.4,
  'Wakad->Pune Airport': 21.5,
  'Hinjewadi->Viman Nagar': 23.8,
});

function createHttpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function hasOwn(obj, key) {
  return Boolean(obj && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key));
}

function normalizeIndicDigits(input) {
  if (typeof input !== 'string' || input.length === 0) return '';
  return input.replace(/[०-९]/g, (ch) => {
    const idx = DEVANAGARI_DIGITS.indexOf(ch);
    return idx >= 0 ? String(idx) : ch;
  });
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

function findGazetteerPlace(text) {
  if (!text || typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  for (const entry of PUNE_GAZETTEER) {
    if (entry.canonical.toLowerCase() === trimmed.toLowerCase()) {
      return entry;
    }
    if (entry.patterns.some((re) => re.test(trimmed))) {
      return entry;
    }
  }
  return null;
}

function scanOrderedGazetteerPlaces(text) {
  const hits = [];
  for (const entry of PUNE_GAZETTEER) {
    let earliestIdx = Infinity;
    for (const re of entry.patterns) {
      const m = re.exec(text);
      if (m && m.index < earliestIdx) {
        earliestIdx = m.index;
      }
    }
    if (earliestIdx < Infinity) {
      hits.push({ entry, index: earliestIdx });
    }
  }
  hits.sort((a, b) => a.index - b.index);

  // Deduplicate overlapping canonical places (e.g. "Shivajinagar Metro Station" vs "Shivajinagar")
  const deduped = [];
  for (const hit of hits) {
    const overlapsExisting = deduped.some(
      (prev) =>
        Math.abs(prev.index - hit.index) <= 4 &&
        (prev.entry.canonical.includes(hit.entry.canonical) ||
          hit.entry.canonical.includes(prev.entry.canonical)),
    );
    if (!overlapsExisting) {
      deduped.push(hit);
    }
  }
  return deduped.map((h) => h.entry);
}

function buildOfflineFallbackRoute(originText, destText) {
  const fromPlace = findGazetteerPlace(originText);
  const toPlace = findGazetteerPlace(destText);
  if (!fromPlace || !toPlace) {
    return null;
  }

  const originCoords = { lat: fromPlace.lat, lng: fromPlace.lng };
  const destinationCoords = { lat: toPlace.lat, lng: toPlace.lng };
  const corridorKey = `${fromPlace.canonical}->${toPlace.canonical}`;

  let distanceKm = KNOWN_CORRIDOR_KM[corridorKey] ?? null;
  if (distanceKm === null) {
    const toRad = (deg) => (deg * Math.PI) / 180;
    const dLat = toRad(toPlace.lat - fromPlace.lat);
    const dLng = toRad(toPlace.lng - fromPlace.lng);
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(fromPlace.lat)) * Math.cos(toRad(toPlace.lat)) * Math.sin(dLng / 2) ** 2;
    const straightKm = 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    distanceKm = Math.max(1.2, Math.round(straightKm * 1.28 * 10) / 10);
  }

  const durationMinutes = Math.max(4, Math.round(distanceKm * 3));
  const durationText =
    durationMinutes < 60
      ? `${durationMinutes} min`
      : `${Math.floor(durationMinutes / 60)} hr ${durationMinutes % 60} min`;

  return {
    provider: 'pune-corridor-fallback',
    distanceKm,
    durationMinutes,
    durationText,
    encodedPolyline: '',
    originLabel: fromPlace.canonical,
    destinationLabel: toPlace.canonical,
    originCoords,
    destinationCoords,
    routeBand: {
      minDistanceKm: distanceKm,
      maxDistanceKm: Math.round(distanceKm * 1.1 * 10) / 10,
      alternativeCount: 1,
      trafficDelayMinutes: 0,
    },
    suggestedZone: detectPuneMunicipalZone({ originCoords, destinationCoords }),
  };
}

function resolveDatePrefix(existingRideDateTime) {
  if (typeof existingRideDateTime === 'string') {
    const m = existingRideDateTime.match(/^(\d{4}-\d{2}-\d{2})T/);
    if (m) return m[1];
  }
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(
    now.getDate(),
  ).padStart(2, '0')}`;
}

function parseSpokenOrTypedTime(normalizedText, baseRideDateTime = '') {
  if (!normalizedText) return null;
  const datePart = resolveDatePrefix(baseRideDateTime);

  if (/\bmidnight\b|मध्यरात्री|आधी\s*रात/i.test(normalizedText)) {
    return `${datePart}T00:00`;
  }

  const indicTimeMatch = normalizedText.match(
    /(?:(रात्री|रात|पहाटे|सकाळी|सुबह|दुपारी|दोपहर|संध्याकाळी|शाम)\s*(?:च्या|ला|को)?\s*)?(\d{1,2})(?::(\d{2}))?\s*(?:वाजता|बजे)/i,
  );
  if (indicTimeMatch) {
    const period = (indicTimeMatch[1] || '').trim();
    let hour = Number.parseInt(indicTimeMatch[2], 10);
    const minute = indicTimeMatch[3] ? Number.parseInt(indicTimeMatch[3], 10) : 0;
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      if (/रात्री|रात/.test(period)) {
        if (hour === 12) hour = 0;
        else if (hour >= 6 && hour <= 11) hour += 12;
      } else if (/पहाटे|सकाळी|सुबह/.test(period)) {
        if (hour === 12) hour = 0;
      } else if (/दुपारी|दोपहर|संध्याकाळी|शाम/.test(period)) {
        if (hour >= 1 && hour < 12) hour += 12;
      }
      return `${datePart}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
    }
  }

  const amPmMatch = normalizedText.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)\b/i);
  if (amPmMatch) {
    let hour = Number.parseInt(amPmMatch[1], 10);
    const minute = amPmMatch[2] ? Number.parseInt(amPmMatch[2], 10) : 0;
    const isPm = amPmMatch[3].toLowerCase().startsWith('p');
    if (hour >= 1 && hour <= 12 && minute >= 0 && minute <= 59) {
      if (!isPm && hour === 12) hour = 0;
      else if (isPm && hour < 12) hour += 12;
      return `${datePart}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
    }
  }

  return null;
}

function cleanCapturedLocationPhrase(rawPhrase) {
  if (!rawPhrase) return '';
  const cleaned = String(rawPhrase)
    .replace(/\b(?:hai|he|aahe|ahe|please|plz|now|only|actually)\b/gi, '')
    .replace(/(?:आहे|है|करा|करो|ला|पर्यंत|कडे)$/u, '')
    .replace(/^[\s:,-]+|[\s:,-]+$/g, '')
    .trim();
  if (!cleaned) return '';
  const known = findGazetteerPlace(cleaned);
  return known ? known.canonical : cleaned;
}

/**
 * Deterministic multi-turn NLU parser handling English, Marathi, Hindi, Hinglish,
 * and Marathi-English conversational adjustments without needing an LLM.
 *
 * @param {string} rawQuery
 * @param {object} baseState
 */
export function parseMultiTurnJourneyNlu(rawQuery, baseState = {}) {
  const normalizedText = normalizeIndicDigits(String(rawQuery || '').trim());
  const intent = {
    action: 'update',
    patch: {},
    wantsComplaint: false,
    wantsSavedJourneys: false,
    wantsTariffInfo: false,
    offAppDemand: false,
    unreceiptedToll: false,
  };

  if (!normalizedText) {
    return intent;
  }

  // 1. Undo / Reset commands
  if (
    /^(?:undo|go\s*back|revert(?:\s+last(?:\s+change)?)?)\b/i.test(normalizedText) ||
    /(?:^|\s)(?:undo\s*करा|undo\s*करो|मागे\s*घ्या|परत\s*आधीचे|वापस\s*करो)(?:\s|$)/i.test(
      normalizedText,
    )
  ) {
    intent.action = 'undo';
    return intent;
  }

  if (
    /^(?:reset|start\s*over|clear\s*journey|new\s*journey)\b/i.test(normalizedText) ||
    /(?:नवीन\s*प्रवास\s*सुरु|प्रवास\s*रीसेट|फिर\s*से\s*शुरू)/i.test(normalizedText)
  ) {
    intent.action = 'reset';
    return intent;
  }

  // 2. Saved journeys / complaint / tariff rule intents
  if (
    /(?:saved\s+journeys?|recent\s+journeys?|my\s+(?:past|saved|recent)\s+(?:trips?|rides?|journeys?)|माझे\s*(?:सेव्ह|जुने)\s*प्रवास|मेरी\s*(?:सेव|पिछली)\s*यात्रा)/i.test(
      normalizedText,
    )
  ) {
    intent.wantsSavedJourneys = true;
  }

  if (
    /(?:prepare\s+(?:a\s+)?complaint|draft\s+(?:a\s+)?complaint|whatsapp\s+complaint|तक्रार\s*(?:तयार|ड्राफ्ट)|शिकायत\s*(?:तैयार|ड्राफ्ट))/i.test(
      normalizedText,
    )
  ) {
    intent.wantsComplaint = true;
  }

  if (
    /(?:what\s+is\s+the\s+(?:official\s+)?tariff|rto\s+rules?|rate\s+card|आरटीओ\s*दरपत्रक|टैरिफ\s*नियम)/i.test(
      normalizedText,
    )
  ) {
    intent.wantsTariffInfo = true;
  }

  // 3. Language switch commands
  if (/(?:switch\s+to\s+marathi|speak\s+in\s+marathi|in\s+marathi\b|मराठीत\s*(?:सांगा|बोला))/i.test(normalizedText)) {
    intent.patch.preferredLanguage = 'mr';
  } else if (/(?:switch\s+to\s+hindi|speak\s+in\s+hindi|in\s+hindi\b|हिंदी\s*में\s*(?:बताओ|बोलो))/i.test(normalizedText)) {
    intent.patch.preferredLanguage = 'hi';
  } else if (/(?:switch\s+to\s+english|speak\s+in\s+english|in\s+english\b|इंग्रजीत\s*सांगा)/i.test(normalizedText)) {
    intent.patch.preferredLanguage = 'en';
  }

  // 4. Vehicle category switch ('auto' | 'cab')
  if (
    /(?:\bswitch\s+to\s+cab\b|\bchange\s+to\s+cab\b|\bcab\s+mode\b|\buber\b|\bola\b|\bcab\b|\btaxi\b|कॅब|कैब|टॅक्सी|टैक्सी)/i.test(
      normalizedText,
    )
  ) {
    intent.patch.vehicleCategory = 'cab';
  } else if (
    /(?:\bswitch\s+to\s+auto\b|\bchange\s+to\s+auto\b|\bauto[\s-]*rickshaw\b|\brickshaw\b|\bauto\s+mode\b|रिक्षा|ऑटो)/i.test(
      normalizedText,
    )
  ) {
    intent.patch.vehicleCategory = 'auto';
  }

  // 5. Municipal zone override
  if (
    /(?:outside\s+(?:city|municipal|pmc|pcmc)\s+limits|\brural\s+zone\b|मनपा\s*हद्दीबाहेर|महापालिका\s*हद्दीबाहेर|शहर\s*सीमा\s*के\s*बाहर)/i.test(
      normalizedText,
    )
  ) {
    intent.patch.municipalZone = 'rural';
  } else if (
    /(?:inside\s+(?:city|municipal|pmc|pcmc)\s+limits|\burban\s+zone\b|मनपा\s*हद्दीत|शहर\s*सीमा\s*के\s*भीतर)/i.test(
      normalizedText,
    )
  ) {
    intent.patch.municipalZone = 'urban';
  }

  // 6. Ride Date/Time / Night Hour
  const parsedRideTime = parseSpokenOrTypedTime(normalizedText, baseState?.rideDateTime);
  if (parsedRideTime) {
    intent.patch.rideDateTime = parsedRideTime;
  }

  // 7. Luggage adjustments (add / remove / explicit count)
  const addBagMatch =
    normalizedText.match(
      /(?:add|plus|extra|अजून|आणखी|और)\s*(\d+)\s*(?:large\s*)?(?:bags?|luggage|suitcases?|बॅग|बॅगा|बैग)/i,
    ) ||
    normalizedText.match(
      /(\d+)\s*(?:large\s*)?(?:bags?|luggage|बॅग|बॅगा|बैग)\s*(?:add|जोडा|वाढवा|जोड़ो)/i,
    );
  const removeBagMatch =
    normalizedText.match(
      /(?:remove|minus|drop|delete)\s*(\d+)\s*(?:large\s*)?(?:bags?|luggage|बॅग|बॅगा|बैग)/i,
    ) ||
    normalizedText.match(
      /(\d+)\s*(?:large\s*)?(?:bags?|luggage|बॅग|बॅगा|बैग)\s*(?:remove|कमी\s*करा|काढा|कम\s*करो|हटाओ)/i,
    );

  if (addBagMatch) {
    intent.patch.luggageDelta = Math.max(1, Number.parseInt(addBagMatch[1], 10));
  } else if (removeBagMatch) {
    intent.patch.luggageDelta = -Math.max(1, Number.parseInt(removeBagMatch[1], 10));
  } else if (
    /(?:\bno\s+(?:bags?|luggage)\b|\bzero\s+bags?\b|\b0\s+bags?\b|बॅग\s*नाही|कोई\s*बैग\s*नहीं)/i.test(
      normalizedText,
    )
  ) {
    intent.patch.luggageCount = 0;
  } else {
    const absBagMatch = normalizedText.match(
      /(\d+)\s*(?:large\s*)?(?:bags?|luggage|suitcases?|बॅग|बॅगा|बैग)/i,
    );
    if (absBagMatch) {
      intent.patch.luggageCount = Math.max(0, Number.parseInt(absBagMatch[1], 10));
    }
  }

  // 8. Vehicle Registration Number in text
  const plateCandidateMatch = normalizedText.match(
    /\b([A-Za-z]{2}[\s.-]*\d{1,2}[\s.-]*[A-Za-z]{1,3}[\s.-]*\d{1,4}|\d{2}[\s.-]*BH[\s.-]*\d{4}[\s.-]*[A-Za-z]{1,2})\b/i,
  );
  if (plateCandidateMatch) {
    const parsedPlate = parseIndianPlate(plateCandidateMatch[1]);
    if (parsedPlate.plate) {
      intent.patch.vehicleRegistration = parsedPlate.plate;
    }
  }

  // 9. Explicit km distance if stated directly
  const kmMatch = normalizedText.match(
    /(\d+(?:\.\d+)?)\s*(?:km\b|kms\b|kilometers?\b|kilometres?\b|किमी|किलोमीटर)/i,
  );
  if (kmMatch) {
    const kmVal = Number(kmMatch[1]);
    if (Number.isFinite(kmVal) && kmVal > 0) {
      intent.patch.distanceKm = kmVal;
    }
  }

  // 10. Cab AC surcharge / off-app coercion flags
  if (
    /(?:extra\s+(?:for\s+)?ac\b|ac\s+(?:charge|surcharge|extra)|refused\s+ac|एसी\s*साठी\s*(?:वेगळे|जादा|अतिरिक्त)|एसी\s*के\s*(?:अलग|अतिरिक्त))/i.test(
      normalizedText,
    )
  ) {
    intent.patch.acSurchargeDemanded = true;
  }
  if (/(?:off[\s-]*app|cancel\s+(?:the\s+)?app|extra\s+cash|ॲपबाहेर|ऑफ[\s-]*ऐप)/i.test(normalizedText)) {
    intent.offAppDemand = true;
  }
  if (/(?:without\s+receipt|unreceipted\s+toll|पावतीशिवाय\s*टोल|बिना\s*रसीद\s*टोल)/i.test(normalizedText)) {
    intent.unreceiptedToll = true;
  }

  // 11. Pickup & Destination extraction (supports partial single-end updates AND full pairs)
  const destOnlyMatch =
    normalizedText.match(
      /(?:^|\b)(?:actually\s+)?(?:change\s+|update\s+|set\s+)?(?:destination|drop(?:\s+location)?)\s*(?:to|is|=|:)?\s+([A-Za-z\u0900-\u097F0-9\s]+?)(?:\s+(?:hai|he|aahe|ahe|आहे|है|करा|करो|please)\b|[,.!?]|$)/i,
    ) ||
    normalizedText.match(
      /(?:ड्रॉप|डेस्टिनेशन|गंतव्य)\s+([A-Za-z\u0900-\u097F0-9\s]+?)(?:\s*(?:आहे|है|करा|करो)|[,.!?]|$)/i,
    );

  const pickupOnlyMatch =
    normalizedText.match(
      /(?:^|\b)(?:actually\s+)?(?:change\s+|update\s+|set\s+)?(?:pickup|origin|start(?:\s+location)?)\s*(?:to|is|=|:)?\s+([A-Za-z\u0900-\u097F0-9\s]+?)(?:\s+(?:hai|he|aahe|ahe|आहे|है|करा|करो|please)\b|[,.!?]|$)/i,
    ) ||
    normalizedText.match(
      /(?:पिकअप|सुरुवात)\s+([A-Za-z\u0900-\u097F0-9\s]+?)(?:\s*(?:आहे|है|करा|करो)|[,.!?]|$)/i,
    );

  if (destOnlyMatch && !pickupOnlyMatch) {
    const destClean = cleanCapturedLocationPhrase(destOnlyMatch[1]);
    if (destClean) {
      intent.patch.destination = destClean;
    }
  } else if (pickupOnlyMatch && !destOnlyMatch) {
    const pickupClean = cleanCapturedLocationPhrase(pickupOnlyMatch[1]);
    if (pickupClean) {
      intent.patch.pickup = pickupClean;
    }
  } else {
    const orderedPlaces = scanOrderedGazetteerPlaces(normalizedText);
    if (orderedPlaces.length >= 2) {
      const reversedToFrom =
        /\bto\s+[A-Za-z\s]+?\s+from\s+/i.test(normalizedText) &&
        normalizedText.toLowerCase().indexOf('to ') < normalizedText.toLowerCase().indexOf(' from ');
      if (reversedToFrom) {
        intent.patch.destination = orderedPlaces[0].canonical;
        intent.patch.pickup = orderedPlaces[1].canonical;
      } else {
        intent.patch.pickup = orderedPlaces[0].canonical;
        intent.patch.destination = orderedPlaces[1].canonical;
      }
    } else if (orderedPlaces.length === 1) {
      const singlePlace = orderedPlaces[0].canonical;
      if (/(?:वरून|वरुन|हून|पासून|\bfrom\s+|\bse\s+|से\s+)/i.test(normalizedText)) {
        intent.patch.pickup = singlePlace;
      } else if (
        /(?:ला\s*जायचं|कडे\s*जायचं|जायचं\s*आहे|जाना\s*है|\bgoing\s+to\b|\bto\s+)/i.test(
          normalizedText,
        )
      ) {
        intent.patch.destination = singlePlace;
      }
    } else {
      // Fallback preposition pair for arbitrary Pune locality names outside static gazetteer
      const enFromTo = normalizedText.match(
        /\bfrom\s+([A-Za-z][A-Za-z0-9\s]{1,40}?)\s+to\s+([A-Za-z][A-Za-z0-9\s]{1,40}?)(?:\s+(?:at|in|driver|meter|asking|asked|for|on)\b|[,.!?]|$)/i,
      );
      if (enFromTo) {
        const p = cleanCapturedLocationPhrase(enFromTo[1]);
        const d = cleanCapturedLocationPhrase(enFromTo[2]);
        if (p) intent.patch.pickup = p;
        if (d) intent.patch.destination = d;
      }
    }
  }

  // 12. Fare & Meter numeric extraction (after stripping times, km, bags, and plates!)
  const scrubbedForMoney = normalizedText
    .replace(/\b([A-Za-z]{2}[\s.-]*\d{1,2}[\s.-]*[A-Za-z]{1,3}[\s.-]*\d{1,4})\b/gi, ' ')
    .replace(
      /(?:(रात्री|रात|पहाटे|सकाळी|सुबह|दुपारी|दोपहर|संध्याकाळी|शाम)\s*(?:च्या|ला|को)?\s*)?\d{1,2}(?::\d{2})?\s*(?:वाजता|बजे|am|pm|a\.m\.|p\.m\.)/gi,
      ' ',
    )
    .replace(/\b\d+(?:\.\d+)?\s*(?:km\b|kms\b|kilometers?\b|kilometres?\b|किमी|किलोमीटर)/gi, ' ')
    .replace(/\b\d+\s*(?:large\s*)?(?:bags?|luggage|suitcases?|बॅग|बॅगा|बैग)/gi, ' ')
    .replace(/\bphase\s*\d+\b/gi, ' ')
    .replace(/फेज\s*\d+/g, ' ')
    .replace(/\b918275330101\b|\b8275330101\b/g, ' ');

  const meterMatch =
    scrubbedForMoney.match(
      /(?:meter|मीटर)(?:\s*(?:reading|shows|is|वर|दिखा\s*रहा\s*है|दाखवत\s*आहे|दाखवतंय|to|:))?\s*₹?\s*(\d+(?:\.\d+)?)/i,
    ) ||
    scrubbedForMoney.match(/₹?\s*(\d+(?:\.\d+)?)\s*(?:on\s+meter|मीटरवर)/i);
  if (meterMatch) {
    const meterVal = Number(meterMatch[1]);
    if (Number.isFinite(meterVal) && meterVal >= 0) {
      intent.patch.meterReading = meterVal;
    }
  }

  const upfrontMatch = scrubbedForMoney.match(
    /(?:uber|ola|rapido|app(?:\s*fare)?|booked(?:\s*fare)?|upfront(?:\s*fare)?|ॲप\s*भाडे|बुक(?:िंग)?\s*भाडे|ऐप\s*किराया)\s*(?:showed|shows|was|is|:)?\s*₹?\s*(\d+(?:\.\d+)?)/i,
  );
  if (upfrontMatch) {
    const upfrontVal = Number(upfrontMatch[1]);
    if (Number.isFinite(upfrontVal) && upfrontVal > 0) {
      intent.patch.upfrontAppFare = upfrontVal;
    }
  }

  const extraChargeMatch = scrubbedForMoney.match(
    /(?:additional\s*charges?|extra\s*toll|toll|parking|टोल|पार्किंग)\s*(?:of|is|:)?\s*₹?\s*(\d+(?:\.\d+)?)/i,
  );
  if (extraChargeMatch) {
    const extraVal = Number(extraChargeMatch[1]);
    if (Number.isFinite(extraVal) && extraVal >= 0) {
      intent.patch.additionalCharges = extraVal;
    }
  }

  // Strip matched meter/upfront/extra substrings before scanning for amountDemanded
  let scrubbedForAsked = scrubbedForMoney;
  if (meterMatch) scrubbedForAsked = scrubbedForAsked.replace(meterMatch[0], ' ');
  if (upfrontMatch) scrubbedForAsked = scrubbedForAsked.replace(upfrontMatch[0], ' ');
  if (extraChargeMatch) scrubbedForAsked = scrubbedForAsked.replace(extraChargeMatch[0], ' ');

  const askedPatterns = [
    /(?:asking|asked|demanded|demanding|quoted|quoting|wants|charging)\s*(?:for\s*|me\s*)?(?:₹|rs\.?\s*)?(\d+(?:\.\d+)?)/i,
    /(?:driver|ड्रायव्हर|ड्राइवर|चालक|रिक्षावाला|ऑटोवाला)\s*(?:is\s*)?(?:₹|rs\.?\s*)?(\d+(?:\.\d+)?)\s*(?:rupees|rs\.?|रुपये|रुपए|रु\.?|मागतोय|मागतायत|मागितले|मांग)?/i,
    /(\d+(?:\.\d+)?)\s*(?:rupees|rs\.?|रुपये|रुपए|रु\.?)?\s*(?:मागतोय|मागतायत|मागितले|मागत\s*आहे|मांग\s*रहा|मांगे)/i,
    /₹\s*(\d+(?:\.\d+)?)/,
    /(\d+(?:\.\d+)?)\s*(?:rupees|rs\.?|inr|रुपये|रुपए|रु\.?)/i,
  ];

  for (const pattern of askedPatterns) {
    const m = scrubbedForAsked.match(pattern);
    if (m) {
      const askedVal = Number(m[1]);
      if (Number.isFinite(askedVal) && askedVal >= 0) {
        intent.patch.amountDemanded = askedVal;
        break;
      }
    }
  }

  return intent;
}

function describeCabViolationsEn(flags = []) {
  const map = {
    unauthorized_ac_surcharge: 'Extra AC surcharge requested separately from booked fare',
    off_app_coercion: 'Off-app / extra cash request beyond booked fare',
    unreceipted_toll: 'Unreceipted toll or parking request',
    above_booked_fare: 'Requested amount exceeds +10% booked fare variance',
  };
  return flags.length > 0 ? flags.map((f) => map[f] || f).join('; ') : 'None flagged';
}

function describeCabViolationsMr(flags = []) {
  const map = {
    unauthorized_ac_surcharge: 'एसी (AC) साठी बुक केलेल्या भाड्याव्यतिरिक्त अतिरिक्त मागणी',
    off_app_coercion: 'ॲपबाहेर रोख पैसे / बुकिंगपेक्षा जादा भाड्याची मागणी',
    unreceipted_toll: 'पावतीशिवाय टोल किंवा पार्किंग शुल्काची मागणी',
    above_booked_fare: 'बुक केलेल्या भाड्यापेक्षा १०% सवलत मर्यादेबाहेर मागणी',
  };
  return flags.length > 0 ? flags.map((f) => map[f] || f).join('; ') : 'कोणताही नियमभंग आढळला नाही';
}

function describeCabViolationsHi(flags = []) {
  const map = {
    unauthorized_ac_surcharge: 'एसी (AC) के लिए बुक किराये से अलग अतिरिक्त शुल्क की मांग',
    off_app_coercion: 'ऐप के बाहर नकद भुगतान / बुकिंग से अधिक किराये की मांग',
    unreceipted_toll: 'बिना रसीद टोल या पार्किंग शुल्क की मांग',
    above_booked_fare: 'बुक किए गए किराये की +10% सीमा से अधिक मांग',
  };
  return flags.length > 0 ? flags.map((f) => map[f] || f).join('; ') : 'कोई उल्लंघन चिह्नित नहीं';
}

/**
 * Build an editable Pune RTO / Transport WhatsApp (`918275330101`) complaint draft in `en`, `mr`, or `hi`
 * using exact deterministic `₹` numbers. Never auto-submits.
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
    return { message: '', whatsappUrl: '', draftStatus: 'not_applicable', autoSubmitted: false };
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
    const built = buildComplaint(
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
    return {
      ...built,
      draftStatus: 'prepared_not_submitted',
      autoSubmitted: false,
    };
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
        'Pune RTO / Transport Helpline — Cab Fare Discrepancy & Booking Grievance',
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
        `Description: Cab driver requested ₹${evaluation.asked} against the upfront booked fare of ₹${evaluation.tariffFare} (${evaluation.verdictLabel}). Note: Submitted as a cab booking / consumer grievance alongside aggregator support (auto-rickshaw meter tariff cards do not govern cabs). Requesting appropriate transport department review.`,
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
              ? 'मीटर तपासणी आवश्यक'
              : 'कॅलिब्रेटेड मीटर'
            : 'जुन्या दराचे मीटर — २८ फेब्रुवारी २०२७ पर्यंत अधिकृत भाडेपत्रक लागू'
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
      `तपशील: ${evaluation.distanceKm ?? 'N/A'} किमी प्रवासासाठी अधिकृत पुणे आरटीओ भाडे ₹${evaluation.tariffFare} असताना रिक्षा चालकाने ₹${evaluation.asked} ची मागणी केली. कृपया पुणे आरटीओ नियमांनुसार योग्य ती कार्यवाही करावी.`,
      '',
      '[कृपया पाठवण्यापूर्वी रिक्षाच्या नंबर प्लेटचा फोटो सोबत जोडावा.]',
    ];
  } else {
    const zoneLabelHi =
      evaluation.zone === 'rural' ? 'नगर निगम सीमा के बाहर' : 'पुणे / पिंपरी-चिंचवड शहर सीमा के भीतर';
    const nightPct = Math.round(((evaluation.nightFactor || 1) - 1) * 100);
    const nightNoteHi = nightPct > 0 ? ` (${nightPct}% रात्रि अधिभार लागू)` : '';
    const meterObj = evaluation.meter || { provided: false };
    const meterLineHi = meterObj.provided
      ? `₹${meterObj.meter} (${
          meterObj.calibrated
            ? meterObj.flags?.length
              ? 'मीटर रीडिंग जांच आवश्यक'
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
      `विवरण: ${evaluation.distanceKm ?? 'N/A'} किमी यात्रा के लिए पुणे आरटीओ का आधिकारिक किराया ₹${evaluation.tariffFare} होने पर भी ऑटो ड्राइवर ने ₹${evaluation.asked} की मांग की। कृपया पुणे आरटीओ नियमों के तहत समीक्षा करें।`,
      '',
      '[कृपया भेजने से पहले ऑटो-रिक्शा की नंबर प्लेट की फोटो संलग्न करें।]',
    ];
  }

  const message = lines.join('\n');
  const whatsappUrl = `https://wa.me/${whatsappNumber}?text=${encodeURIComponent(message)}`;
  return {
    message,
    whatsappUrl,
    draftStatus: 'prepared_not_submitted',
    autoSubmitted: false,
  };
}

function classifyDiscrepancy({
  mode,
  evaluation,
  investigationResult,
  expectedFareResult,
  groundPatterns = [],
  routeProvider = null,
}) {
  if (!evaluation) {
    if (expectedFareResult?.status === 'ready') {
      return {
        classification: 'expected_fare_calculated',
        outcomeCode: investigationResult?.outcome || OUTCOME_CODES.ADDITIONAL_INFO_REQUIRED,
        confidence: 'high',
        uncertaintyNote:
          mode === 'cab'
            ? 'Expected cab fare reflects upfront booking quote plus verified charges; enter driver demand to check for discrepancy.'
            : `Expected Pune RTO auto fare calculated for ${expectedFareResult.distanceKm} km; share amount demanded or meter reading to verify.`,
      };
    }
    return {
      classification: 'insufficient_trip_parameters',
      outcomeCode: investigationResult?.outcome || OUTCOME_CODES.INSUFFICIENT_EVIDENCE,
      confidence: 'low',
      uncertaintyNote:
        'Exact fare comparison requires trip distance (or pickup/drop) for autos, or upfront booked app fare for cabs.',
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
      outcomeCode: investigationResult?.outcome || OUTCOME_CODES.CONSISTENT,
      confidence: 'high',
      uncertaintyNote:
        'Cab analysis compares the driver demand against your upfront booked fare under consumer & aggregator norms; Pune RTO auto-rickshaw meter rates do not govern cabs.',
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
    : 'Distance relies on road route / user input; +10% route margin is a practical traffic detour allowance, not statutory law.';

  return {
    classification,
    outcomeCode: investigationResult?.outcome || OUTCOME_CODES.CONSISTENT,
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
            'ॲप सपोर्टसोबतच वाहन क्रमांक व बुकिंग पावतीसह पुणे आरटीओ WhatsApp हेल्पलाईनवर तक्रार नोंदवता येते.',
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
          'Keep your booking screenshot and vehicle registration number to report unresolved fare discrepancies to your cab app and Pune RTO.',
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
          'मीटर अद्याप नवीन दराने कॅलिब्रेट झाले नसल्यास २८ फेब्रुवारी २०२७ पर्यंत अधिकृत आरटीओ दरपत्रकानुसार भाडे लागू राहते.',
      });
    }
    if (hasHalfReturn || hasPrematureNight) {
      list.push({
        title: 'पुणे आरटीओ नियम — दिवसा दीडपट व रात्रीच्या वेळेची मर्यादा',
        detail:
          'महापालिका हद्दीत दिवसा दीडपट (1.5×) भाडे परवानगी नाही आणि रात्री १२ पूर्वी शहरी रात्रीचा अधिभार लागू होत नाही.',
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
          'शहर सीमा में दिन के समय 1.5× किराया मान्य नहीं है और रात 12 बजे से पहले शहरी रात्रि शुल्क लागू नहीं होता।',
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
      title: 'Pune RTO Commuter Guidance — Daytime Half-Return & Urban Midnight Cutoff',
      detail:
        'Daytime 1.5× ("half-return / दीडपट") surcharges are not permitted inside city limits, and urban night surcharge begins at 00:00 midnight rather than 11:00 pm.',
    });
  }
  return list;
}

function buildLocalizedSummaryAndActions({
  mode,
  language,
  journeyState,
  evaluation,
  groundPatterns = [],
  savedJourneys = null,
}) {
  if (Array.isArray(savedJourneys)) {
    const count = savedJourneys.length;
    if (language === 'mr') {
      const summary =
        count > 0
          ? `तुमचे ${count} सेव्ह केलेले प्रवास सापडले आहेत.`
          : 'तुमच्या खात्यात अद्याप कोणतेही सेव्ह केलेले प्रवास नाहीत.';
      return {
        summary,
        spokenReply: summary,
        recommendedActions: ['प्रवास तपशील पाहण्यासाठी Activity टॅब उघडा.'],
      };
    }
    if (language === 'hi') {
      const summary =
        count > 0
          ? `आपकी ${count} सेव की गई यात्राएं मिली हैं।`
          : 'अभी कोई सेव की गई यात्रा उपलब्ध नहीं है।';
      return {
        summary,
        spokenReply: summary,
        recommendedActions: ['सहेजी गई यात्राएं देखने के लिए Activity टैब खोलें।'],
      };
    }
    const summary =
      count > 0
        ? `Found ${count} saved journey(s) in your history.`
        : 'No saved journeys were found for this session yet.';
    return {
      summary,
      spokenReply: summary,
      recommendedActions: ['Open the Activity tab to review or manage saved journeys.'],
    };
  }

  const expectedResult = journeyState?.expectedFareResult || null;
  const routeText =
    journeyState?.pickup && journeyState?.destination
      ? `${journeyState.pickup} to ${journeyState.destination}`
      : '';

  // Expected-fare-only turn (e.g. Turn 1: "मला स्वारगेटवरून कोथरूडला जायचं आहे")
  if (!evaluation && expectedResult?.status === 'ready') {
    if (mode === 'cab') {
      const exp = expectedResult.expectedFare;
      if (language === 'mr') {
        const s = `तुमच्या कॅब बुकिंगनुसार अपेक्षित देय भाडे ₹${exp} आहे (ऑटो आरटीओ मीटर दर कॅबला लागू होत नाहीत). चालकाने मागितलेली रक्कम सांगा म्हणजे पडताळणी करता येईल.`;
        return {
          summary: s,
          spokenReply: s,
          recommendedActions: ['कॅब चालकाने मागितलेली एकूण रक्कम प्रविष्ट करा.'],
        };
      }
      if (language === 'hi') {
        const s = `आपकी कैब बुकिंग के अनुसार अपेक्षित किराया ₹${exp} है (ऑटो आरटीओ मीटर दर कैब पर लागू नहीं होती)। जांच के लिए ड्राइवर द्वारा मांगी गई राशि बताएं।`;
        return {
          summary: s,
          spokenReply: s,
          recommendedActions: ['कैब ड्राइवर द्वारा मांगी गई कुल राशि दर्ज करें।'],
        };
      }
      const s = `Based on your upfront booking quote, the expected cab payable amount is ₹${exp} (Pune RTO auto-rickshaw meter rates do not apply to cabs). Share the amount demanded by the driver if you want to verify a fare difference.`;
      return {
        summary: s,
        spokenReply: s,
        recommendedActions: ['Enter the total amount requested by the cab driver to verify.'],
      };
    }

    const nightPct =
      expectedResult.nightFactor > 1 ? Math.round((expectedResult.nightFactor - 1) * 100) : 0;
    const bags = expectedResult.luggageCount || 0;

    if (language === 'mr') {
      const routeMr =
        journeyState?.pickup && journeyState?.destination
          ? `${journeyState.pickup} ते ${journeyState.destination} (${expectedResult.distanceKm} किमी)`
          : `${expectedResult.distanceKm} किमी`;
      const extrasMr = [
        nightPct > 0 ? `+${nightPct}% रात्रीचा अधिभार समाविष्ट` : '',
        bags > 0 ? `${bags} बॅग शुल्क ₹${expectedResult.luggageCharge} समाविष्ट` : '',
      ]
        .filter(Boolean)
        .join(', ');
      const summary = `${routeMr} रिक्षा प्रवासासाठी पुणे आरटीओ १ सप्टेंबर २०२६ दरपत्रकानुसार अपेक्षित भाडे ₹${expectedResult.expectedFare} आहे (१०% मार्ग सवलतीसह ₹${expectedResult.fairLimitWithDetour} पर्यंत योग्य${extrasMr ? `; ${extrasMr}` : ''}). चालकाने मागितलेली रक्कम किंवा मीटर रीडिंग सांगा, मी लगेच तपासतो.`;
      return {
        summary,
        spokenReply: summary,
        recommendedActions: [
          `अपेक्षित अधिकृत भाडे ₹${expectedResult.expectedFare} (पर्यायी मार्ग सवलतीसह ₹${expectedResult.fairLimitWithDetour} पर्यंत) लक्षात ठेवा.`,
          'प्रत्यक्ष भाडे तपासण्यासाठी चालकाने मागितलेली रक्कम किंवा मीटर रीडिंग प्रविष्ट करा.',
        ],
      };
    }

    if (language === 'hi') {
      const routeHi =
        journeyState?.pickup && journeyState?.destination
          ? `${journeyState.pickup} से ${journeyState.destination} (${expectedResult.distanceKm} किमी)`
          : `${expectedResult.distanceKm} किमी`;
      const extrasHi = [
        nightPct > 0 ? `+${nightPct}% रात्रि अधिभार शामिल` : '',
        bags > 0 ? `${bags} बैग शुल्क ₹${expectedResult.luggageCharge} शामिल` : '',
      ]
        .filter(Boolean)
        .join(', ');
      const summary = `${routeHi} ऑटो यात्रा के लिए पुणे आरटीओ 1 सितंबर 2026 दर के अनुसार अपेक्षित किराया ₹${expectedResult.expectedFare} है (10% रूट छूट के साथ ₹${expectedResult.fairLimitWithDetour} तक उचित${extrasHi ? `; ${extrasHi}` : ''})। वास्तविक किराया जांचने के लिए ड्राइवर द्वारा मांगी गई राशि या मीटर रीडिंग बताएं।`;
      return {
        summary,
        spokenReply: summary,
        recommendedActions: [
          `अपेक्षित आधिकारिक किराया ₹${expectedResult.expectedFare} (+10% रूट मार्जिन सहित ₹${expectedResult.fairLimitWithDetour} तक) ध्यान में रखें।`,
          'वास्तविक किराये की जांच के लिए मांगी गई राशि या मीटर रीडिंग दर्ज करें।',
        ],
      };
    }

    const extrasEn = [
      nightPct > 0 ? `+${nightPct}% night surcharge included` : '',
      bags > 0 ? `${bags} bag(s) ₹${expectedResult.luggageCharge} included` : '',
    ]
      .filter(Boolean)
      .join(', ');
    const summary = `For ${routeText ? `${routeText} (${expectedResult.distanceKm} km)` : `${expectedResult.distanceKm} km`}, the expected Pune & PCMC RTO auto-rickshaw fare (effective 1 Sep 2026) is ₹${expectedResult.expectedFare} (up to ₹${expectedResult.fairLimitWithDetour} with optional +10% route allowance${extrasEn ? `; ${extrasEn}` : ''}). Share the amount demanded or meter reading whenever you want to verify your actual fare.`;
    return {
      summary,
      spokenReply: summary,
      recommendedActions: [
        `Reference the expected Pune RTO fare of ₹${expectedResult.expectedFare} (up to ₹${expectedResult.fairLimitWithDetour} with +10% detour allowance).`,
        'Enter the amount demanded by the driver or scan the meter to run full verification.',
      ],
    };
  }

  // Cab awaiting booking quote
  if (!evaluation && mode === 'cab') {
    if (language === 'mr') {
      const s =
        'कॅब भाडे तपासणीसाठी कृपया तुमच्या कॅब बुकिंग ॲपमधील सुरुवातीचे (Upfront) भाडे आणि चालकाने मागितलेली रक्कम सांगा. पुणे आरटीओ रिक्षा मीटर दर कॅबला लागू होत नाहीत.';
      return {
        summary: s,
        spokenReply: s,
        recommendedActions: ['कॅब ॲपमधील बुकिंग भाडे (₹) आणि मागितलेली रक्कम प्रविष्ट करा.'],
      };
    }
    if (language === 'hi') {
      const s =
        'कैब किराया जांचने के लिए कृपया अपने कैब ऐप में दिखाया गया बुकिंग किराया और ड्राइवर द्वारा मांगी गई राशि बताएं। पुणे आरटीओ ऑटो मीटर दर कैब पर लागू नहीं होती।';
      return {
        summary: s,
        spokenReply: s,
        recommendedActions: ['कैब ऐप का बुकिंग किराया (₹) और मांगी गई राशि दर्ज करें।'],
      };
    }
    const s =
      'To verify a cab fare, please share the upfront fare shown in your cab booking app and the amount requested by the driver. Pune RTO auto-rickshaw meter tariffs do not apply to cabs.';
    return {
      summary: s,
      spokenReply: s,
      recommendedActions: [
        'Enter your upfront booked cab fare (₹) and the amount demanded by the driver.',
      ],
    };
  }

  if (!evaluation) {
    if (language === 'mr') {
      const s =
        'अचूक भाडे पडताळणीसाठी कृपया पिकअप आणि ड्रॉप ठिकाण (किंवा अंतर किमी) तपासा.';
      return {
        summary: s,
        spokenReply: s,
        recommendedActions: [
          'पिकअप आणि ड्रॉप ठिकाण किंवा अंतर (किमी) आणि चालकाने मागितलेले भाडे प्रविष्ट करा.',
        ],
      };
    }
    if (language === 'hi') {
      const s =
        'सटीक किराया गणना के लिए कृपया पिकअप और ड्रॉप स्थान (या दूरी किमी) बताएं।';
      return {
        summary: s,
        spokenReply: s,
        recommendedActions: ['पिकअप और ड्रॉप स्थान या दूरी (किमी) दर्ज करें।'],
      };
    }
    const s =
      'Please share your pickup and destination locations (or trip distance in km) so MeterCheck AI can calculate the official expected fare.';
    return {
      summary: s,
      spokenReply: s,
      recommendedActions: [
        'Enter pickup and destination locations (or distance in km) to calculate expected fare.',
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
          : `बुक केलेले कॅब भाडे ₹${evaluation.tariffFare} (१०% सवलतीसह ₹${evaluation.fairLimit}) असताना ₹${evaluation.asked} मागणे हे ₹${excess} जादा आहे.${hasAc ? ' एसीसाठी वेगळे पैसे मागणे बुकिंग नियमांनुसार अयोग्य आहे.' : ''}${hasOffApp ? ' ॲपबाहेर जादा पैशांची मागणी अयोग्य आहे.' : ''}`;
      return {
        summary,
        spokenReply: summary,
        recommendedActions: [
          `कॅब ॲपमधील अधिकृत बिल ₹${evaluation.tariffFare} दाखवा आणि पावती असलेल्या टोलशिवाय अतिरिक्त रक्कम देऊ नका.`,
          'गरज असल्यास बुकिंग स्क्रीनशॉट व वाहन क्रमांकासह ॲप सपोर्ट आणि पुणे आरटीओ WhatsApp (8275330101) वर तक्रार नोंदवा.',
        ],
      };
    }

    if (language === 'hi') {
      const summary =
        evaluation.verdictCode === 'within_booking'
          ? `आपका बुक किया गया कैब किराया ₹${evaluation.tariffFare} है और मांगी गई राशि ₹${evaluation.asked} उचित बुकिंग सीमा में है। (नोट: कैब पर एग्रीगेटर बुकिंग नियम लागू होते हैं, ऑटो मीटर दरें नहीं।)`
          : `बुक किए गए कैब किराये ₹${evaluation.tariffFare} (+10% सीमा ₹${evaluation.fairLimit}) के मुकाबले ₹${evaluation.asked} मांगना ₹${excess} अधिक है।${hasAc ? ' एसी के लिए अलग शुल्क मांगना बुकिंग शर्तों के विरुद्ध है।' : ''}${hasOffApp ? ' ऐप के बाहर अतिरिक्त भुगतान की मांग अनुचित है।' : ''}`;
      return {
        summary,
        spokenReply: summary,
        recommendedActions: [
          `ऐप में दिखाया गया ₹${evaluation.tariffFare} किराया दिखाएं और केवल आधिकारिक ऐप बिल या रसीद वाले टोल का ही भुगतान करें।`,
          'यदि अंतर बना रहे, तो वाहन नंबर और स्क्रीनशॉट के साथ ऐप सपोर्ट एवं पुणे आरटीओ WhatsApp (8275330101) पर शिकायत तैयार करें।',
        ],
      };
    }

    const summary =
      evaluation.verdictCode === 'within_booking'
        ? `Against your upfront booked cab fare of ₹${evaluation.tariffFare}, requesting ₹${evaluation.asked} is within normal booking tolerance. (Consumer & aggregator booking check; auto-rickshaw RTO meter tariffs do not apply to cabs.)`
        : `Against your upfront booked cab fare of ₹${evaluation.tariffFare} (fair variance limit ₹${evaluation.fairLimit}), requesting ₹${evaluation.asked} is ₹${excess} above the booked fare.${hasAc ? ' Separate AC surcharges on an AC cab booking are not permitted under aggregator terms.' : ''}${hasOffApp ? ' Off-app cash demands conflict with booking terms.' : ''}`;
    return {
      summary,
      spokenReply: summary,
      recommendedActions: [
        `Pay via the official app invoice (booked at ₹${evaluation.tariffFare}) and request official receipts for any legitimate toll or parking charges.`,
        'Report unresolved fare differences in your ride-hailing app and optionally prepare a grievance for Pune RTO WhatsApp (8275330101).',
      ],
    };
  }

  // Auto mode with full evaluation
  const hasHalfReturn = groundPatterns.some((p) => p.code === 'daytime_half_return');
  const hasPrematureNight = groundPatterns.some((p) => p.code === 'premature_urban_night');
  const isUnrecalibrated = evaluation.meter?.status === 'unrecalibrated';
  const nightActive = evaluation.nightFactor > 1;
  const nightPct = Math.round((evaluation.nightFactor - 1) * 100);

  if (language === 'mr') {
    const patternNote = hasPrematureNight
      ? ' रात्री १२ वाजेपूर्वी शहरात रात्रीचा २५% अधिभार लागू होत नाही.'
      : hasHalfReturn
        ? ' दिवसा दीडपट (1.5×) भाडे पुणे आरटीओ नियमांत अनुज्ञेय नाही.'
        : nightActive
          ? ` (${nightPct}% रात्रीचा अधिभार समाविष्ट.)`
          : '';
    const meterNote = isUnrecalibrated
      ? ` मीटर (₹${evaluation.meter.meter}) अद्याप जुन्या दरावर असल्याने २८ फेब्रुवारी २०२७ पर्यंत अधिकृत दरपत्रक लागू राहते.`
      : '';
    const summary =
      evaluation.verdictCode === 'within_tariff'
        ? `${evaluation.distanceKm} किमी प्रवासासाठी अधिकृत पुणे आरटीओ भाडे ₹${evaluation.tariffFare} (१०% मार्ग सवलतीसह ₹${evaluation.fairLimit} पर्यंत योग्य) आहे. चालकाने मागितलेले ₹${evaluation.asked} योग्य मर्यादेत आहे.${patternNote}${meterNote}`
        : `${evaluation.distanceKm} किमी प्रवासासाठी अधिकृत पुणे आरटीओ भाडे ₹${evaluation.tariffFare} (१०% मार्ग सवलतीसह ₹${evaluation.fairLimit} पर्यंत योग्य) आहे. ₹${evaluation.asked} मागणे हे योग्य मर्यादेपेक्षा ₹${evaluation.overFairLimit} अधिक आहे.${patternNote}${meterNote}`;

    const actions =
      evaluation.verdictCode === 'within_tariff'
        ? [
            `अधिकृत १ सप्टेंबर २०२६ पुणे आरटीओ दरपत्रकानुसार ₹${evaluation.asked} (योग्य मर्यादा ₹${evaluation.fairLimit}) अदा करा.`,
          ]
        : [
            `१ सप्टेंबर २०२६ पुणे आरटीओ दरपत्रकानुसार अधिकृत भाडे ₹${evaluation.tariffFare} (१०% सवलतीसह ₹${evaluation.fairLimit} पर्यंत) दाखवा.`,
            `तफावत कायम राहिल्यास वाहन क्रमांक नोंदवून खालील संपादनयोग्य पुणे आरटीओ WhatsApp तक्रार मसुदा (8275330101) तपासा.`,
          ];
    return { summary, spokenReply: summary, recommendedActions: actions };
  }

  if (language === 'hi') {
    const patternNote = hasPrematureNight
      ? ' शहर सीमा में रात 12 बजे से पहले +25% रात्रि शुल्क लागू नहीं होता।'
      : hasHalfReturn
        ? ' दिन के समय 1.5× (हाफ-रिटर्न) किराया पुणे आरटीओ नियमों में मान्य नहीं है।'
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
            `ड्राइवर को 1 सितंबर 2026 पुणे आरटीओ टैरिफ गणना दिखाएं: आधिकारिक किराया ₹${evaluation.tariffFare} (उचित सीमा ₹${evaluation.fairLimit})।`,
            `यदि अंतर हल न हो, तो वाहन नंबर नोट करें और नीचे तैयार पुणे आरटीओ WhatsApp शिकायत ड्राफ्ट (8275330101) की समीक्षा करें।`,
          ];
    return { summary, spokenReply: summary, recommendedActions: actions };
  }

  const patternNote = hasPrematureNight
    ? ' Inside city limits, no urban night surcharge applies at 11:00–11:59 pm (+25% starts strictly at 00:00 midnight).'
    : hasHalfReturn
      ? ' Daytime 1.5× ("half-return / दीडपट") surcharges are not permitted under Pune RTO rules.'
      : nightActive
        ? ` (+${nightPct}% night surcharge included.)`
        : '';
  const meterNote = isUnrecalibrated
    ? ` Meter reading (₹${evaluation.meter.meter}) appears unrecalibrated; official tariff card applies until 28 Feb 2027.`
    : '';
  const summary =
    evaluation.verdictCode === 'within_tariff'
      ? `For a ${evaluation.distanceKm} km ${evaluation.zone} trip, the official Pune RTO tariff is ₹${evaluation.tariffFare} (fair up to ₹${evaluation.fairLimit}). Requesting ₹${evaluation.asked} is within the expected range.${patternNote}${meterNote}`
      : `For a ${evaluation.distanceKm} km ${evaluation.zone} trip, the official Pune RTO tariff is ₹${evaluation.tariffFare} (fair up to ₹${evaluation.fairLimit}). Requesting ₹${evaluation.asked} is ₹${evaluation.overFairLimit} above the fair limit.${patternNote}${meterNote}`;

  const actions =
    evaluation.verdictCode === 'within_tariff'
      ? [
          isUnrecalibrated
            ? `Pay according to the official 1 Sep 2026 tariff card (₹${evaluation.tariffFare}, fair up to ₹${evaluation.fairLimit}) since the meter (₹${evaluation.meter.meter}) appears unrecalibrated.`
            : `₹${evaluation.asked} aligns with the official Pune RTO tariff (₹${evaluation.tariffFare}, fair up to ₹${evaluation.fairLimit}).`,
        ]
      : [
          isUnrecalibrated
            ? `Refer to the official 1 Sep 2026 tariff card (₹${evaluation.tariffFare}, fair up to ₹${evaluation.fairLimit}) since the meter (₹${evaluation.meter.meter}) appears unrecalibrated.`
            : `Share the official 1 Sep 2026 Pune RTO calculation: ₹${evaluation.tariffFare} base tariff (up to ₹${evaluation.fairLimit} with +10% route allowance).`,
          `If the fare discrepancy remains unresolved, verify the vehicle plate and review the editable Pune RTO WhatsApp complaint draft (8275330101).`,
        ];

  return { summary, spokenReply: summary, recommendedActions: actions };
}

function buildSystemInstruction(language, mode) {
  const langMeta = LANGUAGE_METADATA[language] || LANGUAGE_METADATA.en;
  return [
    'You are MeterCheck AI, the official-tariff-grounded commuter mobility assistant for Pune & Pimpri-Chinchwad (PCMC).',
    'Core Principle: "Gemini reasons. Deterministic software calculates. Verified sources establish the rules."',
    'STRICT RULES:',
    '1. NEVER perform mental arithmetic for fares, percentages, or surcharges. ALWAYS invoke the deterministic tools.',
    '2. NEVER accuse a driver of fraud, scamming, or theft. Use calm, neutral, evidence-based phrasing.',
    '3. If pickup and destination are given without distanceKm (or changed in a multi-turn adjustment), call `calculate_route` first.',
    '4. When the commuter only wants an expected fare (e.g. "मला स्वारगेटवरून कोथरूडला जायचं आहे" without an asked amount), call `calculate_expected_fare` — `amountDemanded` is NOT required!',
    '5. When the commuter adjusts trip conditions mid-conversation (changes destination, switches time to midnight, adds/removes bags, switches auto/cab, or says "undo"/"reset"), call `update_journey` (and `calculate_route` if location changed).',
    '6. When `amountDemanded` or `meterReading` is provided, call `investigate_discrepancy`. NEVER apply auto-rickshaw RTO tariffs to cabs; cabs use `upfrontAppFare` + verified `additionalCharges`.',
    '7. Do NOT use emojis in any response field.',
    `8. Write all human-facing fields (\`summary\`, \`spokenReply\`, \`citations\`, \`recommendedActions\`, \`discrepancy.uncertaintyNote\`) in ${langMeta.label} (${langMeta.nativeLabel}, code "${language}"), keeping exact ₹ numbers from tool outputs.`,
    `9. Current vehicle category is "${mode}". Once tool calls complete, respond ONLY with a valid JSON object (no markdown fences):`,
    '{"summary":"...","spokenReply":"...","discrepancy":{"classification":"...","confidence":"high","uncertaintyNote":"..."},"citations":[{"title":"...","detail":"..."}],"recommendedActions":["..."]}',
  ].join('\n');
}

function buildUserPrompt({ query, language, journeyState, hasMeterImage, hasPlateImage }) {
  const safeSnapshot = {
    pickup: journeyState.pickup || '',
    destination: journeyState.destination || '',
    distanceKm: journeyState.distanceKm ?? null,
    durationText: journeyState.durationText || '',
    rideDateTime: journeyState.rideDateTime || '',
    vehicleCategory: journeyState.vehicleCategory || 'auto',
    municipalZone: journeyState.municipalZone || 'urban',
    luggageCount: journeyState.luggageCount ?? 0,
    meterReading: journeyState.meterReading ?? null,
    amountDemanded: journeyState.amountDemanded ?? null,
    upfrontAppFare: journeyState.upfrontAppFare ?? null,
    additionalCharges: journeyState.additionalCharges ?? 0,
    acSurchargeDemanded: Boolean(journeyState.acSurchargeDemanded),
    hasVehicleRegistration: Boolean(journeyState.vehicleRegistration),
    preferredLanguage: language,
    hasMeterImage,
    hasPlateImage,
  };

  return [
    query
      ? `Passenger message: ${query}`
      : 'Passenger submitted structured journey details for deterministic fare verification.',
    `Current canonical journeyState JSON: ${JSON.stringify(safeSnapshot)}`,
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
    const firstBrace = unfenced.indexOf('{');
    const lastBrace = unfenced.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      try {
        const subParsed = JSON.parse(unfenced.slice(firstBrace, lastBrace + 1));
        if (subParsed && typeof subParsed === 'object' && !Array.isArray(subParsed)) {
          return subParsed;
        }
      } catch {
        // Fall back to plain text summary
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

function compactSnapshotForUndo(state) {
  const { history: _ignoredHistory, encodedPolyline: _ignoredPoly, ...rest } = state || {};
  return {
    ...rest,
    encodedPolyline: '',
  };
}

function computeJourneyPatchDiff(beforeState, afterState) {
  const patch = {};
  const trackedKeys = [
    'pickup',
    'destination',
    'distanceKm',
    'durationMinutes',
    'durationText',
    'rideDateTime',
    'vehicleCategory',
    'municipalZone',
    'luggageCount',
    'meterReading',
    'amountDemanded',
    'upfrontAppFare',
    'additionalCharges',
    'acSurchargeDemanded',
    'vehicleRegistration',
    'preferredLanguage',
  ];
  for (const key of trackedKeys) {
    if (beforeState?.[key] !== afterState?.[key]) {
      patch[key] = afterState?.[key];
    }
  }
  return patch;
}

function extractImageCandidate(safeContext, safeJourneyState, kind) {
  if (kind === 'meter') {
    const nested = safeContext.meterImage || safeJourneyState.meterImage;
    if (nested && typeof nested === 'object' && nested.imageBase64) {
      return { imageBase64: nested.imageBase64, mimeType: nested.mimeType || 'image/jpeg' };
    }
    const base64 = safeContext.meterImageBase64 || safeContext.imageBase64;
    const mime = safeContext.meterImageMimeType || safeContext.mimeType || 'image/jpeg';
    if (typeof base64 === 'string' && base64.trim()) {
      return { imageBase64: base64, mimeType: mime };
    }
    return null;
  }

  const nested = safeContext.plateImage || safeJourneyState.plateImage;
  if (nested && typeof nested === 'object' && nested.imageBase64) {
    return { imageBase64: nested.imageBase64, mimeType: nested.mimeType || 'image/jpeg' };
  }
  const base64 = safeContext.plateImageBase64;
  const mime = safeContext.plateImageMimeType || 'image/jpeg';
  if (typeof base64 === 'string' && base64.trim()) {
    return { imageBase64: base64, mimeType: mime };
  }
  return null;
}

/**
 * Investigate or assist a multi-turn journey turn via all 10 Gemini function-calling tools,
 * with resilient deterministic multi-turn NLU + routing fallback when `apiKey` is absent
 * or upstream Gemini is unavailable.
 *
 * @param {object} [params]
 */
export async function investigateFareDispute({
  query = '',
  language = 'en',
  mode,
  journeyState: rawJourneyState,
  context = {},
  uid = null,
  apiKey = '',
  mapsApiKey = '',
  model = defaultAppConfig.gemini.agentModel,
  fetchFn = fetch,
  getSavedJourneysFn = null,
  timeoutMs = defaultAppConfig.timeouts.geminiAgentMs,
  maxRetries = defaultAppConfig.retries.maxRetries,
  baseDelayMs = defaultAppConfig.retries.baseDelayMs,
  logger = defaultLogger,
} = {}) {
  const totalTimer = startTimer();

  const normalizedLang =
    language === undefined || language === null || language === ''
      ? typeof rawJourneyState?.preferredLanguage === 'string' &&
        SUPPORTED_LANGUAGES.includes(rawJourneyState.preferredLanguage)
        ? rawJourneyState.preferredLanguage
        : 'en'
      : typeof language === 'string'
        ? language.trim().toLowerCase()
        : '';

  if (!SUPPORTED_LANGUAGES.includes(normalizedLang)) {
    throw createHttpError(
      400,
      `Unsupported language "${String(language)}". Supported languages: en, mr, hi.`,
    );
  }

  if (
    rawJourneyState !== undefined &&
    rawJourneyState !== null &&
    (typeof rawJourneyState !== 'object' || Array.isArray(rawJourneyState))
  ) {
    throw createHttpError(400, '`journeyState` must be a JSON object.');
  }

  if (
    context !== undefined &&
    context !== null &&
    (typeof context !== 'object' || Array.isArray(context))
  ) {
    throw createHttpError(400, '`context` must be a JSON object.');
  }

  const safeJs = rawJourneyState && typeof rawJourneyState === 'object' ? rawJourneyState : {};
  const safeContext = context && typeof context === 'object' ? context : {};

  const effectiveModeRaw =
    mode !== undefined && mode !== null && mode !== ''
      ? mode
      : safeJs.vehicleCategory !== undefined && safeJs.vehicleCategory !== null
        ? safeJs.vehicleCategory
        : 'auto';
  const normalizedMode =
    typeof effectiveModeRaw === 'string' ? effectiveModeRaw.trim().toLowerCase() : '';
  if (!SUPPORTED_MODES.includes(normalizedMode)) {
    throw createHttpError(400, `Unsupported mode "${String(mode)}". Supported modes: auto, cab.`);
  }

  if (query !== undefined && query !== null && typeof query !== 'string') {
    throw createHttpError(400, '`query` must be a string.');
  }
  const cleanQuery = String(query || '').trim();
  if (cleanQuery.length > MAX_QUERY_CHARS) {
    throw createHttpError(400, `\`query\` must not exceed ${MAX_QUERY_CHARS} characters.`);
  }

  // Validate numeric fields in journeyState / legacy context
  const rawDistance = hasOwn(safeContext, 'distanceKm')
    ? safeContext.distanceKm
    : safeJs.distanceKm;
  const parsedDistanceKm =
    normalizedMode === 'cab' && (rawDistance === 0 || rawDistance === '0')
      ? null
      : parseOptionalNumber(rawDistance, 'distanceKm', {
          min: 0,
          allowZero: true,
        });
  const ctxDistanceKm = parsedDistanceKm !== null && parsedDistanceKm > 0 ? parsedDistanceKm : null;

  const rawAsked = hasOwn(safeContext, 'asked')
    ? safeContext.asked
    : hasOwn(safeContext, 'amountDemanded')
      ? safeContext.amountDemanded
      : safeJs.amountDemanded;
  const ctxAsked = parseOptionalNumber(rawAsked, 'amountDemanded', { min: 0, allowZero: true });

  const rawMeter = hasOwn(safeContext, 'meter')
    ? safeContext.meter
    : hasOwn(safeContext, 'meterReading')
      ? safeContext.meterReading
      : safeJs.meterReading;
  const ctxMeter = parseOptionalNumber(rawMeter, 'meterReading', { min: 0, allowZero: true });

  const rawUpfront = hasOwn(safeContext, 'upfrontAppFare')
    ? safeContext.upfrontAppFare
    : safeJs.upfrontAppFare;
  const ctxUpfrontFare = parseOptionalNumber(rawUpfront, 'upfrontAppFare', {
    min: 0,
    allowZero: true,
  });

  const rawAdditional = hasOwn(safeContext, 'additionalCharges')
    ? safeContext.additionalCharges
    : safeJs.additionalCharges;
  const ctxAdditionalCharges =
    parseOptionalNumber(rawAdditional, 'additionalCharges', { min: 0, allowZero: true }) ?? 0;

  const rawBags = hasOwn(safeContext, 'bags')
    ? safeContext.bags
    : hasOwn(safeContext, 'luggageCount')
      ? safeContext.luggageCount
      : safeJs.luggageCount;
  const ctxBags = parseOptionalNumber(rawBags, 'luggageCount', { min: 0, allowZero: true }) ?? 0;

  const ctxZone = normalizeZone(
    hasOwn(safeContext, 'zone')
      ? safeContext.zone
      : hasOwn(safeContext, 'municipalZone')
        ? safeContext.municipalZone
        : safeJs.municipalZone,
  );
  const ctxRideDateTime = String(
    (hasOwn(safeContext, 'rideDateTime') ? safeContext.rideDateTime : safeJs.rideDateTime) || '',
  ).trim();
  const ctxPickup = String(
    (hasOwn(safeContext, 'pickup')
      ? safeContext.pickup
      : hasOwn(safeContext, 'origin')
        ? safeContext.origin
        : safeJs.pickup) || '',
  ).trim();
  const ctxDestination = String(
    (hasOwn(safeContext, 'destination') ? safeContext.destination : safeJs.destination) || '',
  ).trim();
  const ctxVehicleRegistration = String(
    (hasOwn(safeContext, 'vehicleRegistration')
      ? safeContext.vehicleRegistration
      : hasOwn(safeContext, 'vehicleNumber')
        ? safeContext.vehicleNumber
        : safeJs.vehicleRegistration) || '',
  ).trim();
  const ctxPassengerName =
    typeof safeContext.passengerName === 'string' ? safeContext.passengerName.trim() : '';
  const ctxPassengerMobile =
    typeof safeContext.passengerMobile === 'string' ? safeContext.passengerMobile.trim() : '';
  const ctxAcSurcharge = Boolean(
    hasOwn(safeContext, 'acSurchargeDemanded')
      ? safeContext.acSurchargeDemanded
      : safeJs.acSurchargeDemanded,
  );
  let offAppDemandFlag = Boolean(safeContext.offAppDemand);
  let unreceiptedTollFlag = Boolean(safeContext.unreceiptedToll);

  const meterImageCandidate = extractImageCandidate(safeContext, safeJs, 'meter');
  const plateImageCandidate = extractImageCandidate(safeContext, safeJs, 'plate');

  const hasAnyJourneyInput = Boolean(
    cleanQuery ||
      ctxPickup ||
      ctxDestination ||
      ctxDistanceKm !== null ||
      ctxAsked !== null ||
      ctxMeter !== null ||
      ctxUpfrontFare !== null ||
      meterImageCandidate ||
      plateImageCandidate,
  );

  if (!hasAnyJourneyInput) {
    throw createHttpError(
      400,
      normalizedMode === 'cab'
        ? 'Provide a query, journeyState, or cab context (`upfrontAppFare` > 0 and `asked` >= 0).'
        : 'Provide a query, journeyState, or auto context (`distanceKm` > 0 or pickup/destination).',
    );
  }

  // Construct initial canonical journeyState & undo history stack
  const incomingHistory = Array.isArray(safeJs.history)
    ? safeJs.history
        .filter((h) => h && typeof h === 'object')
        .slice(-MAX_SERIALIZED_UNDO_HISTORY)
        .map((h) => compactSnapshotForUndo(h))
    : [];

  let currentJourneyState = createInitialJourneyState({
    pickup: ctxPickup,
    destination: ctxDestination,
    pickupCoords: safeJs.pickupCoords ?? safeContext.originCoords ?? null,
    destinationCoords: safeJs.destinationCoords ?? safeContext.destinationCoords ?? null,
    distanceKm: ctxDistanceKm,
    durationMinutes: safeJs.durationMinutes ?? null,
    durationText: safeJs.durationText ?? '',
    encodedPolyline: safeJs.encodedPolyline ?? '',
    routeBand: safeJs.routeBand ?? null,
    ...(ctxRideDateTime ? { rideDateTime: ctxRideDateTime } : {}),
    vehicleCategory: normalizedMode,
    municipalZone: ctxZone,
    luggageCount: ctxBags,
    meterReading: ctxMeter,
    amountDemanded: ctxAsked,
    upfrontAppFare: ctxUpfrontFare && ctxUpfrontFare > 0 ? ctxUpfrontFare : null,
    additionalCharges: ctxAdditionalCharges,
    acSurchargeDemanded: ctxAcSurcharge,
    vehicleRegistration: ctxVehicleRegistration,
    preferredLanguage: normalizedLang,
    evidenceConfidence: safeJs.evidenceConfidence || { meter: null, plate: null, booking: null },
    revision: Number.isFinite(Number(safeJs.revision)) ? Number(safeJs.revision) : 0,
  });

  const beforeTurnSnapshot = compactSnapshotForUndo(currentJourneyState);
  const undoStack = [...incomingHistory];
  let stateMutatedThisTurn = false;
  let routeProviderUsed = null;
  let explicitComplaintDraft = null;
  let retrievedSavedJourneys = null;

  function pushUndoBeforeFirstMutation() {
    if (!stateMutatedThisTurn) {
      undoStack.push(beforeTurnSnapshot);
      if (undoStack.length > MAX_SERIALIZED_UNDO_HISTORY) {
        undoStack.shift();
      }
      stateMutatedThisTurn = true;
    }
  }

  function applyStatePatch(patch) {
    pushUndoBeforeFirstMutation();
    currentJourneyState = applyJourneyDelta(currentJourneyState, patch, DEFAULT_TARIFF_CONFIG);
    return currentJourneyState;
  }

  const toolsInvoked = [];
  const recordTool = (name) => {
    if (!toolsInvoked.includes(name)) {
      toolsInvoked.push(name);
    }
  };

  const cleanApiKey = String(apiKey || '').trim();
  const effectiveUid = String(uid || safeContext.uid || '').trim() || null;

  /**
   * Execute any of the 10 validated tools (plus legacy aliases for seamless compatibility).
   */
  async function executeDeclaredTool(callName, rawArgs) {
    const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
    const toolTimer = startTimer();

    // 1. resolve_location
    if (callName === 'resolve_location') {
      try {
        if (
          args.lat !== undefined &&
          args.lat !== null &&
          args.lng !== undefined &&
          args.lng !== null &&
          Number.isFinite(Number(args.lat)) &&
          Number.isFinite(Number(args.lng))
        ) {
          const rev = await reverseGeocodeCoords({
            lat: Number(args.lat),
            lng: Number(args.lng),
            apiKey: mapsApiKey,
            fetchFn,
            timeoutMs: defaultAppConfig.timeouts.mapsReverseMs,
            maxRetries,
            baseDelayMs,
          });
          logger.traceToolCall({
            toolName: callName,
            args: { mode: 'reverse' },
            status: 'ok',
            durationMs: toolTimer(),
            resultSummary: { resolved: Boolean(rev?.label) },
          });
          return rev;
        }

        const q = String(args.query || '').trim();
        const placesRes = await searchPlaces({
          query: q,
          apiKey: mapsApiKey,
          fetchFn,
          timeoutMs: defaultAppConfig.timeouts.mapsPlacesMs,
          maxRetries,
          baseDelayMs,
        });
        logger.traceToolCall({
          toolName: callName,
          args: { mode: 'autocomplete' },
          status: 'ok',
          durationMs: toolTimer(),
          resultSummary: {
            provider: placesRes.provider,
            count: placesRes.suggestions?.length || 0,
          },
        });
        return placesRes;
      } catch (err) {
        const localHit = findGazetteerPlace(String(args.query || ''));
        if (localHit) {
          return {
            provider: 'local-gazetteer',
            suggestions: [{ label: localHit.canonical, lat: localHit.lat, lng: localHit.lng }],
          };
        }
        logger.traceToolCall({
          toolName: callName,
          args: {},
          status: 'error',
          durationMs: toolTimer(),
          error: err,
        });
        return { error: err.message || 'Unable to resolve location.' };
      }
    }

    // 2. calculate_route (and legacy alias lookup_pune_driving_route)
    if (callName === 'calculate_route' || callName === 'lookup_pune_driving_route') {
      const pickupArg = String(args.pickup || args.origin || currentJourneyState.pickup || '').trim();
      const destArg = String(args.destination || currentJourneyState.destination || '').trim();
      let routeRes = null;

      try {
        routeRes = await computeDrivingRoute({
          origin: pickupArg,
          destination: destArg,
          apiKey: mapsApiKey,
          fetchFn,
          timeoutMs: defaultAppConfig.timeouts.mapsRouteMs,
          maxRetries,
          baseDelayMs,
        });
      } catch (routeErr) {
        // Fallback to Pune corridor coordinates ONLY if network/router is unavailable
        routeRes = buildOfflineFallbackRoute(pickupArg, destArg);
        if (!routeRes) {
          logger.traceToolCall({
            toolName: callName,
            args: { pickup: '[present]', destination: '[present]' },
            status: 'error',
            durationMs: toolTimer(),
            error: routeErr,
          });
          return { error: routeErr.message || 'Unable to compute driving route.' };
        }
      }

      routeProviderUsed = routeRes.provider;
      const suggestedZone = routeRes.suggestedZone?.zone;
      applyStatePatch({
        pickup: routeRes.originLabel || pickupArg,
        destination: routeRes.destinationLabel || destArg,
        pickupCoords: routeRes.originCoords || null,
        destinationCoords: routeRes.destinationCoords || null,
        distanceKm: routeRes.distanceKm,
        durationMinutes: routeRes.durationMinutes,
        durationText: routeRes.durationText,
        encodedPolyline: routeRes.encodedPolyline || '',
        routeBand: routeRes.routeBand || null,
        ...(suggestedZone === 'urban' || suggestedZone === 'rural'
          ? { municipalZone: suggestedZone }
          : {}),
      });

      logger.traceToolCall({
        toolName: callName,
        args: { pickup: '[present]', destination: '[present]' },
        status: 'ok',
        durationMs: toolTimer(),
        resultSummary: {
          provider: routeRes.provider,
          distanceKm: routeRes.distanceKm,
          durationMinutes: routeRes.durationMinutes,
          municipalZone: currentJourneyState.municipalZone,
        },
      });

      return {
        provider: routeRes.provider,
        distanceKm: routeRes.distanceKm,
        durationMinutes: routeRes.durationMinutes,
        durationText: routeRes.durationText,
        originLabel: currentJourneyState.pickup,
        destinationLabel: currentJourneyState.destination,
        pickup: currentJourneyState.pickup,
        destination: currentJourneyState.destination,
        municipalZone: currentJourneyState.municipalZone,
        routeBand: currentJourneyState.routeBand,
      };
    }

    // 3. retrieve_tariff
    if (callName === 'retrieve_tariff') {
      const cat =
        args.vehicleCategory === 'cab' ||
        (!args.vehicleCategory && currentJourneyState.vehicleCategory === 'cab')
          ? 'cab'
          : 'auto';

      logger.traceToolCall({
        toolName: callName,
        args: { vehicleCategory: cat },
        status: 'ok',
        durationMs: toolTimer(),
        resultSummary: { vehicleCategory: cat },
      });

      if (cat === 'cab') {
        return {
          vehicleCategory: 'cab',
          source: 'Aggregator Upfront Booking Quote & Consumer Protection Rules',
          autoRtoMeterApplies: false,
          rules: {
            expectedFareBasis: 'Upfront booked app fare + verified receipted toll/parking charges',
            varianceThresholdRupees: 10,
            acSurchargePermittedOnAcBooking: false,
            offAppCashCoercionPermitted: false,
            rtoWhatsappHelpline: DEFAULT_TARIFF_CONFIG.rto.whatsappNumber,
          },
        };
      }

      return {
        vehicleCategory: 'auto',
        source: 'Pune & PCMC RTO Official Notification',
        effectiveDate: DEFAULT_TARIFF_CONFIG.effectiveDate,
        tariffCardValidUntil: DEFAULT_TARIFF_CONFIG.tariffCardValidUntil,
        baseFare: DEFAULT_TARIFF_CONFIG.baseFare,
        nightSurcharge: DEFAULT_TARIFF_CONFIG.nightSurcharge,
        luggagePerPieceRupees: DEFAULT_TARIFF_CONFIG.luggage.perPieceRupees,
        daytimeHalfReturnPermitted: false,
        rtoWhatsappHelpline: DEFAULT_TARIFF_CONFIG.rto.whatsappNumber,
      };
    }

    // 4. calculate_expected_fare
    if (callName === 'calculate_expected_fare') {
      const patch = {};
      if (args.distanceKm !== undefined && args.distanceKm !== null) {
        patch.distanceKm = Number(args.distanceKm);
      }
      if (args.vehicleCategory === 'auto' || args.vehicleCategory === 'cab') {
        patch.vehicleCategory = args.vehicleCategory;
      }
      if (args.municipalZone === 'urban' || args.municipalZone === 'rural') {
        patch.municipalZone = args.municipalZone;
      }
      if (typeof args.rideDateTime === 'string' && args.rideDateTime.trim()) {
        patch.rideDateTime = args.rideDateTime.trim();
      }
      if (args.luggageCount !== undefined && args.luggageCount !== null) {
        patch.luggageCount = Number(args.luggageCount);
      }
      if (args.upfrontAppFare !== undefined && args.upfrontAppFare !== null) {
        patch.upfrontAppFare = Number(args.upfrontAppFare);
      }
      if (args.additionalCharges !== undefined && args.additionalCharges !== null) {
        patch.additionalCharges = Number(args.additionalCharges);
      }

      if (Object.keys(patch).length > 0) {
        applyStatePatch(patch);
      }

      const expected = calculateExpectedFareForJourney(currentJourneyState, DEFAULT_TARIFF_CONFIG);
      currentJourneyState = {
        ...currentJourneyState,
        expectedFareResult: expected,
      };

      logger.traceToolCall({
        toolName: callName,
        args: {
          vehicleCategory: currentJourneyState.vehicleCategory,
          distanceKm: currentJourneyState.distanceKm,
        },
        status: 'ok',
        durationMs: toolTimer(),
        resultSummary: {
          status: expected.status,
          expectedFare: expected.expectedFare,
          fairLimitWithDetour: expected.fairLimitWithDetour,
        },
      });

      return expected;
    }

    // 5. extract_meter_reading
    if (callName === 'extract_meter_reading') {
      if (!meterImageCandidate) {
        return {
          fare: currentJourneyState.meterReading,
          confidence: currentJourneyState.evidenceConfidence?.meter || null,
          note: 'No meter image attached in request context.',
        };
      }
      const validated = validateOcrPayload(meterImageCandidate);
      if (!validated.ok) {
        return { fare: null, confidence: 'low', note: validated.error };
      }
      try {
        const ocrRes = await readMeterWithGemini({
          data: validated.data,
          mimeType: validated.mimeType,
          apiKey: cleanApiKey,
          model: defaultAppConfig.gemini.ocrModel,
          fetchFn,
          timeoutMs: defaultAppConfig.timeouts.geminiOcrMs,
          maxRetries,
          baseDelayMs,
          logger,
        });
        applyStatePatch({
          ...(ocrRes.fare !== null ? { meterReading: ocrRes.fare } : {}),
          evidenceConfidence: { meter: ocrRes.confidence },
        });
        logger.traceToolCall({
          toolName: callName,
          args: { hasImage: true },
          status: 'ok',
          durationMs: toolTimer(),
          resultSummary: { fareRead: ocrRes.fare !== null, confidence: ocrRes.confidence },
        });
        return ocrRes;
      } catch (err) {
        logger.traceToolCall({
          toolName: callName,
          args: { hasImage: true },
          status: 'error',
          durationMs: toolTimer(),
          error: err,
        });
        return { fare: null, confidence: 'low', note: err.message || 'Meter OCR unavailable.' };
      }
    }

    // 6. extract_vehicle_number
    if (callName === 'extract_vehicle_number') {
      if (plateImageCandidate) {
        const validated = validateOcrPayload(plateImageCandidate);
        if (!validated.ok) {
          return {
            plate: null,
            rtoCode: null,
            isPuneRegion: false,
            confidence: 'low',
            note: validated.error,
          };
        }
        try {
          const plateRes = await readPlateWithGemini({
            data: validated.data,
            mimeType: validated.mimeType,
            apiKey: cleanApiKey,
            model: defaultAppConfig.gemini.ocrModel,
            fetchFn,
            timeoutMs: defaultAppConfig.timeouts.geminiOcrMs,
            maxRetries,
            baseDelayMs,
            logger,
          });
          applyStatePatch({
            ...(plateRes.plate ? { vehicleRegistration: plateRes.plate } : {}),
            evidenceConfidence: { plate: plateRes.confidence },
          });
          logger.traceToolCall({
            toolName: callName,
            args: { hasImage: true },
            status: 'ok',
            durationMs: toolTimer(),
            resultSummary: { plateRead: Boolean(plateRes.plate), confidence: plateRes.confidence },
          });
          return plateRes;
        } catch (err) {
          logger.traceToolCall({
            toolName: callName,
            args: { hasImage: true },
            status: 'error',
            durationMs: toolTimer(),
            error: err,
          });
          return {
            plate: null,
            rtoCode: null,
            isPuneRegion: false,
            confidence: 'low',
            note: err.message || 'Plate OCR unavailable.',
          };
        }
      }

      const candidateStr = String(
        args.rawPlateText || currentJourneyState.vehicleRegistration || '',
      ).trim();
      const parsed = parseIndianPlate(candidateStr);
      const jurisdiction = resolvePuneRtoJurisdiction(candidateStr);
      if (parsed.plate) {
        applyStatePatch({
          vehicleRegistration: parsed.plate,
          evidenceConfidence: { plate: 'high' },
        });
      }
      logger.traceToolCall({
        toolName: callName,
        args: { hasText: Boolean(candidateStr) },
        status: 'ok',
        durationMs: toolTimer(),
        resultSummary: { validFormat: Boolean(parsed.plate), rtoCode: parsed.rtoCode },
      });
      return {
        plate: parsed.plate,
        rtoCode: parsed.rtoCode,
        isPuneRegion: parsed.isPuneRegion,
        rtoOffice: jurisdiction.rtoOffice,
        confidence: parsed.plate ? 'high' : 'low',
      };
    }

    // 7. update_journey
    if (callName === 'update_journey') {
      const action = String(args.action || 'update').toLowerCase();
      if (action === 'undo') {
        if (undoStack.length > 0) {
          const restored = undoStack.pop();
          stateMutatedThisTurn = true;
          currentJourneyState = {
            ...createInitialJourneyState(restored),
            expectedFareResult: restored.expectedFareResult ?? null,
            investigationResult: restored.investigationResult ?? null,
            revision: (Number(currentJourneyState.revision) || 0) + 1,
          };
          // Recompute derived fields cleanly if needed
          if (
            currentJourneyState.vehicleCategory === 'auto' &&
            currentJourneyState.distanceKm > 0 &&
            !currentJourneyState.expectedFareResult
          ) {
            currentJourneyState.expectedFareResult = calculateExpectedFareForJourney(
              currentJourneyState,
              DEFAULT_TARIFF_CONFIG,
            );
          }
        }
        logger.traceToolCall({
          toolName: callName,
          args: { action: 'undo' },
          status: 'ok',
          durationMs: toolTimer(),
          resultSummary: { revision: currentJourneyState.revision },
        });
        return {
          action: 'undo',
          revision: currentJourneyState.revision,
          pickup: currentJourneyState.pickup,
          destination: currentJourneyState.destination,
          distanceKm: currentJourneyState.distanceKm,
          luggageCount: currentJourneyState.luggageCount,
          vehicleCategory: currentJourneyState.vehicleCategory,
          expectedFareResult: currentJourneyState.expectedFareResult,
        };
      }

      if (action === 'reset') {
        pushUndoBeforeFirstMutation();
        currentJourneyState = {
          ...createInitialJourneyState({
            preferredLanguage: currentJourneyState.preferredLanguage,
          }),
          revision: (Number(currentJourneyState.revision) || 0) + 1,
        };
        logger.traceToolCall({
          toolName: callName,
          args: { action: 'reset' },
          status: 'ok',
          durationMs: toolTimer(),
          resultSummary: { revision: currentJourneyState.revision },
        });
        return {
          action: 'reset',
          revision: currentJourneyState.revision,
          vehicleCategory: currentJourneyState.vehicleCategory,
        };
      }

      const patch = {};
      const allowedPatchFields = [
        'pickup',
        'destination',
        'distanceKm',
        'rideDateTime',
        'municipalZone',
        'luggageCount',
        'luggageDelta',
        'vehicleCategory',
        'meterReading',
        'amountDemanded',
        'upfrontAppFare',
        'additionalCharges',
        'acSurchargeDemanded',
        'vehicleRegistration',
        'preferredLanguage',
      ];
      for (const key of allowedPatchFields) {
        if (args[key] !== undefined && args[key] !== null) {
          patch[key] = args[key];
        }
      }
      applyStatePatch(patch);

      logger.traceToolCall({
        toolName: callName,
        args: { updatedKeys: Object.keys(patch) },
        status: 'ok',
        durationMs: toolTimer(),
        resultSummary: {
          vehicleCategory: currentJourneyState.vehicleCategory,
          distanceKm: currentJourneyState.distanceKm,
          luggageCount: currentJourneyState.luggageCount,
          expectedFare: currentJourneyState.expectedFareResult?.expectedFare ?? null,
        },
      });

      return {
        action: 'update',
        revision: currentJourneyState.revision,
        pickup: currentJourneyState.pickup,
        destination: currentJourneyState.destination,
        distanceKm: currentJourneyState.distanceKm,
        rideDateTime: currentJourneyState.rideDateTime,
        vehicleCategory: currentJourneyState.vehicleCategory,
        municipalZone: currentJourneyState.municipalZone,
        luggageCount: currentJourneyState.luggageCount,
        meterReading: currentJourneyState.meterReading,
        amountDemanded: currentJourneyState.amountDemanded,
        upfrontAppFare: currentJourneyState.upfrontAppFare,
        expectedFareResult: currentJourneyState.expectedFareResult,
      };
    }

    // 8. investigate_discrepancy (plus legacy aliases calculate_official_auto_fare & evaluate_cab_dispute)
    if (
      callName === 'investigate_discrepancy' ||
      callName === 'calculate_official_auto_fare' ||
      callName === 'evaluate_cab_dispute'
    ) {
      const patch = {};
      if (callName === 'evaluate_cab_dispute') {
        patch.vehicleCategory = 'cab';
      } else if (callName === 'calculate_official_auto_fare') {
        patch.vehicleCategory = 'auto';
      }
      if (args.distanceKm !== undefined && args.distanceKm !== null) {
        patch.distanceKm = Number(args.distanceKm);
      }
      const demandedArg = args.amountDemanded ?? args.asked ?? args.demandedAmount;
      if (demandedArg !== undefined && demandedArg !== null) {
        patch.amountDemanded = Number(demandedArg);
      }
      const meterArg = args.meterReading ?? args.meter;
      if (meterArg !== undefined && meterArg !== null && meterArg !== '') {
        patch.meterReading = Number(meterArg);
      }
      if (args.upfrontAppFare !== undefined && args.upfrontAppFare !== null) {
        patch.upfrontAppFare = Number(args.upfrontAppFare);
      }
      if (args.additionalCharges !== undefined && args.additionalCharges !== null) {
        patch.additionalCharges = Number(args.additionalCharges);
      }
      if (
        args.acSurchargeDemanded !== undefined ||
        args.acRefusedOrExtraCharged !== undefined
      ) {
        patch.acSurchargeDemanded = Boolean(
          args.acSurchargeDemanded ?? args.acRefusedOrExtraCharged,
        );
      }
      if (args.offAppDemand !== undefined) {
        offAppDemandFlag = Boolean(args.offAppDemand);
      }
      if (args.unreceiptedToll !== undefined) {
        unreceiptedTollFlag = Boolean(args.unreceiptedToll);
      }
      if (args.zone === 'urban' || args.zone === 'rural') {
        patch.municipalZone = args.zone;
      }
      if (args.bags !== undefined && args.bags !== null) {
        patch.luggageCount = Number(args.bags);
      }
      if (typeof args.rideDateTime === 'string' && args.rideDateTime.trim()) {
        patch.rideDateTime = args.rideDateTime.trim();
      }

      if (Object.keys(patch).length > 0) {
        applyStatePatch(patch);
      }

      const invResult = investigateJourneyDiscrepancy(currentJourneyState, DEFAULT_TARIFF_CONFIG);
      currentJourneyState = {
        ...currentJourneyState,
        investigationResult: invResult,
      };

      logger.traceToolCall({
        toolName: callName,
        args: {
          vehicleCategory: currentJourneyState.vehicleCategory,
          distanceKm: currentJourneyState.distanceKm,
          hasAmountDemanded: currentJourneyState.amountDemanded !== null,
        },
        status: 'ok',
        durationMs: toolTimer(),
        resultSummary: {
          outcome: invResult.outcome,
          expectedFare: invResult.expectedFare,
          amountDemanded: invResult.amountDemanded,
          absoluteDifference: invResult.absoluteDifference,
        },
      });

      // Return legacy fields alongside investigationResult so legacy mocks inspecting tool response also succeed
      if (
        callName === 'calculate_official_auto_fare' &&
        currentJourneyState.distanceKm > 0 &&
        currentJourneyState.amountDemanded !== null
      ) {
        const rideEval = evaluateRide({
          distanceKm: currentJourneyState.distanceKm,
          asked: currentJourneyState.amountDemanded,
          rideDateTime: currentJourneyState.rideDateTime || undefined,
          zone: currentJourneyState.municipalZone,
          bags: currentJourneyState.luggageCount,
          meter: currentJourneyState.meterReading,
        });
        return {
          ...formatAutoEvaluationPayload(rideEval),
          investigationResult: invResult,
        };
      }

      return invResult;
    }

    // 9. prepare_complaint
    if (callName === 'prepare_complaint') {
      if (typeof args.vehicleRegistration === 'string' && args.vehicleRegistration.trim()) {
        applyStatePatch({ vehicleRegistration: args.vehicleRegistration.trim() });
      }
      const targetLang = SUPPORTED_LANGUAGES.includes(args.language)
        ? args.language
        : currentJourneyState.preferredLanguage || normalizedLang;
      const evalObj = buildBackwardCompatibleEvaluation(
        currentJourneyState,
        offAppDemandFlag,
        unreceiptedTollFlag,
      ).evaluation;

      const routeStr =
        currentJourneyState.pickup && currentJourneyState.destination
          ? `${currentJourneyState.pickup} to ${currentJourneyState.destination}`
          : String(safeContext.route || '').trim();

      explicitComplaintDraft = buildLocalizedRtoComplaint({
        evaluation: evalObj,
        mode: currentJourneyState.vehicleCategory,
        language: targetLang,
        vehicleNumber: currentJourneyState.vehicleRegistration,
        route: routeStr,
        rideDateTime: currentJourneyState.rideDateTime,
        passengerName: ctxPassengerName,
        passengerMobile: ctxPassengerMobile,
      });

      logger.traceToolCall({
        toolName: callName,
        args: { language: targetLang },
        status: 'ok',
        durationMs: toolTimer(),
        resultSummary: { prepared: Boolean(explicitComplaintDraft.message) },
      });

      return {
        draftStatus: explicitComplaintDraft.draftStatus,
        autoSubmitted: false,
        whatsappHelpline: DEFAULT_TARIFF_CONFIG.rto.whatsappNumber,
        prepared: Boolean(explicitComplaintDraft.message),
      };
    }

    // 10. retrieve_saved_journeys
    if (callName === 'retrieve_saved_journeys') {
      const limit = Math.min(25, Math.max(1, Number.parseInt(String(args.limit || 10), 10) || 10));
      if (typeof getSavedJourneysFn !== 'function' || !effectiveUid) {
        retrievedSavedJourneys = [];
        logger.traceToolCall({
          toolName: callName,
          args: { limit },
          status: 'ok',
          durationMs: toolTimer(),
          resultSummary: { count: 0, configured: Boolean(getSavedJourneysFn) },
        });
        return {
          journeys: [],
          count: 0,
          note: 'No opt-in saved journeys available for this session.',
        };
      }

      try {
        const rows = await getSavedJourneysFn(effectiveUid, { limit });
        retrievedSavedJourneys = Array.isArray(rows) ? rows.slice(0, limit) : [];
        logger.traceToolCall({
          toolName: callName,
          args: { limit },
          status: 'ok',
          durationMs: toolTimer(),
          resultSummary: { count: retrievedSavedJourneys.length },
        });
        return {
          journeys: retrievedSavedJourneys,
          count: retrievedSavedJourneys.length,
        };
      } catch (err) {
        retrievedSavedJourneys = [];
        logger.traceToolCall({
          toolName: callName,
          args: { limit },
          status: 'error',
          durationMs: toolTimer(),
          error: err,
        });
        return { journeys: [], count: 0, note: 'Saved journeys temporarily unavailable.' };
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

  /**
   * Run deterministic multi-turn NLU + real routing + deterministic calculators
   * when GEMINI_API_KEY is absent or upstream Gemini fails.
   */
  async function runDeterministicMultiTurnPipeline({ isStructuredContextOnly = false } = {}) {
    if (isStructuredContextOnly) {
      recordTool('deterministic_fallback');
    }

    if (meterImageCandidate && cleanApiKey) {
      recordTool('extract_meter_reading');
      await executeDeclaredTool('extract_meter_reading', { confirmExtraction: true });
    }
    if (plateImageCandidate && cleanApiKey) {
      recordTool('extract_vehicle_number');
      await executeDeclaredTool('extract_vehicle_number', {});
    }

    const nlu = parseMultiTurnJourneyNlu(cleanQuery, currentJourneyState);
    if (nlu.offAppDemand) offAppDemandFlag = true;
    if (nlu.unreceiptedToll) unreceiptedTollFlag = true;

    if (nlu.action === 'undo') {
      recordTool('update_journey');
      await executeDeclaredTool('update_journey', { action: 'undo' });
    } else if (nlu.action === 'reset') {
      recordTool('update_journey');
      await executeDeclaredTool('update_journey', { action: 'reset' });
    } else if (!isStructuredContextOnly && Object.keys(nlu.patch).length > 0) {
      const onlyRoutePairOnFreshTurn =
        !currentJourneyState.pickup &&
        !currentJourneyState.destination &&
        Object.keys(nlu.patch).every((k) => k === 'pickup' || k === 'destination') &&
        Boolean(nlu.patch.pickup && nlu.patch.destination);

      if (onlyRoutePairOnFreshTurn) {
        applyStatePatch(nlu.patch);
      } else {
        recordTool('update_journey');
        await executeDeclaredTool('update_journey', { action: 'update', ...nlu.patch });
      }
    }

    if (nlu.wantsTariffInfo) {
      recordTool('retrieve_tariff');
      await executeDeclaredTool('retrieve_tariff', {
        vehicleCategory: currentJourneyState.vehicleCategory,
      });
    }

    if (nlu.wantsSavedJourneys) {
      recordTool('retrieve_saved_journeys');
      await executeDeclaredTool('retrieve_saved_journeys', { limit: 10 });
    }

    if (
      currentJourneyState.pickup &&
      currentJourneyState.destination &&
      currentJourneyState.distanceKm === null
    ) {
      recordTool('calculate_route');
      await executeDeclaredTool('calculate_route', {
        pickup: currentJourneyState.pickup,
        destination: currentJourneyState.destination,
      });
    }

    if (
      (currentJourneyState.vehicleCategory === 'auto' && currentJourneyState.distanceKm > 0) ||
      (currentJourneyState.vehicleCategory === 'cab' && currentJourneyState.upfrontAppFare > 0)
    ) {
      if (!isStructuredContextOnly) {
        recordTool('calculate_expected_fare');
      }
      await executeDeclaredTool('calculate_expected_fare', {});
    }

    if (
      currentJourneyState.amountDemanded !== null ||
      currentJourneyState.meterReading !== null ||
      currentJourneyState.acSurchargeDemanded
    ) {
      if (!isStructuredContextOnly) {
        recordTool('investigate_discrepancy');
      }
      await executeDeclaredTool('investigate_discrepancy', {});
    }

    if (nlu.wantsComplaint) {
      recordTool('prepare_complaint');
      await executeDeclaredTool('prepare_complaint', {
        language: currentJourneyState.preferredLanguage,
      });
    }
  }

  const hasPreResolvedCompleteNumeric =
    (normalizedMode === 'auto' && ctxDistanceKm !== null && ctxAsked !== null) ||
    (normalizedMode === 'cab' &&
      ctxUpfrontFare !== null &&
      ctxUpfrontFare > 0 &&
      ctxAsked !== null);

  const previewNlu = !cleanApiKey
    ? parseMultiTurnJourneyNlu(cleanQuery, currentJourneyState)
    : null;
  const hasUnappliedNluMutation = previewNlu
    ? previewNlu.action !== 'update' ||
      previewNlu.wantsComplaint ||
      previewNlu.wantsSavedJourneys ||
      previewNlu.wantsTariffInfo ||
      previewNlu.patch.luggageDelta !== undefined ||
      Object.entries(previewNlu.patch).some(([k, v]) => currentJourneyState[k] !== v)
    : false;

  const isLegacyStructuredContextOnly =
    !cleanApiKey && hasPreResolvedCompleteNumeric && !hasUnappliedNluMutation;

  let modelParsed = {};

  if (!cleanApiKey || (!cleanQuery && rawJourneyState === undefined && hasPreResolvedCompleteNumeric)) {
    await runDeterministicMultiTurnPipeline({
      isStructuredContextOnly: isLegacyStructuredContextOnly,
    });
  } else {
    // Real Gemini 2.5 Flash Multi-Turn Function Calling with resilient fallback
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      model,
    )}:generateContent`;

    const contents = [
      {
        role: 'user',
        parts: [
          {
            text: buildUserPrompt({
              query: cleanQuery,
              language: normalizedLang,
              journeyState: currentJourneyState,
              hasMeterImage: Boolean(meterImageCandidate),
              hasPlateImage: Boolean(plateImageCandidate),
            }),
          },
        ],
      },
    ];

    let finalModelText = '';
    let geminiFailed = false;

    for (let turn = 0; turn <= MAX_TOOL_TURNS; turn += 1) {
      const allowTools = turn < MAX_TOOL_TURNS;
      const requestBody = {
        systemInstruction: {
          parts: [
            {
              text: buildSystemInstruction(
                currentJourneyState.preferredLanguage || normalizedLang,
                currentJourneyState.vehicleCategory,
              ),
            },
          ],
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
        logger.logGeminiCall({
          operation: 'agent.assist',
          model,
          durationMs: callTimer(),
          statusCode: err.isTimeout ? 504 : err.statusCode || 502,
          error: err,
        });
        geminiFailed = true;
        break;
      }

      if (!response.ok) {
        const errText = await response.text().catch(() => '');
        const upstreamErr = createHttpError(
          response.status === 429 ? 429 : 502,
          `Gemini agent request failed (${response.status}): ${errText.slice(0, 160) || response.statusText}`,
        );
        logger.logGeminiCall({
          operation: 'agent.assist',
          model,
          durationMs: callTimer(),
          statusCode: response.status,
          retryCount: response.retryCount || 0,
          error: upstreamErr,
        });
        geminiFailed = true;
        break;
      }

      const payload = await response.json();
      logger.logGeminiCall({
        operation: 'agent.assist',
        model,
        durationMs: callTimer(),
        statusCode: 200,
        retryCount: response.retryCount || 0,
        usageMetadata: payload?.usageMetadata || null,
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

        // Preserve model content parts verbatim (including Gemini 2.5 thoughtSignatures)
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

    if (geminiFailed) {
      logger.warn('agent.assist.deterministic_recovery', {
        language: normalizedLang,
        mode: currentJourneyState.vehicleCategory,
      });
      await runDeterministicMultiTurnPipeline({ isStructuredContextOnly: false });
    } else {
      modelParsed = parseModelJsonOrText(finalModelText) || {};

      // Post-Gemini deterministic safety net: if model did not invoke tools for an obvious location/fare update, guarantee deterministic consistency
      if (toolsInvoked.length === 0 && cleanQuery) {
        await runDeterministicMultiTurnPipeline({ isStructuredContextOnly: false });
      } else {
        if (
          currentJourneyState.pickup &&
          currentJourneyState.destination &&
          currentJourneyState.distanceKm === null
        ) {
          recordTool('calculate_route');
          await executeDeclaredTool('calculate_route', {
            pickup: currentJourneyState.pickup,
            destination: currentJourneyState.destination,
          });
        }
        if (
          (currentJourneyState.vehicleCategory === 'auto' &&
            currentJourneyState.distanceKm > 0 &&
            !currentJourneyState.expectedFareResult) ||
          (currentJourneyState.vehicleCategory === 'cab' &&
            !currentJourneyState.expectedFareResult)
        ) {
          currentJourneyState = {
            ...currentJourneyState,
            expectedFareResult: calculateExpectedFareForJourney(
              currentJourneyState,
              DEFAULT_TARIFF_CONFIG,
            ),
          };
        }
        if (
          (currentJourneyState.amountDemanded !== null ||
            currentJourneyState.meterReading !== null ||
            currentJourneyState.acSurchargeDemanded) &&
          !currentJourneyState.investigationResult
        ) {
          currentJourneyState = {
            ...currentJourneyState,
            investigationResult: investigateJourneyDiscrepancy(
              currentJourneyState,
              DEFAULT_TARIFF_CONFIG,
            ),
          };
        }
      }
    }
  }

  const finalLanguage = currentJourneyState.preferredLanguage || normalizedLang;
  const finalMode = currentJourneyState.vehicleCategory || normalizedMode;

  const { evaluation, groundPatterns } = buildBackwardCompatibleEvaluation(
    currentJourneyState,
    offAppDemandFlag,
    unreceiptedTollFlag,
  );

  const fallbackNarrative = buildLocalizedSummaryAndActions({
    mode: finalMode,
    language: finalLanguage,
    journeyState: currentJourneyState,
    evaluation,
    groundPatterns,
    savedJourneys: retrievedSavedJourneys,
  });

  const fallbackCitations = buildLocalizedCitations({
    mode: finalMode,
    language: finalLanguage,
    evaluation,
    groundPatterns,
  });

  const fallbackDiscrepancy = classifyDiscrepancy({
    mode: finalMode,
    evaluation,
    investigationResult: currentJourneyState.investigationResult,
    expectedFareResult: currentJourneyState.expectedFareResult,
    groundPatterns,
    routeProvider: routeProviderUsed,
  });

  const summary =
    typeof modelParsed.summary === 'string' && modelParsed.summary.trim().length > 0
      ? modelParsed.summary.trim()
      : fallbackNarrative.summary;

  const spokenReply =
    typeof modelParsed.spokenReply === 'string' && modelParsed.spokenReply.trim().length > 0
      ? modelParsed.spokenReply.trim()
      : summary;

  const modelDiscrepancy =
    modelParsed.discrepancy && typeof modelParsed.discrepancy === 'object'
      ? modelParsed.discrepancy
      : {};
  const discrepancy = {
    classification:
      typeof modelDiscrepancy.classification === 'string' && modelDiscrepancy.classification.trim()
        ? modelDiscrepancy.classification.trim()
        : fallbackDiscrepancy.classification,
    outcomeCode: fallbackDiscrepancy.outcomeCode,
    confidence: normalizeConfidence(modelDiscrepancy.confidence, fallbackDiscrepancy.confidence),
    uncertaintyNote:
      typeof modelDiscrepancy.uncertaintyNote === 'string' &&
      modelDiscrepancy.uncertaintyNote.trim()
        ? modelDiscrepancy.uncertaintyNote.trim()
        : fallbackDiscrepancy.uncertaintyNote,
  };

  const citations =
    Array.isArray(modelParsed.citations) &&
    modelParsed.citations.length > 0 &&
    modelParsed.citations.every(
      (c) => c && typeof c.title === 'string' && typeof c.detail === 'string',
    )
      ? modelParsed.citations.map((c) => ({ title: c.title.trim(), detail: c.detail.trim() }))
      : fallbackCitations;

  const recommendedActions =
    Array.isArray(modelParsed.recommendedActions) &&
    modelParsed.recommendedActions.length > 0 &&
    modelParsed.recommendedActions.every((a) => typeof a === 'string' && a.trim().length > 0)
      ? modelParsed.recommendedActions.map((a) => a.trim())
      : fallbackNarrative.recommendedActions;

  const routeLabel =
    currentJourneyState.pickup && currentJourneyState.destination
      ? `${currentJourneyState.pickup} to ${currentJourneyState.destination}`
      : String(safeContext.route || '').trim();

  const complaintDraft =
    explicitComplaintDraft ||
    buildLocalizedRtoComplaint({
      evaluation,
      mode: finalMode,
      language: finalLanguage,
      vehicleNumber: currentJourneyState.vehicleRegistration,
      route: routeLabel,
      rideDateTime: currentJourneyState.rideDateTime,
      passengerName: ctxPassengerName,
      passengerMobile: ctxPassengerMobile,
    });

  const journeyPatch = computeJourneyPatchDiff(beforeTurnSnapshot, currentJourneyState);
  const serializedJourneyState = {
    ...currentJourneyState,
    history: undoStack,
  };

  const extractedParams =
    finalMode === 'cab'
      ? {
          origin: currentJourneyState.pickup,
          pickup: currentJourneyState.pickup,
          destination: currentJourneyState.destination,
          distanceKm: currentJourneyState.distanceKm,
          upfrontAppFare: currentJourneyState.upfrontAppFare,
          additionalCharges: currentJourneyState.additionalCharges,
          asked: currentJourneyState.amountDemanded,
          acSurchargeDemanded: currentJourneyState.acSurchargeDemanded,
          offAppDemand: offAppDemandFlag,
          unreceiptedToll: unreceiptedTollFlag,
          rideDateTime: currentJourneyState.rideDateTime,
          vehicleCategory: 'cab',
          ...(currentJourneyState.vehicleRegistration
            ? { vehicleNumber: currentJourneyState.vehicleRegistration }
            : {}),
        }
      : {
          origin: currentJourneyState.pickup,
          pickup: currentJourneyState.pickup,
          destination: currentJourneyState.destination,
          distanceKm: currentJourneyState.distanceKm,
          asked: currentJourneyState.amountDemanded,
          meter: currentJourneyState.meterReading,
          zone: currentJourneyState.municipalZone,
          bags: currentJourneyState.luggageCount,
          rideDateTime: currentJourneyState.rideDateTime,
          vehicleCategory: 'auto',
          ...(currentJourneyState.vehicleRegistration
            ? { vehicleNumber: currentJourneyState.vehicleRegistration }
            : {}),
        };

  logger.info('agent.assist.completed', {
    language: finalLanguage,
    mode: finalMode,
    toolsInvoked,
    durationMs: totalTimer(),
  });

  return {
    language: finalLanguage,
    mode: finalMode,
    reply: summary,
    spokenReply,
    summary,
    journeyState: serializedJourneyState,
    journeyPatch,
    expectedFareResult: currentJourneyState.expectedFareResult,
    investigationResult: currentJourneyState.investigationResult,
    extractedParams,
    evaluation,
    discrepancy,
    citations,
    recommendedActions,
    complaintDraft,
    toolsInvoked,
    ...(retrievedSavedJourneys !== null ? { savedJourneys: retrievedSavedJourneys } : {}),
  };
}

function buildBackwardCompatibleEvaluation(
  journeyState,
  offAppDemand = false,
  unreceiptedToll = false,
) {
  if (journeyState.vehicleCategory === 'cab') {
    if (
      typeof journeyState.upfrontAppFare === 'number' &&
      journeyState.upfrontAppFare > 0 &&
      typeof journeyState.amountDemanded === 'number' &&
      journeyState.amountDemanded >= 0
    ) {
      const effectiveBooked =
        Math.round(
          (journeyState.upfrontAppFare + Number(journeyState.additionalCharges || 0)) * 100,
        ) / 100;
      const cabEval = evaluateCabDispute({
        distanceKm: journeyState.distanceKm,
        upfrontAppFare: effectiveBooked,
        asked: journeyState.amountDemanded,
        acSurchargeDemanded: Boolean(journeyState.acSurchargeDemanded),
        offAppDemand,
        unreceiptedToll,
      });
      return { evaluation: cabEval, groundPatterns: [] };
    }
    return { evaluation: null, groundPatterns: [] };
  }

  if (
    typeof journeyState.distanceKm === 'number' &&
    journeyState.distanceKm > 0 &&
    typeof journeyState.amountDemanded === 'number' &&
    journeyState.amountDemanded >= 0
  ) {
    const rideEval = evaluateRide({
      distanceKm: journeyState.distanceKm,
      asked: journeyState.amountDemanded,
      rideDateTime: journeyState.rideDateTime || undefined,
      zone: journeyState.municipalZone,
      bags: journeyState.luggageCount,
      meter: journeyState.meterReading,
    });
    const patterns = detectPuneAutoGroundPatterns({
      evaluation: rideEval,
      asked: rideEval.asked,
      hour: rideEval.hour,
      zone: rideEval.zone,
    });
    return {
      evaluation: formatAutoEvaluationPayload(rideEval, patterns),
      groundPatterns: patterns,
    };
  }

  return { evaluation: null, groundPatterns: [] };
}
