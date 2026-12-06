import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_TARIFF_CONFIG,
  buildComplaint,
  calculateFare,
  evaluateMeter,
  evaluateRide,
  getNightFactor,
} from '../public/js/tariff-engine.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.resolve(__dirname, '../config/tariff.json');

test('config/tariff.json matches verified 1 Sep 2026 tariff constants', async () => {
  const raw = await fs.readFile(CONFIG_PATH, 'utf8');
  const config = JSON.parse(raw);

  assert.equal(config.effectiveDate, '2026-09-01');
  assert.equal(config.tariffCardValidUntil, '2027-02-28');
  assert.equal(config.baseFare.firstKm, 1.5);
  assert.equal(config.baseFare.minimumRupees, 30);
  assert.equal(config.baseFare.extraPerKmRupees, 20);
  assert.equal(config.nightSurcharge.urban.factor, 1.25);
  assert.equal(config.nightSurcharge.rural.factor, 1.4);
  assert.equal(config.luggage.perPieceRupees, 3);
  assert.equal(config.rto.whatsappNumber, '918275330101');

  assert.equal(
    config.nightSurcharge.urban.factor,
    DEFAULT_TARIFF_CONFIG.nightSurcharge.urban.factor,
  );
  assert.equal(
    config.nightSurcharge.rural.factor,
    DEFAULT_TARIFF_CONFIG.nightSurcharge.rural.factor,
  );
});

test('spec test cases for calculateFare all pass', () => {
  const cases = [
    { distance: 1.0, nightFactor: 1, bags: 0, expected: 30 },
    { distance: 1.5, nightFactor: 1, bags: 0, expected: 30 },
    { distance: 2.5, nightFactor: 1, bags: 0, expected: 50 },
    { distance: 6.2, nightFactor: 1, bags: 0, expected: 124 },
    { distance: 6.2 * 1.1, nightFactor: 1, bags: 0, expected: 136 },
    { distance: 6.2, nightFactor: 1.25, bags: 0, expected: 155 },
    { distance: 6.2, nightFactor: 1.4, bags: 2, expected: 180 },
  ];

  for (const tc of cases) {
    const actual = calculateFare(tc.distance, tc.nightFactor, tc.bags);
    assert.equal(
      actual,
      tc.expected,
      `Expected ₹${tc.expected} for d=${tc.distance}, night=${tc.nightFactor}, bags=${tc.bags}, got ₹${actual}`,
    );
  }
});

test('nightFactor boundary hours for urban and rural zones', () => {
  // Urban: midnight (0) to 5 am (hour < 5) => 1.25
  assert.equal(getNightFactor('urban', 0), 1.25);
  assert.equal(getNightFactor('urban', 4), 1.25);
  assert.equal(getNightFactor('urban', 5), 1);
  assert.equal(getNightFactor('urban', 23), 1);

  // Rural: 11 pm (23) to 5 am (hour >= 23 || hour < 5) => 1.40
  assert.equal(getNightFactor('rural', 23), 1.4);
  assert.equal(getNightFactor('rural', 0), 1.4);
  assert.equal(getNightFactor('rural', 4), 1.4);
  assert.equal(getNightFactor('rural', 5), 1);
  assert.equal(getNightFactor('rural', 22), 1);
});

test('evaluateRide demo scenario and verdict thresholds', () => {
  // Demo scenario: 6.2 km, driver asks ₹170 during day
  const demo = evaluateRide({
    distanceKm: 6.2,
    asked: 170,
    rideDateTime: '2026-10-15T14:30',
    zone: 'urban',
    bags: 0,
  });
  assert.equal(demo.tariffFare, 124);
  assert.equal(demo.fairLimit, 136);
  assert.equal(demo.verdictCode, 'overcharge');
  assert.equal(demo.verdictTone, 'red');
  assert.equal(demo.overFairLimit, 34);

  // Within tariff: asked <= high + 2 => 136 + 2 = 138
  const within = evaluateRide({
    distanceKm: 6.2,
    asked: 138,
    rideDateTime: '2026-10-15T14:30',
    zone: 'urban',
  });
  assert.equal(within.verdictCode, 'within_tariff');
  assert.equal(within.verdictTone, 'green');

  // Above tariff: 139 .. round(136 * 1.15) = 156
  const aboveLow = evaluateRide({
    distanceKm: 6.2,
    asked: 139,
    rideDateTime: '2026-10-15T14:30',
    zone: 'urban',
  });
  assert.equal(aboveLow.verdictCode, 'above_tariff');
  assert.equal(aboveLow.verdictTone, 'amber');

  const aboveHigh = evaluateRide({
    distanceKm: 6.2,
    asked: 156,
    rideDateTime: '2026-10-15T14:30',
    zone: 'urban',
  });
  assert.equal(aboveHigh.verdictCode, 'above_tariff');

  const justOver = evaluateRide({
    distanceKm: 6.2,
    asked: 157,
    rideDateTime: '2026-10-15T14:30',
    zone: 'urban',
  });
  assert.equal(justOver.verdictCode, 'overcharge');

  // Hinjewadi to Hadapsar intro example: 26 km, ₹850 quoted off-meter
  const hinjewadi = evaluateRide({
    distanceKm: 26,
    asked: 850,
    rideDateTime: '2026-10-15T18:30',
    zone: 'urban',
    bags: 0,
  });
  assert.equal(hinjewadi.tariffFare, 520);
  assert.equal(hinjewadi.fairLimit, 572);
  assert.equal(hinjewadi.overFairLimit, 278);
  assert.equal(hinjewadi.verdictCode, 'overcharge');
});

test('evaluateMeter handles unrecalibrated meters without flagging driver, and flags calibrated anomalies', () => {
  // Old meter reading ₹98 when 1 Sep 2026 tariff is ₹124 (< 124 - 3)
  const unrecalibrated = evaluateMeter({
    meter: 98,
    tariffFare: 124,
    fairLimit: 136,
    asked: 124,
  });
  assert.equal(unrecalibrated.calibrated, false);
  assert.equal(unrecalibrated.status, 'unrecalibrated');
  assert.equal(unrecalibrated.flags.length, 0);
  assert.match(unrecalibrated.message, /28 Feb 2027/);

  // Calibrated fast meter: meter 145 > fairLimit (136) + 2
  const fastMeter = evaluateMeter({
    meter: 145,
    tariffFare: 124,
    fairLimit: 136,
    asked: 145,
  });
  assert.equal(fastMeter.calibrated, true);
  assert.equal(fastMeter.status, 'flagged');
  assert.deepEqual(
    fastMeter.flags.map((f) => f.code),
    ['fast_meter'],
  );

  // Calibrated meter, driver asked > meter + 2
  const askedMore = evaluateMeter({
    meter: 124,
    tariffFare: 124,
    fairLimit: 136,
    asked: 170,
  });
  assert.equal(askedMore.calibrated, true);
  assert.deepEqual(
    askedMore.flags.map((f) => f.code),
    ['asked_more_than_meter'],
  );

  // Calibrated and aligned
  const aligned = evaluateMeter({
    meter: 124,
    tariffFare: 124,
    fairLimit: 136,
    asked: 124,
  });
  assert.equal(aligned.status, 'aligned');
  assert.equal(aligned.flags.length, 0);
});

test('buildComplaint formats RTO WhatsApp link and includes key ride evidence', () => {
  const evaluation = evaluateRide({
    distanceKm: 6.2,
    asked: 170,
    rideDateTime: '2026-10-15T14:30',
    zone: 'urban',
    bags: 0,
    meter: 124,
  });

  const { message, whatsappUrl } = buildComplaint({
    evaluation,
    vehicleNumber: 'MH-12-XY-4321',
    route: 'Shivajinagar Metro to Hinjewadi Phase 1',
    rideDateTime: '2026-10-15T14:30',
    passengerName: 'Aarav Kulkarni',
    passengerMobile: '9876543210',
  });

  assert.match(message, /MH-12-XY-4321/);
  assert.match(message, /Shivajinagar Metro to Hinjewadi Phase 1/);
  assert.match(message, /₹124/);
  assert.match(message, /₹170/);
  assert.match(message, /Asked more than the meter shows/);
  assert.ok(whatsappUrl.startsWith('https://wa.me/918275330101?text='));
});
