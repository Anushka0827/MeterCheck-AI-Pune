/**
 * @file lib/fetch-with-retry.js
 * @description Resilient HTTP fetch wrapper providing configurable per-attempt
 * timeouts and bounded exponential-backoff retries for transient upstream failures.
 */

import { defaultAppConfig } from '../config/app-config.js';

const TRANSIENT_ERROR_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_SOCKET',
]);

function sleep(ms) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function computeBackoffMs(attempt, baseDelayMs, maxDelayMs, retryAfterHeader = null) {
  if (retryAfterHeader) {
    const retrySec = Number.parseFloat(retryAfterHeader);
    if (Number.isFinite(retrySec) && retrySec >= 0) {
      const retryMs = Math.round(retrySec * 1000);
      if (retryMs <= maxDelayMs) return retryMs;
    }
  }
  const exp = baseDelayMs * 2 ** attempt;
  const jitter = Math.floor(Math.random() * Math.max(1, Math.round(baseDelayMs * 0.2)));
  return Math.min(maxDelayMs, exp + jitter);
}

function isTransientNetworkError(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.isTimeout || err.name === 'AbortError' || err.name === 'TimeoutError') return true;
  if (err.name === 'TypeError') return true;
  if (typeof err.code === 'string' && TRANSIENT_ERROR_CODES.has(err.code)) return true;
  if (err.cause && typeof err.cause === 'object' && TRANSIENT_ERROR_CODES.has(err.cause.code)) {
    return true;
  }
  return false;
}

function createTimeoutError(timeoutMs) {
  const err = new Error(`Upstream request timed out after ${timeoutMs}ms.`);
  err.name = 'TimeoutError';
  err.code = 'ETIMEDOUT';
  err.statusCode = 504;
  err.isTimeout = true;
  return err;
}

async function fetchAttemptWithTimeout(fetchFn, url, init, timeoutMs) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return fetchFn(url, init);
  }

  const controller = new AbortController();
  const callerSignal = init?.signal;
  const onCallerAbort = () => controller.abort(callerSignal?.reason);

  if (callerSignal) {
    if (callerSignal.aborted) {
      throw callerSignal.reason || createTimeoutError(timeoutMs);
    }
    callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }

  let timerId = null;
  const timeoutPromise = new Promise((_, reject) => {
    timerId = setTimeout(() => {
      const timeoutErr = createTimeoutError(timeoutMs);
      controller.abort(timeoutErr);
      reject(timeoutErr);
    }, timeoutMs);
  });

  try {
    return await Promise.race([
      fetchFn(url, { ...init, signal: controller.signal }),
      timeoutPromise,
    ]);
  } catch (err) {
    if (controller.signal.aborted && !callerSignal?.aborted) {
      throw createTimeoutError(timeoutMs);
    }
    throw err;
  } finally {
    if (timerId !== null) clearTimeout(timerId);
    if (callerSignal) callerSignal.removeEventListener('abort', onCallerAbort);
  }
}

/**
 * Execute an HTTP request with per-attempt timeout and bounded retries on transient failures.
 * Attaches non-enumerable `retryCount` to the resolved Response.
 *
 * @param {string} url
 * @param {RequestInit} [init={}]
 * @param {object} [options={}]
 * @param {typeof fetch} [options.fetchFn=fetch]
 * @param {number} [options.timeoutMs]
 * @param {number} [options.maxRetries]
 * @param {number} [options.baseDelayMs]
 * @param {number} [options.maxDelayMs]
 * @param {readonly number[]} [options.retryableStatusCodes]
 * @param {(info: { attempt: number, reason: string, delayMs: number }) => void} [options.onRetry]
 * @returns {Promise<Response & { retryCount?: number }>}
 */
export async function fetchWithReliability(url, init = {}, options = {}) {
  const {
    fetchFn = fetch,
    timeoutMs = defaultAppConfig.timeouts.mapsRouteMs,
    maxRetries = defaultAppConfig.retries.maxRetries,
    baseDelayMs = defaultAppConfig.retries.baseDelayMs,
    maxDelayMs = defaultAppConfig.retries.maxDelayMs,
    retryableStatusCodes = defaultAppConfig.retries.retryableStatusCodes,
    onRetry = null,
  } = options;

  const retryableSet = new Set(retryableStatusCodes);
  const boundedMaxRetries = Math.max(0, Math.min(5, Math.floor(maxRetries)));

  for (let attempt = 0; attempt <= boundedMaxRetries; attempt += 1) {
    try {
      const response = await fetchAttemptWithTimeout(fetchFn, url, init, timeoutMs);

      if (!response.ok && retryableSet.has(response.status) && attempt < boundedMaxRetries) {
        const retryAfter = response.headers?.get?.('retry-after') || null;
        const delayMs = computeBackoffMs(attempt, baseDelayMs, maxDelayMs, retryAfter);
        response.body?.cancel?.().catch(() => {});
        if (typeof onRetry === 'function') {
          onRetry({ attempt: attempt + 1, reason: `HTTP_${response.status}`, delayMs });
        }
        await sleep(delayMs);
        continue;
      }

      try {
        Object.defineProperty(response, 'retryCount', {
          value: attempt,
          enumerable: false,
          configurable: true,
        });
      } catch {
        // Ignore if Response instance is frozen
      }
      return response;
    } catch (err) {
      if (attempt < boundedMaxRetries && isTransientNetworkError(err)) {
        const delayMs = computeBackoffMs(attempt, baseDelayMs, maxDelayMs);
        if (typeof onRetry === 'function') {
          onRetry({ attempt: attempt + 1, reason: err.code || err.name || 'NETWORK_ERROR', delayMs });
        }
        await sleep(delayMs);
        continue;
      }
      throw err;
    }
  }

  throw createTimeoutError(timeoutMs);
}
