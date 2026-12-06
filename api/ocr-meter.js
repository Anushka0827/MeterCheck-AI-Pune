import { SlidingWindowRateLimiter } from '../lib/rate-limiter.js';
import { readMeterWithGemini, validateOcrPayload } from '../lib/gemini-ocr.js';

const MAX_BODY_BYTES = 7 * 1024 * 1024;

const defaultRateLimiter = new SlidingWindowRateLimiter({
  windowMs: Number(process.env.OCR_RATE_WINDOW_MS || 60_000),
  maxRequests: Number(process.env.OCR_RATE_MAX || 15),
});

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  for (const [k, v] of Object.entries(extraHeaders)) {
    res.setHeader(k, v);
  }
  res.end(JSON.stringify(payload));
}

function getClientIp(req) {
  const forwarded = req.headers?.['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim().length > 0) {
    return forwarded.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

async function parseJsonBody(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    return req.body;
  }
  if (typeof req.body === 'string') {
    return JSON.parse(req.body);
  }

  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    totalBytes += chunk.length;
    if (totalBytes > MAX_BODY_BYTES) {
      const err = new Error('Request payload too large.');
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return JSON.parse(text);
}

export function createOcrHandler({
  apiKey = process.env.GEMINI_API_KEY || '',
  model = process.env.GEMINI_MODEL || 'gemini-2.5-flash',
  fetchFn = fetch,
  rateLimiter = defaultRateLimiter,
} = {}) {
  return async function ocrHandler(req, res) {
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
      let body;
      try {
        body = await parseJsonBody(req);
      } catch (parseErr) {
        sendJson(res, parseErr.statusCode || 400, { error: 'Invalid JSON body.' });
        return;
      }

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
  };
}

export default function handler(req, res) {
  return createOcrHandler()(req, res);
}
