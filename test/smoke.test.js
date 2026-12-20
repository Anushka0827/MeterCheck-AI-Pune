import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAppServer, loadTariffConfig } from '../src/server.js';
import { runSmokeTests } from '../scripts/smoke-test.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

async function startSmokeServer(options = {}) {
  const tariffConfig = await loadTariffConfig();
  const offlineUpstreamFetch = async () => {
    throw new Error('External network disabled in unit smoke test');
  };
  const server = createAppServer({
    tariffConfig,
    apiKey: '',
    mapsApiKey: '',
    fetchFn: offlineUpstreamFetch,
    ...options,
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return { server, baseUrl };
}

function parseIgnoreEntries(content) {
  return content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
}

test('runSmokeTests passes end-to-end against live createAppServer on 127.0.0.1:0', async () => {
  const { server, baseUrl } = await startSmokeServer();
  try {
    const result = await runSmokeTests({ baseUrl });
    assert.equal(result.ok, true);
    assert.equal(result.baseUrl, baseUrl);
    assert.ok(Array.isArray(result.checks));
    assert.ok(result.checks.length >= 7);

    const checkNames = result.checks.map((c) => c.name);
    assert.deepEqual(checkNames.slice(0, 7), [
      'health_probe',
      'frontend_index_html',
      'tariff_config',
      'places_autocomplete',
      'reverse_geocode_valid',
      'reverse_geocode_missing_params',
      'meter_ocr_validation',
    ]);

    for (const check of result.checks) {
      assert.equal(check.ok, true);
      assert.equal(typeof check.durationMs, 'number');
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('runSmokeTests exercises Phase 2 endpoints when health.features advertises them and rejects broken contracts', async () => {
  const mockPhase2Fetch = async (url, init = {}) => {
    const parsed = new URL(url);
    const key = `${init.method || 'GET'} ${parsed.pathname}${parsed.search}`;

    if (key === 'GET /api/health') {
      return new Response(
        JSON.stringify({
          ok: true,
          ocrConfigured: true,
          mapsProvider: 'osm-osrm',
          effectiveDate: '2026-09-01',
          supportedLanguages: ['en', 'mr', 'hi'],
          features: {
            meterOcr: true,
            plateOcr: true,
            agentAssist: true,
            voiceSession: true,
            cabInvestigation: true,
          },
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'X-Request-Id': 'req-phase2-smoke',
          },
        },
      );
    }

    if (key === 'GET /') {
      return new Response('<!doctype html><title>MeterCheck Pune</title>', {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      });
    }

    if (key === 'GET /config/tariff.json') {
      return new Response(
        JSON.stringify({
          effectiveDate: '2026-09-01',
          baseFare: { firstKm: 1.5, minimumRupees: 30, extraPerKmRupees: 20 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (key === 'GET /api/places?q=Hinjewadi') {
      return new Response(
        JSON.stringify({
          provider: 'local',
          suggestions: [{ label: 'Hinjewadi Phase 1', lat: 18.5913, lng: 73.7389 }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (key === 'GET /api/reverse?lat=18.5289&lng=73.8744') {
      return new Response(
        JSON.stringify({ lat: 18.5289, lng: 73.8744, label: 'Pune Railway Station' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (key === 'GET /api/reverse') {
      return new Response(JSON.stringify({ error: 'Valid lat and lng required.' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (key === 'POST /api/ocr-meter' || key === 'POST /api/ocr-plate') {
      return new Response(JSON.stringify({ error: 'Unsupported image format.' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (key === 'POST /api/agent/assist') {
      const payload = JSON.parse(init.body);
      assert.equal(payload.context.distanceKm, 6.2);
      assert.equal(payload.context.asked, 250);
      return new Response(
        JSON.stringify({
          language: 'en',
          mode: 'auto',
          evaluation: { tariffFare: 124, fairLimit: 136, verdictCode: 'overcharge' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (key === 'POST /api/agent/voice-session') {
      return new Response(JSON.stringify({ error: 'Missing transcript or audio.' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response('Not Found', { status: 404 });
  };

  const result = await runSmokeTests({
    baseUrl: 'https://metercheck-smoke.example.run.app/',
    fetchFn: mockPhase2Fetch,
  });

  assert.equal(result.ok, true);
  assert.equal(result.baseUrl, 'https://metercheck-smoke.example.run.app');
  assert.equal(result.checks.length, 10);
  assert.deepEqual(
    result.checks.slice(7).map((c) => c.name),
    ['plate_ocr_validation', 'agent_assist_deterministic_context', 'voice_session_validation'],
  );

  // Verify descriptive failure when X-Request-Id header is missing
  await assert.rejects(
    () =>
      runSmokeTests({
        baseUrl: 'http://127.0.0.1:8080',
        fetchFn: async () =>
          new Response(JSON.stringify({ ok: true, supportedLanguages: ['en'] }), { status: 200 }),
      }),
    /X-Request-Id/i,
  );
});

test('Dockerfile is production-hardened for Cloud Run (node:22-slim, non-root USER node, HEALTHCHECK)', async () => {
  const dockerfile = await fs.readFile(path.join(ROOT_DIR, 'Dockerfile'), 'utf8');

  assert.match(dockerfile, /^FROM node:22-slim\b/m);
  assert.match(dockerfile, /^WORKDIR \/app\b/m);
  assert.match(dockerfile, /^ENV NODE_ENV=production\b/m);
  assert.match(dockerfile, /^ENV PORT=8080\b/m);

  for (const requiredTarget of ['package.json', 'config', 'lib', 'public', 'src', 'api']) {
    const copyPattern = new RegExp(`^COPY\\s+--chown=node:node\\s+${requiredTarget.replace('.', '\\.')}\\b`, 'm');
    assert.match(
      dockerfile,
      copyPattern,
      `Expected Dockerfile to COPY ${requiredTarget} with --chown=node:node`,
    );
  }

  assert.match(dockerfile, /^USER node\b/m);
  assert.match(dockerfile, /^EXPOSE 8080\b/m);
  assert.match(
    dockerfile,
    /HEALTHCHECK\s+--interval=30s\s+--timeout=5s\s+--start-period=10s\s+--retries=3/,
  );
  assert.match(dockerfile, /http:\/\/127\.0\.0\.1:\$\{PORT:-8080\}\/api\/health/);
  assert.match(dockerfile, /res\.statusCode\s*===\s*200/);
  assert.match(dockerfile, /^CMD \["node", "src\/server\.js"\]/m);
});

test('.dockerignore and .gcloudignore exclude secrets/dev files while preserving Cloud Run runtime paths', async () => {
  const [dockerignoreRaw, gcloudignoreRaw] = await Promise.all([
    fs.readFile(path.join(ROOT_DIR, '.dockerignore'), 'utf8'),
    fs.readFile(path.join(ROOT_DIR, '.gcloudignore'), 'utf8'),
  ]);

  const requiredExclusions = [
    '.git',
    '.gitignore',
    '.env',
    '.env.*',
    'node_modules',
    'test',
    '.DS_Store',
    '*.log',
    'coverage',
    '.vercel',
  ];

  const requiredRuntimePaths = [
    'package.json',
    'Dockerfile',
    'config',
    'config/',
    'lib',
    'lib/',
    'public',
    'public/',
    'src',
    'src/',
    'api',
    'api/',
  ];

  for (const [label, raw] of [
    ['.dockerignore', dockerignoreRaw],
    ['.gcloudignore', gcloudignoreRaw],
  ]) {
    const entries = parseIgnoreEntries(raw);
    for (const excluded of requiredExclusions) {
      assert.ok(
        entries.includes(excluded),
        `Expected ${label} to exclude "${excluded}"`,
      );
    }
    for (const runtimePath of requiredRuntimePaths) {
      assert.ok(
        !entries.includes(runtimePath),
        `Expected ${label} NOT to ignore runtime path "${runtimePath}"`,
      );
    }
  }
});
