import { SlidingWindowRateLimiter } from '../lib/rate-limiter.js';
import { readMeterWithGemini, validateOcrPayload } from '../lib/gemini-ocr.js';
import { getClientIp, parseJsonBody, sendJson } from '../lib/http-helpers.js';

const defaultRateLimiter = new SlidingWindowRateLimiter({
  windowMs: Number(process.env.OCR_RATE_WINDOW_MS || 60_000),
  maxRequests: Number(process.env.OCR_RATE_MAX || 15),
});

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
