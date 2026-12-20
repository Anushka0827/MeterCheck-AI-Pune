/**
 * @file lib/plate-ocr.js
 * @description Server-side Gemini Vision OCR helper and deterministic Indian vehicle
 * registration parser for auto-rickshaw and cab number plate photos (`POST /api/ocr-plate`).
 * Photos are processed strictly in memory, never persisted, and never logged alongside
 * extracted registration numbers.
 */

import { defaultAppConfig } from '../config/app-config.js';
import { fetchWithReliability } from './fetch-with-retry.js';
import { validateOcrPayload } from './gemini-ocr.js';
import { defaultLogger, startTimer } from './logger.js';

export { validateOcrPayload };

/**
 * Official Indian State & Union Territory 2-letter registration prefixes
 * (including legacy codes OR, UA, TS alongside OD, UK, TG, LA).
 */
export const VALID_INDIAN_STATE_CODES = new Set([
  'AN',
  'AP',
  'AR',
  'AS',
  'BR',
  'CG',
  'CH',
  'DD',
  'DL',
  'DN',
  'GA',
  'GJ',
  'HP',
  'HR',
  'JH',
  'JK',
  'KA',
  'KL',
  'LA',
  'LD',
  'MH',
  'ML',
  'MN',
  'MP',
  'MZ',
  'NL',
  'OD',
  'OR',
  'PB',
  'PY',
  'RJ',
  'SK',
  'TG',
  'TN',
  'TR',
  'TS',
  'UA',
  'UK',
  'UP',
  'WB',
]);

/**
 * Pune metropolitan & Pune district RTO codes:
 * - MH-12: Pune City RTO
 * - MH-14: Pimpri-Chinchwad (PCMC) RTO
 * - MH-42: Baramati (Pune District) RTO
 * - MH-53: Pune South RTO
 */
export const PUNE_REGION_RTO_CODES = new Set(['MH-12', 'MH-14', 'MH-42', 'MH-53']);

const EMPTY_PLATE_RESULT = Object.freeze({
  plate: null,
  rtoCode: null,
  isPuneRegion: false,
});

// Standard Indian registration after stripping separators: SS + D{1,2} + L{1,3} + N{1,4}
const STANDARD_PLATE_RE = /^([A-Z]{2})(\d{1,2})([A-Z]{1,3})(\d{1,4})$/;

// Bharat (BH) national registration after stripping separators: YY + BH + N{4} + L{1,2}
const BHARAT_PLATE_RE = /^(\d{2})BH(\d{4})([A-Z]{1,2})$/;

const PLATE_OCR_PROMPT = [
  'You are reading a passenger photo of an Indian auto-rickshaw or cab to extract ONLY its official vehicle registration number plate (e.g., MH-12-AB-1234, MH-14-XY-9876, or Bharat series 24-BH-1234-AB).',
  'Ignore phone numbers, RTO/helpline stickers (such as 8275330101), driver badge/permit stencils, "Horn OK Please" or slogans, and fare meter digits.',
  'If ANY letter or digit on the registration plate is blurry, motion-blurred, obscured by glare or mud, occluded, or cut off, return plate: null and confidence: "low" and explain why in note.',
  'NEVER guess, extrapolate, or substitute wildcards/placeholders (like X, *, ?) for uncertain characters.',
  'Return JSON with keys: plate (string or null), confidence ("high" | "medium" | "low"), note (short 1-sentence explanation reminding the user to verify characters against the photo, or explaining why it is unreadable).',
].join(' ');

/**
 * Clean, validate, and normalize an Indian vehicle registration candidate string.
 *
 * - Standard plates normalize to `XX-00-XX-0000` (2-digit zero-padded district code,
 *   1-3 uppercase series letters, 4-digit zero-padded registration number).
 * - Bharat series plates normalize to `00-BH-0000-XX`.
 * - Rejects wildcards (`*`, `?`), placeholder masks (`XXXX`, `0000`), phone numbers,
 *   and partial or non-Indian strings.
 *
 * @param {unknown} rawPlate
 * @returns {{ plate: string | null, rtoCode: string | null, isPuneRegion: boolean }}
 */
export function parseIndianPlate(rawPlate) {
  if (typeof rawPlate !== 'string') {
    return { ...EMPTY_PLATE_RESULT };
  }

  const trimmed = rawPlate.trim();
  if (trimmed.length === 0 || trimmed.length > 32) {
    return { ...EMPTY_PLATE_RESULT };
  }

  // Reject any wildcards or unexpected punctuation (*, ?, _, #, /, brackets, etc.)
  if (!/^[A-Za-z0-9\s.-]+$/.test(trimmed)) {
    return { ...EMPTY_PLATE_RESULT };
  }

  const cleaned = trimmed.replace(/[\s.-]+/g, '').toUpperCase();

  // Reject masked X-placeholders such as MH-12-XX-XXXX or XXXX
  if (/X{3,}/.test(cleaned)) {
    return { ...EMPTY_PLATE_RESULT };
  }

  // 1. Check Bharat (BH) series: 24BH1234AA -> 24-BH-1234-AA
  const bhMatch = cleaned.match(BHARAT_PLATE_RE);
  if (bhMatch) {
    const [, yearCode, numberPart, seriesSuffix] = bhMatch;
    const yearNum = Number.parseInt(yearCode, 10);
    const serialNum = Number.parseInt(numberPart, 10);

    // BH series launched in 2021; serial 0000 is never issued; reject XX placeholder suffix
    if (yearNum < 21 || serialNum < 1 || seriesSuffix === 'XX') {
      return { ...EMPTY_PLATE_RESULT };
    }

    return {
      plate: `${yearCode}-BH-${numberPart}-${seriesSuffix}`,
      rtoCode: 'BH',
      isPuneRegion: false,
    };
  }

  // 2. Check standard State-RTO format: MH12AB1234 -> MH-12-AB-1234
  const stdMatch = cleaned.match(STANDARD_PLATE_RE);
  if (!stdMatch) {
    return { ...EMPTY_PLATE_RESULT };
  }

  const [, stateCode, districtRaw, seriesLetters, numberRaw] = stdMatch;
  if (!VALID_INDIAN_STATE_CODES.has(stateCode)) {
    return { ...EMPTY_PLATE_RESULT };
  }

  const districtNum = Number.parseInt(districtRaw, 10);
  const serialNum = Number.parseInt(numberRaw, 10);
  if (districtNum < 1 || districtNum > 99 || serialNum < 1) {
    return { ...EMPTY_PLATE_RESULT };
  }

  const paddedDistrict = districtRaw.padStart(2, '0');
  const paddedNumber = numberRaw.padStart(4, '0');
  const rtoCode = `${stateCode}-${paddedDistrict}`;

  return {
    plate: `${rtoCode}-${seriesLetters}-${paddedNumber}`,
    rtoCode,
    isPuneRegion: PUNE_REGION_RTO_CODES.has(rtoCode),
  };
}

/**
 * Normalize raw Gemini JSON output into the frozen `/api/ocr-plate` response contract.
 * Forces `confidence: 'low'` whenever `plate === null`. Never guesses partial plates.
 *
 * @param {unknown} raw
 * @returns {{
 *   plate: string | null,
 *   rtoCode: string | null,
 *   isPuneRegion: boolean,
 *   confidence: 'high' | 'medium' | 'low',
 *   note: string
 * }}
 */
export function normalizePlateOcrResult(raw) {
  if (!raw || typeof raw !== 'object') {
    return {
      plate: null,
      rtoCode: null,
      isPuneRegion: false,
      confidence: 'low',
      note: 'Number plate could not be parsed. Please enter the vehicle number manually.',
    };
  }

  const hadCandidateString = typeof raw.plate === 'string' && raw.plate.trim().length > 0;
  const parsed = parseIndianPlate(raw.plate);

  const validConfidence =
    raw.confidence === 'high' || raw.confidence === 'medium' || raw.confidence === 'low'
      ? raw.confidence
      : 'low';

  const confidence = parsed.plate === null ? 'low' : validConfidence;

  let note;
  if (parsed.plate === null && hadCandidateString) {
    note =
      'Complete Indian registration plate was not clearly readable. Please verify and enter manually.';
  } else if (typeof raw.note === 'string' && raw.note.trim().length > 0) {
    note = raw.note.trim().slice(0, 240);
  } else if (parsed.plate === null) {
    note = 'Could not read a complete number plate clearly. Please enter the vehicle number manually.';
  } else {
    note = 'Read from vehicle number plate; verify characters against photo before filing.';
  }

  return {
    plate: parsed.plate,
    rtoCode: parsed.rtoCode,
    isPuneRegion: parsed.isPuneRegion,
    confidence,
    note,
  };
}

/**
 * Call the Gemini Vision API (`generateContent`) to read an Indian vehicle registration plate.
 * Never logs the image bytes (`data`) or extracted `plate` value.
 *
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
export async function readPlateWithGemini({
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
                { text: PLATE_OCR_PROMPT },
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
                plate: { type: 'STRING', nullable: true },
                confidence: { type: 'STRING', enum: ['high', 'medium', 'low'] },
                note: { type: 'STRING' },
              },
              required: ['plate', 'confidence', 'note'],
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
    if (!err.statusCode) {
      err.statusCode = 502;
    }
    logger.logGeminiCall({
      operation: 'ocr.plate',
      model,
      durationMs: elapsed(),
      statusCode: err.statusCode,
      error: err,
    });
    throw err;
  }

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    const err = new Error(
      `Gemini plate OCR request failed (${response.status}): ${errText.slice(0, 180) || response.statusText}`,
    );
    err.statusCode = response.status === 429 ? 429 : response.status === 504 ? 504 : 502;
    logger.logGeminiCall({
      operation: 'ocr.plate',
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
      operation: 'ocr.plate',
      model,
      durationMs: elapsed(),
      statusCode: 200,
      retryCount: response.retryCount || 0,
      usageMetadata,
      confidence: 'low',
    });
    return {
      plate: null,
      rtoCode: null,
      isPuneRegion: false,
      confidence: 'low',
      note: 'No readable number plate text returned by OCR model. Please enter the vehicle number manually.',
    };
  }

  try {
    const parsed = JSON.parse(textPart);
    const normalized = normalizePlateOcrResult(parsed);
    logger.logGeminiCall({
      operation: 'ocr.plate',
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
      operation: 'ocr.plate',
      model,
      durationMs: elapsed(),
      statusCode: 200,
      retryCount: response.retryCount || 0,
      usageMetadata,
      confidence: 'low',
    });
    return {
      plate: null,
      rtoCode: null,
      isPuneRegion: false,
      confidence: 'low',
      note: 'OCR response could not be parsed cleanly. Please enter the vehicle number manually.',
    };
  }
}
