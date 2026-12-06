import { sendJson } from '../lib/http-helpers.js';

export default function handler(req, res) {
  if (req.method !== 'GET') {
    sendJson(res, 405, { error: 'Method not allowed' });
    return;
  }

  sendJson(res, 200, {
    ok: true,
    ocrConfigured: Boolean(process.env.GEMINI_API_KEY),
    mapsProvider: process.env.GOOGLE_MAPS_API_KEY ? 'google' : 'osm-osrm',
    effectiveDate: '2026-09-01',
  });
}
