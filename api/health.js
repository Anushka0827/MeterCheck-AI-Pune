/**
 * @file api/health.js
 * @description Health & capability readiness endpoint (`GET /api/health`).
 */

import { loadAppConfig } from '../config/app-config.js';
import { sendJson } from '../lib/http-helpers.js';
import { resolveCorrelationId } from '../lib/logger.js';
import { defaultStorageRepo } from './storage.js';

export default function handler(req, res) {
  const correlationId = resolveCorrelationId(req);
  if (req.method !== 'GET') {
    sendJson(res, 405, { error: 'Method not allowed' }, { 'X-Request-Id': correlationId });
    return;
  }

  const appConfig = loadAppConfig(process.env);
  const persistence = defaultStorageRepo.getPersistenceStatus();
  const browserMapsConfigured = Boolean(String(process.env.GOOGLE_MAPS_BROWSER_KEY || '').trim());
  sendJson(
    res,
    200,
    {
      ok: true,
      ocrConfigured: appConfig.credentialsConfigured.geminiApiKey,
      mapsProvider:
        appConfig.credentialsConfigured.googleMapsApiKey || browserMapsConfigured
          ? 'google'
          : 'osm-osrm',
      persistenceMode: persistence.mode,
      firestoreVerified: persistence.firestoreVerified,
      effectiveDate: '2026-09-01',
      supportedLanguages: appConfig.languages.supported,
      features: appConfig.features,
    },
    { 'X-Request-Id': correlationId },
  );
}
