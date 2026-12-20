import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  OUTCOME_CODES,
  OUTCOME_LABELS,
  applyJourneyDelta,
  calculateExpectedFareForJourney,
  createInitialJourneyState,
  createJourneyStore,
  investigateJourneyDiscrepancy,
} from '../public/js/journey-state.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

test('public/js/journey-state.js is a pure browser+Node ES module with zero node:* imports', async () => {
  const source = await fs.readFile(
    path.resolve(__dirname, '..', 'public', 'js', 'journey-state.js'),
    'utf8',
  );
  assert.doesNotMatch(source, /from\s+['"]node:/);
  assert.doesNotMatch(source, /import\s*\(\s*['"]node:/);
  assert.equal(Object.values(OUTCOME_CODES).length, 6);
});

test('createInitialJourneyState initializes all canonical fields and applies optional overrides', () => {
  const initial = createInitialJourneyState();
  assert.equal(initial.pickup, '');
  assert.equal(initial.destination, '');
  assert.equal(initial.pickupCoords, null);
  assert.equal(initial.destinationCoords, null);
  assert.equal(initial.distanceKm, null);
  assert.equal(initial.durationMinutes, null);
  assert.equal(initial.durationText, '');
  assert.equal(initial.encodedPolyline, '');
  assert.equal(initial.routeBand, null);
  assert.match(initial.rideDateTime, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
  assert.equal(initial.vehicleCategory, 'auto');
  assert.equal(initial.municipalZone, 'urban');
  assert.equal(initial.luggageCount, 0);
  assert.equal(initial.meterReading, null);
  assert.equal(initial.amountDemanded, null);
  assert.equal(initial.upfrontAppFare, null);
  assert.equal(initial.additionalCharges, 0);
  assert.equal(initial.acSurchargeDemanded, false);
  assert.equal(initial.vehicleRegistration, '');
  assert.equal(initial.preferredLanguage, 'en');
  assert.deepEqual(initial.evidenceConfidence, { meter: null, plate: null, booking: null });
  assert.equal(initial.expectedFareResult, null);
  assert.equal(initial.investigationResult, null);
  assert.equal(initial.revision, 0);

  const withOverrides = createInitialJourneyState({
    pickup: 'Swargate',
    destination: 'Kothrud',
    distanceKm: 6.8,
    rideDateTime: '2026-12-19T14:30',
    preferredLanguage: 'mr',
    vehicleRegistration: 'mh 12 ab 1234',
  });
  assert.equal(withOverrides.preferredLanguage, 'mr');
  assert.equal(withOverrides.vehicleRegistration, 'MH-12-AB-1234');
  assert.equal(withOverrides.expectedFareResult?.status, 'ready');
  assert.equal(withOverrides.expectedFareResult?.expectedFare, 136);
  assert.equal(withOverrides.revision, 0);
});

test('applyJourneyDelta preserves unrelated fields and invalidates stale route when location changes without distanceKm', () => {
  const turn1 = createInitialJourneyState({
    pickup: 'Swargate',
    destination: 'Kothrud',
    pickupCoords: { lat: 18.5018, lng: 73.8636 },
    destinationCoords: { lat: 18.5074, lng: 73.8077 },
    distanceKm: 6.8,
    durationMinutes: 22,
    durationText: '22 min',
    encodedPolyline: 'mock_poly',
    routeBand: { minDistanceKm: 6.8, maxDistanceKm: 7.4, alternativeCount: 2, trafficDelayMinutes: 3 },
    rideDateTime: '2026-12-19T14:00',
    luggageCount: 1,
    amountDemanded: 250,
    preferredLanguage: 'mr',
    vehicleRegistration: 'MH-12-XY-9876',
  });

  assert.equal(turn1.expectedFareResult.expectedFare, 139); // 136 + 3 (1 bag)
  assert.equal(turn1.investigationResult.outcome, OUTCOME_CODES.FARE_DISCREPANCY);

  // Turn 2: Adjust rideDateTime to midnight (00:30) — preserves pickup, destination, bags, plate, demanded fare
  const turn2 = applyJourneyDelta(turn1, { rideDateTime: '2026-12-19T00:30' });
  assert.equal(turn2.pickup, 'Swargate');
  assert.equal(turn2.destination, 'Kothrud');
  assert.equal(turn2.luggageCount, 1);
  assert.equal(turn2.amountDemanded, 250);
  assert.equal(turn2.preferredLanguage, 'mr');
  assert.equal(turn2.vehicleRegistration, 'MH-12-XY-9876');
  // 6.8 km base = 136; * 1.25 urban night = 170; + 3 bag = 173
  assert.equal(turn2.expectedFareResult.expectedFare, 173);
  assert.equal(turn2.expectedFareResult.nightSurchargeAmount, 34);

  // Turn 3: Change destination WITHOUT providing distanceKm -> invalidates route & derived results, keeps pickup & bags & asked
  const turn3 = applyJourneyDelta(turn2, { destination: 'Karve Nagar' });
  assert.equal(turn3.pickup, 'Swargate');
  assert.equal(turn3.destination, 'Karve Nagar');
  assert.equal(turn3.luggageCount, 1);
  assert.equal(turn3.amountDemanded, 250);
  assert.equal(turn3.distanceKm, null);
  assert.equal(turn3.durationMinutes, null);
  assert.equal(turn3.durationText, '');
  assert.equal(turn3.encodedPolyline, '');
  assert.equal(turn3.routeBand, null);
  assert.equal(turn3.expectedFareResult, null);
  assert.equal(turn3.investigationResult, null);

  // Turn 4: Route resolved with new distanceKm -> recomputes expectedFareResult & investigationResult
  const turn4 = applyJourneyDelta(turn3, {
    destination: 'Karve Nagar',
    distanceKm: 6.4,
    durationMinutes: 19,
    durationText: '19 min',
  });
  assert.equal(turn4.distanceKm, 6.4);
  // 6.4 km base = 30 + 4.9*20 = 128; * 1.25 night = 160; + 3 bag = 163
  assert.equal(turn4.expectedFareResult.expectedFare, 163);
  assert.equal(turn4.investigationResult.outcome, OUTCOME_CODES.FARE_DISCREPANCY);
});

test('calculateExpectedFareForJourney strictly separates auto RTO tariff from cab booking quotes', () => {
  const autoBreakdown = calculateExpectedFareForJourney({
    vehicleCategory: 'auto',
    distanceKm: 6.2,
    rideDateTime: '2026-12-19T01:15',
    municipalZone: 'urban',
    luggageCount: 2,
  });
  assert.equal(autoBreakdown.status, 'ready');
  assert.equal(autoBreakdown.vehicleCategory, 'auto');
  assert.equal(autoBreakdown.baseFare, 30);
  assert.equal(autoBreakdown.extraKm, 4.7);
  assert.equal(autoBreakdown.extraDistanceCharge, 94);
  assert.equal(autoBreakdown.nightFactor, 1.25);
  assert.equal(autoBreakdown.nightSurchargeAmount, 31); // 155 - 124
  assert.equal(autoBreakdown.luggageCharge, 6);
  assert.equal(autoBreakdown.expectedFare, 161); // 155 + 6
  assert.equal(autoBreakdown.tariffSource, 'Pune & PCMC RTO Official Notification');
  assert.equal(autoBreakdown.effectiveDate, '2026-09-01');
  assert.match(autoBreakdown.detourAllowanceNote, /not official RTO tariff law/);

  // Cab WITHOUT upfrontAppFare must NEVER calculate auto ₹30 + ₹20/km even when distanceKm is present!
  const cabAwaiting = calculateExpectedFareForJourney({
    vehicleCategory: 'cab',
    distanceKm: 18.5,
    upfrontAppFare: null,
  });
  assert.equal(cabAwaiting.status, 'awaiting_booking_quote');
  assert.equal(cabAwaiting.vehicleCategory, 'cab');
  assert.equal(cabAwaiting.expectedFare, null);
  assert.equal(cabAwaiting.distanceKm, 18.5);

  // Cab WITH upfrontAppFare + verified additionalCharges
  const cabReady = calculateExpectedFareForJourney({
    vehicleCategory: 'cab',
    distanceKm: 18.5,
    upfrontAppFare: 340,
    additionalCharges: 45,
  });
  assert.equal(cabReady.status, 'ready');
  assert.equal(cabReady.vehicleCategory, 'cab');
  assert.equal(cabReady.expectedFare, 385);
  assert.equal(cabReady.upfrontAppFare, 340);
  assert.equal(cabReady.additionalCharges, 45);
});

test('investigateJourneyDiscrepancy maps strictly to all 6 neutral non-accusatory outcomes', () => {
  const outcomesSeen = [];

  // 1. consistent
  const rConsistent = investigateJourneyDiscrepancy({
    vehicleCategory: 'auto',
    distanceKm: 6.2,
    rideDateTime: '2026-12-19T14:00',
    municipalZone: 'urban',
    meterReading: 124,
    amountDemanded: 126,
  });
  assert.equal(rConsistent.outcome, OUTCOME_CODES.CONSISTENT);
  assert.equal(rConsistent.outcomeLabel, 'Fare appears consistent');
  assert.equal(rConsistent.expectedFare, 124);
  assert.equal(rConsistent.absoluteDifference, 2);
  assert.equal(rConsistent.percentageDifference, 1.6);
  outcomesSeen.push(rConsistent);

  // 2. additional_info_required
  const rMoreInfo = investigateJourneyDiscrepancy({
    vehicleCategory: 'auto',
    distanceKm: 6.2,
    rideDateTime: '2026-12-19T14:00',
    meterReading: null,
    amountDemanded: null,
  });
  assert.equal(rMoreInfo.outcome, OUTCOME_CODES.ADDITIONAL_INFO_REQUIRED);
  assert.equal(rMoreInfo.outcomeLabel, 'Additional information required');
  assert.equal(rMoreInfo.expectedFare, 124);
  assert.equal(rMoreInfo.percentageDifference, null);
  assert.ok(rMoreInfo.missingInformation.length > 0);
  outcomesSeen.push(rMoreInfo);

  // 3. recalibration_issue (meter < expectedFare - 3, tariff card rule until 28 Feb 2027)
  const rRecalibration = investigateJourneyDiscrepancy({
    vehicleCategory: 'auto',
    distanceKm: 6.2,
    rideDateTime: '2026-12-19T14:00',
    meterReading: 96,
    amountDemanded: 124,
  });
  assert.equal(rRecalibration.outcome, OUTCOME_CODES.RECALIBRATION_ISSUE);
  assert.equal(rRecalibration.outcomeLabel, 'Possible meter recalibration issue');
  assert.match(rRecalibration.explanation, /2027-02-28/);
  outcomesSeen.push(rRecalibration);

  // 4. exceeds_meter (calibrated meter shown and amountDemanded > meterReading + 2)
  const rExceedsMeter = investigateJourneyDiscrepancy({
    vehicleCategory: 'auto',
    distanceKm: 6.2,
    rideDateTime: '2026-12-19T14:00',
    meterReading: 124,
    amountDemanded: 160,
  });
  assert.equal(rExceedsMeter.outcome, OUTCOME_CODES.EXCEEDS_METER);
  assert.equal(rExceedsMeter.outcomeLabel, 'Amount demanded exceeds displayed meter');
  assert.equal(rExceedsMeter.absoluteDifference, 36);
  assert.equal(rExceedsMeter.percentageDifference, 29);
  outcomesSeen.push(rExceedsMeter);

  // 5a. fare_discrepancy (auto amountDemanded > fairLimit + 2)
  const rAutoDiscrepancy = investigateJourneyDiscrepancy({
    vehicleCategory: 'auto',
    distanceKm: 6.2,
    rideDateTime: '2026-12-19T14:00',
    meterReading: null,
    amountDemanded: 250,
  });
  assert.equal(rAutoDiscrepancy.outcome, OUTCOME_CODES.FARE_DISCREPANCY);
  assert.equal(rAutoDiscrepancy.outcomeLabel, 'Possible fare discrepancy');
  assert.equal(rAutoDiscrepancy.absoluteDifference, 126);
  assert.equal(rAutoDiscrepancy.percentageDifference, 101.6);
  outcomesSeen.push(rAutoDiscrepancy);

  // 5b. fare_discrepancy (cab amountDemanded > upfrontAppFare + additionalCharges + 10 or unauthorized AC surcharge)
  const rCabDiscrepancy = investigateJourneyDiscrepancy({
    vehicleCategory: 'cab',
    upfrontAppFare: 300,
    additionalCharges: 20,
    amountDemanded: 390,
    acSurchargeDemanded: true,
  });
  assert.equal(rCabDiscrepancy.outcome, OUTCOME_CODES.FARE_DISCREPANCY);
  assert.equal(rCabDiscrepancy.outcomeLabel, 'Possible fare discrepancy');
  assert.equal(rCabDiscrepancy.expectedFare, 320);
  assert.equal(rCabDiscrepancy.absoluteDifference, 70);
  outcomesSeen.push(rCabDiscrepancy);

  // 6. insufficient_evidence
  const rInsufficient = investigateJourneyDiscrepancy({
    vehicleCategory: 'auto',
    distanceKm: null,
    meterReading: null,
    amountDemanded: null,
  });
  assert.equal(rInsufficient.outcome, OUTCOME_CODES.INSUFFICIENT_EVIDENCE);
  assert.equal(rInsufficient.outcomeLabel, 'Insufficient evidence');
  assert.equal(rInsufficient.percentageDifference, null);
  outcomesSeen.push(rInsufficient);

  // Verify NO outcome ever accuses a driver of fraud/scam/theft
  for (const res of outcomesSeen) {
    assert.ok(Object.values(OUTCOME_LABELS).includes(res.outcomeLabel));
    assert.ok(Array.isArray(res.evidenceUsed));
    assert.ok(Array.isArray(res.missingInformation));
    assert.equal(typeof res.recommendedNextAction, 'string');
    assert.doesNotMatch(
      `${res.outcomeLabel} ${res.explanation} ${res.recommendedNextAction}`,
      /\b(fraud|fraudulent|scam|scammer|cheat|cheating|thief|theft|criminal)\b/i,
    );
  }
});

test('createJourneyStore supports luggage steppers, undo history, resetJourney, subscriptions, and stale async token guards', () => {
  const store = createJourneyStore({
    pickup: 'Shivajinagar',
    destination: 'Kothrud',
    distanceKm: 6.2,
    rideDateTime: '2026-12-19T15:00',
    preferredLanguage: 'hi',
  });

  const notifications = [];
  const unsubscribe = store.subscribe((next, prev) => {
    notifications.push({ prevRev: prev.revision, nextRev: next.revision, bags: next.luggageCount });
  });

  assert.equal(store.getState().expectedFareResult.expectedFare, 124);

  store.addLuggage(2);
  assert.equal(store.getState().luggageCount, 2);
  assert.equal(store.getState().expectedFareResult.expectedFare, 130); // +6

  store.removeLuggage(1);
  assert.equal(store.getState().luggageCount, 1);
  assert.equal(store.getState().expectedFareResult.expectedFare, 127); // +3

  // Undo restores 2 bags
  assert.equal(store.canUndo(), true);
  store.undo();
  assert.equal(store.getState().luggageCount, 2);
  assert.equal(store.getState().expectedFareResult.expectedFare, 130);

  // Async token race condition protection
  const routeToken1 = store.nextAsyncToken('route');
  const routeToken2 = store.nextAsyncToken('route');
  const aiToken1 = store.nextAsyncToken('agent');
  assert.equal(store.isLatestToken('route', routeToken1), false);
  assert.equal(store.isLatestToken('route', routeToken2), true);
  assert.equal(store.isLatestToken('agent', aiToken1), true);

  // resetJourney preserves language preference by default and invalidates in-flight tokens
  const resetState = store.resetJourney({ keepPreferences: true });
  assert.equal(resetState.pickup, '');
  assert.equal(resetState.distanceKm, null);
  assert.equal(resetState.preferredLanguage, 'hi');
  assert.equal(store.isLatestToken('route', routeToken2), false);
  assert.equal(store.isLatestToken('agent', aiToken1), false);

  assert.equal(notifications.length, 4);
  unsubscribe();
  store.addLuggage(1);
  assert.equal(notifications.length, 4);
});
