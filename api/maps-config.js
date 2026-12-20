/**
 * @file api/maps-config.js
 * @description Client configuration endpoint (`GET /api/maps-config`) for initializing
 * Google Maps JavaScript API in the browser when configured, or clean OSM/Leaflet fallback
 * when unset. Never reads or exposes `GEMINI_API_KEY` or server session secrets.
 */

import { SUPPORTED_LANGUAGES } from '../config/app-config.js';
import { sendJson } from '../lib/http-helpers.js';
import { defaultLogger, resolveCorrelationId, startTimer } from '../lib/logger.js';

export const PUNE_DEFAULT_MAP_CENTER = Object.freeze({
  lat: 18.5204,
  lng: 73.8567,
  zoom: 12,
});

function resolveBrowserMapsKeyFromEnv(env = process.env) {
  const browserKey = String(env.GOOGLE_MAPS_BROWSER_KEY || '').trim();
  return browserKey || null;
}

export function createMapsConfigHandler({
  getMapsKey,
  env = process.env,
  logger = defaultLogger,
} = {}) {
  const keyResolver =
    typeof getMapsKey === 'function'
      ? getMapsKey
      : () => resolveBrowserMapsKeyFromEnv(env);

  return async function mapsConfigHandler(req, res) {
    const elapsed = startTimer();
    const method = String(req.method || 'GET').toUpperCase();
    const correlationId = resolveCorrelationId(req);
    const reqLogger = logger.child({ correlationId, module: 'api/maps-config' });

    if (method !== 'GET') {
      sendJson(
        res,
        405,
        { error: 'Method not allowed' },
        { Allow: 'GET', 'X-Request-Id': correlationId },
      );
      reqLogger.logRequest({
        method,
        url: req.url,
        statusCode: 405,
        durationMs: elapsed(),
      });
      return;
    }

    let requestedLang = 'en';
    try {
      const parsed = new URL(req.url || '/api/maps-config', 'http://localhost');
      const rawLang = String(parsed.searchParams.get('lang') || '').trim().toLowerCase();
      if (SUPPORTED_LANGUAGES.includes(rawLang)) {
        requestedLang = rawLang;
      }
    } catch {
      requestedLang = 'en';
    }

    const rawKey = await Promise.resolve(keyResolver());
    const cleanKey = typeof rawKey === 'string' && rawKey.trim().length > 0 ? rawKey.trim() : null;
    const googleMapsEnabled = Boolean(cleanKey);

    sendJson(
      res,
      200,
      {
        provider: googleMapsEnabled ? 'google' : 'osm-fallback',
        googleMapsEnabled,
        browserApiKey: cleanKey,
        region: 'IN',
        language: requestedLang,
        defaultCenter: { ...PUNE_DEFAULT_MAP_CENTER },
      },
      {
        'Cache-Control': 'no-store',
        'X-Request-Id': correlationId,
      },
    );

    reqLogger.logRequest({
      method,
      url: req.url,
      statusCode: 200,
      durationMs: elapsed(),
    });
  };
}

export default function handler(req, res) {
  return createMapsConfigHandler()(req, res);
}
