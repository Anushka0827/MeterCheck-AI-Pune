import { screenRideTurn } from './ride-intent.js';
import {fareSummary} from '../public/js/fare-summary.js';
/**
 * @file lib/voice-session.js
 * @description Server-side voice turn & multilingual session processor for MeterCheck AI (`POST /api/agent/voice-session`).
 * Transcribes passenger audio clips (English, Hindi, Marathi, Hinglish, and Marathi-English) via Gemini (`gemini-2.5-flash`)
 * strictly in memory, preserves & updates canonical multi-turn `journeyState`, delegates to the deterministic-grounded
 * fare investigator, produces a concise 1–2 sentence localized `spokenReply`, and optionally synthesizes natural
 * Indian-language audio via Gemini TTS (`gemini-2.5-flash-preview-tts`) wrapped in a standard 44-byte RIFF/WAVE header.
 */

import { defaultAppConfig, SUPPORTED_LANGUAGES } from '../config/app-config.js';
import { fetchWithReliability } from './fetch-with-retry.js';
import { defaultLogger, startTimer } from './logger.js';
import {
  DEFAULT_TARIFF_CONFIG,
  calculateFare,
  evaluateRide,
  extractHour,
  getNightFactor,
} from '../public/js/tariff-engine.js';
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
  'audio/l16',
]);

export const MAX_AUDIO_BYTES = defaultAppConfig.limits.maxImageBytes; // 5 MB
export const MAX_TRANSCRIPT_CHARS = 1200;

export const DEFAULT_FLASH_MODEL = 'gemini-3.5-flash-lite';
export const DEFAULT_TTS_MODEL = 'gemini-2.5-flash-preview-tts';
const DEFAULT_TTS_VOICE = 'Kore';
const DEFAULT_TTS_TIMEOUT_MS = 5_500;

const SUPPORTED_MODES = new Set(['auto', 'cab']);

const VOICE_TRANSCRIBE_PROMPT = [
  'You are transcribing a Pune / Pimpri-Chinchwad passenger voice clip about an auto-rickshaw or cab journey or fare check.',
  'Passengers may speak pure English ("en"), Marathi ("mr", Devanagari), Hindi ("hi", Devanagari), Hinglish, or Marathi-English mixed speech',
  '(for example: "मला स्वारगेटवरून कोथरूडला जायचं आहे", "Driver 250 रुपये मागतोय", "Actually destination Karve Nagar hai", "रात्री १२ वाजता प्रवास केला होता").',
  'Transcribe the spoken words faithfully into recognizedText without inventing details.',
  'Set detectedLanguage to "mr" for Marathi or Marathi-English, "hi" for Hindi or Hinglish, and "en" for English.',
  'If the passenger explicitly mentions trip details (origin/pickup, destination/drop, distanceKm, asked fare in Rupees, meter reading in Rupees, upfrontAppFare, extra AC surcharge demand, luggage bags, or vehicleCategory "auto"/"cab"), extract them; otherwise set missing fields to null.',
  'NEVER perform fare calculations or guess unmentioned numbers.',
  'Return strict JSON matching the schema.',
].join(' ');

const DEVANAGARI_DIGITS = '०१२३४५६७८९';

function resolveFlashModel(candidate) {
  const cleaned = typeof candidate === 'string' ? candidate.trim() : '';
  return cleaned || DEFAULT_FLASH_MODEL;
}

function resolveTtsModel(candidate) {
  const cleaned = typeof candidate === 'string' ? candidate.trim() : '';
  if (cleaned) return cleaned;
  const fromConfig = defaultAppConfig?.gemini?.ttsModel;
  if (typeof fromConfig === 'string' && fromConfig.trim()) {
    return fromConfig.trim();
  }
  return DEFAULT_TTS_MODEL;
}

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
 * Wrap raw signed 16-bit little-endian PCM bytes (base64) in a pure 44-byte RIFF/WAVE header.
 *
 * @param {string} pcmBase64
 * @param {number} [sampleRate=24000]
 * @param {number} [numChannels=1]
 * @param {number} [bitsPerSample=16]
 * @returns {string} Base64-encoded WAV audio
 */
export function pcm16ToWavBase64(
  pcmBase64,
  sampleRate = 24_000,
  numChannels = 1,
  bitsPerSample = 16,
) {
  if (typeof pcmBase64 !== 'string') {
    throw new TypeError('pcm16ToWavBase64 requires a base64 string.');
  }
  const cleanBase64 = pcmBase64.replace(/^data:[^,]+;base64,/i, '').replace(/\s+/g, '');
  if (!cleanBase64) {
    throw new RangeError('pcm16ToWavBase64 received empty PCM payload.');
  }

  const rate = Number.isFinite(sampleRate) && sampleRate > 0 ? Math.floor(sampleRate) : 24_000;
  const channels = Number.isFinite(numChannels) && numChannels > 0 ? Math.floor(numChannels) : 1;
  const bitDepth =
    Number.isFinite(bitsPerSample) && bitsPerSample > 0 ? Math.floor(bitsPerSample) : 16;

  const pcmBuffer = Buffer.from(cleanBase64, 'base64');
  const bytesPerSample = bitDepth / 8;
  const byteRate = rate * channels * bytesPerSample;
  const blockAlign = channels * bytesPerSample;
  const dataByteLength = pcmBuffer.length;

  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 4, 'ascii');
  header.writeUInt32LE(36 + dataByteLength, 4);
  header.write('WAVE', 8, 4, 'ascii');
  header.write('fmt ', 12, 4, 'ascii');
  header.writeUInt32LE(16, 16); // Subchunk1Size (PCM)
  header.writeUInt16LE(1, 20); // AudioFormat = 1 (Linear PCM)
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitDepth, 34);
  header.write('data', 36, 4, 'ascii');
  header.writeUInt32LE(dataByteLength, 40);

  return Buffer.concat([header, pcmBuffer]).toString('base64');
}

function parseSampleRateFromMime(mimeType, fallback = 24_000) {
  if (typeof mimeType !== 'string') return fallback;
  const match = mimeType.match(/rate\s*=\s*(\d{4,6})/i);
  if (!match) return fallback;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) && parsed >= 8_000 && parsed <= 96_000 ? parsed : fallback;
}

/**
 * Synthesize localized spoken reply audio via Gemini TTS (`gemini-2.5-flash-preview-tts`).
 * Never throws: any upstream error, missing mock, or 20-second timeout degrades cleanly to `null`
 * so the voice turn itself never fails.
 */
export async function synthesizeGeminiSpeech({
  text,
  apiKey = '',
  ttsModel = resolveTtsModel(),
  voiceName = DEFAULT_TTS_VOICE,
  fetchFn = fetch,
  timeoutMs = DEFAULT_TTS_TIMEOUT_MS,
  logger = defaultLogger,
} = {}) {
  const cleanText = typeof text === 'string' ? text.trim() : '';
  if (!apiKey || !cleanText || typeof fetchFn !== 'function') {
    return { spokenAudioBase64: null, spokenAudioMimeType: 'audio/wav' };
  }

  const effectiveModel = resolveTtsModel(ttsModel);
  const boundedTimeout = Math.min(
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TTS_TIMEOUT_MS,
    DEFAULT_TTS_TIMEOUT_MS,
  );
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    effectiveModel,
  )}:generateContent`;
  const elapsed = startTimer();

  try {
    const response = await fetchWithReliability(
      endpoint,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify({
          contents: [{ parts: [{ text: cleanText }] }],
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: {
                  voiceName: voiceName || DEFAULT_TTS_VOICE,
                },
              },
            },
          },
        }),
      },
      {
        fetchFn,
        timeoutMs: boundedTimeout,
        maxRetries: 0,
        baseDelayMs: 100,
      },
    );

    if (!response || !response.ok) {
      logger.logGeminiCall({
        operation: 'voice.tts',
        model: effectiveModel,
        durationMs: elapsed(),
        statusCode: response?.status || 502,
      });
      return { spokenAudioBase64: null, spokenAudioMimeType: 'audio/wav' };
    }

    const rawPayload = await response.json().catch(() => null);
    const parts = rawPayload?.candidates?.[0]?.content?.parts;
    if (!Array.isArray(parts)) {
      return { spokenAudioBase64: null, spokenAudioMimeType: 'audio/wav' };
    }

    let inlineAudio = null;
    for (const part of parts) {
      const candidate = part?.inlineData || part?.inline_data;
      if (candidate && typeof candidate.data === 'string' && candidate.data.trim().length > 0) {
        inlineAudio = {
          data: candidate.data.trim().replace(/\s+/g, ''),
          mimeType: String(candidate.mimeType || candidate.mime_type || 'audio/L16;codec=pcm;rate=24000'),
        };
        break;
      }
    }

    if (!inlineAudio) {
      return { spokenAudioBase64: null, spokenAudioMimeType: 'audio/wav' };
    }

    const baseMime = normalizeAudioMimeType(inlineAudio.mimeType);
    const headerCheck = Buffer.from(inlineAudio.data.slice(0, 12), 'base64').toString('ascii');
    const isAlreadyWav =
      baseMime === 'audio/wav' || baseMime === 'audio/x-wav' || headerCheck.startsWith('RIFF');

    const wavBase64 = isAlreadyWav
      ? inlineAudio.data
      : pcm16ToWavBase64(inlineAudio.data, parseSampleRateFromMime(inlineAudio.mimeType, 24_000));

    logger.logGeminiCall({
      operation: 'voice.tts',
      model: effectiveModel,
      durationMs: elapsed(),
      statusCode: 200,
      usageMetadata: rawPayload?.usageMetadata || null,
    });

    return {
      spokenAudioBase64: wavBase64,
      spokenAudioMimeType: 'audio/wav',
    };
  } catch (err) {
    logger.logGeminiCall({
      operation: 'voice.tts',
      model: effectiveModel,
      durationMs: elapsed(),
      statusCode: err?.statusCode || 502,
      error: err,
    });
    return { spokenAudioBase64: null, spokenAudioMimeType: 'audio/wav' };
  }
}

/**
 * Detect spoken language (`'en' | 'mr' | 'hi'`) across English, Marathi, Hindi, Hinglish,
 * and Marathi-English mixed utterances so mid-session language switching works naturally.
 *
 * @param {string} text
 * @param {string} [fallbackLanguage='en']
 * @param {string | null} [geminiDetectedLanguage=null]
 * @returns {'en' | 'mr' | 'hi'}
 */
export function detectSpokenLanguage(text, fallbackLanguage = 'en', geminiDetectedLanguage = null) {
  const safeFallback = SUPPORTED_LANGUAGES.includes(fallbackLanguage) ? fallbackLanguage : 'en';
  if (geminiDetectedLanguage && SUPPORTED_LANGUAGES.includes(geminiDetectedLanguage)) {
    return /** @type {'en' | 'mr' | 'hi'} */ (geminiDetectedLanguage);
  }
  if (typeof text !== 'string' || !text.trim()) {
    return /** @type {'en' | 'mr' | 'hi'} */ (safeFallback);
  }

  const sample = text.trim();

  // Strong Marathi Devanagari & Romanized Marathi-English markers
  const marathiDevanagariRe =
    /(?:मला|तुम्हाला|आहे|आहेत|नाही|मागतोय|मागतायत|मागितले|मागत|वरून|जायचं|जायचे|वाजता|प्रवास\s*केला|होता|रिक्षा|भाडे|किती|कुठे|थांबा|पिकअप|ड्रायव्हरने|साठी|कडे|पर्यंत)/u;
  const marathiRomanRe =
    /\b(?:mala|jaycha|jayche|magtoy|magitla|magitle|aahe|ahe|vajta|pravas|bhade|kuthe)\b/i;

  if (marathiDevanagariRe.test(sample) || marathiRomanRe.test(sample)) {
    return 'mr';
  }

  // Strong Hindi Devanagari & Romanized Hinglish markers
  const hindiDevanagariRe =
    /(?:मुझे|आपको|है|हैं|था|थी|मांग\s*रहा|माँग\s*रहा|मांगे|maang|मांगा|जाना\s*है|किया\s*था|बजे|किराया|के\s*लिए|ड्राइवर\s*ने|यहाँ|कहाँ|नहीं)/u;
  const hindiRomanRe =
    /\b(?:mujhe|jana\s+hai|jaana\s+hai|maang|mang\s+raha|kiraya|kitna|kahan|\bhai\b|\bbaje\b|\bnahi\b|\baur\b)/i;

  if (hindiDevanagariRe.test(sample) || hindiRomanRe.test(sample)) {
    return 'hi';
  }

  // Generic Devanagari script fallback when no distinct Marathi/Hindi particle is present:
  // preserve current Indic language if already mr/hi, otherwise default to Marathi (Pune context)
  if (/[\u0900-\u097F]/.test(sample)) {
    return safeFallback === 'hi' || safeFallback === 'mr' ? safeFallback : 'mr';
  }

  // Clear multi-word English utterance switches back to English
  const englishSentenceRe =
    /\b(?:driver\s+(?:is|asked|demanded|wants)|what\s+is|how\s+much|please\s+check|from\s+\w+\s+to\s+\w+|meter\s+shows|change\s+(?:pickup|destination))\b/i;
  if (englishSentenceRe.test(sample)) {
    return 'en';
  }

  return /** @type {'en' | 'mr' | 'hi'} */ (safeFallback);
}

/**
 * Validate incoming `POST /api/agent/voice-session` request payload per `Design.md` Section 5.4,
 * extended with multi-turn `journeyState` support.
 *
 * @param {Record<string, unknown>} payload
 */
export function validateVoicePayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, status: 400, error: 'Request body must be a JSON object.' };
  }

  let journeyState = null;
  if (payload.journeyState !== undefined && payload.journeyState !== null) {
    if (typeof payload.journeyState !== 'object' || Array.isArray(payload.journeyState)) {
      return { ok: false, status: 400, error: 'Field "journeyState" must be a JSON object.' };
    }
    journeyState = payload.journeyState;
  }

  let context = {};
  if (payload.context !== undefined && payload.context !== null) {
    if (typeof payload.context !== 'object' || Array.isArray(payload.context)) {
      return { ok: false, status: 400, error: 'Field "context" must be a JSON object.' };
    }
    context = payload.context;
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
  } else if (
    typeof journeyState?.preferredLanguage === 'string' &&
    SUPPORTED_LANGUAGES.includes(journeyState.preferredLanguage.trim().toLowerCase())
  ) {
    language = journeyState.preferredLanguage.trim().toLowerCase();
  }

  let mode = 'auto';
  if (payload.mode !== undefined && payload.mode !== null && payload.mode !== '') {
    if (typeof payload.mode !== 'string' || !SUPPORTED_MODES.has(payload.mode.trim().toLowerCase())) {
      return { ok: false, status: 400, error: 'Invalid mode. Expected "auto" or "cab".' };
    }
    mode = payload.mode.trim().toLowerCase();
  } else if (
    typeof journeyState?.vehicleCategory === 'string' &&
    SUPPORTED_MODES.has(journeyState.vehicleCategory.trim().toLowerCase())
  ) {
    mode = journeyState.vehicleCategory.trim().toLowerCase();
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

  const ttsEnabled = payload.tts !== false;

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
    journeyState,
    ttsEnabled,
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
  journeyState,
  apiKey,
  model = resolveFlashModel(defaultAppConfig.gemini.ocrModel),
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

  const effectiveModel = resolveFlashModel(model);
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    effectiveModel,
  )}:generateContent`;

  const stateHint =
    journeyState && (journeyState.pickup || journeyState.destination)
      ? ` Active trip context: pickup="${journeyState.pickup || ''}", destination="${journeyState.destination || ''}".`
      : '';
  const promptWithHints = `${VOICE_TRANSCRIBE_PROMPT} Preferred language hint: "${languageHint}". Ride mode: "${mode}".${stateHint}`;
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
                luggageCount: { type: 'INTEGER', nullable: true },
                vehicleCategory: { type: 'STRING', enum: ['auto', 'cab'], nullable: true },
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
      model: effectiveModel,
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
      model: effectiveModel,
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
      model: effectiveModel,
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
      model: effectiveModel,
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
    model: effectiveModel,
    durationMs: elapsed(),
    statusCode: 200,
    retryCount: response.retryCount || 0,
    usageMetadata,
  });

  const recognizedText =
    typeof parsed?.recognizedText === 'string'
      ? parsed.recognizedText.trim().slice(0, MAX_TRANSCRIPT_CHARS)
      : '';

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
  if (typeof parsed.luggageCount === 'number' && Number.isFinite(parsed.luggageCount) && parsed.luggageCount >= 0) {
    extractedFields.bags = Math.floor(parsed.luggageCount);
  }
  if (typeof parsed.vehicleCategory === 'string' && SUPPORTED_MODES.has(parsed.vehicleCategory)) {
    extractedFields.vehicleCategory = parsed.vehicleCategory;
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
    canonical: 'Karve Nagar',
    lat: 18.4896,
    lng: 73.8197,
    patterns: [/karve\s*nagar/i, /karvenagar/i, /कर्वे\s*नगर/, /कर्वेनगर/],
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
    canonical: 'Aundh',
    lat: 18.558,
    lng: 73.8075,
    patterns: [/aundh/i, /औंध/],
  },
  {
    canonical: 'Deccan Gymkhana',
    lat: 18.5167,
    lng: 73.8415,
    patterns: [/deccan/i, /डेक्कन/],
  },
  {
    canonical: 'Koregaon Park',
    lat: 18.5362,
    lng: 73.894,
    patterns: [/koregaon\s*park/i, /कोरेगाव\s*पार्क/],
  },
  {
    canonical: 'Kalyani Nagar',
    lat: 18.5463,
    lng: 73.9033,
    patterns: [/kalyani\s*nagar/i, /कल्याणी\s*नगर/],
  },
  {
    canonical: 'Camp',
    lat: 18.5136,
    lng: 73.8789,
    patterns: [/\bcamp\b/i, /\bmg\s*road\b/i, /कॅम्प/],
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
    canonical: 'Warje',
    lat: 18.4865,
    lng: 73.7968,
    patterns: [/warje/i, /वारजे/],
  },
  {
    canonical: 'Bavdhan',
    lat: 18.5135,
    lng: 73.7799,
    patterns: [/bavdhan/i, /बावधन/],
  },
  {
    canonical: 'Pimpri',
    lat: 18.6298,
    lng: 73.7997,
    patterns: [/\bpimpri\b/i, /पिंपरी/],
  },
  {
    canonical: 'Chinchwad',
    lat: 18.6492,
    lng: 73.7707,
    patterns: [/chinchwad/i, /चिंचवड/],
  },
  {
    canonical: 'Bhosari',
    lat: 18.6298,
    lng: 73.8477,
    patterns: [/bhosari/i, /pcmc/i, /भोसरी/],
  },
  {
    canonical: 'Wagholi',
    lat: 18.5808,
    lng: 73.9787,
    patterns: [/wagholi/i, /वाघोली/],
  },
]);

const KNOWN_CORRIDOR_KM = Object.freeze({
  'Hinjewadi->Hadapsar': 26,
  'Hadapsar->Hinjewadi': 26,
  'Shivajinagar->Kothrud': 6.2,
  'Kothrud->Shivajinagar': 6.2,
  'Swargate->Kothrud': 6.8,
  'Kothrud->Swargate': 6.8,
  'Swargate->Karve Nagar': 6.4,
  'Karve Nagar->Swargate': 6.4,
  'Pune Railway Station->Hinjewadi': 18.5,
  'Hinjewadi->Pune Railway Station': 18.5,
  'Swargate->Pune Airport': 13.4,
  'Pune Airport->Swargate': 13.4,
});

function findKnownPunePlace(label) {
  if (!label) return null;
  const raw = String(label).trim();
  return (
    KNOWN_PUNE_PLACES.find(
      (p) =>
        p.canonical.toLowerCase() === raw.toLowerCase() || p.patterns.some((re) => re.test(raw)),
    ) || null
  );
}

function estimatePlacePairKm(originName, destName) {
  if (!originName || !destName) return null;
  const from = findKnownPunePlace(originName);
  const to = findKnownPunePlace(destName);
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

function resolveDatePrefix(existingRideDateTime) {
  if (typeof existingRideDateTime === 'string') {
    const match = existingRideDateTime.match(/^(\d{4}-\d{2}-\d{2})T/);
    if (match) return match[1];
  }
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Extract spoken time overrides in English, Marathi, Hindi, or Hinglish
 * (e.g., "रात्री १२ वाजता प्रवास केला होता", "रात 12 बजे", "at 11:30 pm", "at midnight").
 */
function parseSpokenRideTime(normalizedText, baseRideDateTime = '') {
  if (!normalizedText) return null;
  const datePart = resolveDatePrefix(baseRideDateTime);

  if (/\bmidnight\b|मध्यरात्री|आधी\s*रात/i.test(normalizedText)) {
    return `${datePart}T00:00`;
  }

  // Marathi / Hindi time expressions: "रात्री 12 वाजता", "रात्री 1:30 वाजता", "रात 12 बजे", "पहाटे 4 वाजता", "दुपारी 2 वाजता"
  const indicTimeMatch = normalizedText.match(
    /(?:(रात्री|रात|पहाटे|सुबह|सकाळी|दुपारी|दोपहर|संध्याकाळी|शाम)\s*(?:च्या|ला|को)?\s*)?(\d{1,2})(?::(\d{2}))?\s*(?:वाजता|बजे)/i,
  );
  if (indicTimeMatch) {
    const period = (indicTimeMatch[1] || '').trim();
    let hour = Number.parseInt(indicTimeMatch[2], 10);
    const minute = indicTimeMatch[3] ? Number.parseInt(indicTimeMatch[3], 10) : 0;
    if (hour >= 1 && hour <= 12 && minute >= 0 && minute <= 59) {
      const isNight = /रात्री|रात/.test(period);
      const isEarlyMorning = /पहाटे|सुबह|सकाळी/.test(period);
      const isAfternoonEvening = /दुपारी|दोपहर|संध्याकाळी|शाम/.test(period);

      if (isNight) {
        if (hour === 12) hour = 0;
        else if (hour >= 6 && hour <= 11) hour += 12;
        // hour 1..5 with रात्री/रात stays 01:00..05:00 (early night hours)
      } else if (isEarlyMorning) {
        if (hour === 12) hour = 0;
      } else if (isAfternoonEvening) {
        if (hour < 12) hour += 12;
      }

      return `${datePart}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
    }
  }

  // English 12-hour clock: "at 12 am", "11:30 pm", "12:15 am"
  const amPmMatch = normalizedText.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)\b/i);
  if (amPmMatch) {
    let hour = Number.parseInt(amPmMatch[1], 10);
    const minute = amPmMatch[2] ? Number.parseInt(amPmMatch[2], 10) : 0;
    const meridiem = amPmMatch[3].toLowerCase().startsWith('p') ? 'pm' : 'am';
    if (hour >= 1 && hour <= 12 && minute >= 0 && minute <= 59) {
      if (meridiem === 'am' && hour === 12) hour = 0;
      else if (meridiem === 'pm' && hour < 12) hour += 12;
      return `${datePart}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
    }
  }

  return null;
}

/**
 * Normalize incoming `journeyState` and legacy `context` into a unified baseline snapshot.
 */
function buildBaseJourneySnapshot(journeyState, context, language, mode) {
  const js = journeyState && typeof journeyState === 'object' ? journeyState : {};
  const ctx = context && typeof context === 'object' ? context : {};

  const pickup = String(js.pickup ?? ctx.origin ?? '').trim();
  const destination = String(js.destination ?? ctx.destination ?? '').trim();
  const rawDist = js.distanceKm ?? ctx.distanceKm ?? null;
  const distanceKm =
    rawDist !== null && rawDist !== '' && Number.isFinite(Number(rawDist)) && Number(rawDist) > 0
      ? Number(rawDist)
      : null;

  const rawAsked = js.amountDemanded ?? ctx.asked ?? null;
  const amountDemanded =
    rawAsked !== null && rawAsked !== '' && Number.isFinite(Number(rawAsked)) && Number(rawAsked) >= 0
      ? Number(rawAsked)
      : null;

  const rawMeter = js.meterReading ?? ctx.meter ?? null;
  const meterReading =
    rawMeter !== null && rawMeter !== '' && Number.isFinite(Number(rawMeter)) && Number(rawMeter) >= 0
      ? Number(rawMeter)
      : null;

  const rawUpfront = js.upfrontAppFare ?? ctx.upfrontAppFare ?? null;
  const upfrontAppFare =
    rawUpfront !== null &&
    rawUpfront !== '' &&
    Number.isFinite(Number(rawUpfront)) &&
    Number(rawUpfront) >= 0
      ? Number(rawUpfront)
      : null;

  const vehicleCategory =
    js.vehicleCategory === 'cab' || mode === 'cab' ? 'cab' : 'auto';
  const municipalZone =
    js.municipalZone === 'rural' || ctx.zone === 'rural' ? 'rural' : 'urban';
  const luggageCount = Math.max(0, Math.floor(Number(js.luggageCount ?? ctx.bags ?? 0) || 0));
  const additionalCharges = Math.max(0, Number(js.additionalCharges ?? 0) || 0);
  const acSurchargeDemanded = Boolean(js.acSurchargeDemanded ?? ctx.acSurchargeDemanded ?? false);
  const rideDateTime = String(js.rideDateTime ?? ctx.rideDateTime ?? '').trim();
  const vehicleRegistration = String(js.vehicleRegistration ?? ctx.vehicleNumber ?? '').trim();

  return {
    ...js,
    pickup,
    destination,
    pickupCoords: js.pickupCoords ?? null,
    destinationCoords: js.destinationCoords ?? null,
    distanceKm,
    durationMinutes: js.durationMinutes ?? null,
    durationText: String(js.durationText ?? ''),
    encodedPolyline: String(js.encodedPolyline ?? ''),
    routeBand: js.routeBand ?? null,
    rideDateTime,
    vehicleCategory,
    municipalZone,
    luggageCount,
    meterReading,
    amountDemanded,
    upfrontAppFare,
    additionalCharges,
    acSurchargeDemanded,
    vehicleRegistration,
    preferredLanguage: normalizeLanguage(language || js.preferredLanguage || 'en'),
    evidenceConfidence: js.evidenceConfidence || { meter: null, plate: null, booking: null },
    expectedFareResult: js.expectedFareResult ?? null,
    investigationResult: js.investigationResult ?? null,
    revision: Number.isFinite(Number(js.revision)) ? Number(js.revision) : 0,
  };
}

/**
 * Extract spoken deltas from the current utterance and merge cleanly onto the prior multi-turn snapshot,
 * preserving unrelated confirmed fields and invalidating stale route distance when pickup/destination changes.
 */
function parseMultiTurnVoiceDelta(rawText, baseState, geminiExtracted = {}) {
  const normalizedText = normalizeIndicDigits(rawText || '').replace(/(\d),(?=\d{3}\b)/g, '$1');

  // Strip time phrases before scanning for Rupee amounts so "12 वाजता" is never misread as ₹12
  const textWithoutTime = normalizedText
    .replace(/\b\d{1,2}(?::\d{2})?\s*(?:am|pm|a\.m\.|p\.m\.|वाजता|बजे)\b/gi, ' ')
    .replace(/\b\d+(?:\.\d+)?\s*(?:km\b|kms\b|kilometer|kilometre|किमी|किलोमीटर)\b/gi, ' ');

  let explicitKm =
    typeof geminiExtracted.distanceKm === 'number' && geminiExtracted.distanceKm > 0
      ? geminiExtracted.distanceKm
      : null;
  if (explicitKm === null) {
    const kmMatch = normalizedText.match(
      /(\d+(?:\.\d+)?)\s*(?:km\b|kms\b|kilometer|kilometre|किमी|किलोमीटर)/i,
    );
    if (kmMatch) explicitKm = Number(kmMatch[1]);
  }

  let explicitMeter =
    typeof geminiExtracted.meter === 'number' && geminiExtracted.meter >= 0
      ? geminiExtracted.meter
      : null;
  if (explicitMeter === null) {
    const meterMatch = textWithoutTime.match(
      /(?:meter|मीटर)\s*(?:shows|reading|is|वर|दिखा रहा है|दाखवत आहे|दाखवतंय|:)?\s*₹?\s*(\d+(?:\.\d+)?)/i,
    );
    if (meterMatch) explicitMeter = Number(meterMatch[1]);
  }

  let explicitUpfront =
    typeof geminiExtracted.upfrontAppFare === 'number' && geminiExtracted.upfrontAppFare >= 0
      ? geminiExtracted.upfrontAppFare
      : null;
  if (explicitUpfront === null) {
    const appMatch = textWithoutTime.match(
      /(?:(?:price|fare)\s+(?:shown\s+)?(?:on|in)\s+(?:the\s+)?app|app\s*(?:shows|fare)|ऐप पर|ॲपवर|बुकिंग का किराया|booked\s*fare|upfront\s*fare|ॲप\s*भाडे|बुकिंग\s*भाडे|ऐप\s*किराया)\s*(?:is|was|:)?\s*₹?\s*(\d+(?:\.\d+)?)/i,
    );
    if (appMatch) explicitUpfront = Number(appMatch[1]);
  }

  const effectiveMeterRef = explicitMeter !== null ? explicitMeter : baseState.meterReading;

  let explicitAsked =
    typeof geminiExtracted.asked === 'number' && geminiExtracted.asked >= 0
      ? geminiExtracted.asked
      : null;
  if (explicitAsked === null) {
    const askedPatterns = [
      /(?:asking|asked|demanded|demanding|quoted|wants)\s*(?:for\s*)?₹?\s*(\d+(?:\.\d+)?)/i,
      /(?:driver|ड्रायव्हर|ड्राइवर|चालक|रिक्षावाला|ऑटोवाला)\s*(?:is\s*)?₹?\s*(\d+(?:\.\d+)?)\s*(?:rupees|rs\.?|रुपये|रुपए|रु\.?|मागतोय|मागतायत|मागितले|मांग)?/i,
      /(\d+(?:\.\d+)?)\s*(?:rupees|rs\.?|रुपये|रुपए|रु\.?)\s*(?:मागतोय|मागतायत|मागितले|मागत|मांगे|मांग|माँग|maang)/i,
    ];
    for (const pattern of askedPatterns) {
      const m = textWithoutTime.match(pattern);
      if (m) {
        const candidate = Number(m[1]);
        if (
          Number.isFinite(candidate) &&
          candidate >= 0 &&
          candidate !== effectiveMeterRef &&
          candidate !== explicitUpfront
        ) {
          explicitAsked = candidate;
          break;
        }
      }
    }
  }

  // Luggage count override
  let explicitBags =
    typeof geminiExtracted.bags === 'number' && geminiExtracted.bags >= 0
      ? geminiExtracted.bags
      : null;
  if (explicitBags === null) {
    const bagMatch = normalizedText.match(/(\d+)\s*(?:bags?\b|luggage\b|बॅग|बॅगा|बैग)/i);
    if (bagMatch) explicitBags = Math.max(0, Math.floor(Number(bagMatch[1])));
  }

  // Vehicle category switch
  let explicitVehicle = geminiExtracted.vehicleCategory || null;
  if (!explicitVehicle) {
    if (/\b(?:switch\s+to\s+cab|cab\s+mode|uber|ola|\bcab\b|\btaxi\b|कॅब|कैब|टॅक्सी|टैक्सी)\b/i.test(normalizedText)) {
      explicitVehicle = 'cab';
    } else if (/\b(?:switch\s+to\s+auto|auto\s+mode|\bauto\b|rickshaw|रिक्षा|ऑटो)\b/i.test(normalizedText)) {
      explicitVehicle = 'auto';
    }
  }

  // Spoken time override
  const explicitRideTime = parseSpokenRideTime(normalizedText, baseState.rideDateTime);

  // Place / Route override detection
  const matchedPlaces = [];
  for (const place of KNOWN_PUNE_PLACES) {
    for (const re of place.patterns) {
      const match = normalizedText.match(re);
      if (match && typeof match.index === 'number') {
        matchedPlaces.push({ canonical: place.canonical, lat: place.lat, lng: place.lng, index: match.index });
        break;
      }
    }
  }
  matchedPlaces.sort((a, b) => a.index - b.index);

  let nextPickup = baseState.pickup;
  let nextDestination = baseState.destination;
  let nextPickupCoords = baseState.pickupCoords;
  let nextDestCoords = baseState.destinationCoords;
  let routeChanged = false;

  const destinationOnlyCue =
    /\b(?:destination|drop|ड्रॉप|गंतव्य)\b/i.test(normalizedText) &&
    !/\b(?:pickup|from|पिकअप|वरून)\b/i.test(normalizedText);
  const pickupOnlyCue =
    /\b(?:pickup|पिकअप)\b/i.test(normalizedText) &&
    !/\b(?:destination|drop|ड्रॉप|गंतव्य)\b/i.test(normalizedText);

  if (geminiExtracted.origin && geminiExtracted.destination) {
    const pFrom = findKnownPunePlace(geminiExtracted.origin);
    const pTo = findKnownPunePlace(geminiExtracted.destination);
    const candOrigin = pFrom ? pFrom.canonical : geminiExtracted.origin;
    const candDest = pTo ? pTo.canonical : geminiExtracted.destination;
    if (candOrigin !== nextPickup || candDest !== nextDestination) {
      routeChanged = true;
    }
    nextPickup = candOrigin;
    nextDestination = candDest;
    if (pFrom) nextPickupCoords = { lat: pFrom.lat, lng: pFrom.lng };
    if (pTo) nextDestCoords = { lat: pTo.lat, lng: pTo.lng };
  } else if (geminiExtracted.destination && !geminiExtracted.origin) {
    const pTo = findKnownPunePlace(geminiExtracted.destination);
    const candDest = pTo ? pTo.canonical : geminiExtracted.destination;
    if (candDest !== nextDestination) routeChanged = true;
    nextDestination = candDest;
    if (pTo) nextDestCoords = { lat: pTo.lat, lng: pTo.lng };
  } else if (geminiExtracted.origin && !geminiExtracted.destination) {
    const pFrom = findKnownPunePlace(geminiExtracted.origin);
    const candOrigin = pFrom ? pFrom.canonical : geminiExtracted.origin;
    if (candOrigin !== nextPickup) routeChanged = true;
    nextPickup = candOrigin;
    if (pFrom) nextPickupCoords = { lat: pFrom.lat, lng: pFrom.lng };
  } else if (matchedPlaces.length >= 2) {
    if (matchedPlaces[0].canonical !== nextPickup || matchedPlaces[1].canonical !== nextDestination) {
      routeChanged = true;
    }
    nextPickup = matchedPlaces[0].canonical;
    nextDestination = matchedPlaces[1].canonical;
    nextPickupCoords = { lat: matchedPlaces[0].lat, lng: matchedPlaces[0].lng };
    nextDestCoords = { lat: matchedPlaces[1].lat, lng: matchedPlaces[1].lng };
  } else if (matchedPlaces.length === 1) {
    const single = matchedPlaces[0];
    if (destinationOnlyCue) {
      if (single.canonical !== nextDestination) routeChanged = true;
      nextDestination = single.canonical;
      nextDestCoords = { lat: single.lat, lng: single.lng };
    } else if (pickupOnlyCue) {
      if (single.canonical !== nextPickup) routeChanged = true;
      nextPickup = single.canonical;
      nextPickupCoords = { lat: single.lat, lng: single.lng };
    } else if (!nextPickup) {
      routeChanged = true;
      nextPickup = single.canonical;
      nextPickupCoords = { lat: single.lat, lng: single.lng };
    } else if (!nextDestination && single.canonical !== nextPickup) {
      routeChanged = true;
      nextDestination = single.canonical;
      nextDestCoords = { lat: single.lat, lng: single.lng };
    }
  }

  let nextDistanceKm = explicitKm !== null ? explicitKm : routeChanged ? null : baseState.distanceKm;
  if ((!nextDistanceKm || nextDistanceKm <= 0) && nextPickup && nextDestination) {
    nextDistanceKm = estimatePlacePairKm(nextPickup, nextDestination);
  }

  const acDemandedNow =
    typeof geminiExtracted.acSurchargeDemanded === 'boolean'
      ? geminiExtracted.acSurchargeDemanded
      : /\b(?:ac\s*(?:charge|extra|surcharge)|एसी\s*(?:चे|चा|साठी)?\s*(?:वेगळे|जादा|एक्स्ट्रा|अतिरिक्त))/i.test(
          normalizedText,
        )
        ? true
        : baseState.acSurchargeDemanded;

  const nextVehicleCategory = explicitUpfront>0 && !/\bauto(?:-rickshaw)?\b|रिक्षा|ऑटो/i.test(normalizedText) ? 'cab' : explicitVehicle || baseState.vehicleCategory || 'auto';
  const nextAmountDemanded = explicitAsked !== null ? explicitAsked : baseState.amountDemanded;
  const nextMeterReading = explicitMeter !== null ? explicitMeter : baseState.meterReading;
  const nextUpfrontFare = explicitUpfront !== null ? explicitUpfront : baseState.upfrontAppFare;
  const nextRideDateTime = explicitRideTime || baseState.rideDateTime;
  const nextLuggage = explicitBags !== null ? explicitBags : baseState.luggageCount;

  const updatedState = {
    ...baseState,
    pickup: nextPickup,
    destination: nextDestination,
    pickupCoords: nextPickupCoords,
    destinationCoords: nextDestCoords,
    distanceKm: nextDistanceKm,
    durationMinutes: routeChanged && explicitKm === null ? null : baseState.durationMinutes,
    durationText: routeChanged && explicitKm === null ? '' : baseState.durationText,
    encodedPolyline: routeChanged && explicitKm === null ? '' : baseState.encodedPolyline,
    routeBand: routeChanged && explicitKm === null ? null : baseState.routeBand,
    rideDateTime: nextRideDateTime,
    vehicleCategory: nextVehicleCategory,
    luggageCount: nextLuggage,
    meterReading: nextMeterReading,
    amountDemanded: nextAmountDemanded,
    upfrontAppFare: nextUpfrontFare,
    acSurchargeDemanded: acDemandedNow,
    revision: (baseState.revision || 0) + 1,
  };

  const syncedContext = {
    origin: updatedState.pickup,
    destination: updatedState.destination,
    distanceKm: updatedState.distanceKm,
    asked: updatedState.amountDemanded,
    meter: updatedState.meterReading,
    upfrontAppFare: updatedState.upfrontAppFare,
    acSurchargeDemanded: updatedState.acSurchargeDemanded,
    zone: updatedState.municipalZone,
    bags: updatedState.luggageCount,
    rideDateTime: updatedState.rideDateTime,
    vehicleNumber: updatedState.vehicleRegistration,
  };

  return {
    journeyState: updatedState,
    context: syncedContext,
  };
}

function computeExpectedFareSnapshot(state, config = DEFAULT_TARIFF_CONFIG) {
  if (state.vehicleCategory === 'cab') {
    if (state.upfrontAppFare !== null && state.upfrontAppFare > 0) {
      const expectedFare = Math.round((state.upfrontAppFare + (state.additionalCharges || 0)) * 100) / 100;
      return {
        status: 'ready',
        vehicleCategory: 'cab',
        expectedFare,
        fairLimitWithDetour: Math.round(expectedFare * 1.1),
        upfrontAppFare: state.upfrontAppFare,
        additionalCharges: state.additionalCharges || 0,
        tariffSource: 'Booked App Upfront Invoice',
      };
    }
    return {
      status: 'awaiting_booking_quote',
      vehicleCategory: 'cab',
      expectedFare: null,
      fairLimitWithDetour: null,
    };
  }

  if (!state.distanceKm || state.distanceKm <= 0) {
    return null;
  }

  let hour = 14;
  if (state.rideDateTime) {
    try {
      hour = extractHour(state.rideDateTime);
    } catch {
      hour = 14;
    }
  }
  const nightFactor = getNightFactor(state.municipalZone || 'urban', hour, config);
  const expectedFare = calculateFare(state.distanceKm, nightFactor, state.luggageCount || 0, config);
  const fairLimitWithDetour = Math.round(expectedFare * config.appRules.fairRouteMarginRatio);
  const baseDayWithoutBags = calculateFare(state.distanceKm, 1, 0, config);
  const luggageCharge = (state.luggageCount || 0) * config.luggage.perPieceRupees;
  const nightSurchargeAmount = Math.max(0, expectedFare - luggageCharge - baseDayWithoutBags);

  return {
    status: 'ready',
    vehicleCategory: 'auto',
    expectedFare,
    fairLimitWithDetour,
    distanceKm: state.distanceKm,
    nightFactor,
    nightSurchargeAmount,
    luggageCharge,
    tariffSource: 'Pune & PCMC RTO Official Notification',
    effectiveDate: config.effectiveDate,
    detourAllowanceNote:
      'Optional +10% route allowance is an estimation rule of thumb, not official RTO tariff law.',
  };
}

/**
 * Built-in deterministic evaluation fallback using `evaluateRide` + `calculateFare` + `buildMultilingualComplaint`
 * so `lib/voice-session.js` operates standalone across both expected-fare turns (Turn 1 without `asked`)
 * and full fare verification turns (with `asked`).
 */
function runStandaloneDeterministicAssist({ recognizedText, language, mode, context, journeyState }) {
  const lang = normalizeLanguage(language);
  const base = buildBaseJourneySnapshot(journeyState, context, lang, mode);
  const { journeyState: nextState, context: extracted } = parseMultiTurnVoiceDelta(recognizedText, base);
  const effectiveMode = nextState.vehicleCategory || mode || 'auto';
  const expectedFareResult = computeExpectedFareSnapshot(nextState, DEFAULT_TARIFF_CONFIG);
  nextState.expectedFareResult = expectedFareResult;

  const routeLabel =
    extracted.origin && extracted.destination ? `${extracted.origin} → ${extracted.destination}` : '';

  if (effectiveMode === 'cab') {
    const referenceFare = extracted.upfrontAppFare;
    const asked = extracted.asked;

    if (referenceFare !== null && asked !== null) {
      const fairLimit = referenceFare + (nextState.additionalCharges || 0);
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
        expectedFareResult,
        evaluation,
        journeyState: nextState,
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
      expectedFareResult,
      evaluation,
      journeyState: nextState,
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

  // Expected-fare-only turn (e.g. Turn 1: "मला स्वारगेटवरून कोथरूडला जायचं आहे" before driver quote)
  if (effectiveMode === 'auto' && expectedFareResult?.status === 'ready') {
    const exp = expectedFareResult.expectedFare;
    const fair = expectedFareResult.fairLimitWithDetour;
    const dist = expectedFareResult.distanceKm;
    const expectedSummary =
      lang === 'mr'
        ? `${routeLabel ? `${routeLabel} (${dist} किमी)` : `${dist} किमी`} साठी अपेक्षित पुणे आरटीओ भाडे ₹${exp} आहे (₹${fair} पर्यंत मार्ग सवलतीसह).`
        : lang === 'hi'
          ? `${routeLabel ? `${routeLabel} (${dist} किमी)` : `${dist} किमी`} के लिए अपेक्षित पुणे आरटीओ किराया ₹${exp} है (₹${fair} तक मार्ग छूट सहित)।`
          : `Expected Pune RTO auto fare for ${routeLabel ? `${routeLabel} (${dist} km)` : `${dist} km`} is ₹${exp} (up to ₹${fair} with route allowance).`;

    return {
      language: lang,
      mode: 'auto',
      summary: expectedSummary,
      extractedParams: extracted,
      expectedFareResult,
      evaluation: null,
      journeyState: nextState,
      discrepancy: {
        classification: 'expected_fare_calculated',
        confidence: 'high',
        uncertaintyNote: 'Share the fare demanded or meter reading if you want to check a discrepancy.',
      },
      citations: [
        {
          title: 'Pune & PCMC RTO Auto Tariff (Effective 1 Sep 2026)',
          detail:
            '₹30 minimum for first 1.5 km + ₹20/km thereafter; urban night +25% (00:00–05:00), rural night +40% (23:00–05:00).',
        },
      ],
      recommendedActions: [
        `Expected meter fare is ₹${exp}. Share the amount asked by the driver to verify your actual fare.`,
      ],
      complaintDraft: null,
      toolsInvoked: ['deterministic_fallback'],
    };
  }

  const missingSummary =
    lang === 'mr'
      ? 'अचूक पुणे आरटीओ भाडे मोजण्यासाठी कृपया अंतर (किंवा पिकअप आणि ड्रॉप ठिकाण) सांगा.'
      : lang === 'hi'
        ? 'सटीक पुणे आरटीओ किराया जांचने के लिए कृपया दूरी (या पिकअप और ड्रॉप स्थान) बताएं।'
        : 'Please share the pickup and drop locations (or route distance) so I can calculate the official Pune RTO fare.';

  return {
    language: lang,
    mode: effectiveMode,
    summary: missingSummary,
    extractedParams: extracted,
    expectedFareResult,
    evaluation: null,
    journeyState: nextState,
    discrepancy: {
      classification: 'needs_trip_details',
      confidence: 'low',
      uncertaintyNote: 'Trip route or distance is required for deterministic fare calculation.',
    },
    citations: [],
    recommendedActions: [],
    complaintDraft: null,
    toolsInvoked: ['deterministic_fallback'],
  };
}

/**
 * Generate a natural, concise 1–2 sentence `spokenReply` in `'en'`, `'mr'`, or `'hi'`
 * strictly grounded in deterministic `assistResult.evaluation` or `expectedFareResult` figures.
 *
 * @param {object} params
 * @param {'en' | 'mr' | 'hi' | string} params.language
 * @param {'auto' | 'cab' | string} [params.mode='auto']
 * @param {Record<string, any>} params.assistResult
 * @param {Record<string, any>} [params.journeyState]
 * @returns {string}
 */
export function buildSpokenReply({ language = 'en', mode = 'auto', assistResult, journeyState = null }) {
  const lang = normalizeLanguage(language);
  const evaluation = assistResult?.evaluation;
  const extracted = assistResult?.extractedParams || {};
  const effectiveMode =
    assistResult?.mode || journeyState?.vehicleCategory || mode || 'auto';
  const origin = extracted.origin || journeyState?.pickup || '';
  const destination = extracted.destination || journeyState?.destination || '';
  const hasRoute = Boolean(origin && destination);
  const spokenComparison = fareSummary(journeyState || {},lang)
  if (spokenComparison && (effectiveMode==='cab' || (journeyState?.meterReading && !evaluation))) {
    const route = hasRoute ? origin + (lang==='hi'?' से ':lang==='mr'?' ते ':' to ') + destination + '. ' : ''
    return route + spokenComparison.spoken
  }

  if (!evaluation || typeof evaluation !== 'object') {
    const expectedInfo =
      assistResult?.expectedFareResult || journeyState?.expectedFareResult || null;
    if (expectedInfo && Number.isFinite(Number(expectedInfo.expectedFare)) && Number(expectedInfo.expectedFare) > 0) {
      const expFare = Number(expectedInfo.expectedFare);
      const fairLim = Number(expectedInfo.fairLimitWithDetour ?? Math.round(expFare * 1.1));
      const distKm = expectedInfo.distanceKm ?? extracted.distanceKm ?? journeyState?.distanceKm ?? null;

      if (lang === 'mr') {
        const prefix = hasRoute
          ? `${origin} ते ${destination} ${distKm !== null ? `${distKm} किमी प्रवासासाठी ` : ''}`
          : distKm !== null
            ? `${distKm} किमी प्रवासासाठी `
            : '';
        return `${prefix}अधिकृत पुणे आरटीओ अपेक्षित भाडे ${expFare} रुपये आहे आणि १० टक्के मार्ग सवलतीसह ${fairLim} रुपयांपर्यंत योग्य आहे. चालकाने वेगळी रक्कम मागितली असल्यास सांगा.`;
      }
      if (lang === 'hi') {
        const prefix = hasRoute
          ? `${origin} से ${destination} ${distKm !== null ? `${distKm} किमी यात्रा के लिए ` : ''}`
          : distKm !== null
            ? `${distKm} किमी यात्रा के लिए `
            : '';
        return `${prefix}आधिकारिक पुणे आरटीओ अपेक्षित किराया ${expFare} रुपये है और 10 प्रतिशत मार्ग छूट के साथ ${fairLim} रुपये तक उचित है। यदि ड्राइवर ने अलग राशि मांगी है तो बताएं।`;
      }
      const prefix = hasRoute
        ? `For ${origin} to ${destination}${distKm !== null ? ` (${distKm} km)` : ''}`
        : distKm !== null
          ? `For a ${distKm} km ride`
          : 'For this trip';
      return `${prefix}, the expected Pune RTO auto fare is ₹${expFare}, or up to ₹${fairLim} with a 10% route allowance. Share the amount demanded if you want to verify your actual fare.`;
    }

    if (lang === 'mr') {
      return 'कृपया प्रवासाचे पिकअप-ड्रॉप ठिकाण किंवा अंतर सांगा. त्यानंतर मी अधिकृत पुणे आरटीओ भाडे लगेच सांगेन.';
    }
    if (lang === 'hi') {
      return 'कृपया यात्रा का पिकअप-ड्रॉप स्थान या दूरी बताएं। इसके बाद मैं तुरंत आधिकारिक पुणे आरटीओ किराया बताऊंगा।';
    }
    return 'Please share your pickup and drop points or trip distance. I will immediately calculate the official Pune RTO fare.';
  }

  const tariffFare = Number(evaluation.tariffFare ?? evaluation.upfrontAppFare ?? 0);
  const fairLimit = Number(evaluation.fairLimit ?? tariffFare);
  const asked = Number(evaluation.asked ?? evaluation.demandedAmount ?? 0);
  const overFair = Number(evaluation.overFairLimit ?? Math.max(0, asked - fairLimit));
  const distanceKm = evaluation.distanceKm ?? extracted.distanceKm ?? journeyState?.distanceKm ?? null;
  const verdictCode = evaluation.verdictCode || (asked > fairLimit ? 'overcharge' : 'within_tariff');
  const unrecalibrated = evaluation.meter?.provided && evaluation.meter?.calibrated === false;

  if (effectiveMode === 'cab') {
    const summary = fareSummary({vehicleCategory:'cab',upfrontAppFare:journeyState?.upfrontAppFare ?? evaluation.upfrontAppFare ?? tariffFare,additionalCharges:journeyState?.additionalCharges,amountDemanded:journeyState?.amountDemanded ?? asked},lang)
    if(summary)return summary.spoken
  }

  // Auto-rickshaw mode (2 natural spoken sentences in target language)
  if (lang === 'mr') {
    const tripPrefix = hasRoute
      ? `${origin} ते ${destination} ${distanceKm !== null ? `${distanceKm} किमीसाठी ` : ''}`
      : distanceKm !== null
        ? `${distanceKm} किमी प्रवासासाठी `
        : '';
    const s1 = `${tripPrefix}अधिकृत पुणे आरटीओ भाडे ${tariffFare} रुपये आहे आणि १० टक्के मार्ग सवलतीसह ${fairLimit} रुपयांपर्यंत योग्य आहे.`;
    let s2;
    if (verdictCode === 'within_tariff') {
      s2 = `चालकाने मागितलेले ${asked} रुपये अधिकृत दराशी सुसंगत आहे.`;
    } else if (verdictCode === 'above_tariff') {
      s2 = `मागितलेले ${asked} रुपये अधिकृत दरापेक्षा थोडे जास्त आहे, तरी कृपया मीटर आणि दरपत्रक तपासा.`;
    } else {
      s2 = unrecalibrated
        ? `${asked} रुपये ही ${overFair} रुपयांची अतिरिक्त मागणी आहे आणि मीटर जुने दिसत असल्याने २८ फेब्रुवारी २०२७ पर्यंत अधिकृत दरपत्रक लागू राहील.`
        : `${asked} रुपये ही योग्य मर्यादेपेक्षा ${overFair} रुपयांनी जास्त मागणी आहे.`;
    }
    return `${s1} ${s2}`;
  }

  if (lang === 'hi') {
    const tripPrefix = hasRoute
      ? `${origin} से ${destination} ${distanceKm !== null ? `${distanceKm} किमी के लिए ` : ''}`
      : distanceKm !== null
        ? `${distanceKm} किमी यात्रा के लिए `
        : '';
    const s1 = `${tripPrefix}आधिकारिक पुणे आरटीओ किराया ${tariffFare} रुपये है और 10 प्रतिशत मार्ग छूट के साथ ${fairLimit} रुपये तक उचित है।`;
    let s2;
    if (verdictCode === 'within_tariff') {
      s2 = `ड्राइवर द्वारा मांगा गया ${asked} रुपये का किराया निर्धारित दर के अनुरूप है।`;
    } else if (verdictCode === 'above_tariff') {
      s2 = `मांगा गया ${asked} रुपये का किराया आधिकारिक दर से थोड़ा अधिक है, कृपया मीटर और टैरिफ कार्ड जांचें।`;
    } else {
      s2 = unrecalibrated
        ? `${asked} रुपये उचित सीमा से ${overFair} रुपये अधिक अंतर दर्शाता है और मीटर पुराना होने के कारण 28 फ़रवरी 2027 तक अस्थायी टैरिफ कार्ड लागू है।`
        : `${asked} रुपये उचित सीमा से ${overFair} रुपये अधिक अंतर दर्शाता है।`;
    }
    return `${s1} ${s2}`;
  }

  const tripPrefix = hasRoute
    ? `For ${origin} to ${destination}${distanceKm !== null ? ` (${distanceKm} km)` : ''}`
    : distanceKm !== null
      ? `For a ${distanceKm} km ride`
      : 'For this ride';
  const s1 = `${tripPrefix}, the official Pune RTO tariff is ₹${tariffFare} and fair up to ₹${fairLimit} with a 10% route allowance.`;
  let s2;
  if (verdictCode === 'within_tariff') {
    s2 = `Asking ₹${asked} appears consistent with the official tariff range.`;
  } else if (verdictCode === 'above_tariff') {
    s2 = `Asking ₹${asked} is slightly above the fair route limit, so verify the meter or official tariff card before paying.`;
  } else {
    s2 = unrecalibrated
      ? `Asking ₹${asked} is an overcharge of ₹${overFair} above the fair limit, and since the meter appears unrecalibrated the 1 Sep 2026 tariff card applies until 28 Feb 2027.`
      : `Asking ₹${asked} is an overcharge of ₹${overFair} above the fair limit.`;
  }
  return `${s1} ${s2}`;
}

function reconcileUpdatedJourneyState(mergedState, assistResult, resolvedLanguage) {
  const fromAgent =
    assistResult?.journeyState && typeof assistResult.journeyState === 'object'
      ? assistResult.journeyState
      : null;
  const extracted = assistResult?.extractedParams || {};
  const evaluation = assistResult?.evaluation || null;

  const combined = {
    ...mergedState,
    ...(fromAgent || {}),
    preferredLanguage: resolvedLanguage,
  };

  if (extracted.origin && !fromAgent?.pickup) combined.pickup = extracted.origin;
  if (extracted.destination && !fromAgent?.destination) combined.destination = extracted.destination;
  if (typeof extracted.distanceKm === 'number' && extracted.distanceKm > 0 && !fromAgent?.distanceKm) {
    combined.distanceKm = extracted.distanceKm;
  }
  if (typeof extracted.asked === 'number' && extracted.asked >= 0 && fromAgent?.amountDemanded === undefined) {
    combined.amountDemanded = extracted.asked;
  }
  if (typeof extracted.meter === 'number' && extracted.meter >= 0 && fromAgent?.meterReading === undefined) {
    combined.meterReading = extracted.meter;
  }
  if (
    typeof extracted.upfrontAppFare === 'number' &&
    extracted.upfrontAppFare >= 0 &&
    fromAgent?.upfrontAppFare === undefined
  ) {
    combined.upfrontAppFare = extracted.upfrontAppFare;
  }

  if (assistResult?.expectedFareResult) {
    combined.expectedFareResult = assistResult.expectedFareResult;
  } else if (!combined.expectedFareResult) {
    combined.expectedFareResult = computeExpectedFareSnapshot(combined, DEFAULT_TARIFF_CONFIG);
  }

  if (assistResult?.investigationResult) {
    combined.investigationResult = assistResult.investigationResult;
  } else if (evaluation && !combined.investigationResult) {
    const expectedFare = Number(evaluation.tariffFare ?? evaluation.upfrontAppFare ?? 0);
    const demanded = Number(evaluation.asked ?? combined.amountDemanded ?? 0);
    const diff = demanded - expectedFare;
    const unrecalibrated = evaluation.meter?.provided && evaluation.meter?.calibrated === false;
    const outcomeCode =
      unrecalibrated && evaluation.verdictCode !== 'overcharge'
        ? 'recalibration_issue'
        : evaluation.verdictCode === 'overcharge'
          ? 'fare_discrepancy'
          : 'consistent';
    combined.investigationResult = {
      outcomeCode,
      expectedFare,
      meterReading: combined.meterReading,
      amountDemanded: demanded,
      absoluteDifference: diff,
      percentageDifference: expectedFare > 0 ? Math.round((diff / expectedFare) * 1000) / 10 : null,
    };
  }

  return combined;
}

/**
 * Resolve the fare dispute investigation via injected `assistFn`/`investigateFn`,
 * dynamic `lib/fare-agent.js`, or built-in deterministic evaluation fallback.
 */
async function resolveVoiceInvestigation({
  recognizedText,
  language,
  mode,
  context,
  journeyState,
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
    journeyState,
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
      // Fall back cleanly when offline / missing GEMINI_API_KEY or expected-fare-only turn without `asked`
      if (!apiKey && (agentErr?.statusCode === 503 || agentErr?.statusCode === 400)) {
        return runStandaloneDeterministicAssist({
          recognizedText,
          language,
          mode,
          context,
          journeyState,
        });
      }
      throw agentErr;
    }
  }

  return runStandaloneDeterministicAssist({
    recognizedText,
    language,
    mode,
    context,
    journeyState,
  });
}

/**
 * Process a single multilingual passenger voice turn (`POST /api/agent/voice-session`).
 *
 * @param {object} params
 * @param {Record<string, unknown>} params.payload
 * @param {string} [params.apiKey]
 * @param {string} [params.mapsApiKey='']
 * @param {string} [params.model]
 * @param {string} [params.ttsModel]
 * @param {typeof fetch} [params.fetchFn=fetch]
 * @param {Function | null} [params.assistFn=null]
 * @param {Function | null} [params.investigateFn=null]
 * @param {number} [params.timeoutMs]
 * @param {number} [params.ttsTimeoutMs]
 * @param {number} [params.maxRetries]
 * @param {number} [params.baseDelayMs]
 * @param {ReturnType<import('./logger.js').createLogger>} [params.logger]
 */
export async function processVoiceTurn({
  payload,
  apiKey = '',
  mapsApiKey = '',
  model = defaultAppConfig.gemini.ocrModel,
  ttsModel = resolveTtsModel(),
  fetchFn = fetch,
  assistFn = null,
  investigateFn = null,
  timeoutMs = defaultAppConfig.timeouts.geminiVoiceMs,
  ttsTimeoutMs = DEFAULT_TTS_TIMEOUT_MS,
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

  const effectiveModel = resolveFlashModel(model);
  const effectiveAssistFn = assistFn || investigateFn || null;

  let recognizedText = validated.transcript;
  let geminiDetectedLang = null;
  let geminiExtractedFields = {};

  const initialBaseState = buildBaseJourneySnapshot(
    validated.journeyState,
    validated.context,
    validated.language,
    validated.mode,
  );

  if (!recognizedText && validated.audioData) {
    const transcription = await transcribeAudioWithGemini({
      audioData: validated.audioData,
      audioMimeType: validated.audioMimeType,
      languageHint: validated.language,
      mode: initialBaseState.vehicleCategory,
      journeyState: initialBaseState,
      apiKey,
      model: effectiveModel,
      fetchFn,
      timeoutMs,
      maxRetries,
      baseDelayMs,
      logger,
    });

    recognizedText = transcription.recognizedText;
    geminiDetectedLang = transcription.detectedLanguage;
    geminiExtractedFields = transcription.extractedFields || {};
  }

  recognizedText=recognizedText.replace(/^\s*(?:hey|hi|hello|हे|हॅलो)\s*[,!]?\s*(?:meter\s*check|मीटर\s*चेक)[\s,:.!।-]*/i,'').trim() || recognizedText;
  // Auto-detect language across pure & code-switched speech (mid-session switching supported)
  const resolvedLanguage = detectSpokenLanguage(
    recognizedText,
    validated.language,
    !validated.languageExplicit ? geminiDetectedLang : null,
  );

  const base = initialBaseState;
  const stop = screenRideTurn(recognizedText, resolvedLanguage, base.vehicleCategory || validated.mode,
    Boolean(base.pickup || base.destination || base.distanceKm || base.amountDemanded || base.meterReading || base.upfrontAppFare));
  if (stop) return {
    ...stop, recognizedText, bcp47: BCP47_MAP[resolvedLanguage],
    spokenAudioBase64: null, spokenAudioMimeType: 'audio/wav', assistResult: stop,
  };

  // Bind financial fields to their spoken roles before applying Gemini hints.
  // The parser below derives meter, app and demand amounts from the transcript.
  const verifiedFields = { ...geminiExtractedFields };
  delete verifiedFields.asked;
  delete verifiedFields.meter;
  delete verifiedFields.upfrontAppFare;
  const { journeyState: mergedJourneyState, context: mergedContext } = parseMultiTurnVoiceDelta(
    recognizedText,
    { ...initialBaseState, preferredLanguage: resolvedLanguage },
    verifiedFields,
  );
  const effectiveMode = mergedJourneyState.vehicleCategory || validated.mode;

  // Fast sub-second route + deterministic path for live audio turns (where Gemini already transcribed
  // and extracted trip fields) or low-latency browser voice turns (`tts: false`), avoiding 2 extra
  // sequential LLM round-trips when structured journey fields are already clear.
  const hasActionableTripFields = Boolean(
    (typeof mergedJourneyState.distanceKm === 'number' && mergedJourneyState.distanceKm > 0) ||
      (mergedJourneyState.pickup && mergedJourneyState.destination) ||
      (typeof mergedJourneyState.upfrontAppFare === 'number' &&
        mergedJourneyState.upfrontAppFare > 0 &&
        mergedJourneyState.amountDemanded !== null),
  );
  const useFastDeterministicPath =
    !effectiveAssistFn &&
    hasActionableTripFields &&
    (Boolean(validated.audioData) || !validated.ttsEnabled);

  if (
    useFastDeterministicPath &&
    mergedJourneyState.pickup &&
    mergedJourneyState.destination &&
    (!mergedJourneyState.distanceKm || mergedJourneyState.distanceKm <= 0) &&
    mapsApiKey
  ) {
    try {
      const { computeDrivingRoute } = await import('./maps-service.js');
      const liveRoute = await computeDrivingRoute({
        origin: mergedJourneyState.pickup,
        destination: mergedJourneyState.destination,
        originCoords: mergedJourneyState.pickupCoords || null,
        destinationCoords: mergedJourneyState.destinationCoords || null,
        apiKey: mapsApiKey,
        fetchFn,
        timeoutMs: 3_500,
        maxRetries: 0,
      });
      if (liveRoute && typeof liveRoute.distanceKm === 'number' && liveRoute.distanceKm > 0) {
        mergedJourneyState.distanceKm = liveRoute.distanceKm;
        mergedContext.distanceKm = liveRoute.distanceKm;
        if (liveRoute.durationMinutes) mergedJourneyState.durationMinutes = liveRoute.durationMinutes;
        if (liveRoute.durationText) mergedJourneyState.durationText = liveRoute.durationText;
        if (liveRoute.encodedPolyline) mergedJourneyState.encodedPolyline = liveRoute.encodedPolyline;
        if (liveRoute.routeBand) mergedJourneyState.routeBand = liveRoute.routeBand;
        if (liveRoute.originCoords) mergedJourneyState.pickupCoords = liveRoute.originCoords;
        if (liveRoute.destinationCoords) mergedJourneyState.destinationCoords = liveRoute.destinationCoords;
        if (liveRoute.suggestedZone === 'rural' || liveRoute.suggestedZone === 'urban') {
          mergedJourneyState.municipalZone = liveRoute.suggestedZone;
          mergedContext.zone = liveRoute.suggestedZone;
        }
      }
    } catch {
      // Keep corridor estimate fallback if live route times out
    }
  }

  const rawAssistResult = useFastDeterministicPath
    ? runStandaloneDeterministicAssist({
        recognizedText,
        language: resolvedLanguage,
        mode: effectiveMode,
        context: mergedContext,
        journeyState: mergedJourneyState,
      })
    : await resolveVoiceInvestigation({
        recognizedText,
        language: resolvedLanguage,
        mode: effectiveMode,
        context: mergedContext,
        journeyState: mergedJourneyState,
        apiKey,
        mapsApiKey,
        model: effectiveModel,
        fetchFn,
        assistFn: effectiveAssistFn,
        timeoutMs,
        maxRetries,
        baseDelayMs,
        logger,
      });

  const assistResult =
    rawAssistResult && typeof rawAssistResult === 'object' ? { ...rawAssistResult } : {};

  const updatedJourneyState = reconcileUpdatedJourneyState(
    mergedJourneyState,
    assistResult,
    resolvedLanguage,
  );

  if (!assistResult.expectedFareResult && updatedJourneyState.expectedFareResult) {
    assistResult.expectedFareResult = updatedJourneyState.expectedFareResult;
  }

  // Ensure complaintDraft is localized in target language if evaluation is present
  if (assistResult.evaluation && !assistResult.complaintDraft) {
    const route =
      updatedJourneyState.pickup && updatedJourneyState.destination
        ? `${updatedJourneyState.pickup} → ${updatedJourneyState.destination}`
        : '';
    assistResult.complaintDraft = buildMultilingualComplaint(
      {
        evaluation: assistResult.evaluation,
        mode: assistResult.mode || effectiveMode,
        language: resolvedLanguage,
        vehicleNumber: String(updatedJourneyState.vehicleRegistration || ''),
        route,
        rideDateTime: String(updatedJourneyState.rideDateTime || ''),
      },
      DEFAULT_TARIFF_CONFIG,
    );
  }

  const spokenReply = buildSpokenReply({
    language: resolvedLanguage,
    mode: effectiveMode,
    assistResult,
    journeyState: updatedJourneyState,
  });

  const ttsResult =
    validated.ttsEnabled && apiKey
      ? await synthesizeGeminiSpeech({
          text: spokenReply,
          apiKey,
          ttsModel,
          fetchFn,
          timeoutMs: ttsTimeoutMs,
          logger,
        })
      : { spokenAudioBase64: null, spokenAudioMimeType: 'audio/wav' };

  logger.info('voice.turn.completed', {
    language: resolvedLanguage,
    mode: effectiveMode,
    inputType: validated.transcript ? 'transcript' : 'audio',
    ttsGenerated: Boolean(ttsResult.spokenAudioBase64),
    verdictCode: assistResult?.evaluation?.verdictCode || null,
    toolsInvoked: Array.isArray(assistResult?.toolsInvoked) ? assistResult.toolsInvoked : [],
  });

  return {
    language: resolvedLanguage,
    bcp47: BCP47_MAP[resolvedLanguage],
    recognizedText,
    spokenReply,
    spokenAudioBase64: ttsResult.spokenAudioBase64,
    spokenAudioMimeType: ttsResult.spokenAudioMimeType || 'audio/wav',
    journeyState: updatedJourneyState,
    assistResult,
  };
}

export const processVoiceSession = processVoiceTurn;
