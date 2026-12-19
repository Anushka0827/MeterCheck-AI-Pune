#!/usr/bin/env node
/**
 * @file scripts/smoke-test.mjs
 * @description End-to-end readiness and contract smoke tests for MeterCheck AI
 * (local server and deployed Cloud Run instances). Never burns Gemini tokens on OCR/voice
 * validation checks, and verifies Phase 2 endpoints conditionally via `/api/health` feature flags.
 */

import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const DEFAULT_SMOKE_BASE_URL = 'http://127.0.0.1:8080';

const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function normalizeBaseUrl(rawUrl) {
  const candidate = String(rawUrl || '').trim();
  if (!candidate) {
    throw new Error('Smoke test requires a non-empty baseUrl (e.g. http://127.0.0.1:8080).');
  }
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`Invalid smoke test baseUrl: "${candidate}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported protocol "${parsed.protocol}" in baseUrl "${candidate}"`);
  }
  return candidate.replace(/\/+$/, '');
}

async function parseJsonSafe(res, label) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(
      `Smoke check [${label}] returned invalid JSON (status ${res.status}): ${text.slice(0, 180)}`,
    );
  }
}

function assertCondition(condition, label, detail) {
  if (!condition) {
    throw new Error(`Smoke check [${label}] failed: ${detail}`);
  }
}

/**
 * Execute all readiness and API contract smoke checks against a target MeterCheck AI server.
 * @param {object} [options]
 * @param {string} [options.baseUrl]
 * @param {typeof fetch} [options.fetchFn=fetch]
 * @returns {Promise<{ ok: true, baseUrl: string, checks: Array<{ name: string, method: string, path: string, status: number, durationMs: number, ok: true }> }>}
 */
export async function runSmokeTests({
  baseUrl = process.env.SMOKE_BASE_URL || DEFAULT_SMOKE_BASE_URL,
  fetchFn = fetch,
} = {}) {
  if (typeof fetchFn !== 'function') {
    throw new TypeError('fetchFn must be a function.');
  }

  const normalizedBaseUrl = normalizeBaseUrl(baseUrl);
  const checks = [];

  async function runCheck({ name, method = 'GET', requestPath, init = {}, verify }) {
    const startedAt = performance.now();
    const url = `${normalizedBaseUrl}${requestPath}`;
    let res;
    try {
      res = await fetchFn(url, { method, ...init });
    } catch (err) {
      throw new Error(
        `Smoke check [${name}] (${method} ${requestPath}) network request failed: ${err?.message || String(err)}`,
      );
    }

    await verify(res, `${name} (${method} ${requestPath})`);

    const durationMs = Math.round((performance.now() - startedAt) * 100) / 100;
    checks.push({
      name,
      method,
      path: requestPath,
      status: res.status,
      durationMs,
      ok: true,
    });
  }

  let healthPayload = null;

  // 1. GET /api/health
  await runCheck({
    name: 'health_probe',
    method: 'GET',
    requestPath: '/api/health',
    verify: async (res, label) => {
      assertCondition(res.status === 200, label, `expected HTTP 200, got ${res.status}`);
      const requestId = res.headers.get('x-request-id');
      assertCondition(
        typeof requestId === 'string' && requestId.trim().length > 0,
        label,
        'missing X-Request-Id response header',
      );
      const data = await parseJsonSafe(res, label);
      assertCondition(data?.ok === true, label, `expected ok === true, got ${JSON.stringify(data?.ok)}`);
      assertCondition(
        Array.isArray(data?.supportedLanguages) && data.supportedLanguages.length > 0,
        label,
        'expected non-empty supportedLanguages array',
      );
      healthPayload = data;
    },
  });

  // 2. GET /
  await runCheck({
    name: 'frontend_index_html',
    method: 'GET',
    requestPath: '/',
    verify: async (res, label) => {
      assertCondition(res.status === 200, label, `expected HTTP 200, got ${res.status}`);
      const contentType = (res.headers.get('content-type') || '').toLowerCase();
      assertCondition(
        contentType.includes('text/html'),
        label,
        `expected text/html Content-Type, got "${contentType}"`,
      );
      const html = await res.text();
      assertCondition(
        html.includes('MeterCheck'),
        label,
        'expected HTML response to contain "MeterCheck"',
      );
    },
  });

  // 3. GET /config/tariff.json
  await runCheck({
    name: 'tariff_config',
    method: 'GET',
    requestPath: '/config/tariff.json',
    verify: async (res, label) => {
      assertCondition(res.status === 200, label, `expected HTTP 200, got ${res.status}`);
      const tariff = await parseJsonSafe(res, label);
      assertCondition(
        tariff?.effectiveDate === '2026-09-01',
        label,
        `expected effectiveDate === "2026-09-01", got ${JSON.stringify(tariff?.effectiveDate)}`,
      );
      assertCondition(
        tariff?.baseFare?.minimumRupees === 30,
        label,
        `expected baseFare.minimumRupees === 30, got ${JSON.stringify(tariff?.baseFare?.minimumRupees)}`,
      );
    },
  });

  // 4. GET /api/places?q=Hinjewadi
  await runCheck({
    name: 'places_autocomplete',
    method: 'GET',
    requestPath: '/api/places?q=Hinjewadi',
    verify: async (res, label) => {
      assertCondition(res.status === 200, label, `expected HTTP 200, got ${res.status}`);
      const data = await parseJsonSafe(res, label);
      assertCondition(
        Array.isArray(data?.suggestions) && data.suggestions.length >= 1,
        label,
        'expected suggestions array with at least 1 suggestion for "Hinjewadi"',
      );
    },
  });

  // 5a. GET /api/reverse?lat=18.5289&lng=73.8744
  await runCheck({
    name: 'reverse_geocode_valid',
    method: 'GET',
    requestPath: '/api/reverse?lat=18.5289&lng=73.8744',
    verify: async (res, label) => {
      assertCondition(res.status === 200, label, `expected HTTP 200, got ${res.status}`);
      const data = await parseJsonSafe(res, label);
      assertCondition(
        typeof data?.label === 'string' && data.label.trim().length > 0,
        label,
        `expected non-empty label, got ${JSON.stringify(data?.label)}`,
      );
    },
  });

  // 5b. GET /api/reverse (missing params -> 400)
  await runCheck({
    name: 'reverse_geocode_missing_params',
    method: 'GET',
    requestPath: '/api/reverse',
    verify: async (res, label) => {
      assertCondition(res.status === 400, label, `expected HTTP 400, got ${res.status}`);
      await parseJsonSafe(res, label);
    },
  });

  // 6. POST /api/ocr-meter with invalid MIME -> 400
  await runCheck({
    name: 'meter_ocr_validation',
    method: 'POST',
    requestPath: '/api/ocr-meter',
    init: {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        imageBase64: SAMPLE_PNG_BASE64,
        mimeType: 'application/pdf',
      }),
    },
    verify: async (res, label) => {
      assertCondition(res.status === 400, label, `expected HTTP 400, got ${res.status}`);
      await parseJsonSafe(res, label);
    },
  });

  // 7. Conditional Phase 2 endpoint checks advertised by health.features
  const features = healthPayload?.features || {};

  if (features.plateOcr === true) {
    await runCheck({
      name: 'plate_ocr_validation',
      method: 'POST',
      requestPath: '/api/ocr-plate',
      init: {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          imageBase64: SAMPLE_PNG_BASE64,
          mimeType: 'application/pdf',
        }),
      },
      verify: async (res, label) => {
        assertCondition(res.status === 400, label, `expected HTTP 400, got ${res.status}`);
        await parseJsonSafe(res, label);
      },
    });
  }

  if (features.agentAssist === true) {
    await runCheck({
      name: 'agent_assist_deterministic_context',
      method: 'POST',
      requestPath: '/api/agent/assist',
      init: {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          language: 'en',
          mode: 'auto',
          context: {
            distanceKm: 6.2,
            asked: 250,
            meter: 96,
            rideDateTime: '2026-12-19T23:30',
            zone: 'urban',
            bags: 0,
          },
        }),
      },
      verify: async (res, label) => {
        assertCondition(res.status === 200, label, `expected HTTP 200, got ${res.status}`);
        const data = await parseJsonSafe(res, label);
        assertCondition(
          data?.evaluation?.tariffFare === 124,
          label,
          `expected evaluation.tariffFare === 124, got ${JSON.stringify(data?.evaluation?.tariffFare)}`,
        );
      },
    });
  }

  if (features.voiceSession === true) {
    await runCheck({
      name: 'voice_session_validation',
      method: 'POST',
      requestPath: '/api/agent/voice-session',
      init: {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      },
      verify: async (res, label) => {
        assertCondition(res.status === 400, label, `expected HTTP 400, got ${res.status}`);
        await parseJsonSafe(res, label);
      },
    });
  }

  return {
    ok: true,
    baseUrl: normalizedBaseUrl,
    checks,
  };
}

const isDirectCliRun =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectCliRun) {
  const targetUrl = process.argv[2] || process.env.SMOKE_BASE_URL || DEFAULT_SMOKE_BASE_URL;
  try {
    const result = await runSmokeTests({ baseUrl: targetUrl });
    for (const check of result.checks) {
      process.stdout.write(
        `[PASS] ${check.method} ${check.path} -> ${check.status} (${check.durationMs}ms)\n`,
      );
    }
    process.stdout.write(
      `Smoke suite passed (${result.checks.length} checks) against ${result.baseUrl}\n`,
    );
  } catch (err) {
    process.stderr.write(`[FAIL] ${err?.message || String(err)}\n`);
    process.exitCode = 1;
  }
}
