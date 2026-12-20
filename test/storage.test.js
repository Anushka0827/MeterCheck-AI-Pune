import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_TARIFF_ID,
  computeJourneyFingerprint,
  createStorageRepository,
  fromFirestoreDocument,
  sanitizeJourneyRecord,
  toFirestoreFields,
} from '../lib/storage-repo.js';
import { createStorageHandler } from '../api/storage.js';
import { createMapsConfigHandler, PUNE_DEFAULT_MAP_CENTER } from '../api/maps-config.js';
import { createLogger } from '../lib/logger.js';
import { SlidingWindowRateLimiter } from '../lib/rate-limiter.js';

function createMockRes() {
  const headers = {};
  let rawBody = '';
  return {
    statusCode: 200,
    headers,
    setHeader(k, v) {
      headers[String(k).toLowerCase()] = v;
    },
    end(chunk) {
      if (chunk) rawBody += String(chunk);
    },
    json() {
      return rawBody ? JSON.parse(rawBody) : null;
    },
  };
}

function createMockReq({ method = 'GET', url = '/api/storage', headers = {}, body } = {}) {
  return {
    method,
    url,
    headers,
    socket: { remoteAddress: '127.0.0.1' },
    ...(body !== undefined ? { body } : {}),
  };
}

test('critical honesty rule: repository reports memory-fallback until real Firestore call succeeds', async () => {
  const repo = createStorageRepository({
    sessionSecret: 'test-secret-honesty-key-0123456789',
    env: {},
  });

  assert.deepEqual(repo.getPersistenceStatus(), {
    mode: 'memory-fallback',
    firestoreVerified: false,
  });

  const session = await repo.initSession({ isGuest: true });
  assert.equal(session.persistenceMode, 'memory-fallback');
  assert.equal(repo.getPersistenceStatus().firestoreVerified, false);
});

test('guest session init, returning profile update, and language normalization via /api/storage', async () => {
  const repo = createStorageRepository({
    sessionSecret: 'test-secret-profile-key-0123456789',
    env: {},
  });
  const handler = createStorageHandler({ repo });

  // 1. Initialize guest session
  const initRes = createMockRes();
  await handler(
    createMockReq({
      method: 'POST',
      url: '/api/storage',
      body: { action: 'session:init', isGuest: true, preferredLanguage: 'mr' },
    }),
    initRes,
  );

  assert.equal(initRes.statusCode, 200);
  const initData = initRes.json();
  assert.match(initData.uid, /^usr_[a-f0-9]+$/);
  assert.ok(initData.sessionToken.startsWith(`${initData.uid}.`));
  assert.equal(initRes.headers['x-metercheck-session'], initData.sessionToken);
  assert.equal(initData.profile.isGuest, true);
  assert.equal(initData.profile.displayName, '');
  assert.equal(initData.profile.preferredLanguage, 'mr');
  assert.equal(initData.profile.historyOptIn, false);
  assert.equal(initData.persistenceMode, 'memory-fallback');

  // 2. Returning user upgrades profile via PATCH /api/storage
  const patchRes = createMockRes();
  await handler(
    createMockReq({
      method: 'PATCH',
      url: '/api/storage',
      headers: { Authorization: `Bearer ${initData.sessionToken}` },
      body: {
        uid: initData.uid,
        displayName: 'Rohan',
        preferredLanguage: 'hi',
        historyOptIn: true,
        preferences: {
          defaultVehicle: 'auto',
          highContrast: false,
          apiKey: 'AIzaSyShouldBeStripped1234567890123',
          homeCoords: { lat: 18.52, lng: 73.85 },
        },
      },
    }),
    patchRes,
  );

  assert.equal(patchRes.statusCode, 200);
  const patchData = patchRes.json();
  assert.equal(patchData.profile.displayName, 'Rohan');
  assert.equal(patchData.profile.isGuest, false);
  assert.equal(patchData.profile.preferredLanguage, 'hi');
  assert.equal(patchData.profile.historyOptIn, true);
  assert.equal(patchData.profile.preferences.defaultVehicle, 'auto');
  assert.equal(patchData.profile.preferences.apiKey, undefined);
  assert.equal(patchData.profile.preferences.homeCoords, undefined);

  // 3. GET /api/storage?uid=<uid> returns updated profile + empty lists
  const getRes = createMockRes();
  await handler(
    createMockReq({
      method: 'GET',
      url: `/api/storage?uid=${encodeURIComponent(initData.uid)}`,
      headers: { 'X-MeterCheck-Session': initData.sessionToken },
    }),
    getRes,
  );

  assert.equal(getRes.statusCode, 200);
  const getData = getRes.json();
  assert.equal(getData.profile.displayName, 'Rohan');
  assert.deepEqual(getData.journeys, []);
  assert.deepEqual(getData.complaints, []);
});

test('strict opt-in enforcement, deterministic journey deduplication, complaint draft, delete & clear', async () => {
  let tick = 0;
  const repo = createStorageRepository({
    sessionSecret: 'test-secret-journeys-key-0123456789',
    env: {},
    clock: () => `2026-10-18T10:00:0${tick++}.000Z`,
  });
  const handler = createStorageHandler({ repo });

  const session = await repo.initSession({ displayName: 'Meera', preferredLanguage: 'en' });
  assert.equal(session.profile.historyOptIn, false);

  // 1. Saving without opt-in MUST fail with 403 OPT_IN_REQUIRED
  const blockedRes = createMockRes();
  await handler(
    createMockReq({
      method: 'POST',
      url: '/api/storage',
      headers: { Authorization: `Bearer ${session.sessionToken}` },
      body: {
        action: 'journey:save',
        uid: session.uid,
        journey: {
          vehicleType: 'auto',
          pickup: 'Swargate',
          destination: 'Kothrud Depot',
          distanceKm: 6.4,
          journeyDate: '2026-10-18',
          expectedFare: 128,
          demandedFare: 200,
        },
      },
    }),
    blockedRes,
  );
  assert.equal(blockedRes.statusCode, 403);
  assert.equal(blockedRes.json().code, 'OPT_IN_REQUIRED');

  // 2. Saving with explicit optIn: true flips profile.historyOptIn and persists journey
  const firstSaveRes = createMockRes();
  await handler(
    createMockReq({
      method: 'POST',
      url: '/api/storage',
      headers: { Authorization: `Bearer ${session.sessionToken}` },
      body: {
        action: 'journey:save',
        uid: session.uid,
        optIn: true,
        journey: {
          vehicleType: 'auto',
          pickup: 'Swargate',
          destination: 'Kothrud Depot',
          distanceKm: 6.4,
          journeyDate: '2026-10-18',
          expectedFare: 128,
          meterFare: 128,
          demandedFare: 200,
          verificationStatus: 'fare_discrepancy',
        },
      },
    }),
    firstSaveRes,
  );
  assert.equal(firstSaveRes.statusCode, 200);
  const firstSaved = firstSaveRes.json();
  assert.equal(firstSaved.deduplicated, false);
  assert.equal(firstSaved.journey.routeSummary, 'Swargate -> Kothrud Depot');
  assert.equal(firstSaved.journey.fareDifference, 72);
  assert.equal((await repo.getProfile(session.uid)).historyOptIn, true);

  // 3. Saving identical journey twice deduplicates and preserves journeyId + createdAt
  const secondSaveRes = createMockRes();
  await handler(
    createMockReq({
      method: 'POST',
      url: '/api/storage',
      headers: { Authorization: `Bearer ${session.sessionToken}` },
      body: {
        action: 'journey:save',
        uid: session.uid,
        journey: {
          vehicleType: 'auto',
          routeSummary: 'Swargate -> Kothrud Depot',
          distanceKm: 6.4,
          journeyDate: '2026-10-18',
          expectedFare: 128,
          meterFare: 130,
          demandedFare: 200,
          verificationStatus: 'exceeds_meter',
        },
      },
    }),
    secondSaveRes,
  );
  assert.equal(secondSaveRes.statusCode, 200);
  const secondSaved = secondSaveRes.json();
  assert.equal(secondSaved.deduplicated, true);
  assert.equal(secondSaved.journeyId, firstSaved.journeyId);
  assert.equal(secondSaved.journey.createdAt, firstSaved.journey.createdAt);
  assert.equal(secondSaved.journey.meterFare, 130);
  assert.equal(secondSaved.journey.verificationStatus, 'exceeds_meter');

  // 4. Saving a distinct journey creates a second entry
  const thirdSaveRes = createMockRes();
  await handler(
    createMockReq({
      method: 'POST',
      url: '/api/storage',
      headers: { Authorization: `Bearer ${session.sessionToken}` },
      body: {
        action: 'journey:save',
        uid: session.uid,
        journey: {
          vehicleCategory: 'cab',
          pickup: 'Pune Airport',
          destination: 'Baner',
          distanceKm: 16.2,
          journeyDate: '2026-10-18',
          expectedFare: 420,
          demandedFare: 520,
        },
      },
    }),
    thirdSaveRes,
  );
  assert.equal(thirdSaveRes.statusCode, 200);
  assert.equal(thirdSaveRes.json().deduplicated, false);
  assert.notEqual(thirdSaveRes.json().journeyId, firstSaved.journeyId);

  const listBeforeDelete = await repo.listJourneys(session.uid);
  assert.equal(listBeforeDelete.length, 2);

  // 5. Save complaint draft metadata (status strictly 'prepared', strips raw PII)
  const cmpRes = createMockRes();
  await handler(
    createMockReq({
      method: 'POST',
      url: '/api/storage',
      headers: { Authorization: `Bearer ${session.sessionToken}` },
      body: {
        action: 'complaint:save',
        uid: session.uid,
        complaint: {
          journeyId: firstSaved.journeyId,
          draftStatus: 'submitted', // must be forced to 'prepared'
          complaintText: 'Driver MH-12-AB-1234 asked extra, call 9876543210',
          vehicleRegistration: 'MH-12-AB-1234',
        },
      },
    }),
    cmpRes,
  );
  assert.equal(cmpRes.statusCode, 200);
  const cmpData = cmpRes.json();
  assert.equal(cmpData.complaint.draftStatus, 'prepared');
  assert.equal(cmpData.complaint.journeyId, firstSaved.journeyId);
  assert.equal(cmpData.complaint.complaintText, undefined);
  assert.equal(cmpData.complaint.vehicleRegistration, undefined);

  // 6. Delete single journey via DELETE /api/storage?uid=...&journeyId=...
  const delOneRes = createMockRes();
  await handler(
    createMockReq({
      method: 'DELETE',
      url: `/api/storage?uid=${session.uid}&journeyId=${firstSaved.journeyId}`,
      headers: { Authorization: `Bearer ${session.sessionToken}` },
    }),
    delOneRes,
  );
  assert.equal(delOneRes.statusCode, 200);
  assert.equal(delOneRes.json().deleted, true);
  assert.equal((await repo.listJourneys(session.uid)).length, 1);

  // 7. Clear remaining journeys via DELETE /api/storage?uid=...&all=true
  const clearRes = createMockRes();
  await handler(
    createMockReq({
      method: 'DELETE',
      url: `/api/storage?uid=${session.uid}&all=true`,
      headers: { Authorization: `Bearer ${session.sessionToken}` },
    }),
    clearRes,
  );
  assert.equal(clearRes.statusCode, 200);
  assert.equal(clearRes.json().cleared, true);
  assert.equal(clearRes.json().clearedCount, 1);
  assert.deepEqual(await repo.listJourneys(session.uid), []);
});

test('coordinate, photo, audio, plate, and API key stripping on journey records and logs', async () => {
  const capturedLogs = [];
  const logger = createLogger({
    level: 'DEBUG',
    sink: (_entry, serialized) => capturedLogs.push(serialized),
  });
  const repo = createStorageRepository({
    sessionSecret: 'test-secret-privacy-key-0123456789',
    env: {},
    logger,
  });

  const session = await repo.initSession({
    displayName: 'Priya AIzaSyFakeKeyInName12345678901234',
    historyOptIn: true,
  });

  const fakePhoto = `data:image/jpeg;base64,${'A'.repeat(160)}`;
  const fakeAudio = `data:audio/webm;base64,${'B'.repeat(160)}`;
  const fakeApiKey = 'AIzaSyTestSecretMapsKey987654321012345';

  const saved = await repo.saveJourney(session.uid, {
    vehicleType: 'auto',
    pickup: `Shivajinagar (18.5308, 73.8475) ${fakeApiKey}`,
    destination: `18.5913, 73.7389`,
    lat: 18.5308,
    lng: 73.8475,
    pickupCoords: { lat: 18.5308, lng: 73.8475 },
    destinationCoords: { lat: 18.5913, lng: 73.7389 },
    encodedPolyline: '_p~iF~ps|U_ulLnnqC',
    meterPhoto: fakePhoto,
    imageBase64: fakePhoto,
    audioBase64: fakeAudio,
    apiKey: fakeApiKey,
    vehicleRegistration: 'MH-12-XY-9999',
    distanceKm: 14.3,
    journeyDate: '2026-10-19',
    expectedFare: 286,
    demandedFare: 350,
  });

  const serializedRecord = JSON.stringify(saved);
  assert.equal(saved.routeSummary, 'Shivajinagar -> Pinned location');
  assert.ok(!serializedRecord.includes('18.5308'));
  assert.ok(!serializedRecord.includes('73.8475'));
  assert.ok(!serializedRecord.includes('18.5913'));
  assert.ok(!serializedRecord.includes('data:image'));
  assert.ok(!serializedRecord.includes('data:audio'));
  assert.ok(!serializedRecord.includes('AIzaSy'));
  assert.ok(!serializedRecord.includes('MH-12-XY-9999'));
  assert.equal(saved.lat, undefined);
  assert.equal(saved.pickupCoords, undefined);
  assert.equal(saved.meterPhoto, undefined);
  assert.equal(saved.imageBase64, undefined);
  assert.equal(saved.audioBase64, undefined);
  assert.equal(saved.apiKey, undefined);

  // Ensure structured logs also never contain raw uid, sessionToken, coordinates, or API keys
  const allLogs = capturedLogs.join('\n');
  assert.ok(!allLogs.includes(session.uid));
  assert.ok(!allLogs.includes(session.sessionToken));
  assert.ok(!allLogs.includes(fakeApiKey));
  assert.ok(!allLogs.includes('18.5308'));
});

test('Scenario 19: cross-user unauthorized access strictly returns 403 and unauthenticated returns 401', async () => {
  const repo = createStorageRepository({
    sessionSecret: 'test-secret-isolation-key-0123456789',
    env: {},
  });
  const handler = createStorageHandler({ repo });

  const userA = await repo.initSession({ displayName: 'User A', historyOptIn: true });
  const userB = await repo.initSession({ displayName: 'User B', historyOptIn: true });

  const bJourney = await repo.saveJourney(userB.uid, {
    vehicleType: 'auto',
    pickup: 'Deccan Gymkhana',
    destination: 'Viman Nagar',
    distanceKm: 11.2,
    journeyDate: '2026-10-19',
    expectedFare: 224,
    demandedFare: 280,
  });

  // 1. Unauthenticated read -> 401
  const noAuthRes = createMockRes();
  await handler(
    createMockReq({ method: 'GET', url: `/api/storage?uid=${userB.uid}` }),
    noAuthRes,
  );
  assert.equal(noAuthRes.statusCode, 401);

  // 2. Forged signature -> 401
  const forgedRes = createMockRes();
  await handler(
    createMockReq({
      method: 'GET',
      url: `/api/storage?uid=${userB.uid}`,
      headers: { Authorization: `Bearer ${userB.uid}.forgedSignature12345` },
    }),
    forgedRes,
  );
  assert.equal(forgedRes.statusCode, 401);

  // 3. User A attempting to READ User B's storage -> 403 Forbidden!
  const crossReadRes = createMockRes();
  await handler(
    createMockReq({
      method: 'GET',
      url: `/api/storage?uid=${userB.uid}`,
      headers: { Authorization: `Bearer ${userA.sessionToken}` },
    }),
    crossReadRes,
  );
  assert.equal(crossReadRes.statusCode, 403);

  // 4. User A attempting to UPDATE User B's profile -> 403 Forbidden!
  const crossPatchRes = createMockRes();
  await handler(
    createMockReq({
      method: 'PATCH',
      url: '/api/storage',
      headers: { 'X-MeterCheck-Session': userA.sessionToken },
      body: { uid: userB.uid, displayName: 'Hijacked' },
    }),
    crossPatchRes,
  );
  assert.equal(crossPatchRes.statusCode, 403);

  // 5. User A attempting to SAVE journey into User B's history -> 403 Forbidden!
  const crossSaveRes = createMockRes();
  await handler(
    createMockReq({
      method: 'POST',
      url: '/api/storage',
      headers: { Authorization: `Bearer ${userA.sessionToken}` },
      body: {
        action: 'journey:save',
        uid: userB.uid,
        journey: { pickup: 'Aundh', destination: 'Wakad', distanceKm: 5.5 },
      },
    }),
    crossSaveRes,
  );
  assert.equal(crossSaveRes.statusCode, 403);

  // 6. User A attempting to DELETE User B's journey -> 403 Forbidden!
  const crossDeleteRes = createMockRes();
  await handler(
    createMockReq({
      method: 'DELETE',
      url: `/api/storage?uid=${userB.uid}&journeyId=${bJourney.journeyId}`,
      headers: { Authorization: `Bearer ${userA.sessionToken}` },
    }),
    crossDeleteRes,
  );
  assert.equal(crossDeleteRes.statusCode, 403);

  // Verify User B's profile and journey remain 100% intact
  const bProfile = await repo.getProfile(userB.uid);
  const bJourneys = await repo.listJourneys(userB.uid);
  assert.equal(bProfile.displayName, 'User B');
  assert.equal(bJourneys.length, 1);
  assert.equal(bJourneys[0].journeyId, bJourney.journeyId);
});

test('Firestore REST v1 read/write verification + graceful fallback on 503 and 403', async () => {
  const firestoreDocs = new Map();
  let simulateStatus = 200;
  const seenRequests = [];

  const mockFetch = async (url, init = {}) => {
    // Support Cloud Run metadata server token endpoint
    if (url.startsWith('http://metadata.google.internal/')) {
      assert.equal(init.headers?.['Metadata-Flavor'], 'Google');
      return new Response(
        JSON.stringify({ access_token: 'ya29.mock-cloud-run-token', expires_in: 3600 }),
        { status: 200 },
      );
    }

    seenRequests.push({ method: init.method || 'GET', url, headers: init.headers });
    assert.equal(init.headers?.Authorization, 'Bearer ya29.mock-cloud-run-token');

    if (simulateStatus !== 200) {
      return new Response(
        JSON.stringify({ error: { code: simulateStatus, message: 'Simulated Firestore outage' } }),
        { status: simulateStatus },
      );
    }

    const parsedUrl = new URL(url);
    const marker = '/databases/(default)/documents/';
    const idx = parsedUrl.pathname.indexOf(marker);
    assert.ok(idx !== -1, `Unexpected Firestore URL: ${url}`);
    const docOrColPath = parsedUrl.pathname.slice(idx + marker.length);
    const segments = docOrColPath.split('/');

    const method = (init.method || 'GET').toUpperCase();

    if (method === 'PATCH') {
      const body = JSON.parse(init.body);
      const docObj = {
        name: `projects/test-proj/databases/(default)/documents/${docOrColPath}`,
        fields: body.fields,
      };
      firestoreDocs.set(docOrColPath, docObj);
      return new Response(JSON.stringify(docObj), { status: 200 });
    }

    if (method === 'DELETE') {
      firestoreDocs.delete(docOrColPath);
      return new Response(JSON.stringify({}), { status: 200 });
    }

    if (method === 'GET') {
      // Odd segment count = collection list (e.g., users/{uid}/journeys)
      if (segments.length % 2 === 1) {
        const prefix = `${docOrColPath}/`;
        const documents = [];
        for (const [key, doc] of firestoreDocs.entries()) {
          if (key.startsWith(prefix) && !key.slice(prefix.length).includes('/')) {
            documents.push(doc);
          }
        }
        return new Response(JSON.stringify({ documents }), { status: 200 });
      }

      // Even segment count = single document read (e.g., users/{uid}, tariffs/{id})
      const existing = firestoreDocs.get(docOrColPath);
      if (!existing) {
        return new Response(
          JSON.stringify({ error: { code: 404, message: 'Document not found', status: 'NOT_FOUND' } }),
          { status: 404 },
        );
      }
      return new Response(JSON.stringify(existing), { status: 200 });
    }

    return new Response(JSON.stringify({}), { status: 405 });
  };

  const repo = createStorageRepository({
    projectId: 'test-proj',
    databaseId: '(default)',
    sessionSecret: 'test-secret-firestore-key-0123456789',
    enableMetadataServer: true,
    fetchFn: mockFetch,
    timeoutMs: 1000,
    env: { K_SERVICE: 'metercheck-ai' },
  });

  // Before first call, firestoreVerified MUST be false
  assert.equal(repo.getPersistenceStatus().mode, 'memory-fallback');
  assert.equal(repo.getPersistenceStatus().firestoreVerified, false);

  // 1. Real Firestore session write -> flips to verified 'firestore' mode
  const session = await repo.initSession({
    displayName: 'Aditi',
    preferredLanguage: 'mr',
    historyOptIn: true,
  });
  assert.equal(session.persistenceMode, 'firestore');
  assert.deepEqual(repo.getPersistenceStatus(), {
    mode: 'firestore',
    firestoreVerified: true,
  });
  assert.ok(firestoreDocs.has(`users/${session.uid}`));

  // 2. Save journey & seed/read tariff in Firestore
  const savedJourney = await repo.saveJourney(session.uid, {
    vehicleType: 'auto',
    pickup: 'Hadapsar',
    destination: 'Magarpatta',
    distanceKm: 3.5,
    journeyDate: '2026-10-20',
    expectedFare: 70,
    demandedFare: 100,
  });
  assert.ok(firestoreDocs.has(`users/${session.uid}/journeys/${savedJourney.journeyId}`));

  const tariff = await repo.getTariff(DEFAULT_TARIFF_ID);
  assert.equal(tariff.effectiveDate, '2026-09-01');
  assert.equal(tariff.baseFare.minimumRupees, 30);
  assert.ok(firestoreDocs.has(`tariffs/${DEFAULT_TARIFF_ID}`));

  // 3. Simulate Firestore 503 outage -> non-blocking fallback to memory, zero crash!
  simulateStatus = 503;
  const journeysDuring503 = await repo.listJourneys(session.uid);
  assert.equal(journeysDuring503.length, 1);
  assert.equal(journeysDuring503[0].routeSummary, 'Hadapsar -> Magarpatta');
  assert.deepEqual(repo.getPersistenceStatus(), {
    mode: 'memory-fallback',
    firestoreVerified: false,
  });

  // 4. Simulate Firestore 403 permission error on write -> still succeeds via memory fallback
  simulateStatus = 403;
  const fallbackSaved = await repo.saveJourney(session.uid, {
    vehicleType: 'auto',
    pickup: 'Katraj',
    destination: 'Swargate',
    distanceKm: 5.8,
    journeyDate: '2026-10-20',
    expectedFare: 116,
    demandedFare: 150,
  });
  assert.ok(fallbackSaved.journeyId);
  assert.equal(repo.getPersistenceStatus().mode, 'memory-fallback');
  assert.equal((await repo.listJourneys(session.uid)).length, 2);

  // 5. Firestore recovers (200) -> resumes 'firestore' mode seamlessly and preserves fallback saves
  simulateStatus = 200;
  await repo.updateProfile(session.uid, { preferredLanguage: 'en' });
  assert.equal(repo.getPersistenceStatus().mode, 'firestore');
  assert.equal(repo.getPersistenceStatus().firestoreVerified, true);
  assert.equal((await repo.listJourneys(session.uid)).length, 2);
});

test('POST action=profile:update and network error fallback work cleanly without blocking', async () => {
  const failingFetch = async () => {
    const err = new Error('connect ECONNREFUSED');
    err.code = 'ECONNREFUSED';
    throw err;
  };

  const repo = createStorageRepository({
    sessionSecret: 'test-secret-network-fallback',
    accessToken: 'ya29.test-token',
    fetchFn: failingFetch,
    timeoutMs: 250,
    env: {},
  });
  const handler = createStorageHandler({ repo });

  const session = await repo.initSession({ isGuest: true });
  assert.equal(session.persistenceMode, 'memory-fallback');
  assert.equal(repo.getPersistenceStatus().firestoreVerified, false);

  const postUpdateRes = createMockRes();
  await handler(
    createMockReq({
      method: 'POST',
      url: '/api/storage',
      headers: { Authorization: `Bearer ${session.sessionToken}` },
      body: {
        action: 'profile:update',
        uid: session.uid,
        displayName: 'Nikhil',
        preferredLanguage: 'mr',
        historyOptIn: true,
      },
    }),
    postUpdateRes,
  );
  assert.equal(postUpdateRes.statusCode, 200);
  assert.equal(postUpdateRes.json().profile.displayName, 'Nikhil');
  assert.equal(postUpdateRes.json().profile.preferredLanguage, 'mr');
  assert.equal(postUpdateRes.json().persistenceMode, 'memory-fallback');
});

test('Firestore value serialization round-trips nested maps, arrays, ints, floats, booleans, and nulls', () => {
  const original = {
    uid: 'usr_abc123',
    historyOptIn: true,
    count: 3,
    distanceKm: 6.45,
    note: null,
    tags: ['auto', 'night'],
    preferences: { theme: 'light', luggageDefault: 0 },
  };
  const fields = toFirestoreFields(original);
  const hydrated = fromFirestoreDocument({ fields });
  assert.deepEqual(hydrated, original);
});

test('api/maps-config returns osm-fallback when unset, google when configured, and NEVER leaks GEMINI_API_KEY', async () => {
  // 1. Unset Maps key (even with GEMINI_API_KEY present in env!) -> osm-fallback, null key
  const unsetHandler = createMapsConfigHandler({
    env: {
      GEMINI_API_KEY: 'AIzaSySecretGeminiKeyMustNeverLeak00000',
      SESSION_SECRET: 'super-secret-session-hmac',
    },
  });

  const resUnset = createMockRes();
  await unsetHandler(createMockReq({ method: 'GET', url: '/api/maps-config' }), resUnset);
  assert.equal(resUnset.statusCode, 200);
  const dataUnset = resUnset.json();
  assert.deepEqual(dataUnset, {
    provider: 'osm-fallback',
    googleMapsEnabled: false,
    browserApiKey: null,
    region: 'IN',
    language: 'en',
    defaultCenter: PUNE_DEFAULT_MAP_CENTER,
  });
  assert.ok(!JSON.stringify(dataUnset).includes('AIzaSySecretGeminiKey'));

  // 2. GOOGLE_MAPS_BROWSER_KEY takes precedence over GOOGLE_MAPS_API_KEY + respects ?lang=mr
  const configuredHandler = createMapsConfigHandler({
    env: {
      GOOGLE_MAPS_BROWSER_KEY: 'AIzaSyBrowserMapsKeyForJsSdk111111111',
      GOOGLE_MAPS_API_KEY: 'AIzaSyServerRoutesMapsKey222222222222',
      GEMINI_API_KEY: 'AIzaSySecretGeminiKeyMustNeverLeak00000',
    },
  });

  const resConfigured = createMockRes();
  await configuredHandler(
    createMockReq({ method: 'GET', url: '/api/maps-config?lang=mr' }),
    resConfigured,
  );
  assert.equal(resConfigured.statusCode, 200);
  const dataConfigured = resConfigured.json();
  assert.deepEqual(dataConfigured, {
    provider: 'google',
    googleMapsEnabled: true,
    browserApiKey: 'AIzaSyBrowserMapsKeyForJsSdk111111111',
    region: 'IN',
    language: 'mr',
    defaultCenter: { lat: 18.5204, lng: 73.8567, zoom: 12 },
  });

  // 3. Never exposes GOOGLE_MAPS_API_KEY when GOOGLE_MAPS_BROWSER_KEY is unset
  const fallbackKeyHandler = createMapsConfigHandler({
    env: { GOOGLE_MAPS_API_KEY: 'AIzaSyUnifiedMapsKey333333333333333' },
  });
  const resFallbackKey = createMockRes();
  await fallbackKeyHandler(
    createMockReq({ method: 'GET', url: '/api/maps-config' }),
    resFallbackKey,
  );
  assert.equal(resFallbackKey.json().provider, 'osm-fallback');
  assert.equal(resFallbackKey.json().browserApiKey, null);

  // 4. Rejects POST with 405
  const resPost = createMockRes();
  await configuredHandler(createMockReq({ method: 'POST', url: '/api/maps-config' }), resPost);
  assert.equal(resPost.statusCode, 405);
});

test('api/storage enforces rate limiting cleanly with 429', async () => {
  const repo = createStorageRepository({ sessionSecret: 'rate-limit-secret', env: {} });
  const limiter = new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 1 });
  const handler = createStorageHandler({ repo, rateLimiter: limiter });

  const r1 = createMockRes();
  await handler(
    createMockReq({ method: 'POST', url: '/api/storage', body: { action: 'session:init' } }),
    r1,
  );
  assert.equal(r1.statusCode, 200);

  const r2 = createMockRes();
  await handler(
    createMockReq({ method: 'POST', url: '/api/storage', body: { action: 'session:init' } }),
    r2,
  );
  assert.equal(r2.statusCode, 429);
  assert.equal(r2.headers['x-ratelimit-remaining'], '0');
});
