/**
 * @file lib/cab-dispute-rules.js
 * @description Pure deterministic evaluators for:
 * 1. App/local cab fare disputes (consumer-protection & aggregator-booking checks,
 *    strictly distinct from Pune RTO auto-rickshaw meter tariff law).
 * 2. Real Pune auto-rickshaw commuter ground patterns (unauthorized daytime 1.5x
 *    "half-return / दीडपट" demands and premature 11:00–11:59 pm urban night surcharges)
 *    without altering `public/js/tariff-engine.js` arithmetic.
 */

const CAB_FLAG_LABELS = Object.freeze({
  unauthorized_ac_surcharge: 'unauthorized extra AC surcharge demanded',
  off_app_coercion: 'off-app / extra cash fare demand beyond booking',
  unreceipted_toll: 'unreceipted toll or parking charge demanded',
  above_booked_fare: 'amount demanded exceeds +10% booked fare variance limit',
});

/**
 * Deterministically evaluate an app-based or pre-booked local cab fare dispute.
 * Framed strictly as consumer-protection & aggregator-booking analysis — never
 * claims auto-rickshaw RTO meter tariff cards govern cab fares.
 *
 * @param {object} input
 * @param {number | null} [input.distanceKm=null]
 * @param {number} input.upfrontAppFare
 * @param {number} input.asked
 * @param {boolean} [input.acSurchargeDemanded=false]
 * @param {boolean} [input.offAppDemand=false]
 * @param {boolean} [input.unreceiptedToll=false]
 */
export function evaluateCabDispute({
  distanceKm = null,
  upfrontAppFare,
  asked,
  acSurchargeDemanded = false,
  offAppDemand = false,
  unreceiptedToll = false,
} = {}) {
  const bookedFare = Number(upfrontAppFare);
  if (
    upfrontAppFare === null ||
    upfrontAppFare === undefined ||
    upfrontAppFare === '' ||
    !Number.isFinite(bookedFare) ||
    bookedFare <= 0
  ) {
    const err = new RangeError('Upfront booked cab fare must be greater than 0.');
    err.statusCode = 400;
    throw err;
  }

  const askedAmount = Number(asked);
  if (
    asked === null ||
    asked === undefined ||
    asked === '' ||
    !Number.isFinite(askedAmount) ||
    askedAmount < 0
  ) {
    const err = new RangeError('Amount asked must be 0 or greater.');
    err.statusCode = 400;
    throw err;
  }

  const normalizedDistanceKm =
    distanceKm !== null &&
    distanceKm !== undefined &&
    distanceKm !== '' &&
    Number.isFinite(Number(distanceKm)) &&
    Number(distanceKm) > 0
      ? Number(distanceKm)
      : null;

  const acFlag = Boolean(acSurchargeDemanded);
  const offAppFlag = Boolean(offAppDemand);
  const tollFlag = Boolean(unreceiptedToll);

  // Normalize IEEE-754 floating-point drift before rounding
  const fairLimit = Math.round(Number((bookedFare * 1.1).toFixed(6)));

  const flags = [];
  if (acFlag) flags.push('unauthorized_ac_surcharge');
  if (offAppFlag) flags.push('off_app_coercion');
  if (tollFlag) flags.push('unreceipted_toll');
  if (askedAmount > fairLimit) flags.push('above_booked_fare');

  const hasCoercionFlags = acFlag || offAppFlag || tollFlag;

  let verdictCode;
  let verdictLabel;
  let verdictTone;

  if (askedAmount > fairLimit || acFlag || offAppFlag) {
    verdictCode = 'overcharge';
    verdictLabel = 'Cab overcharge / violation';
    verdictTone = 'red';
  } else if (askedAmount <= bookedFare + 5 && !hasCoercionFlags) {
    verdictCode = 'within_booking';
    verdictLabel = 'Within booked fare';
    verdictTone = 'green';
  } else {
    verdictCode = 'minor_variance';
    verdictLabel = 'Above booked fare';
    verdictTone = 'amber';
  }

  const overFairLimit = Math.max(0, askedAmount - fairLimit);
  const overTariff = askedAmount - bookedFare;

  const meterMessage =
    flags.length === 0
      ? 'Auto-rickshaw RTO tariff meters do not apply to app/local cabs; fare aligns with upfront booking terms.'
      : `Consumer & aggregator booking check (not auto RTO meter law): ${flags
          .map((code) => CAB_FLAG_LABELS[code] || code)
          .join('; ')}.`;

  return {
    mode: 'cab',
    distanceKm: normalizedDistanceKm,
    tariffFare: bookedFare,
    fairLimit,
    asked: askedAmount,
    verdictCode,
    verdictLabel,
    verdictTone,
    overFairLimit,
    overTariff,
    flags,
    meter: {
      provided: false,
      meter: null,
      calibrated: null,
      status: 'not_applicable',
      flags,
      message: meterMessage,
    },
  };
}

/**
 * Detect common Pune & PCMC auto-rickshaw commuter dispute patterns from
 * an already-computed `evaluateRide` output without modifying tariff math.
 *
 * Patterns detected:
 * - `daytime_half_return`: Daytime (`hour >= 5 && hour < 23`) quote around 1.5x
 *   (`1.45x`–`1.58x` of `tariffFare`), reflecting unauthorized "half-return / दीडपट" demands.
 * - `premature_urban_night`: Inside municipal limits (`zone === 'urban'`) at `hour === 23`
 *   where `asked >= round(tariffFare * 1.2)`, clarifying urban +25% night surcharge starts
 *   at 00:00 midnight (23:00 start applies only outside municipal limits at +40%).
 *
 * @param {object} params
 * @param {{ tariffFare: number, asked?: number, hour?: number, zone?: 'urban' | 'rural' }} params.evaluation
 * @param {number} [params.asked]
 * @param {number} [params.hour]
 * @param {'urban' | 'rural'} [params.zone]
 * @returns {Array<{ code: 'daytime_half_return' | 'premature_urban_night', label: string, detail: string }>}
 */
export function detectPuneAutoGroundPatterns({ evaluation, asked, hour, zone } = {}) {
  if (!evaluation || typeof evaluation.tariffFare !== 'number' || !Number.isFinite(evaluation.tariffFare)) {
    return [];
  }

  const resolvedAsked = Number(asked ?? evaluation.asked);
  const resolvedHour = Number(hour ?? evaluation.hour);
  const resolvedZone = zone ?? evaluation.zone ?? 'urban';

  if (!Number.isFinite(resolvedAsked) || !Number.isFinite(resolvedHour)) {
    return [];
  }

  const patterns = [];

  const halfReturnMin = Math.round(evaluation.tariffFare * 1.45);
  const halfReturnMax = Math.round(evaluation.tariffFare * 1.58);
  if (
    resolvedHour >= 5 &&
    resolvedHour < 23 &&
    resolvedAsked >= halfReturnMin &&
    resolvedAsked <= halfReturnMax
  ) {
    patterns.push({
      code: 'daytime_half_return',
      label: 'Unauthorized daytime 1.5× ("half-return / दीडपट") demand',
      detail: `Asked ₹${resolvedAsked} during daytime hours (05:00–23:00), matching ~1.5× of the ₹${evaluation.tariffFare} official Pune RTO tariff. Daytime "half-return / दीडपट" charges are not permitted inside Pune & PCMC.`,
    });
  }

  const prematureNightThreshold = Math.round(evaluation.tariffFare * 1.2);
  if (
    resolvedZone === 'urban' &&
    resolvedHour === 23 &&
    resolvedAsked >= prematureNightThreshold
  ) {
    patterns.push({
      code: 'premature_urban_night',
      label: 'Premature urban night surcharge before midnight',
      detail: `At 11:00–11:59 pm inside Pune/PCMC municipal limits, regular daytime tariff (₹${evaluation.tariffFare}) still applies. Urban +25% night surcharge starts strictly at 00:00 midnight (the 11:00 pm start with +40% applies only outside municipal limits).`,
    });
  }

  return patterns;
}
