/**
 * @file api/ocr-plate.js
 * @description Vehicle registration number plate OCR serverless handler (`POST /api/ocr-plate`).
 */

import { defaultAppConfig, getServerCredentials } from '../config/app-config.js';
import { getClientIp, parseJsonBody, sendJson } from '../lib/http-helpers.js';
import { defaultLogger, resolveCorrelationId, startTimer } from '../lib/logger.js';
import { readPlateWithGemini, validateOcrPayload } from '../lib/plate-ocr.js';
import { SlidingWindowRateLimiter } from '../lib/rate-limiter.js';

const SECURITY_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
});

const defaultRateLimiter = new SlidingWindowRateLimiter({
  windowMs: defaultAppConfig.limits.rateLimits.ocr.windowMs,
  maxRequests: defaultAppConfig.limits.rateLimits.ocr.maxRequests,
});

export function createPlateOcrHandler({
  apiKey = getServerCredentials().geminiApiKey,
  model = defaultAppConfig.gemini.ocrModel,
  fetchFn = fetch,
  rateLimiter = defaultRateLimiter,
  logger = defaultLogger,
} = {}) {
  return async function plateOcrHandler(req, res) {
    const elapsed = startTimer();
    const correlationId = resolveCorrelationId(req);
    const reqLogger = logger.child({ correlationId, module: 'api/ocr-plate' });
    const baseHeaders = { ...SECURITY_HEADERS, 'X-Request-Id': correlationId };

    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed' }, baseHeaders);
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
          error: `Too many number plate scan requests. Please wait ${limitCheck.retryAfterSeconds}s and try again.`,
        },
        {
          ...baseHeaders,
          'Retry-After': String(limitCheck.retryAfterSeconds),
          'X-RateLimit-Limit': String(limitCheck.limit),
          'X-RateLimit-Remaining': '0',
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
          baseHeaders,
        );
        reqLogger.logRequest({
          method: req.method,
          url: req.url,
          statusCode: parseStatus,
          durationMs: elapsed(),
        });
        return;
      }

      const validated = validateOcrPayload(body);
      if (!validated.ok) {
        sendJson(res, validated.status, { error: validated.error }, baseHeaders);
        reqLogger.logRequest({
          method: req.method,
          url: req.url,
          statusCode: validated.status,
          durationMs: elapsed(),
        });
        return;
      }

      const result = await readPlateWithGemini({
        data: validated.data,
        mimeType: validated.mimeType,
        apiKey,
        model,
        fetchFn,
        logger: reqLogger,
      });

      sendJson(res, 200, result, {
        ...baseHeaders,
        'X-RateLimit-Limit': String(limitCheck.limit),
        'X-RateLimit-Remaining': String(limitCheck.remaining),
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
      const clientMessage =
        statusCode === 503
          ? err.message
          : statusCode === 504
            ? 'Number plate scan timed out. Please try again or enter the vehicle number manually.'
            : statusCode >= 500 || statusCode === 429
              ? 'Unable to process number plate photo right now. Please enter the vehicle number manually.'
              : err.message;

      sendJson(res, statusCode, { error: clientMessage }, baseHeaders);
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
  return createPlateOcrHandler()(req, res);
}
