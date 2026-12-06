import { SlidingWindowRateLimiter } from '../lib/rate-limiter.js';
import { computeDrivingRoute } from '../lib/maps-service.js';
import { getClientIp, parseJsonBody, sendJson } from '../lib/http-helpers.js';

const defaultRouteLimiter = new SlidingWindowRateLimiter({
  windowMs: Number(process.env.MAPS_RATE_WINDOW_MS || 60_000),
  maxRequests: Number(process.env.MAPS_RATE_MAX || 30),
});

export function createRouteHandler({
  mapsApiKey = process.env.GOOGLE_MAPS_API_KEY || '',
  fetchFn = fetch,
  rateLimiter = defaultRouteLimiter,
} = {}) {
  return async function routeHandler(req, res) {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed' });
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
        },
      );
      return;
    }

    try {
      let body;
      try {
        body = await parseJsonBody(req, 64 * 1024);
      } catch (parseErr) {
        sendJson(res, parseErr.statusCode || 400, { error: 'Invalid JSON body.' });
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
      });
    } catch (err) {
      const statusCode = err.statusCode || 500;
      sendJson(res, statusCode, {
        error:
          statusCode >= 500
            ? 'Unable to fetch driving distance right now. You can enter distance manually.'
            : err.message,
      });
    }
  };
}

export default function handler(req, res) {
  return createRouteHandler()(req, res);
}
