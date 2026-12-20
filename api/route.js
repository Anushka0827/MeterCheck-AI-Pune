/**
 * @file api/route.js
 * @description Driving route lookup serverless handler (`POST /api/route`).
 */

import { defaultAppConfig, getServerCredentials } from '../config/app-config.js';
import { SlidingWindowRateLimiter } from '../lib/rate-limiter.js';
import { computeDrivingRoute } from '../lib/maps-service.js';
import { getClientIp, parseJsonBody, sendJson } from '../lib/http-helpers.js';
import { defaultLogger, resolveCorrelationId, startTimer } from '../lib/logger.js';

const defaultRouteLimiter = new SlidingWindowRateLimiter({
  windowMs: defaultAppConfig.limits.rateLimits.maps.windowMs,
  maxRequests: defaultAppConfig.limits.rateLimits.maps.maxRequests,
});

export function createRouteHandler({
  mapsApiKey = getServerCredentials().googleMapsApiKey,
  fetchFn = fetch,
  rateLimiter = defaultRouteLimiter,
  logger = defaultLogger,
} = {}) {
  return async function routeHandler(req, res) {
    const elapsed = startTimer();
    const correlationId = resolveCorrelationId(req);
    const reqLogger = logger.child({ correlationId, module: 'api/route' });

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
          error: `Too many route requests. Please wait ${limitCheck.retryAfterSeconds}s and try again.`,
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
        body = await parseJsonBody(req, defaultAppConfig.limits.maxJsonBodyBytes);
      } catch (parseErr) {
        sendJson(
          res,
          parseErr.statusCode || 400,
          { error: 'Invalid JSON body.' },
          { 'X-Request-Id': correlationId },
        );
        reqLogger.logRequest({
          method: req.method,
          url: req.url,
          statusCode: parseErr.statusCode || 400,
          durationMs: elapsed(),
        });
        return;
      }

      const result = await computeDrivingRoute({
        origin: body?.origin,
        destination: body?.destination,
        originCoords: body?.originCoords || null,
        destinationCoords: body?.destinationCoords || null,
        apiKey: mapsApiKey,
        fetchFn,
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
            statusCode >= 500
              ? 'Unable to fetch driving distance right now. You can enter distance manually.'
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
  return createRouteHandler()(req, res);
}
