/**
 * @file api/places.js
 * @description Pune & PCMC place autocomplete serverless handler (`GET /api/places?q=...`).
 */

import { defaultAppConfig, getServerCredentials } from '../config/app-config.js';
import { SlidingWindowRateLimiter } from '../lib/rate-limiter.js';
import { searchPlaces } from '../lib/maps-service.js';
import { getClientIp, sendJson } from '../lib/http-helpers.js';
import { defaultLogger, resolveCorrelationId, startTimer } from '../lib/logger.js';

const defaultPlacesLimiter = new SlidingWindowRateLimiter({
  windowMs: defaultAppConfig.limits.rateLimits.places.windowMs,
  maxRequests: defaultAppConfig.limits.rateLimits.places.maxRequests,
});

export function createPlacesHandler({
  mapsApiKey = getServerCredentials().googleMapsApiKey,
  fetchFn = fetch,
  rateLimiter = defaultPlacesLimiter,
  logger = defaultLogger,
} = {}) {
  return async function placesHandler(req, res) {
    const elapsed = startTimer();
    const correlationId = resolveCorrelationId(req);
    const reqLogger = logger.child({ correlationId, module: 'api/places' });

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
        { error: 'Too many place lookups. Please slow down.' },
        { 'X-Request-Id': correlationId },
      );
      reqLogger.logRequest({ method: req.method, url: req.url, statusCode: 429, durationMs: elapsed() });
      return;
    }

    try {
      const url = new URL(req.url || '/api/places', 'http://localhost');
      const query = url.searchParams.get('q') || '';
      const result = await searchPlaces({ query, apiKey: mapsApiKey, fetchFn });
      sendJson(res, 200, result, {
        'Cache-Control': 'public, max-age=120',
        'X-Request-Id': correlationId,
      });
      reqLogger.logRequest({ method: req.method, url: req.url, statusCode: 200, durationMs: elapsed() });
    } catch (err) {
      sendJson(
        res,
        200,
        { provider: 'local', suggestions: [] },
        { 'X-Request-Id': correlationId },
      );
      reqLogger.logRequest({
        method: req.method,
        url: req.url,
        statusCode: 200,
        durationMs: elapsed(),
        error: err,
      });
    }
  };
}

export default function handler(req, res) {
  return createPlacesHandler()(req, res);
}
