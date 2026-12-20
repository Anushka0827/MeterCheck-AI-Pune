/**
 * @file lib/storage-repo.js
 * @description Zero-dependency persistence repository for MeterCheck AI supporting
 * Google Cloud Firestore REST v1 with automatic non-blocking in-memory fallback,
 * HMAC-SHA256 session ownership isolation, strict journey opt-in enforcement,
 * deterministic journey deduplication, and PII/coordinate/media/secret stripping.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultAppConfig, SUPPORTED_LANGUAGES } from '../config/app-config.js';
import { fetchWithReliability } from './fetch-with-retry.js';
import { defaultLogger, redactString } from './logger.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const TARIFF_JSON_PATH = path.resolve(__dirname, '..', 'config', 'tariff.json');

export const DEFAULT_TARIFF_ID = 'pune-auto-2026-09-01';

// Process-scoped ephemeral fallback secret so default handler calls share one key per process.
const EPHEMERAL_PROCESS_SECRET = crypto.randomBytes(32).toString('hex');

const UID_PATTERN = /^[a-zA-Z0-9_-]{3,64}$/;
const DOC_ID_PATTERN = /^[a-zA-Z0-9_-]{2,80}$/;

const COORD_IN_TEXT_RE = /\(?\s*-?\d{1,2}\.\d{3,}\s*,\s*-?\d{1,3}\.\d{3,}\s*\)?/g;
const DATA_URI_RE = /data:(?:image|audio|video|application)\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+/gi;
const API_KEY_RE = /\bAIza[0-9A-Za-z_-]{20,}\b/g;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi;
const QUERY_SECRET_RE = /([?&](?:key|api_key|apikey|token|access_token|signature)=)[^&\s]+/gi;
const LONG_BASE64_RE = /\b[A-Za-z0-9+/]{80,}={0,2}\b/g;

const FORBIDDEN_PREF_KEYS = new Set([
  'lat',
  'lng',
  'lon',
  'latitude',
  'longitude',
  'coords',
  'coordinates',
  'origincoords',
  'destinationcoords',
  'pickupcoords',
  'photo',
  'meterphoto',
  'platephoto',
  'imagebase64',
  'image_base64',
  'audiobase64',
  'audio_base64',
  'rawimage',
  'rawaudio',
  'pcmdata',
  'apikey',
  'api_key',
  'gemini_api_key',
  'google_maps_api_key',
  'browserapikey',
  'token',
  'sessiontoken',
  'secret',
  'password',
  'authorization',
  'vehicleregistration',
  'platenumber',
  'phone',
  'mobile',
]);

let cachedLocalTariff = null;
function loadVerifiedLocalTariff() {
  if (cachedLocalTariff) return cachedLocalTariff;
  try {
    const raw = fs.readFileSync(TARIFF_JSON_PATH, 'utf8');
    cachedLocalTariff = Object.freeze(JSON.parse(raw));
    return cachedLocalTariff;
  } catch {
    return null;
  }
}

function createHttpError(statusCode, message, code) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
}

function hashShort(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex').slice(0, 10);
}

/**
 * Strip raw coordinates, base64 media blobs, and API keys/tokens from free-form text.
 * @param {unknown} raw
 * @param {number} [maxLen=160]
 * @returns {string}
 */
export function stripSensitiveText(raw, maxLen = 160) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(DATA_URI_RE, '')
    .replace(API_KEY_RE, '')
    .replace(BEARER_RE, '')
    .replace(QUERY_SECRET_RE, '')
    .replace(COORD_IN_TEXT_RE, '')
    .replace(LONG_BASE64_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.slice(0, maxLen);
}

function normalizeLanguageCode(raw) {
  const candidate = String(raw || '').trim().toLowerCase();
  return SUPPORTED_LANGUAGES.includes(candidate) ? candidate : 'en';
}

function sanitizeDisplayName(raw) {
  const cleaned = stripSensitiveText(raw, 80).replace(/[<>]/g, '').trim();
  return cleaned;
}

function sanitizePreferences(rawPrefs) {
  if (!rawPrefs || typeof rawPrefs !== 'object' || Array.isArray(rawPrefs)) {
    return {};
  }
  const safe = {};
  const entries = Object.entries(rawPrefs).slice(0, 20);
  for (const [key, val] of entries) {
    const normKey = String(key).trim();
    if (!normKey || normKey.length > 48) continue;
    const lower = normKey.toLowerCase();
    if (
      FORBIDDEN_PREF_KEYS.has(lower) ||
      lower.endsWith('key') ||
      lower.endsWith('token') ||
      lower.endsWith('secret') ||
      lower.endsWith('base64') ||
      lower.includes('coord')
    ) {
      continue;
    }
    if (typeof val === 'boolean') {
      safe[normKey] = val;
    } else if (typeof val === 'number' && Number.isFinite(val)) {
      safe[normKey] = val;
    } else if (typeof val === 'string') {
      safe[normKey] = stripSensitiveText(val, 120);
    }
  }
  return safe;
}

function buildCoarseLocationLabel(rawPlace) {
  if (!rawPlace) return '';
  if (typeof rawPlace === 'object') {
    const labelCandidate = rawPlace.name || rawPlace.label || rawPlace.area || '';
    return stripSensitiveText(labelCandidate, 80);
  }
  if (typeof rawPlace === 'string') {
    const hadCoords = COORD_IN_TEXT_RE.test(rawPlace);
    COORD_IN_TEXT_RE.lastIndex = 0;
    const stripped = stripSensitiveText(rawPlace, 80).replace(/^[-–—,\s]+|[-–—,\s]+$/g, '');
    if (!stripped && hadCoords) return 'Pinned location';
    return stripped;
  }
  return '';
}

function buildCoarseRouteSummary(input = {}) {
  if (typeof input.routeSummary === 'string' && input.routeSummary.trim().length > 0) {
    const parts = input.routeSummary.split(/\s*(?:->|→|—| to )\s*/i);
    if (parts.length >= 2) {
      const fromLabel = buildCoarseLocationLabel(parts[0]) || 'Origin';
      const toLabel = buildCoarseLocationLabel(parts.slice(1).join(' - ')) || 'Destination';
      return `${fromLabel} -> ${toLabel}`.slice(0, 180);
    }
    const single = stripSensitiveText(input.routeSummary, 180);
    if (single) return single;
  }

  const pickup =
    buildCoarseLocationLabel(input.pickup) ||
    buildCoarseLocationLabel(input.origin) ||
    buildCoarseLocationLabel(input.originLabel);
  const destination =
    buildCoarseLocationLabel(input.destination) ||
    buildCoarseLocationLabel(input.drop) ||
    buildCoarseLocationLabel(input.destinationLabel);

  if (pickup && destination) {
    return `${pickup} -> ${destination}`.slice(0, 180);
  }
  if (pickup) return `${pickup} -> Destination`.slice(0, 180);
  if (destination) return `Origin -> ${destination}`.slice(0, 180);
  return 'Pune local trip';
}

function parseFiniteNonNegativeNumber(val, fallback = null) {
  if (val === null || val === undefined || val === '') return fallback;
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return Math.round(num * 100) / 100;
}

function parseFiniteSignedNumber(val, fallback = null) {
  if (val === null || val === undefined || val === '') return fallback;
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.round(num * 100) / 100;
}

function normalizeJourneyDate(rawDate, nowIso) {
  const candidate = stripSensitiveText(String(rawDate ?? ''), 40);
  if (!candidate) {
    return nowIso.slice(0, 10);
  }
  return candidate;
}

/**
 * Compute deterministic deduplication fingerprint across canonical journey dimensions:
 * `vehicleType|routeSummary|distanceKm|journeyDate|expectedFare|demandedFare`
 * @param {object} record
 * @returns {string}
 */
export function computeJourneyFingerprint({
  vehicleType,
  routeSummary,
  distanceKm,
  journeyDate,
  expectedFare,
  demandedFare,
}) {
  const canonical = [
    String(vehicleType || 'auto').trim().toLowerCase(),
    String(routeSummary || '').trim().toLowerCase(),
    distanceKm === null || distanceKm === undefined ? '' : String(Number(distanceKm)),
    String(journeyDate || '').trim(),
    expectedFare === null || expectedFare === undefined ? '' : String(Number(expectedFare)),
    demandedFare === null || demandedFare === undefined ? '' : String(Number(demandedFare)),
  ].join('|');

  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 32);
}

/**
 * Sanitize and normalize a journey input payload, strictly stripping raw coordinates,
 * photos, audio blobs, vehicle registration PII, and secret keys.
 * @param {object} rawInput
 * @param {object} [options]
 * @param {string} [options.nowIso]
 * @param {string} [options.existingId]
 * @param {string} [options.existingCreatedAt]
 */
export function sanitizeJourneyRecord(
  rawInput = {},
  { nowIso = new Date().toISOString(), existingId = null, existingCreatedAt = null } = {},
) {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    throw createHttpError(400, 'Journey payload must be a JSON object.', 'INVALID_JOURNEY');
  }

  const rawVehicle = String(rawInput.vehicleType || rawInput.vehicleCategory || 'auto')
    .trim()
    .toLowerCase();
  const vehicleType = rawVehicle === 'cab' ? 'cab' : 'auto';

  const routeSummary = buildCoarseRouteSummary(rawInput);
  const distanceKm = parseFiniteNonNegativeNumber(rawInput.distanceKm, 0);
  const journeyDate = normalizeJourneyDate(
    rawInput.journeyDate || rawInput.rideDateTime,
    nowIso,
  );

  const expectedFare = parseFiniteNonNegativeNumber(
    rawInput.expectedFare ?? rawInput.expectedFareResult?.expectedFare,
    null,
  );
  const meterFare = parseFiniteNonNegativeNumber(
    rawInput.meterFare ?? rawInput.meterReading,
    null,
  );
  const demandedFare = parseFiniteNonNegativeNumber(
    rawInput.demandedFare ?? rawInput.amountDemanded,
    null,
  );

  const explicitDiff = parseFiniteSignedNumber(
    rawInput.fareDifference ?? rawInput.investigationResult?.absoluteDifference,
    null,
  );
  const fareDifference =
    explicitDiff !== null
      ? explicitDiff
      : demandedFare !== null && expectedFare !== null
        ? Math.round((demandedFare - expectedFare) * 100) / 100
        : null;

  const rawStatus =
    rawInput.verificationStatus ||
    rawInput.investigationResult?.outcomeCode ||
    rawInput.investigationResult?.outcome ||
    'checked';
  const verificationStatus = stripSensitiveText(String(rawStatus), 64) || 'checked';

  const defaultTariffVersion = vehicleType === 'cab' ? 'cab-booking-quote' : '2026-09-01';
  const tariffVersion =
    stripSensitiveText(String(rawInput.tariffVersion || defaultTariffVersion), 40) ||
    defaultTariffVersion;

  const fingerprint = computeJourneyFingerprint({
    vehicleType,
    routeSummary,
    distanceKm,
    journeyDate,
    expectedFare,
    demandedFare,
  });

  const candidateId =
    existingId ||
    (typeof rawInput.journeyId === 'string' && DOC_ID_PATTERN.test(rawInput.journeyId.trim())
      ? rawInput.journeyId.trim()
      : `jrn_${fingerprint.slice(0, 20)}`);

  return {
    journeyId: candidateId,
    vehicleType,
    routeSummary,
    distanceKm,
    journeyDate,
    expectedFare,
    meterFare,
    demandedFare,
    fareDifference,
    verificationStatus,
    tariffVersion,
    fingerprint,
    createdAt: existingCreatedAt || nowIso,
    updatedAt: nowIso,
  };
}

/**
 * Convert a plain JS value to Firestore REST v1 Value format.
 * @param {unknown} value
 */
export function toFirestoreValue(value) {
  if (value === null || value === undefined) {
    return { nullValue: null };
  }
  if (typeof value === 'boolean') {
    return { booleanValue: value };
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return { nullValue: null };
    if (Number.isInteger(value)) {
      return { integerValue: String(value) };
    }
    return { doubleValue: value };
  }
  if (typeof value === 'string') {
    return { stringValue: value };
  }
  if (Array.isArray(value)) {
    return { arrayValue: { values: value.map((item) => toFirestoreValue(item)) } };
  }
  if (typeof value === 'object') {
    return { mapValue: { fields: toFirestoreFields(value) } };
  }
  return { stringValue: String(value) };
}

/**
 * Convert a plain JS object into Firestore REST v1 `fields` map.
 * @param {Record<string, unknown>} obj
 */
export function toFirestoreFields(obj = {}) {
  const fields = {};
  for (const [key, val] of Object.entries(obj)) {
    if (val === undefined) continue;
    fields[key] = toFirestoreValue(val);
  }
  return fields;
}

/**
 * Convert a Firestore REST v1 Value back into a plain JS value.
 * @param {Record<string, any>} fsVal
 */
export function fromFirestoreValue(fsVal) {
  if (!fsVal || typeof fsVal !== 'object') return null;
  if ('nullValue' in fsVal) return null;
  if ('booleanValue' in fsVal) return Boolean(fsVal.booleanValue);
  if ('integerValue' in fsVal) return Number(fsVal.integerValue);
  if ('doubleValue' in fsVal) return Number(fsVal.doubleValue);
  if ('timestampValue' in fsVal) return String(fsVal.timestampValue);
  if ('stringValue' in fsVal) return String(fsVal.stringValue);
  if ('arrayValue' in fsVal) {
    const vals = fsVal.arrayValue?.values;
    return Array.isArray(vals) ? vals.map((item) => fromFirestoreValue(item)) : [];
  }
  if ('mapValue' in fsVal) {
    const nestedFields = fsVal.mapValue?.fields || {};
    const out = {};
    for (const [k, v] of Object.entries(nestedFields)) {
      out[k] = fromFirestoreValue(v);
    }
    return out;
  }
  return null;
}

/**
 * Convert a Firestore REST v1 Document into a plain JS object.
 * @param {Record<string, any> | null | undefined} doc
 */
export function fromFirestoreDocument(doc) {
  if (!doc || typeof doc !== 'object' || !doc.fields) return null;
  const out = {};
  for (const [k, v] of Object.entries(doc.fields)) {
    out[k] = fromFirestoreValue(v);
  }
  return out;
}

/**
 * Create the persistence repository supporting Firestore REST v1 + automatic in-memory fallback.
 *
 * @param {object} [options]
 * @param {string} [options.projectId]
 * @param {string} [options.databaseId]
 * @param {string} [options.sessionSecret]
 * @param {string} [options.accessToken]
 * @param {() => Promise<string | null> | string | null} [options.getAccessToken]
 * @param {boolean} [options.enableMetadataServer]
 * @param {typeof fetch} [options.fetchFn]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {ReturnType<typeof import('./logger.js').createLogger>} [options.logger]
 * @param {number} [options.timeoutMs]
 * @param {() => string} [options.clock]
 */
export function createStorageRepository(options = {}) {
  const env = options.env || process.env;
  const fetchFn = options.fetchFn || fetch;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 4_000;
  const clock = options.clock || (() => new Date().toISOString());
  const logger = (options.logger || defaultLogger).child({ module: 'storage-repo' });

  const projectId =
    String(
      options.projectId ||
        env.GOOGLE_CLOUD_PROJECT ||
        env.GCLOUD_PROJECT ||
        env.GCP_PROJECT_ID ||
        defaultAppConfig.firestore?.projectId ||
        '',
    ).trim() || 'gdp-event-hnkgpp';

  const databaseId = String(
    options.databaseId ||
      defaultAppConfig.firestore?.databaseId ||
      env.FIRESTORE_DATABASE_ID ||
      '(default)',
  ).trim();

  const sessionSecret = String(
    options.sessionSecret || env.SESSION_SECRET || EPHEMERAL_PROCESS_SECRET,
  );

  const dbSegment = databaseId === '(default)' ? '(default)' : encodeURIComponent(databaseId);
  const firestoreBaseUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${dbSegment}/documents`;

  const shouldTryMetadataServer =
    options.enableMetadataServer ?? Boolean(env.K_SERVICE || env.CLOUD_RUN_JOB);

  // Critical Honesty State: NEVER report 'firestore' until a real Firestore REST 2xx call succeeds.
  let firestoreVerified = false;
  let activeMode = 'memory-fallback';

  // Cached GCP OAuth2 bearer token state
  let cachedToken = null;
  let cachedTokenExpiresAtMs = 0;

  // In-memory store (acts both as zero-dependency fallback and warm resilience mirror)
  const memUsers = new Map();
  const memJourneys = new Map(); // uid -> Map<journeyId, journey>
  const memComplaints = new Map(); // uid -> Map<complaintId, complaint>
  const memTariffs = new Map();

  const verifiedLocalTariff = loadVerifiedLocalTariff();
  if (verifiedLocalTariff) {
    memTariffs.set(DEFAULT_TARIFF_ID, {
      tariffId: DEFAULT_TARIFF_ID,
      ...verifiedLocalTariff,
    });
  }

  function getMemMap(parentMap, uid) {
    let bucket = parentMap.get(uid);
    if (!bucket) {
      bucket = new Map();
      parentMap.set(uid, bucket);
    }
    return bucket;
  }

  function recordFirestoreSuccess() {
    firestoreVerified = true;
    activeMode = 'firestore';
  }

  function recordFirestoreFallback(reason, statusCode) {
    firestoreVerified = false;
    activeMode = 'memory-fallback';
    logger.warn('storage.firestore_fallback', {
      reason: redactString(String(reason || 'unavailable')),
      ...(statusCode ? { statusCode } : {}),
    });
  }

  async function resolveGcpAccessToken() {
    if (typeof options.accessToken === 'string' && options.accessToken.trim()) {
      return options.accessToken.trim();
    }

    if (typeof options.getAccessToken === 'function') {
      try {
        const custom = await options.getAccessToken();
        if (typeof custom === 'string' && custom.trim()) {
          return custom.trim();
        }
      } catch (err) {
        logger.warn('storage.token_provider_error', { error: err });
      }
      return null;
    }

    const envToken = String(
      env.FIRESTORE_ACCESS_TOKEN || env.CLOUDSDK_AUTH_ACCESS_TOKEN || '',
    ).trim();
    if (envToken) {
      return envToken;
    }

    const nowMs = Date.now();
    if (cachedToken && cachedTokenExpiresAtMs > nowMs + 30_000) {
      return cachedToken;
    }

    // Optional Application Default Credentials (authorized_user refresh_token)
    const adcPath = String(env.GOOGLE_APPLICATION_CREDENTIALS || '').trim();
    if (adcPath) {
      try {
        const rawAdc = await fs.promises.readFile(adcPath, 'utf8');
        const adc = JSON.parse(rawAdc);
        if (
          adc.type === 'authorized_user' &&
          adc.client_id &&
          adc.client_secret &&
          adc.refresh_token
        ) {
          const body = new URLSearchParams({
            client_id: adc.client_id,
            client_secret: adc.client_secret,
            refresh_token: adc.refresh_token,
            grant_type: 'refresh_token',
          });
          const tokenRes = await fetchWithReliability(
            'https://oauth2.googleapis.com/token',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
              body: body.toString(),
            },
            { fetchFn, timeoutMs: Math.min(timeoutMs, 2_500), maxRetries: 0 },
          );
          if (tokenRes.ok) {
            const tokenData = await tokenRes.json();
            if (tokenData?.access_token) {
              cachedToken = String(tokenData.access_token);
              const expiresInSec = Number(tokenData.expires_in) || 3600;
              cachedTokenExpiresAtMs = nowMs + expiresInSec * 1000;
              return cachedToken;
            }
          }
        }
      } catch (err) {
        logger.debug('storage.adc_unavailable', { error: err });
      }
    }

    // Cloud Run Metadata Server token resolution
    if (shouldTryMetadataServer) {
      try {
        const metaRes = await fetchWithReliability(
          'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
          {
            method: 'GET',
            headers: { 'Metadata-Flavor': 'Google' },
          },
          { fetchFn, timeoutMs: 1_500, maxRetries: 0 },
        );
        if (metaRes.ok) {
          const metaData = await metaRes.json();
          if (metaData?.access_token) {
            cachedToken = String(metaData.access_token);
            const expiresInSec = Number(metaData.expires_in) || 3600;
            cachedTokenExpiresAtMs = nowMs + expiresInSec * 1000;
            return cachedToken;
          }
        }
      } catch (err) {
        logger.debug('storage.metadata_token_unavailable', { error: err });
      }
    }

    return null;
  }

  async function firestoreRequest(method, relativePath, { query = '', bodyObj = null } = {}) {
    const token = await resolveGcpAccessToken();
    if (!token) {
      return { ok: false, skipped: true, status: 0, data: null };
    }

    const url = `${firestoreBaseUrl}/${relativePath}${query}`;
    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      ...(bodyObj ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
    };

    try {
      const res = await fetchWithReliability(
        url,
        {
          method,
          headers,
          ...(bodyObj ? { body: JSON.stringify(bodyObj) } : {}),
        },
        {
          fetchFn,
          timeoutMs,
          maxRetries: 1,
          baseDelayMs: 120,
          maxDelayMs: 400,
        },
      );

      let parsed = null;
      try {
        parsed = await res.json();
      } catch {
        parsed = null;
      }

      if (res.ok) {
        recordFirestoreSuccess();
        return { ok: true, status: res.status, data: parsed };
      }

      // Distinguish missing single document from missing database or auth/5xx failure
      if (res.status === 404) {
        const errMsg = String(parsed?.error?.message || '').toLowerCase();
        if (errMsg.includes('database') && errMsg.includes('does not exist')) {
          recordFirestoreFallback('database_not_provisioned', 404);
          return { ok: false, status: 404, databaseMissing: true, data: parsed };
        }
        return { ok: false, notFound: true, status: 404, data: parsed };
      }

      recordFirestoreFallback(`http_${res.status}`, res.status);
      return { ok: false, status: res.status, data: parsed };
    } catch (err) {
      recordFirestoreFallback(err.code || err.name || 'network_error');
      return { ok: false, status: 0, error: err, data: null };
    }
  }

  function validateUid(uid) {
    const cleaned = String(uid || '').trim();
    if (!UID_PATTERN.test(cleaned)) {
      throw createHttpError(400, 'Invalid user identifier format.', 'INVALID_UID');
    }
    return cleaned;
  }

  function validateDocId(id, label = 'document') {
    const cleaned = String(id || '').trim();
    if (!DOC_ID_PATTERN.test(cleaned)) {
      throw createHttpError(400, `Invalid ${label} identifier format.`, 'INVALID_DOC_ID');
    }
    return cleaned;
  }

  /**
   * Issue an HMAC-SHA256 signed session token bound to `uid`: `<uid>.<base64url_hmac>`.
   * @param {string} uid
   * @returns {string}
   */
  function issueSessionToken(uid) {
    const cleanUid = validateUid(uid);
    const mac = crypto.createHmac('sha256', sessionSecret).update(cleanUid).digest('base64url');
    return `${cleanUid}.${mac}`;
  }

  /**
   * Verify session token authenticity AND strict user ownership (`tokenUid === requestedUid`).
   * Throws 401 when missing/forged, and 403 when valid token belongs to a different `uid`.
   *
   * @param {string | undefined | null} tokenHeader
   * @param {string | undefined | null} requestedUid
   * @returns {{ ok: true, uid: string }}
   */
  function verifySessionOwnership(tokenHeader, requestedUid) {
    const rawHeader = Array.isArray(tokenHeader) ? tokenHeader[0] : tokenHeader;
    const rawToken = String(rawHeader || '')
      .replace(/^Bearer\s+/i, '')
      .trim();

    if (!rawToken) {
      throw createHttpError(
        401,
        'Authentication required. Provide a valid session token.',
        'AUTH_REQUIRED',
      );
    }

    const parts = rawToken.split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      throw createHttpError(401, 'Invalid session token format.', 'INVALID_SESSION_TOKEN');
    }

    const [tokenUid, providedMac] = parts;
    if (!UID_PATTERN.test(tokenUid)) {
      throw createHttpError(401, 'Invalid session token subject.', 'INVALID_SESSION_TOKEN');
    }

    const expectedMac = crypto
      .createHmac('sha256', sessionSecret)
      .update(tokenUid)
      .digest('base64url');

    const providedBuf = Buffer.from(providedMac, 'utf8');
    const expectedBuf = Buffer.from(expectedMac, 'utf8');
    if (
      providedBuf.byteLength !== expectedBuf.byteLength ||
      !crypto.timingSafeEqual(providedBuf, expectedBuf)
    ) {
      throw createHttpError(401, 'Invalid session token signature.', 'INVALID_SESSION_TOKEN');
    }

    const targetUid = String(requestedUid || '').trim();
    if (!targetUid || tokenUid !== targetUid) {
      logger.warn('storage.cross_user_denied', {
        tokenSubjectHash: hashShort(tokenUid),
        requestedSubjectHash: hashShort(targetUid),
      });
      throw createHttpError(
        403,
        'Forbidden: session token does not authorize access to the requested user.',
        'FORBIDDEN_UID_MISMATCH',
      );
    }

    return { ok: true, uid: tokenUid };
  }

  function getPersistenceStatus() {
    return {
      mode: firestoreVerified ? activeMode : 'memory-fallback',
      firestoreVerified,
    };
  }

  function buildDefaultUserRecord(uid, nowIso = clock()) {
    return {
      uid,
      displayName: '',
      isGuest: true,
      preferredLanguage: 'en',
      historyOptIn: false,
      preferences: {},
      createdAt: nowIso,
      updatedAt: nowIso,
    };
  }

  async function initSession({
    displayName = '',
    preferredLanguage = 'en',
    isGuest,
    historyOptIn = false,
    preferences = {},
  } = {}) {
    const nowIso = clock();
    const uid = `usr_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
    const cleanName = sanitizeDisplayName(displayName);
    const resolvedGuest = isGuest !== undefined ? Boolean(isGuest) : cleanName.length === 0;

    const profile = {
      uid,
      displayName: resolvedGuest && !cleanName ? '' : cleanName,
      isGuest: resolvedGuest,
      preferredLanguage: normalizeLanguageCode(preferredLanguage),
      historyOptIn: Boolean(historyOptIn === true),
      preferences: sanitizePreferences(preferences),
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    memUsers.set(uid, profile);
    await firestoreRequest('PATCH', `users/${uid}`, {
      bodyObj: { fields: toFirestoreFields(profile) },
    });

    const sessionToken = issueSessionToken(uid);
    const status = getPersistenceStatus();
    logger.info('storage.session_initialized', {
      uidHash: hashShort(uid),
      isGuest: profile.isGuest,
      persistenceMode: status.mode,
    });

    return {
      uid,
      sessionToken,
      profile: { ...profile },
      persistenceMode: status.mode,
    };
  }

  async function getProfile(uid) {
    const cleanUid = validateUid(uid);
    const fsRes = await firestoreRequest('GET', `users/${cleanUid}`);
    if (fsRes.ok && fsRes.data) {
      const hydrated = fromFirestoreDocument(fsRes.data);
      if (hydrated) {
        const normalized = {
          ...buildDefaultUserRecord(cleanUid),
          ...hydrated,
          uid: cleanUid,
          historyOptIn: Boolean(hydrated.historyOptIn === true),
          preferences: sanitizePreferences(hydrated.preferences),
        };
        memUsers.set(cleanUid, normalized);
        return { ...normalized };
      }
    }

    const existingMem = memUsers.get(cleanUid);
    if (existingMem) {
      return { ...existingMem, preferences: { ...(existingMem.preferences || {}) } };
    }

    const fallbackProfile = buildDefaultUserRecord(cleanUid);
    memUsers.set(cleanUid, fallbackProfile);
    return { ...fallbackProfile };
  }

  async function updateProfile(uid, patch = {}) {
    const cleanUid = validateUid(uid);
    const current = await getProfile(cleanUid);
    const nowIso = clock();

    const nextDisplayName =
      patch.displayName !== undefined
        ? sanitizeDisplayName(patch.displayName)
        : current.displayName;

    const nextIsGuest =
      patch.isGuest !== undefined
        ? Boolean(patch.isGuest)
        : nextDisplayName.length > 0
          ? false
          : Boolean(current.isGuest);

    const nextLanguage =
      patch.preferredLanguage !== undefined
        ? normalizeLanguageCode(patch.preferredLanguage)
        : current.preferredLanguage;

    const nextOptIn =
      patch.historyOptIn !== undefined ? Boolean(patch.historyOptIn) : Boolean(current.historyOptIn);

    const nextPreferences =
      patch.preferences !== undefined
        ? { ...sanitizePreferences(current.preferences), ...sanitizePreferences(patch.preferences) }
        : sanitizePreferences(current.preferences);

    const updated = {
      ...current,
      uid: cleanUid,
      displayName: nextDisplayName,
      isGuest: nextIsGuest,
      preferredLanguage: nextLanguage,
      historyOptIn: nextOptIn,
      preferences: nextPreferences,
      updatedAt: nowIso,
    };

    memUsers.set(cleanUid, updated);
    await firestoreRequest('PATCH', `users/${cleanUid}`, {
      bodyObj: { fields: toFirestoreFields(updated) },
    });

    return { ...updated };
  }

  async function listJourneys(uid, limit = 25) {
    const cleanUid = validateUid(uid);
    const boundedLimit = Math.max(1, Math.min(100, Number.parseInt(String(limit ?? 25), 10) || 25));

    const fsRes = await firestoreRequest('GET', `users/${cleanUid}/journeys`, {
      query: `?pageSize=${Math.min(100, Math.max(boundedLimit, 50))}`,
    });

    if (fsRes.ok && fsRes.data) {
      const docs = Array.isArray(fsRes.data.documents) ? fsRes.data.documents : [];
      const userMap = getMemMap(memJourneys, cleanUid);
      for (const doc of docs) {
        const item = fromFirestoreDocument(doc);
        if (item && item.journeyId) {
          const local = userMap.get(item.journeyId);
          if (!local || String(item.updatedAt || '') >= String(local.updatedAt || '')) {
            userMap.set(item.journeyId, item);
          }
        }
      }
      const merged = Array.from(userMap.values()).map((j) => ({ ...j }));
      merged.sort((a, b) =>
        String(b.updatedAt || b.createdAt || '').localeCompare(
          String(a.updatedAt || a.createdAt || ''),
        ),
      );
      return merged.slice(0, boundedLimit);
    }

    const userMap = getMemMap(memJourneys, cleanUid);
    const items = Array.from(userMap.values()).map((j) => ({ ...j }));
    items.sort((a, b) =>
      String(b.updatedAt || b.createdAt || '').localeCompare(
        String(a.updatedAt || a.createdAt || ''),
      ),
    );
    return items.slice(0, boundedLimit);
  }

  async function saveJourney(uid, journeyInput = {}, actionOptions = {}) {
    const cleanUid = validateUid(uid);
    let profile = await getProfile(cleanUid);

    const explicitOptIn = actionOptions?.optIn === true || journeyInput?.optIn === true;
    if (explicitOptIn && !profile.historyOptIn) {
      profile = await updateProfile(cleanUid, { historyOptIn: true });
    }

    if (!profile.historyOptIn) {
      throw createHttpError(
        403,
        'Journey history opt-in is required before saving journeys.',
        'OPT_IN_REQUIRED',
      );
    }

    const nowIso = clock();
    const candidate = sanitizeJourneyRecord(journeyInput, { nowIso });

    // Check existing journeys for deterministic deduplication
    const existingList = await listJourneys(cleanUid, 100);
    const duplicate = existingList.find((item) => item.fingerprint === candidate.fingerprint);

    const record = duplicate
      ? sanitizeJourneyRecord(journeyInput, {
          nowIso,
          existingId: duplicate.journeyId,
          existingCreatedAt: duplicate.createdAt,
        })
      : candidate;

    const userMap = getMemMap(memJourneys, cleanUid);
    userMap.set(record.journeyId, record);

    await firestoreRequest('PATCH', `users/${cleanUid}/journeys/${record.journeyId}`, {
      bodyObj: { fields: toFirestoreFields(record) },
    });

    logger.info('storage.journey_saved', {
      uidHash: hashShort(cleanUid),
      deduplicated: Boolean(duplicate),
      vehicleType: record.vehicleType,
      persistenceMode: getPersistenceStatus().mode,
    });

    return {
      ...record,
      deduplicated: Boolean(duplicate),
    };
  }

  async function deleteJourney(uid, journeyId) {
    const cleanUid = validateUid(uid);
    const cleanJourneyId = validateDocId(journeyId, 'journey');

    const userMap = getMemMap(memJourneys, cleanUid);
    const existedInMem = userMap.delete(cleanJourneyId);

    const fsRes = await firestoreRequest(
      'DELETE',
      `users/${cleanUid}/journeys/${cleanJourneyId}`,
    );

    return {
      deleted: Boolean(existedInMem || fsRes.ok),
      journeyId: cleanJourneyId,
    };
  }

  async function clearJourneys(uid) {
    const cleanUid = validateUid(uid);
    const existing = await listJourneys(cleanUid, 100);
    const userMap = getMemMap(memJourneys, cleanUid);
    const idsToDelete = new Set([
      ...existing.map((j) => j.journeyId),
      ...Array.from(userMap.keys()),
    ]);

    userMap.clear();

    if (idsToDelete.size > 0) {
      await Promise.allSettled(
        Array.from(idsToDelete).map((id) =>
          firestoreRequest('DELETE', `users/${cleanUid}/journeys/${id}`),
        ),
      );
    }

    return {
      clearedCount: idsToDelete.size,
    };
  }

  async function saveComplaintDraft(uid, input = {}) {
    const cleanUid = validateUid(uid);
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw createHttpError(400, 'Complaint payload must be a JSON object.', 'INVALID_COMPLAINT');
    }

    const nowIso = clock();
    const rawJourneyId =
      typeof input.journeyId === 'string' && DOC_ID_PATTERN.test(input.journeyId.trim())
        ? input.journeyId.trim()
        : null;

    const existingComplaints = await listComplaints(cleanUid, 50);
    const existingMatch = existingComplaints.find(
      (c) =>
        (input.complaintId && c.complaintId === input.complaintId) ||
        (rawJourneyId && c.journeyId === rawJourneyId),
    );

    const complaintId = existingMatch
      ? existingMatch.complaintId
      : typeof input.complaintId === 'string' && DOC_ID_PATTERN.test(input.complaintId.trim())
        ? input.complaintId.trim()
        : `cmp_${crypto.randomUUID().replace(/-/g, '').slice(0, 18)}`;

    // Strictly store metadata ONLY — never auto-submit, never store raw PII/plates/conversations.
    const record = {
      complaintId,
      journeyId: rawJourneyId,
      draftStatus: 'prepared',
      createdAt: existingMatch?.createdAt || nowIso,
      updatedAt: nowIso,
    };

    const userMap = getMemMap(memComplaints, cleanUid);
    userMap.set(complaintId, record);

    await firestoreRequest('PATCH', `users/${cleanUid}/complaints/${complaintId}`, {
      bodyObj: { fields: toFirestoreFields(record) },
    });

    return { ...record };
  }

  async function listComplaints(uid, limit = 25) {
    const cleanUid = validateUid(uid);
    const boundedLimit = Math.max(1, Math.min(100, Number.parseInt(String(limit ?? 25), 10) || 25));

    const fsRes = await firestoreRequest('GET', `users/${cleanUid}/complaints`, {
      query: `?pageSize=${Math.min(100, Math.max(boundedLimit, 50))}`,
    });

    if (fsRes.ok && fsRes.data) {
      const docs = Array.isArray(fsRes.data.documents) ? fsRes.data.documents : [];
      const userMap = getMemMap(memComplaints, cleanUid);
      for (const doc of docs) {
        const item = fromFirestoreDocument(doc);
        if (item && item.complaintId) {
          const local = userMap.get(item.complaintId);
          if (!local || String(item.updatedAt || '') >= String(local.updatedAt || '')) {
            userMap.set(item.complaintId, item);
          }
        }
      }
      const merged = Array.from(userMap.values()).map((c) => ({ ...c }));
      merged.sort((a, b) =>
        String(b.updatedAt || b.createdAt || '').localeCompare(
          String(a.updatedAt || a.createdAt || ''),
        ),
      );
      return merged.slice(0, boundedLimit);
    }

    const userMap = getMemMap(memComplaints, cleanUid);
    const items = Array.from(userMap.values()).map((c) => ({ ...c }));
    items.sort((a, b) =>
      String(b.updatedAt || b.createdAt || '').localeCompare(
        String(a.updatedAt || a.createdAt || ''),
      ),
    );
    return items.slice(0, boundedLimit);
  }

  async function getTariff(tariffId = DEFAULT_TARIFF_ID) {
    const cleanTariffId = validateDocId(tariffId, 'tariff');

    const fsRes = await firestoreRequest('GET', `tariffs/${cleanTariffId}`);
    if (fsRes.ok && fsRes.data) {
      const doc = fromFirestoreDocument(fsRes.data);
      if (doc) {
        const hydrated = { tariffId: cleanTariffId, ...doc };
        memTariffs.set(cleanTariffId, hydrated);
        return hydrated;
      }
    }

    const seeded = memTariffs.get(cleanTariffId) || null;
    if (seeded && fsRes.notFound) {
      // Best-effort seed verified Pune & PCMC tariff into Firestore when missing
      await firestoreRequest('PATCH', `tariffs/${cleanTariffId}`, {
        bodyObj: { fields: toFirestoreFields(seeded) },
      });
    }

    return seeded ? { ...seeded } : null;
  }

  return Object.freeze({
    getPersistenceStatus,
    issueSessionToken,
    verifySessionOwnership,
    initSession,
    getProfile,
    updateProfile,
    saveJourney,
    listJourneys,
    deleteJourney,
    clearJourneys,
    saveComplaintDraft,
    listComplaints,
    getTariff,
  });
}
