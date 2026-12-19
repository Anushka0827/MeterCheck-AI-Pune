import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  EVIDENCE_CARD_DIMENSIONS,
  EVIDENCE_FOOTER_STAMP,
  buildEvidenceCardModel,
  createGpsOdometerState,
  haversineMeters,
  initMobileMvp,
  renderEvidenceCardBlob,
  sanitizeEvidenceText,
  shareOrDownloadEvidenceCard,
} from '../public/js/pwa-mobile.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

/**
 * Create an in-memory Service Worker harness to test `public/sw.js` install, activate, and fetch handlers.
 */
async function createServiceWorkerHarness({ fetchImpl }) {
  const swSource = await fs.readFile(path.join(PUBLIC_DIR, 'sw.js'), 'utf8');
  const listeners = new Map();
  const cacheBuckets = new Map();
  let skipWaitingCalled = false;
  let clientsClaimCalled = false;

  const openCache = async (name) => {
    if (!cacheBuckets.has(name)) {
      cacheBuckets.set(name, new Map());
    }
    const store = cacheBuckets.get(name);
    return {
      async put(reqOrUrl, response) {
        const key = typeof reqOrUrl === 'string' ? reqOrUrl : new URL(reqOrUrl.url).pathname + new URL(reqOrUrl.url).search;
        store.set(key, response.clone());
      },
      async match(reqOrUrl) {
        const key = typeof reqOrUrl === 'string' ? reqOrUrl : new URL(reqOrUrl.url).pathname + new URL(reqOrUrl.url).search;
        const hit = store.get(key);
        return hit ? hit.clone() : undefined;
      },
    };
  };

  const cachesMock = {
    open: openCache,
    async keys() {
      return [...cacheBuckets.keys()];
    },
    async delete(name) {
      return cacheBuckets.delete(name);
    },
  };

  const selfMock = {
    location: new URL('https://metercheck.example'),
    skipWaiting() {
      skipWaitingCalled = true;
    },
    clients: {
      async claim() {
        clientsClaimCalled = true;
      },
    },
    addEventListener(type, handler) {
      listeners.set(type, handler);
    },
  };

  const context = vm.createContext({
    self: selfMock,
    caches: cachesMock,
    fetch: fetchImpl,
    URL,
    Request,
    Response,
    Headers,
    Promise,
  });

  vm.runInContext(swSource, context, { filename: 'public/sw.js' });

  return {
    cacheBuckets,
    get skipWaitingCalled() {
      return skipWaitingCalled;
    },
    get clientsClaimCalled() {
      return clientsClaimCalled;
    },
    async dispatchInstall() {
      const pending = [];
      listeners.get('install')({
        waitUntil(p) {
          pending.push(p);
        },
      });
      await Promise.all(pending);
    },
    async dispatchActivate() {
      const pending = [];
      listeners.get('activate')({
        waitUntil(p) {
          pending.push(p);
        },
      });
      await Promise.all(pending);
    },
    async dispatchFetch(request) {
      let responsePromise = null;
      const bgPromises = [];
      listeners.get('fetch')({
        request,
        respondWith(p) {
          responsePromise = p;
        },
        waitUntil(p) {
          bgPromises.push(p);
        },
      });
      const response = responsePromise ? await responsePromise : null;
      await Promise.all(bgPromises);
      return response;
    },
  };
}

test('manifest.webmanifest has valid Pune PWA metadata, maskable icons, and shortcuts', async () => {
  const raw = await fs.readFile(path.join(PUBLIC_DIR, 'manifest.webmanifest'), 'utf8');
  const manifest = JSON.parse(raw);

  assert.equal(manifest.name, 'MeterCheck AI — Pune Auto & Cab Fare Verifier');
  assert.equal(manifest.short_name, 'MeterCheck');
  assert.equal(manifest.start_url, '/?source=pwa');
  assert.equal(manifest.scope, '/');
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.orientation, 'portrait-primary');
  assert.equal(manifest.background_color, '#111315');
  assert.equal(manifest.theme_color, '#f59e0b');
  assert.equal(manifest.lang, 'en-IN');
  assert.deepEqual(manifest.categories, ['travel', 'navigation', 'utilities']);

  const iconSrcs = manifest.icons.map((i) => i.src);
  assert.ok(iconSrcs.includes('/icons/icon-192.svg'));
  assert.ok(iconSrcs.includes('/icons/icon-512.svg'));
  assert.ok(iconSrcs.includes('/favicon.svg'));

  const icon192 = manifest.icons.find((i) => i.src === '/icons/icon-192.svg');
  const icon512 = manifest.icons.find((i) => i.src === '/icons/icon-512.svg');
  assert.equal(icon192.sizes, '192x192');
  assert.equal(icon192.purpose, 'any maskable');
  assert.equal(icon512.sizes, '512x512');
  assert.equal(icon512.purpose, 'any maskable');

  const shortcutUrls = manifest.shortcuts.map((s) => s.url);
  assert.deepEqual(shortcutUrls, ['/#ride-tester', '/#complaint-heading', '/#tariff-card']);

  for (const icon of manifest.icons) {
    const filePath = path.join(PUBLIC_DIR, icon.src.replace(/^\//, ''));
    const svg = await fs.readFile(filePath, 'utf8');
    assert.match(svg, /<svg\b/);
    assert.match(svg, /#18181b/i);
    assert.match(svg, /#f59e0b/i);
    assert.match(svg, /#fbbf24/i);
  }
});

test('public/sw.js passes node --check and enforces offline shell + strict API privacy rules', async () => {
  await execFileAsync(process.execPath, ['--check', path.join(PUBLIC_DIR, 'sw.js')]);

  let isOnline = true;
  const harness = await createServiceWorkerHarness({
    fetchImpl: async (reqOrUrl) => {
      const urlStr = typeof reqOrUrl === 'string' ? reqOrUrl : reqOrUrl.url;
      if (!isOnline) {
        throw new TypeError('Failed to fetch (offline)');
      }
      if (urlStr.includes('pune-on-ground.js')) {
        // Simulate an optional asset returning 404 during install — must NOT break install!
        return new Response('Not found', { status: 404 });
      }
      if (urlStr.endsWith('/config/tariff.json')) {
        return new Response(JSON.stringify({ effectiveDate: '2026-09-01', minimumRupees: 30 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (urlStr.includes('/api/ocr-meter')) {
        return new Response(JSON.stringify({ reading: 124 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (urlStr.includes('/api/agent/assist')) {
        return new Response(JSON.stringify({ summary: 'AI response' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('<html>MeterCheck Shell</html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      });
    },
  });

  // Pre-seed an obsolete cache to verify cleanup on activate
  harness.cacheBuckets.set('metercheck-pwa-v0-old', new Map([['/', new Response('old')]]));

  await harness.dispatchInstall();
  assert.equal(harness.skipWaitingCalled, true);
  assert.ok(harness.cacheBuckets.has('metercheck-pwa-v1'));

  await harness.dispatchActivate();
  assert.equal(harness.clientsClaimCalled, true);
  assert.equal(harness.cacheBuckets.has('metercheck-pwa-v0-old'), false);

  const v1Store = harness.cacheBuckets.get('metercheck-pwa-v1');
  assert.ok(v1Store.has('/config/tariff.json'));

  // Online POST to /api/ocr-meter and /api/agent/assist must NEVER be cached
  const ocrReq = new Request('https://metercheck.example/api/ocr-meter', {
    method: 'POST',
    body: JSON.stringify({ image: 'sensitive-base64' }),
  });
  const ocrRes = await harness.dispatchFetch(ocrReq);
  assert.equal(ocrRes.status, 200);
  assert.equal(v1Store.has('/api/ocr-meter'), false);

  const agentReq = new Request('https://metercheck.example/api/agent/assist', {
    method: 'POST',
    body: JSON.stringify({ query: 'test' }),
  });
  await harness.dispatchFetch(agentReq);
  assert.equal(v1Store.has('/api/agent/assist'), false);

  // Switch offline: /config/tariff.json still serves from cache, while /api/* returns clean 503 JSON
  isOnline = false;

  const offlineTariffRes = await harness.dispatchFetch(
    new Request('https://metercheck.example/config/tariff.json', { method: 'GET' }),
  );
  assert.equal(offlineTariffRes.status, 200);
  const tariffBody = await offlineTariffRes.json();
  assert.equal(tariffBody.effectiveDate, '2026-09-01');

  const offlineOcrRes = await harness.dispatchFetch(
    new Request('https://metercheck.example/api/ocr-meter', { method: 'POST' }),
  );
  assert.equal(offlineOcrRes.status, 503);
  const offlineOcrJson = await offlineOcrRes.json();
  assert.equal(
    offlineOcrJson.error,
    'You are offline. Official Pune RTO fare calculation still works locally!',
  );
});

test('haversineMeters computes accurate distances for known Pune landmarks and validates inputs', () => {
  const puneStation = { lat: 18.5289, lng: 73.8744 };
  const shivajinagar = { lat: 18.5314, lng: 73.8446 };
  const hinjewadiPh1 = { latitude: 18.5913, longitude: 73.7389 };
  const hadapsar = { latitude: 18.5089, longitude: 73.9259 };

  assert.equal(haversineMeters(puneStation, puneStation), 0);

  const stnToShivajiMeters = haversineMeters(puneStation, shivajinagar);
  assert.ok(
    stnToShivajiMeters > 3100 && stnToShivajiMeters < 3200,
    `Expected ~3155m between Pune Station and Shivajinagar, got ${stnToShivajiMeters}`,
  );

  const hinjewadiToHadapsarKm = haversineMeters(hinjewadiPh1, hadapsar) / 1000;
  assert.ok(
    hinjewadiToHadapsarKm > 21.4 && hinjewadiToHadapsarKm < 22.1,
    `Expected ~21.7km straight-line Hinjewadi -> Hadapsar, got ${hinjewadiToHadapsarKm}`,
  );

  assert.throws(() => haversineMeters(null, puneStation), TypeError);
  assert.throws(() => haversineMeters({ lat: 95, lng: 73.8 }, puneStation), RangeError);
});

test('createGpsOdometerState filters accuracy > 65m, jitter < 12m, and teleports > 45m/s while accumulating km', () => {
  const odom = createGpsOdometerState();
  const t0 = 1_700_000_000_000;

  // 1. Noisy initial fix (accuracy 95m > 65m) -> rejected
  const noisy = odom.addFix({ lat: 18.5289, lng: 73.8744, accuracy: 95, timestamp: t0 });
  assert.equal(noisy.accepted, false);
  assert.equal(noisy.reason, 'low_accuracy');
  assert.equal(odom.pointCount, 0);

  // 2. Clean anchor fix at Pune Station
  const anchor = odom.addFix({ lat: 18.5289, lng: 73.8744, accuracy: 12, timestamp: t0 });
  assert.equal(anchor.accepted, true);
  assert.equal(anchor.reason, 'initial_fix');
  assert.equal(odom.pointCount, 1);
  assert.equal(odom.distanceKm, 0);

  // 3. Stationary traffic-signal micro-jitter (~4.5m < 12m) after 20s -> rejected, elapsed advances
  const jitter = odom.addFix({
    lat: 18.52894,
    lng: 73.8744,
    accuracy: 10,
    timestamp: t0 + 20_000,
  });
  assert.equal(jitter.accepted, false);
  assert.equal(jitter.reason, 'micro_jitter');
  assert.equal(odom.pointCount, 1);
  assert.equal(odom.elapsedSeconds, 20);

  // 4. Impossible cell-tower teleport (~5.5km in 2s => ~2750 m/s > 45 m/s) -> rejected
  const teleport = odom.addFix({
    lat: 18.5789,
    lng: 73.8744,
    accuracy: 15,
    timestamp: t0 + 22_000,
  });
  assert.equal(teleport.accepted, false);
  assert.equal(teleport.reason, 'teleport_speed');
  assert.equal(odom.pointCount, 1);
  assert.equal(odom.distanceKm, 0);

  // 5. Realistic auto ride segments (~333m north every 30s => ~11.1 m/s = 40 km/h) x 5 steps (~1.67 km -> 1.7 km)
  for (let step = 1; step <= 5; step += 1) {
    const res = odom.addFix({
      coords: {
        latitude: 18.5289 + step * 0.003,
        longitude: 73.8744,
        accuracy: 14,
      },
      timestamp: t0 + 20_000 + step * 30_000,
    });
    assert.equal(res.accepted, true);
    assert.equal(res.reason, 'step_recorded');
  }

  assert.equal(odom.pointCount, 6);
  assert.equal(odom.distanceKm, 1.7);
  assert.equal(odom.elapsedSeconds, 170);

  odom.reset();
  assert.equal(odom.distanceKm, 0);
  assert.equal(odom.pointCount, 0);
  assert.equal(odom.elapsedSeconds, 0);
});

test('buildEvidenceCardModel sanitizes untrusted inputs, infers RTO jurisdiction, and sets defaults', () => {
  const dirty = buildEvidenceCardModel({
    route: '  <script>alert(1)</script>Pune\n\tStation   to   Kothrud  ',
    vehicleNumber: 'mh-14-ab-9090\u0007',
    distanceKm: 6.2,
    tariffFare: 124,
    fairLimit: 136,
    asked: 170,
    verdictLabel: '<b>Overcharge</b>',
    verdictTone: 'red',
    meterText: '₹98\r\n(Unrecalibrated)',
    timestamp: '2026-10-15T14:30:00Z',
  });

  assert.equal(dirty.route, 'alert(1)Pune Station to Kothrud');
  assert.equal(dirty.vehicleNumber, 'MH-14-AB-9090');
  assert.equal(dirty.rtoOffice, 'Pimpri-Chinchwad RTO (MH-14)');
  assert.equal(dirty.verdictLabel, 'OVERCHARGE');
  assert.equal(dirty.verdictTone, 'red');
  assert.equal(dirty.figures.tariff, '₹124');
  assert.equal(dirty.figures.fairLimit, '₹136');
  assert.equal(dirty.figures.asked, '₹170');
  assert.match(dirty.figures.difference, /\+₹34 above fair limit/);
  assert.equal(dirty.meterText, '₹98 (Unrecalibrated)');
  assert.equal(dirty.footerText, EVIDENCE_FOOTER_STAMP);
  assert.ok(!dirty.route.includes('<') && !dirty.route.includes('>'));

  const defaults = buildEvidenceCardModel({});
  assert.equal(defaults.vehicleNumber, 'Not recorded (attach plate photo)');
  assert.equal(defaults.rtoOffice, 'Pune & Pimpri-Chinchwad RTO');
  assert.equal(defaults.route, 'Pune / PCMC Auto-Rickshaw Trip');
  assert.equal(defaults.verdictTone, 'amber');
  assert.equal(defaults.verdictLabel, 'FARE VERIFICATION');
  assert.equal(defaults.figures.tariff, '—');
  assert.equal(sanitizeEvidenceText('a'.repeat(120), 20).length, 20);
});

test('renderEvidenceCardBlob and shareOrDownloadEvidenceCard render 1080x1350 PNG and share or download cleanly', async () => {
  const drawnText = [];
  const createMockCanvas = () => ({
    width: 0,
    height: 0,
    getContext(type) {
      assert.equal(type, '2d');
      return {
        fillStyle: '',
        strokeStyle: '',
        lineWidth: 1,
        font: '',
        textAlign: 'left',
        save() {},
        restore() {},
        fillRect() {},
        beginPath() {},
        closePath() {},
        moveTo() {},
        lineTo() {},
        arcTo() {},
        roundRect() {},
        fill() {},
        stroke() {},
        measureText(str) {
          return { width: String(str).length * 12 };
        },
        fillText(str) {
          drawnText.push(String(str));
        },
      };
    },
    toBlob(cb, mimeType) {
      cb(new Blob([new Uint8Array([137, 80, 78, 71])], { type: mimeType }));
    },
  });

  const model = buildEvidenceCardModel({
    route: 'Swargate to Pune Airport',
    vehicleNumber: 'MH-12-XY-1234',
    distanceKm: 13.5,
    tariffFare: 270,
    fairLimit: 297,
    asked: 400,
    verdictLabel: 'Overcharge',
    verdictTone: 'red',
  });

  const blob = await renderEvidenceCardBlob(model, { createCanvas: createMockCanvas });
  assert.equal(blob.type, 'image/png');
  assert.ok(blob.size > 0);
  assert.equal(EVIDENCE_CARD_DIMENSIONS.width, 1080);
  assert.equal(EVIDENCE_CARD_DIMENSIONS.height, 1350);
  assert.ok(drawnText.some((t) => t.includes('MH-12-XY-1234')));
  assert.ok(drawnText.some((t) => t.includes('₹270')));
  assert.ok(drawnText.some((t) => t.includes('₹400')));
  assert.ok(drawnText.includes(EVIDENCE_FOOTER_STAMP));

  // Case A: Mobile Web Share Level 2 supported
  let sharedPayload = null;
  const shareOutcome = await shareOrDownloadEvidenceCard(
    model,
    'Pune RTO Auto-Rickshaw Overcharge Complaint',
    {
      createCanvas: createMockCanvas,
      navigatorObj: {
        canShare: ({ files }) => Array.isArray(files) && files.length === 1,
        share: async (payload) => {
          sharedPayload = payload;
        },
      },
    },
  );
  assert.equal(shareOutcome.method, 'web-share');
  assert.equal(sharedPayload.files[0].name, 'metercheck-evidence.png');
  assert.equal(sharedPayload.text, 'Pune RTO Auto-Rickshaw Overcharge Complaint');

  // Case B: Desktop download fallback when navigator.canShare is unavailable
  let downloadedName = null;
  const downloadOutcome = await shareOrDownloadEvidenceCard(model, 'Complaint text', {
    createCanvas: createMockCanvas,
    navigatorObj: {},
    urlObj: {
      createObjectURL: () => 'blob:https://metercheck.example/evidence',
      revokeObjectURL: () => {},
    },
    documentObj: {
      body: { appendChild() {} },
      createElement(tag) {
        assert.equal(tag, 'a');
        return {
          href: '',
          download: '',
          rel: '',
          click() {
            downloadedName = this.download;
          },
          remove() {},
        };
      },
    },
  });
  assert.equal(downloadOutcome.method, 'download');
  assert.equal(downloadedName, 'metercheck-evidence.png');

  // Non-browser environment guard for initMobileMvp
  assert.deepEqual(initMobileMvp(), { initialized: false });
});

test('public/mobile-pwa.css defines light-dark(), 48px touch targets, safe-area-inset-bottom, and standalone rules', async () => {
  const css = await fs.readFile(path.join(PUBLIC_DIR, 'mobile-pwa.css'), 'utf8');
  assert.match(css, /light-dark\(/);
  assert.match(css, /min-height:\s*48px/);
  assert.match(css, /env\(safe-area-inset-bottom/);
  assert.match(css, /@media\s*\(display-mode:\s*standalone\)/);
});
