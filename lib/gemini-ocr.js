/**
 * @file lib/gemini-ocr.js
 * @description Server-side Gemini Vision OCR helper for auto-rickshaw meter photos.
 * Photos are processed strictly in memory, never logged or persisted, and guarded
 * with configurable request timeouts, bounded retries, and structured telemetry.
 */

import { defaultAppConfig } from '../config/app-config.js';
import { fetchWithReliability } from './fetch-with-retry.js';
import { defaultLogger, startTimer } from './logger.js';

export const ALLOWED_MIME_TYPES = new Set(defaultAppConfig.ocr.allowedMimeTypes);

export const MAX_IMAGE_BYTES = defaultAppConfig.limits.maxImageBytes; // 5 MB

const METER_OCR_PROMPT = [
  'You are reading a photo of a Pune / Pimpri-Chinchwad auto-rickshaw fare meter.',
  'Extract ONLY the fare amount in Indian Rupees (₹) displayed on the meter.',
  'Ignore distance (km), waiting time, clock time, phone numbers, or sticker numbers.',
  'If the fare display is blurry, obscured by glare, cut off, turned off, or not a fare meter, return fare: null and explain why in note.',
  'NEVER guess or extrapolate missing digits.',
  'Return JSON with keys: fare (number or null), confidence ("high" | "medium" | "low"), note (short 1-sentence explanation).',
].join(' ');

/**
 * Validate and normalize an incoming base64 meter image payload.
 * @param {{ imageBase64?: unknown, mimeType?: unknown }} payload
 */
export function validateOcrPayload(payload) {
  if (!payload || typeof payload !== 'object') {
    return { ok: false, status: 400, error: 'Request body must be a JSON object.' };
  }

  const { imageBase64, mimeType } = payload;

  if (typeof mimeType !== 'string' || !ALLOWED_MIME_TYPES.has(mimeType.toLowerCase())) {
    return {
      ok: false,
      status: 400,
      error: 'Unsupported image format. Please upload a JPEG, PNG, WebP, or HEIC photo.',
    };
  }

  if (typeof imageBase64 !== 'string' || imageBase64.trim().length === 0) {
    return { ok: false, status: 400, error: 'Missing base64 image data.' };
  }

  // Strip optional data-URL prefix if a caller sends one
  const cleanedBase64 = imageBase64.replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleanedBase64)) {
    return { ok: false, status: 400, error: 'Invalid base64 image encoding.' };
  }

  const estimatedBytes = Math.floor((cleanedBase64.length * 3) / 4);
  if (estimatedBytes > MAX_IMAGE_BYTES) {
    return {
      ok: false,
      status: 413,
      error: 'Image exceeds the 5 MB limit. Please upload a smaller photo.',
    };
  }

  return {
    ok: true,
    mimeType: mimeType.toLowerCase(),
    data: cleanedBase64,
  };
}

/**
 * Normalize Gemini's JSON OCR response into { fare, confidence, note }.
 * @param {unknown} raw
 * @returns {{ fare: number | null, confidence: 'high' | 'medium' | 'low', note: string }}
 */
export function normalizeOcrResult(raw) {
  if (!raw || typeof raw !== 'object') {
    return {
      fare: null,
      confidence: 'low',
      note: 'Meter reading could not be parsed. Please enter the fare manually.',
    };
  }

  const candidateFare = raw.fare;
  const fare =
    typeof candidateFare === 'number' &&
    Number.isFinite(candidateFare) &&
    candidateFare >= 0 &&
    candidateFare <= defaultAppConfig.ocr.maxFareRupees
      ? Math.round(candidateFare * 100) / 100
      : null;

  const validConfidence =
    raw.confidence === 'high' || raw.confidence === 'medium' || raw.confidence === 'low'
      ? raw.confidence
      : 'low';

  const note =
    typeof raw.note === 'string' && raw.note.trim().length > 0
      ? raw.note.trim().slice(0, 240)
      : fare === null
        ? 'Could not read a clear fare amount from this photo.'
        : 'Read from meter display. Please check against the photo.';

  return {
    fare,
    confidence: fare === null && validConfidence === 'high' ? 'low' : validConfidence,
    note,
  };
}

/**
 * Call the Gemini Vision API to read an auto-rickshaw meter photo.
 * @param {object} params
 * @param {string} params.data - Pure base64 image bytes
 * @param {string} params.mimeType
 * @param {string} params.apiKey
 * @param {string} [params.model]
 * @param {typeof fetch} [params.fetchFn=fetch]
 * @param {number} [params.timeoutMs]
 * @param {number} [params.maxRetries]
 * @param {number} [params.baseDelayMs]
 * @param {ReturnType<import('./logger.js').createLogger>} [params.logger]
 */
export async function readMeterWithGemini({
  data,
  mimeType,
  apiKey,
  model = defaultAppConfig.gemini.ocrModel,
  fetchFn = fetch,
  timeoutMs = defaultAppConfig.timeouts.geminiOcrMs,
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
                { text: METER_OCR_PROMPT },
                {
                  inline_data: {
                    mime_type: mimeType,
                    data,
                  },
                },
              ],
            },
          ],
          generationConfig: {
            temperature: defaultAppConfig.gemini.generation.ocr.temperature,
            responseMimeType: defaultAppConfig.gemini.generation.ocr.responseMimeType,
            responseSchema: {
              type: 'OBJECT',
              properties: {
                fare: { type: 'NUMBER', nullable: true },
                confidence: { type: 'STRING', enum: ['high', 'medium', 'low'] },
                note: { type: 'STRING' },
              },
              required: ['fare', 'confidence', 'note'],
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
      operation: 'ocr.meter',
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
      `Gemini OCR request failed (${response.status}): ${errText.slice(0, 180) || response.statusText}`,
    );
    err.statusCode = response.status === 429 ? 429 : 502;
    logger.logGeminiCall({
      operation: 'ocr.meter',
      model,
      durationMs: elapsed(),
      statusCode: response.status,
      retryCount: response.retryCount || 0,
      error: err,
    });
    throw err;
  }

  const payload = await response.json();
  const usageMetadata = payload?.usageMetadata || null;
  const textPart = payload?.candidates?.[0]?.content?.parts?.[0]?.text;

  if (typeof textPart !== 'string') {
    logger.logGeminiCall({
      operation: 'ocr.meter',
      model,
      durationMs: elapsed(),
      statusCode: 200,
      retryCount: response.retryCount || 0,
      usageMetadata,
      confidence: 'low',
    });
    return {
      fare: null,
      confidence: 'low',
      note: 'No readable text returned by OCR model. Please enter the meter fare manually.',
    };
  }

  try {
    const parsed = JSON.parse(textPart);
    const normalized = normalizeOcrResult(parsed);
    logger.logGeminiCall({
      operation: 'ocr.meter',
      model,
      durationMs: elapsed(),
      statusCode: 200,
      retryCount: response.retryCount || 0,
      usageMetadata,
      confidence: normalized.confidence,
    });
    return normalized;
  } catch {
    logger.logGeminiCall({
      operation: 'ocr.meter',
      model,
      durationMs: elapsed(),
      statusCode: 200,
      retryCount: response.retryCount || 0,
      usageMetadata,
      confidence: 'low',
    });
    return {
      fare: null,
      confidence: 'low',
      note: 'OCR response could not be parsed cleanly. Please enter the meter fare manually.',
    };
  }
}
