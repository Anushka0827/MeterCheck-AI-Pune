/**
 * @file api/agent-assist.js
 * @description Agentic multi-turn fare & cab-dispute investigation handler (`POST /api/agent/assist`).
 * Enforces POST-only routing, per-IP sliding-window rate limiting, 64 KB payload cap,
 * `X-Request-Id` correlation headers, and sanitized structured logging.
 */

import { defaultAppConfig, getServerCredentials } from '../config/app-config.js';
import { investigateFareDispute } from '../lib/fare-agent.js';
import { getClientIp, parseJsonBody, sendJson } from '../lib/http-helpers.js';
import { defaultLogger, resolveCorrelationId, startTimer } from '../lib/logger.js';
import { SlidingWindowRateLimiter } from '../lib/rate-limiter.js';
import { defaultStorageRepo, extractSessionTokenHeader } from './storage.js';

const defaultAgentRateLimiter = new SlidingWindowRateLimiter({
  windowMs: defaultAppConfig.limits.rateLimits.agent.windowMs,
  maxRequests: defaultAppConfig.limits.rateLimits.agent.maxRequests,
});

function buildBaseHeaders(correlationId, extra = {}) {
  return {
    'X-Request-Id': correlationId,
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    ...extra,
  };
}

async function readBoundedAgentBody(req, maxBytes) {
  if (typeof req.body === 'string') {
    if (Buffer.byteLength(req.body, 'utf8') > maxBytes) {
      const err = new Error('Request payload too large.');
      err.statusCode = 413;
      throw err;
    }
    return JSON.parse(req.body);
  }

  if (Buffer.isBuffer(req.body)) {
    if (req.body.byteLength > maxBytes) {
      const err = new Error('Request payload too large.');
      err.statusCode = 413;
      throw err;
    }
    return JSON.parse(req.body.toString('utf8'));
  }

  if (req.body && typeof req.body === 'object') {
    const serializedBytes = Buffer.byteLength(JSON.stringify(req.body), 'utf8');
    if (serializedBytes > maxBytes) {
      const err = new Error('Request payload too large.');
      err.statusCode = 413;
      throw err;
    }
    return req.body;
  }

  return parseJsonBody(req, maxBytes);
}

/**
 * Create the `POST /api/agent/assist` request handler with injectable dependencies.
 *
 * @param {object} [options]
 * @param {string} [options.apiKey]
 * @param {string} [options.mapsApiKey]
 * @param {string} [options.model]
 * @param {typeof fetch} [options.fetchFn=fetch]
 * @param {(uid: string, opts?: object) => Promise<Array<object>>} [options.getSavedJourneysFn]
 * @param {SlidingWindowRateLimiter} [options.rateLimiter]
 * @param {ReturnType<import('../lib/logger.js').createLogger>} [options.logger]
 * @param {number} [options.maxBodyBytes]
 */
export function createAgentAssistHandler({
  apiKey = getServerCredentials().geminiApiKey,
  mapsApiKey = getServerCredentials().googleMapsApiKey,
  model = defaultAppConfig.gemini.agentModel,
  fetchFn = fetch,
  getSavedJourneysFn = (uid, opts) => defaultStorageRepo.listJourneys(uid, opts?.limit || 25),
  verifySessionFn = null,
  rateLimiter = defaultAgentRateLimiter,
  logger = defaultLogger,
  maxBodyBytes = defaultAppConfig.limits.maxJsonBodyBytes,
} = {}) {
  return async function agentAssistHandler(req, res) {
    const elapsed = startTimer();
    const correlationId = resolveCorrelationId(req);
    const reqLogger = logger.child({ correlationId, module: 'api/agent-assist' });

    if (req.method !== 'POST') {
      sendJson(
        res,
        405,
        { error: 'Method not allowed' },
        buildBaseHeaders(correlationId, { Allow: 'POST' }),
      );
      reqLogger.logRequest({
        method: req.method,
        url: req.url,
        statusCode: 405,
        durationMs: elapsed(),
      });
      return;
    }

    const limitCheck = rateLimiter.consume(getClientIp(req));
    if (!limitCheck.allowed) {
      sendJson(
        res,
        429,
        {
          error: `Too many fare investigation requests. Please wait ${limitCheck.retryAfterSeconds}s and try again.`,
        },
        buildBaseHeaders(correlationId, {
          'Retry-After': String(limitCheck.retryAfterSeconds),
          'X-RateLimit-Limit': String(limitCheck.limit),
          'X-RateLimit-Remaining': '0',
        }),
      );
      reqLogger.logRequest({
        method: req.method,
        url: req.url,
        statusCode: 429,
        durationMs: elapsed(),
      });
      return;
    }

    let body;
    try {
      body = await readBoundedAgentBody(req, maxBodyBytes);
    } catch (parseErr) {
      const parseStatus = parseErr.statusCode === 413 ? 413 : 400;
      sendJson(
        res,
        parseStatus,
        {
          error: parseStatus === 413 ? 'Request payload too large.' : 'Invalid JSON body.',
        },
        buildBaseHeaders(correlationId),
      );
      reqLogger.logRequest({
        method: req.method,
        url: req.url,
        statusCode: parseStatus,
        durationMs: elapsed(),
      });
      return;
    }

    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      sendJson(
        res,
        400,
        { error: 'Request body must be a JSON object.' },
        buildBaseHeaders(correlationId),
      );
      reqLogger.logRequest({
        method: req.method,
        url: req.url,
        statusCode: 400,
        durationMs: elapsed(),
      });
      return;
    }

    try {
      let resolvedUid = body.uid;
      if (typeof verifySessionFn === 'function') {
        const tokenHeader = extractSessionTokenHeader(req);
        if (body.uid && tokenHeader) {
          resolvedUid = verifySessionFn(tokenHeader, body.uid).uid;
        } else {
          resolvedUid = null;
        }
      }

      const result = await investigateFareDispute({
        query: body.query,
        language: body.language,
        mode: body.mode,
        journeyState: body.journeyState,
        context: body.context,
        uid: resolvedUid,
        apiKey,
        mapsApiKey,
        model,
        fetchFn,
        getSavedJourneysFn,
        logger: reqLogger,
      });

      sendJson(
        res,
        200,
        result,
        buildBaseHeaders(correlationId, {
          'X-RateLimit-Limit': String(limitCheck.limit),
          'X-RateLimit-Remaining': String(limitCheck.remaining),
        }),
      );
      reqLogger.logRequest({
        method: req.method,
        url: req.url,
        statusCode: 200,
        durationMs: elapsed(),
        rateLimitRemaining: limitCheck.remaining,
      });
    } catch (err) {
      const rawStatus = Number(err?.statusCode) || (err instanceof RangeError ? 400 : 502);
      const statusCode =
        rawStatus === 400 ||
        rawStatus === 401 ||
        rawStatus === 403 ||
        rawStatus === 413 ||
        rawStatus === 429 ||
        rawStatus === 502 ||
        rawStatus === 503 ||
        rawStatus === 504
          ? rawStatus
          : 502;

      const clientMessage =
        statusCode === 503
          ? 'Server GEMINI_API_KEY is not configured.'
          : statusCode === 504
            ? 'Fare investigation timed out. You can still use the instant fare calculator.'
            : statusCode >= 500
              ? 'Unable to complete AI fare investigation right now. Please try the instant fare calculator.'
              : err.message || 'Invalid fare investigation request.';

      sendJson(res, statusCode, { error: clientMessage }, buildBaseHeaders(correlationId));
      reqLogger.logRequest({
        method: req.method,
        url: req.url,
        statusCode,
        durationMs: elapsed(),
        error: err,
      });
    }
  };
}

export default function handler(req, res) {
  return createAgentAssistHandler({
    verifySessionFn: (token, uid) => defaultStorageRepo.verifySessionOwnership(token, uid),
  })(req, res);
}
