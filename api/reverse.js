/**
 * @file api/reverse.js
 * @description Reverse-geocoding serverless handler (`GET /api/reverse?lat=...&lng=...`).
 * Includes full try/catch error handling, correlation ID propagation, and rate limiting.
 */

import { defaultAppConfig, getServerCredentials } from '../config/app-config.js';
import { SlidingWindowRateLimiter } from '../lib/rate-limiter.js';
import { reverseGeocodeCoords } from '../lib/maps-service.js';
import { getClientIp, sendJson } from '../lib/http-helpers.js';
import { defaultLogger, resolveCorrelationId, startTimer } from '../lib/logger.js';

const defaultReverseLimiter = new SlidingWindowRateLimiter({
  windowMs: defaultAppConfig.limits.rateLimits.reverse.windowMs,
  maxRequests: defaultAppConfig.limits.rateLimits.reverse.maxRequests,
});

export function createReverseHandler({
  mapsApiKey = getServerCredentials().googleMapsApiKey,
  apiKey,
  fetchFn = fetch,
  rateLimiter = defaultReverseLimiter,
  logger = defaultLogger,
} = {}) {
  const resolvedMapsKey = apiKey !== undefined ? apiKey : mapsApiKey;
  return async function reverseHandler(req, res) {
    const elapsed = startTimer();
    const correlationId = resolveCorrelationId(req);
    const reqLogger = logger.child({ correlationId, module: 'api/reverse' });

    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'Method not allowed' }, { 'X-Request-Id': correlationId });
      reqLogger.logRequest({ method: req.method, url: req.url, statusCode: 405, durationMs: elapsed() });
      return;
    }

    const limitCheck = rateLimiter.consume(getClientIp(req));
    if (!limitCheck.allowed) {
      sendJson(
        res,
        429,
        { error: 'Too many location lookups. Please slow down.' },
        {
          'Retry-After': String(limitCheck.retryAfterSeconds),
          'X-Request-Id': correlationId,
        },
      );
      reqLogger.logRequest({ method: req.method, url: req.url, statusCode: 429, durationMs: elapsed() });
      return;
    }

    try {
      const url = new URL(req.url || '/api/reverse', 'http://localhost');
      const rawLat = url.searchParams.get('lat');
      const rawLng = url.searchParams.get('lng');
      const lat = rawLat === null || rawLat === '' ? Number.NaN : Number(rawLat);
      const lng = rawLng === null || rawLng === '' ? Number.NaN : Number(rawLng);

      if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
        sendJson(
          res,
          400,
          { error: 'Valid lat and lng query parameters are required.' },
          { 'X-Request-Id': correlationId },
        );
        reqLogger.logRequest({ method: req.method, url: req.url, statusCode: 400, durationMs: elapsed() });
        return;
      }

      const resolved = await reverseGeocodeCoords({ lat, lng, apiKey: resolvedMapsKey, fetchFn });
      sendJson(res, 200, resolved, {
        'Cache-Control': 'public, max-age=300',
        'X-Request-Id': correlationId,
      });
      reqLogger.logRequest({ method: req.method, url: req.url, statusCode: 200, durationMs: elapsed() });
    } catch (err) {
      const statusCode = err.statusCode || 502;
      sendJson(
        res,
        statusCode,
        {
          error:
            statusCode >= 500
              ? 'Unable to resolve location right now. Please type the area name manually.'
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
  return createReverseHandler()(req, res);
}
