import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateRide } from '../public/js/tariff-engine.js';
import {
  PUNE_RTO_WHATSAPP_HELPLINE,
  analyzeOnGroundContext,
  detectReturnFareDemand,
  evaluateRouteDetourBand,
  resolvePuneRtoJurisdiction,
} from '../public/js/pune-on-ground.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MODULE_PATH = path.resolve(__dirname, '../public/js/pune-on-ground.js');

test('public/js/pune-on-ground.js is pure browser-and-Node ESM with zero node:* imports', async () => {
  const source = await fs.readFile(MODULE_PATH, 'utf8');
  assert.doesNotMatch(source, /from\s+['"]node:/);
  assert.doesNotMatch(source, /import\s*\(\s*['"]node:/);
  assert.doesNotMatch(source, /\brequire\s*\(/);
});

test('detectReturnFareDemand flags daytime 1.5x (दीडपट) surcharge with trilingual explanations', () => {
  // 6.2 km = ₹124 official daytime tariff; driver demands ₹185 at 2:00 PM (hour 14)
  const res = detectReturnFareDemand({
    distanceKm: 6.2,
    asked: 185,
    tariffFare: 124,
    hour: 14,
    zone: 'urban',
  });

  assert.equal(res.detected, true);
  assert.equal(res.code, 'daytime_half_return');
  assert.equal(res.extraDemandedRupees, 61);
  assert.ok(res.ratio >= 1.42 && res.ratio <= 1.62, `Expected ratio ~1.492, got ${res.ratio}`);
  assert.equal(res.ratio, 1.492);

  for (const lang of ['en', 'mr', 'hi']) {
    assert.equal(typeof res.title[lang], 'string');
    assert.ok(res.title[lang].length > 5);
    assert.equal(typeof res.explanation[lang], 'string');
    assert.ok(res.explanation[lang].includes('185'));
    assert.ok(res.explanation[lang].includes('124'));
  }

  assert.match(res.rtoRuleNote, /25%/);
  assert.match(res.rtoRuleNote, /40%/);
});

test('detectReturnFareDemand does NOT flag legitimate 1 AM night surcharges (1.25x urban / 1.40x rural)', () => {
  // 1 AM urban ride via evaluateRide (tariffFare = ₹155, asked = ₹155)
  const nightUrbanEval = evaluateRide({
    distanceKm: 6.2,
    asked: 155,
    rideDateTime: '2026-12-19T01:15',
    zone: 'urban',
  });
  const urbanCheck = detectReturnFareDemand(nightUrbanEval);
  assert.equal(urbanCheck.detected, false);
  assert.equal(urbanCheck.code, null);

  // Even if caller passes daytime base ₹124 against ₹155 (1.25x) or ₹185 (1.5x) at 1 AM, hour=1 is night
  const rawUrbanNight125 = detectReturnFareDemand({
    distanceKm: 6.2,
    asked: 155,
    tariffFare: 124,
    hour: 1,
    zone: 'urban',
  });
  assert.equal(rawUrbanNight125.detected, false);
  assert.equal(rawUrbanNight125.code, null);

  const rawUrbanNight150 = detectReturnFareDemand({
    distanceKm: 6.2,
    asked: 185,
    tariffFare: 124,
    hour: 1,
    zone: 'urban',
  });
  assert.equal(rawUrbanNight150.detected, false);

  // 1 AM rural ride via evaluateRide (tariffFare = ₹174, asked = ₹174)
  const nightRuralEval = evaluateRide({
    distanceKm: 6.2,
    asked: 174,
    rideDateTime: '2026-12-19T01:15',
    zone: 'rural',
  });
  const ruralCheck = detectReturnFareDemand(nightRuralEval);
  assert.equal(ruralCheck.detected, false);
  assert.equal(ruralCheck.code, null);

  // Even comparing ₹174 against ₹124 base at 1 AM (1.403x), neither hour nor ratio triggers daytime half-return
  const rawRuralNight140 = detectReturnFareDemand({
    distanceKm: 6.2,
    asked: 174,
    tariffFare: 124,
    hour: 1,
    zone: 'rural',
  });
  assert.equal(rawRuralNight140.detected, false);
});

test('detectReturnFareDemand enforces urban vs rural 11 PM hour window, ratio [1.42, 1.62], and ₹15 min diff', () => {
  // At 11:30 PM (hour 23): urban is STILL daytime (night starts at 00:00), rural is already night (starts 23:00)
  const urbanAt11Pm = detectReturnFareDemand({
    distanceKm: 6.2,
    asked: 186,
    tariffFare: 124,
    hour: 23,
    zone: 'urban',
  });
  assert.equal(urbanAt11Pm.detected, true);
  assert.equal(urbanAt11Pm.code, 'daytime_half_return');

  const ruralAt11Pm = detectReturnFareDemand({
    distanceKm: 6.2,
    asked: 186,
    tariffFare: 124,
    hour: 23,
    zone: 'rural',
  });
  assert.equal(ruralAt11Pm.detected, false);

  // Exact ratio bounds [1.42, 1.62]
  assert.equal(
    detectReturnFareDemand({ distanceKm: 5, asked: 142, tariffFare: 100, hour: 10 }).detected,
    true,
  );
  assert.equal(
    detectReturnFareDemand({ distanceKm: 5, asked: 162, tariffFare: 100, hour: 10 }).detected,
    true,
  );
  assert.equal(
    detectReturnFareDemand({ distanceKm: 5, asked: 141, tariffFare: 100, hour: 10 }).detected,
    false,
  );
  assert.equal(
    detectReturnFareDemand({ distanceKm: 5, asked: 163, tariffFare: 100, hour: 10 }).detected,
    false,
  );

  // Minimum ₹15 difference threshold on short base-fare rides (tariff ₹30)
  assert.equal(
    detectReturnFareDemand({ distanceKm: 1.2, asked: 44, tariffFare: 30, hour: 11 }).detected,
    false,
  );
  assert.equal(
    detectReturnFareDemand({ distanceKm: 1.2, asked: 45, tariffFare: 30, hour: 11 }).detected,
    true,
  );
});

test('evaluateRouteDetourBand classifies shortest route, valid traffic detour, and overcharge beyond all routes', () => {
  // Shortest 6.2 km = ₹124; alternate detour 7.8 km = 30 + 6.3 * 20 = ₹156
  const withinShortest = evaluateRouteDetourBand({
    distanceKm: 6.2,
    maxAlternateKm: 7.8,
    asked: 126, // <= 124 + 2 tolerance
  });
  assert.equal(withinShortest.status, 'within_shortest_tariff');
  assert.equal(withinShortest.shortestDistanceKm, 6.2);
  assert.equal(withinShortest.maxAlternateDistanceKm, 7.8);
  assert.equal(withinShortest.shortestTariffFare, 124);
  assert.equal(withinShortest.alternateRouteTariffFare, 156);
  assert.equal(withinShortest.overLongestRouteRupees, 0);

  const explainedByDetour = evaluateRouteDetourBand({
    distanceKm: 6.2,
    maxAlternateKm: 7.8,
    asked: 155, // > 126 and <= 156 + 2
  });
  assert.equal(explainedByDetour.status, 'explained_by_alternate_route');
  assert.equal(explainedByDetour.overLongestRouteRupees, 0);
  assert.ok(explainedByDetour.summary.en.includes('7.8 km'));
  assert.ok(explainedByDetour.summary.mr.includes('156'));
  assert.ok(explainedByDetour.summary.hi.includes('156'));

  const exceedsAll = evaluateRouteDetourBand({
    distanceKm: 6.2,
    maxAlternateKm: 7.8,
    asked: 190, // > 158
  });
  assert.equal(exceedsAll.status, 'exceeds_all_valid_routes');
  assert.equal(exceedsAll.overLongestRouteRupees, 34); // 190 - 156
  assert.ok(exceedsAll.summary.en.includes('₹34'));
});

test('evaluateRouteDetourBand handles nightFactor, bags, missing maxAlternateKm, and invalid inputs', () => {
  // 6.2 km urban night (1.25x) + 2 bags = 155 + 6 = ₹161
  // No alternate route (maxAlternateKm = null) -> clamps to 6.2 km
  const singleRoute = evaluateRouteDetourBand({
    distanceKm: 6.2,
    maxAlternateKm: null,
    asked: 170,
    nightFactor: 1.25,
    bags: 2,
  });
  assert.equal(singleRoute.maxAlternateDistanceKm, 6.2);
  assert.equal(singleRoute.shortestTariffFare, 161);
  assert.equal(singleRoute.alternateRouteTariffFare, 161);
  assert.equal(singleRoute.status, 'exceeds_all_valid_routes');
  assert.equal(singleRoute.overLongestRouteRupees, 9);

  assert.throws(
    () => evaluateRouteDetourBand({ distanceKm: 0, maxAlternateKm: 2, asked: 50 }),
    RangeError,
  );
  assert.throws(
    () => evaluateRouteDetourBand({ distanceKm: 3, maxAlternateKm: 4, asked: -10 }),
    RangeError,
  );
});

test('resolvePuneRtoJurisdiction normalizes messy plates and maps MH-12, MH-14, other MH, and out-of-state RTOs', () => {
  // Messy lowercase MH-12
  const mh12 = resolvePuneRtoJurisdiction('mh12ab1234');
  assert.deepEqual(mh12, {
    validFormat: true,
    normalizedPlate: 'MH-12-AB-1234',
    rtoCode: 'MH-12',
    rtoOffice: 'Pune Regional Transport Office (Sangam Bridge)',
    jurisdiction: 'Pune City (PMC)',
    isLocalPuneAutoPermit: true,
    whatsappHelpline: PUNE_RTO_WHATSAPP_HELPLINE,
    warning: null,
  });

  // Hyphenated MH-14
  const mh14 = resolvePuneRtoJurisdiction('MH-14-XY-9876');
  assert.deepEqual(mh14, {
    validFormat: true,
    normalizedPlate: 'MH-14-XY-9876',
    rtoCode: 'MH-14',
    rtoOffice: 'Pimpri-Chinchwad RTO (Purnanagar, Chinchwad)',
    jurisdiction: 'Pimpri-Chinchwad (PCMC)',
    isLocalPuneAutoPermit: true,
    whatsappHelpline: '918275330101',
    warning: null,
  });

  // Spaced with 3-digit serial number -> zero-padded to 4 digits
  const padded = resolvePuneRtoJurisdiction('MH 12 PQ 456');
  assert.equal(padded.validFormat, true);
  assert.equal(padded.normalizedPlate, 'MH-12-PQ-0456');
  assert.equal(padded.rtoCode, 'MH-12');
  assert.equal(padded.isLocalPuneAutoPermit, true);

  // Older no-series standard plates -> XX-00-0000
  const noSeriesSep = resolvePuneRtoJurisdiction('MH-12-456');
  assert.equal(noSeriesSep.validFormat, true);
  assert.equal(noSeriesSep.normalizedPlate, 'MH-12-0456');
  assert.equal(noSeriesSep.isLocalPuneAutoPermit, true);

  const noSeriesCompact = resolvePuneRtoJurisdiction('mh149876');
  assert.equal(noSeriesCompact.validFormat, true);
  assert.equal(noSeriesCompact.normalizedPlate, 'MH-14-9876');
  assert.equal(noSeriesCompact.rtoCode, 'MH-14');

  // Outside PMC/PCMC Maharashtra RTOs: MH-42 (Baramati), MH-53, MH-11
  for (const [raw, expectedCode, expectedNorm] of [
    ['mh 42 ab 1234', 'MH-42', 'MH-42-AB-1234'],
    ['MH-53-CD-0099', 'MH-53', 'MH-53-CD-0099'],
    ['MH11EF7890', 'MH-11', 'MH-11-EF-7890'],
  ]) {
    const otherMh = resolvePuneRtoJurisdiction(raw);
    assert.deepEqual(otherMh, {
      validFormat: true,
      normalizedPlate: expectedNorm,
      rtoCode: expectedCode,
      rtoOffice: `Maharashtra RTO (${expectedCode})`,
      jurisdiction: 'Outside PMC/PCMC',
      isLocalPuneAutoPermit: false,
      whatsappHelpline: '918275330101',
      warning: 'Registered outside MH-12/MH-14; verify local permit if plying inside Pune/PCMC.',
    });
  }

  // Out-of-state valid Indian registration
  const outOfState = resolvePuneRtoJurisdiction('KA-01-AB-1234');
  assert.equal(outOfState.validFormat, true);
  assert.equal(outOfState.normalizedPlate, 'KA-01-AB-1234');
  assert.equal(outOfState.rtoCode, 'KA-01');
  assert.equal(outOfState.isLocalPuneAutoPermit, false);
  assert.equal(
    outOfState.warning,
    'Out-of-state registration; commercial auto-rickshaws require a valid Maharashtra permit.',
  );

  // Empty, masked placeholders, invalid state codes, or helpline phone numbers
  const emptyRes = resolvePuneRtoJurisdiction('');
  assert.equal(emptyRes.validFormat, false);
  assert.equal(emptyRes.normalizedPlate, null);
  assert.equal(emptyRes.rtoCode, null);
  assert.equal(emptyRes.warning, null);

  for (const bad of ['MH-12-XX-XXXX', 'ZZ-12-AB-1234', 'MH-00-AB-1234', '918275330101', '???']) {
    const invalid = resolvePuneRtoJurisdiction(bad);
    assert.equal(invalid.validFormat, false, `Expected ${bad} to be invalid`);
    assert.equal(invalid.normalizedPlate, null);
    assert.equal(invalid.rtoCode, null);
    assert.equal(invalid.isLocalPuneAutoPermit, false);
    assert.equal(typeof invalid.warning, 'string');
  }
});

test('analyzeOnGroundContext aggregates return-fare check, route detour band, RTO jurisdiction, and insights', () => {
  // Scenario 1: Hinjewadi daytime 1.5x demand + exceeds alternate route + MH-42 plate
  const overchargeEval = evaluateRide({
    distanceKm: 6.2,
    asked: 185,
    rideDateTime: '2026-12-19T14:30',
    zone: 'urban',
  });

  const ctx = analyzeOnGroundContext({
    evaluation: overchargeEval,
    routeBand: {
      minDistanceKm: 6.2,
      maxDistanceKm: 7.2, // ₹144 alternate tariff
      alternativeCount: 2,
      trafficDelayMinutes: 8,
    },
    vehicleNumber: 'mh 42 xy 789',
  });

  assert.equal(ctx.returnFareCheck.detected, true);
  assert.equal(ctx.detourCheck?.status, 'exceeds_all_valid_routes');
  assert.equal(ctx.detourCheck?.overLongestRouteRupees, 41); // 185 - 144
  assert.equal(ctx.jurisdiction.normalizedPlate, 'MH-42-XY-0789');
  assert.equal(ctx.jurisdiction.isLocalPuneAutoPermit, false);

  const codes = ctx.actionableInsights.map((i) => i.code);
  assert.deepEqual(codes, [
    'daytime_half_return',
    'exceeds_all_valid_routes',
    'permit_jurisdiction_warning',
  ]);
  for (const insight of ctx.actionableInsights) {
    assert.equal(typeof insight.text, 'string');
    assert.equal(typeof insight.message.en, 'string');
    assert.equal(typeof insight.message.mr, 'string');
    assert.equal(typeof insight.message.hi, 'string');
  }

  // Scenario 2: Traffic detour explains higher fare + local MH-14 PCMC plate
  const detourEval = evaluateRide({
    distanceKm: 5.0, // ₹100 shortest
    asked: 120,
    rideDateTime: '2026-12-19T18:00',
    zone: 'urban',
  });
  const detourCtx = analyzeOnGroundContext({
    evaluation: detourEval,
    routeBand: { minDistanceKm: 5.0, maxDistanceKm: 6.1, alternativeCount: 2 }, // 6.1 km = ₹122
    vehicleNumber: 'MH14AB4321',
  });
  assert.equal(detourCtx.returnFareCheck.detected, false);
  assert.equal(detourCtx.detourCheck?.status, 'explained_by_alternate_route');
  assert.equal(detourCtx.jurisdiction.rtoCode, 'MH-14');
  assert.deepEqual(
    detourCtx.actionableInsights.map((i) => i.code),
    ['explained_by_alternate_route', 'local_pune_rto'],
  );

  // Scenario 3: Clean fair ride without routeBand or vehicleNumber
  const cleanEval = evaluateRide({
    distanceKm: 4.0,
    asked: 80,
    rideDateTime: '2026-12-19T10:00',
    zone: 'urban',
  });
  const cleanCtx = analyzeOnGroundContext({ evaluation: cleanEval });
  assert.equal(cleanCtx.returnFareCheck.detected, false);
  assert.equal(cleanCtx.detourCheck, null);
  assert.equal(cleanCtx.jurisdiction.validFormat, false);
  assert.deepEqual(cleanCtx.actionableInsights, []);
});
