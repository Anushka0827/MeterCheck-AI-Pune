/**
 * @file test/voice-session.test.js
 * @description Automated test suite for MeterCheck AI Voice & Multilingual Interaction (Worker B):
 * - `public/js/i18n.js` (`en`, `mr`, `hi` UI strings, DOM translation binding, localized WhatsApp complaints)
 * - `lib/voice-session.js` (`validateVoicePayload`, `processVoiceTurn` with Gemini audio transcription,
 *   injected `assistFn`, standalone deterministic fallback, privacy-safe logging, 2-sentence `spokenReply`)
 * - `api/voice-session.js` (HTTP status codes, headers, rate limiting)
 * - `public/js/voice-client.js` (`SpeechRecognition`, `MediaRecorder` fallback, `speechSynthesis`)
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { evaluateRide } from '../public/js/tariff-engine.js';
import {
  SUPPORTED_UI_LANGUAGES,
  LANGUAGE_LABELS,
  BCP47_MAP,
  UI_STRINGS,
  t,
  applyTranslationsToDom,
  buildMultilingualComplaint,
} from '../public/js/i18n.js';
import {
  ALLOWED_AUDIO_MIME_TYPES,
  validateVoicePayload,
  processVoiceTurn,
  normalizeIndicDigits,
} from '../lib/voice-session.js';
import { createVoiceSessionHandler } from '../api/voice-session.js';
import { SlidingWindowRateLimiter } from '../lib/rate-limiter.js';
import { createLogger } from '../lib/logger.js';
import { createVoiceController } from '../public/js/voice-client.js';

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

function createStreamReq({ method = 'POST', url = '/api/agent/voice-session', headers = {}, rawBody = '' }) {
  const stream = Readable.from(rawBody ? [Buffer.from(rawBody, 'utf8')] : []);
  stream.method = method;
  stream.url = url;
  stream.headers = headers;
  stream.socket = { remoteAddress: '127.0.0.1' };
  return stream;
}

const REQUIRED_UI_KEYS = [
  'heroKicker',
  'heroTitle',
  'heroCopy',
  'testerTitle',
  'modeAuto',
  'modeCab',
  'voiceTitle',
  'voiceHint',
  'voiceSpeakBtn',
  'voiceListening',
  'voiceAskBtn',
  'distanceLabel',
  'askedLabel',
  'upfrontFareLabel',
  'datetimeLabel',
  'bagsLabel',
  'zoneLegend',
  'zoneUrbanTitle',
  'zoneRuralTitle',
  'meterScanTitle',
  'plateScanTitle',
  'verdictHeading',
  'withinTariff',
  'aboveTariff',
  'overcharge',
  'tariffFareLabel',
  'fairUpToLabel',
  'askedCardLabel',
  'complaintHeading',
  'copyBtn',
  'openWhatsappBtn',
];

test('i18n.js exports supported languages, BCP-47 tags, and complete EN/MR/HI UI strings', () => {
  assert.deepEqual(SUPPORTED_UI_LANGUAGES, ['en', 'mr', 'hi']);
  assert.deepEqual(LANGUAGE_LABELS, { en: 'EN', mr: 'मराठी', hi: 'हिंदी' });
  assert.deepEqual(BCP47_MAP, { en: 'en-IN', mr: 'mr-IN', hi: 'hi-IN' });

  for (const lang of SUPPORTED_UI_LANGUAGES) {
    for (const key of REQUIRED_UI_KEYS) {
      const val = t(lang, key);
      assert.equal(typeof val, 'string', `Missing string for ${lang}.${key}`);
      assert.ok(val.length > 0, `Empty string for ${lang}.${key}`);
    }
  }

  // Fallback checks
  assert.equal(t('fr', 'modeAuto'), UI_STRINGS.en.modeAuto);
  assert.equal(t('mr', 'nonExistentKey', 'Fallback Text'), 'Fallback Text');
});

test('applyTranslationsToDom updates documentElement.lang, leaf [data-i18n], [data-i18n-target], and placeholders', () => {
  const targetSpan = { textContent: 'Speak Trip Dispute' };
  const buttonWithIcon = {
    children: [{ tagName: 'SVG' }, targetSpan],
    getAttribute(attr) {
      return attr === 'data-i18n' ? 'voiceSpeakBtn' : null;
    },
    querySelector(sel) {
      return sel === '[data-i18n-target]' ? targetSpan : null;
    },
  };

  const leafHeading = {
    children: [],
    textContent: 'Try the Fare Checker',
    getAttribute(attr) {
      return attr === 'data-i18n' ? 'testerTitle' : null;
    },
    querySelector() {
      return null;
    },
  };

  const placeholderInput = {
    placeholder: '',
    attrs: {},
    getAttribute(attr) {
      return attr === 'data-i18n-placeholder' ? 'pickupPlaceholder' : null;
    },
    setAttribute(k, v) {
      this.attrs[k] = v;
    },
  };

  const mockRoot = {
    documentElement: { lang: 'en' },
    querySelectorAll(selector) {
      if (selector === '[data-i18n]') return [buttonWithIcon, leafHeading];
      if (selector === '[data-i18n-placeholder]') return [placeholderInput];
      return [];
    },
  };

  const applied = applyTranslationsToDom('mr', mockRoot);
  assert.equal(applied, 'mr');
  assert.equal(mockRoot.documentElement.lang, 'mr');
  assert.equal(targetSpan.textContent, UI_STRINGS.mr.voiceSpeakBtn);
  assert.equal(leafHeading.textContent, UI_STRINGS.mr.testerTitle);
  assert.equal(placeholderInput.placeholder, UI_STRINGS.mr.pickupPlaceholder);
  assert.equal(placeholderInput.attrs.placeholder, UI_STRINGS.mr.pickupPlaceholder);
});

test('buildMultilingualComplaint formats localized Marathi, Hindi, and English WhatsApp complaints with exact rupee figures', () => {
  // Hinjewadi -> Hadapsar 26 km day ride: tariff = ₹520, fairLimit = ₹572, asked = ₹850, unrecalibrated meter = ₹410
  const evaluation = evaluateRide({
    distanceKm: 26,
    asked: 850,
    rideDateTime: '2026-12-19T14:00',
    zone: 'urban',
    bags: 0,
    meter: 410,
  });

  assert.equal(evaluation.tariffFare, 520);
  assert.equal(evaluation.fairLimit, 572);
  assert.equal(evaluation.overFairLimit, 278);

  const mrDraft = buildMultilingualComplaint({
    evaluation,
    mode: 'auto',
    language: 'mr',
    vehicleNumber: 'MH-12-AB-1234',
    route: 'Hinjewadi → Hadapsar',
    rideDateTime: '2026-12-19T14:00',
  });

  assert.ok(mrDraft.message.includes('पुणे आरटीओ ऑटो-रिक्षा जादा भाडे तक्रार'));
  assert.ok(mrDraft.message.includes('₹520'));
  assert.ok(mrDraft.message.includes('₹572'));
  assert.ok(mrDraft.message.includes('₹850'));
  assert.ok(mrDraft.message.includes('₹278'));
  assert.ok(mrDraft.message.includes('MH-12-AB-1234'));
  assert.ok(mrDraft.whatsappUrl.startsWith('https://wa.me/918275330101?text='));
  assert.equal(decodeURIComponent(mrDraft.whatsappUrl.split('?text=')[1]), mrDraft.message);

  const hiDraft = buildMultilingualComplaint({
    evaluation,
    mode: 'auto',
    language: 'hi',
    vehicleNumber: 'MH-14-XY-9876',
    route: 'Hinjewadi → Hadapsar',
    rideDateTime: '2026-12-19T14:00',
  });

  assert.ok(hiDraft.message.includes('पुणे आरटीओ ऑटो-रिक्शा अधिक किराया शिकायत'));
  assert.ok(hiDraft.message.includes('₹520'));
  assert.ok(hiDraft.message.includes('₹572'));
  assert.ok(hiDraft.message.includes('₹850'));
  assert.ok(hiDraft.message.includes('28 फ़रवरी 2027'));
  assert.ok(hiDraft.whatsappUrl.startsWith('https://wa.me/918275330101?text='));

  const enCabDraft = buildMultilingualComplaint({
    evaluation: {
      distanceKm: 12,
      tariffFare: 310,
      fairLimit: 310,
      asked: 450,
      verdictCode: 'overcharge',
      overFairLimit: 140,
      overTariff: 140,
    },
    mode: 'cab',
    language: 'en',
  });
  assert.ok(enCabDraft.message.includes('Pune RTO Cab / Taxi Fare Dispute Complaint'));
  assert.ok(enCabDraft.message.includes('₹310'));
  assert.ok(enCabDraft.message.includes('₹450'));
  assert.ok(enCabDraft.whatsappUrl.startsWith('https://wa.me/918275330101?text='));
});

test('validateVoicePayload validates transcript-only, audio-only, oversized 413, unsupported MIME 400, and missing input 400', () => {
  assert.ok(ALLOWED_AUDIO_MIME_TYPES.has('audio/webm'));
  assert.ok(ALLOWED_AUDIO_MIME_TYPES.has('audio/pcm'));

  // 1. Valid transcript-only (defaults language to 'en')
  const validTranscript = validateVoicePayload({
    transcript: '  Driver asked 250 rupees for 6.2 km  ',
  });
  assert.equal(validTranscript.ok, true);
  assert.equal(validTranscript.language, 'en');
  assert.equal(validTranscript.bcp47, 'en-IN');
  assert.equal(validTranscript.transcript, 'Driver asked 250 rupees for 6.2 km');
  assert.equal(validTranscript.audioData, null);

  // 2. Valid audio-only with data URL prefix and codec parameter
  const sampleAudioBase64 = Buffer.from('fake-webm-audio-bytes').toString('base64');
  const validAudio = validateVoicePayload({
    language: 'mr',
    audioBase64: `data:audio/webm;codecs=opus;base64,${sampleAudioBase64}`,
    audioMimeType: 'audio/webm;codecs=opus',
    mode: 'auto',
  });
  assert.equal(validAudio.ok, true);
  assert.equal(validAudio.language, 'mr');
  assert.equal(validAudio.bcp47, 'mr-IN');
  assert.equal(validAudio.audioMimeType, 'audio/webm');
  assert.equal(validAudio.audioData, sampleAudioBase64);

  // 3. Oversized audio (> 5 MB) -> 413
  const fiveMbPlusBytes = Math.ceil(((5 * 1024 * 1024 + 1024) * 4) / 3);
  const alignedLength = fiveMbPlusBytes + ((4 - (fiveMbPlusBytes % 4)) % 4);
  const hugeBase64 = 'A'.repeat(alignedLength);
  const oversized = validateVoicePayload({
    language: 'hi',
    audioBase64: hugeBase64,
    audioMimeType: 'audio/wav',
  });
  assert.equal(oversized.ok, false);
  assert.equal(oversized.status, 413);

  // 4. Unsupported audio MIME -> 400
  const badMime = validateVoicePayload({
    language: 'en',
    audioBase64: sampleAudioBase64,
    audioMimeType: 'video/avi',
  });
  assert.equal(badMime.ok, false);
  assert.equal(badMime.status, 400);

  // 5. Missing both transcript and audioBase64 -> 400
  const missingBoth = validateVoicePayload({
    language: 'mr',
    transcript: '   ',
    audioBase64: null,
  });
  assert.equal(missingBoth.ok, false);
  assert.equal(missingBoth.status, 400);

  // 6. Unsupported language -> 400
  const badLang = validateVoicePayload({
    language: 'es',
    transcript: 'Hola',
  });
  assert.equal(badLang.ok, false);
  assert.equal(badLang.status, 400);

  // 7. Transcript over 1200 chars -> 400
  const tooLongTranscript = validateVoicePayload({
    language: 'en',
    transcript: 'x'.repeat(1201),
  });
  assert.equal(tooLongTranscript.ok, false);
  assert.equal(tooLongTranscript.status, 400);
});

test('processVoiceTurn transcribes Marathi audio via Gemini, calls injected assistFn, and redacts raw audio & transcript from logs', async () => {
  const secretAudioBytes = 'RIFF_UNIQUE_RAW_VOICE_AUDIO_PAYLOAD_DO_NOT_LOG_12345';
  const audioBase64 = Buffer.from(secretAudioBytes).toString('base64');
  const marathiTranscript = 'हिंजवडी ते हडपसर ऑटोसाठी ड्रायव्हरने ८५० रुपये मागितले';

  const capturedLogs = [];
  const testLogger = createLogger({
    level: 'DEBUG',
    sink: (_entry, serialized) => capturedLogs.push(serialized),
  });

  let geminiRequestCaptured = null;
  const mockFetch = async (url, init) => {
    geminiRequestCaptured = { url, body: JSON.parse(init.body), headers: init.headers };
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    recognizedText: marathiTranscript,
                    detectedLanguage: 'mr',
                    origin: 'Hinjewadi',
                    destination: 'Hadapsar',
                    distanceKm: 26,
                    asked: 850,
                    meter: null,
                  }),
                },
              ],
            },
          },
        ],
        usageMetadata: {
          promptTokenCount: 110,
          candidatesTokenCount: 42,
          totalTokenCount: 152,
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  let assistFnArgs = null;
  const mockAssistFn = async (args) => {
    assistFnArgs = args;
    const evaluation = evaluateRide({
      distanceKm: args.context.distanceKm,
      asked: args.context.asked,
      rideDateTime: '2026-12-19T15:00',
      zone: 'urban',
    });
    return {
      language: args.language,
      mode: args.mode,
      extractedParams: {
        origin: args.context.origin,
        destination: args.context.destination,
        distanceKm: args.context.distanceKm,
        asked: args.context.asked,
      },
      evaluation,
      toolsInvoked: ['calculate_official_auto_fare'],
    };
  };

  const result = await processVoiceTurn({
    payload: {
      language: 'mr',
      audioBase64,
      audioMimeType: 'audio/webm',
      mode: 'auto',
      context: {},
    },
    apiKey: 'AIzaSyFakeVoiceUnitTestKey1234567890',
    fetchFn: mockFetch,
    assistFn: mockAssistFn,
    logger: testLogger,
  });

  // Verify Gemini audio request contract
  assert.ok(geminiRequestCaptured.url.includes('gemini-3.5-flash-lite:generateContent'));
  assert.equal(geminiRequestCaptured.body.generationConfig.temperature, 0.1);
  assert.equal(geminiRequestCaptured.body.generationConfig.responseMimeType, 'application/json');
  assert.deepEqual(geminiRequestCaptured.body.contents[0].parts[1].inline_data, {
    mime_type: 'audio/webm',
    data: audioBase64,
  });

  // Verify assistFn received transcribed text and extracted spoken trip fields
  assert.equal(assistFnArgs.query, marathiTranscript);
  assert.equal(assistFnArgs.language, 'mr');
  assert.equal(assistFnArgs.context.distanceKm, 26);
  assert.equal(assistFnArgs.context.asked, 850);

  // Verify frozen Section 5.4 response schema
  assert.equal(result.language, 'mr');
  assert.equal(result.bcp47, 'mr-IN');
  assert.equal(result.recognizedText, marathiTranscript);
  assert.ok(result.spokenReply.includes('520'));
  assert.ok(result.spokenReply.includes('572'));
  assert.ok(result.spokenReply.includes('850'));
  assert.equal(result.assistResult.evaluation.tariffFare, 520);
  assert.equal(result.assistResult.evaluation.fairLimit, 572);
  assert.equal(result.assistResult.evaluation.verdictCode, 'overcharge');
  assert.ok(result.assistResult.complaintDraft.whatsappUrl.startsWith('https://wa.me/918275330101?text='));

  // Verify structured telemetry logged voice.transcribe without leaking audio, transcript, or API key
  const allLogsJoined = capturedLogs.join('\n');
  assert.ok(allLogsJoined.includes('"operation":"voice.transcribe"'));
  assert.ok(!allLogsJoined.includes(audioBase64));
  assert.ok(!allLogsJoined.includes(marathiTranscript));
  assert.ok(!allLogsJoined.includes('AIzaSyFakeVoiceUnitTestKey1234567890'));
});

test('processVoiceTurn standalone deterministic fallback evaluates Marathi & Hindi transcripts without GEMINI_API_KEY', async () => {
  assert.equal(normalizeIndicDigits('८५० रुपये आणि २६.५ किमी'), '850 रुपये आणि 26.5 किमी');

  // Standalone Marathi transcript with Devanagari numerals + known Pune corridor
  const mrTurn = await processVoiceTurn({
    payload: {
      language: 'mr',
      transcript: 'हिंजवडी ते हडपसर ऑटोसाठी ड्रायव्हरने ८५० रुपये मागितले',
      mode: 'auto',
      context: { rideDateTime: '2026-12-19T13:00' },
    },
    apiKey: '',
  });

  assert.equal(mrTurn.language, 'mr');
  assert.equal(mrTurn.bcp47, 'mr-IN');
  assert.equal(mrTurn.assistResult.evaluation.tariffFare, 520);
  assert.equal(mrTurn.assistResult.evaluation.fairLimit, 572);
  assert.equal(mrTurn.assistResult.evaluation.verdictCode, 'overcharge');
  assert.deepEqual(mrTurn.assistResult.toolsInvoked, ['deterministic_fallback']);
  assert.ok(mrTurn.assistResult.complaintDraft.message.includes('₹520'));
  assert.ok(mrTurn.assistResult.complaintDraft.whatsappUrl.startsWith('https://wa.me/918275330101?text='));

  // Audio without transcript when GEMINI_API_KEY is missing must throw 503
  await assert.rejects(
    () =>
      processVoiceTurn({
        payload: {
          language: 'hi',
          audioBase64: Buffer.from('short-audio').toString('base64'),
          audioMimeType: 'audio/ogg',
        },
        apiKey: '',
      }),
    (err) => err.statusCode === 503,
  );
});

test('processVoiceTurn integrates seamlessly with dynamic fare-agent module when numeric context is present', async () => {
  const enTurn = await processVoiceTurn({
    payload: {
      language: 'en',
      transcript: 'Driver is asking 250 rupees at 11:30 pm, meter shows 96',
      mode: 'auto',
      context: {
        origin: 'Shivajinagar Metro Station',
        destination: 'Kothrud Stand',
        distanceKm: 6.2,
        asked: 250,
        meter: 96,
        rideDateTime: '2026-12-19T23:30',
        zone: 'urban',
      },
    },
    apiKey: '',
  });

  assert.equal(enTurn.language, 'en');
  assert.equal(enTurn.bcp47, 'en-IN');
  assert.equal(enTurn.assistResult.evaluation.tariffFare, 124);
  assert.equal(enTurn.assistResult.evaluation.fairLimit, 136);
  assert.equal(enTurn.assistResult.evaluation.verdictCode, 'overcharge');
  assert.equal(enTurn.assistResult.evaluation.meter.status, 'unrecalibrated');
  assert.ok(enTurn.spokenReply.includes('₹124'));
  assert.ok(enTurn.spokenReply.includes('₹136'));
  assert.ok(enTurn.spokenReply.includes('28 Feb 2027'));
  assert.ok(
    enTurn.assistResult.complaintDraft.whatsappUrl.startsWith('https://wa.me/918275330101?text='),
  );
});

test('api/voice-session.js enforces POST, status codes, correlation IDs, and sliding-window rate limiting', async () => {
  const limiter = new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 2 });
  const quietLogger = createLogger({ level: 'ERROR', sink: () => {} });
  const handler = createVoiceSessionHandler({
    apiKey: '',
    rateLimiter: limiter,
    logger: quietLogger,
  });

  // 1. Non-POST -> 405
  const getRes = createMockRes();
  await handler(
    createStreamReq({
      method: 'GET',
      headers: { 'x-request-id': 'req-voice-test-001' },
    }),
    getRes,
  );
  assert.equal(getRes.statusCode, 405);
  assert.equal(getRes.headers['x-request-id'], 'req-voice-test-001');

  // 2. Valid transcript POST -> 200
  const okRes = createMockRes();
  await handler(
    createStreamReq({
      method: 'POST',
      headers: { 'x-request-id': 'req-voice-test-002' },
      rawBody: JSON.stringify({
        language: 'hi',
        transcript: '6.2 किमी के लिए ऑटो ड्राइवर ने 250 रुपये मांगे',
        mode: 'auto',
        context: { rideDateTime: '2026-12-19T16:00' },
      }),
    }),
    okRes,
  );
  assert.equal(okRes.statusCode, 200);
  assert.equal(okRes.headers['x-request-id'], 'req-voice-test-002');
  assert.equal(okRes.headers['x-content-type-options'], 'nosniff');
  const body = okRes.json();
  assert.equal(body.language, 'hi');
  assert.equal(body.bcp47, 'hi-IN');
  assert.equal(body.assistResult.evaluation.tariffFare, 124);
  assert.equal(body.assistResult.evaluation.fairLimit, 136);
  assert.equal(body.assistResult.evaluation.verdictCode, 'overcharge');

  // 3. Audio POST without GEMINI_API_KEY -> 503 (consumes 2nd token)
  const noKeyRes = createMockRes();
  await handler(
    createStreamReq({
      method: 'POST',
      rawBody: JSON.stringify({
        language: 'en',
        audioBase64: Buffer.from('abc').toString('base64'),
        audioMimeType: 'audio/webm',
      }),
    }),
    noKeyRes,
  );
  assert.equal(noKeyRes.statusCode, 503);

  // 4. Third POST from same IP -> 429 rate limited
  const rateRes = createMockRes();
  await handler(
    createStreamReq({
      method: 'POST',
      rawBody: JSON.stringify({
        language: 'en',
        transcript: '6.2 km asked 170 rupees',
      }),
    }),
    rateRes,
  );
  assert.equal(rateRes.statusCode, 429);
  assert.ok(Number(rateRes.headers['retry-after']) >= 1);
  assert.equal(rateRes.headers['x-ratelimit-remaining'], '0');
});

test('public/js/voice-client.js supports SpeechRecognition, automatic MediaRecorder fallback, and speechSynthesis', async (tContext) => {
  const prevSpeechRecognition = globalThis.SpeechRecognition;
  const prevMediaRecorder = globalThis.MediaRecorder;
  const prevSpeechSynthesis = globalThis.speechSynthesis;
  const prevUtterance = globalThis.SpeechSynthesisUtterance;
  const prevNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  tContext.after(() => {
    globalThis.SpeechRecognition = prevSpeechRecognition;
    globalThis.MediaRecorder = prevMediaRecorder;
    globalThis.speechSynthesis = prevSpeechSynthesis;
    globalThis.SpeechSynthesisUtterance = prevUtterance;
    if (prevNavigatorDesc) {
      Object.defineProperty(globalThis, 'navigator', prevNavigatorDesc);
    }
  });

  // Mock SpeechSynthesis + Utterance
  const spokenUtterances = [];
  globalThis.SpeechSynthesisUtterance = class MockUtterance {
    constructor(text) {
      this.text = text;
      this.lang = '';
      this.voice = null;
      this.onend = null;
      this.onerror = null;
    }
  };
  globalThis.speechSynthesis = {
    canceled: 0,
    getVoices() {
      return [
        { name: 'Google English India', lang: 'en-IN' },
        { name: 'Google मराठी', lang: 'mr-IN' },
      ];
    },
    cancel() {
      this.canceled += 1;
    },
    speak(utterance) {
      spokenUtterances.push(utterance);
      if (typeof utterance.onend === 'function') utterance.onend();
    },
  };

  // Part A: SpeechRecognition available -> sends transcript JSON
  let recognitionInstance = null;
  globalThis.SpeechRecognition = class MockSpeechRecognition {
    constructor() {
      this.lang = '';
      recognitionInstance = this;
    }
    start() {}
    stop() {
      if (this.onresult) {
        this.onresult({
          resultIndex: 0,
          results: [
            Object.assign([{ transcript: 'शिवाजीनगर ते कोथरूड २५० रुपये मागितले' }], {
              isFinal: true,
            }),
          ],
        });
      }
      if (this.onend) {
        this.onend();
      }
    }
  };

  const postedBodies = [];
  const voiceResults = [];
  const states = [];

  const controllerA = createVoiceController({
    getLanguage: () => 'mr',
    getMode: () => 'auto',
    getContext: () => ({ distanceKm: 6.2 }),
    onStateChange: (s) => states.push(s),
    onVoiceResult: (r) => voiceResults.push(r),
    fetchFn: async (_url, init) => {
      const parsed = JSON.parse(init.body);
      postedBodies.push(parsed);
      return new Response(
        JSON.stringify({
          language: 'mr',
          bcp47: 'mr-IN',
          recognizedText: parsed.transcript,
          spokenReply: 'अधिकृत पुणे आरटीओ भाडे १२४ रुपये आहे. २५० रुपये ही जादा मागणी आहे.',
          assistResult: { evaluation: { tariffFare: 124, fairLimit: 136, verdictCode: 'overcharge' } },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    },
  });

  assert.equal(controllerA.isSupported(), true);
  await controllerA.startListening();
  assert.equal(recognitionInstance.lang, 'mr-IN');
  controllerA.stopListening();

  // Wait microtask tick for async onend submission
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(postedBodies.length, 1);
  assert.equal(postedBodies[0].language, 'mr');
  assert.equal(postedBodies[0].transcript, 'शिवाजीनगर ते कोथरूड २५० रुपये मागितले');
  assert.equal(postedBodies[0].audioBase64, null);
  assert.equal(voiceResults.length, 1);
  assert.equal(spokenUtterances.length, 1);
  assert.equal(spokenUtterances[0].lang, 'mr-IN');
  assert.equal(spokenUtterances[0].voice.lang, 'mr-IN');
  assert.ok(states.includes('listening'));
  assert.ok(states.includes('processing'));

  // Part B: SpeechRecognition unavailable -> automatic MediaRecorder fallback
  globalThis.SpeechRecognition = undefined;
  let trackStopped = false;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      mediaDevices: {
        async getUserMedia() {
          return {
            getTracks() {
              return [
                {
                  stop() {
                    trackStopped = true;
                  },
                },
              ];
            },
          };
        },
      },
    },
  });

  globalThis.MediaRecorder = class MockMediaRecorder {
    static isTypeSupported(mime) {
      return mime === 'audio/webm;codecs=opus';
    }
    constructor(_stream, opts = {}) {
      this.mimeType = opts.mimeType || 'audio/webm';
      this.state = 'inactive';
    }
    start() {
      this.state = 'recording';
    }
    stop() {
      this.state = 'inactive';
      if (this.ondataavailable) {
        this.ondataavailable({
          data: new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'audio/webm' }),
        });
      }
      if (this.onstop) {
        this.onstop();
      }
    }
  };

  const fallbackBodies = [];
  const controllerB = createVoiceController({
    getLanguage: () => 'hi',
    getMode: () => 'auto',
    getContext: () => ({}),
    fetchFn: async (_url, init) => {
      const parsed = JSON.parse(init.body);
      fallbackBodies.push(parsed);
      return new Response(
        JSON.stringify({
          language: 'hi',
          bcp47: 'hi-IN',
          recognizedText: 'ऑटो किराया जांचें',
          spokenReply: 'आधिकारिक किराया १२४ रुपये है।',
          assistResult: { evaluation: { tariffFare: 124, fairLimit: 136, verdictCode: 'within_tariff' } },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    },
  });

  assert.equal(controllerB.isSupported(), true);
  await controllerB.startListening();
  controllerB.stopListening();
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(trackStopped, true);
  assert.equal(fallbackBodies.length, 1);
  assert.equal(fallbackBodies[0].language, 'hi');
  assert.equal(fallbackBodies[0].transcript, null);
  assert.equal(fallbackBodies[0].audioMimeType, 'audio/webm');
  assert.equal(fallbackBodies[0].audioBase64, Buffer.from([1, 2, 3, 4]).toString('base64'));
});
