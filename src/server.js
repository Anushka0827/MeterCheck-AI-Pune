import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SlidingWindowRateLimiter } from '../lib/rate-limiter.js';
import { readMeterWithGemini, validateOcrPayload } from '../lib/gemini-ocr.js';
import { computeDrivingRoute, reverseGeocodeCoords, searchPlaces } from '../lib/maps-service.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const CONFIG_PATH = path.resolve(__dirname, '..', 'config', 'tariff.json');

const MAX_BODY_BYTES = 7 * 1024 * 1024; // ~7 MB JSON wrapper for up to 5 MB binary image

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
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
 * Create the HTTP server for MeterCheck Pune.
 * @param {object} [options]
 */
export function createAppServer({
  tariffConfig,
  apiKey = process.env.GEMINI_API_KEY || '',
  mapsApiKey = process.env.GOOGLE_MAPS_API_KEY || '',
  model = process.env.GEMINI_MODEL || 'gemini-2.5-flash',
  fetchFn = fetch,
  rateLimiter = new SlidingWindowRateLimiter({
    windowMs: Number(process.env.OCR_RATE_WINDOW_MS || 60_000),
    maxRequests: Number(process.env.OCR_RATE_MAX || 15),
  }),
  mapsRateLimiter = new SlidingWindowRateLimiter({
    windowMs: Number(process.env.MAPS_RATE_WINDOW_MS || 60_000),
    maxRequests: Number(process.env.MAPS_RATE_MAX || 30),
  }),
} = {}) {
  return http.createServer(async (req, res) => {
    const method = req.method || 'GET';
    const requestUrl = new URL(req.url || '/', 'http://localhost');
    const pathname = decodeURIComponent(requestUrl.pathname);

    if (method === 'GET' && pathname === '/api/health') {
      sendJson(res, 200, {
        ok: true,
        ocrConfigured: Boolean(apiKey),
        mapsProvider: mapsApiKey ? 'google' : 'osm-osrm',
        effectiveDate: tariffConfig?.effectiveDate || '2026-09-01',
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/places') {
      const clientIp = getClientIp(req);
      const limitCheck = mapsRateLimiter.consume(clientIp);
      if (!limitCheck.allowed) {
        sendJson(res, 429, { error: 'Too many place lookups. Please slow down.' });
        return;
      }
      try {
        const q = requestUrl.searchParams.get('q') || '';
        const result = await searchPlaces({ query: q, apiKey: mapsApiKey, fetchFn });
        sendJson(res, 200, result, { 'Cache-Control': 'public, max-age=120' });
      } catch {
        sendJson(res, 200, { provider: 'local', suggestions: [] });
      }
      return;
    }

    if (method === 'GET' && pathname === '/api/reverse') {
      const clientIp = getClientIp(req);
      const limitCheck = mapsRateLimiter.consume(clientIp);
      if (!limitCheck.allowed) {
        sendJson(res, 429, { error: 'Too many location lookups. Please slow down.' });
        return;
      }
      const lat = Number(requestUrl.searchParams.get('lat'));
      const lng = Number(requestUrl.searchParams.get('lng'));
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
        sendJson(res, 400, { error: 'Valid lat and lng query parameters are required.' });
        return;
      }
      const resolved = await reverseGeocodeCoords({ lat, lng, fetchFn });
      sendJson(res, 200, resolved, { 'Cache-Control': 'public, max-age=300' });
      return;
    }

    if (method === 'POST' && pathname === '/api/route') {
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
          },
        );
        return;
      }

      try {
        const body = await readJsonBody(req, 64 * 1024);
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
      return;
    }

    if (method === 'GET' && (pathname === '/api/config' || pathname === '/config/tariff.json')) {
      sendJson(res, 200, tariffConfig, {
        'Cache-Control': 'public, max-age=300',
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/ocr-meter') {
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
          },
        );
        return;
      }

      try {
        const body = await readJsonBody(req);
        const validated = validateOcrPayload(body);
        if (!validated.ok) {
          sendJson(res, validated.status, { error: validated.error });
          return;
        }

        const result = await readMeterWithGemini({
          data: validated.data,
          mimeType: validated.mimeType,
          apiKey,
          model,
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
            statusCode >= 500 && statusCode !== 503
              ? 'Unable to process meter photo right now. Please enter the meter reading manually.'
              : err.message,
        });
      }
      return;
    }

    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, { error: 'Method not allowed' });
      return;
    }

    // Serve static files from public/
    const relativePath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const resolvedPath = path.resolve(PUBLIC_DIR, relativePath);

    if (!resolvedPath.startsWith(PUBLIC_DIR + path.sep) && resolvedPath !== PUBLIC_DIR) {
      sendJson(res, 403, { error: 'Forbidden' });
      return;
    }

    try {
      const stat = await fs.stat(resolvedPath);
      const filePath = stat.isDirectory() ? path.join(resolvedPath, 'index.html') : resolvedPath;
      const ext = path.extname(filePath).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      const content = await fs.readFile(filePath);

      res.writeHead(200, {
        'Content-Type': contentType,
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'strict-origin-when-cross-origin',
        'X-Frame-Options': 'DENY',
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
  const port = Number(process.env.PORT || 8080);
  const tariffConfig = await loadTariffConfig();
  const server = createAppServer({ tariffConfig });
  server.listen(port, () => {
    console.log(`MeterCheck Pune listening on http://localhost:${port}`);
  });
}
