/**
 * @file api/ocr-meter.js
 * @description Meter photo OCR serverless handler (`POST /api/ocr-meter`).
 */

import { defaultAppConfig, getServerCredentials } from '../config/app-config.js';
import { SlidingWindowRateLimiter } from '../lib/rate-limiter.js';
import { readMeterWithGemini, validateOcrPayload } from '../lib/gemini-ocr.js';
import { getClientIp, parseJsonBody, sendJson } from '../lib/http-helpers.js';
import { defaultLogger, resolveCorrelationId, startTimer } from '../lib/logger.js';

const defaultRateLimiter = new SlidingWindowRateLimiter({
  windowMs: defaultAppConfig.limits.rateLimits.ocr.windowMs,
  maxRequests: defaultAppConfig.limits.rateLimits.ocr.maxRequests,
});

export function createOcrHandler({
  apiKey = getServerCredentials().geminiApiKey,
  model = defaultAppConfig.gemini.ocrModel,
  fetchFn = fetch,
  rateLimiter = defaultRateLimiter,
  logger = defaultLogger,
} = {}) {
  return async function ocrHandler(req, res) {
    const elapsed = startTimer();
    const correlationId = resolveCorrelationId(req);
    const reqLogger = logger.child({ correlationId, module: 'api/ocr-meter' });

    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed' }, { 'X-Request-Id': correlationId });
      reqLogger.logRequest({ method: req.method, url: req.url, statusCode: 405, durationMs: elapsed() });
      return;
    }

    const limitCheck = rateLimiter.consume(getClientIp(req));
    if (!limitCheck.allowed) {
      sendJson(
        res,
        429,
        {
          error: `Too many meter scan requests. Please wait ${limitCheck.retryAfterSeconds}s and try again.`,
        },
        {
          'Retry-After': String(limitCheck.retryAfterSeconds),
          'X-RateLimit-Limit': String(limitCheck.limit),
          'X-RateLimit-Remaining': '0',
          'X-Request-Id': correlationId,
        },
      );
      reqLogger.logRequest({ method: req.method, url: req.url, statusCode: 429, durationMs: elapsed() });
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
          { 'X-Request-Id': correlationId },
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
        sendJson(res, validated.status, { error: validated.error }, { 'X-Request-Id': correlationId });
        reqLogger.logRequest({
          method: req.method,
          url: req.url,
          statusCode: validated.status,
          durationMs: elapsed(),
        });
        return;
      }

      const result = await readMeterWithGemini({
        data: validated.data,
        mimeType: validated.mimeType,
        apiKey,
        model,
        fetchFn,
        logger: reqLogger,
      });

      sendJson(res, 200, result, {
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
      sendJson(
        res,
        statusCode,
        {
          error:
            statusCode >= 500 && statusCode !== 503
              ? 'Unable to process meter photo right now. Please enter the meter reading manually.'
              : err.message,
        },
        { 'X-Request-Id': correlationId },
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
  return createOcrHandler()(req, res);
}
