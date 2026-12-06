import { SlidingWindowRateLimiter } from '../lib/rate-limiter.js';
import { reverseGeocodeCoords } from '../lib/maps-service.js';
import { getClientIp, sendJson } from '../lib/http-helpers.js';

const defaultReverseLimiter = new SlidingWindowRateLimiter({
  windowMs: 60_000,
  maxRequests: 45,
});

export function createReverseHandler({
  fetchFn = fetch,
  rateLimiter = defaultReverseLimiter,
} = {}) {
  return async function reverseHandler(req, res) {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'Method not allowed' });
      return;
    }

    const limitCheck = rateLimiter.consume(getClientIp(req));
    if (!limitCheck.allowed) {
      sendJson(res, 429, { error: 'Too many location lookups. Please slow down.' });
      return;
    }

    const url = new URL(req.url || '/api/reverse', 'http://localhost');
    const lat = Number(url.searchParams.get('lat'));
    const lng = Number(url.searchParams.get('lng'));
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      sendJson(res, 400, { error: 'Valid lat and lng query parameters are required.' });
      return;
    }

    const resolved = await reverseGeocodeCoords({ lat, lng, fetchFn });
    sendJson(res, 200, resolved, { 'Cache-Control': 'public, max-age=300' });
  };
}

export default function handler(req, res) {
  return createReverseHandler()(req, res);
}
