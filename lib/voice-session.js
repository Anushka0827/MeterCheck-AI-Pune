/**
 * @file lib/voice-session.js
 * @description Server-side voice turn & multilingual session processor for MeterCheck AI (`POST /api/agent/voice-session`).
 * Transcribes short passenger audio clips via Gemini (`gemini-2.5-flash`) strictly in memory,
 * delegates to the fare dispute investigator (or deterministic standalone fallback),
 * and produces a concise 2-sentence localized `spokenReply` in English (`en`), Marathi (`mr`), or Hindi (`hi`).
 */

import { defaultAppConfig, SUPPORTED_LANGUAGES } from '../config/app-config.js';
import { fetchWithReliability } from './fetch-with-retry.js';
import { defaultLogger, startTimer } from './logger.js';
import { DEFAULT_TARIFF_CONFIG, evaluateRide } from '../public/js/tariff-engine.js';
import { BCP47_MAP, buildMultilingualComplaint, normalizeLanguage } from '../public/js/i18n.js';

export const ALLOWED_AUDIO_MIME_TYPES = new Set([
  'audio/webm',
  'audio/wav',
  'audio/x-wav',
  'audio/mp4',
  'audio/m4a',
  'audio/ogg',
  'audio/mpeg',
  'audio/mp3',
  'audio/pcm',
]);

export const MAX_AUDIO_BYTES = defaultAppConfig.limits.maxImageBytes; // 5 MB
export const MAX_TRANSCRIPT_CHARS = 1200;

const SUPPORTED_MODES = new Set(['auto', 'cab']);

const VOICE_TRANSCRIBE_PROMPT = [
  'You are transcribing a Pune / Pimpri-Chinchwad passenger voice clip about an auto-rickshaw or cab fare dispute.',
  'Supported languages are English ("en"), Marathi ("mr", Devanagari script), and Hindi ("hi", Devanagari script).',
  'Transcribe the spoken words faithfully into recognizedText without inventing details.',
  'If the passenger explicitly mentions trip details (origin, destination, distanceKm, asked fare in Rupees, meter reading in Rupees, upfrontAppFare, or extra AC surcharge demand), extract them; otherwise set missing fields to null.',
  'NEVER perform fare calculations or guess unmentioned numbers.',
  'Return strict JSON matching the schema.',
].join(' ');

const DEVANAGARI_DIGITS = '०१२३४५६७८९';

/**
 * Convert Devanagari numerals (`०`–`९`) to ASCII digits (`0`–`9`) for deterministic parsing.
 * @param {string} input
 * @returns {string}
 */
export function normalizeIndicDigits(input) {
  if (typeof input !== 'string' || input.length === 0) return '';
  return input.replace(/[०-९]/g, (ch) => {
    const idx = DEVANAGARI_DIGITS.indexOf(ch);
    return idx >= 0 ? String(idx) : ch;
  });
}

function normalizeAudioMimeType(rawMime) {
  if (typeof rawMime !== 'string') return '';
  return rawMime.split(';')[0].trim().toLowerCase();
}

/**
 * Validate incoming `POST /api/agent/voice-session` request payload per `Design.md` Section 5.4.
 *
 * @param {Record<string, unknown>} payload
 */
export function validateVoicePayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, status: 400, error: 'Request body must be a JSON object.' };
  }

  const languageProvided =
    payload.language !== undefined && payload.language !== null && payload.language !== '';
  let language = 'en';
  if (languageProvided) {
    if (typeof payload.language !== 'string') {
      return { ok: false, status: 400, error: 'Unsupported language. Use "en", "mr", or "hi".' };
    }
    const candidateLang = payload.language.trim().toLowerCase();
    if (!SUPPORTED_LANGUAGES.includes(candidateLang)) {
      return { ok: false, status: 400, error: 'Unsupported language. Use "en", "mr", or "hi".' };
    }
    language = candidateLang;
  }

  let mode = 'auto';
  if (payload.mode !== undefined && payload.mode !== null && payload.mode !== '') {
    if (typeof payload.mode !== 'string' || !SUPPORTED_MODES.has(payload.mode.trim().toLowerCase())) {
      return { ok: false, status: 400, error: 'Invalid mode. Expected "auto" or "cab".' };
    }
    mode = payload.mode.trim().toLowerCase();
  }

  let context = {};
  if (payload.context !== undefined && payload.context !== null) {
    if (typeof payload.context !== 'object' || Array.isArray(payload.context)) {
      return { ok: false, status: 400, error: 'Field "context" must be a JSON object.' };
    }
    context = payload.context;
  }

  let cleanTranscript = null;
  if (payload.transcript !== undefined && payload.transcript !== null) {
    if (typeof payload.transcript !== 'string') {
      return { ok: false, status: 400, error: 'Field "transcript" must be a string.' };
    }
    const trimmed = payload.transcript.trim();
    if (trimmed.length > MAX_TRANSCRIPT_CHARS) {
      return {
        ok: false,
        status: 400,
        error: `Transcript exceeds the ${MAX_TRANSCRIPT_CHARS}-character limit.`,
      };
    }
    if (trimmed.length > 0) {
      cleanTranscript = trimmed;
    }
  }

  let audioData = null;
  let audioMimeType = null;
  if (payload.audioBase64 !== undefined && payload.audioBase64 !== null && payload.audioBase64 !== '') {
    if (typeof payload.audioBase64 !== 'string') {
      return { ok: false, status: 400, error: 'Field "audioBase64" must be a base64 string.' };
    }

    const rawAudio = payload.audioBase64.trim();
    if (rawAudio.length > 0) {
      const dataUrlMatch = rawAudio.match(/^data:([^;]+)(?:;[^,]*)?;base64,/i);
      const explicitMime =
        payload.audioMimeType !== undefined && payload.audioMimeType !== null && payload.audioMimeType !== ''
          ? normalizeAudioMimeType(String(payload.audioMimeType))
          : '';
      const inferredMime = dataUrlMatch ? normalizeAudioMimeType(dataUrlMatch[1]) : '';
      const chosenMime = explicitMime || inferredMime;

      if (!chosenMime || !ALLOWED_AUDIO_MIME_TYPES.has(chosenMime)) {
        return {
          ok: false,
          status: 400,
          error:
            'Unsupported or missing audioMimeType. Allowed formats: audio/webm, audio/wav, audio/mp4, audio/ogg, audio/mpeg, audio/pcm.',
        };
      }

      const stripped = rawAudio.replace(/^data:[^,]+;base64,/i, '').replace(/\s+/g, '');
      if (!stripped || !/^[A-Za-z0-9+/]+={0,2}$/.test(stripped)) {
        return { ok: false, status: 400, error: 'Invalid base64 audio encoding.' };
      }

      const paddingBytes = stripped.endsWith('==') ? 2 : stripped.endsWith('=') ? 1 : 0;
      const estimatedBytes = Math.max(0, Math.floor((stripped.length * 3) / 4) - paddingBytes);
      if (estimatedBytes > MAX_AUDIO_BYTES) {
        return {
          ok: false,
          status: 413,
          error: 'Audio clip exceeds the 5 MB limit. Please record a shorter message.',
        };
      }

      audioData = stripped;
      audioMimeType = chosenMime;
    }
  }

  if (!cleanTranscript && !audioData) {
    return {
      ok: false,
      status: 400,
      error: 'Provide either a non-empty transcript or a valid audioBase64 clip.',
    };
  }

  return {
    ok: true,
    language,
    languageExplicit: languageProvided,
    bcp47: BCP47_MAP[language],
    mode,
    transcript: cleanTranscript,
    audioData,
    audioMimeType,
    context,
  };
}

/**
 * Call Gemini (`gemini-2.5-flash`) with `inline_data` audio to transcribe speech and extract optional trip fields.
 */
async function transcribeAudioWithGemini({
  audioData,
  audioMimeType,
  languageHint,
  mode,
  apiKey,
  model = defaultAppConfig.gemini.ocrModel,
  fetchFn = fetch,
  timeoutMs = defaultAppConfig.timeouts.geminiVoiceMs,
  maxRetries = defaultAppConfig.retries.maxRetries,
  baseDelayMs = defaultAppConfig.retries.baseDelayMs,
  logger = defaultLogger,
}) {
  if (!apiKey) {
    const err = new Error('Server GEMINI_API_KEY is not configured.');
    err.statusCode = 503;
    throw err;
  }

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model,
  )}:generateContent`;

  const promptWithHints = `${VOICE_TRANSCRIBE_PROMPT} Preferred language hint: "${languageHint}". Ride mode: "${mode}".`;
  const elapsed = startTimer();
  let response;

  try {
    response = await fetchWithReliability(
      endpoint,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify({
          contents: [
            {
              role: 'user',
              parts: [
                { text: promptWithHints },
                {
                  inline_data: {
                    mime_type: audioMimeType,
                    data: audioData,
                  },
                },
              ],
            },
          ],
          generationConfig: {
            temperature: 0.1,
            responseMimeType: 'application/json',
            responseSchema: {
              type: 'OBJECT',
              properties: {
                recognizedText: { type: 'STRING' },
                detectedLanguage: { type: 'STRING', enum: ['en', 'mr', 'hi'] },
                origin: { type: 'STRING', nullable: true },
                destination: { type: 'STRING', nullable: true },
                distanceKm: { type: 'NUMBER', nullable: true },
                asked: { type: 'NUMBER', nullable: true },
                meter: { type: 'NUMBER', nullable: true },
                upfrontAppFare: { type: 'NUMBER', nullable: true },
                acSurchargeDemanded: { type: 'BOOLEAN', nullable: true },
              },
              required: ['recognizedText', 'detectedLanguage'],
            },
          },
        }),
      },
      {
        fetchFn,
        timeoutMs,
        maxRetries,
        baseDelayMs,
      },
    );
  } catch (err) {
    logger.logGeminiCall({
      operation: 'voice.transcribe',
      model,
      durationMs: elapsed(),
      statusCode: err.statusCode || 502,
      error: err,
    });
    throw err;
  }

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    const err = new Error(
      `Gemini voice transcription failed (${response.status}): ${errText.slice(0, 160) || response.statusText}`,
    );
    err.statusCode = response.status === 429 ? 429 : 502;
    logger.logGeminiCall({
      operation: 'voice.transcribe',
      model,
      durationMs: elapsed(),
      statusCode: response.status,
      retryCount: response.retryCount || 0,
      error: err,
    });
    throw err;
  }

  const rawPayload = await response.json();
  const usageMetadata = rawPayload?.usageMetadata || null;
  const textPart = rawPayload?.candidates?.[0]?.content?.parts?.[0]?.text;

  if (typeof textPart !== 'string' || textPart.trim().length === 0) {
    const err = new Error('Voice transcription returned an empty response from Gemini.');
    err.statusCode = 502;
    logger.logGeminiCall({
      operation: 'voice.transcribe',
      model,
      durationMs: elapsed(),
      statusCode: 502,
      retryCount: response.retryCount || 0,
      usageMetadata,
      error: err,
    });
    throw err;
  }

  let parsed;
  try {
    parsed = JSON.parse(textPart);
  } catch (parseErr) {
    const err = new Error('Voice transcription JSON could not be parsed.');
    err.statusCode = 502;
    logger.logGeminiCall({
      operation: 'voice.transcribe',
      model,
      durationMs: elapsed(),
      statusCode: 502,
      retryCount: response.retryCount || 0,
      usageMetadata,
      error: parseErr,
    });
    throw err;
  }

  logger.logGeminiCall({
    operation: 'voice.transcribe',
    model,
    durationMs: elapsed(),
    statusCode: 200,
    retryCount: response.retryCount || 0,
    usageMetadata,
  });

  const recognizedText =
    typeof parsed?.recognizedText === 'string' ? parsed.recognizedText.trim().slice(0, MAX_TRANSCRIPT_CHARS) : '';

  if (!recognizedText) {
    const err = new Error(
      'Could not hear clear speech in the audio clip. Please try speaking again or type your query.',
    );
    err.statusCode = 400;
    throw err;
  }

  const detectedLanguage = SUPPORTED_LANGUAGES.includes(parsed?.detectedLanguage)
    ? parsed.detectedLanguage
    : languageHint;

  const extractedFields = {};
  if (typeof parsed.origin === 'string' && parsed.origin.trim()) {
    extractedFields.origin = parsed.origin.trim();
  }
  if (typeof parsed.destination === 'string' && parsed.destination.trim()) {
    extractedFields.destination = parsed.destination.trim();
  }
  if (typeof parsed.distanceKm === 'number' && Number.isFinite(parsed.distanceKm) && parsed.distanceKm > 0) {
    extractedFields.distanceKm = parsed.distanceKm;
  }
  if (typeof parsed.asked === 'number' && Number.isFinite(parsed.asked) && parsed.asked >= 0) {
    extractedFields.asked = parsed.asked;
  }
  if (typeof parsed.meter === 'number' && Number.isFinite(parsed.meter) && parsed.meter >= 0) {
    extractedFields.meter = parsed.meter;
  }
  if (
    typeof parsed.upfrontAppFare === 'number' &&
    Number.isFinite(parsed.upfrontAppFare) &&
    parsed.upfrontAppFare >= 0
  ) {
    extractedFields.upfrontAppFare = parsed.upfrontAppFare;
  }
  if (typeof parsed.acSurchargeDemanded === 'boolean') {
    extractedFields.acSurchargeDemanded = parsed.acSurchargeDemanded;
  }

  return {
    recognizedText,
    detectedLanguage,
    extractedFields,
  };
}

const KNOWN_PUNE_PLACES = Object.freeze([
  {
    canonical: 'Hinjewadi',
    lat: 18.5913,
    lng: 73.7389,
    patterns: [/hinjewadi/i, /hinjawadi/i, /हिंजवडी/, /हिंजेवाडी/],
  },
  {
    canonical: 'Hadapsar',
    lat: 18.5089,
    lng: 73.9259,
    patterns: [/hadapsar/i, /हडपसर/],
  },
  {
    canonical: 'Shivajinagar',
    lat: 18.5314,
    lng: 73.8446,
    patterns: [/shivajinagar/i, /shivaji\s*nagar/i, /शिवाजीनगर/, /शिवाजी नगर/],
  },
  {
    canonical: 'Kothrud',
    lat: 18.5074,
    lng: 73.8077,
    patterns: [/kothrud/i, /कोथरूड/, /कोथरुड/],
  },
  {
    canonical: 'Pune Railway Station',
    lat: 18.5289,
    lng: 73.8744,
    patterns: [/pune\s*(?:railway\s*)?station/i, /पुणे\s*स्टेशन/, /पुणे\s*रेल्वे\s*स्टेशन/],
  },
  {
    canonical: 'Swargate',
    lat: 18.5018,
    lng: 73.8636,
    patterns: [/swargate/i, /स्वारगेट/],
  },
  {
    canonical: 'Pune Airport',
    lat: 18.5821,
    lng: 73.9197,
    patterns: [/airport/i, /lohegaon/i, /विमानतळ/, /एयरपोर्ट/, /लोहगाव/],
  },
  {
    canonical: 'Viman Nagar',
    lat: 18.5679,
    lng: 73.9143,
    patterns: [/viman\s*nagar/i, /विमान\s*नगर/, /विमाननगर/],
  },
  {
    canonical: 'Kharadi',
    lat: 18.5515,
    lng: 73.9498,
    patterns: [/kharadi/i, /खराडी/],
  },
  {
    canonical: 'Wakad',
    lat: 18.5987,
    lng: 73.7604,
    patterns: [/wakad/i, /वाकड/],
  },
  {
    canonical: 'Baner',
    lat: 18.559,
    lng: 73.7868,
    patterns: [/baner/i, /बाणेर/, /बानेर/],
  },
  {
    canonical: 'Katraj',
    lat: 18.4529,
    lng: 73.8652,
    patterns: [/katraj/i, /कात्रज/],
  },
  {
    canonical: 'Magarpatta',
    lat: 18.5158,
    lng: 73.9272,
    patterns: [/magarpatta/i, /मगरपट्टा/],
  },
  {
    canonical: 'Bhosari',
    lat: 18.6298,
    lng: 73.8477,
    patterns: [/bhosari/i, /pcmc/i, /भोसरी/, /पिंपरी/],
  },
]);

const KNOWN_CORRIDOR_KM = Object.freeze({
  'Hinjewadi->Hadapsar': 26,
  'Hadapsar->Hinjewadi': 26,
  'Shivajinagar->Kothrud': 6.2,
  'Kothrud->Shivajinagar': 6.2,
  'Pune Railway Station->Hinjewadi': 18.5,
  'Hinjewadi->Pune Railway Station': 18.5,
  'Swargate->Pune Airport': 13.4,
  'Pune Airport->Swargate': 13.4,
});

function estimatePlacePairKm(originName, destName) {
  if (!originName || !destName) return null;
  const findPlace = (label) =>
    KNOWN_PUNE_PLACES.find(
      (p) =>
        p.canonical.toLowerCase() === String(label).toLowerCase() ||
        p.patterns.some((re) => re.test(String(label))),
    );

  const from = findPlace(originName);
  const to = findPlace(destName);
  if (!from || !to || from.canonical === to.canonical) return null;

  const corridorKey = `${from.canonical}->${to.canonical}`;
  if (KNOWN_CORRIDOR_KM[corridorKey]) {
    return KNOWN_CORRIDOR_KM[corridorKey];
  }

  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(to.lat - from.lat);
  const dLng = toRad(to.lng - from.lng);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(from.lat)) * Math.cos(toRad(to.lat)) * Math.sin(dLng / 2) ** 2;
  const straightKm = 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.max(1, Math.round(straightKm * 1.26 * 10) / 10);
}

/**
 * Extract spoken trip numbers and Pune place names deterministically from English/Marathi/Hindi text.
 * @param {string} rawText
 * @param {Record<string, unknown>} context
 */
function parseSpokenTripParams(rawText, context = {}) {
  const normalizedText = normalizeIndicDigits(rawText || '');

  let distanceKm =
    context.distanceKm !== undefined && context.distanceKm !== null && context.distanceKm !== ''
      ? Number(context.distanceKm)
      : null;
  if (!Number.isFinite(distanceKm) || distanceKm <= 0) {
    const kmMatch = normalizedText.match(
      /(\d+(?:\.\d+)?)\s*(?:km\b|kms\b|kilometer|kilometre|किमी|किलोमीटर)/i,
    );
    distanceKm = kmMatch ? Number(kmMatch[1]) : null;
  }

  let meter =
    context.meter !== undefined && context.meter !== null && context.meter !== ''
      ? Number(context.meter)
      : null;
  if (!Number.isFinite(meter) || meter < 0) {
    const meterMatch = normalizedText.match(
      /(?:meter|मीटर)\s*(?:shows|reading|is|वर|दिखा रहा है|दाखवत आहे|:)?\s*₹?\s*(\d+(?:\.\d+)?)/i,
    );
    meter = meterMatch ? Number(meterMatch[1]) : null;
  }

  let upfrontAppFare =
    context.upfrontAppFare !== undefined &&
    context.upfrontAppFare !== null &&
    context.upfrontAppFare !== ''
      ? Number(context.upfrontAppFare)
      : null;
  if (!Number.isFinite(upfrontAppFare) || upfrontAppFare < 0) {
    const appMatch = normalizedText.match(
      /(?:app\s*fare|booked\s*fare|upfront\s*fare|ॲप\s*भाडे|बुकिंग\s*भाडे|ऐप\s*किराया)\s*(?:is|was|:)?\s*₹?\s*(\d+(?:\.\d+)?)/i,
    );
    upfrontAppFare = appMatch ? Number(appMatch[1]) : null;
  }

  let asked =
    context.asked !== undefined && context.asked !== null && context.asked !== ''
      ? Number(context.asked)
      : null;
  if (!Number.isFinite(asked) || asked < 0) {
    const askedPatterns = [
      /(?:asking|asked|demanded|demanding|quoted)\s*₹?\s*(\d+(?:\.\d+)?)/i,
      /(\d+(?:\.\d+)?)\s*(?:rupees|rs\.?|रुपये|रुपए|रु\.?)\s*(?:मागितले|मागत|मांगे|मांग)/i,
      /₹\s*(\d+(?:\.\d+)?)/,
      /(\d+(?:\.\d+)?)\s*(?:rupees|rs\.?|inr|रुपये|रुपए|रु\.?)/i,
    ];
    for (const pattern of askedPatterns) {
      const m = normalizedText.match(pattern);
      if (m) {
        const candidate = Number(m[1]);
        if (Number.isFinite(candidate) && candidate >= 0 && candidate !== meter) {
          asked = candidate;
          break;
        }
      }
    }
  }

  let origin = typeof context.origin === 'string' && context.origin.trim() ? context.origin.trim() : '';
  let destination =
    typeof context.destination === 'string' && context.destination.trim()
      ? context.destination.trim()
      : '';

  if (!origin || !destination) {
    const matchedPlaces = [];
    for (const place of KNOWN_PUNE_PLACES) {
      for (const re of place.patterns) {
        const match = normalizedText.match(re);
        if (match && typeof match.index === 'number') {
          matchedPlaces.push({ canonical: place.canonical, index: match.index });
          break;
        }
      }
    }
    matchedPlaces.sort((a, b) => a.index - b.index);
    if (!origin && matchedPlaces[0]) origin = matchedPlaces[0].canonical;
    if (!destination && matchedPlaces[1]) destination = matchedPlaces[1].canonical;
  }

  if ((!distanceKm || distanceKm <= 0) && origin && destination) {
    distanceKm = estimatePlacePairKm(origin, destination);
  }

  const acSurchargeDemanded =
    typeof context.acSurchargeDemanded === 'boolean'
      ? context.acSurchargeDemanded
      : /\b(?:ac\s*(?:charge|extra|surcharge)|एसी\s*(?:चे|चा|साठी)?\s*(?:वेगळे|जादा|एक्स्ट्रा|अतिरिक्त))/i.test(
          normalizedText,
        );

  const zone = context.zone === 'rural' ? 'rural' : 'urban';
  const bags = Math.max(0, Math.floor(Number(context.bags || 0)));
  const rideDateTime = typeof context.rideDateTime === 'string' ? context.rideDateTime : '';
  const vehicleNumber = typeof context.vehicleNumber === 'string' ? context.vehicleNumber.trim() : '';

  return {
    origin,
    destination,
    distanceKm: Number.isFinite(distanceKm) && distanceKm > 0 ? distanceKm : null,
    asked: Number.isFinite(asked) && asked >= 0 ? asked : null,
    meter: Number.isFinite(meter) && meter >= 0 ? meter : null,
    upfrontAppFare: Number.isFinite(upfrontAppFare) && upfrontAppFare >= 0 ? upfrontAppFare : null,
    acSurchargeDemanded,
    zone,
    bags,
    rideDateTime,
    vehicleNumber,
  };
}

/**
 * Built-in deterministic evaluation fallback using `evaluateRide` + `buildMultilingualComplaint`
 * so `lib/voice-session.js` operates standalone before Worker A is merged or when offline.
 */
function runStandaloneDeterministicAssist({ recognizedText, language, mode, context }) {
  const lang = normalizeLanguage(language);
  const extracted = parseSpokenTripParams(recognizedText, context);
  const routeLabel =
    extracted.origin && extracted.destination ? `${extracted.origin} → ${extracted.destination}` : '';

  if (mode === 'cab') {
    const referenceFare = extracted.upfrontAppFare;
    const asked = extracted.asked;

    if (referenceFare !== null && asked !== null) {
      const fairLimit = referenceFare;
      const overFairLimit = Math.max(0, Math.round(asked - fairLimit));
      const verdictCode =
        overFairLimit > 0 || extracted.acSurchargeDemanded ? 'overcharge' : 'within_tariff';
      const verdictLabel = verdictCode === 'overcharge' ? 'Overcharge' : 'Within booked fare';
      const evaluation = {
        distanceKm: extracted.distanceKm,
        tariffFare: referenceFare,
        upfrontAppFare: referenceFare,
        fairLimit,
        asked,
        verdictCode,
        verdictLabel,
        verdictTone: verdictCode === 'overcharge' ? 'red' : 'green',
        overFairLimit,
        overTariff: asked - referenceFare,
        acSurchargeDemanded: extracted.acSurchargeDemanded,
        meter: { provided: false, meter: null, calibrated: null, flags: [], status: 'not_applicable' },
      };

      const complaintDraft = buildMultilingualComplaint(
        {
          evaluation,
          mode: 'cab',
          language: lang,
          vehicleNumber: extracted.vehicleNumber,
          route: routeLabel,
          rideDateTime: extracted.rideDateTime,
        },
        DEFAULT_TARIFF_CONFIG,
      );

      const summary =
        lang === 'mr'
          ? `ॲपवरील बुकिंग भाडे ₹${referenceFare} आहे आणि चालकाने ₹${asked} मागितले आहेत.`
          : lang === 'hi'
            ? `ऐप में बुकिंग किराया ₹${referenceFare} है और ड्राइवर ने ₹${asked} मांगे हैं।`
            : `Booked upfront app fare is ₹${referenceFare} versus ₹${asked} demanded by the driver.`;

      return {
        language: lang,
        mode: 'cab',
        summary,
        extractedParams: extracted,
        evaluation,
        discrepancy: {
          classification:
            verdictCode === 'overcharge' ? 'cab_off_app_or_surcharge_demand' : 'aligned_with_app_fare',
          confidence: 'high',
          uncertaintyNote:
            'Consumer-protection comparison against booked upfront app fare (not auto meter tariff law).',
        },
        citations: [
          {
            title: 'App-Based Cab Consumer Guidance (Pune & PCMC)',
            detail:
              'Passengers should pay the upfront invoice shown in the booking app; unauthorized cash or AC surcharges can be reported.',
          },
        ],
        recommendedActions: [
          'Pay via the official app invoice and keep a screenshot of the upfront fare.',
          'If coerced into paying extra off-app or AC charges, report the vehicle plate via WhatsApp to Pune RTO (8275330101).',
        ],
        complaintDraft,
        toolsInvoked: ['deterministic_fallback'],
      };
    }
  }

  if (extracted.distanceKm !== null && extracted.asked !== null) {
    const evaluation = evaluateRide(
      {
        distanceKm: extracted.distanceKm,
        asked: extracted.asked,
        rideDateTime: extracted.rideDateTime || undefined,
        zone: extracted.zone,
        bags: extracted.bags,
        meter: extracted.meter,
      },
      DEFAULT_TARIFF_CONFIG,
    );

    const complaintDraft = buildMultilingualComplaint(
      {
        evaluation,
        mode: 'auto',
        language: lang,
        vehicleNumber: extracted.vehicleNumber,
        route: routeLabel,
        rideDateTime: extracted.rideDateTime,
      },
      DEFAULT_TARIFF_CONFIG,
    );

    const summary =
      lang === 'mr'
        ? `${evaluation.distanceKm} किमी प्रवासासाठी अधिकृत पुणे आरटीओ भाडे ₹${evaluation.tariffFare} आहे (₹${evaluation.fairLimit} पर्यंत योग्य).`
        : lang === 'hi'
          ? `${evaluation.distanceKm} किमी यात्रा के लिए आधिकारिक पुणे आरटीओ किराया ₹${evaluation.tariffFare} है (₹${evaluation.fairLimit} तक उचित)।`
          : `For ${evaluation.distanceKm} km, the official Pune RTO tariff is ₹${evaluation.tariffFare} (fair up to ₹${evaluation.fairLimit}).`;

    return {
      language: lang,
      mode: 'auto',
      summary,
      extractedParams: extracted,
      evaluation,
      discrepancy: {
        classification:
          evaluation.meter?.status === 'unrecalibrated' && evaluation.verdictCode === 'overcharge'
            ? 'overcharge_unrecalibrated_meter'
            : evaluation.verdictCode,
        confidence: 'high',
        uncertaintyNote: '+10% fair route margin applied over estimated driving distance.',
      },
      citations: [
        {
          title: 'Pune & PCMC RTO Auto Tariff (Effective 1 Sep 2026)',
          detail:
            '₹30 minimum for first 1.5 km + ₹20/km thereafter; urban night +25% (00:00–05:00), rural night +40% (23:00–05:00).',
        },
      ],
      recommendedActions:
        evaluation.verdictCode === 'overcharge'
          ? [
              `Offer up to the official Pune RTO tariff (₹${evaluation.tariffFare}, fair up to ₹${evaluation.fairLimit}).`,
              'If the driver insists on overcharging, photograph the number plate safely and submit the Pune RTO WhatsApp complaint.',
            ]
          : ['The quoted fare aligns with the 1 Sep 2026 Pune RTO tariff guidelines.'],
      complaintDraft,
      toolsInvoked: ['deterministic_fallback'],
    };
  }

  const missingSummary =
    lang === 'mr'
      ? 'अचूक पुणे आरटीओ भाडे मोजण्यासाठी कृपया अंतर (किंवा पिकअप आणि ड्रॉप ठिकाण) आणि ड्रायव्हरने मागितलेले भाडे सांगा.'
      : lang === 'hi'
        ? 'सटीक पुणे आरटीओ किराया जांचने के लिए कृपया दूरी (या पिकअप और ड्रॉप स्थान) और ड्राइवर द्वारा मांगा गया किराया बताएं।'
        : 'Please share the route distance (or pickup and drop locations) along with the fare amount asked by the driver so I can check the official Pune RTO tariff.';

  return {
    language: lang,
    mode,
    summary: missingSummary,
    extractedParams: extracted,
    evaluation: null,
    discrepancy: {
      classification: 'needs_trip_details',
      confidence: 'low',
      uncertaintyNote: 'Both trip distance/route and amount asked are required for deterministic fare calculation.',
    },
    citations: [],
    recommendedActions: [],
    complaintDraft: null,
    toolsInvoked: ['deterministic_fallback'],
  };
}

/**
 * Generate a natural, concise 2-sentence `spokenReply` in `'en'`, `'mr'`, or `'hi'`
 * strictly grounded in deterministic `assistResult.evaluation` figures.
 *
 * @param {object} params
 * @param {'en' | 'mr' | 'hi' | string} params.language
 * @param {'auto' | 'cab' | string} [params.mode='auto']
 * @param {Record<string, any>} params.assistResult
 * @returns {string}
 */
export function buildSpokenReply({ language = 'en', mode = 'auto', assistResult }) {
  const lang = normalizeLanguage(language);
  const evaluation = assistResult?.evaluation;
  const extracted = assistResult?.extractedParams || {};
  const effectiveMode = assistResult?.mode || mode || 'auto';

  if (!evaluation || typeof evaluation !== 'object') {
    if (lang === 'mr') {
      return 'कृपया प्रवासाचे अंतर किंवा पिकअप-ड्रॉप ठिकाण आणि चालकाने मागितलेली रक्कम सांगा. त्यानंतर मी अधिकृत पुणे आरटीओ भाडे लगेच तपासेन.';
    }
    if (lang === 'hi') {
      return 'कृपया यात्रा की दूरी या पिकअप-ड्रॉप स्थान और ड्राइवर द्वारा मांगा गया किराया बताएं। इसके बाद मैं तुरंत आधिकारिक पुणे आरटीओ किराया बताऊंगा।';
    }
    return 'Please share the trip distance or pickup and drop points along with the amount asked by the driver. I will immediately verify it against the official Pune RTO tariff.';
  }

  const tariffFare = Number(evaluation.tariffFare ?? evaluation.upfrontAppFare ?? 0);
  const fairLimit = Number(evaluation.fairLimit ?? tariffFare);
  const asked = Number(evaluation.asked ?? evaluation.demandedAmount ?? 0);
  const overFair = Number(evaluation.overFairLimit ?? Math.max(0, asked - fairLimit));
  const distanceKm = evaluation.distanceKm ?? extracted.distanceKm ?? null;
  const verdictCode = evaluation.verdictCode || (asked > fairLimit ? 'overcharge' : 'within_tariff');
  const unrecalibrated = evaluation.meter?.provided && evaluation.meter?.calibrated === false;
  const hasRoute = Boolean(extracted.origin && extracted.destination);

  if (effectiveMode === 'cab') {
    if (lang === 'mr') {
      const s1 = `तुमच्या कॅबचे बुकिंग भाडे ${tariffFare} रुपये आहे आणि चालकाने ${asked} रुपये मागितले आहेत.`;
      const s2 =
        verdictCode === 'overcharge'
          ? `ही ${overFair} रुपयांची अतिरिक्त मागणी आहे, त्यामुळे फक्त ॲपवरील अधिकृत पावतीनुसारच पैसे द्या.`
          : `${asked} रुपये हे बुकिंग भाड्याशी सुसंगत आणि योग्य आहे.`;
      return `${s1} ${s2}`;
    }
    if (lang === 'hi') {
      const s1 = `आपकी कैब का बुकिंग किराया ${tariffFare} रुपये है और ड्राइवर ने ${asked} रुपये मांगे हैं।`;
      const s2 =
        verdictCode === 'overcharge'
          ? `यह ${overFair} रुपये की अतिरिक्त मांग है, इसलिए केवल ऐप के आधिकारिक बिल के अनुसार भुगतान करें।`
          : `${asked} रुपये बुकिंग किराये के अनुरूप और उचित है।`;
      return `${s1} ${s2}`;
    }
    const s1 = `Your booked upfront cab fare is ₹${tariffFare} and the driver demanded ₹${asked}.`;
    const s2 =
      verdictCode === 'overcharge'
        ? `Asking ₹${asked} is ₹${overFair} above your booked fare, so pay only via the official app invoice or file an RTO complaint.`
        : `The ₹${asked} amount matches your booked fare with no unauthorized surcharge detected.`;
    return `${s1} ${s2}`;
  }

  // Auto-rickshaw mode (2 natural spoken sentences in target language)
  if (lang === 'mr') {
    const tripPrefix = hasRoute
      ? `${extracted.origin} ते ${extracted.destination} ${distanceKm !== null ? `${distanceKm} किमीसाठी ` : ''}`
      : distanceKm !== null
        ? `${distanceKm} किमी प्रवासासाठी `
        : '';
    const s1 = `${tripPrefix}अधिकृत पुणे आरटीओ भाडे ${tariffFare} रुपये आहे आणि १० टक्के मार्ग सवलतीसह ${fairLimit} रुपयांपर्यंत योग्य आहे.`;
    let s2;
    if (verdictCode === 'within_tariff') {
      s2 = `चालकाने मागितलेले ${asked} रुपये अधिकृत दराच्या आत आणि योग्य आहे.`;
    } else if (verdictCode === 'above_tariff') {
      s2 = `मागितलेले ${asked} रुपये अधिकृत दरापेक्षा थोडे जास्त आहे, तरी कृपया मीटर आणि दरपत्रक तपासा.`;
    } else {
      s2 = unrecalibrated
        ? `${asked} रुपये ही ${overFair} रुपयांची जादा मागणी आहे आणि मीटर जुने दिसत असल्याने २८ फेब्रुवारी २०२७ पर्यंत अधिकृत दरपत्रक लागू राहील.`
        : `${asked} रुपये ही योग्य मर्यादेपेक्षा ${overFair} रुपयांनी अतिरिक्त मागणी आहे.`;
    }
    return `${s1} ${s2}`;
  }

  if (lang === 'hi') {
    const tripPrefix = hasRoute
      ? `${extracted.origin} से ${extracted.destination} ${distanceKm !== null ? `${distanceKm} किमी के लिए ` : ''}`
      : distanceKm !== null
        ? `${distanceKm} किमी यात्रा के लिए `
        : '';
    const s1 = `${tripPrefix}आधिकारिक पुणे आरटीओ किराया ${tariffFare} रुपये है और 10 प्रतिशत मार्ग छूट के साथ ${fairLimit} रुपये तक उचित है।`;
    let s2;
    if (verdictCode === 'within_tariff') {
      s2 = `ड्राइवर द्वारा मांगा गया ${asked} रुपये का किराया निर्धारित दर के भीतर और उचित है।`;
    } else if (verdictCode === 'above_tariff') {
      s2 = `मांगा गया ${asked} रुपये का किराया आधिकारिक दर से थोड़ा अधिक है, कृपया मीटर और टैरिफ कार्ड जांचें।`;
    } else {
      s2 = unrecalibrated
        ? `${asked} रुपये उचित सीमा से ${overFair} रुपये अधिक ओवरचार्ज है और मीटर पुराना होने के कारण 28 फ़रवरी 2027 तक अस्थायी टैरिफ कार्ड लागू है।`
        : `${asked} रुपये उचित सीमा से ${overFair} रुपये अधिक ओवरचार्ज है।`;
    }
    return `${s1} ${s2}`;
  }

  const tripPrefix = hasRoute
    ? `For ${extracted.origin} to ${extracted.destination}${distanceKm !== null ? ` (${distanceKm} km)` : ''}`
    : distanceKm !== null
      ? `For a ${distanceKm} km ride`
      : 'For this ride';
  const s1 = `${tripPrefix}, the official Pune RTO tariff is ₹${tariffFare} and fair up to ₹${fairLimit} with a 10% route allowance.`;
  let s2;
  if (verdictCode === 'within_tariff') {
    s2 = `Asking ₹${asked} is within the fair tariff range.`;
  } else if (verdictCode === 'above_tariff') {
    s2 = `Asking ₹${asked} is slightly above the fair route limit, so verify the meter or official tariff card before paying.`;
  } else {
    s2 = unrecalibrated
      ? `Asking ₹${asked} is an overcharge of ₹${overFair} above the fair limit, and since the meter appears unrecalibrated the 1 Sep 2026 tariff card applies until 28 Feb 2027.`
      : `Asking ₹${asked} is an overcharge of ₹${overFair} above the fair limit.`;
  }
  return `${s1} ${s2}`;
}

/**
 * Resolve the fare dispute investigation via injected `assistFn`, dynamic `lib/fare-agent.js`,
 * or built-in deterministic evaluation fallback.
 */
async function resolveVoiceInvestigation({
  recognizedText,
  language,
  mode,
  context,
  apiKey,
  mapsApiKey,
  model,
  fetchFn,
  assistFn,
  timeoutMs,
  maxRetries,
  baseDelayMs,
  logger,
}) {
  const assistPayload = {
    query: recognizedText,
    language,
    mode,
    context,
  };

  if (typeof assistFn === 'function') {
    return assistFn({
      ...assistPayload,
      payload: assistPayload,
      apiKey,
      mapsApiKey,
      model,
      fetchFn,
      timeoutMs,
      maxRetries,
      baseDelayMs,
      logger,
    });
  }

  // Try dynamically loading Worker A's fare-agent if present
  let investigateFareDispute = null;
  try {
    const fareAgentModule = await import('./fare-agent.js');
    if (typeof fareAgentModule?.investigateFareDispute === 'function') {
      investigateFareDispute = fareAgentModule.investigateFareDispute;
    }
  } catch (importErr) {
    if (importErr?.code !== 'ERR_MODULE_NOT_FOUND') {
      logger.warn('voice.fare_agent_import_fallback', { error: importErr });
    }
  }

  if (investigateFareDispute) {
    try {
      return await investigateFareDispute({
        ...assistPayload,
        payload: assistPayload,
        apiKey,
        mapsApiKey,
        model,
        fetchFn,
        timeoutMs,
        maxRetries,
        baseDelayMs,
        logger,
      });
    } catch (agentErr) {
      // If GEMINI_API_KEY is absent in local/test standalone mode, fall back deterministically
      if (!apiKey && agentErr?.statusCode === 503) {
        return runStandaloneDeterministicAssist({ recognizedText, language, mode, context });
      }
      throw agentErr;
    }
  }

  return runStandaloneDeterministicAssist({ recognizedText, language, mode, context });
}

/**
 * Process a single multilingual passenger voice turn (`POST /api/agent/voice-session`).
 *
 * @param {object} params
 * @param {Record<string, unknown>} params.payload
 * @param {string} [params.apiKey]
 * @param {string} [params.mapsApiKey='']
 * @param {string} [params.model]
 * @param {typeof fetch} [params.fetchFn=fetch]
 * @param {Function | null} [params.assistFn=null]
 * @param {number} [params.timeoutMs]
 * @param {number} [params.maxRetries]
 * @param {number} [params.baseDelayMs]
 * @param {ReturnType<import('./logger.js').createLogger>} [params.logger]
 */
export async function processVoiceTurn({
  payload,
  apiKey = '',
  mapsApiKey = '',
  model = defaultAppConfig.gemini.ocrModel,
  fetchFn = fetch,
  assistFn = null,
  timeoutMs = defaultAppConfig.timeouts.geminiVoiceMs,
  maxRetries = defaultAppConfig.retries.maxRetries,
  baseDelayMs = defaultAppConfig.retries.baseDelayMs,
  logger = defaultLogger,
}) {
  const validated = validateVoicePayload(payload);
  if (!validated.ok) {
    const err = new Error(validated.error);
    err.statusCode = validated.status;
    throw err;
  }

  let recognizedText = validated.transcript;
  let resolvedLanguage = validated.language;
  let mergedContext = { ...validated.context };

  if (!recognizedText && validated.audioData) {
    const transcription = await transcribeAudioWithGemini({
      audioData: validated.audioData,
      audioMimeType: validated.audioMimeType,
      languageHint: validated.language,
      mode: validated.mode,
      apiKey,
      model,
      fetchFn,
      timeoutMs,
      maxRetries,
      baseDelayMs,
      logger,
    });

    recognizedText = transcription.recognizedText;
    if (!validated.languageExplicit && SUPPORTED_LANGUAGES.includes(transcription.detectedLanguage)) {
      resolvedLanguage = transcription.detectedLanguage;
    }

    for (const [k, v] of Object.entries(transcription.extractedFields)) {
      if (v !== null && v !== undefined && v !== '') {
        mergedContext[k] = v;
      }
    }
  }

  const rawAssistResult = await resolveVoiceInvestigation({
    recognizedText,
    language: resolvedLanguage,
    mode: validated.mode,
    context: mergedContext,
    apiKey,
    mapsApiKey,
    model,
    fetchFn,
    assistFn,
    timeoutMs,
    maxRetries,
    baseDelayMs,
    logger,
  });

  const assistResult =
    rawAssistResult && typeof rawAssistResult === 'object' ? { ...rawAssistResult } : {};

  // Ensure complaintDraft is localized in target language if evaluation is present
  if (assistResult.evaluation && !assistResult.complaintDraft) {
    const extracted = assistResult.extractedParams || mergedContext;
    const route =
      extracted.origin && extracted.destination
        ? `${extracted.origin} → ${extracted.destination}`
        : '';
    assistResult.complaintDraft = buildMultilingualComplaint(
      {
        evaluation: assistResult.evaluation,
        mode: assistResult.mode || validated.mode,
        language: resolvedLanguage,
        vehicleNumber: String(mergedContext.vehicleNumber || ''),
        route,
        rideDateTime: String(mergedContext.rideDateTime || ''),
      },
      DEFAULT_TARIFF_CONFIG,
    );
  }

  const spokenReply = buildSpokenReply({
    language: resolvedLanguage,
    mode: validated.mode,
    assistResult,
  });

  logger.info('voice.turn.completed', {
    language: resolvedLanguage,
    mode: validated.mode,
    inputType: validated.transcript ? 'transcript' : 'audio',
    verdictCode: assistResult?.evaluation?.verdictCode || null,
    toolsInvoked: Array.isArray(assistResult?.toolsInvoked) ? assistResult.toolsInvoked : [],
  });

  return {
    language: resolvedLanguage,
    bcp47: BCP47_MAP[resolvedLanguage],
    recognizedText,
    spokenReply,
    assistResult,
  };
}
