import { SlidingWindowRateLimiter } from '../lib/rate-limiter.js';
import { searchPlaces } from '../lib/maps-service.js';
import { getClientIp, sendJson } from '../lib/http-helpers.js';

const defaultPlacesLimiter = new SlidingWindowRateLimiter({
  windowMs: 60_000,
  maxRequests: 60,
});

export function createPlacesHandler({
  mapsApiKey = process.env.GOOGLE_MAPS_API_KEY || '',
  fetchFn = fetch,
  rateLimiter = defaultPlacesLimiter,
} = {}) {
  return async function placesHandler(req, res) {
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'Method not allowed' });
      return;
    }

    const limitCheck = rateLimiter.consume(getClientIp(req));
    if (!limitCheck.allowed) {
      sendJson(res, 429, { error: 'Too many place lookups. Please slow down.' });
      return;
    }

    try {
      const url = new URL(req.url || '/api/places', 'http://localhost');
      const query = url.searchParams.get('q') || '';
      const result = await searchPlaces({ query, apiKey: mapsApiKey, fetchFn });
      sendJson(res, 200, result, {
        'Cache-Control': 'public, max-age=120',
      });
    } catch {
      sendJson(res, 200, { provider: 'local', suggestions: [] });
    }
  };
}

export default function handler(req, res) {
  return createPlacesHandler()(req, res);
}
