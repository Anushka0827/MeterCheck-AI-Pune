/**
 * @file test/foundation.test.js
 * @description Automated Phase 1 tests covering centralized configuration,
 * structured logger & sensitive-data redaction, HTTP timeouts & bounded retries,
 * and reverse-geocoding error handling.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SUPPORTED_LANGUAGES,
  VERIFIED_GEMINI_MODELS,
  getServerCredentials,
  loadAppConfig,
  meetsOcrConfidenceThreshold,
} from '../config/app-config.js';
import {
  createLogger,
  redactSensitive,
  redactString,
  resolveCorrelationId,
} from '../lib/logger.js';
import { fetchWithReliability } from '../lib/fetch-with-retry.js';
import { createReverseHandler } from '../api/reverse.js';
import { createAppServer, loadTariffConfig } from '../src/server.js';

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

test('loadAppConfig centralizes defaults, languages, flags, and never serializes secret values', () => {
  const fakeGeminiKey = 'AIzaSyFakeKeyForUnitTestOnly1234567890';
  const fakeMapsKey = 'AIzaSyFakeMapsKeyForUnitTestOnly123456';

  const cfg = loadAppConfig({
    PORT: '9090',
    NODE_ENV: 'production',
    GEMINI_API_KEY: fakeGeminiKey,
    GOOGLE_MAPS_API_KEY: fakeMapsKey,
    FEATURE_PLATE_OCR: 'true',
    HTTP_MAX_RETRIES: '3',
  });

  assert.equal(cfg.port, 9090);
  assert.deepEqual(cfg.languages.supported, ['en', 'mr', 'hi']);
  assert.deepEqual(SUPPORTED_LANGUAGES, ['en', 'mr', 'hi']);
  assert.equal(VERIFIED_GEMINI_MODELS.flash, 'gemini-3.5-flash-lite');
  assert.equal(VERIFIED_GEMINI_MODELS.tts, 'gemini-2.5-flash-preview-tts');
  assert.equal(
    VERIFIED_GEMINI_MODELS.liveNativeAudio,
    'gemini-2.5-flash-native-audio-preview-12-2025',
  );
  assert.equal(cfg.gemini.ocrModel, 'gemini-3.5-flash-lite');
  assert.equal(cfg.gemini.agentModel, 'gemini-3.5-flash-lite');
  assert.equal(cfg.gemini.ttsModel, 'gemini-2.5-flash-preview-tts');
  assert.equal(cfg.gemini.liveModel, VERIFIED_GEMINI_MODELS.liveNativeAudio);
  assert.equal(cfg.firestore.projectId, 'gdp-event-hnkgpp');
  assert.equal(cfg.firestore.databaseId, '(default)');
  assert.equal(
    loadAppConfig({
      GOOGLE_CLOUD_PROJECT: 'custom-gcp-proj',
      FIRESTORE_DATABASE_ID: 'metercheck-db',
      GEMINI_TTS_MODEL: 'gemini-2.5-pro-preview-tts',
    }).firestore.projectId,
    'custom-gcp-proj',
  );
  assert.equal(
    loadAppConfig({ GCP_PROJECT_ID: 'custom-gcp-id-var' }).firestore.projectId,
    'custom-gcp-id-var',
  );
  assert.equal(
    loadAppConfig({ GCP_PROJECT_ID: '   ' }).firestore.projectId,
    'gdp-event-hnkgpp',
  );
  assert.equal(
    loadAppConfig({ FIRESTORE_DATABASE_ID: 'metercheck-db' }).firestore.databaseId,
    'metercheck-db',
  );
  assert.equal(
    loadAppConfig({ GEMINI_TTS_MODEL: 'gemini-2.5-pro-preview-tts' }).gemini.ttsModel,
    'gemini-2.5-pro-preview-tts',
  );
  assert.equal(cfg.features.plateOcr, true);
  assert.equal(cfg.features.agentAssist, true);
  assert.equal(cfg.features.voiceSession, true);
  assert.equal(cfg.features.cabInvestigation, true);
  assert.equal(loadAppConfig({ FEATURE_AGENT_ASSIST: 'false' }).features.agentAssist, false);
  assert.equal(cfg.retries.maxRetries, 3);
  assert.equal(cfg.credentialsConfigured.geminiApiKey, true);
  assert.equal(cfg.credentialsConfigured.googleMapsApiKey, true);

  // Serializing appConfig must never leak raw API keys
  const serialized = JSON.stringify(cfg);
  assert.ok(!serialized.includes(fakeGeminiKey));
  assert.ok(!serialized.includes(fakeMapsKey));

  const creds = getServerCredentials({ GEMINI_API_KEY: fakeGeminiKey });
  assert.equal(creds.geminiApiKey, fakeGeminiKey);

  assert.equal(meetsOcrConfidenceThreshold('high', 'medium'), true);
  assert.equal(meetsOcrConfidenceThreshold('medium', 'medium'), true);
  assert.equal(meetsOcrConfidenceThreshold('low', 'medium'), false);

  assert.throws(
    () => loadAppConfig({ GEMINI_MODEL: 'invalid model with spaces!!' }),
    /Invalid Gemini model identifier/,
  );
});

test('redactSensitive strips API keys, images, voice audio, plates, phones, conversations, and coords', () => {
  const fakeBase64 = 'A'.repeat(160);
  const rawPayload = {
    apiKey: 'AIzaSySecretKeyValue1234567890abcdef',
    headers: {
      'x-goog-api-key': 'AIzaSyHeaderSecret1234567890abcdef',
      Authorization: 'Bearer ya29.a0AfH6SMBxSecretTokenValue',
    },
    imageBase64: fakeBase64,
    audioBase64: 'UklGRiQAAABXQVZFZm10IBAAAAABAAEA',
    inline_data: { mime_type: 'image/jpeg', data: fakeBase64 },
    binaryChunk: Buffer.from('raw-voice-bytes'),
    vehicleNumber: 'MH-12-AB-1234',
    passengerMobile: '+91 9876543210',
    transcript: 'माझ्याकडून ड्रायव्हरने जास्त पैसे घेतले',
    originCoords: { lat: 18.5913, lng: 73.7389 },
    note: 'Auto MH14XY9876 near 18.5204, 73.8567 called 9823012345; RTO helpline 8275330101 key AIzaSyInlineKey1234567890abcdef',
  };

  const sanitized = redactSensitive(rawPayload);
  const dumped = JSON.stringify(sanitized);

  assert.equal(sanitized.apiKey, '[REDACTED_SECRET]');
  assert.equal(sanitized.headers['x-goog-api-key'], '[REDACTED_SECRET]');
  assert.equal(sanitized.headers.Authorization, '[REDACTED_SECRET]');
  assert.equal(sanitized.imageBase64, '[REDACTED_MEDIA]');
  assert.equal(sanitized.audioBase64, '[REDACTED_MEDIA]');
  assert.equal(sanitized.inline_data, '[REDACTED_MEDIA]');
  assert.match(sanitized.binaryChunk, /^\[REDACTED_BINARY:/);
  assert.equal(sanitized.vehicleNumber, '[REDACTED_PLATE]');
  assert.equal(sanitized.passengerMobile, '[REDACTED_PII]');
  assert.equal(sanitized.transcript, '[REDACTED_PII]');
  assert.equal(sanitized.originCoords, '[REDACTED_LOCATION]');

  // Free-text redactions inside note
  assert.ok(!dumped.includes('MH14XY9876'));
  assert.ok(!dumped.includes('18.5204, 73.8567'));
  assert.ok(!dumped.includes('9823012345'));
  assert.ok(!dumped.includes('AIzaSyInlineKey1234567890abcdef'));
  assert.ok(!dumped.includes(fakeBase64));
  // Public Pune RTO WhatsApp helpline remains intact
  assert.ok(sanitized.note.includes('8275330101'));

  // URL query secrets & coordinates redacted
  assert.equal(
    redactString('https://example.com/api/reverse?lat=18.5210&lng=73.8415&key=mysecret'),
    'https://example.com/api/reverse?lat=[REDACTED_LOCATION]&lng=[REDACTED_LOCATION]&key=[REDACTED_SECRET]',
  );
});

test('createLogger supports levels, correlation IDs, tool traces, Gemini token metadata, and safe paths', () => {
  const entries = [];
  const logger = createLogger({
    level: 'INFO',
    baseContext: { env: 'test' },
    sink: (entry) => entries.push(entry),
    clock: () => '2026-12-19T12:00:00.000Z',
  });

  // DEBUG suppressed when threshold is INFO
  assert.equal(logger.debug('debug.ignored', { step: 1 }), null);
  assert.equal(entries.length, 0);

  const correlationId = resolveCorrelationId({ headers: { 'x-request-id': 'req-sprint-0001' } });
  assert.equal(correlationId, 'req-sprint-0001');

  const reqLogger = logger.child({ correlationId, module: 'agent' });
  reqLogger.traceToolCall({
    toolName: 'calculate_official_auto_fare',
    args: { distanceKm: 6.2, asked: 170, origin: 'Shivajinagar' },
    durationMs: 1.4,
    resultSummary: { tariffFare: 124, verdictCode: 'overcharge' },
  });

  reqLogger.logGeminiCall({
    operation: 'ocr.meter',
    model: 'gemini-2.5-flash',
    durationMs: 312.5,
    statusCode: 200,
    retryCount: 1,
    usageMetadata: {
      promptTokenCount: 290,
      candidatesTokenCount: 24,
      totalTokenCount: 314,
    },
    confidence: 'high',
  });

  reqLogger.logRequest({
    method: 'GET',
    url: '/api/reverse?lat=18.5913&lng=73.7389',
    statusCode: 200,
    durationMs: 42.1,
  });

  assert.equal(entries.length, 3);
  assert.equal(entries[0].correlationId, 'req-sprint-0001');
  assert.deepEqual(entries[0].argKeys, ['asked', 'distanceKm', 'origin']);
  assert.ok(!JSON.stringify(entries[0]).includes('Shivajinagar'));

  assert.equal(entries[1].event, 'gemini.call');
  assert.deepEqual(entries[1].tokens, {
    promptTokens: 290,
    candidatesTokens: 24,
    totalTokens: 314,
  });

  // Query parameters with coordinates stripped from logged path
  assert.equal(entries[2].path, '/api/reverse');
  assert.ok(!JSON.stringify(entries[2]).includes('18.5913'));
});

test('fetchWithReliability retries transient 503 errors, skips 400 retries, and enforces timeouts', async () => {
  let attempts = 0;
  const recoveringFetch = async () => {
    attempts += 1;
    if (attempts < 3) {
      return new Response('Service Unavailable', { status: 503 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  const res = await fetchWithReliability(
    'https://example.com/test',
    {},
    { fetchFn: recoveringFetch, timeoutMs: 500, maxRetries: 2, baseDelayMs: 5, maxDelayMs: 20 },
  );
  assert.equal(res.status, 200);
  assert.equal(attempts, 3);
  assert.equal(res.retryCount, 2);

  // Non-retryable 400 returns immediately on first attempt
  let badReqAttempts = 0;
  const clientErrRes = await fetchWithReliability(
    'https://example.com/bad',
    {},
    {
      fetchFn: async () => {
        badReqAttempts += 1;
        return new Response('Bad Request', { status: 400 });
      },
      timeoutMs: 500,
      maxRetries: 2,
      baseDelayMs: 5,
    },
  );
  assert.equal(clientErrRes.status, 400);
  assert.equal(badReqAttempts, 1);

  // Hung request times out cleanly with 504 ETIMEDOUT
  await assert.rejects(
    () =>
      fetchWithReliability(
        'https://example.com/hang',
        {},
        {
          fetchFn: () => new Promise(() => {}),
          timeoutMs: 35,
          maxRetries: 0,
        },
      ),
    (err) => err.statusCode === 504 && err.code === 'ETIMEDOUT',
  );
});

test('/api/reverse handles missing/empty coordinates and unexpected errors cleanly in serverless & HTTP server', async () => {
  const reverseHandler = createReverseHandler({
    fetchFn: async () => new Response('{}', { status: 200 }),
  });

  // Empty query params must return 400 (Number('') === 0 bug guard)
  const emptyRes = createMockRes();
  await reverseHandler({ method: 'GET', url: '/api/reverse?lat=&lng=' }, emptyRes);
  assert.equal(emptyRes.statusCode, 400);
  assert.ok(emptyRes.headers['x-request-id']);

  const tariffConfig = await loadTariffConfig();
  const server = createAppServer({ tariffConfig, apiKey: 'test-key' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  async function requestServer(reqPath, headers = {}) {
    try {
      const res = await fetch(`${baseUrl}${reqPath}`, { headers });
      return {
        status: res.status,
        getHeader: (name) => res.headers.get(name),
        json: () => res.json(),
      };
    } catch (err) {
      if (err?.cause?.code !== 'EPERM' && err?.code !== 'EPERM') throw err;
      const listener = server.listeners('request')[0];
      const normalizedHeaders = Object.fromEntries(
        Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
      );
      const resHeaders = {};
      let statusCode = 200;
      let rawBody = '';
      await new Promise((resolve) => {
        const req = {
          method: 'GET',
          url: reqPath,
          headers: normalizedHeaders,
          socket: { remoteAddress: '127.0.0.1' },
        };
        const res = {
          setHeader(k, v) {
            resHeaders[String(k).toLowerCase()] = v;
          },
          writeHead(code, hdrs = {}) {
            statusCode = code;
            for (const [k, v] of Object.entries(hdrs)) {
              resHeaders[String(k).toLowerCase()] = v;
            }
          },
          end(chunk) {
            if (chunk) rawBody += String(chunk);
            resolve();
          },
        };
        listener(req, res);
      });
      return {
        status: statusCode,
        getHeader: (name) => resHeaders[String(name).toLowerCase()] ?? null,
        json: async () => JSON.parse(rawBody),
      };
    }
  }

  try {
    const missingParamsRes = await requestServer('/api/reverse');
    assert.equal(missingParamsRes.status, 400);
    assert.ok(missingParamsRes.getHeader('x-request-id'));

    const healthRes = await requestServer('/api/health', {
      'X-Request-Id': 'custom-corr-12345',
    });
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.getHeader('x-request-id'), 'custom-corr-12345');
    const health = await healthRes.json();
    assert.deepEqual(health.supportedLanguages, ['en', 'mr', 'hi']);
  } finally {
    server.close();
  }
});
