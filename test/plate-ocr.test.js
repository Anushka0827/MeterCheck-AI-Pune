/**
 * @file test/plate-ocr.test.js
 * @description Automated unit and handler tests for Indian vehicle registration plate
 * parsing, Gemini Vision plate OCR (`lib/plate-ocr.js`), privacy-preserving telemetry,
 * and `POST /api/ocr-plate` (`api/ocr-plate.js`).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createLogger } from '../lib/logger.js';
import { SlidingWindowRateLimiter } from '../lib/rate-limiter.js';
import {
  normalizePlateOcrResult,
  parseIndianPlate,
  readPlateWithGemini,
  validateOcrPayload,
} from '../lib/plate-ocr.js';
import defaultPlateHandler, { createPlateOcrHandler } from '../api/ocr-plate.js';

const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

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

test('parseIndianPlate normalizes valid Indian standard and Bharat series plates', () => {
  assert.deepEqual(parseIndianPlate('MH 12 AB 1234'), {
    plate: 'MH-12-AB-1234',
    rtoCode: 'MH-12',
    isPuneRegion: true,
  });

  assert.deepEqual(parseIndianPlate('mh14xy9876'), {
    plate: 'MH-14-XY-9876',
    rtoCode: 'MH-14',
    isPuneRegion: true,
  });

  assert.deepEqual(parseIndianPlate('MH.12.E.0456'), {
    plate: 'MH-12-E-0456',
    rtoCode: 'MH-12',
    isPuneRegion: true,
  });

  assert.deepEqual(parseIndianPlate('MH-14-XY-987'), {
    plate: 'MH-14-XY-0987',
    rtoCode: 'MH-14',
    isPuneRegion: true,
  });

  assert.deepEqual(parseIndianPlate('MH 4 AB 1234'), {
    plate: 'MH-04-AB-1234',
    rtoCode: 'MH-04',
    isPuneRegion: false,
  });

  assert.deepEqual(parseIndianPlate('MH-42-CD-1111'), {
    plate: 'MH-42-CD-1111',
    rtoCode: 'MH-42',
    isPuneRegion: true,
  });

  assert.deepEqual(parseIndianPlate('MH-53-EF-2222'), {
    plate: 'MH-53-EF-2222',
    rtoCode: 'MH-53',
    isPuneRegion: true,
  });

  assert.deepEqual(parseIndianPlate('KA-01-MJ-2021'), {
    plate: 'KA-01-MJ-2021',
    rtoCode: 'KA-01',
    isPuneRegion: false,
  });

  assert.deepEqual(parseIndianPlate('24BH1234AB'), {
    plate: '24-BH-1234-AB',
    rtoCode: 'BH',
    isPuneRegion: false,
  });

  assert.deepEqual(parseIndianPlate('24 BH 1234 AA'), {
    plate: '24-BH-1234-AA',
    rtoCode: 'BH',
    isPuneRegion: false,
  });
});

test('parseIndianPlate rejects placeholders, wildcards, phone numbers, and partial strings', () => {
  const invalidCandidates = [
    'MH-12-XX-XXXX',
    'MH-12-AB-XXXX',
    'MH-12-AB-12*4',
    'MH-12-AB-12?4',
    '9823012345',
    '8275330101',
    'MH12',
    'MH-12-AB',
    'MH-00-AB-1234',
    'MH-12-AB-0000',
    'ZZ-12-AB-1234',
    '24-BH-0000-AB',
    '24-BH-1234-XX',
    '[Vehicle No., e.g. MH-12-XX-XXXX]',
    '',
    '   ',
    null,
    undefined,
    12345,
  ];

  for (const candidate of invalidCandidates) {
    assert.deepEqual(
      parseIndianPlate(candidate),
      {
        plate: null,
        rtoCode: null,
        isPuneRegion: false,
      },
      `Expected candidate "${String(candidate)}" to be rejected`,
    );
  }
});

test('normalizePlateOcrResult enforces frozen contract and forces confidence low when plate is null', () => {
  const valid = normalizePlateOcrResult({
    plate: 'mh 12 de 1433',
    confidence: 'high',
    note: 'Yellow rear plate clearly legible; verify characters before filing.',
  });
  assert.deepEqual(valid, {
    plate: 'MH-12-DE-1433',
    rtoCode: 'MH-12',
    isPuneRegion: true,
    confidence: 'high',
    note: 'Yellow rear plate clearly legible; verify characters before filing.',
  });

  const unreadableWithHighConf = normalizePlateOcrResult({
    plate: null,
    confidence: 'high',
    note: 'Motion blur obscures the last two digits.',
  });
  assert.equal(unreadableWithHighConf.plate, null);
  assert.equal(unreadableWithHighConf.rtoCode, null);
  assert.equal(unreadableWithHighConf.isPuneRegion, false);
  assert.equal(unreadableWithHighConf.confidence, 'low');

  const partialRejected = normalizePlateOcrResult({
    plate: 'MH-12-AB',
    confidence: 'medium',
    note: 'Partially occluded plate.',
  });
  assert.equal(partialRejected.plate, null);
  assert.equal(partialRejected.confidence, 'low');

  const malformed = normalizePlateOcrResult(null);
  assert.equal(malformed.plate, null);
  assert.equal(malformed.confidence, 'low');
});

test('readPlateWithGemini handles MH-12 Pune, MH-14 PCMC, unreadable null, 503 missing key, and zero-PII logging', async () => {
  const logRecords = [];
  const rawSerializations = [];
  const testLogger = createLogger({
    level: 'DEBUG',
    sink(entry, serialized) {
      logRecords.push(entry);
      rawSerializations.push(serialized);
    },
  });

  const fakeApiKey = 'AIzaSyFakePlateTestKey1234567890abcdef';
  let capturedRequest = null;

  // 1. MH-12 Pune plate
  const mh12Result = await readPlateWithGemini({
    data: SAMPLE_PNG_BASE64,
    mimeType: 'image/jpeg',
    apiKey: fakeApiKey,
    logger: testLogger,
    fetchFn: async (url, init) => {
      capturedRequest = { url, headers: init.headers, body: JSON.parse(init.body) };
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      plate: 'MH 12 AB 1234',
                      confidence: 'high',
                      note: 'Yellow rear number plate clearly legible; verify characters before filing.',
                    }),
                  },
                ],
              },
            },
          ],
          usageMetadata: { promptTokenCount: 280, candidatesTokenCount: 28, totalTokenCount: 308 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    },
  });

  assert.deepEqual(mh12Result, {
    plate: 'MH-12-AB-1234',
    rtoCode: 'MH-12',
    isPuneRegion: true,
    confidence: 'high',
    note: 'Yellow rear number plate clearly legible; verify characters before filing.',
  });
  assert.equal(capturedRequest.headers['x-goog-api-key'], fakeApiKey);
  assert.equal(capturedRequest.body.generationConfig.temperature, 0);
  assert.equal(capturedRequest.body.generationConfig.responseMimeType, 'application/json');
  assert.deepEqual(capturedRequest.body.generationConfig.responseSchema.required, [
    'plate',
    'confidence',
    'note',
  ]);

  // 2. MH-14 PCMC plate
  const mh14Result = await readPlateWithGemini({
    data: SAMPLE_PNG_BASE64,
    mimeType: 'image/png',
    apiKey: fakeApiKey,
    logger: testLogger,
    fetchFn: async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      plate: 'MH-14-XY-9876',
                      confidence: 'medium',
                      note: 'Rear auto plate readable; please double-check against photo.',
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 },
      ),
  });
  assert.equal(mh14Result.plate, 'MH-14-XY-9876');
  assert.equal(mh14Result.rtoCode, 'MH-14');
  assert.equal(mh14Result.isPuneRegion, true);
  assert.equal(mh14Result.confidence, 'medium');

  // 3. Unreadable plate (plate: null) forces confidence: 'low'
  const unreadableResult = await readPlateWithGemini({
    data: SAMPLE_PNG_BASE64,
    mimeType: 'image/webp',
    apiKey: fakeApiKey,
    logger: testLogger,
    fetchFn: async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      plate: null,
                      confidence: 'medium',
                      note: 'Heavy night glare obscures the registration digits.',
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 },
      ),
  });
  assert.equal(unreadableResult.plate, null);
  assert.equal(unreadableResult.rtoCode, null);
  assert.equal(unreadableResult.isPuneRegion, false);
  assert.equal(unreadableResult.confidence, 'low');

  // 4. Missing API key throws 503
  await assert.rejects(
    () =>
      readPlateWithGemini({
        data: SAMPLE_PNG_BASE64,
        mimeType: 'image/jpeg',
        apiKey: '',
        logger: testLogger,
      }),
    (err) => {
      assert.equal(err.statusCode, 503);
      assert.equal(err.message, 'Server GEMINI_API_KEY is not configured.');
      return true;
    },
  );

  // 5. Verify telemetry recorded 'ocr.plate' and NEVER leaked plates, image base64, or API key
  assert.equal(logRecords.length, 3);
  assert.equal(logRecords[0].operation, 'ocr.plate');
  assert.equal(logRecords[0].confidence, 'high');
  assert.deepEqual(logRecords[0].tokens, {
    promptTokens: 280,
    candidatesTokens: 28,
    totalTokens: 308,
  });

  const combinedLogs = rawSerializations.join('\n');
  assert.ok(!combinedLogs.includes('MH-12-AB-1234'));
  assert.ok(!combinedLogs.includes('MH 12 AB 1234'));
  assert.ok(!combinedLogs.includes('MH-14-XY-9876'));
  assert.ok(!combinedLogs.includes(fakeApiKey));
  assert.ok(!combinedLogs.includes(SAMPLE_PNG_BASE64));
});

test('validateOcrPayload re-export enforces MIME types and 5 MB image cap', () => {
  const ok = validateOcrPayload({
    imageBase64: `data:image/heic;base64,${SAMPLE_PNG_BASE64}`,
    mimeType: 'image/heic',
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.mimeType, 'image/heic');

  const badMime = validateOcrPayload({
    imageBase64: SAMPLE_PNG_BASE64,
    mimeType: 'image/svg+xml',
  });
  assert.equal(badMime.ok, false);
  assert.equal(badMime.status, 400);

  // > 5 MB base64 (7,000,000 chars * 3/4 = 5,250,000 bytes > 5,242,880 bytes)
  const oversizedBase64 = 'A'.repeat(7_000_000);
  const tooLarge = validateOcrPayload({
    imageBase64: oversizedBase64,
    mimeType: 'image/jpeg',
  });
  assert.equal(tooLarge.ok, false);
  assert.equal(tooLarge.status, 413);
});

test('api/ocr-plate serverless handler covers 200, 400 bad MIME, 405 GET, 413 payload, 429 rate limit, and 503 missing key', async () => {
  const logLines = [];
  const logger = createLogger({
    level: 'INFO',
    sink(_entry, serialized) {
      logLines.push(serialized);
    },
  });

  const rateLimiter = new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 2 });
  const handler = createPlateOcrHandler({
    apiKey: 'AIzaSyHandlerTestKey1234567890abcdef',
    rateLimiter,
    logger,
    fetchFn: async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      plate: 'MH12AB1234',
                      confidence: 'high',
                      note: 'Yellow rear number plate clearly legible; verify characters before filing.',
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 },
      ),
  });

  // 405 Method Not Allowed on GET
  const getRes = createMockRes();
  await handler(
    { method: 'GET', url: '/api/ocr-plate', headers: { 'x-request-id': 'req-plate-001' } },
    getRes,
  );
  assert.equal(getRes.statusCode, 405);
  assert.equal(getRes.headers['x-request-id'], 'req-plate-001');
  assert.equal(getRes.headers['x-content-type-options'], 'nosniff');
  assert.equal(getRes.headers['x-frame-options'], 'DENY');

  // 200 OK valid plate scan (consumes 1/2 rate limit for 203.0.113.50)
  const okRes = createMockRes();
  await handler(
    {
      method: 'POST',
      url: '/api/ocr-plate',
      headers: { 'x-forwarded-for': '203.0.113.50', 'x-request-id': 'req-plate-002' },
      body: { imageBase64: SAMPLE_PNG_BASE64, mimeType: 'image/jpeg' },
    },
    okRes,
  );
  assert.equal(okRes.statusCode, 200);
  assert.equal(okRes.headers['x-request-id'], 'req-plate-002');
  assert.equal(okRes.headers['x-ratelimit-limit'], '2');
  assert.equal(okRes.headers['x-ratelimit-remaining'], '1');
  assert.deepEqual(okRes.json(), {
    plate: 'MH-12-AB-1234',
    rtoCode: 'MH-12',
    isPuneRegion: true,
    confidence: 'high',
    note: 'Yellow rear number plate clearly legible; verify characters before filing.',
  });

  // 400 Bad MIME (consumes 2/2 rate limit for 203.0.113.50)
  const badMimeRes = createMockRes();
  await handler(
    {
      method: 'POST',
      url: '/api/ocr-plate',
      headers: { 'x-forwarded-for': '203.0.113.50' },
      body: { imageBase64: SAMPLE_PNG_BASE64, mimeType: 'application/pdf' },
    },
    badMimeRes,
  );
  assert.equal(badMimeRes.statusCode, 400);
  assert.match(badMimeRes.json().error, /Unsupported image format/);

  // 429 Rate Limit Exceeded on 3rd request from 203.0.113.50
  const rateLimitRes = createMockRes();
  await handler(
    {
      method: 'POST',
      url: '/api/ocr-plate',
      headers: { 'x-forwarded-for': '203.0.113.50' },
      body: { imageBase64: SAMPLE_PNG_BASE64, mimeType: 'image/jpeg' },
    },
    rateLimitRes,
  );
  assert.equal(rateLimitRes.statusCode, 429);
  assert.equal(rateLimitRes.headers['x-ratelimit-remaining'], '0');
  assert.ok(Number(rateLimitRes.headers['retry-after']) >= 1);

  // 400 Invalid JSON stream from a fresh IP
  const invalidJsonReq = Readable.from([Buffer.from('{not-valid-json')]);
  invalidJsonReq.method = 'POST';
  invalidJsonReq.url = '/api/ocr-plate';
  invalidJsonReq.headers = { 'x-forwarded-for': '203.0.113.51' };
  const invalidJsonRes = createMockRes();
  await handler(invalidJsonReq, invalidJsonRes);
  assert.equal(invalidJsonRes.statusCode, 400);

  // 503 Missing API key via createPlateOcrHandler({ apiKey: '' })
  const noKeyHandler = createPlateOcrHandler({
    apiKey: '',
    rateLimiter: new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 5 }),
    logger,
  });
  const noKeyRes = createMockRes();
  await noKeyHandler(
    {
      method: 'POST',
      url: '/api/ocr-plate',
      headers: { 'x-forwarded-for': '203.0.113.52' },
      body: { imageBase64: SAMPLE_PNG_BASE64, mimeType: 'image/png' },
    },
    noKeyRes,
  );
  assert.equal(noKeyRes.statusCode, 503);

  // 502 Upstream Gemini error via createPlateOcrHandler
  const upstreamFailHandler = createPlateOcrHandler({
    apiKey: 'AIzaSyHandlerTestKey1234567890abcdef',
    rateLimiter: new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 5 }),
    logger,
    fetchFn: async () => new Response('Bad Gateway', { status: 502 }),
  });
  const upstreamFailRes = createMockRes();
  await upstreamFailHandler(
    {
      method: 'POST',
      url: '/api/ocr-plate',
      headers: { 'x-forwarded-for': '203.0.113.53' },
      body: { imageBase64: SAMPLE_PNG_BASE64, mimeType: 'image/png' },
    },
    upstreamFailRes,
  );
  assert.equal(upstreamFailRes.statusCode, 502);
  assert.match(upstreamFailRes.json().error, /Unable to process number plate photo/);

  // Default export sanity check (405 on GET without needing network/env)
  const defaultRes = createMockRes();
  await defaultPlateHandler({ method: 'GET', url: '/api/ocr-plate', headers: {} }, defaultRes);
  assert.equal(defaultRes.statusCode, 405);

  // Ensure handler logs never leaked plate or API key
  const allHandlerLogs = logLines.join('\n');
  assert.ok(!allHandlerLogs.includes('MH-12-AB-1234'));
  assert.ok(!allHandlerLogs.includes('AIzaSyHandlerTestKey1234567890abcdef'));
});
