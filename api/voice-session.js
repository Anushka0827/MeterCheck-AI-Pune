/**
 * @file api/voice-session.js
 * @description Multilingual voice turn serverless/HTTP handler (`POST /api/agent/voice-session`).
 */

import { defaultAppConfig, getServerCredentials } from '../config/app-config.js';
import { SlidingWindowRateLimiter } from '../lib/rate-limiter.js';
import {
  DEFAULT_FLASH_MODEL,
  DEFAULT_TTS_MODEL,
  processVoiceSession,
  validateVoicePayload,
} from '../lib/voice-session.js';
import { getClientIp, parseJsonBody, sendJson } from '../lib/http-helpers.js';
import { defaultLogger, resolveCorrelationId, startTimer } from '../lib/logger.js';

const SECURITY_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
});

const defaultRateLimiter = new SlidingWindowRateLimiter({
  windowMs: defaultAppConfig.limits.rateLimits.voice.windowMs,
  maxRequests: defaultAppConfig.limits.rateLimits.voice.maxRequests,
});

export function createVoiceSessionHandler({
  apiKey = getServerCredentials().geminiApiKey,
  mapsApiKey = getServerCredentials().googleMapsApiKey,
  model = defaultAppConfig.gemini?.ocrModel || DEFAULT_FLASH_MODEL,
  ttsModel = defaultAppConfig.gemini?.ttsModel || DEFAULT_TTS_MODEL,
  fetchFn = fetch,
  assistFn = null,
  investigateFn = null,
  rateLimiter = defaultRateLimiter,
  logger = defaultLogger,
} = {}) {
  return async function voiceSessionHandler(req, res) {
    const elapsed = startTimer();
    const correlationId = resolveCorrelationId(req);
    const reqLogger = logger.child({ correlationId, module: 'api/voice-session' });

    if (req.method !== 'POST') {
      sendJson(
        res,
        405,
        { error: 'Method not allowed' },
        { ...SECURITY_HEADERS, Allow: 'POST', 'X-Request-Id': correlationId },
      );
      reqLogger.logRequest({
        method: req.method,
        url: req.url,
        statusCode: 405,
        durationMs: elapsed(),
      });
      return;
    }

    const limitCheck = rateLimiter.consume(getClientIp(req));
    if (!limitCheck.allowed) {
      sendJson(
        res,
        429,
        {
          error: `Too many voice requests. Please wait ${limitCheck.retryAfterSeconds}s and try again.`,
        },
        {
          ...SECURITY_HEADERS,
          'Retry-After': String(limitCheck.retryAfterSeconds),
          'X-RateLimit-Limit': String(limitCheck.limit),
          'X-RateLimit-Remaining': '0',
          'X-Request-Id': correlationId,
        },
      );
      reqLogger.logRequest({
        method: req.method,
        url: req.url,
        statusCode: 429,
        durationMs: elapsed(),
      });
      return;
    }

    try {
      let body;
      try {
        body = await parseJsonBody(req, defaultAppConfig.limits.maxOcrBodyBytes);
      } catch (parseErr) {
        const parseStatus = parseErr.statusCode || 400;
        sendJson(
          res,
          parseStatus,
          { error: parseStatus === 413 ? 'Request payload too large.' : 'Invalid JSON body.' },
          { ...SECURITY_HEADERS, 'X-Request-Id': correlationId },
        );
        reqLogger.logRequest({
          method: req.method,
          url: req.url,
          statusCode: parseStatus,
          durationMs: elapsed(),
        });
        return;
      }

      const validated = validateVoicePayload(body);
      if (!validated.ok) {
        sendJson(
          res,
          validated.status,
          { error: validated.error },
          { ...SECURITY_HEADERS, 'X-Request-Id': correlationId },
        );
        reqLogger.logRequest({
          method: req.method,
          url: req.url,
          statusCode: validated.status,
          durationMs: elapsed(),
        });
        return;
      }

      const result = await processVoiceSession({
        payload: body,
        apiKey,
        mapsApiKey,
        model,
        ttsModel,
        fetchFn,
        assistFn: assistFn || investigateFn,
        logger: reqLogger,
      });

      sendJson(res, 200, result, {
        ...SECURITY_HEADERS,
        'X-RateLimit-Limit': String(limitCheck.limit),
        'X-RateLimit-Remaining': String(limitCheck.remaining),
        'X-Request-Id': correlationId,
      });
      reqLogger.logRequest({
        method: req.method,
        url: req.url,
        statusCode: 200,
        durationMs: elapsed(),
        rateLimitRemaining: limitCheck.remaining,
      });
    } catch (err) {
      const statusCode = err.statusCode || 500;
      const safeErrorMessage =
        statusCode >= 500 && statusCode !== 503
          ? 'Unable to process voice turn right now. Please try again or type your trip details.'
          : err.message || 'Voice session error.';

      sendJson(
        res,
        statusCode,
        { error: safeErrorMessage },
        { ...SECURITY_HEADERS, 'X-Request-Id': correlationId },
      );
      reqLogger.logRequest({
        method: req.method,
        url: req.url,
        statusCode,
        durationMs: elapsed(),
        error: err,
      });
    }
  };
}

export default function handler(req, res) {
  return createVoiceSessionHandler()(req, res);
}
