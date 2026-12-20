/**
 * @file public/js/journey-state.js
 * @description Canonical journey state model, multi-turn delta reducer, expected fare calculator,
 * non-accusatory 6-outcome discrepancy investigator, and reactive undoable store with async token
 * guards for MeterCheck AI (Pune & Pimpri-Chinchwad).
 *
 * 100% pure browser-and-Node ES module — zero `node:*` imports.
 */

import {
  DEFAULT_TARIFF_CONFIG,
  calculateFare,
  extractHour,
  getNightFactor,
} from './tariff-engine.js';
import {
  detectReturnFareDemand,
  evaluateRouteDetourBand,
  resolvePuneRtoJurisdiction,
} from './pune-on-ground.js';

export const OUTCOME_CODES = Object.freeze({
  CONSISTENT: 'consistent',
  ADDITIONAL_INFO_REQUIRED: 'additional_info_required',
  RECALIBRATION_ISSUE: 'recalibration_issue',
  EXCEEDS_METER: 'exceeds_meter',
  FARE_DISCREPANCY: 'fare_discrepancy',
  INSUFFICIENT_EVIDENCE: 'insufficient_evidence',
});

export const OUTCOME_LABELS = Object.freeze({
  [OUTCOME_CODES.CONSISTENT]: 'Fare appears consistent',
  [OUTCOME_CODES.ADDITIONAL_INFO_REQUIRED]: 'Additional information required',
  [OUTCOME_CODES.RECALIBRATION_ISSUE]: 'Possible meter recalibration issue',
  [OUTCOME_CODES.EXCEEDS_METER]: 'Amount demanded exceeds displayed meter',
  [OUTCOME_CODES.FARE_DISCREPANCY]: 'Possible fare discrepancy',
  [OUTCOME_CODES.INSUFFICIENT_EVIDENCE]: 'Insufficient evidence',
});

const SUPPORTED_LANGUAGES = new Set(['en', 'hi', 'mr']);
const SUPPORTED_CONFIDENCE = new Set(['high', 'medium', 'low']);
const MAX_STORE_HISTORY = 30;

const AUTO_DETOUR_ALLOWANCE_NOTE =
  'Optional +10% route allowance is an estimation rule of thumb, not official RTO tariff law.';

const AUTO_TARIFF_SOURCE = 'Pune & PCMC RTO Official Notification';
const CAB_TARIFF_SOURCE = 'Aggregator Upfront Booking Quote & Consumer Protection Rules';

function hasOwn(obj, key) {
  return Boolean(obj && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key));
}

function formatLocalIsoDateTime(date = new Date()) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hours = String(d.getHours()).padStart(2, '0');
  const minutes = String(d.getMinutes()).padStart(2, '0');
  return `${year}-${month}-${day}T${hours}:${minutes}`;
}

function normalizeCoords(coords) {
  if (coords === null || coords === undefined) return null;
  if (typeof coords !== 'object') return null;
  const lat = Number(coords.lat);
  const lng = Number(coords.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return null;
  }
  return { lat, lng };
}

function coordsEqual(a, b) {
  const normA = normalizeCoords(a);
  const normB = normalizeCoords(b);
  if (normA === null && normB === null) return true;
  if (normA === null || normB === null) return false;
  return Math.abs(normA.lat - normB.lat) < 1e-6 && Math.abs(normA.lng - normB.lng) < 1e-6;
}

function normalizeNullablePositiveNumber(val) {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') return null;
  const num = Number(val);
  if (!Number.isFinite(num) || num <= 0) return null;
  return Math.round(num * 100) / 100;
}

function normalizeNullableNonNegativeNumber(val) {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') return null;
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.round(num * 100) / 100;
}

function normalizeNonNegativeNumber(val, fallback = 0) {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') return fallback;
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return Math.round(num * 100) / 100;
}

function normalizeNonNegativeInt(val, fallback = 0) {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') return fallback;
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return Math.max(0, Math.floor(num));
}

function normalizeVehicleCategory(val, fallback = 'auto') {
  if (val === 'cab') return 'cab';
  if (val === 'auto') return 'auto';
  return fallback;
}

function normalizeMunicipalZone(val, fallback = 'urban') {
  if (val === 'rural') return 'rural';
  if (val === 'urban') return 'urban';
  return fallback;
}

function normalizePreferredLanguage(val, fallback = 'en') {
  if (typeof val === 'string') {
    const clean = val.trim().toLowerCase();
    if (SUPPORTED_LANGUAGES.has(clean)) return clean;
  }
  return fallback;
}

function normalizeVehicleRegistration(val) {
  if (val === null || val === undefined) return '';
  const raw = String(val).trim();
  if (!raw) return '';
  const resolved = resolvePuneRtoJurisdiction(raw);
  return resolved.validFormat && resolved.normalizedPlate ? resolved.normalizedPlate : raw.toUpperCase();
}

function normalizeConfidenceTier(val) {
  if (val === null || val === undefined || val === '') return null;
  const clean = String(val).trim().toLowerCase();
  return SUPPORTED_CONFIDENCE.has(clean) ? clean : null;
}

function normalizeEvidenceConfidence(prevConf, patchConf) {
  const base = {
    meter: normalizeConfidenceTier(prevConf?.meter),
    plate: normalizeConfidenceTier(prevConf?.plate),
    booking: normalizeConfidenceTier(prevConf?.booking),
  };
  if (!patchConf || typeof patchConf !== 'object') return base;
  return {
    meter: hasOwn(patchConf, 'meter') ? normalizeConfidenceTier(patchConf.meter) : base.meter,
    plate: hasOwn(patchConf, 'plate') ? normalizeConfidenceTier(patchConf.plate) : base.plate,
    booking: hasOwn(patchConf, 'booking') ? normalizeConfidenceTier(patchConf.booking) : base.booking,
  };
}

function cloneStateSnapshot(state) {
  if (!state || typeof state !== 'object') return null;
  return {
    ...state,
    pickupCoords: state.pickupCoords ? { ...state.pickupCoords } : null,
    destinationCoords: state.destinationCoords ? { ...state.destinationCoords } : null,
    routeBand: state.routeBand && typeof state.routeBand === 'object' ? { ...state.routeBand } : null,
    evidenceConfidence: {
      meter: state.evidenceConfidence?.meter ?? null,
      plate: state.evidenceConfidence?.plate ?? null,
      booking: state.evidenceConfidence?.booking ?? null,
    },
    expectedFareResult:
      state.expectedFareResult && typeof state.expectedFareResult === 'object'
        ? { ...state.expectedFareResult }
        : null,
    investigationResult:
      state.investigationResult && typeof state.investigationResult === 'object'
        ? {
            ...state.investigationResult,
            evidenceUsed: Array.isArray(state.investigationResult.evidenceUsed)
              ? [...state.investigationResult.evidenceUsed]
              : [],
            missingInformation: Array.isArray(state.investigationResult.missingInformation)
              ? [...state.investigationResult.missingInformation]
              : [],
          }
        : null,
  };
}

function safeExtractHour(rideDateTime) {
  if (rideDateTime !== undefined && rideDateTime !== null && String(rideDateTime).trim() !== '') {
    try {
      return extractHour(rideDateTime);
    } catch {
      // Fall back to current local hour when unparseable
    }
  }
  return new Date().getHours();
}

/**
 * Deterministically compute the expected fare for a canonical journey state.
 * Strictly separates Pune & PCMC RTO auto-rickshaw tariffs from cab upfront booking quotes.
 *
 * @param {object} state
 * @param {typeof DEFAULT_TARIFF_CONFIG} [tariffConfig=DEFAULT_TARIFF_CONFIG]
 */
export function calculateExpectedFareForJourney(
  state = {},
  tariffConfig = DEFAULT_TARIFF_CONFIG,
) {
  const vehicleCategory = normalizeVehicleCategory(state?.vehicleCategory, 'auto');

  // STRICT VEHICLE SEPARATION: NEVER apply auto-rickshaw RTO meter tariffs to cabs!
  if (vehicleCategory === 'cab') {
    const upfrontAppFare = normalizeNullablePositiveNumber(state?.upfrontAppFare);
    const additionalCharges = normalizeNonNegativeNumber(state?.additionalCharges, 0);
    const distanceKm = normalizeNullablePositiveNumber(state?.distanceKm);

    if (upfrontAppFare === null) {
      return {
        status: 'awaiting_booking_quote',
        vehicleCategory: 'cab',
        expectedFare: null,
        upfrontAppFare: null,
        additionalCharges,
        fairLimitWithDetour: null,
        distanceKm,
        baseFare: null,
        extraKm: 0,
        extraDistanceCharge: 0,
        nightSurchargeAmount: 0,
        nightFactor: 1,
        luggageCharge: 0,
        tariffSource: CAB_TARIFF_SOURCE,
        effectiveDate: null,
        detourAllowanceNote:
          'Auto-rickshaw RTO meter tariffs do not apply to cabs. Enter the upfront fare shown in your cab booking app.',
      };
    }

    const expectedFare = Math.round((upfrontAppFare + additionalCharges) * 100) / 100;
    const fairLimitWithDetour = Math.round((expectedFare + 10) * 100) / 100;

    return {
      status: 'ready',
      vehicleCategory: 'cab',
      expectedFare,
      upfrontAppFare,
      additionalCharges,
      fairLimitWithDetour,
      distanceKm,
      baseFare: upfrontAppFare,
      extraKm: 0,
      extraDistanceCharge: 0,
      nightSurchargeAmount: 0,
      nightFactor: 1,
      luggageCharge: 0,
      tariffSource: CAB_TARIFF_SOURCE,
      effectiveDate: null,
      detourAllowanceNote:
        'Expected cab fare reflects the upfront booking quote plus verified receipted charges; Pune RTO auto-rickshaw meter rates do not govern cabs.',
    };
  }

  // Auto-rickshaw mode (Pune & PCMC RTO 1 Sep 2026 Official Notification)
  const distanceKm = normalizeNullablePositiveNumber(state?.distanceKm);
  if (distanceKm === null) {
    return {
      status: 'awaiting_route_distance',
      vehicleCategory: 'auto',
      expectedFare: null,
      fairLimitWithDetour: null,
      distanceKm: null,
      baseFare: tariffConfig.baseFare.minimumRupees,
      extraKm: 0,
      extraDistanceCharge: 0,
      nightSurchargeAmount: 0,
      nightFactor: 1,
      luggageCharge: 0,
      tariffSource: AUTO_TARIFF_SOURCE,
      effectiveDate: tariffConfig.effectiveDate || '2026-09-01',
      detourAllowanceNote: AUTO_DETOUR_ALLOWANCE_NOTE,
    };
  }

  const zone = normalizeMunicipalZone(state?.municipalZone, 'urban');
  const hour = safeExtractHour(state?.rideDateTime);
  const nightFactor = getNightFactor(zone, hour, tariffConfig);
  const luggageCount = normalizeNonNegativeInt(state?.luggageCount, 0);

  const { firstKm, minimumRupees, extraPerKmRupees } = tariffConfig.baseFare;
  const perBagRupees = tariffConfig.luggage.perPieceRupees;

  const expectedFare = calculateFare(distanceKm, nightFactor, luggageCount, tariffConfig);
  const fairDistanceKm = Number(
    (distanceKm * tariffConfig.appRules.fairRouteMarginRatio).toFixed(4),
  );
  const fairLimitWithDetour = calculateFare(
    fairDistanceKm,
    nightFactor,
    luggageCount,
    tariffConfig,
  );

  const extraKm = distanceKm <= firstKm ? 0 : Number((distanceKm - firstKm).toFixed(3));
  const rawExtraCharge = distanceKm <= firstKm ? 0 : (distanceKm - firstKm) * extraPerKmRupees;
  const extraDistanceCharge = Math.round(Number(rawExtraCharge.toFixed(6)) * 100) / 100;
  const daytimeBaseRounded = Math.round(Number((minimumRupees + rawExtraCharge).toFixed(6)));
  const nightAdjustedBaseRounded = Math.round(
    Number(((minimumRupees + rawExtraCharge) * nightFactor).toFixed(6)),
  );
  const nightSurchargeAmount =
    nightFactor > 1 ? Math.max(0, nightAdjustedBaseRounded - daytimeBaseRounded) : 0;
  const luggageCharge = luggageCount * perBagRupees;

  return {
    status: 'ready',
    vehicleCategory: 'auto',
    expectedFare,
    fairLimitWithDetour,
    distanceKm,
    baseFare: minimumRupees,
    extraKm,
    extraDistanceCharge,
    nightSurchargeAmount,
    nightFactor,
    luggageCharge,
    municipalZone: zone,
    hour,
    luggageCount,
    tariffSource: AUTO_TARIFF_SOURCE,
    effectiveDate: tariffConfig.effectiveDate || '2026-09-01',
    detourAllowanceNote: AUTO_DETOUR_ALLOWANCE_NOTE,
  };
}

function computeDiffMetrics(expectedFare, comparisonAmount) {
  if (
    typeof expectedFare !== 'number' ||
    !Number.isFinite(expectedFare) ||
    expectedFare <= 0 ||
    typeof comparisonAmount !== 'number' ||
    !Number.isFinite(comparisonAmount)
  ) {
    return {
      absoluteDifference: null,
      percentageDifference: null,
    };
  }
  const absDiff = Math.round((comparisonAmount - expectedFare) * 100) / 100;
  const rawPct = Number((((comparisonAmount - expectedFare) / expectedFare) * 100).toFixed(1));
  return {
    absoluteDifference: Object.is(absDiff, -0) ? 0 : absDiff,
    percentageDifference: Object.is(rawPct, -0) ? 0 : rawPct,
  };
}

function buildInvestigationOutcome({
  outcomeCode,
  vehicleCategory,
  expectedFare,
  fairLimitWithDetour = null,
  meterReading,
  amountDemanded,
  absoluteDifference,
  percentageDifference,
  explanation,
  evidenceUsed,
  missingInformation,
  recommendedNextAction,
}) {
  const outcomeLabel = OUTCOME_LABELS[outcomeCode] || OUTCOME_LABELS[OUTCOME_CODES.INSUFFICIENT_EVIDENCE];
  return {
    outcome: outcomeCode,
    outcomeCode,
    outcomeLabel,
    label: outcomeLabel,
    vehicleCategory,
    expectedFare,
    fairLimitWithDetour,
    meterReading,
    amountDemanded,
    absoluteDifference,
    percentageDifference,
    explanation,
    evidenceUsed,
    missingInformation,
    recommendedNextAction,
  };
}

/**
 * Evaluate a journey state against verified Pune & PCMC RTO auto rules or cab booking rules.
 * Maps strictly to 6 calm, neutral, non-accusatory outcomes (`OUTCOME_CODES`) — never accuses
 * any driver of fraud.
 *
 * @param {object} state
 * @param {typeof DEFAULT_TARIFF_CONFIG} [tariffConfig=DEFAULT_TARIFF_CONFIG]
 */
export function investigateJourneyDiscrepancy(
  state = {},
  tariffConfig = DEFAULT_TARIFF_CONFIG,
) {
  const vehicleCategory = normalizeVehicleCategory(state?.vehicleCategory, 'auto');
  const meterReading = normalizeNullableNonNegativeNumber(state?.meterReading);
  const amountDemanded = normalizeNullableNonNegativeNumber(state?.amountDemanded);
  const distanceKm = normalizeNullablePositiveNumber(state?.distanceKm);
  const upfrontAppFare = normalizeNullablePositiveNumber(state?.upfrontAppFare);
  const additionalCharges = normalizeNonNegativeNumber(state?.additionalCharges, 0);
  const acSurchargeDemanded = Boolean(state?.acSurchargeDemanded);
  const plateInfo = resolvePuneRtoJurisdiction(state?.vehicleRegistration || '');

  const evidenceUsed = [];
  const missingInformation = [];

  if (state?.pickup && state?.destination) {
    evidenceUsed.push(`Route: ${state.pickup} to ${state.destination}`);
  }

  // CAB INVESTIGATION PATH (Strictly consumer-protection & booking quote verification)
  if (vehicleCategory === 'cab') {
    if (distanceKm !== null) {
      evidenceUsed.push(`Estimated road distance: ${distanceKm} km`);
    }
    if (upfrontAppFare !== null) {
      evidenceUsed.push(
        `Upfront booked cab fare: ₹${upfrontAppFare}${
          state?.evidenceConfidence?.booking
            ? ` (${state.evidenceConfidence.booking} confidence)`
            : ''
        }`,
      );
    }
    if (additionalCharges > 0) {
      evidenceUsed.push(`Receipted additional charges (toll/parking): ₹${additionalCharges}`);
    }
    if (amountDemanded !== null) {
      evidenceUsed.push(`Amount demanded: ₹${amountDemanded}`);
    }
    if (acSurchargeDemanded) {
      evidenceUsed.push('Separate AC surcharge reported on cab trip');
    }
    if (plateInfo.validFormat && plateInfo.normalizedPlate) {
      evidenceUsed.push(`Vehicle registration: ${plateInfo.normalizedPlate}`);
    }

    if (upfrontAppFare === null && amountDemanded === null && !acSurchargeDemanded) {
      missingInformation.push(
        'Upfront booked cab fare from app (₹)',
        'Amount demanded by cab driver (₹)',
      );
      return buildInvestigationOutcome({
        outcomeCode: OUTCOME_CODES.INSUFFICIENT_EVIDENCE,
        vehicleCategory: 'cab',
        expectedFare: null,
        fairLimitWithDetour: null,
        meterReading: null,
        amountDemanded: null,
        absoluteDifference: null,
        percentageDifference: null,
        explanation:
          'Not enough booking or fare details are available yet. Auto-rickshaw RTO meter tariffs do not apply to cabs; verification compares the driver demand against your upfront booking quote.',
        evidenceUsed,
        missingInformation,
        recommendedNextAction:
          'Enter the upfront fare shown in your cab booking app and the total amount requested by the driver.',
      });
    }

    if (upfrontAppFare === null) {
      missingInformation.push('Upfront booked cab fare from app (₹)');
      return buildInvestigationOutcome({
        outcomeCode: OUTCOME_CODES.ADDITIONAL_INFO_REQUIRED,
        vehicleCategory: 'cab',
        expectedFare: null,
        fairLimitWithDetour: null,
        meterReading: null,
        amountDemanded,
        absoluteDifference: null,
        percentageDifference: null,
        explanation:
          'Upfront booking quote is needed to evaluate this cab trip. Pune RTO auto-rickshaw meter rates do not govern app or pre-booked cabs.',
        evidenceUsed,
        missingInformation,
        recommendedNextAction:
          'Provide the upfront booked fare from your ride-hailing app or booking confirmation.',
      });
    }

    const expectedFare = Math.round((upfrontAppFare + additionalCharges) * 100) / 100;
    const fairLimitWithDetour = Math.round((expectedFare + 10) * 100) / 100;

    if (amountDemanded === null && !acSurchargeDemanded) {
      if (state?.evidenceConfidence?.booking === 'low') {
        missingInformation.push(
          'Confirmed booking fare',
          'Amount demanded by cab driver (₹)',
        );
        return buildInvestigationOutcome({
          outcomeCode: OUTCOME_CODES.INSUFFICIENT_EVIDENCE,
          vehicleCategory: 'cab',
          expectedFare,
          fairLimitWithDetour,
          meterReading: null,
          amountDemanded: null,
          absoluteDifference: null,
          percentageDifference: null,
          explanation:
            'The extracted booking quote had low visual confidence and the amount demanded has not been entered yet.',
          evidenceUsed,
          missingInformation,
          recommendedNextAction:
            'Confirm the upfront booked fare and enter the amount requested by the driver.',
        });
      }

      missingInformation.push('Amount demanded by cab driver (₹)');
      return buildInvestigationOutcome({
        outcomeCode: OUTCOME_CODES.ADDITIONAL_INFO_REQUIRED,
        vehicleCategory: 'cab',
        expectedFare,
        fairLimitWithDetour,
        meterReading: null,
        amountDemanded: null,
        absoluteDifference: null,
        percentageDifference: null,
        explanation: `Expected cab payable amount is ₹${expectedFare} based on your upfront quote${
          additionalCharges > 0 ? ` plus ₹${additionalCharges} verified charges` : ''
        }. Enter the amount demanded to check for any discrepancy.`,
        evidenceUsed,
        missingInformation,
        recommendedNextAction: 'Enter the total amount demanded by the cab driver.',
      });
    }

    const effectiveComparison = amountDemanded ?? expectedFare;
    const { absoluteDifference, percentageDifference } = computeDiffMetrics(
      expectedFare,
      effectiveComparison,
    );

    if (!plateInfo.validFormat) {
      missingInformation.push('Vehicle registration number (optional unless filing a grievance)');
    }

    if (acSurchargeDemanded || (amountDemanded !== null && amountDemanded > expectedFare + 10)) {
      const reasons = [];
      if (amountDemanded !== null && amountDemanded > expectedFare + 10) {
        reasons.push(
          `₹${amountDemanded} is ₹${Math.round((amountDemanded - expectedFare) * 100) / 100} above the ₹${expectedFare} upfront booking total`,
        );
      }
      if (acSurchargeDemanded) {
        reasons.push('an extra AC surcharge was requested separately from the booked fare');
      }

      return buildInvestigationOutcome({
        outcomeCode: OUTCOME_CODES.FARE_DISCREPANCY,
        vehicleCategory: 'cab',
        expectedFare,
        fairLimitWithDetour,
        meterReading: null,
        amountDemanded,
        absoluteDifference,
        percentageDifference,
        explanation: `Under consumer-protection and aggregator booking terms, ${reasons.join(
          ' and ',
        )}. Auto-rickshaw RTO meter cards do not apply to cabs.`,
        evidenceUsed,
        missingInformation,
        recommendedNextAction:
          'Refer to your in-app invoice, request official receipts for any toll or parking charges, and report unresolved billing differences through app support or the transport helpline.',
      });
    }

    return buildInvestigationOutcome({
      outcomeCode: OUTCOME_CODES.CONSISTENT,
      vehicleCategory: 'cab',
      expectedFare,
      fairLimitWithDetour,
      meterReading: null,
      amountDemanded,
      absoluteDifference,
      percentageDifference,
      explanation: `The requested cab amount of ₹${amountDemanded} aligns with your ₹${expectedFare} upfront booking quote${
        additionalCharges > 0 ? ` (including ₹${additionalCharges} receipted charges)` : ''
      }.`,
      evidenceUsed,
      missingInformation,
      recommendedNextAction:
        'Complete payment via your official booking invoice and keep the trip receipt for your records.',
    });
  }

  // AUTO-RICKSHAW INVESTIGATION PATH (Pune & PCMC RTO 1 Sep 2026 Notification)
  if (distanceKm !== null) {
    evidenceUsed.push(
      `Road distance: ${distanceKm} km (${
        state?.municipalZone === 'rural' ? 'outside municipal limits' : 'Pune/PCMC municipal limits'
      })`,
    );
    evidenceUsed.push('Pune & PCMC RTO Official Notification (effective 1 Sep 2026)');
  }
  if (meterReading !== null) {
    evidenceUsed.push(
      `Displayed meter reading: ₹${meterReading}${
        state?.evidenceConfidence?.meter ? ` (${state.evidenceConfidence.meter} confidence)` : ''
      }`,
    );
  }
  if (amountDemanded !== null) {
    evidenceUsed.push(`Amount demanded: ₹${amountDemanded}`);
  }
  if (plateInfo.validFormat && plateInfo.normalizedPlate) {
    evidenceUsed.push(
      `Vehicle registration: ${plateInfo.normalizedPlate}${
        plateInfo.rtoOffice ? ` (${plateInfo.rtoOffice})` : ''
      }`,
    );
  }

  // No route distance AND no fare/meter claim -> insufficient evidence
  if (distanceKm === null && amountDemanded === null && meterReading === null) {
    missingInformation.push(
      'Pickup and destination (or road distance in km)',
      'Amount demanded by driver or displayed meter reading (₹)',
    );
    return buildInvestigationOutcome({
      outcomeCode: OUTCOME_CODES.INSUFFICIENT_EVIDENCE,
      vehicleCategory: 'auto',
      expectedFare: null,
      fairLimitWithDetour: null,
      meterReading: null,
      amountDemanded: null,
      absoluteDifference: null,
      percentageDifference: null,
      explanation:
        'Route distance and fare details are not yet entered, so a tariff comparison cannot be completed.',
      evidenceUsed,
      missingInformation,
      recommendedNextAction:
        'Enter your pickup and destination locations along with the meter reading or amount requested.',
    });
  }

  // Route distance missing when user only gave an isolated meter reading (no demanded fare) or low-confidence OCR
  if (distanceKm === null) {
    missingInformation.push('Pickup and destination (or road distance in km)');
    if (amountDemanded === null) {
      missingInformation.push('Amount demanded by driver (₹)');
      return buildInvestigationOutcome({
        outcomeCode: OUTCOME_CODES.INSUFFICIENT_EVIDENCE,
        vehicleCategory: 'auto',
        expectedFare: null,
        fairLimitWithDetour: null,
        meterReading,
        amountDemanded: null,
        absoluteDifference: null,
        percentageDifference: null,
        explanation:
          'A route distance is needed to calculate the official Pune RTO expected fare and evaluate meter calibration.',
        evidenceUsed,
        missingInformation,
        recommendedNextAction:
          'Select your pickup and destination in Pune or PCMC so road distance can be calculated.',
      });
    }

    return buildInvestigationOutcome({
      outcomeCode: OUTCOME_CODES.ADDITIONAL_INFO_REQUIRED,
      vehicleCategory: 'auto',
      expectedFare: null,
      fairLimitWithDetour: null,
      meterReading,
      amountDemanded,
      absoluteDifference: null,
      percentageDifference: null,
      explanation: `Amount demanded (₹${amountDemanded}) is recorded, and route distance is needed to compute the official 1 Sep 2026 Pune RTO expected fare.`,
      evidenceUsed,
      missingInformation,
      recommendedNextAction:
        'Enter your pickup and destination locations (or trip distance in km) to verify the fare.',
    });
  }

  const fareCalc = calculateExpectedFareForJourney(state, tariffConfig);
  const expectedFare = fareCalc.expectedFare;
  const fairLimit = fareCalc.fairLimitWithDetour;
  const meterCalibratedTol = tariffConfig.appRules?.meterCalibratedToleranceRupees ?? 3;
  const meterMismatchTol = tariffConfig.appRules?.meterAskMismatchToleranceRupees ?? 2;
  const withinTariffTol = tariffConfig.appRules?.withinTariffToleranceRupees ?? 2;

  if (fareCalc.nightFactor > 1) {
    evidenceUsed.push(
      `Official night surcharge: +${Math.round((fareCalc.nightFactor - 1) * 100)}% (₹${fareCalc.nightSurchargeAmount})`,
    );
  }
  if (fareCalc.luggageCharge > 0) {
    evidenceUsed.push(
      `Large luggage allowance: ${fareCalc.luggageCount} piece(s) (₹${fareCalc.luggageCharge})`,
    );
  }

  // Distance known, neither meterReading nor amountDemanded provided yet
  if (meterReading === null && amountDemanded === null) {
    if (state?.evidenceConfidence?.meter === 'low') {
      missingInformation.push(
        'Clear meter reading or manual confirmation (₹)',
        'Amount demanded by driver (₹)',
      );
      return buildInvestigationOutcome({
        outcomeCode: OUTCOME_CODES.INSUFFICIENT_EVIDENCE,
        vehicleCategory: 'auto',
        expectedFare,
        fairLimitWithDetour: fairLimit,
        meterReading: null,
        amountDemanded: null,
        absoluteDifference: null,
        percentageDifference: null,
        explanation: `Expected Pune RTO fare for ${distanceKm} km is ₹${expectedFare} (up to ₹${fairLimit} with +10% route allowance), while the meter photo could not be read with sufficient clarity.`,
        evidenceUsed,
        missingInformation,
        recommendedNextAction:
          'Enter the displayed meter reading or the amount demanded manually to complete verification.',
      });
    }

    missingInformation.push('Amount demanded by driver (₹)', 'Displayed meter reading (₹, optional)');
    return buildInvestigationOutcome({
      outcomeCode: OUTCOME_CODES.ADDITIONAL_INFO_REQUIRED,
      vehicleCategory: 'auto',
      expectedFare,
      fairLimitWithDetour: fairLimit,
      meterReading: null,
      amountDemanded: null,
      absoluteDifference: null,
      percentageDifference: null,
      explanation: `Expected Pune RTO fare for ${distanceKm} km is ₹${expectedFare} (up to ₹${fairLimit} with +10% detour allowance). Enter the amount demanded or meter reading to verify.`,
      evidenceUsed,
      missingInformation,
      recommendedNextAction:
        'Enter the amount demanded by the auto-rickshaw driver (and meter reading if visible).',
    });
  }

  if (meterReading === null) {
    missingInformation.push('Displayed meter reading (optional)');
  }
  if (!plateInfo.validFormat) {
    missingInformation.push('Vehicle registration number (optional unless preparing a complaint)');
  }

  const comparisonTarget = amountDemanded !== null ? amountDemanded : meterReading;
  const { absoluteDifference, percentageDifference } = computeDiffMetrics(
    expectedFare,
    comparisonTarget,
  );

  const isMeterUnrecalibrated =
    meterReading !== null && meterReading < expectedFare - meterCalibratedTol;
  const isMeterCalibratedInBand =
    meterReading !== null &&
    meterReading >= expectedFare - meterCalibratedTol &&
    meterReading <= fairLimit + withinTariffTol;

  // Outcome 3: Possible meter recalibration issue (when meter < expectedFare - 3 and driver has not demanded > fairLimit + 2)
  if (
    isMeterUnrecalibrated &&
    (amountDemanded === null || amountDemanded <= fairLimit + withinTariffTol)
  ) {
    return buildInvestigationOutcome({
      outcomeCode: OUTCOME_CODES.RECALIBRATION_ISSUE,
      vehicleCategory: 'auto',
      expectedFare,
      fairLimitWithDetour: fairLimit,
      meterReading,
      amountDemanded,
      absoluteDifference,
      percentageDifference,
      explanation: `Displayed meter (₹${meterReading}) is below the 1 Sep 2026 expected tariff of ₹${expectedFare}, indicating the meter may still reflect pre-revision rates. Under Pune RTO transition rules, the official tariff card (₹${expectedFare}, up to ₹${fairLimit} with route variance) applies until ${tariffConfig.tariffCardValidUntil || '2027-02-28'}.`,
      evidenceUsed,
      missingInformation,
      recommendedNextAction: `Verify the trip distance against the official 1 Sep 2026 Pune RTO tariff card (expected ₹${expectedFare}).`,
    });
  }

  // Outcome 4: Amount demanded exceeds displayed meter (when calibrated meter is shown and amountDemanded > meterReading + 2)
  if (
    isMeterCalibratedInBand &&
    amountDemanded !== null &&
    amountDemanded > meterReading + meterMismatchTol
  ) {
    const overMeter = Math.round((amountDemanded - meterReading) * 100) / 100;
    return buildInvestigationOutcome({
      outcomeCode: OUTCOME_CODES.EXCEEDS_METER,
      vehicleCategory: 'auto',
      expectedFare,
      fairLimitWithDetour: fairLimit,
      meterReading,
      amountDemanded,
      absoluteDifference,
      percentageDifference,
      explanation: `The meter reading (₹${meterReading}) aligns with the 1 Sep 2026 Pune RTO tariff (expected ₹${expectedFare}), while the requested amount (₹${amountDemanded}) is ₹${overMeter} above the displayed meter.`,
      evidenceUsed,
      missingInformation,
      recommendedNextAction: `Point to the calibrated meter reading (₹${meterReading}) and pay according to the displayed meter${
        fareCalc.luggageCharge > 0 ? ' (including applicable large luggage charges)' : ''
      }. If unresolved, you may prepare a Pune RTO WhatsApp complaint.`,
    });
  }

  // Outcome 5: Possible fare discrepancy (amountDemanded > fairLimit + 2, or meter itself > fairLimit + 2)
  const exceedsFairLimit =
    (amountDemanded !== null && amountDemanded > fairLimit + withinTariffTol) ||
    (amountDemanded === null && meterReading !== null && meterReading > fairLimit + withinTariffTol);

  if (exceedsFairLimit) {
    const returnCheck =
      amountDemanded !== null
        ? detectReturnFareDemand({
            distanceKm,
            asked: amountDemanded,
            tariffFare: expectedFare,
            hour: fareCalc.hour,
            zone: fareCalc.municipalZone,
          })
        : { detected: false };

    const detourBand =
      amountDemanded !== null &&
      state?.routeBand &&
      Number.isFinite(Number(state.routeBand.maxDistanceKm)) &&
      Number(state.routeBand.maxDistanceKm) > distanceKm
        ? evaluateRouteDetourBand(
            {
              distanceKm,
              maxAlternateKm: Number(state.routeBand.maxDistanceKm),
              asked: amountDemanded,
              nightFactor: fareCalc.nightFactor,
              bags: fareCalc.luggageCount,
            },
            tariffConfig,
          )
        : null;

    const contextualNotes = [];
    if (isMeterUnrecalibrated) {
      contextualNotes.push(
        `Although the meter (₹${meterReading}) appears unrecalibrated, the official 1 Sep 2026 tariff card is ₹${expectedFare} (up to ₹${fairLimit} with +10% route allowance).`,
      );
    }
    if (returnCheck.detected) {
      contextualNotes.push(
        'Pune & PCMC RTO rules do not permit a 50% daytime return-fare surcharge.',
      );
    } else if (
      fareCalc.municipalZone === 'urban' &&
      fareCalc.hour === 23 &&
      amountDemanded !== null &&
      amountDemanded >= Math.round(expectedFare * 1.2)
    ) {
      contextualNotes.push(
        'Inside Pune/PCMC municipal limits, the +25% night surcharge begins at 12:00 am midnight rather than 11:00 pm.',
      );
    }
    if (detourBand?.status === 'explained_by_alternate_route') {
      contextualNotes.push(
        `Note: An alternate ${detourBand.maxAlternateDistanceKm} km traffic route carries an official tariff of ₹${detourBand.alternateRouteTariffFare}; check whether a longer route was taken.`,
      );
    }

    const baseExplanation =
      amountDemanded !== null
        ? `For ${distanceKm} km, the expected Pune RTO fare is ₹${expectedFare} (up to ₹${fairLimit} with a +10% route allowance), whereas ₹${amountDemanded} was requested (a difference of ₹${Math.round(
            (amountDemanded - expectedFare) * 100,
          ) / 100}).`
        : `For ${distanceKm} km, the expected Pune RTO fare is ₹${expectedFare} (up to ₹${fairLimit} with a +10% route allowance), whereas the meter displays ₹${meterReading}.`;

    return buildInvestigationOutcome({
      outcomeCode: OUTCOME_CODES.FARE_DISCREPANCY,
      vehicleCategory: 'auto',
      expectedFare,
      fairLimitWithDetour: fairLimit,
      meterReading,
      amountDemanded,
      absoluteDifference,
      percentageDifference,
      explanation: [baseExplanation, ...contextualNotes].join(' '),
      evidenceUsed,
      missingInformation,
      recommendedNextAction:
        'Share the 1 Sep 2026 Pune RTO fare breakdown with the driver, confirm whether any traffic detour or waiting occurred, and prepare an editable Pune RTO WhatsApp complaint (8275330101) if the discrepancy remains unresolved.',
    });
  }

  // Outcome 1: Fare appears consistent
  return buildInvestigationOutcome({
    outcomeCode: OUTCOME_CODES.CONSISTENT,
    vehicleCategory: 'auto',
    expectedFare,
    fairLimitWithDetour: fairLimit,
    meterReading,
    amountDemanded,
    absoluteDifference,
    percentageDifference,
    explanation: `For ${distanceKm} km, the expected Pune RTO fare is ₹${expectedFare} (up to ₹${fairLimit} with +10% route allowance), and ${
      amountDemanded !== null ? `₹${amountDemanded}` : `the meter reading of ₹${meterReading}`
    } falls within the expected range.`,
    evidenceUsed,
    missingInformation,
    recommendedNextAction: 'Fare aligns with the 1 Sep 2026 Pune & PCMC RTO tariff notification.',
  });
}

/**
 * Create a clean canonical journey state object, applying optional overrides.
 *
 * @param {Record<string, unknown>} [overrides={}]
 */
export function createInitialJourneyState(overrides = {}) {
  const baseState = {
    pickup: '',
    destination: '',
    pickupCoords: null,
    destinationCoords: null,
    distanceKm: null,
    durationMinutes: null,
    durationText: '',
    encodedPolyline: '',
    routeBand: null,
    rideDateTime: formatLocalIsoDateTime(),
    vehicleCategory: 'auto',
    municipalZone: 'urban',
    luggageCount: 0,
    meterReading: null,
    amountDemanded: null,
    upfrontAppFare: null,
    additionalCharges: 0,
    acSurchargeDemanded: false,
    vehicleRegistration: '',
    preferredLanguage: 'en',
    evidenceConfidence: {
      meter: null,
      plate: null,
      booking: null,
    },
    expectedFareResult: null,
    investigationResult: null,
    revision: 0,
  };

  if (!overrides || typeof overrides !== 'object' || Object.keys(overrides).length === 0) {
    return baseState;
  }

  const applied = applyJourneyDelta(baseState, overrides);
  return {
    ...applied,
    revision:
      overrides.revision !== undefined && Number.isFinite(Number(overrides.revision))
        ? Math.max(0, Math.floor(Number(overrides.revision)))
        : 0,
  };
}

/**
 * Apply a partial multi-turn update (`patch`) onto `prevState`:
 * - Modifies ONLY fields explicitly present in `patch`, preserving all unrelated confirmed fields.
 * - Automatically invalidates route distance & derived fare/investigation results when `pickup`,
 *   `destination`, `pickupCoords`, or `destinationCoords` changes without an explicit `distanceKm`.
 * - Automatically recomputes `expectedFareResult` (never applying auto tariffs to `'cab'`) and
 *   refreshes `investigationResult` when verification evidence is present.
 *
 * @param {object} prevState
 * @param {Record<string, unknown>} [patch={}]
 * @param {typeof DEFAULT_TARIFF_CONFIG} [tariffConfig=DEFAULT_TARIFF_CONFIG]
 */
export function applyJourneyDelta(
  prevState,
  patch = {},
  tariffConfig = DEFAULT_TARIFF_CONFIG,
) {
  const base =
    prevState && typeof prevState === 'object'
      ? cloneStateSnapshot(prevState)
      : createInitialJourneyState();

  if (!patch || typeof patch !== 'object') {
    return base;
  }

  const next = { ...base };

  // Resolve canonical keys + non-destructive legacy aliases when canonical key is omitted
  const pickupInput = hasOwn(patch, 'pickup')
    ? patch.pickup
    : hasOwn(patch, 'origin')
      ? patch.origin
      : undefined;
  const destinationInput = hasOwn(patch, 'destination') ? patch.destination : undefined;
  const pickupCoordsInput = hasOwn(patch, 'pickupCoords')
    ? patch.pickupCoords
    : hasOwn(patch, 'originCoords')
      ? patch.originCoords
      : undefined;
  const destinationCoordsInput = hasOwn(patch, 'destinationCoords')
    ? patch.destinationCoords
    : undefined;

  let locationChanged = false;

  if (pickupInput !== undefined) {
    const cleanPickup = pickupInput === null ? '' : String(pickupInput).trim();
    if (cleanPickup !== base.pickup) {
      locationChanged = true;
    }
    next.pickup = cleanPickup;
  }

  if (destinationInput !== undefined) {
    const cleanDestination = destinationInput === null ? '' : String(destinationInput).trim();
    if (cleanDestination !== base.destination) {
      locationChanged = true;
    }
    next.destination = cleanDestination;
  }

  if (pickupCoordsInput !== undefined) {
    const cleanOriginCoords = normalizeCoords(pickupCoordsInput);
    if (!coordsEqual(cleanOriginCoords, base.pickupCoords)) {
      locationChanged = true;
    }
    next.pickupCoords = cleanOriginCoords;
  }

  if (destinationCoordsInput !== undefined) {
    const cleanDestCoords = normalizeCoords(destinationCoordsInput);
    if (!coordsEqual(cleanDestCoords, base.destinationCoords)) {
      locationChanged = true;
    }
    next.destinationCoords = cleanDestCoords;
  }

  if (patch.distanceKm !== undefined) {
    next.distanceKm = normalizeNullablePositiveNumber(patch.distanceKm);
  }
  if (patch.durationMinutes !== undefined) {
    next.durationMinutes = normalizeNullablePositiveNumber(patch.durationMinutes);
  }
  if (patch.durationText !== undefined) {
    next.durationText = patch.durationText === null ? '' : String(patch.durationText).trim();
  }
  if (patch.encodedPolyline !== undefined) {
    next.encodedPolyline = patch.encodedPolyline === null ? '' : String(patch.encodedPolyline);
  }
  if (patch.routeBand !== undefined) {
    next.routeBand =
      patch.routeBand && typeof patch.routeBand === 'object' ? { ...patch.routeBand } : null;
  }

  if (patch.rideDateTime !== undefined) {
    next.rideDateTime =
      patch.rideDateTime === null || String(patch.rideDateTime).trim() === ''
        ? base.rideDateTime || formatLocalIsoDateTime()
        : String(patch.rideDateTime).trim();
  }

  const vehicleCatInput = hasOwn(patch, 'vehicleCategory')
    ? patch.vehicleCategory
    : hasOwn(patch, 'mode')
      ? patch.mode
      : undefined;
  if (vehicleCatInput !== undefined) {
    next.vehicleCategory = normalizeVehicleCategory(vehicleCatInput, base.vehicleCategory);
  }

  const zoneInput = hasOwn(patch, 'municipalZone')
    ? patch.municipalZone
    : hasOwn(patch, 'zone')
      ? patch.zone
      : undefined;
  if (zoneInput !== undefined) {
    next.municipalZone = normalizeMunicipalZone(zoneInput, base.municipalZone);
  }

  const luggageInput = hasOwn(patch, 'luggageCount')
    ? patch.luggageCount
    : hasOwn(patch, 'bags')
      ? patch.bags
      : undefined;
  if (luggageInput !== undefined) {
    next.luggageCount = normalizeNonNegativeInt(luggageInput, base.luggageCount);
  } else if (patch.luggageDelta !== undefined && Number.isFinite(Number(patch.luggageDelta))) {
    next.luggageCount = Math.max(0, base.luggageCount + Math.trunc(Number(patch.luggageDelta)));
  }

  const meterInput = hasOwn(patch, 'meterReading')
    ? patch.meterReading
    : hasOwn(patch, 'meter')
      ? patch.meter
      : undefined;
  if (meterInput !== undefined) {
    next.meterReading = normalizeNullableNonNegativeNumber(meterInput);
  }

  const askedInput = hasOwn(patch, 'amountDemanded')
    ? patch.amountDemanded
    : hasOwn(patch, 'asked')
      ? patch.asked
      : undefined;
  if (askedInput !== undefined) {
    next.amountDemanded = normalizeNullableNonNegativeNumber(askedInput);
  }

  if (patch.upfrontAppFare !== undefined) {
    next.upfrontAppFare = normalizeNullablePositiveNumber(patch.upfrontAppFare);
  }

  if (patch.additionalCharges !== undefined) {
    next.additionalCharges = normalizeNonNegativeNumber(patch.additionalCharges, 0);
  }

  if (patch.acSurchargeDemanded !== undefined) {
    next.acSurchargeDemanded = Boolean(patch.acSurchargeDemanded);
  }

  const plateInput = hasOwn(patch, 'vehicleRegistration')
    ? patch.vehicleRegistration
    : hasOwn(patch, 'vehicleNumber')
      ? patch.vehicleNumber
      : undefined;
  if (plateInput !== undefined) {
    next.vehicleRegistration = normalizeVehicleRegistration(plateInput);
  }

  const langInput = hasOwn(patch, 'preferredLanguage')
    ? patch.preferredLanguage
    : hasOwn(patch, 'language')
      ? patch.language
      : undefined;
  if (langInput !== undefined) {
    next.preferredLanguage = normalizePreferredLanguage(langInput, base.preferredLanguage);
  }

  if (patch.evidenceConfidence !== undefined) {
    next.evidenceConfidence = normalizeEvidenceConfidence(
      base.evidenceConfidence,
      patch.evidenceConfidence,
    );
  }

  const invalidatedByLocationChange = locationChanged && patch.distanceKm === undefined;

  if (invalidatedByLocationChange) {
    next.distanceKm = null;
    next.durationMinutes = null;
    next.durationText = '';
    next.encodedPolyline = '';
    next.routeBand = null;
    next.expectedFareResult = null;
    next.investigationResult = null;
  } else {
    if (patch.expectedFareResult !== undefined) {
      next.expectedFareResult = patch.expectedFareResult;
    } else if (next.vehicleCategory === 'auto') {
      next.expectedFareResult =
        next.distanceKm !== null && next.distanceKm > 0
          ? calculateExpectedFareForJourney(next, tariffConfig)
          : null;
    } else {
      // Cab mode: recompute when upfrontAppFare > 0, or mark awaiting_booking_quote
      next.expectedFareResult = calculateExpectedFareForJourney(next, tariffConfig);
    }

    if (patch.investigationResult !== undefined) {
      next.investigationResult = patch.investigationResult;
    } else if (
      next.amountDemanded !== null ||
      next.meterReading !== null ||
      next.acSurchargeDemanded ||
      base.investigationResult !== null
    ) {
      next.investigationResult = investigateJourneyDiscrepancy(next, tariffConfig);
    }
  }

  next.revision = (Number(base.revision) || 0) + 1;
  return next;
}

/**
 * Create a reactive canonical Journey Store supporting partial updates, luggage steppers,
 * bounded undo history, preference-preserving reset, async race-condition tokens, and subscriptions.
 *
 * @param {Record<string, unknown>} [initialState={}]
 * @param {object} [options]
 * @param {typeof DEFAULT_TARIFF_CONFIG} [options.tariffConfig=DEFAULT_TARIFF_CONFIG]
 * @param {number} [options.maxHistory=30]
 */
export function createJourneyStore(
  initialState = {},
  { tariffConfig = DEFAULT_TARIFF_CONFIG, maxHistory = MAX_STORE_HISTORY } = {},
) {
  let state = createInitialJourneyState(initialState);
  const history = [];
  const subscribers = new Set();
  const asyncTokens = new Map();

  function pushHistory(snapshot) {
    history.push(cloneStateSnapshot(snapshot));
    if (history.length > maxHistory) {
      history.shift();
    }
  }

  function notify(prevState) {
    const currentSnapshot = cloneStateSnapshot(state);
    for (const listener of subscribers) {
      listener(currentSnapshot, cloneStateSnapshot(prevState));
    }
  }

  function getState() {
    return cloneStateSnapshot(state);
  }

  function updateJourney(patch = {}) {
    if (!patch || typeof patch !== 'object') return getState();
    const prev = state;
    pushHistory(prev);
    state = applyJourneyDelta(prev, patch, tariffConfig);
    notify(prev);
    return getState();
  }

  function addLuggage(count = 1) {
    const step = Math.max(1, Math.floor(Number(count) || 1));
    return updateJourney({ luggageCount: state.luggageCount + step });
  }

  function removeLuggage(count = 1) {
    const step = Math.max(1, Math.floor(Number(count) || 1));
    return updateJourney({ luggageCount: Math.max(0, state.luggageCount - step) });
  }

  function canUndo() {
    return history.length > 0;
  }

  function undo() {
    if (history.length === 0) {
      return getState();
    }
    const prev = state;
    const restored = history.pop();
    state = {
      ...cloneStateSnapshot(restored),
      revision: (Number(prev.revision) || 0) + 1,
    };
    notify(prev);
    return getState();
  }

  function resetJourney({ keepPreferences = true } = {}) {
    const prev = state;
    pushHistory(prev);
    // Invalidate all in-flight async tokens on reset so stale responses cannot overwrite fresh state
    for (const [ch, val] of asyncTokens.entries()) {
      asyncTokens.set(ch, val + 1);
    }
    const baseOverrides = keepPreferences ? { preferredLanguage: prev.preferredLanguage } : {};
    state = {
      ...createInitialJourneyState(baseOverrides),
      revision: (Number(prev.revision) || 0) + 1,
    };
    notify(prev);
    return getState();
  }

  function nextAsyncToken(channel = 'default') {
    const key = String(channel || 'default');
    const nextVal = (asyncTokens.get(key) || 0) + 1;
    asyncTokens.set(key, nextVal);
    return nextVal;
  }

  function isLatestToken(channel, token) {
    const key = String(channel || 'default');
    if (token === undefined || token === null || !asyncTokens.has(key)) {
      return false;
    }
    return asyncTokens.get(key) === token;
  }

  function subscribe(fn) {
    if (typeof fn !== 'function') {
      throw new TypeError('Subscriber must be a function.');
    }
    subscribers.add(fn);
    return () => {
      subscribers.delete(fn);
    };
  }

  return {
    getState,
    updateJourney,
    addLuggage,
    removeLuggage,
    canUndo,
    undo,
    resetJourney,
    nextAsyncToken,
    isLatestToken,
    subscribe,
  };
}
