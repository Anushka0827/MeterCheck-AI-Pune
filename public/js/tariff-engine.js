/**
 * Pure tariff engine, fair-limit calculator, meter logic, and RTO complaint builder
 * for MeterCheck Pune (tariff effective 1 Sep 2026).
 */

export const DEFAULT_TARIFF_CONFIG = Object.freeze({
  effectiveDate: '2026-09-01',
  tariffCardValidUntil: '2027-02-28',
  baseFare: {
    firstKm: 1.5,
    minimumRupees: 30,
    extraPerKmRupees: 20,
  },
  nightSurcharge: {
    urban: {
      factor: 1.25,
      percent: 25,
      startHour: 0,
      endHour: 5,
    },
    rural: {
      factor: 1.4,
      percent: 40,
      startHour: 23,
      endHour: 5,
    },
  },
  luggage: {
    perPieceRupees: 3,
  },
  appRules: {
    fairRouteMarginRatio: 1.1,
    withinTariffToleranceRupees: 2,
    aboveTariffMaxRatio: 1.15,
    meterCalibratedToleranceRupees: 3,
    meterAskMismatchToleranceRupees: 2,
  },
  rto: {
    whatsappNumber: '918275330101',
    displayPhone: '8275330101',
  },
});

/**
 * Extract the local hour (0-23) from a Date, ISO-local string ("YYYY-MM-DDTHH:mm"), or hour number.
 * @param {Date | string | number} dateTimeInput
 * @returns {number}
 */
export function extractHour(dateTimeInput) {
  if (typeof dateTimeInput === 'number' && Number.isFinite(dateTimeInput)) {
    const h = Math.floor(dateTimeInput);
    if (h >= 0 && h <= 23) return h;
    throw new RangeError('Hour must be between 0 and 23');
  }

  if (typeof dateTimeInput === 'string') {
    const match = dateTimeInput.match(/T(\d{2}):(\d{2})/);
    if (match) {
      const hour = Number.parseInt(match[1], 10);
      if (hour >= 0 && hour <= 23) return hour;
    }
    const parsed = new Date(dateTimeInput);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.getHours();
    }
    throw new TypeError(`Invalid ride date/time string: ${dateTimeInput}`);
  }

  if (dateTimeInput instanceof Date && !Number.isNaN(dateTimeInput.getTime())) {
    return dateTimeInput.getHours();
  }

  throw new TypeError('Invalid ride date/time');
}

/**
 * Compute the night surcharge multiplier from zone and ride hour.
 * Urban: 1.25 if hour < 5 (midnight to 5 am)
 * Rural: 1.40 if hour >= 23 or hour < 5 (11 pm to 5 am)
 * Otherwise: 1
 *
 * @param {'urban' | 'rural'} zone
 * @param {number} hour
 * @param {typeof DEFAULT_TARIFF_CONFIG} [config]
 * @returns {number}
 */
export function getNightFactor(zone, hour, config = DEFAULT_TARIFF_CONFIG) {
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) {
    throw new RangeError('Hour must be an integer between 0 and 23');
  }

  const night = config.nightSurcharge;
  if (zone === 'urban') {
    return hour >= night.urban.startHour && hour < night.urban.endHour
      ? night.urban.factor
      : 1;
  }
  if (zone === 'rural') {
    return hour >= night.rural.startHour || hour < night.rural.endHour
      ? night.rural.factor
      : 1;
  }
  throw new TypeError(`Unknown zone: ${zone}`);
}

/**
 * Calculate the official Pune RTO fare for a given distance, night multiplier, and bag count.
 * Formula:
 *   base = d <= 1.5 ? 30 : 30 + (d - 1.5) * 20
 *   fare = round(base * nightFactor) + 3 * bags
 *
 * @param {number} distanceKm
 * @param {number} [nightFactor=1]
 * @param {number} [bags=0]
 * @param {typeof DEFAULT_TARIFF_CONFIG} [config]
 * @returns {number}
 */
export function calculateFare(
  distanceKm,
  nightFactor = 1,
  bags = 0,
  config = DEFAULT_TARIFF_CONFIG,
) {
  if (typeof distanceKm !== 'number' || !Number.isFinite(distanceKm) || distanceKm <= 0) {
    throw new RangeError('Distance must be a positive number');
  }
  if (typeof nightFactor !== 'number' || !Number.isFinite(nightFactor) || nightFactor < 1) {
    throw new RangeError('Night factor must be >= 1');
  }
  const cleanBags = Number.isFinite(bags) ? Math.max(0, Math.floor(bags)) : 0;

  const { firstKm, minimumRupees, extraPerKmRupees } = config.baseFare;
  const luggageRate = config.luggage.perPieceRupees;

  const base =
    distanceKm <= firstKm
      ? minimumRupees
      : minimumRupees + (distanceKm - firstKm) * extraPerKmRupees;

  // Normalize IEEE-754 floating-point drift before rounding (e.g. 173.59999999999997 -> 173.6)
  const nightAdjusted = Math.round(Number((base * nightFactor).toFixed(6)));
  return nightAdjusted + luggageRate * cleanBags;
}

/**
 * Evaluate the driver's meter reading against the official tariff and amount asked.
 *
 * @param {object} params
 * @param {number | null | undefined} params.meter
 * @param {number} params.tariffFare
 * @param {number} params.fairLimit
 * @param {number} params.asked
 * @param {typeof DEFAULT_TARIFF_CONFIG} [config]
 */
export function evaluateMeter(
  { meter, tariffFare, fairLimit, asked },
  config = DEFAULT_TARIFF_CONFIG,
) {
  if (meter === null || meter === undefined || meter === '' || !Number.isFinite(Number(meter))) {
    return {
      provided: false,
      meter: null,
      calibrated: null,
      flags: [],
      status: 'not_provided',
      message: 'No meter reading entered. Enter or scan the meter to check calibration.',
    };
  }

  const meterValue = Number(meter);
  const {
    withinTariffToleranceRupees,
    meterCalibratedToleranceRupees,
    meterAskMismatchToleranceRupees,
  } = config.appRules;

  const calibrated = meterValue >= tariffFare - meterCalibratedToleranceRupees;

  if (!calibrated) {
    return {
      provided: true,
      meter: meterValue,
      calibrated: false,
      flags: [],
      status: 'unrecalibrated',
      message:
        'Meter probably not recalibrated; temporary tariff card applies until 28 Feb 2027.',
    };
  }

  const flags = [];
  if (meterValue > fairLimit + withinTariffToleranceRupees) {
    flags.push({
      code: 'fast_meter',
      label: 'Possible fast meter',
      detail: `Calibrated meter shows ₹${meterValue}, above the ₹${fairLimit} fair route limit (+₹${withinTariffToleranceRupees} tolerance).`,
    });
  }
  if (asked > meterValue + meterAskMismatchToleranceRupees) {
    flags.push({
      code: 'asked_more_than_meter',
      label: 'Asked more than the meter shows',
      detail: `Driver asked ₹${asked}, which is ₹${asked - meterValue} more than the ₹${meterValue} meter reading.`,
    });
  }

  if (flags.length === 0) {
    return {
      provided: true,
      meter: meterValue,
      calibrated: true,
      flags: [],
      status: 'aligned',
      message: 'Meter appears calibrated and aligns with the ride distance and amount asked.',
    };
  }

  return {
    provided: true,
    meter: meterValue,
    calibrated: true,
    flags,
    status: 'flagged',
    message: flags.map((f) => f.label).join(' • '),
  };
}

/**
 * Evaluate a complete Pune auto-rickshaw ride.
 *
 * @param {object} input
 * @param {number} input.distanceKm
 * @param {number} input.asked
 * @param {Date | string | number} [input.rideDateTime]
 * @param {'urban' | 'rural'} [input.zone='urban']
 * @param {number} [input.bags=0]
 * @param {number | null} [input.meter=null]
 * @param {typeof DEFAULT_TARIFF_CONFIG} [config]
 */
export function evaluateRide(input, config = DEFAULT_TARIFF_CONFIG) {
  const distanceKm = Number(input.distanceKm);
  const asked = Number(input.asked);
  const zone = input.zone === 'rural' ? 'rural' : 'urban';
  const bags = Math.max(0, Math.floor(Number(input.bags || 0)));

  if (!Number.isFinite(distanceKm) || distanceKm <= 0) {
    throw new RangeError('Distance must be greater than 0 km.');
  }
  if (!Number.isFinite(asked) || asked < 0) {
    throw new RangeError('Amount asked must be 0 or greater.');
  }

  const hour =
    input.rideDateTime !== undefined && input.rideDateTime !== ''
      ? extractHour(input.rideDateTime)
      : new Date().getHours();

  const nightFactor = getNightFactor(zone, hour, config);
  const tariffFare = calculateFare(distanceKm, nightFactor, bags, config);
  const fairDistanceKm = Number((distanceKm * config.appRules.fairRouteMarginRatio).toFixed(4));
  const fairLimit = calculateFare(fairDistanceKm, nightFactor, bags, config);

  const withinMax = fairLimit + config.appRules.withinTariffToleranceRupees;
  const aboveMax = Math.round(fairLimit * config.appRules.aboveTariffMaxRatio);

  let verdictCode;
  let verdictLabel;
  let verdictTone;

  if (asked <= withinMax) {
    verdictCode = 'within_tariff';
    verdictLabel = 'Within tariff';
    verdictTone = 'green';
  } else if (asked <= aboveMax) {
    verdictCode = 'above_tariff';
    verdictLabel = 'Above tariff';
    verdictTone = 'amber';
  } else {
    verdictCode = 'overcharge';
    verdictLabel = 'Overcharge';
    verdictTone = 'red';
  }

  const overFairLimit = Math.max(0, asked - fairLimit);
  const overTariff = asked - tariffFare;

  const meterEval = evaluateMeter(
    {
      meter: input.meter,
      tariffFare,
      fairLimit,
      asked,
    },
    config,
  );

  return {
    distanceKm,
    fairDistanceKm,
    asked,
    zone,
    hour,
    nightFactor,
    bags,
    tariffFare,
    fairLimit,
    withinMax,
    aboveMax,
    verdictCode,
    verdictLabel,
    verdictTone,
    overFairLimit,
    overTariff,
    meter: meterEval,
  };
}

/**
 * Format a date/time string cleanly for the RTO complaint message.
 * @param {string | Date | undefined} rideDateTime
 * @returns {string}
 */
export function formatRideDateTime(rideDateTime) {
  if (!rideDateTime) return '[Date & time]';
  const parsed = rideDateTime instanceof Date ? rideDateTime : new Date(rideDateTime);
  if (Number.isNaN(parsed.getTime())) {
    return String(rideDateTime);
  }
  return parsed.toLocaleString('en-IN', {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
}

/**
 * Build a ready-to-send Pune RTO WhatsApp complaint message and wa.me URL.
 *
 * @param {object} params
 * @param {ReturnType<typeof evaluateRide>} params.evaluation
 * @param {string} [params.vehicleNumber]
 * @param {string} [params.route]
 * @param {string} [params.rideDateTime]
 * @param {string} [params.passengerName]
 * @param {string} [params.passengerMobile]
 * @param {typeof DEFAULT_TARIFF_CONFIG} [config]
 */
export function buildComplaint(
  {
    evaluation,
    vehicleNumber = '',
    route = '',
    rideDateTime = '',
    passengerName = '',
    passengerMobile = '',
  },
  config = DEFAULT_TARIFF_CONFIG,
) {
  const cleanVehicle = vehicleNumber.trim() || '[Vehicle No., e.g. MH-12-XX-XXXX]';
  const cleanRoute = route.trim() || '[Pickup to Drop location]';
  const cleanName = passengerName.trim() || '[Your Name]';
  const cleanMobile = passengerMobile.trim() || '[Your Mobile Number]';
  const formattedTime = formatRideDateTime(rideDateTime);
  const zoneLabel =
    evaluation.zone === 'rural' ? 'Outside municipal limits' : 'Inside Pune/PCMC city limits';
  const nightNote =
    evaluation.nightFactor > 1
      ? ` (${Math.round((evaluation.nightFactor - 1) * 100)}% night surcharge applied)`
      : '';

  const meterLine = evaluation.meter.provided
    ? `₹${evaluation.meter.meter} (${
        evaluation.meter.calibrated
          ? evaluation.meter.flags.length
            ? evaluation.meter.flags.map((f) => f.label).join('; ')
            : 'Calibrated'
          : 'Likely unrecalibrated meter'
      })`
    : 'Not recorded';

  const diffText =
    evaluation.overFairLimit > 0
      ? `₹${evaluation.overFairLimit} above fair limit (₹${evaluation.overTariff} above base RTO tariff)`
      : evaluation.overTariff > 0
        ? `₹${evaluation.overTariff} above base RTO tariff (within 10% route margin)`
        : '₹0 (within tariff)';

  const lines = [
    'Pune RTO Auto-Rickshaw Overcharge Complaint',
    '',
    `Name: ${cleanName}`,
    `Mobile: ${cleanMobile}`,
    `Vehicle Number: ${cleanVehicle}`,
    `Route: ${cleanRoute}`,
    `Date & Time: ${formattedTime}`,
    `Distance: ${evaluation.distanceKm} km | Zone: ${zoneLabel}${nightNote}`,
    `Large Bags (60×40 cm+): ${evaluation.bags}`,
    `RTO Tariff Fare (1 Sep 2026): ₹${evaluation.tariffFare} (Fair up to ₹${evaluation.fairLimit} with 10% route allowance)`,
    `Amount Demanded: ₹${evaluation.asked}`,
    `Meter Reading: ${meterLine}`,
    `Difference: ${diffText}`,
    '',
    `Description: Auto driver demanded ₹${evaluation.asked} for a ${evaluation.distanceKm} km trip where the official Pune RTO tariff is ₹${evaluation.tariffFare} (verdict: ${evaluation.verdictLabel}). Requesting action under Pune RTO rules.`,
    '',
    '[Please attach a photo of the auto-rickshaw showing its number plate before sending.]',
  ];

  const message = lines.join('\n');
  const whatsappNumber = config.rto?.whatsappNumber || '918275330101';
  const whatsappUrl = `https://wa.me/${whatsappNumber}?text=${encodeURIComponent(message)}`;

  return { message, whatsappUrl };
}
