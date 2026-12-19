/**
 * @file lib/logger.js
 * @description Structured JSON logger for MeterCheck AI with correlation IDs,
 * execution timing, sanitized tool-call tracing, Gemini token/latency telemetry,
 * and mandatory sensitive-data redaction (never logs images, audio, API keys,
 * license plates, phone numbers, personal conversations, or precise coordinates).
 */

import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';

export const LOG_LEVELS = Object.freeze({
  DEBUG: 10,
  INFO: 20,
  WARN: 30,
  ERROR: 40,
});

const SECRET_KEYS = new Set([
  'apikey',
  'api_key',
  'x-goog-api-key',
  'gemini_api_key',
  'google_maps_api_key',
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'token',
  'accesstoken',
  'access_token',
  'refreshtoken',
  'refresh_token',
  'secret',
  'client_secret',
  'password',
]);

const MEDIA_KEYS = new Set([
  'imagebase64',
  'image_base64',
  'audiobase64',
  'audio_base64',
  'pcmdata',
  'pcm_data',
  'inline_data',
  'inlinedata',
  'rawimage',
  'rawaudio',
  'voiceaudio',
  'filebytes',
]);

const PLATE_KEYS = new Set([
  'vehiclenumber',
  'vehicle_number',
  'platenumber',
  'plate_number',
  'registrationnumber',
  'registration_number',
  'normalizedplate',
  'plate',
]);

const PII_CONVERSATION_KEYS = new Set([
  'passengermobile',
  'passenger_mobile',
  'passengername',
  'passenger_name',
  'mobile',
  'phone',
  'phonenumber',
  'phone_number',
  'complainttext',
  'complaint_text',
  'complaintdraft',
  'complaint_draft',
  'transcript',
  'rawtranscript',
  'recognizedtext',
  'recognized_text',
  'spokenreply',
  'spoken_reply',
  'query',
  'userprompt',
  'user_prompt',
  'conversation',
  'messages',
  'contents',
]);

const LOCATION_KEYS = new Set([
  'lat',
  'lng',
  'lon',
  'latitude',
  'longitude',
  'origincoords',
  'destinationcoords',
  'coords',
  'coordinates',
  'origin',
  'destination',
  'pickup',
  'drop',
  'route',
  'address',
  'startlocation',
  'endlocation',
]);

const DATA_URL_RE = /data:(?:image|audio|video|application)\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+/gi;
const GOOGLE_API_KEY_RE = /\bAIza[0-9A-Za-z_-]{20,}\b/g;
const BEARER_TOKEN_RE = /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi;
const QUERY_SECRET_RE = /([?&](?:key|api_key|apikey|token|access_token|signature)=)[^&\s]+/gi;
const QUERY_COORDS_RE = /([?&](?:lat|lng|lon|latitude|longitude|q|origin|destination)=)[^&\s]+/gi;
// Matches standard & Bharat-series Indian vehicle plates like MH-12-AB-1234, MH14XY987, 24-BH-1234-AB (excluding UUIDs)
const INDIAN_PLATE_RE =
  /\b(?:[A-Z]{2}[-\s]?\d{1,2}[-\s]?[A-Z]{1,3}[-\s]?\d{3,4}|\d{2}[-\s]?BH[-\s]?\d{4}[-\s]?[A-Z]{1,2})\b(?![-][0-9a-f]{4}[-][0-9a-f]{4}[-])/gi;
// Matches Indian 10-digit mobile numbers with optional +91 / 91 prefix (excluding known RTO helpline 8275330101)
const INDIAN_MOBILE_RE = /(?:\+91[-\s]?)?\b[6-9]\d{9}\b/g;
// Matches decimal coordinate pairs like "18.5913, 73.7389"
const COORD_PAIR_RE = /\b-?\d{1,2}\.\d{3,}\s*,\s*-?\d{1,3}\.\d{3,}\b/g;
// Matches long unspaced base64 payloads (>= 96 chars)
const LONG_BASE64_RE = /\b[A-Za-z0-9+/]{96,}={0,2}\b/g;

const PUBLIC_HELPLINES = new Set(['8275330101', '918275330101']);

/**
 * Redact secrets, media blobs, vehicle plates, phone numbers, and precise coordinates inside a string.
 * @param {string} text
 * @returns {string}
 */
export function redactString(text) {
  if (typeof text !== 'string' || text.length === 0) return text;

  let sanitized = text
    .replace(DATA_URL_RE, '[REDACTED_MEDIA]')
    .replace(GOOGLE_API_KEY_RE, '[REDACTED_API_KEY]')
    .replace(BEARER_TOKEN_RE, 'Bearer [REDACTED_TOKEN]')
    .replace(QUERY_SECRET_RE, '$1[REDACTED_SECRET]')
    .replace(QUERY_COORDS_RE, '$1[REDACTED_LOCATION]')
    .replace(COORD_PAIR_RE, '[REDACTED_COORDS]')
    .replace(INDIAN_PLATE_RE, '[REDACTED_PLATE]')
    .replace(LONG_BASE64_RE, '[REDACTED_BASE64]');

  sanitized = sanitized.replace(INDIAN_MOBILE_RE, (match) => {
    const digitsOnly = match.replace(/\D/g, '');
    if (PUBLIC_HELPLINES.has(digitsOnly)) return match;
    return '[REDACTED_PHONE]';
  });

  return sanitized;
}

function classifySensitiveKey(key) {
  const normalized = String(key).trim().toLowerCase();
  if (SECRET_KEYS.has(normalized)) return '[REDACTED_SECRET]';
  if (MEDIA_KEYS.has(normalized)) return '[REDACTED_MEDIA]';
  if (PLATE_KEYS.has(normalized)) return '[REDACTED_PLATE]';
  if (PII_CONVERSATION_KEYS.has(normalized)) return '[REDACTED_PII]';
  if (LOCATION_KEYS.has(normalized)) return '[REDACTED_LOCATION]';
  if (
    normalized.endsWith('apikey') ||
    normalized.endsWith('api_key') ||
    normalized.endsWith('secret') ||
    normalized.endsWith('token') ||
    normalized.endsWith('password')
  ) {
    return '[REDACTED_SECRET]';
  }
  if (normalized.endsWith('base64')) {
    return '[REDACTED_MEDIA]';
  }
  return null;
}

/**
 * Recursively sanitize any value so it is safe to serialize into structured logs.
 * @param {unknown} value
 * @param {WeakSet<object>} [seen]
 * @param {number} [depth=0]
 * @returns {unknown}
 */
export function redactSensitive(value, seen = new WeakSet(), depth = 0) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'string') return redactString(value);
  if (typeof value === 'function') return '[Function]';

  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return `[REDACTED_BINARY:${value.byteLength}B]`;
  }

  if (depth > 6) {
    return '[Truncated]';
  }

  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactString(value.message || ''),
      ...(value.statusCode !== undefined ? { statusCode: value.statusCode } : {}),
      ...(value.code !== undefined ? { code: value.code } : {}),
    };
  }

  if (typeof value === 'object') {
    if (seen.has(value)) return '[Circular]';
    seen.add(value);

    if (Array.isArray(value)) {
      return value.slice(0, 30).map((item) => redactSensitive(item, seen, depth + 1));
    }

    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const keyRedaction = classifySensitiveKey(k);
      if (keyRedaction) {
        out[k] = keyRedaction;
      } else if (
        k.toLowerCase() === 'data' &&
        typeof v === 'string' &&
        v.length > 48 &&
        /^[A-Za-z0-9+/=\s]+$/.test(v)
      ) {
        out[k] = '[REDACTED_MEDIA]';
      } else {
        out[k] = redactSensitive(v, seen, depth + 1);
      }
    }
    return out;
  }

  return String(value);
}

/**
 * Generate a random UUID v4 request correlation ID.
 * @returns {string}
 */
export function createCorrelationId() {
  return crypto.randomUUID();
}

/**
 * Extract a validated `x-request-id` / `x-correlation-id` header or generate a new one.
 * @param {import('node:http').IncomingMessage | { headers?: Record<string, unknown> } | undefined} req
 * @returns {string}
 */
export function resolveCorrelationId(req) {
  const raw =
    req?.headers?.['x-request-id'] ||
    req?.headers?.['x-correlation-id'] ||
    '';
  const candidate = Array.isArray(raw) ? raw[0] : String(raw || '').trim();
  if (/^[A-Za-z0-9._-]{8,64}$/.test(candidate)) {
    return candidate;
  }
  return createCorrelationId();
}

/**
 * Start a high-resolution execution timer returning elapsed milliseconds.
 * @returns {() => number}
 */
export function startTimer() {
  const start = performance.now();
  return () => Math.round((performance.now() - start) * 100) / 100;
}

/**
 * Strip query strings and redact path tokens before logging a URL path.
 * @param {string} rawUrl
 * @returns {string}
 */
export function sanitizeRequestPath(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || '/'), 'http://localhost');
    return redactString(decodeURIComponent(parsed.pathname));
  } catch {
    return '/';
  }
}

/**
 * Create a structured JSON logger with child-context inheritance and strict redaction.
 * @param {object} [options]
 * @param {'DEBUG' | 'INFO' | 'WARN' | 'ERROR'} [options.level='INFO']
 * @param {Record<string, unknown>} [options.baseContext={}]
 * @param {(entry: Record<string, unknown>, serialized: string) => void} [options.sink]
 * @param {() => string} [options.clock]
 */
export function createLogger({
  level = 'INFO',
  baseContext = {},
  sink,
  clock = () => new Date().toISOString(),
} = {}) {
  const normalizedLevel = String(level || 'INFO').toUpperCase();
  const minThreshold = LOG_LEVELS[normalizedLevel] ?? LOG_LEVELS.INFO;
  const sanitizedBase = redactSensitive(baseContext) || {};

  const defaultSink = (entry, serialized) => {
    if (entry.level === 'ERROR' || entry.level === 'WARN') {
      console.error(serialized);
    } else {
      console.log(serialized);
    }
  };

  const writeFn = sink || defaultSink;

  function emit(entryLevel, event, meta = {}) {
    const numeric = LOG_LEVELS[entryLevel] ?? LOG_LEVELS.INFO;
    if (numeric < minThreshold) return null;

    const sanitizedMeta =
      meta && typeof meta === 'object' ? redactSensitive(meta) : { detail: redactSensitive(meta) };

    const record = {
      timestamp: clock(),
      level: entryLevel,
      service: 'metercheck-ai',
      event: redactString(String(event || 'log')),
      ...sanitizedBase,
      ...(sanitizedMeta && typeof sanitizedMeta === 'object' ? sanitizedMeta : {}),
    };

    const serialized = JSON.stringify(record);
    writeFn(record, serialized);
    return record;
  }

  return Object.freeze({
    level: normalizedLevel,

    debug(event, meta) {
      return emit('DEBUG', event, meta);
    },
    info(event, meta) {
      return emit('INFO', event, meta);
    },
    warn(event, meta) {
      return emit('WARN', event, meta);
    },
    error(event, meta) {
      return emit('ERROR', event, meta);
    },

    /**
     * Create a child logger bound to additional context (e.g., `{ correlationId, module }`).
     * @param {Record<string, unknown>} childContext
     */
    child(childContext = {}) {
      return createLogger({
        level: normalizedLevel,
        baseContext: { ...sanitizedBase, ...(redactSensitive(childContext) || {}) },
        sink: writeFn,
        clock,
      });
    },

    /**
     * Record a sanitized agent / deterministic tool invocation trace.
     * Logs arg keys and safe numeric/boolean summary fields without raw PII/locations.
     */
    traceToolCall({ toolName, args = {}, status = 'ok', durationMs, resultSummary = {}, error }) {
      const argKeys = args && typeof args === 'object' ? Object.keys(args).sort() : [];
      const levelToUse = error || status === 'error' ? 'WARN' : 'INFO';
      return emit(levelToUse, 'tool.call', {
        toolName: String(toolName || 'unknown'),
        argKeys,
        status,
        ...(typeof durationMs === 'number' ? { durationMs } : {}),
        resultSummary,
        ...(error ? { error } : {}),
      });
    },

    /**
     * Record Gemini model latency, retry count, and token usage metadata without prompt/media content.
     */
    logGeminiCall({
      operation,
      model,
      durationMs,
      statusCode = 200,
      retryCount = 0,
      usageMetadata = null,
      confidence = undefined,
      error = undefined,
    }) {
      const tokens = usageMetadata
        ? {
            promptTokens: Number(usageMetadata.promptTokenCount || 0),
            candidatesTokens: Number(usageMetadata.candidatesTokenCount || 0),
            totalTokens: Number(usageMetadata.totalTokenCount || 0),
          }
        : undefined;

      const levelToUse = error || statusCode >= 400 ? 'WARN' : 'INFO';
      return emit(levelToUse, 'gemini.call', {
        operation: String(operation || 'generateContent'),
        model: String(model || 'unknown'),
        statusCode,
        ...(typeof durationMs === 'number' ? { durationMs } : {}),
        retryCount,
        ...(tokens ? { tokens } : {}),
        ...(confidence !== undefined ? { confidence } : {}),
        ...(error ? { error } : {}),
      });
    },

    /**
     * Record HTTP API request completion latency and status without query/body PII.
     */
    logRequest({ method, url, statusCode, durationMs, rateLimitRemaining, error }) {
      const path = sanitizeRequestPath(url);
      const levelToUse = statusCode >= 500 ? 'ERROR' : statusCode >= 400 ? 'WARN' : 'INFO';
      return emit(levelToUse, 'http.request', {
        method: String(method || 'GET'),
        path,
        statusCode,
        ...(typeof durationMs === 'number' ? { durationMs } : {}),
        ...(rateLimitRemaining !== undefined ? { rateLimitRemaining } : {}),
        ...(error ? { error } : {}),
      });
    },
  });
}

export const defaultLogger = createLogger({
  level: process.env.LOG_LEVEL || (process.env.NODE_ENV === 'test' ? 'ERROR' : 'INFO'),
});
