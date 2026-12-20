/**
 * @file config/app-config.js
 * @description Centralized runtime configuration for MeterCheck AI (Pune & PCMC).
 * Keeps operational, Gemini, reliability, feature-flag, rate-limit, and logging settings
 * separate from verified RTO fare constants in `config/tariff.json`.
 * Never stores raw secret strings on exported config objects so serialized configs stay safe.
 */

export const SUPPORTED_LANGUAGES = Object.freeze(['en', 'mr', 'hi']);

export const LANGUAGE_METADATA = Object.freeze({
  en: Object.freeze({ code: 'en', label: 'English', nativeLabel: 'English', bcp47: 'en-IN' }),
  mr: Object.freeze({ code: 'mr', label: 'Marathi', nativeLabel: 'मराठी', bcp47: 'mr-IN' }),
  hi: Object.freeze({ code: 'hi', label: 'Hindi', nativeLabel: 'हिंदी', bcp47: 'hi-IN' }),
});

export const VERIFIED_GEMINI_MODELS = Object.freeze({
  flash: 'gemini-3.5-flash-lite',
  tts: 'gemini-2.5-flash-preview-tts',
  liveNativeAudio: 'gemini-2.5-flash-native-audio-preview-12-2025',
});

export const OCR_CONFIDENCE_LEVELS = Object.freeze(['high', 'medium', 'low']);

const CONFIDENCE_RANK = Object.freeze({
  low: 1,
  medium: 2,
  high: 3,
});

function parsePositiveInt(rawValue, fallback) {
  const parsed = Number.parseInt(String(rawValue ?? ''), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseNonNegativeInt(rawValue, fallback) {
  const parsed = Number.parseInt(String(rawValue ?? ''), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function parseBoolean(rawValue, fallback) {
  if (rawValue === undefined || rawValue === null || rawValue === '') return fallback;
  const normalized = String(rawValue).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return fallback;
}

function normalizeLogLevel(rawLevel, nodeEnv) {
  const upper = String(rawLevel ?? '').trim().toUpperCase();
  if (['DEBUG', 'INFO', 'WARN', 'ERROR'].includes(upper)) {
    return upper;
  }
  return nodeEnv === 'test' ? 'ERROR' : 'INFO';
}

function normalizeModelId(rawModel, fallback) {
  const cleaned = String(rawModel ?? '').trim();
  if (!cleaned) return fallback;
  if (!/^[a-z0-9][a-z0-9._-]{2,80}$/i.test(cleaned)) {
    throw new RangeError(`Invalid Gemini model identifier format: "${cleaned}"`);
  }
  return cleaned;
}

/**
 * Check whether an OCR confidence tier satisfies a minimum threshold.
 * @param {'high' | 'medium' | 'low' | string} confidence
 * @param {'high' | 'medium' | 'low'} [threshold='medium']
 * @returns {boolean}
 */
export function meetsOcrConfidenceThreshold(confidence, threshold = 'medium') {
  const actualRank = CONFIDENCE_RANK[confidence] || 0;
  const minRank = CONFIDENCE_RANK[threshold] || CONFIDENCE_RANK.medium;
  return actualRank >= minRank;
}

/**
 * Read server-only API credentials from environment variables.
 * Never pass the return value of this function to client responses or logs.
 * @param {NodeJS.ProcessEnv} [env=process.env]
 */
export function getServerCredentials(env = process.env) {
  const geminiApiKey = String(env.GEMINI_API_KEY ?? '').trim();
  const googleMapsApiKey = String(env.GOOGLE_MAPS_API_KEY ?? '').trim();

  return Object.freeze({
    geminiApiKey,
    googleMapsApiKey,
  });
}

/**
 * Build the immutable, secret-free application configuration object.
 * @param {NodeJS.ProcessEnv} [env=process.env]
 */
export function loadAppConfig(env = process.env) {
  const creds = getServerCredentials(env);
  const flashModel = normalizeModelId(env.GEMINI_MODEL, VERIFIED_GEMINI_MODELS.flash);
  const agentModel = normalizeModelId(env.GEMINI_AGENT_MODEL, flashModel);
  const ttsModel = normalizeModelId(env.GEMINI_TTS_MODEL, VERIFIED_GEMINI_MODELS.tts);
  const liveModel = normalizeModelId(
    env.GEMINI_LIVE_MODEL,
    VERIFIED_GEMINI_MODELS.liveNativeAudio,
  );

  return Object.freeze({
    serviceName: 'metercheck-ai',
    port: parsePositiveInt(env.PORT, 8080),
    nodeEnv: String(env.NODE_ENV || 'development'),

    languages: Object.freeze({
      supported: SUPPORTED_LANGUAGES,
      default: 'en',
      metadata: LANGUAGE_METADATA,
    }),

    gemini: Object.freeze({
      ocrModel: flashModel,
      agentModel,
      ttsModel,
      liveModel,
      generation: Object.freeze({
        ocr: Object.freeze({
          temperature: 0,
          maxOutputTokens: 256,
          responseMimeType: 'application/json',
        }),
        agent: Object.freeze({
          temperature: 0.1,
          maxOutputTokens: 1024,
        }),
        voice: Object.freeze({
          temperature: 0.3,
        }),
      }),
    }),

    ocr: Object.freeze({
      confidenceLevels: OCR_CONFIDENCE_LEVELS,
      autoFillMinConfidence: 'medium',
      maxFareRupees: 50_000,
      allowedMimeTypes: Object.freeze([
        'image/jpeg',
        'image/png',
        'image/webp',
        'image/heic',
        'image/heif',
      ]),
    }),

    timeouts: Object.freeze({
      geminiOcrMs: parsePositiveInt(env.GEMINI_OCR_TIMEOUT_MS, 15_000),
      geminiAgentMs: parsePositiveInt(env.GEMINI_AGENT_TIMEOUT_MS, 20_000),
      geminiVoiceMs: parsePositiveInt(env.GEMINI_VOICE_TIMEOUT_MS, 15_000),
      mapsRouteMs: parsePositiveInt(env.MAPS_ROUTE_TIMEOUT_MS, 8_000),
      mapsPlacesMs: parsePositiveInt(env.MAPS_PLACES_TIMEOUT_MS, 5_000),
      mapsReverseMs: parsePositiveInt(env.MAPS_REVERSE_TIMEOUT_MS, 5_000),
    }),

    retries: Object.freeze({
      maxRetries: parseNonNegativeInt(env.HTTP_MAX_RETRIES, 2),
      baseDelayMs: parsePositiveInt(env.HTTP_RETRY_BASE_DELAY_MS, 250),
      maxDelayMs: parsePositiveInt(env.HTTP_RETRY_MAX_DELAY_MS, 2_000),
      retryableStatusCodes: Object.freeze([408, 429, 500, 502, 503, 504]),
    }),

    limits: Object.freeze({
      maxImageBytes: parsePositiveInt(env.MAX_IMAGE_BYTES, 5 * 1024 * 1024),
      maxOcrBodyBytes: parsePositiveInt(env.MAX_OCR_BODY_BYTES, 7 * 1024 * 1024),
      maxJsonBodyBytes: parsePositiveInt(env.MAX_JSON_BODY_BYTES, 64 * 1024),
      rateLimits: Object.freeze({
        ocr: Object.freeze({
          windowMs: parsePositiveInt(env.OCR_RATE_WINDOW_MS, 60_000),
          maxRequests: parsePositiveInt(env.OCR_RATE_MAX, 15),
        }),
        maps: Object.freeze({
          windowMs: parsePositiveInt(env.MAPS_RATE_WINDOW_MS, 60_000),
          maxRequests: parsePositiveInt(env.MAPS_RATE_MAX, 30),
        }),
        places: Object.freeze({
          windowMs: 60_000,
          maxRequests: 60,
        }),
        reverse: Object.freeze({
          windowMs: 60_000,
          maxRequests: 45,
        }),
        agent: Object.freeze({
          windowMs: parsePositiveInt(env.AGENT_RATE_WINDOW_MS, 60_000),
          maxRequests: parsePositiveInt(env.AGENT_RATE_MAX, 20),
        }),
        voice: Object.freeze({
          windowMs: parsePositiveInt(env.VOICE_RATE_WINDOW_MS, 60_000),
          maxRequests: parsePositiveInt(env.VOICE_RATE_MAX, 10),
        }),
      }),
    }),

    features: Object.freeze({
      meterOcr: parseBoolean(env.FEATURE_METER_OCR, true),
      plateOcr: parseBoolean(env.FEATURE_PLATE_OCR, true),
      agentAssist: parseBoolean(env.FEATURE_AGENT_ASSIST, true),
      voiceSession: parseBoolean(env.FEATURE_VOICE_SESSION, true),
      cabInvestigation: parseBoolean(env.FEATURE_CAB_INVESTIGATION, true),
    }),

    logging: Object.freeze({
      level: normalizeLogLevel(env.LOG_LEVEL, env.NODE_ENV),
      redactSensitive: true,
    }),

    firestore: Object.freeze({
      projectId:
        String(
          env.GOOGLE_CLOUD_PROJECT || env.GCLOUD_PROJECT || env.GCP_PROJECT_ID || '',
        ).trim() || 'gdp-event-hnkgpp',
      databaseId: String(env.FIRESTORE_DATABASE_ID || '').trim() || '(default)',
    }),

    credentialsConfigured: Object.freeze({
      geminiApiKey: Boolean(creds.geminiApiKey),
      googleMapsApiKey: Boolean(creds.googleMapsApiKey),
    }),
  });
}

export const defaultAppConfig = loadAppConfig();
