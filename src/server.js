/**
 * @file src/server.js
 * @description Standalone Node.js HTTP server for MeterCheck AI (Cloud Run & local dev).
 * Serves static frontend assets and API routes with centralized configuration,
 * structured redacting logs, correlation IDs, and sliding-window rate limiting.
 */

import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { defaultAppConfig, getServerCredentials, loadAppConfig } from '../config/app-config.js';
import { SlidingWindowRateLimiter } from '../lib/rate-limiter.js';
import { readMeterWithGemini, validateOcrPayload } from '../lib/gemini-ocr.js';
import { computeDrivingRoute, reverseGeocodeCoords, searchPlaces } from '../lib/maps-service.js';
import { defaultLogger, resolveCorrelationId, startTimer } from '../lib/logger.js';
import { createStorageRepository } from '../lib/storage-repo.js';
import { createStorageHandler } from '../api/storage.js';
import { createMapsConfigHandler } from '../api/maps-config.js';
import { createPlateOcrHandler } from '../api/ocr-plate.js';
import { createAgentAssistHandler } from '../api/agent-assist.js';
import { createVoiceSessionHandler } from '../api/voice-session.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const CONFIG_PATH = path.resolve(__dirname, '..', 'config', 'tariff.json');

const MAX_BODY_BYTES = defaultAppConfig.limits.maxOcrBodyBytes;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
};

function sendJson(res, statusCode, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'X-Frame-Options': 'DENY',
    ...extraHeaders,
  });
  res.end(body);
}

function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim().length > 0) {
    return forwarded.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;

    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        const err = new Error('Request payload too large.');
        err.statusCode = 413;
        req.destroy(err);
        reject(err);
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(JSON.parse(text));
      } catch {
        const err = new Error('Invalid JSON body.');
        err.statusCode = 400;
        reject(err);
      }
    });

    req.on('error', (err) => {
      reject(err);
    });
  });
}

export async function loadTariffConfig() {
  const raw = await fs.readFile(CONFIG_PATH, 'utf8');
  return JSON.parse(raw);
}

/**
 * Create the HTTP server for MeterCheck AI.
 * @param {object} [options]
 */
export function createAppServer({
  tariffConfig,
  appConfig = loadAppConfig(process.env),
  apiKey = getServerCredentials(process.env).geminiApiKey,
  mapsApiKey = getServerCredentials(process.env).googleMapsApiKey,
  model = appConfig.gemini.ocrModel,
  agentModel,
  fetchFn = fetch,
  logger = defaultLogger,
  rateLimiter = new SlidingWindowRateLimiter({
    windowMs: appConfig.limits.rateLimits.ocr.windowMs,
    maxRequests: appConfig.limits.rateLimits.ocr.maxRequests,
  }),
  mapsRateLimiter = new SlidingWindowRateLimiter({
    windowMs: appConfig.limits.rateLimits.maps.windowMs,
    maxRequests: appConfig.limits.rateLimits.maps.maxRequests,
  }),
  agentRateLimiter = new SlidingWindowRateLimiter({
    windowMs: appConfig.limits.rateLimits.agent.windowMs,
    maxRequests: appConfig.limits.rateLimits.agent.maxRequests,
  }),
  voiceRateLimiter = new SlidingWindowRateLimiter({
    windowMs: appConfig.limits.rateLimits.voice.windowMs,
    maxRequests: appConfig.limits.rateLimits.voice.maxRequests,
  }),
  storageRepo = createStorageRepository({ logger }),
  storageRateLimiter = new SlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: 60,
  }),
  getMapsKey,
} = {}) {
  const resolvedAgentModel =
    agentModel || (model !== appConfig.gemini.ocrModel ? model : appConfig.gemini.agentModel);

  const storageHandler = createStorageHandler({
    repo: storageRepo,
    rateLimiter: storageRateLimiter,
    logger,
    maxBodyBytes: appConfig.limits.maxJsonBodyBytes,
  });

  const mapsConfigHandler = createMapsConfigHandler({
    ...(typeof getMapsKey === 'function' ? { getMapsKey } : {}),
    logger,
  });

  const plateOcrHandler = createPlateOcrHandler({
    apiKey,
    model,
    fetchFn,
    rateLimiter,
    logger,
  });

  const agentAssistHandler = createAgentAssistHandler({
    apiKey,
    mapsApiKey,
    model: resolvedAgentModel,
    fetchFn,
    getSavedJourneysFn: (uid, opts) => storageRepo.listJourneys(uid, opts?.limit || 25),
    verifySessionFn: (tokenHeader, requestedUid) =>
      storageRepo.verifySessionOwnership(tokenHeader, requestedUid),
    rateLimiter: agentRateLimiter,
    logger,
    maxBodyBytes: appConfig.limits.maxJsonBodyBytes,
  });

  const voiceSessionHandler = createVoiceSessionHandler({
    apiKey,
    mapsApiKey,
    model,
    fetchFn,
    rateLimiter: voiceRateLimiter,
    logger,
  });

  return http.createServer(async (req, res) => {
    const elapsed = startTimer();
    const method = req.method || 'GET';
    const correlationId = resolveCorrelationId(req);
    const reqLogger = logger.child({ correlationId, module: 'server' });

    let requestUrl;
    let pathname;
    try {
      requestUrl = new URL(req.url || '/', 'http://localhost');
      pathname = decodeURIComponent(requestUrl.pathname);
    } catch {
      sendJson(res, 400, { error: 'Malformed request URL.' }, { 'X-Request-Id': correlationId });
      reqLogger.logRequest({ method, url: '/', statusCode: 400, durationMs: elapsed() });
      return;
    }

    if (pathname === '/api/storage') {
      await storageHandler(req, res);
      return;
    }

    if (pathname === '/api/maps-config' || pathname === '/api/maps/config') {
      await mapsConfigHandler(req, res);
      return;
    }

    if (method === 'GET' && pathname === '/api/health') {
      const persistence = storageRepo.getPersistenceStatus();
      const browserMapsConfigured = Boolean(
        String(process.env.GOOGLE_MAPS_BROWSER_KEY || '').trim(),
      );
      sendJson(
        res,
        200,
        {
          ok: true,
          ocrConfigured: Boolean(apiKey),
          mapsProvider: mapsApiKey || browserMapsConfigured ? 'google' : 'osm-osrm',
          persistenceMode: persistence.mode,
          firestoreVerified: persistence.firestoreVerified,
          effectiveDate: tariffConfig?.effectiveDate || '2026-09-01',
          supportedLanguages: appConfig.languages.supported,
          features: appConfig.features,
        },
        { 'X-Request-Id': correlationId },
      );
      reqLogger.logRequest({ method, url: pathname, statusCode: 200, durationMs: elapsed() });
      return;
    }

    if (method === 'GET' && pathname === '/api/places') {
      const clientIp = getClientIp(req);
      const limitCheck = mapsRateLimiter.consume(clientIp);
      if (!limitCheck.allowed) {
        sendJson(
          res,
          429,
          { error: 'Too many place lookups. Please slow down.' },
          { 'X-Request-Id': correlationId },
        );
        reqLogger.logRequest({ method, url: pathname, statusCode: 429, durationMs: elapsed() });
        return;
      }
      try {
        const q = requestUrl.searchParams.get('q') || '';
        const result = await searchPlaces({ query: q, apiKey: mapsApiKey, fetchFn });
        sendJson(res, 200, result, {
          'Cache-Control': 'public, max-age=120',
          'X-Request-Id': correlationId,
        });
        reqLogger.logRequest({ method, url: pathname, statusCode: 200, durationMs: elapsed() });
      } catch (err) {
        sendJson(
          res,
          200,
          { provider: 'local', suggestions: [] },
          { 'X-Request-Id': correlationId },
        );
        reqLogger.logRequest({
          method,
          url: pathname,
          statusCode: 200,
          durationMs: elapsed(),
          error: err,
        });
      }
      return;
    }

    if (method === 'GET' && pathname === '/api/reverse') {
      const clientIp = getClientIp(req);
      const limitCheck = mapsRateLimiter.consume(clientIp);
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
        reqLogger.logRequest({ method, url: pathname, statusCode: 429, durationMs: elapsed() });
        return;
      }

      try {
        const rawLat = requestUrl.searchParams.get('lat');
        const rawLng = requestUrl.searchParams.get('lng');
        const lat = rawLat === null || rawLat === '' ? Number.NaN : Number(rawLat);
        const lng = rawLng === null || rawLng === '' ? Number.NaN : Number(rawLng);
        if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
          sendJson(
            res,
            400,
            { error: 'Valid lat and lng query parameters are required.' },
            { 'X-Request-Id': correlationId },
          );
          reqLogger.logRequest({ method, url: pathname, statusCode: 400, durationMs: elapsed() });
          return;
        }
        const resolved = await reverseGeocodeCoords({ lat, lng, apiKey: mapsApiKey, fetchFn });
        sendJson(res, 200, resolved, {
          'Cache-Control': 'public, max-age=300',
          'X-Request-Id': correlationId,
        });
        reqLogger.logRequest({ method, url: pathname, statusCode: 200, durationMs: elapsed() });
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
          method,
          url: pathname,
          statusCode,
          durationMs: elapsed(),
          error: err,
        });
      }
      return;
    }

    if (pathname === '/api/route') {
      if (method !== 'POST') {
        sendJson(
          res,
          405,
          { error: 'Method not allowed' },
          { Allow: 'POST', 'X-Request-Id': correlationId },
        );
        reqLogger.logRequest({ method, url: pathname, statusCode: 405, durationMs: elapsed() });
        return;
      }
      const clientIp = getClientIp(req);
      const limitCheck = mapsRateLimiter.consume(clientIp);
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
        reqLogger.logRequest({ method, url: pathname, statusCode: 429, durationMs: elapsed() });
        return;
      }

      try {
        const body = await readJsonBody(req, appConfig.limits.maxJsonBodyBytes);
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
          method,
          url: pathname,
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
          method,
          url: pathname,
          statusCode,
          durationMs: elapsed(),
          error: err,
        });
      }
      return;
    }

    if (method === 'GET' && (pathname === '/api/config' || pathname === '/config/tariff.json')) {
      sendJson(res, 200, tariffConfig, {
        'Cache-Control': 'public, max-age=300',
        'X-Request-Id': correlationId,
      });
      reqLogger.logRequest({ method, url: pathname, statusCode: 200, durationMs: elapsed() });
      return;
    }

    if (pathname === '/api/ocr-meter') {
      if (method !== 'POST') {
        sendJson(
          res,
          405,
          { error: 'Method not allowed' },
          { Allow: 'POST', 'X-Request-Id': correlationId },
        );
        reqLogger.logRequest({ method, url: pathname, statusCode: 405, durationMs: elapsed() });
        return;
      }
      const clientIp = getClientIp(req);
      const limitCheck = rateLimiter.consume(clientIp);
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
        reqLogger.logRequest({ method, url: pathname, statusCode: 429, durationMs: elapsed() });
        return;
      }

      try {
        const body = await readJsonBody(req, appConfig.limits.maxOcrBodyBytes);
        const validated = validateOcrPayload(body);
        if (!validated.ok) {
          sendJson(
            res,
            validated.status,
            { error: validated.error },
            { 'X-Request-Id': correlationId },
          );
          reqLogger.logRequest({
            method,
            url: pathname,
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
          method,
          url: pathname,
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
          method,
          url: pathname,
          statusCode,
          durationMs: elapsed(),
          error: err,
        });
      }
      return;
    }

    if (pathname === '/api/ocr-plate') {
      await plateOcrHandler(req, res);
      return;
    }

    if (pathname === '/api/agent/assist' || pathname === '/api/agent-assist') {
      await agentAssistHandler(req, res);
      return;
    }

    if (pathname === '/api/agent/voice-session' || pathname === '/api/voice-session') {
      await voiceSessionHandler(req, res);
      return;
    }

    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, { error: 'Method not allowed' }, { 'X-Request-Id': correlationId });
      reqLogger.logRequest({ method, url: pathname, statusCode: 405, durationMs: elapsed() });
      return;
    }

    // Serve static files from public/
    const relativePath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const resolvedPath = path.resolve(PUBLIC_DIR, relativePath);

    if (!resolvedPath.startsWith(PUBLIC_DIR + path.sep) && resolvedPath !== PUBLIC_DIR) {
      sendJson(res, 403, { error: 'Forbidden' }, { 'X-Request-Id': correlationId });
      reqLogger.logRequest({ method, url: pathname, statusCode: 403, durationMs: elapsed() });
      return;
    }

    try {
      const stat = await fs.stat(resolvedPath);
      const filePath = stat.isDirectory() ? path.join(resolvedPath, 'index.html') : resolvedPath;
      const ext = path.extname(filePath).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      const content = await fs.readFile(filePath);

      const extraStaticHeaders =
        pathname === '/sw.js'
          ? {
              'Service-Worker-Allowed': '/',
              'Cache-Control': 'no-cache',
            }
          : {};

      res.writeHead(200, {
        'Content-Type': contentType,
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'strict-origin-when-cross-origin',
        'X-Frame-Options': 'DENY',
        ...extraStaticHeaders,
      });
      if (method === 'HEAD') {
        res.end();
      } else {
        res.end(content);
      }
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const appConfig = loadAppConfig(process.env);
  const tariffConfig = await loadTariffConfig();
  const server = createAppServer({ tariffConfig, appConfig });
  server.listen(appConfig.port, () => {
    defaultLogger.info('server.started', {
      port: appConfig.port,
      url: `http://localhost:${appConfig.port}`,
      ocrConfigured: appConfig.credentialsConfigured.geminiApiKey,
      mapsProvider: appConfig.credentialsConfigured.googleMapsApiKey ? 'google' : 'osm-osrm',
    });
  });
}
