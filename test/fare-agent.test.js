import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';

import { evaluateRide } from '../public/js/tariff-engine.js';
import {
  detectPuneAutoGroundPatterns,
  evaluateCabDispute,
} from '../lib/cab-dispute-rules.js';
import {
  AGENT_TOOL_DECLARATIONS,
  buildLocalizedRtoComplaint,
  investigateFareDispute,
} from '../lib/fare-agent.js';
import { createLogger } from '../lib/logger.js';
import { SlidingWindowRateLimiter } from '../lib/rate-limiter.js';
import { createAgentAssistHandler } from '../api/agent-assist.js';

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
      return JSON.parse(rawBody);
    },
  };
}

function createStreamReq({ method = 'POST', url = '/api/agent/assist', headers = {}, rawText }) {
  const stream = Readable.from([Buffer.from(rawText, 'utf8')]);
  stream.method = method;
  stream.url = url;
  stream.headers = headers;
  stream.socket = { remoteAddress: '198.51.100.42' };
  return stream;
}

test('evaluateCabDispute evaluates within_booking, minor_variance, AC surcharge, and off-app coercion', () => {
  const within = evaluateCabDispute({
    distanceKm: 11.4,
    upfrontAppFare: 300,
    asked: 305,
  });
  assert.equal(within.mode, 'cab');
  assert.equal(within.tariffFare, 300);
  assert.equal(within.fairLimit, 330);
  assert.equal(within.verdictCode, 'within_booking');
  assert.equal(within.verdictLabel, 'Within booked fare');
  assert.equal(within.verdictTone, 'green');
  assert.equal(within.overFairLimit, 0);
  assert.equal(within.overTariff, 5);
  assert.deepEqual(within.flags, []);
  assert.equal(within.meter.status, 'not_applicable');
  assert.equal(within.meter.provided, false);

  const minor = evaluateCabDispute({
    upfrontAppFare: 300,
    asked: 325,
  });
  assert.equal(minor.verdictCode, 'minor_variance');
  assert.equal(minor.verdictLabel, 'Above booked fare');
  assert.equal(minor.verdictTone, 'amber');
  assert.equal(minor.distanceKm, null);
  assert.deepEqual(minor.flags, []);

  const acViolation = evaluateCabDispute({
    distanceKm: 8.5,
    upfrontAppFare: 280,
    asked: 280,
    acSurchargeDemanded: true,
  });
  assert.equal(acViolation.verdictCode, 'overcharge');
  assert.equal(acViolation.verdictLabel, 'Cab overcharge / violation');
  assert.equal(acViolation.verdictTone, 'red');
  assert.deepEqual(acViolation.flags, ['unauthorized_ac_surcharge']);
  assert.match(acViolation.meter.message, /not auto RTO meter law/i);

  const offAppAndAbove = evaluateCabDispute({
    distanceKm: 14,
    upfrontAppFare: 400,
    asked: 520,
    offAppDemand: true,
    unreceiptedToll: true,
  });
  assert.equal(offAppAndAbove.fairLimit, 440);
  assert.equal(offAppAndAbove.verdictCode, 'overcharge');
  assert.equal(offAppAndAbove.overFairLimit, 80);
  assert.equal(offAppAndAbove.overTariff, 120);
  assert.deepEqual(offAppAndAbove.flags, [
    'off_app_coercion',
    'unreceipted_toll',
    'above_booked_fare',
  ]);

  assert.throws(() => evaluateCabDispute({ upfrontAppFare: 0, asked: 200 }), RangeError);
  assert.throws(() => evaluateCabDispute({ upfrontAppFare: 250, asked: -10 }), RangeError);
});

test('detectPuneAutoGroundPatterns flags daytime 1.5x half-return and 11:30 pm premature urban night demands', () => {
  // 6.2 km daytime urban -> official tariff ₹124; 1.5x = ₹186
  const daytimeEval = evaluateRide({
    distanceKm: 6.2,
    asked: 186,
    rideDateTime: '2026-12-19T14:30',
    zone: 'urban',
    bags: 0,
  });
  assert.equal(daytimeEval.tariffFare, 124);

  const halfReturnPatterns = detectPuneAutoGroundPatterns({
    evaluation: daytimeEval,
    asked: daytimeEval.asked,
    hour: daytimeEval.hour,
    zone: daytimeEval.zone,
  });
  assert.equal(halfReturnPatterns.length, 1);
  assert.equal(halfReturnPatterns[0].code, 'daytime_half_return');
  assert.match(halfReturnPatterns[0].detail, /1\.5×/);

  // 6.2 km at 23:30 inside city limits -> urban tariff is still ₹124 (night starts 00:00)
  const lateEveningUrbanEval = evaluateRide({
    distanceKm: 6.2,
    asked: 155,
    rideDateTime: '2026-12-19T23:30',
    zone: 'urban',
    bags: 0,
  });
  assert.equal(lateEveningUrbanEval.tariffFare, 124);

  const prematureNightPatterns = detectPuneAutoGroundPatterns({
    evaluation: lateEveningUrbanEval,
    asked: lateEveningUrbanEval.asked,
    hour: lateEveningUrbanEval.hour,
    zone: lateEveningUrbanEval.zone,
  });
  assert.equal(prematureNightPatterns.length, 1);
  assert.equal(prematureNightPatterns[0].code, 'premature_urban_night');
  assert.match(prematureNightPatterns[0].detail, /00:00 midnight/);

  // Outside municipal limits (rural) at 23:30 legitimately has +40% night surcharge — must NOT flag premature_urban_night
  const ruralNightEval = evaluateRide({
    distanceKm: 6.2,
    asked: 174,
    rideDateTime: '2026-12-19T23:30',
    zone: 'rural',
    bags: 0,
  });
  const ruralPatterns = detectPuneAutoGroundPatterns({
    evaluation: ruralNightEval,
    asked: ruralNightEval.asked,
    hour: ruralNightEval.hour,
    zone: ruralNightEval.zone,
  });
  assert.deepEqual(ruralPatterns, []);
});

test('buildLocalizedRtoComplaint builds English, Marathi, and Hindi WhatsApp complaints with exact ₹ figures', () => {
  const autoEval = evaluateRide({
    distanceKm: 6.2,
    asked: 250,
    rideDateTime: '2026-12-19T23:30',
    zone: 'urban',
    bags: 1,
    meter: 96,
  });
  // 6.2 km base = 124 + 1 bag (₹3) = ₹127; fair 6.82 km = 136.4 -> 136 + 3 = ₹139
  assert.equal(autoEval.tariffFare, 127);
  assert.equal(autoEval.fairLimit, 139);

  for (const lang of ['en', 'mr', 'hi']) {
    const draft = buildLocalizedRtoComplaint({
      evaluation: autoEval,
      mode: 'auto',
      language: lang,
      vehicleNumber: 'MH-12-AB-1234',
      route: 'Shivajinagar Metro Station to Kothrud Stand',
      rideDateTime: '2026-12-19T23:30',
      passengerName: 'Aarav Kulkarni',
      passengerMobile: '9876543210',
    });

    assert.ok(draft.whatsappUrl.startsWith('https://wa.me/918275330101?text='));
    assert.ok(draft.message.includes('₹127'));
    assert.ok(draft.message.includes('₹139'));
    assert.ok(draft.message.includes('₹250'));
    assert.ok(draft.message.includes('₹96'));
    assert.ok(draft.message.includes('MH-12-AB-1234'));

    const decoded = decodeURIComponent(draft.whatsappUrl.split('?text=')[1]);
    assert.equal(decoded, draft.message);

    if (lang === 'mr') {
      assert.match(draft.message, /पुणे आरटीओ/);
      assert.match(draft.message, /रिक्षा क्रमांक/);
    }
    if (lang === 'hi') {
      assert.match(draft.message, /पुणे आरटीओ/);
      assert.match(draft.message, /ऑटो वाहन नंबर/);
    }
  }

  const cabEval = evaluateCabDispute({
    distanceKm: 12.5,
    upfrontAppFare: 340,
    asked: 460,
    acSurchargeDemanded: true,
    offAppDemand: true,
  });
  const cabMr = buildLocalizedRtoComplaint({
    evaluation: cabEval,
    mode: 'cab',
    language: 'mr',
    vehicleNumber: 'MH-14-CD-5678',
    route: 'Wakad Chowk to Pune Airport',
  });
  assert.match(cabMr.message, /कॅब/);
  assert.ok(cabMr.message.includes('₹340'));
  assert.ok(cabMr.message.includes('₹460'));
  assert.ok(cabMr.whatsappUrl.startsWith('https://wa.me/918275330101?text='));
});

test('investigateFareDispute executes multi-turn Gemini tool calling across en, mr, and hi while enforcing deterministic math', async () => {
  assert.equal(AGENT_TOOL_DECLARATIONS.length, 3);

  for (const lang of ['en', 'mr', 'hi']) {
    const geminiCalls = [];
    let geminiTurn = 0;

    const mockFetch = async (url, init) => {
      const urlStr = String(url);

      // OSRM route calculation triggered by lookup_pune_driving_route
      if (urlStr.includes('router.project-osrm.org')) {
        return new Response(
          JSON.stringify({
            routes: [{ distance: 6200, duration: 1080, geometry: '_p~iF~ps|U_ulLnnqC' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      // Gemini generateContent turns
      assert.match(urlStr, /generativelanguage\.googleapis\.com\/v1beta\/models\/gemini-3\.5-flash-lite:generateContent/);
      assert.equal(init.headers['x-goog-api-key'], 'AIzaSyTestSecretKeyForUnitTesting12345');

      const parsedBody = JSON.parse(init.body);
      geminiCalls.push(parsedBody);
      geminiTurn += 1;

      if (geminiTurn === 1) {
        // Turn 1: Gemini requests driving route between two known Pune hubs
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [
                    { thought: true, text: 'Need route distance first.' },
                    {
                      functionCall: {
                        name: 'lookup_pune_driving_route',
                        args: {
                          origin: 'Shivajinagar Metro Station',
                          destination: 'Kothrud Stand',
                        },
                      },
                      thoughtSignature: 'sig-turn-1',
                    },
                  ],
                },
              },
            ],
            usageMetadata: { promptTokenCount: 180, candidatesTokenCount: 28, totalTokenCount: 208 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (geminiTurn === 2) {
        // Verify thoughtSignature and lookup_pune_driving_route response were preserved
        const prevModelTurn = parsedBody.contents[1];
        assert.equal(prevModelTurn.parts[1].thoughtSignature, 'sig-turn-1');
        const toolRespPart = parsedBody.contents[2].parts[0].functionResponse;
        assert.equal(toolRespPart.name, 'lookup_pune_driving_route');
        assert.equal(toolRespPart.response.distanceKm, 6.2);

        // Turn 2: Gemini invokes calculate_official_auto_fare
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [
                    {
                      functionCall: {
                        name: 'calculate_official_auto_fare',
                        args: {
                          distanceKm: 6.2,
                          asked: 250,
                          rideDateTime: '2026-12-19T23:30',
                          zone: 'urban',
                          bags: 0,
                          meter: 96,
                        },
                      },
                      thoughtSignature: 'sig-turn-2',
                    },
                  ],
                },
              },
            ],
            usageMetadata: { promptTokenCount: 260, candidatesTokenCount: 35, totalTokenCount: 295 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      // Verify deterministic fare result passed into Turn 3
      const fareResp = parsedBody.contents[4].parts[0].functionResponse;
      assert.equal(fareResp.name, 'calculate_official_auto_fare');
      assert.equal(fareResp.response.tariffFare, 124);
      assert.equal(fareResp.response.fairLimit, 136);

      const localizedSummary =
        lang === 'mr'
          ? '६.२ किमी शहरी प्रवासासाठी रात्री ११:३० वाजता अधिकृत पुणे आरटीओ भाडे ₹124 (योग्य मर्यादा ₹136) आहे; ₹250 ही अतिरिक्त मागणी आहे.'
          : lang === 'hi'
            ? '6.2 किमी शहरी यात्रा के लिए रात 11:30 बजे आधिकारिक पुणे आरटीओ किराया ₹124 (उचित सीमा ₹136) है; ₹250 अधिक किराया मांग है।'
            : 'For a 6.2 km urban trip at 11:30 pm, official Pune RTO tariff is ₹124 (fair up to ₹136). Asking ₹250 is an overcharge of ₹114 above the fair limit.';

      // Intentionally include a bogus `evaluation` in model JSON to prove deterministic math wins
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    text: JSON.stringify({
                      summary: localizedSummary,
                      evaluation: { tariffFare: 9999, fairLimit: 8888, verdictCode: 'within_tariff' },
                      discrepancy: {
                        classification: 'overcharge_unrecalibrated_meter',
                        confidence: 'high',
                        uncertaintyNote: 'Distance relies on OSRM shortest driving route; +10% route margin applied.',
                      },
                      citations: [
                        {
                          title: 'Pune & PCMC RTO Auto Tariff (Effective 1 Sep 2026)',
                          detail: '₹30 first 1.5 km + ₹20/km extra; urban night +25% applies 00:00–05:00 only.',
                        },
                      ],
                      recommendedActions: [
                        'Pay ₹124 (fair up to ₹136) per the 1 Sep 2026 tariff card.',
                      ],
                    }),
                  },
                ],
              },
            },
          ],
          usageMetadata: { promptTokenCount: 340, candidatesTokenCount: 110, totalTokenCount: 450 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const expectedRide = evaluateRide({
      distanceKm: 6.2,
      asked: 250,
      rideDateTime: '2026-12-19T23:30',
      zone: 'urban',
      bags: 0,
      meter: 96,
    });

    const logEntries = [];
    const testLogger = createLogger({
      level: 'DEBUG',
      sink: (_entry, serialized) => logEntries.push(serialized),
    });

    const result = await investigateFareDispute({
      query: 'Driver is asking 250 rupees from Shivajinagar Metro Station to Kothrud Stand at 11:30 pm, meter shows 96',
      language: lang,
      mode: 'auto',
      context: {
        vehicleNumber: 'MH-12-XY-9876',
        passengerMobile: '9823012345',
      },
      apiKey: 'AIzaSyTestSecretKeyForUnitTesting12345',
      fetchFn: mockFetch,
      logger: testLogger,
    });

    assert.equal(geminiCalls.length, 3);
    assert.equal(result.language, lang);
    assert.equal(result.mode, 'auto');
    assert.deepEqual(result.toolsInvoked, [
      'lookup_pune_driving_route',
      'calculate_official_auto_fare',
    ]);

    // Verify math comes STRICTLY from deterministic `evaluateRide` (ignoring bogus 9999)
    assert.equal(result.evaluation.tariffFare, expectedRide.tariffFare);
    assert.equal(result.evaluation.fairLimit, expectedRide.fairLimit);
    assert.equal(result.evaluation.verdictCode, 'overcharge');
    assert.equal(result.evaluation.overFairLimit, 114);
    assert.equal(result.evaluation.overTariff, 126);
    assert.equal(result.evaluation.meter.status, 'unrecalibrated');
    assert.ok(
      result.evaluation.patterns.some((p) => p.code === 'premature_urban_night'),
    );
    assert.ok(result.complaintDraft.whatsappUrl.startsWith('https://wa.me/918275330101?text='));
    assert.ok(result.complaintDraft.message.includes('₹124'));

    // Verify strict log privacy: no raw query, origin, destination, plate, phone, or API key leaked
    const combinedLogs = logEntries.join('\n');
    assert.ok(!combinedLogs.includes('AIzaSyTestSecretKeyForUnitTesting12345'));
    assert.ok(!combinedLogs.includes('Shivajinagar Metro Station'));
    assert.ok(!combinedLogs.includes('Kothrud Stand'));
    assert.ok(!combinedLogs.includes('MH-12-XY-9876'));
    assert.ok(!combinedLogs.includes('9823012345'));
    assert.ok(!combinedLogs.includes('Driver is asking 250 rupees'));
  }
});

test('investigateFareDispute supports cab tool calling for AC surcharge and off-app coercion', async () => {
  let turn = 0;
  const mockFetch = async () => {
    turn += 1;
    if (turn === 1) {
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    functionCall: {
                      name: 'evaluate_cab_dispute',
                      args: {
                        distanceKm: 15.2,
                        upfrontAppFare: 350,
                        asked: 450,
                        acSurchargeDemanded: true,
                        offAppDemand: true,
                      },
                    },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                {
                  text: JSON.stringify({
                    summary:
                      'Booked app fare is ₹350 (fair variance up to ₹385). Demanding ₹450 with an extra AC charge and off-app cash violates aggregator booking norms.',
                    discrepancy: {
                      classification: 'unauthorized_ac_surcharge',
                      confidence: 'high',
                      uncertaintyNote: 'Evaluated under aggregator booking & consumer protection rules.',
                    },
                  }),
                },
              ],
            },
          },
        ],
      }),
      { status: 200 },
    );
  };

  const res = await investigateFareDispute({
    query: 'Uber showed 350 from Hinjewadi to Viman Nagar, driver asked 450 off-app and extra for AC',
    language: 'en',
    mode: 'cab',
    apiKey: 'test-gemini-key',
    fetchFn: mockFetch,
  });

  assert.equal(res.mode, 'cab');
  assert.deepEqual(res.toolsInvoked, ['evaluate_cab_dispute']);
  assert.equal(res.evaluation.tariffFare, 350);
  assert.equal(res.evaluation.fairLimit, 385);
  assert.equal(res.evaluation.verdictCode, 'overcharge');
  assert.ok(res.evaluation.flags.includes('unauthorized_ac_surcharge'));
  assert.ok(res.evaluation.flags.includes('off_app_coercion'));
  assert.equal(res.evaluation.meter.status, 'not_applicable');
});

test('investigateFareDispute runs deterministic fallback when apiKey is empty with numeric context, and throws 503 when missing both', async () => {
  const autoFallbackMr = await investigateFareDispute({
    query: '',
    language: 'mr',
    mode: 'auto',
    apiKey: '',
    context: {
      origin: 'Hinjewadi Phase 1',
      destination: 'Hadapsar Gadital',
      distanceKm: 26,
      asked: 850,
      rideDateTime: '2026-12-19T18:30',
      zone: 'urban',
      bags: 0,
    },
  });

  assert.deepEqual(autoFallbackMr.toolsInvoked, ['deterministic_fallback']);
  assert.equal(autoFallbackMr.evaluation.tariffFare, 520);
  assert.equal(autoFallbackMr.evaluation.fairLimit, 572);
  assert.equal(autoFallbackMr.evaluation.verdictCode, 'overcharge');
  assert.match(autoFallbackMr.summary, /₹520/);
  assert.match(autoFallbackMr.complaintDraft.message, /₹520/);

  const cabFallbackHi = await investigateFareDispute({
    language: 'hi',
    mode: 'cab',
    apiKey: '',
    context: {
      upfrontAppFare: 300,
      asked: 390,
      acSurchargeDemanded: true,
    },
  });
  assert.deepEqual(cabFallbackHi.toolsInvoked, ['deterministic_fallback']);
  assert.equal(cabFallbackHi.evaluation.verdictCode, 'overcharge');
  assert.match(cabFallbackHi.summary, /₹300/);

  await assert.rejects(
    () =>
      investigateFareDispute({
        query: 'Driver asked 250 from Baner to Kothrud',
        language: 'en',
        mode: 'auto',
        apiKey: '',
        context: {},
      }),
    (err) => {
      assert.equal(err.statusCode, 503);
      assert.equal(err.message, 'Server GEMINI_API_KEY is not configured.');
      return true;
    },
  );
});

test('api/agent-assist handler enforces method, schema, 64 KB cap, rate limits, fallback, and X-Request-Id', async () => {
  const limiter = new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 3 });
  const handler = createAgentAssistHandler({
    apiKey: '',
    rateLimiter: limiter,
  });

  // 1. 405 on GET
  const getRes = createMockRes();
  await handler(
    { method: 'GET', url: '/api/agent/assist', headers: { 'x-request-id': 'req-check-0001' } },
    getRes,
  );
  assert.equal(getRes.statusCode, 405);
  assert.equal(getRes.headers['x-request-id'], 'req-check-0001');

  // 2. 400 on unsupported language
  const badLangRes = createMockRes();
  await handler(
    {
      method: 'POST',
      url: '/api/agent/assist',
      headers: { 'x-forwarded-for': '203.0.113.50' },
      body: { query: 'Test dispute', language: 'fr', mode: 'auto' },
    },
    badLangRes,
  );
  assert.equal(badLangRes.statusCode, 400);
  assert.ok(badLangRes.headers['x-request-id']);

  // 3. 503 when apiKey is empty and numeric context is missing
  const noKeyRes = createMockRes();
  await handler(
    {
      method: 'POST',
      url: '/api/agent/assist',
      headers: { 'x-forwarded-for': '203.0.113.50' },
      body: { query: 'Driver asked 200 rupees', language: 'en', mode: 'auto', context: {} },
    },
    noKeyRes,
  );
  assert.equal(noKeyRes.statusCode, 503);
  assert.equal(noKeyRes.json().error, 'Server GEMINI_API_KEY is not configured.');

  // 4. 200 deterministic fallback when apiKey is empty and numeric context is complete
  const okRes = createMockRes();
  await handler(
    {
      method: 'POST',
      url: '/api/agent/assist',
      headers: { 'x-forwarded-for': '203.0.113.50' },
      body: {
        language: 'en',
        mode: 'auto',
        context: {
          distanceKm: 6.2,
          asked: 250,
          meter: 96,
          rideDateTime: '2026-12-19T23:30',
          zone: 'urban',
        },
      },
    },
    okRes,
  );
  assert.equal(okRes.statusCode, 200);
  assert.deepEqual(okRes.json().toolsInvoked, ['deterministic_fallback']);
  assert.equal(okRes.json().evaluation.tariffFare, 124);

  // 5. 429 on 4th request from same IP (maxRequests = 3)
  const limitedRes = createMockRes();
  await handler(
    {
      method: 'POST',
      url: '/api/agent/assist',
      headers: { 'x-forwarded-for': '203.0.113.50' },
      body: { context: { distanceKm: 6.2, asked: 124 } },
    },
    limitedRes,
  );
  assert.equal(limitedRes.statusCode, 429);
  assert.ok(limitedRes.headers['retry-after']);
  assert.equal(limitedRes.headers['x-ratelimit-remaining'], '0');

  // 6. 413 when streaming body exceeds 64 KB
  const oversizedHandler = createAgentAssistHandler({
    apiKey: '',
    rateLimiter: new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 10 }),
  });
  const bigString = JSON.stringify({ query: 'x'.repeat(70 * 1024) });
  const bigReq = createStreamReq({ rawText: bigString });
  const bigRes = createMockRes();
  await oversizedHandler(bigReq, bigRes);
  assert.equal(bigRes.statusCode, 413);

  // 7. 400 on malformed JSON body & 502 / 504 on upstream Gemini errors
  const malformedReq = createStreamReq({ rawText: '{not-valid-json' });
  const malformedRes = createMockRes();
  await oversizedHandler(malformedReq, malformedRes);
  assert.equal(malformedRes.statusCode, 400);

  const upstreamFailHandler = createAgentAssistHandler({
    apiKey: 'valid-key',
    fetchFn: async () => new Response('Bad gateway', { status: 500 }),
    rateLimiter: new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 10 }),
  });
  const failRes = createMockRes();
  await upstreamFailHandler(
    {
      method: 'POST',
      url: '/api/agent/assist',
      headers: { 'x-forwarded-for': '203.0.113.77' },
      body: { query: 'Driver asked 300 from Baner to Kothrud' },
    },
    failRes,
  );
  assert.equal(failRes.statusCode, 502);

  const timeoutHandler = createAgentAssistHandler({
    apiKey: 'valid-key',
    fetchFn: async () => {
      const err = new Error('Timed out');
      err.isTimeout = true;
      err.statusCode = 504;
      throw err;
    },
    rateLimiter: new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 10 }),
  });
  const timeoutRes = createMockRes();
  await timeoutHandler(
    {
      method: 'POST',
      url: '/api/agent/assist',
      headers: { 'x-forwarded-for': '203.0.113.78' },
      body: { query: 'Driver asked 300 from Baner to Kothrud' },
    },
    timeoutRes,
  );
  assert.equal(timeoutRes.statusCode, 504);
});

test('investigateFareDispute caps tool execution at 3 turns and forces synthesis on the final turn', async () => {
  const seenToolConfigs = [];
  let callIndex = 0;

  const loopingFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    seenToolConfigs.push(Boolean(body.tools));
    callIndex += 1;

    if (callIndex <= 3) {
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    functionCall: {
                      name: 'calculate_official_auto_fare',
                      args: { distanceKm: 6.2, asked: 186, rideDateTime: '2026-12-19T14:00' },
                    },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 },
      );
    }

    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                {
                  text: '```json\n{"summary":"Official fare is ₹124 (fair up to ₹136); ₹186 is an unauthorized daytime 1.5x demand."}\n```',
                },
              ],
            },
          },
        ],
      }),
      { status: 200 },
    );
  };

  const result = await investigateFareDispute({
    query: '6.2 km daytime auto ride, driver asking 186 half return',
    language: 'en',
    mode: 'auto',
    apiKey: 'test-key',
    fetchFn: loopingFetch,
    maxRetries: 0,
  });

  assert.deepEqual(seenToolConfigs, [true, true, true, false]);
  assert.equal(result.evaluation.tariffFare, 124);
  assert.equal(result.evaluation.asked, 186);
  assert.ok(result.evaluation.patterns.some((p) => p.code === 'daytime_half_return'));
  assert.equal(result.discrepancy.classification, 'overcharge_daytime_half_return');
});

