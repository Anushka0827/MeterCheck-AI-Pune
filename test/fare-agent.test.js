import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';

import { OUTCOME_CODES } from '../public/js/journey-state.js';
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

const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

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

test('AGENT_TOOL_DECLARATIONS registers all 10 validated tools and calculate_expected_fare does not require asked', () => {
  assert.equal(AGENT_TOOL_DECLARATIONS.length, 10);
  assert.deepEqual(
    AGENT_TOOL_DECLARATIONS.map((t) => t.name),
    [
      'resolve_location',
      'calculate_route',
      'retrieve_tariff',
      'calculate_expected_fare',
      'extract_meter_reading',
      'extract_vehicle_number',
      'update_journey',
      'investigate_discrepancy',
      'prepare_complaint',
      'retrieve_saved_journeys',
    ],
  );

  const expectedFareTool = AGENT_TOOL_DECLARATIONS.find(
    (t) => t.name === 'calculate_expected_fare',
  );
  assert.ok(!expectedFareTool.parameters.required?.includes('asked'));
  assert.ok(!expectedFareTool.parameters.required?.includes('amountDemanded'));
});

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

test('buildLocalizedRtoComplaint builds English, Marathi, and Hindi WhatsApp drafts and never auto-submits', () => {
  const autoEval = evaluateRide({
    distanceKm: 6.2,
    asked: 250,
    rideDateTime: '2026-12-19T23:30',
    zone: 'urban',
    bags: 1,
    meter: 96,
  });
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

    assert.equal(draft.draftStatus, 'prepared_not_submitted');
    assert.equal(draft.autoSubmitted, false);
    assert.ok(draft.whatsappUrl.startsWith('https://wa.me/918275330101?text='));
    assert.ok(draft.message.includes('₹127'));
    assert.ok(draft.message.includes('₹139'));
    assert.ok(draft.message.includes('₹250'));
    assert.ok(draft.message.includes('₹96'));
    assert.ok(draft.message.includes('MH-12-AB-1234'));

    const decoded = decodeURIComponent(draft.whatsappUrl.split('?text=')[1]);
    assert.equal(decoded, draft.message);
  }
});

test('investigateFareDispute executes multi-turn Gemini 2.5 Flash tool calling across en, mr, and hi with strict log redaction', async () => {
  for (const lang of ['en', 'mr', 'hi']) {
    const geminiCalls = [];
    let geminiTurn = 0;

    const mockFetch = async (url, init) => {
      const urlStr = String(url);

      if (urlStr.includes('router.project-osrm.org')) {
        return new Response(
          JSON.stringify({
            routes: [{ distance: 6200, duration: 1080, geometry: '_p~iF~ps|U_ulLnnqC' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      assert.match(
        urlStr,
        /generativelanguage\.googleapis\.com\/v1beta\/models\/gemini-3\.5-flash-lite:generateContent/,
      );
      assert.equal(init.headers['x-goog-api-key'], 'AIzaSyTestSecretKeyForUnitTesting12345');

      const parsedBody = JSON.parse(init.body);
      geminiCalls.push(parsedBody);
      geminiTurn += 1;

      if (geminiTurn === 1) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [
                    { thought: true, text: 'Compute driving route first.' },
                    {
                      functionCall: {
                        name: 'calculate_route',
                        args: {
                          pickup: 'Shivajinagar Metro Station',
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
        const prevModelTurn = parsedBody.contents[1];
        assert.equal(prevModelTurn.parts[1].thoughtSignature, 'sig-turn-1');
        const toolRespPart = parsedBody.contents[2].parts[0].functionResponse;
        assert.equal(toolRespPart.name, 'calculate_route');
        assert.equal(toolRespPart.response.distanceKm, 6.2);

        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [
                    {
                      functionCall: {
                        name: 'calculate_expected_fare',
                        args: {
                          distanceKm: 6.2,
                          rideDateTime: '2026-12-19T23:30',
                          municipalZone: 'urban',
                          luggageCount: 0,
                        },
                      },
                      thoughtSignature: 'sig-turn-2a',
                    },
                    {
                      functionCall: {
                        name: 'investigate_discrepancy',
                        args: {
                          amountDemanded: 250,
                          meterReading: 96,
                        },
                      },
                      thoughtSignature: 'sig-turn-2b',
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

      const expResp = parsedBody.contents[4].parts[0].functionResponse;
      const invResp = parsedBody.contents[4].parts[1].functionResponse;
      assert.equal(expResp.name, 'calculate_expected_fare');
      assert.equal(expResp.response.expectedFare, 124);
      assert.equal(invResp.name, 'investigate_discrepancy');
      assert.equal(invResp.response.outcome, OUTCOME_CODES.FARE_DISCREPANCY);

      const localizedSummary =
        lang === 'mr'
          ? '६.२ किमी शहरी प्रवासासाठी रात्री ११:३० वाजता अधिकृत पुणे आरटीओ भाडे ₹124 (योग्य मर्यादा ₹136) आहे; ₹250 ही तफावत दर्शवते.'
          : lang === 'hi'
            ? '6.2 किमी शहरी यात्रा के लिए रात 11:30 बजे आधिकारिक पुणे आरटीओ किराया ₹124 (उचित सीमा ₹136) है; ₹250 में किराया अंतर है।'
            : 'For a 6.2 km urban trip at 11:30 pm, expected Pune RTO fare is ₹124 (fair up to ₹136), while ₹250 shows a ₹126 fare difference.';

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
                      spokenReply: localizedSummary,
                      evaluation: { tariffFare: 9999, fairLimit: 8888, verdictCode: 'within_tariff' },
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
      'calculate_route',
      'calculate_expected_fare',
      'investigate_discrepancy',
    ]);
    assert.equal(result.expectedFareResult.expectedFare, 124);
    assert.equal(result.investigationResult.outcome, OUTCOME_CODES.FARE_DISCREPANCY);
    assert.equal(result.evaluation.tariffFare, 124);
    assert.equal(result.evaluation.fairLimit, 136);
    assert.equal(result.evaluation.verdictCode, 'overcharge');
    assert.equal(result.journeyState.vehicleRegistration, 'MH-12-XY-9876');
    assert.equal(typeof result.reply, 'string');
    assert.equal(typeof result.spokenReply, 'string');
    assert.ok(result.complaintDraft.whatsappUrl.startsWith('https://wa.me/918275330101?text='));

    const combinedLogs = logEntries.join('\n');
    assert.ok(!combinedLogs.includes('AIzaSyTestSecretKeyForUnitTesting12345'));
    assert.ok(!combinedLogs.includes('Shivajinagar Metro Station'));
    assert.ok(!combinedLogs.includes('Kothrud Stand'));
    assert.ok(!combinedLogs.includes('MH-12-XY-9876'));
    assert.ok(!combinedLogs.includes('9823012345'));
  }
});

test('investigateFareDispute supports OCR tools, retrieve_tariff, resolve_location, prepare_complaint, and retrieve_saved_journeys', async () => {
  let agentTurn = 0;
  const mockFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    // Distinguish OCR vision calls from agent function-calling calls
    const isVisionCall = Boolean(body.generationConfig?.responseSchema);
    if (isVisionCall) {
      const promptText = body.contents?.[0]?.parts?.[0]?.text || '';
      if (promptText.includes('registration number plate')) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        plate: 'MH 14 AB 4321',
                        confidence: 'high',
                        note: 'Rear plate legible.',
                      }),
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
                parts: [
                  {
                    text: JSON.stringify({
                      fare: 124,
                      confidence: 'high',
                      note: 'LED fare display clear.',
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 },
      );
    }

    agentTurn += 1;
    if (agentTurn === 1) {
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  { functionCall: { name: 'resolve_location', args: { query: 'Wakad' } } },
                  { functionCall: { name: 'retrieve_tariff', args: { vehicleCategory: 'auto' } } },
                  { functionCall: { name: 'extract_meter_reading', args: { confirmExtraction: true } } },
                  { functionCall: { name: 'extract_vehicle_number', args: {} } },
                  { functionCall: { name: 'retrieve_saved_journeys', args: { limit: 5 } } },
                ],
              },
            },
          ],
        }),
        { status: 200 },
      );
    }

    if (agentTurn === 2) {
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    functionCall: {
                      name: 'investigate_discrepancy',
                      args: { amountDemanded: 170 },
                    },
                  },
                  {
                    functionCall: {
                      name: 'prepare_complaint',
                      args: { language: 'en' },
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
                    summary: 'Calibrated meter shows ₹124 while ₹170 was requested; editable complaint prepared.',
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

  const savedJourneysCalls = [];
  const res = await investigateFareDispute({
    query: 'Scan meter and plate, check saved trips, driver asked 170',
    language: 'en',
    uid: 'user-pune-01',
    journeyState: {
      pickup: 'Shivajinagar',
      destination: 'Kothrud',
      distanceKm: 6.2,
      rideDateTime: '2026-12-19T15:00',
    },
    context: {
      meterImageBase64: SAMPLE_PNG_BASE64,
      meterImageMimeType: 'image/png',
      plateImageBase64: SAMPLE_PNG_BASE64,
      plateImageMimeType: 'image/png',
    },
    apiKey: 'test-gemini-key',
    fetchFn: mockFetch,
    getSavedJourneysFn: async (uid, opts) => {
      savedJourneysCalls.push({ uid, opts });
      return [{ journeyId: 'j-1', routeSummary: 'Swargate -> Kothrud', expectedFare: 136 }];
    },
  });

  assert.equal(savedJourneysCalls.length, 1);
  assert.equal(savedJourneysCalls[0].uid, 'user-pune-01');
  assert.equal(res.journeyState.meterReading, 124);
  assert.equal(res.journeyState.vehicleRegistration, 'MH-14-AB-4321');
  assert.equal(res.journeyState.evidenceConfidence.meter, 'high');
  assert.equal(res.journeyState.evidenceConfidence.plate, 'high');
  assert.equal(res.investigationResult.outcome, OUTCOME_CODES.EXCEEDS_METER);
  assert.equal(res.complaintDraft.autoSubmitted, false);
  assert.ok(res.complaintDraft.message.includes('MH-14-AB-4321'));
  assert.equal(res.savedJourneys.length, 1);
  assert.deepEqual(res.toolsInvoked, [
    'resolve_location',
    'retrieve_tariff',
    'extract_meter_reading',
    'extract_vehicle_number',
    'retrieve_saved_journeys',
    'investigate_discrepancy',
    'prepare_complaint',
  ]);
});

test('multi-turn deterministic NLU handles Marathi, Hinglish, destination swap, midnight hour, luggage, undo, and cab switch without GEMINI_API_KEY', async () => {
  const offlineFetch = async () => {
    throw new Error('Offline in unit test');
  };

  // Turn 1: Marathi expected-fare-only query (NO asked amount!)
  const t1 = await investigateFareDispute({
    query: 'मला स्वारगेटवरून कोथरूडला जायचं आहे',
    language: 'mr',
    apiKey: '',
    fetchFn: offlineFetch,
  });
  assert.equal(t1.journeyState.pickup, 'Swargate');
  assert.equal(t1.journeyState.destination, 'Kothrud');
  assert.equal(t1.journeyState.distanceKm, 6.8);
  assert.equal(t1.expectedFareResult.status, 'ready');
  assert.equal(t1.expectedFareResult.expectedFare, 136);
  assert.equal(t1.journeyState.amountDemanded, null);
  assert.equal(t1.evaluation, null);
  assert.match(t1.reply, /₹136/);

  // Turn 2: Marathi-English mixed driver demand -> preserves Swargate -> Kothrud
  const t2 = await investigateFareDispute({
    query: 'Driver 250 रुपये मागतोय',
    language: 'mr',
    journeyState: { ...t1.journeyState, rideDateTime: '2026-12-19T14:30' },
    apiKey: '',
    fetchFn: offlineFetch,
  });
  assert.equal(t2.journeyState.pickup, 'Swargate');
  assert.equal(t2.journeyState.destination, 'Kothrud');
  assert.equal(t2.journeyState.amountDemanded, 250);
  assert.equal(t2.investigationResult.outcome, OUTCOME_CODES.FARE_DISCREPANCY);
  assert.equal(t2.evaluation.tariffFare, 136);

  // Turn 3: Hinglish destination adjustment -> invalidates old 6.8 km and recomputes Swargate -> Karve Nagar (6.4 km = ₹128)
  const t3 = await investigateFareDispute({
    query: 'Actually destination Karve Nagar hai',
    language: 'hi',
    journeyState: t2.journeyState,
    apiKey: '',
    fetchFn: offlineFetch,
  });
  assert.equal(t3.journeyState.pickup, 'Swargate');
  assert.equal(t3.journeyState.destination, 'Karve Nagar');
  assert.equal(t3.journeyState.amountDemanded, 250);
  assert.equal(t3.journeyState.distanceKm, 6.4);
  assert.equal(t3.expectedFareResult.expectedFare, 128);

  // Turn 4: Marathi midnight adjustment ("रात्री १२ वाजता प्रवास केला होता") -> applies +25% urban night surcharge (128 * 1.25 = ₹160)
  const t4 = await investigateFareDispute({
    query: 'रात्री १२ वाजता प्रवास केला होता',
    language: 'mr',
    journeyState: t3.journeyState,
    apiKey: '',
    fetchFn: offlineFetch,
  });
  assert.match(t4.journeyState.rideDateTime, /T00:00$/);
  assert.equal(t4.expectedFareResult.nightFactor, 1.25);
  assert.equal(t4.expectedFareResult.expectedFare, 160);

  // Turn 5: "add 2 bags" -> adds ₹6 luggage (₹166)
  const t5 = await investigateFareDispute({
    query: 'add 2 bags',
    language: 'en',
    journeyState: t4.journeyState,
    apiKey: '',
    fetchFn: offlineFetch,
  });
  assert.equal(t5.journeyState.luggageCount, 2);
  assert.equal(t5.expectedFareResult.expectedFare, 166);

  // Turn 6: "undo" -> restores Turn 4 snapshot (0 bags, ₹160)
  const t6 = await investigateFareDispute({
    query: 'undo',
    language: 'en',
    journeyState: t5.journeyState,
    apiKey: '',
    fetchFn: offlineFetch,
  });
  assert.equal(t6.journeyState.luggageCount, 0);
  assert.equal(t6.expectedFareResult.expectedFare, 160);

  // Turn 7: "switch to cab" -> NEVER applies auto RTO tariff; marks awaiting_booking_quote
  const t7 = await investigateFareDispute({
    query: 'switch to cab',
    language: 'en',
    journeyState: t6.journeyState,
    apiKey: '',
    fetchFn: offlineFetch,
  });
  assert.equal(t7.mode, 'cab');
  assert.equal(t7.journeyState.vehicleCategory, 'cab');
  assert.equal(t7.expectedFareResult.status, 'awaiting_booking_quote');
  assert.equal(t7.expectedFareResult.expectedFare, null);
  assert.equal(t7.investigationResult.outcome, OUTCOME_CODES.ADDITIONAL_INFO_REQUIRED);
});

test('api/agent-assist handler enforces method, schema, 64 KB cap, rate limits, deterministic context, and upstream resilience', async () => {
  const limiter = new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 3 });
  const handler = createAgentAssistHandler({
    apiKey: '',
    rateLimiter: limiter,
    fetchFn: async () => {
      throw new Error('Offline');
    },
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

  // 3. 400 on completely empty payload (no query, no journeyState, no context)
  const emptyTurnRes = createMockRes();
  await handler(
    {
      method: 'POST',
      url: '/api/agent/assist',
      headers: { 'x-forwarded-for': '203.0.113.50' },
      body: { language: 'en', mode: 'auto', context: {} },
    },
    emptyTurnRes,
  );
  assert.equal(emptyTurnRes.statusCode, 400);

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

  // 6. 413 when streaming body exceeds 64 KB & 400 on malformed JSON
  const oversizedHandler = createAgentAssistHandler({
    apiKey: '',
    rateLimiter: new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 10 }),
  });
  const bigReq = createStreamReq({ rawText: JSON.stringify({ query: 'x'.repeat(70 * 1024) }) });
  const bigRes = createMockRes();
  await oversizedHandler(bigReq, bigRes);
  assert.equal(bigRes.statusCode, 413);

  const malformedReq = createStreamReq({ rawText: '{not-valid-json' });
  const malformedRes = createMockRes();
  await oversizedHandler(malformedReq, malformedRes);
  assert.equal(malformedRes.statusCode, 400);

  // 7. Resilient deterministic recovery when upstream Gemini returns 500 or times out
  const upstreamRecoveryHandler = createAgentAssistHandler({
    apiKey: 'valid-key',
    fetchFn: async () => new Response('Upstream error', { status: 500 }),
    rateLimiter: new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 10 }),
  });
  const recoveredRes = createMockRes();
  await upstreamRecoveryHandler(
    {
      method: 'POST',
      url: '/api/agent/assist',
      headers: { 'x-forwarded-for': '203.0.113.77' },
      body: { query: 'Driver asked 300 from Baner to Kothrud' },
    },
    recoveredRes,
  );
  assert.equal(recoveredRes.statusCode, 200);
  const recoveredJson = recoveredRes.json();
  assert.equal(recoveredJson.journeyState.pickup, 'Baner');
  assert.equal(recoveredJson.journeyState.destination, 'Kothrud');
  assert.equal(recoveredJson.journeyState.amountDemanded, 300);
  assert.equal(recoveredJson.investigationResult.outcome, OUTCOME_CODES.FARE_DISCREPANCY);
});

test('investigateFareDispute caps tool execution at 4 turns and forces synthesis on the final turn', async () => {
  const seenToolConfigs = [];
  let callIndex = 0;

  const loopingFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    seenToolConfigs.push(Boolean(body.tools));
    callIndex += 1;

    if (callIndex <= 4) {
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    functionCall: {
                      name: 'investigate_discrepancy',
                      args: {
                        distanceKm: 6.2,
                        amountDemanded: 186,
                        rideDateTime: '2026-12-19T14:00',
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
                  text: '```json\n{"summary":"Official fare is ₹124 (fair up to ₹136); ₹186 exceeds the daytime tariff."}\n```',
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

  assert.deepEqual(seenToolConfigs, [true, true, true, true, false]);
  assert.equal(result.evaluation.tariffFare, 124);
  assert.equal(result.evaluation.asked, 186);
  assert.ok(result.evaluation.patterns.some((p) => p.code === 'daytime_half_return'));
  assert.equal(result.discrepancy.classification, 'overcharge_daytime_half_return');
});
