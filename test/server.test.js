import test from 'node:test';
import assert from 'node:assert/strict';
import { createAppServer, loadTariffConfig } from '../src/server.js';
import { SlidingWindowRateLimiter } from '../lib/rate-limiter.js';
import healthHandler from '../api/health.js';
import configHandler from '../api/config.js';
import { createOcrHandler } from '../api/ocr-meter.js';

const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

async function startTestServer(options = {}) {
  const tariffConfig = await loadTariffConfig();
  const server = createAppServer({ tariffConfig, ...options });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return { server, baseUrl };
}

test('GET /api/health and /api/config return expected payloads', async () => {
  const { server, baseUrl } = await startTestServer({ apiKey: 'test-key' });
  try {
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.ocrConfigured, true);

    const cfgRes = await fetch(`${baseUrl}/api/config`);
    assert.equal(cfgRes.status, 200);
    const cfg = await cfgRes.json();
    assert.equal(cfg.effectiveDate, '2026-09-01');
    assert.equal(cfg.nightSurcharge.urban.factor, 1.25);

    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /MeterCheck Pune/);
  } finally {
    server.close();
  }
});

test('POST /api/ocr-meter parses Gemini Vision JSON response and never echoes API key', async () => {
  let capturedHeaders = null;
  const mockFetch = async (_url, init) => {
    capturedHeaders = init.headers;
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    fare: 124,
                    confidence: 'high',
                    note: 'Red LED digits clearly show 124.',
                  }),
                },
              ],
            },
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  const { server, baseUrl } = await startTestServer({
    apiKey: 'secret-gemini-key',
    fetchFn: mockFetch,
  });

  try {
    const res = await fetch(`${baseUrl}/api/ocr-meter`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        imageBase64: SAMPLE_PNG_BASE64,
        mimeType: 'image/png',
      }),
    });

    assert.equal(res.status, 200);
    const data = await res.json();
    assert.deepEqual(data, {
      fare: 124,
      confidence: 'high',
      note: 'Red LED digits clearly show 124.',
    });
    assert.equal(capturedHeaders['x-goog-api-key'], 'secret-gemini-key');
  } finally {
    server.close();
  }
});

test('POST /api/ocr-meter handles unreadable meter (fare: null), bad MIME, and missing API key', async () => {
  const unreadableFetch = async () =>
    new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    fare: null,
                    confidence: 'low',
                    note: 'Glare obscures the meter digits.',
                  }),
                },
              ],
            },
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );

  const { server, baseUrl } = await startTestServer({
    apiKey: 'secret-gemini-key',
    fetchFn: unreadableFetch,
  });

  try {
    const res = await fetch(`${baseUrl}/api/ocr-meter`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        imageBase64: SAMPLE_PNG_BASE64,
        mimeType: 'image/png',
      }),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.fare, null);
    assert.equal(data.confidence, 'low');

    const badMime = await fetch(`${baseUrl}/api/ocr-meter`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        imageBase64: SAMPLE_PNG_BASE64,
        mimeType: 'application/pdf',
      }),
    });
    assert.equal(badMime.status, 400);
  } finally {
    server.close();
  }

  const { server: noKeyServer, baseUrl: noKeyUrl } = await startTestServer({ apiKey: '' });
  try {
    const res = await fetch(`${noKeyUrl}/api/ocr-meter`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        imageBase64: SAMPLE_PNG_BASE64,
        mimeType: 'image/png',
      }),
    });
    assert.equal(res.status, 503);
  } finally {
    noKeyServer.close();
  }
});

test('POST /api/ocr-meter enforces per-IP rate limiting', async () => {
  const rateLimiter = new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 2 });
  const mockFetch = async () =>
    new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [{ text: JSON.stringify({ fare: 50, confidence: 'high', note: 'Clear' }) }],
            },
          },
        ],
      }),
      { status: 200 },
    );

  const { server, baseUrl } = await startTestServer({
    apiKey: 'secret-key',
    fetchFn: mockFetch,
    rateLimiter,
  });

  try {
    for (let i = 0; i < 2; i += 1) {
      const okRes = await fetch(`${baseUrl}/api/ocr-meter`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ imageBase64: SAMPLE_PNG_BASE64, mimeType: 'image/png' }),
      });
      assert.equal(okRes.status, 200);
    }

    const blockedRes = await fetch(`${baseUrl}/api/ocr-meter`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ imageBase64: SAMPLE_PNG_BASE64, mimeType: 'image/png' }),
    });
    assert.equal(blockedRes.status, 429);
    assert.ok(blockedRes.headers.get('retry-after'));
  } finally {
    server.close();
  }
});

function createMockRes() {
  const headers = {};
  let body = '';
  return {
    statusCode: 200,
    headers,
    setHeader(k, v) {
      headers[k.toLowerCase()] = v;
    },
    end(chunk) {
      if (chunk) body += chunk;
    },
    json() {
      return JSON.parse(body);
    },
  };
}

test('Vercel serverless handlers (/api/health, /api/config, /api/ocr-meter) work cleanly', async () => {
  const healthRes = createMockRes();
  healthHandler({ method: 'GET' }, healthRes);
  assert.equal(healthRes.statusCode, 200);
  assert.equal(healthRes.json().ok, true);

  const configRes = createMockRes();
  await configHandler({ method: 'GET' }, configRes);
  assert.equal(configRes.statusCode, 200);
  assert.equal(configRes.json().effectiveDate, '2026-09-01');

  const ocrHandler = createOcrHandler({
    apiKey: 'vercel-test-key',
    fetchFn: async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ text: JSON.stringify({ fare: 136, confidence: 'high', note: 'Clear' }) }],
              },
            },
          ],
        }),
        { status: 200 },
      ),
    rateLimiter: new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 5 }),
  });

  const ocrRes = createMockRes();
  await ocrHandler(
    {
      method: 'POST',
      headers: { 'x-forwarded-for': '203.0.113.10' },
      body: { imageBase64: SAMPLE_PNG_BASE64, mimeType: 'image/png' },
    },
    ocrRes,
  );
  assert.equal(ocrRes.statusCode, 200);
  assert.equal(ocrRes.json().fare, 136);
});

test('Server mounts /api/storage, /api/maps-config, /api/maps/config, health persistenceMode, and shared retrieve_saved_journeys', async () => {
  const { server, baseUrl } = await startTestServer({ apiKey: '' });
  try {
    // 1. Health includes persistenceMode & mapsProvider honestly
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.mapsProvider, 'osm-osrm');
    assert.equal(health.persistenceMode, 'memory-fallback');
    assert.equal(health.firestoreVerified, false);

    // 2. Maps config & /api/maps/config alias
    for (const routePath of ['/api/maps-config', '/api/maps/config']) {
      const mapsRes = await fetch(`${baseUrl}${routePath}`);
      assert.equal(mapsRes.status, 200);
      const mapsCfg = await mapsRes.json();
      assert.equal(mapsCfg.provider, 'osm-fallback');
      assert.equal(mapsCfg.browserApiKey, null);
    }

    // 3. Init two user sessions on shared storageRepo
    const initA = await fetch(`${baseUrl}/api/storage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'session:init', displayName: 'Aarav', historyOptIn: true }),
    });
    assert.equal(initA.status, 200);
    const userA = await initA.json();

    const initB = await fetch(`${baseUrl}/api/storage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'session:init', isGuest: true }),
    });
    assert.equal(initB.status, 200);
    const userB = await initB.json();

    // 4. Save journey for User A
    const saveRes = await fetch(`${baseUrl}/api/storage`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-MeterCheck-Session': userA.sessionToken,
      },
      body: JSON.stringify({
        action: 'journey:save',
        uid: userA.uid,
        optIn: true,
        journey: {
          pickup: 'Swargate',
          destination: 'Kothrud',
          distanceKm: 6.8,
          vehicleCategory: 'auto',
          expectedFare: 136,
          amountDemanded: 220,
        },
      }),
    });
    assert.equal(saveRes.status, 200);

    // 5. Cross-user access by User B to User A's storage & agent journeys returns 403
    const crossGet = await fetch(`${baseUrl}/api/storage?uid=${encodeURIComponent(userA.uid)}`, {
      headers: { 'X-MeterCheck-Session': userB.sessionToken },
    });
    assert.equal(crossGet.status, 403);

    const crossAssist = await fetch(`${baseUrl}/api/agent/assist`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-MeterCheck-Session': userB.sessionToken,
      },
      body: JSON.stringify({
        query: 'show my saved journeys',
        uid: userA.uid,
      }),
    });
    assert.equal(crossAssist.status, 403);

    // 6. Authenticated User A retrieves saved journeys end-to-end via /api/agent/assist
    const assistRes = await fetch(`${baseUrl}/api/agent/assist`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-MeterCheck-Session': userA.sessionToken,
      },
      body: JSON.stringify({
        query: 'show my saved journeys',
        uid: userA.uid,
      }),
    });
    assert.equal(assistRes.status, 200);
    const assistData = await assistRes.json();
    assert.ok(assistData.toolsInvoked.includes('retrieve_saved_journeys'));
    assert.equal(assistData.savedJourneys.length, 1);
    assert.equal(assistData.savedJourneys[0].routeSummary, 'Swargate -> Kothrud');
  } finally {
    server.close();
  }
});
