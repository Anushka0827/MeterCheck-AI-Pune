/**
 * @file api/storage.js
 * @description User session initialization, profile preferences, opt-in journey persistence,
 * and prepared complaint draft metadata HTTP handler (`/api/storage`).
 * Enforces strict HMAC-SHA256 session ownership (`requestedUid === tokenUid`) on all user data.
 */

import { defaultAppConfig } from '../config/app-config.js';
import { SlidingWindowRateLimiter } from '../lib/rate-limiter.js';
import { createStorageRepository } from '../lib/storage-repo.js';
import { getClientIp, parseJsonBody, sendJson } from '../lib/http-helpers.js';
import { defaultLogger, resolveCorrelationId, startTimer } from '../lib/logger.js';

const defaultRepo = createStorageRepository();
export const defaultStorageRepo = defaultRepo;

const defaultStorageRateLimiter = new SlidingWindowRateLimiter({
  windowMs: 60_000,
  maxRequests: 60,
});

function getHeaderCaseInsensitive(req, targetName) {
  const headers = req?.headers;
  if (!headers || typeof headers !== 'object') return '';
  const lower = targetName.toLowerCase();
  if (headers[lower] !== undefined) {
    const val = headers[lower];
    return Array.isArray(val) ? String(val[0] || '') : String(val || '');
  }
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      return Array.isArray(v) ? String(v[0] || '') : String(v || '');
    }
  }
  return '';
}

export function extractSessionTokenHeader(req) {
  const auth = getHeaderCaseInsensitive(req, 'authorization').trim();
  if (auth) return auth;
  const custom = getHeaderCaseInsensitive(req, 'x-metercheck-session').trim();
  return custom;
}

export function createStorageHandler({
  repo = defaultRepo,
  rateLimiter = defaultStorageRateLimiter,
  logger = defaultLogger,
  maxBodyBytes = defaultAppConfig.limits.maxJsonBodyBytes,
} = {}) {
  return async function storageHandler(req, res) {
    const elapsed = startTimer();
    const method = String(req.method || 'GET').toUpperCase();
    const correlationId = resolveCorrelationId(req);
    const reqLogger = logger.child({ correlationId, module: 'api/storage' });

    if (!['GET', 'POST', 'PATCH', 'DELETE'].includes(method)) {
      sendJson(
        res,
        405,
        { error: 'Method not allowed' },
        { Allow: 'GET, POST, PATCH, DELETE', 'X-Request-Id': correlationId },
      );
      reqLogger.logRequest({
        method,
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
          error: `Too many storage requests. Please wait ${limitCheck.retryAfterSeconds}s and try again.`,
        },
        {
          'Retry-After': String(limitCheck.retryAfterSeconds),
          'X-RateLimit-Limit': String(limitCheck.limit),
          'X-RateLimit-Remaining': '0',
          'X-Request-Id': correlationId,
        },
      );
      reqLogger.logRequest({
        method,
        url: req.url,
        statusCode: 429,
        durationMs: elapsed(),
      });
      return;
    }

    const rateHeaders = {
      'X-RateLimit-Limit': String(limitCheck.limit),
      'X-RateLimit-Remaining': String(limitCheck.remaining),
      'X-Request-Id': correlationId,
    };

    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || '/api/storage', 'http://localhost');
    } catch {
      sendJson(res, 400, { error: 'Malformed request URL.' }, rateHeaders);
      reqLogger.logRequest({ method, url: '/', statusCode: 400, durationMs: elapsed() });
      return;
    }

    const queryUid = parsedUrl.searchParams.get('uid') || req.query?.uid || '';

    try {
      if (method === 'GET') {
        const tokenHeader = extractSessionTokenHeader(req);
        if (!queryUid && tokenHeader) {
          // Verify token authenticity first so forged tokens still get 401
          repo.verifySessionOwnership(tokenHeader, '__missing_uid__');
        }
        const { uid } = repo.verifySessionOwnership(tokenHeader, queryUid);

        const rawLimit = parsedUrl.searchParams.get('limit') || req.query?.limit || '25';
        const [profile, journeys, complaints] = await Promise.all([
          repo.getProfile(uid),
          repo.listJourneys(uid, rawLimit),
          repo.listComplaints(uid, rawLimit),
        ]);

        const persistenceMode = repo.getPersistenceStatus().mode;
        sendJson(
          res,
          200,
          {
            profile,
            journeys,
            complaints,
            persistenceMode,
          },
          rateHeaders,
        );
        reqLogger.logRequest({
          method,
          url: req.url,
          statusCode: 200,
          durationMs: elapsed(),
          rateLimitRemaining: limitCheck.remaining,
        });
        return;
      }

      if (method === 'DELETE') {
        const tokenHeader = extractSessionTokenHeader(req);
        const { uid } = repo.verifySessionOwnership(tokenHeader, queryUid);

        const clearAll =
          parsedUrl.searchParams.get('all') === 'true' ||
          parsedUrl.searchParams.get('all') === '1' ||
          req.query?.all === 'true';
        const journeyId = parsedUrl.searchParams.get('journeyId') || req.query?.journeyId || '';

        if (clearAll) {
          const cleared = await repo.clearJourneys(uid);
          const persistenceMode = repo.getPersistenceStatus().mode;
          sendJson(
            res,
            200,
            {
              ok: true,
              cleared: true,
              clearedCount: cleared.clearedCount,
              persistenceMode,
            },
            rateHeaders,
          );
          reqLogger.logRequest({ method, url: req.url, statusCode: 200, durationMs: elapsed() });
          return;
        }

        if (journeyId) {
          const deleted = await repo.deleteJourney(uid, journeyId);
          const persistenceMode = repo.getPersistenceStatus().mode;
          sendJson(
            res,
            200,
            {
              ok: true,
              deleted: deleted.deleted,
              journeyId: deleted.journeyId,
              persistenceMode,
            },
            rateHeaders,
          );
          reqLogger.logRequest({ method, url: req.url, statusCode: 200, durationMs: elapsed() });
          return;
        }

        sendJson(
          res,
          400,
          { error: 'Specify journeyId or all=true query parameter to delete.' },
          rateHeaders,
        );
        reqLogger.logRequest({ method, url: req.url, statusCode: 400, durationMs: elapsed() });
        return;
      }

      // Parse JSON body for POST and PATCH
      let body;
      try {
        body = await parseJsonBody(req, maxBodyBytes);
      } catch (parseErr) {
        const parseStatus = parseErr.statusCode || 400;
        sendJson(
          res,
          parseStatus,
          { error: parseStatus === 413 ? 'Request payload too large.' : 'Invalid JSON body.' },
          rateHeaders,
        );
        reqLogger.logRequest({
          method,
          url: req.url,
          statusCode: parseStatus,
          durationMs: elapsed(),
        });
        return;
      }

      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        sendJson(res, 400, { error: 'Request body must be a JSON object.' }, rateHeaders);
        reqLogger.logRequest({ method, url: req.url, statusCode: 400, durationMs: elapsed() });
        return;
      }

      const action =
        method === 'PATCH'
          ? String(body.action || 'profile:update').trim()
          : String(body.action || '').trim();

      if (method === 'POST' && action === 'session:init') {
        const session = await repo.initSession({
          displayName: body.displayName,
          preferredLanguage: body.preferredLanguage,
          isGuest: body.isGuest,
          historyOptIn: body.historyOptIn,
          preferences: body.preferences,
        });

        sendJson(
          res,
          200,
          {
            uid: session.uid,
            sessionToken: session.sessionToken,
            profile: session.profile,
            persistenceMode: session.persistenceMode,
          },
          {
            ...rateHeaders,
            'X-MeterCheck-Session': session.sessionToken,
          },
        );
        reqLogger.logRequest({ method, url: req.url, statusCode: 200, durationMs: elapsed() });
        return;
      }

      // All remaining POST / PATCH actions require strict session ownership verification
      const tokenHeader = extractSessionTokenHeader(req);
      const targetUid = String(body.uid || queryUid || '').trim();
      const { uid } = repo.verifySessionOwnership(tokenHeader, targetUid);

      if (action === 'profile:update') {
        const profile = await repo.updateProfile(uid, {
          displayName: body.displayName,
          preferredLanguage: body.preferredLanguage,
          historyOptIn: body.historyOptIn,
          preferences: body.preferences,
          isGuest: body.isGuest,
        });
        const persistenceMode = repo.getPersistenceStatus().mode;
        sendJson(res, 200, { profile, persistenceMode }, rateHeaders);
        reqLogger.logRequest({ method, url: req.url, statusCode: 200, durationMs: elapsed() });
        return;
      }

      if (action === 'journey:save') {
        const journeyPayload =
          body.journey && typeof body.journey === 'object' ? body.journey : body;
        const saved = await repo.saveJourney(uid, journeyPayload, { optIn: body.optIn });
        const { deduplicated, ...journey } = saved;
        const persistenceMode = repo.getPersistenceStatus().mode;
        sendJson(
          res,
          200,
          {
            journey,
            journeyId: journey.journeyId,
            deduplicated,
            persistenceMode,
          },
          rateHeaders,
        );
        reqLogger.logRequest({ method, url: req.url, statusCode: 200, durationMs: elapsed() });
        return;
      }

      if (action === 'complaint:save') {
        const complaintPayload =
          body.complaint && typeof body.complaint === 'object' ? body.complaint : body;
        const complaint = await repo.saveComplaintDraft(uid, complaintPayload);
        const persistenceMode = repo.getPersistenceStatus().mode;
        sendJson(
          res,
          200,
          {
            complaint,
            complaintId: complaint.complaintId,
            persistenceMode,
          },
          rateHeaders,
        );
        reqLogger.logRequest({ method, url: req.url, statusCode: 200, durationMs: elapsed() });
        return;
      }

      if (action === 'journey:delete') {
        const deleted = await repo.deleteJourney(uid, body.journeyId);
        const persistenceMode = repo.getPersistenceStatus().mode;
        sendJson(
          res,
          200,
          {
            ok: true,
            deleted: deleted.deleted,
            journeyId: deleted.journeyId,
            persistenceMode,
          },
          rateHeaders,
        );
        reqLogger.logRequest({ method, url: req.url, statusCode: 200, durationMs: elapsed() });
        return;
      }

      if (action === 'journey:clear') {
        const cleared = await repo.clearJourneys(uid);
        const persistenceMode = repo.getPersistenceStatus().mode;
        sendJson(
          res,
          200,
          {
            ok: true,
            cleared: true,
            clearedCount: cleared.clearedCount,
            persistenceMode,
          },
          rateHeaders,
        );
        reqLogger.logRequest({ method, url: req.url, statusCode: 200, durationMs: elapsed() });
        return;
      }

      sendJson(
        res,
        400,
        {
          error:
            'Unsupported storage action. Expected session:init, profile:update, journey:save, or complaint:save.',
        },
        rateHeaders,
      );
      reqLogger.logRequest({ method, url: req.url, statusCode: 400, durationMs: elapsed() });
    } catch (err) {
      const statusCode = err.statusCode || 500;
      const safeMessage =
        statusCode >= 500
          ? 'Storage service temporarily unavailable. Fare checks remain unaffected.'
          : err.message || 'Storage request failed.';

      sendJson(
        res,
        statusCode,
        {
          error: safeMessage,
          ...(err.code ? { code: err.code } : {}),
        },
        rateHeaders,
      );
      reqLogger.logRequest({
        method,
        url: req.url,
        statusCode,
        durationMs: elapsed(),
        error: err,
      });
    }
  };
}

export default function handler(req, res) {
  return createStorageHandler()(req, res);
}
