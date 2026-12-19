import {
  DEFAULT_TARIFF_CONFIG,
  buildComplaint,
  evaluateRide,
} from './tariff-engine.js';
import {
  applyTranslationsToDom,
  buildMultilingualComplaint,
  normalizeLanguage,
  t,
} from './i18n.js';
import { createVoiceController } from './voice-client.js';
import { analyzeOnGroundContext } from './pune-on-ground.js';
import { initMobileMvp } from './pwa-mobile.js';

const VERDICT_ICONS = {
  green: `<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/></svg>`,
  amber: `<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>`,
  red: `<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polygon points="7.86 2 16.14 2 22 7.86 22 16.14 16.14 22 7.86 22 2 16.14 2 7.86 7.86 2"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/></svg>`,
};

const METER_STATUS_LABELS = {
  en: {
    not_provided: 'Not entered',
    unrecalibrated: 'Unrecalibrated',
    flagged: 'Flagged',
    aligned: 'Aligned',
    not_applicable: 'Cab Booking',
  },
  mr: {
    not_provided: 'नोंदवलेले नाही',
    unrecalibrated: 'जुने मीटर',
    flagged: 'तफावत आढळली',
    aligned: 'योग्य मीटर',
    not_applicable: 'कॅब बुकिंग',
  },
  hi: {
    not_provided: 'दर्ज नहीं',
    unrecalibrated: 'पुराना मीटर',
    flagged: 'संदिग्ध मीटर',
    aligned: 'सही मीटर',
    not_applicable: 'कैब बुकिंग',
  },
};

const VERDICT_STATUS_I18N = {
  en: {
    within_tariff: 'WITHIN TARIFF',
    above_tariff: 'ABOVE TARIFF',
    overcharge: 'OVERCHARGE',
    within_booking: 'WITHIN BOOKED FARE',
    minor_variance: 'MINOR VARIANCE',
  },
  mr: {
    within_tariff: 'योग्य भाडे (दराच्या आत)',
    above_tariff: 'दरापेक्षा थोडे जास्त',
    overcharge: 'जादा भाडे (ओव्हरचार्ज)',
    within_booking: 'बुकिंग भाड्याच्या आत',
    minor_variance: 'थोडा फरक (+१०% आत)',
  },
  hi: {
    within_tariff: 'उचित किराया (दर के भीतर)',
    above_tariff: 'दर से थोड़ा अधिक',
    overcharge: 'अधिक किराया (ओवरचार्ज)',
    within_booking: 'बुकिंग किराये के भीतर',
    minor_variance: 'मामूली अंतर (+10% भीतर)',
  },
};

function formatDateTimeLocal(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${y}-${m}-${d}T${hh}:${mm}`;
}

function getTodayAtTimeLocal(hour, minute) {
  const now = new Date();
  now.setHours(hour, minute, 0, 0);
  return formatDateTimeLocal(now);
}

/**
 * Pure client-side mirror of `lib/cab-dispute-rules.js` for zero-latency cab mode feedback.
 * Clearly framed as consumer-protection & aggregator booking analysis (not auto RTO meter law).
 */
function evaluateCabModeClient({
  distanceKm = null,
  upfrontAppFare,
  asked,
  acSurchargeDemanded = false,
  offAppDemand = false,
}) {
  const booked = Math.round(upfrontAppFare * 100) / 100;
  const demanded = Math.round(asked * 100) / 100;
  const fairLimit = Math.round(booked * 1.1);
  const withinMax = booked + 5;
  const aboveMax = Math.max(fairLimit, withinMax);

  const flags = [];
  if (acSurchargeDemanded) flags.push('unauthorized_ac_surcharge');
  if (offAppDemand) flags.push('off_app_coercion');
  if (demanded > fairLimit) flags.push('above_booked_fare');

  let verdictCode;
  let verdictLabel;
  let verdictTone;

  if (acSurchargeDemanded || offAppDemand || demanded > fairLimit) {
    verdictCode = 'overcharge';
    verdictLabel = 'Overcharge / Unauthorized Demand';
    verdictTone = 'red';
  } else if (demanded > withinMax) {
    verdictCode = 'minor_variance';
    verdictLabel = 'Above Booked Fare (Minor Variance)';
    verdictTone = 'amber';
  } else {
    verdictCode = 'within_booking';
    verdictLabel = 'Matches Booked Fare';
    verdictTone = 'green';
  }

  return {
    mode: 'cab',
    distanceKm: Number.isFinite(distanceKm) && distanceKm > 0 ? distanceKm : null,
    tariffFare: booked,
    upfrontAppFare: booked,
    fairLimit,
    withinMax,
    aboveMax,
    asked: demanded,
    overTariff: Math.round((demanded - booked) * 100) / 100,
    overFairLimit: Math.max(0, Math.round((demanded - fairLimit) * 100) / 100),
    verdictCode,
    verdictLabel,
    verdictTone,
    flags,
    meter: {
      provided: false,
      meter: null,
      calibrated: null,
      status: 'not_applicable',
      flags: [],
      message:
        'Cab fares follow upfront booking & consumer rules (auto-rickshaw RTO meter card does not apply).',
    },
  };
}

const DEFAULT_PUNE_SUGGESTIONS = [
  { label: 'Pune Railway Station', secondaryText: 'Agarkar Nagar, Pune', lat: 18.5289, lng: 73.8744 },
  { label: 'Shivajinagar Metro Station', secondaryText: 'Shivajinagar, Pune', lat: 18.5314, lng: 73.8446 },
  { label: 'Swargate Bus Stand', secondaryText: 'Swargate, Pune', lat: 18.5018, lng: 73.8636 },
  { label: 'Hinjewadi Phase 1', secondaryText: 'Rajiv Gandhi Infotech Park, Pune', lat: 18.5913, lng: 73.7389 },
  { label: 'Hinjewadi Phase 2', secondaryText: 'Infosys Circle, Hinjewadi, Pune', lat: 18.5973, lng: 73.7186 },
  { label: 'Hinjewadi Phase 3', secondaryText: 'TCS / Tech Mahindra, Pune', lat: 18.5825, lng: 73.6889 },
  { label: 'Hadapsar Gadital', secondaryText: 'Hadapsar, Pune', lat: 18.5089, lng: 73.9259 },
  { label: 'Magarpatta City', secondaryText: 'Hadapsar, Pune', lat: 18.5158, lng: 73.9272 },
  { label: 'Kharadi EON IT Park', secondaryText: 'Kharadi, Pune', lat: 18.5515, lng: 73.9498 },
  { label: 'Viman Nagar', secondaryText: 'Phoenix Marketcity, Pune', lat: 18.5679, lng: 73.9143 },
  { label: 'Pune Airport (Lohegaon)', secondaryText: 'Lohegaon, Pune', lat: 18.5821, lng: 73.9197 },
  { label: 'Kothrud Stand', secondaryText: 'Paud Road, Kothrud, Pune', lat: 18.5074, lng: 73.8077 },
  { label: 'Wakad Chowk', secondaryText: 'Wakad, Pimpri-Chinchwad', lat: 18.5987, lng: 73.7604 },
  { label: 'Baner Road', secondaryText: 'Baner, Pune', lat: 18.559, lng: 73.7868 },
  { label: 'Katraj Chowk', secondaryText: 'Katraj, Pune', lat: 18.4529, lng: 73.8652 },
  { label: 'PCMC Bhosari', secondaryText: 'Bhosari, Pimpri-Chinchwad', lat: 18.6298, lng: 73.8477 },
];

function buildOsmDirectionsLink(originCoords, destinationCoords) {
  if (
    originCoords &&
    destinationCoords &&
    Number.isFinite(originCoords.lat) &&
    Number.isFinite(originCoords.lng) &&
    Number.isFinite(destinationCoords.lat) &&
    Number.isFinite(destinationCoords.lng)
  ) {
    const route = `${originCoords.lat.toFixed(5)},${originCoords.lng.toFixed(5)};${destinationCoords.lat.toFixed(5)},${destinationCoords.lng.toFixed(5)}`;
    return `https://www.openstreetmap.org/directions?engine=fossgis_osrm_car&route=${encodeURIComponent(route)}`;
  }
  return 'https://www.openstreetmap.org/?mlat=18.5204&mlon=73.8567#map=12/18.5204/73.8567';
}

function decodePolyline(encoded) {
  if (typeof encoded !== 'string' || encoded.length === 0) return [];
  const points = [];
  let index = 0;
  let lat = 0;
  let lng = 0;

  while (index < encoded.length) {
    let shift = 0;
    let result = 0;
    let byte;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20 && index < encoded.length);
    const deltaLat = result & 1 ? ~(result >> 1) : result >> 1;
    lat += deltaLat;

    shift = 0;
    result = 0;
    do {
      if (index >= encoded.length) break;
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    const deltaLng = result & 1 ? ~(result >> 1) : result >> 1;
    lng += deltaLng;

    points.push([lat / 1e5, lng / 1e5]);
  }
  return points;
}

function buildGoogleMapsLink(origin, destination) {
  const url = new URL('https://www.google.com/maps/dir/');
  url.searchParams.set('api', '1');
  if (origin) url.searchParams.set('origin', origin);
  if (destination) url.searchParams.set('destination', destination);
  url.searchParams.set('travelmode', 'driving');
  return url.toString();
}

/**
 * Resize an uploaded meter/plate image client-side (max 1600px on longest side)
 * so phone camera uploads stay fast and well under the 5 MB limit.
 */
async function prepareImageForUpload(file) {
  if (
    file.size <= 1.2 * 1024 * 1024 &&
    ['image/jpeg', 'image/png', 'image/webp'].includes(file.type)
  ) {
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error('Failed to read image file.'));
      reader.readAsDataURL(file);
    });
    const base64 = String(dataUrl).split(',')[1];
    return { base64, mimeType: file.type, previewUrl: String(dataUrl) };
  }

  const bitmapUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Could not decode selected image.'));
      el.src = bitmapUrl;
    });

    const maxDim = 1600;
    const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
    const width = Math.max(1, Math.round(img.width * scale));
    const height = Math.max(1, Math.round(img.height * scale));

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0, width, height);

    const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
    const base64 = dataUrl.split(',')[1];
    return { base64, mimeType: 'image/jpeg', previewUrl: dataUrl };
  } finally {
    URL.revokeObjectURL(bitmapUrl);
  }
}

function initThemeToggle() {
  const toggleBtn = document.getElementById('theme-toggle');
  const meta = document.querySelector('meta[name="color-scheme"]');
  const mql = window.matchMedia('(prefers-color-scheme: dark)');

  const getSystemTheme = () => (mql.matches ? 'dark' : 'light');

  const getCurrentRenderedTheme = () => {
    try {
      const stored = localStorage.getItem('color-scheme');
      if (stored === 'light' || stored === 'dark') return stored;
    } catch {}
    return getSystemTheme();
  };

  const applyMeta = (value) => {
    if (meta) meta.content = value || 'light dark';
  };

  toggleBtn?.addEventListener('click', () => {
    const current = getCurrentRenderedTheme();
    const target = current === 'dark' ? 'light' : 'dark';
    const system = getSystemTheme();

    try {
      if (target === system) {
        localStorage.removeItem('color-scheme');
        applyMeta('light dark');
      } else {
        localStorage.setItem('color-scheme', target);
        applyMeta(target);
      }
    } catch {
      applyMeta(target === system ? 'light dark' : target);
    }
  });

  window.addEventListener('storage', (event) => {
    if (event.key === 'color-scheme') {
      applyMeta(
        event.newValue === 'light' || event.newValue === 'dark' ? event.newValue : 'light dark',
      );
    }
  });
}

async function init() {
  initThemeToggle();

  let tariffConfig = DEFAULT_TARIFF_CONFIG;
  try {
    const res = await fetch('/config/tariff.json');
    if (res.ok) {
      tariffConfig = await res.json();
    }
  } catch {
    // Fallback to bundled DEFAULT_TARIFF_CONFIG
  }

  const els = {
    langBtns: document.querySelectorAll('.lang-btn'),
    modeAutoBtn: document.getElementById('mode-auto-btn'),
    modeCabBtn: document.getElementById('mode-cab-btn'),
    cabFieldsGroup: document.getElementById('cab-fields-group'),
    cabUpfront: document.getElementById('cab-upfront-input'),
    cabUpfrontError: document.getElementById('cab-upfront-error'),
    cabAcCheckbox: document.getElementById('cab-ac-checkbox'),
    cabOffappCheckbox: document.getElementById('cab-offapp-checkbox'),
    autoBagsField: document.getElementById('auto-bags-field'),
    autoZoneFieldset: document.getElementById('auto-zone-fieldset'),
    autoMeterBox: document.getElementById('auto-meter-box'),
    distanceReqStar: document.getElementById('distance-req-star'),

    voiceMicBtn: document.getElementById('voice-mic-btn'),
    voiceMicLabel: document.getElementById('voice-mic-label'),
    voiceStopBtn: document.getElementById('voice-stop-btn'),
    voiceStatusText: document.getElementById('voice-status-text'),
    agentQueryInput: document.getElementById('agent-query-input'),
    agentSubmitBtn: document.getElementById('agent-submit-btn'),
    agentSubmitLabel: document.getElementById('agent-submit-label'),
    agentPromptChips: document.querySelectorAll('.ai-prompt-chip'),
    agentErrorBanner: document.getElementById('agent-error-banner'),
    agentFindingsCard: document.getElementById('agent-findings-card'),
    agentClassificationBadge: document.getElementById('agent-classification-badge'),
    agentConfidencePill: document.getElementById('agent-confidence-pill'),
    agentSummaryText: document.getElementById('agent-summary-text'),
    agentUncertaintyNote: document.getElementById('agent-uncertainty-note'),
    agentCitationsWrap: document.getElementById('agent-citations-wrap'),
    agentCitationsList: document.getElementById('agent-citations-list'),
    agentActionsWrap: document.getElementById('agent-actions-wrap'),
    agentActionsList: document.getElementById('agent-actions-list'),

    distance: document.getElementById('distance-input'),
    distanceError: document.getElementById('distance-error'),
    asked: document.getElementById('asked-input'),
    askedError: document.getElementById('asked-error'),
    datetime: document.getElementById('datetime-input'),
    datetimeError: document.getElementById('datetime-error'),
    setNowBtn: document.getElementById('set-now-btn'),
    bags: document.getElementById('bags-input'),
    bagsDec: document.getElementById('bags-dec'),
    bagsInc: document.getElementById('bags-inc'),
    zoneUrban: document.getElementById('zone-urban'),
    zoneRural: document.getElementById('zone-rural'),
    meter: document.getElementById('meter-input'),
    meterError: document.getElementById('meter-error'),
    vehicle: document.getElementById('vehicle-input'),
    route: document.getElementById('route-input'),
    name: document.getElementById('name-input'),
    mobile: document.getElementById('mobile-input'),

    plateDropzone: document.getElementById('plate-dropzone'),
    platePhotoInput: document.getElementById('plate-photo-input'),
    clearPlateBtn: document.getElementById('clear-plate-btn'),
    platePreviewCard: document.getElementById('plate-preview-card'),
    platePreviewImg: document.getElementById('plate-preview-img'),
    plateOcrLoading: document.getElementById('plate-ocr-loading'),
    plateOcrResult: document.getElementById('plate-ocr-result'),
    plateOcrHeading: document.getElementById('plate-ocr-heading'),
    plateConfidencePill: document.getElementById('plate-confidence-pill'),
    plateRtoBadge: document.getElementById('plate-rto-badge'),
    plateOcrNote: document.getElementById('plate-ocr-note'),
    plateOcrError: document.getElementById('plate-ocr-error'),

    exampleBannerDesc: document.getElementById('example-banner-desc'),
    loadHinjewadiBtn: document.getElementById('load-hinjewadi-btn'),
    presetDemoBtn: document.getElementById('preset-demo-btn'),
    presetNightBtn: document.getElementById('preset-night-btn'),
    presetOldMeterBtn: document.getElementById('preset-old-meter-btn'),
    clearFormBtn: document.getElementById('clear-form-btn'),

    pickup: document.getElementById('pickup-input'),
    drop: document.getElementById('drop-input'),
    pickupDropdown: document.getElementById('pickup-dropdown'),
    dropDropdown: document.getElementById('drop-dropdown'),
    pinModePickupBtn: document.getElementById('pin-mode-pickup'),
    pinModeDropBtn: document.getElementById('pin-mode-drop'),
    useGpsBtn: document.getElementById('use-gps-btn'),
    swapRouteBtn: document.getElementById('swap-route-btn'),
    calcRouteBtn: document.getElementById('calc-route-btn'),
    routeStatus: document.getElementById('route-status'),
    openOsmLink: document.getElementById('open-osm-link'),
    openGmapsLink: document.getElementById('open-gmaps-link'),
    routeMapWrap: document.getElementById('route-map-wrap'),
    routeMapEl: document.getElementById('route-map'),
    routePresetBtns: document.querySelectorAll('.route-preset-btn'),

    ocrDropzone: document.getElementById('ocr-dropzone'),
    trySampleMeterBtn: document.getElementById('try-sample-meter-btn'),
    photoInput: document.getElementById('meter-photo-input'),
    clearPhotoBtn: document.getElementById('clear-photo-btn'),
    ocrPreviewCard: document.getElementById('ocr-preview-card'),
    ocrPreviewImg: document.getElementById('ocr-preview-img'),
    ocrLoading: document.getElementById('ocr-loading'),
    ocrResult: document.getElementById('ocr-result'),
    ocrResultHeading: document.getElementById('ocr-result-heading'),
    ocrConfidencePill: document.getElementById('ocr-confidence-pill'),
    ocrResultNote: document.getElementById('ocr-result-note'),
    ocrError: document.getElementById('ocr-error'),

    slipModeLabel: document.getElementById('slip-mode-label'),
    zoneNightBadge: document.getElementById('zone-night-badge'),
    verdictBanner: document.getElementById('verdict-banner'),
    verdictIcon: document.getElementById('verdict-icon'),
    verdictStatus: document.getElementById('verdict-status'),
    verdictSummary: document.getElementById('verdict-summary'),
    figTariffLabel: document.getElementById('fig-tariff-label'),
    figTariff: document.getElementById('fig-tariff'),
    figTariffSub: document.getElementById('fig-tariff-sub'),
    figFairLabel: document.getElementById('fig-fair-label'),
    figFair: document.getElementById('fig-fair'),
    figFairSub: document.getElementById('fig-fair-sub'),
    figAskedLabel: document.getElementById('fig-asked-label'),
    figAsked: document.getElementById('fig-asked'),
    figAskedDiff: document.getElementById('fig-asked-diff'),
    fareGauge: document.getElementById('fare-gauge'),
    gaugeGreen: document.getElementById('gauge-zone-green'),
    gaugeAmber: document.getElementById('gauge-zone-amber'),
    gaugeRed: document.getElementById('gauge-zone-red'),
    gaugePin: document.getElementById('gauge-pin'),
    gaugePinLabel: document.getElementById('gauge-pin-label'),
    gaugeTickFair: document.getElementById('gauge-tick-fair'),
    gaugeTickAmber: document.getElementById('gauge-tick-amber'),
    slipFootnote: document.getElementById('slip-footnote'),
    fairKmInline: document.getElementById('fair-km-inline'),
    fareBreakdown: document.getElementById('fare-breakdown'),
    onGroundInsights: document.getElementById('on-ground-insights'),
    meterCheckCard: document.getElementById('meter-check-card'),
    meterStatusBadge: document.getElementById('meter-status-badge'),
    meterCheckStatus: document.getElementById('meter-check-status'),
    meterFlagsList: document.getElementById('meter-flags-list'),
    jumpComplaintBtn: document.getElementById('jump-complaint-btn'),

    complaintText: document.getElementById('complaint-text'),
    resetComplaintBtn: document.getElementById('reset-complaint-btn'),
    copyComplaintBtn: document.getElementById('copy-complaint-btn'),
    whatsappLink: document.getElementById('whatsapp-link'),
    copyStatus: document.getElementById('copy-status'),
  };

  let currentLang = 'en';
  try {
    currentLang = normalizeLanguage(localStorage.getItem('metercheck-lang') || 'en');
  } catch {
    currentLang = 'en';
  }
  let currentMode = 'auto';
  let latestRouteBand = null;
  let complaintEditedManually = false;

  // Pre-load verified example values on first load
  els.datetime.value = getTodayAtTimeLocal(14, 30);

  // Initialize installable mobile PWA shell, Live GPS Trip Odometer, and Evidence Card stamping
  initMobileMvp({
    onDistanceUpdate: () => {
      render();
    },
  });

  function setLanguage(nextLang) {
    currentLang = normalizeLanguage(nextLang);
    try {
      localStorage.setItem('metercheck-lang', currentLang);
    } catch {}
    els.langBtns.forEach((btn) => {
      const active = btn.dataset.lang === currentLang;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
    applyTranslationsToDom(currentLang, document);
    syncModeVisibility();
    render();
  }

  function syncModeVisibility() {
    const isCab = currentMode === 'cab';
    els.modeAutoBtn?.classList.toggle('is-active', !isCab);
    els.modeAutoBtn?.setAttribute('aria-pressed', String(!isCab));
    els.modeCabBtn?.classList.toggle('is-active', isCab);
    els.modeCabBtn?.setAttribute('aria-pressed', String(isCab));

    if (els.cabFieldsGroup) els.cabFieldsGroup.hidden = !isCab;
    if (els.autoBagsField) els.autoBagsField.hidden = isCab;
    if (els.autoZoneFieldset) els.autoZoneFieldset.hidden = isCab;
    if (els.autoMeterBox) els.autoMeterBox.hidden = isCab;
    if (els.distanceReqStar) els.distanceReqStar.hidden = isCab;

    if (els.slipModeLabel) {
      els.slipModeLabel.textContent = isCab
        ? t(currentLang, 'slip.cabVerdict', 'CAB VERDICT')
        : t(currentLang, 'slip.meterVerdict', 'METER VERDICT');
    }
    if (els.figTariffLabel) {
      els.figTariffLabel.textContent = isCab
        ? t(currentLang, 'slip.bookedFare', 'Booked fare')
        : t(currentLang, 'slip.tariffFare', 'Tariff fare');
    }
    if (els.figTariffSub) {
      els.figTariffSub.textContent = isCab ? 'Upfront app receipt' : '1 Sep 2026 rate';
    }
  }

  function setMode(nextMode) {
    currentMode = nextMode === 'cab' ? 'cab' : 'auto';
    if (currentMode === 'cab' && !els.cabUpfront.value.trim()) {
      els.cabUpfront.value = '420';
      if (els.asked.value.trim() === '170') {
        els.asked.value = '520';
      }
    }
    syncModeVisibility();
    render();
  }

  els.langBtns.forEach((btn) => {
    btn.addEventListener('click', () => setLanguage(btn.dataset.lang || 'en'));
  });
  els.modeAutoBtn?.addEventListener('click', () => setMode('auto'));
  els.modeCabBtn?.addEventListener('click', () => setMode('cab'));

  function setFieldError(inputEl, errorEl, message) {
    if (!inputEl || !errorEl) return;
    if (message) {
      inputEl.setAttribute('aria-invalid', 'true');
      errorEl.textContent = message;
      errorEl.hidden = false;
    } else {
      inputEl.removeAttribute('aria-invalid');
      errorEl.textContent = '';
      errorEl.hidden = true;
    }
  }

  function validateNumericField(inputEl, errorEl, { required, min, label }) {
    if (!inputEl) return null;
    const raw = inputEl.value.trim();
    if (!raw) {
      if (required) {
        setFieldError(inputEl, errorEl, `Please enter ${label}.`);
        return null;
      }
      setFieldError(inputEl, errorEl, '');
      return null;
    }
    const num = Number(raw);
    if (!Number.isFinite(num) || num < min || (min === 0 && raw.startsWith('-'))) {
      setFieldError(
        inputEl,
        errorEl,
        `${label} must be ${min === 0 ? '0 or greater' : 'greater than 0'}.`,
      );
      return null;
    }
    setFieldError(inputEl, errorEl, '');
    return num;
  }

  function syncPresetButtons() {
    const d = els.distance.value.trim();
    const a = els.asked.value.trim();
    const m = els.meter.value.trim();
    const hour = els.datetime.value ? Number(els.datetime.value.split('T')[1]?.split(':')[0]) : -1;
    const isNight = hour >= 0 && hour < 5;

    const isDemo =
      currentMode === 'auto' && d === '6.2' && a === '170' && m === '' && els.zoneUrban.checked && !isNight;
    const isNightPreset =
      currentMode === 'auto' && d === '6.2' && a === '155' && m === '' && els.zoneUrban.checked && isNight;
    const isOldMeterPreset =
      currentMode === 'auto' && d === '6.2' && a === '124' && m === '98' && els.zoneUrban.checked && !isNight;

    els.presetDemoBtn.classList.toggle('is-active', isDemo);
    els.presetNightBtn.classList.toggle('is-active', isNightPreset);
    els.presetOldMeterBtn.classList.toggle('is-active', isOldMeterPreset);

    if (currentMode === 'cab') {
      els.exampleBannerDesc.textContent =
        'Cab / Aggregator Dispute mode active — comparing driver demand against your booked app fare:';
    } else if (isDemo) {
      els.exampleBannerDesc.innerHTML =
        'Pre-filled with a <strong>6.2 km</strong> ride where the driver asked <strong>₹170</strong> — edit any field or try a preset:';
    } else if (isNightPreset) {
      els.exampleBannerDesc.innerHTML =
        'Preset loaded: <strong>6.2 km</strong> urban night ride (<strong>+25%</strong>, tariff <strong>₹155</strong>).';
    } else if (isOldMeterPreset) {
      els.exampleBannerDesc.innerHTML =
        'Preset loaded: <strong>6.2 km</strong> ride with an unrecalibrated meter showing <strong>₹98</strong>.';
    } else {
      els.exampleBannerDesc.textContent = 'Showing your custom trip calculation — or load a preset:';
    }
  }

  function updateGauge(evaluation) {
    const scaleMax = Math.max(evaluation.aboveMax * 1.28, evaluation.asked * 1.08, 1);
    const greenPct = Math.min(82, Math.max(20, (evaluation.withinMax / scaleMax) * 100));
    const amberEndPct = Math.min(92, Math.max(greenPct + 6, (evaluation.aboveMax / scaleMax) * 100));
    const amberPct = Math.max(4, amberEndPct - greenPct);
    const redPct = Math.max(8, 100 - greenPct - amberPct);
    const pinPct = Math.min(96, Math.max(4, (evaluation.asked / scaleMax) * 100));

    els.gaugeGreen.style.width = `${greenPct.toFixed(1)}%`;
    els.gaugeAmber.style.width = `${amberPct.toFixed(1)}%`;
    els.gaugeRed.style.width = `${redPct.toFixed(1)}%`;
    els.gaugePin.style.left = `${pinPct.toFixed(1)}%`;
    els.gaugePinLabel.textContent = `₹${evaluation.asked}`;
    els.gaugeTickFair.textContent = `Fair ₹${evaluation.fairLimit}`;
    els.gaugeTickAmber.textContent = `Max ₹${evaluation.aboveMax}`;
  }

  function whatsappEditedUrl(base, text) {
    return `${base}${encodeURIComponent(text)}`;
  }

  function renderOnGroundInsights(evaluation) {
    if (!els.onGroundInsights) return;
    if (currentMode !== 'auto') {
      els.onGroundInsights.innerHTML = '';
      els.onGroundInsights.hidden = true;
      return;
    }

    try {
      const ground = analyzeOnGroundContext(
        {
          evaluation,
          routeBand: latestRouteBand,
          vehicleNumber: els.vehicle.value.trim(),
        },
        tariffConfig,
      );

      if (!ground.actionableInsights || ground.actionableInsights.length === 0) {
        els.onGroundInsights.innerHTML = '';
        els.onGroundInsights.hidden = true;
        return;
      }

      els.onGroundInsights.innerHTML = '';
      for (const item of ground.actionableInsights) {
        const div = document.createElement('div');
        div.className = `on-ground-item severity-${item.severity || 'info'}`;
        const localizedMsg = item.message?.[currentLang] || item.text;
        div.textContent = localizedMsg;
        els.onGroundInsights.appendChild(div);
      }
      els.onGroundInsights.hidden = false;
    } catch {
      els.onGroundInsights.hidden = true;
    }
  }

  function render() {
    syncPresetButtons();

    const dRaw = els.distance.value.trim();
    const aRaw = els.asked.value.trim();
    const mRaw = els.meter.value.trim();
    const cabRaw = els.cabUpfront?.value.trim() || '';

    const dNum = dRaw ? Number(dRaw) : NaN;
    const aNum = aRaw ? Number(aRaw) : NaN;
    const mNum = mRaw ? Number(mRaw) : null;
    const cabNum = cabRaw ? Number(cabRaw) : NaN;

    const validDistance = Number.isFinite(dNum) && dNum > 0;
    const validAsked = Number.isFinite(aNum) && aNum >= 0;
    const validDateTime = Boolean(els.datetime.value);
    const validCabUpfront = Number.isFinite(cabNum) && cabNum > 0;

    const statusLabels = METER_STATUS_LABELS[currentLang] || METER_STATUS_LABELS.en;
    const verdictLabels = VERDICT_STATUS_I18N[currentLang] || VERDICT_STATUS_I18N.en;

    if (currentMode === 'cab') {
      if (!validCabUpfront || !validAsked) {
        els.verdictBanner.className = 'verdict-banner verdict-amber';
        els.verdictIcon.innerHTML = VERDICT_ICONS.amber;
        els.verdictStatus.textContent = 'ENTER CAB DETAILS';
        els.verdictSummary.textContent =
          'Enter your upfront booked app fare and the amount demanded by the driver.';
        els.figTariff.textContent = validCabUpfront ? `₹${cabNum}` : '—';
        els.figFair.textContent = '—';
        els.figAsked.textContent = validAsked ? `₹${aNum}` : '—';
        els.figAskedDiff.textContent = 'Waiting for booked fare';
        els.fareGauge.hidden = true;
        els.fareBreakdown.innerHTML = '';
        if (els.onGroundInsights) els.onGroundInsights.hidden = true;
        return;
      }

      els.fareGauge.hidden = false;
      const cabEval = evaluateCabModeClient({
        distanceKm: validDistance ? dNum : null,
        upfrontAppFare: cabNum,
        asked: aNum,
        acSurchargeDemanded: Boolean(els.cabAcCheckbox?.checked),
        offAppDemand: Boolean(els.cabOffappCheckbox?.checked),
      });

      els.zoneNightBadge.textContent = 'Consumer & Aggregator Check';
      els.verdictBanner.className = `verdict-banner verdict-${cabEval.verdictTone}`;
      els.verdictIcon.innerHTML = VERDICT_ICONS[cabEval.verdictTone];
      els.verdictStatus.textContent =
        verdictLabels[cabEval.verdictCode] || cabEval.verdictLabel.toUpperCase();

      if (cabEval.flags.includes('unauthorized_ac_surcharge')) {
        els.verdictSummary.textContent =
          'Unauthorized extra AC charge flagged — AC is included in standard AC cab bookings.';
      } else if (cabEval.flags.includes('off_app_coercion')) {
        els.verdictSummary.textContent =
          'Off-platform payment coercion flagged — voids trip safety tracking & receipt.';
      } else if (cabEval.verdictCode === 'overcharge') {
        els.verdictSummary.textContent = `₹${cabEval.overFairLimit} above +10% booked fare variance`;
      } else if (cabEval.verdictCode === 'minor_variance') {
        els.verdictSummary.textContent = 'Within +10% variance (verify receipted tolls/parking)';
      } else {
        els.verdictSummary.textContent = 'Matches upfront booked app fare';
      }

      els.figTariff.textContent = `₹${cabEval.tariffFare}`;
      els.figFair.textContent = `₹${cabEval.fairLimit}`;
      els.figAsked.textContent = `₹${cabEval.asked}`;
      els.figAskedDiff.textContent =
        cabEval.overTariff > 0
          ? `+₹${cabEval.overTariff} vs booked`
          : cabEval.overTariff < 0
            ? `₹${Math.abs(cabEval.overTariff)} below booked`
            : 'Exact booked fare';

      updateGauge(cabEval);
      if (els.slipFootnote) {
        els.slipFootnote.textContent =
          '* Cab check compares demanded fare against your upfront app booking (+10% toll/detour variance), not auto RTO meter law.';
      }

      const cabRows = [
        ['Upfront booked fare', `₹${cabEval.tariffFare}`],
        ['Fair limit (+10% variance)', `₹${cabEval.fairLimit}`],
        ['Extra AC demand', els.cabAcCheckbox?.checked ? 'Flagged (Unauthorized)' : 'No'],
        ['Off-app cash coercion', els.cabOffappCheckbox?.checked ? 'Flagged (Risk)' : 'No'],
        ['Amount demanded', `₹${cabEval.asked}`],
      ];
      els.fareBreakdown.innerHTML = cabRows
        .map(([dt, dd]) => `<dt>${dt}</dt><dd>${dd}</dd>`)
        .join('');

      if (els.onGroundInsights) els.onGroundInsights.hidden = true;
      els.meterCheckCard.className = 'meter-check-card status-not_provided';
      els.meterStatusBadge.textContent = statusLabels.not_applicable;
      els.meterCheckStatus.textContent = cabEval.meter.message;
      els.meterFlagsList.hidden = true;
      els.jumpComplaintBtn.hidden = cabEval.verdictCode === 'within_booking';

      const { message } = buildMultilingualComplaint(
        {
          evaluation: cabEval,
          mode: 'cab',
          language: currentLang,
          vehicleNumber: els.vehicle.value,
          route: els.route.value,
          rideDateTime: els.datetime.value,
          passengerName: els.name.value,
          passengerMobile: els.mobile.value,
        },
        tariffConfig,
      );

      if (!complaintEditedManually) {
        els.complaintText.value = message;
      }
      const whatsappBase = `https://wa.me/${tariffConfig.rto?.whatsappNumber || '918275330101'}?text=`;
      els.whatsappLink.href = whatsappEditedUrl(whatsappBase, els.complaintText.value || message);
      return;
    }

    // AUTO-RICKSHAW MODE (Official 1 Sep 2026 Pune & PCMC RTO Tariff)
    if (!validDistance || !validAsked || !validDateTime) {
      els.verdictBanner.className = 'verdict-banner verdict-amber';
      els.verdictIcon.innerHTML = VERDICT_ICONS.amber;
      els.verdictStatus.textContent = 'ENTER RIDE DETAILS';
      els.verdictSummary.textContent =
        'Provide route distance, amount asked, and ride time to calculate.';
      els.figTariff.textContent = '—';
      els.figFair.textContent = '—';
      els.figAsked.textContent = validAsked ? `₹${aNum}` : '—';
      els.figAskedDiff.textContent = 'Waiting for ride inputs';
      els.fareGauge.hidden = true;
      els.fareBreakdown.innerHTML = '';
      if (els.onGroundInsights) els.onGroundInsights.hidden = true;
      els.meterCheckCard.className = 'meter-check-card status-not_provided';
      els.meterStatusBadge.textContent = statusLabels.not_provided;
      els.meterCheckStatus.textContent = 'Enter ride details to evaluate meter calibration.';
      els.meterFlagsList.hidden = true;
      return;
    }

    els.fareGauge.hidden = false;

    const zone = els.zoneRural.checked ? 'rural' : 'urban';
    const bags = Math.max(0, Math.floor(Number(els.bags.value || 0)) || 0);
    const meter = mRaw && Number.isFinite(mNum) && mNum >= 0 ? mNum : null;

    const evaluation = evaluateRide(
      {
        distanceKm: dNum,
        asked: aNum,
        rideDateTime: els.datetime.value,
        zone,
        bags,
        meter,
      },
      tariffConfig,
    );

    const nightPct = Math.round((evaluation.nightFactor - 1) * 100);
    const zoneShort = zone === 'rural' ? 'Outside municipal limits' : 'Inside city limits';
    els.zoneNightBadge.textContent =
      nightPct > 0 ? `Night +${nightPct}% • ${zoneShort}` : `Day rate • ${zoneShort}`;

    els.verdictBanner.className = `verdict-banner verdict-${evaluation.verdictTone}`;
    els.verdictIcon.innerHTML = VERDICT_ICONS[evaluation.verdictTone];
    els.verdictStatus.textContent =
      verdictLabels[evaluation.verdictCode] || evaluation.verdictLabel.toUpperCase();

    if (evaluation.verdictCode === 'within_tariff') {
      els.verdictSummary.textContent =
        evaluation.overTariff > 0
          ? `Within the ₹${evaluation.fairLimit} fair route limit (+₹2 tolerance)`
          : 'Matches the official 1 Sep 2026 Pune RTO tariff';
    } else if (evaluation.verdictCode === 'above_tariff') {
      els.verdictSummary.textContent = `₹${evaluation.overFairLimit} above the fair limit (within +15% band)`;
    } else {
      els.verdictSummary.textContent = `Overcharge by ₹${evaluation.overFairLimit} above the fair limit`;
    }

    els.figTariff.textContent = `₹${evaluation.tariffFare}`;
    els.figFair.textContent = `₹${evaluation.fairLimit}`;
    els.figAsked.textContent = `₹${evaluation.asked}`;
    els.figAskedDiff.textContent =
      evaluation.overTariff > 0
        ? `+₹${evaluation.overTariff} vs tariff`
        : evaluation.overTariff < 0
          ? `₹${Math.abs(evaluation.overTariff)} below tariff`
          : 'Exact tariff';

    updateGauge(evaluation);
    if (els.slipFootnote) {
      const fairKmText = evaluation.fairDistanceKm.toFixed(2).replace(/\.?0+$/, '');
      els.slipFootnote.innerHTML = `* +10% margin (<span id="fair-km-inline" class="tabular">${fairKmText}</span> km) is a rule of thumb, not law.`;
    }

    const extraKm = Math.max(0, evaluation.distanceKm - tariffConfig.baseFare.firstKm);
    const breakdownRows = [
      ['First 1.5 km', `₹${tariffConfig.baseFare.minimumRupees}`],
      [
        `Extra ${extraKm.toFixed(2).replace(/\.?0+$/, '')} km × ₹${tariffConfig.baseFare.extraPerKmRupees}`,
        `₹${(extraKm * tariffConfig.baseFare.extraPerKmRupees).toFixed(2).replace(/\.00$/, '')}`,
      ],
      ['Night factor', `×${evaluation.nightFactor.toFixed(2)}`],
      [
        `Large bags (${evaluation.bags} × ₹${tariffConfig.luggage.perPieceRupees})`,
        `₹${evaluation.bags * tariffConfig.luggage.perPieceRupees}`,
      ],
      ['Official tariff total', `₹${evaluation.tariffFare}`],
    ];

    els.fareBreakdown.innerHTML = breakdownRows
      .map(([dt, dd]) => `<dt>${dt}</dt><dd>${dd}</dd>`)
      .join('');

    renderOnGroundInsights(evaluation);

    els.meterCheckCard.className = `meter-check-card status-${evaluation.meter.status}`;
    els.meterStatusBadge.textContent = statusLabels[evaluation.meter.status] || 'Checked';
    els.meterCheckStatus.textContent = evaluation.meter.message;

    if (evaluation.meter.flags.length > 0) {
      els.meterFlagsList.innerHTML = evaluation.meter.flags
        .map((flag) => `<li><strong>${flag.label}:</strong> ${flag.detail}</li>`)
        .join('');
      els.meterFlagsList.hidden = false;
    } else {
      els.meterFlagsList.innerHTML = '';
      els.meterFlagsList.hidden = true;
    }

    els.jumpComplaintBtn.hidden = evaluation.verdictCode === 'within_tariff';

    const { message } =
      currentLang === 'en'
        ? buildComplaint(
            {
              evaluation,
              vehicleNumber: els.vehicle.value,
              route: els.route.value,
              rideDateTime: els.datetime.value,
              passengerName: els.name.value,
              passengerMobile: els.mobile.value,
            },
            tariffConfig,
          )
        : buildMultilingualComplaint(
            {
              evaluation,
              mode: 'auto',
              language: currentLang,
              vehicleNumber: els.vehicle.value,
              route: els.route.value,
              rideDateTime: els.datetime.value,
              passengerName: els.name.value,
              passengerMobile: els.mobile.value,
            },
            tariffConfig,
          );

    if (!complaintEditedManually) {
      els.complaintText.value = message;
    }
    const whatsappBase = `https://wa.me/${tariffConfig.rto?.whatsappNumber || '918275330101'}?text=`;
    els.whatsappLink.href = whatsappEditedUrl(whatsappBase, els.complaintText.value || message);
  }

  function applyPreset({ distance, asked, hour, minute, zone, bags, meter, route = '' }) {
    currentMode = 'auto';
    syncModeVisibility();
    els.distance.value = distance;
    els.asked.value = asked;
    els.datetime.value = getTodayAtTimeLocal(hour, minute);
    if (zone === 'rural') {
      els.zoneRural.checked = true;
    } else {
      els.zoneUrban.checked = true;
    }
    els.bags.value = String(bags);
    els.meter.value = meter;
    els.route.value = route;
    setFieldError(els.distance, els.distanceError, '');
    setFieldError(els.asked, els.askedError, '');
    setFieldError(els.meter, els.meterError, '');
    complaintEditedManually = false;
    els.resetComplaintBtn.hidden = true;
    render();
  }

  // Collect structured form context for /api/agent/assist and /api/agent/voice-session
  function collectFormContext() {
    const dVal = Number(els.distance.value.trim());
    const aVal = Number(els.asked.value.trim());
    const mVal = els.meter.value.trim() ? Number(els.meter.value.trim()) : null;
    const cabVal = els.cabUpfront?.value.trim() ? Number(els.cabUpfront.value.trim()) : null;

    return {
      origin: els.pickup.value.trim(),
      destination: els.drop.value.trim(),
      distanceKm: Number.isFinite(dVal) && dVal > 0 ? dVal : null,
      asked: Number.isFinite(aVal) && aVal >= 0 ? aVal : null,
      meter: mVal !== null && Number.isFinite(mVal) && mVal >= 0 ? mVal : null,
      upfrontAppFare: cabVal !== null && Number.isFinite(cabVal) && cabVal > 0 ? cabVal : null,
      acSurchargeDemanded: Boolean(els.cabAcCheckbox?.checked),
      offAppDemand: Boolean(els.cabOffappCheckbox?.checked),
      rideDateTime: els.datetime.value || formatDateTimeLocal(new Date()),
      zone: els.zoneRural.checked ? 'rural' : 'urban',
      bags: Math.max(0, Math.floor(Number(els.bags.value || 0)) || 0),
      vehicleNumber: els.vehicle.value.trim(),
    };
  }

  // Apply AI / Voice investigation result into form inputs, findings card, and complaint
  function applyAgentAssistResult(result) {
    if (!result || typeof result !== 'object') return;

    if (result.mode === 'cab' || result.mode === 'auto') {
      currentMode = result.mode;
      syncModeVisibility();
    }

    const ext = result.extractedParams || {};
    if (ext.origin) els.pickup.value = ext.origin;
    if (ext.destination) els.drop.value = ext.destination;
    if (ext.origin && ext.destination) {
      els.route.value = `${ext.origin} → ${ext.destination}`;
    }
    if (typeof ext.distanceKm === 'number' && Number.isFinite(ext.distanceKm) && ext.distanceKm > 0) {
      els.distance.value = String(ext.distanceKm);
      setFieldError(els.distance, els.distanceError, '');
    }
    if (typeof ext.asked === 'number' && Number.isFinite(ext.asked) && ext.asked >= 0) {
      els.asked.value = String(ext.asked);
      setFieldError(els.asked, els.askedError, '');
    }
    if (typeof ext.meter === 'number' && Number.isFinite(ext.meter) && ext.meter >= 0) {
      els.meter.value = String(ext.meter);
      setFieldError(els.meter, els.meterError, '');
    }
    if (
      els.cabUpfront &&
      typeof ext.upfrontAppFare === 'number' &&
      Number.isFinite(ext.upfrontAppFare) &&
      ext.upfrontAppFare > 0
    ) {
      els.cabUpfront.value = String(ext.upfrontAppFare);
      setFieldError(els.cabUpfront, els.cabUpfrontError, '');
    }
    if (els.cabAcCheckbox && typeof ext.acSurchargeDemanded === 'boolean') {
      els.cabAcCheckbox.checked = ext.acSurchargeDemanded;
    }
    if (els.cabOffappCheckbox && typeof ext.offAppDemand === 'boolean') {
      els.cabOffappCheckbox.checked = ext.offAppDemand;
    }
    if (ext.zone === 'rural') els.zoneRural.checked = true;
    else if (ext.zone === 'urban') els.zoneUrban.checked = true;
    if (typeof ext.bags === 'number' && Number.isFinite(ext.bags)) {
      els.bags.value = String(Math.max(0, Math.floor(ext.bags)));
    }
    if (typeof ext.rideDateTime === 'string' && ext.rideDateTime.includes('T')) {
      els.datetime.value = ext.rideDateTime.slice(0, 16);
    }
    if (typeof ext.vehicleNumber === 'string' && ext.vehicleNumber.trim()) {
      els.vehicle.value = ext.vehicleNumber.trim();
    }

    render();

    if (result.complaintDraft?.message && !complaintEditedManually) {
      els.complaintText.value = result.complaintDraft.message;
      if (result.complaintDraft.whatsappUrl) {
        els.whatsappLink.href = result.complaintDraft.whatsappUrl;
      }
    }

    // Render AI Investigation Findings Box safely via textContent
    if (els.agentFindingsCard) {
      els.agentFindingsCard.hidden = false;
      els.agentSummaryText.textContent = result.summary || '';

      const disc = result.discrepancy || {};
      els.agentClassificationBadge.textContent = String(
        disc.classification || result.evaluation?.verdictCode || 'checked',
      ).replace(/_/g, ' ');

      const conf = ['high', 'medium', 'low'].includes(disc.confidence) ? disc.confidence : 'high';
      els.agentConfidencePill.className = `confidence-pill confidence-${conf}`;
      els.agentConfidencePill.textContent = `${conf} confidence`;

      if (disc.uncertaintyNote) {
        els.agentUncertaintyNote.textContent = disc.uncertaintyNote;
        els.agentUncertaintyNote.hidden = false;
      } else {
        els.agentUncertaintyNote.hidden = true;
      }

      if (Array.isArray(result.citations) && result.citations.length > 0) {
        els.agentCitationsList.innerHTML = '';
        for (const cite of result.citations) {
          const card = document.createElement('div');
          card.className = 'citation-card';
          const title = document.createElement('span');
          title.className = 'citation-title';
          title.textContent = cite.title || 'Official Rule';
          const detail = document.createElement('span');
          detail.className = 'citation-detail';
          detail.textContent = cite.detail || '';
          card.append(title, detail);
          els.agentCitationsList.appendChild(card);
        }
        els.agentCitationsWrap.hidden = false;
      } else {
        els.agentCitationsWrap.hidden = true;
      }

      if (Array.isArray(result.recommendedActions) && result.recommendedActions.length > 0) {
        els.agentActionsList.innerHTML = '';
        for (const actionText of result.recommendedActions) {
          const li = document.createElement('li');
          li.textContent = actionText;
          els.agentActionsList.appendChild(li);
        }
        els.agentActionsWrap.hidden = false;
      } else {
        els.agentActionsWrap.hidden = true;
      }
    }
  }

  async function runAgentInvestigation(overrideQuery) {
    const query = (overrideQuery ?? els.agentQueryInput?.value ?? '').trim();
    const context = collectFormContext();

    const missingStructuredInputs =
      currentMode === 'cab'
        ? !context.upfrontAppFare || context.asked === null
        : !context.distanceKm || context.asked === null;

    if (!query && missingStructuredInputs) {
      els.agentErrorBanner.textContent =
        currentMode === 'cab'
          ? 'Type or speak your cab dispute above, or enter booked app fare & amount asked below.'
          : 'Type or speak your fare question above, or enter distance & amount asked below.';
      els.agentErrorBanner.hidden = false;
      return;
    }

    els.agentErrorBanner.hidden = true;
    els.agentSubmitBtn.disabled = true;
    const origLabel = els.agentSubmitLabel.textContent;
    els.agentSubmitLabel.textContent = t(currentLang, 'voiceProcessing', 'Checking rules…');

    try {
      const response = await fetch('/api/agent/assist', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query: query || undefined,
          language: currentLang,
          mode: currentMode,
          context,
        }),
      });
      const data = await response.json();
      if (!response.ok) {
        els.agentErrorBanner.textContent =
          data.error || 'Could not run AI fare investigation. Instant tariff calculator remains active below.';
        els.agentErrorBanner.hidden = false;
        return;
      }
      applyAgentAssistResult(data);
    } catch {
      els.agentErrorBanner.textContent =
        'Network offline — instant local Pune RTO tariff calculation remains active below.';
      els.agentErrorBanner.hidden = false;
    } finally {
      els.agentSubmitBtn.disabled = false;
      els.agentSubmitLabel.textContent = origLabel;
    }
  }

  els.agentSubmitBtn?.addEventListener('click', () => runAgentInvestigation());
  els.agentQueryInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      runAgentInvestigation();
    }
  });

  els.agentPromptChips.forEach((chip) => {
    chip.addEventListener('click', () => {
      const chipLang = chip.dataset.promptLang;
      const chipMode = chip.dataset.promptMode;
      const chipQuery = chip.dataset.promptQuery || '';
      if (chipLang) setLanguage(chipLang);
      if (chipMode) setMode(chipMode);
      if (els.agentQueryInput) els.agentQueryInput.value = chipQuery;
      if (chipMode === 'cab') {
        if (els.cabUpfront && !els.cabUpfront.value.trim()) els.cabUpfront.value = '480';
        if (els.asked) els.asked.value = '580';
        if (els.cabAcCheckbox) els.cabAcCheckbox.checked = true;
        render();
      }
      runAgentInvestigation(chipQuery);
    });
  });

  // Multilingual Voice Controller (Web Speech API + MediaRecorder Gemini fallback)
  const voiceController = createVoiceController({
    getLanguage: () => currentLang,
    getMode: () => currentMode,
    getContext: () => collectFormContext(),
    onStateChange: (state) => {
      if (!els.voiceMicBtn || !els.voiceStatusText) return;
      const isListening = state === 'listening' || state === 'recording';
      const isSpeaking = state === 'speaking';
      els.voiceMicBtn.classList.toggle('is-listening', isListening);
      els.voiceMicBtn.setAttribute('aria-pressed', String(isListening));
      if (els.voiceStopBtn) els.voiceStopBtn.hidden = !isSpeaking;

      els.voiceStatusText.className = 'voice-status-pill';
      if (isListening) {
        els.voiceStatusText.classList.add('is-listening');
        els.voiceStatusText.textContent = t(currentLang, 'voiceListening', 'Listening… Tap to stop');
      } else if (state === 'processing') {
        els.voiceStatusText.classList.add('is-speaking');
        els.voiceStatusText.textContent = t(currentLang, 'voiceProcessing', 'Checking rules…');
      } else if (isSpeaking) {
        els.voiceStatusText.classList.add('is-speaking');
        els.voiceStatusText.textContent = 'Speaking verdict…';
      } else {
        els.voiceStatusText.textContent = t(currentLang, 'ai.voiceIdle', 'Voice ready');
      }
    },
    onTranscript: (text) => {
      if (els.agentQueryInput && text) {
        els.agentQueryInput.value = text;
      }
    },
    onVoiceResult: (voiceRes) => {
      if (voiceRes?.language && voiceRes.language !== currentLang) {
        setLanguage(voiceRes.language);
      }
      if (voiceRes?.recognizedText && els.agentQueryInput) {
        els.agentQueryInput.value = voiceRes.recognizedText;
      }
      if (voiceRes?.assistResult) {
        applyAgentAssistResult(voiceRes.assistResult);
      }
      if (els.voiceStatusText) {
        els.voiceStatusText.className = 'voice-status-pill is-ok';
        els.voiceStatusText.textContent = 'Verdict ready';
      }
    },
    onError: (err) => {
      if (els.agentErrorBanner) {
        els.agentErrorBanner.textContent =
          err?.message || 'Voice capture unavailable — please type your fare question above.';
        els.agentErrorBanner.hidden = false;
      }
    },
  });

  els.voiceMicBtn?.addEventListener('click', () => {
    els.agentErrorBanner.hidden = true;
    const state = voiceController.getState();
    if (state === 'listening' || state === 'recording') {
      voiceController.stopListening();
    } else {
      voiceController.startListening();
    }
  });

  els.voiceStopBtn?.addEventListener('click', () => {
    voiceController.stopSpeaking();
  });

  // Validation timing: blur checks, input clears errors
  els.distance.addEventListener('blur', () => {
    validateNumericField(els.distance, els.distanceError, {
      required: currentMode === 'auto',
      min: 0.1,
      label: 'route distance (km)',
    });
  });
  els.distance.addEventListener('input', () => {
    if (els.distance.value.trim() && Number(els.distance.value) > 0) {
      setFieldError(els.distance, els.distanceError, '');
    }
    render();
  });

  els.asked.addEventListener('blur', () => {
    validateNumericField(els.asked, els.askedError, {
      required: true,
      min: 0,
      label: 'amount asked (₹)',
    });
  });
  els.asked.addEventListener('input', () => {
    if (els.asked.value.trim() && Number(els.asked.value) >= 0) {
      setFieldError(els.asked, els.askedError, '');
    }
    render();
  });

  els.cabUpfront?.addEventListener('blur', () => {
    validateNumericField(els.cabUpfront, els.cabUpfrontError, {
      required: currentMode === 'cab',
      min: 1,
      label: 'booked app fare (₹)',
    });
  });
  els.cabUpfront?.addEventListener('input', () => {
    if (els.cabUpfront.value.trim() && Number(els.cabUpfront.value) > 0) {
      setFieldError(els.cabUpfront, els.cabUpfrontError, '');
    }
    render();
  });
  els.cabAcCheckbox?.addEventListener('change', render);
  els.cabOffappCheckbox?.addEventListener('change', render);

  els.meter.addEventListener('blur', () => {
    validateNumericField(els.meter, els.meterError, {
      required: false,
      min: 0,
      label: 'meter reading (₹)',
    });
  });
  els.meter.addEventListener('input', () => {
    if (!els.meter.value.trim() || Number(els.meter.value) >= 0) {
      setFieldError(els.meter, els.meterError, '');
    }
    render();
  });

  els.datetime.addEventListener('input', render);
  els.setNowBtn.addEventListener('click', () => {
    els.datetime.value = formatDateTimeLocal(new Date());
    render();
  });

  els.zoneUrban.addEventListener('change', render);
  els.zoneRural.addEventListener('change', render);
  els.vehicle.addEventListener('input', render);
  els.route.addEventListener('input', render);
  els.name.addEventListener('input', render);
  els.mobile.addEventListener('input', render);

  els.bags.addEventListener('input', () => {
    const val = Number.parseInt(els.bags.value, 10);
    if (Number.isFinite(val) && val < 0) els.bags.value = '0';
    render();
  });

  els.bagsDec.addEventListener('click', () => {
    const current = Math.max(0, Number.parseInt(els.bags.value || '0', 10) || 0);
    els.bags.value = String(Math.max(0, current - 1));
    render();
  });

  els.bagsInc.addEventListener('click', () => {
    const current = Math.max(0, Number.parseInt(els.bags.value || '0', 10) || 0);
    els.bags.value = String(Math.min(20, current + 1));
    render();
  });

  els.loadHinjewadiBtn?.addEventListener('click', () => {
    applyPreset({
      distance: '26',
      asked: '850',
      hour: 18,
      minute: 30,
      zone: 'urban',
      bags: 0,
      meter: '',
      route: 'Hinjewadi Phase 1 to Hadapsar Gadital',
    });
    pickupCoords = { lat: 18.5913, lng: 73.7389 };
    dropCoords = { lat: 18.5089, lng: 73.9259 };
    els.pickup.value = 'Hinjewadi Phase 1';
    els.drop.value = 'Hadapsar Gadital';
    syncExternalMapLinks();
    fetchAndApplyRoute();
    document.getElementById('ride-tester')?.scrollIntoView({ behavior: 'smooth' });
  });

  // Uber-style OpenStreetMap Route Picker & Interactive Pin-Drop Map
  let leafletMap = null;
  let routePolylineLayer = null;
  let pickupMarker = null;
  let dropMarker = null;
  let pickupCoords = null;
  let dropCoords = null;
  let activePinMode = 'pickup';

  function setPinMode(mode) {
    activePinMode = mode === 'drop' ? 'drop' : 'pickup';
    const isPickup = activePinMode === 'pickup';
    els.pinModePickupBtn.classList.toggle('is-active', isPickup);
    els.pinModePickupBtn.setAttribute('aria-pressed', String(isPickup));
    els.pinModeDropBtn.classList.toggle('is-active', !isPickup);
    els.pinModeDropBtn.setAttribute('aria-pressed', String(!isPickup));
  }

  function syncExternalMapLinks() {
    const origin = els.pickup.value.trim() || 'Pune Railway Station';
    const dest = els.drop.value.trim() || 'Hinjewadi Phase 1';
    els.openGmapsLink.href = buildGoogleMapsLink(
      pickupCoords ? `${pickupCoords.lat},${pickupCoords.lng}` : origin,
      dropCoords ? `${dropCoords.lat},${dropCoords.lng}` : dest,
    );
    els.openOsmLink.href = buildOsmDirectionsLink(pickupCoords, dropCoords);
  }

  function makePinIcon(letter, bgColor, borderColor) {
    return window.L.divIcon({
      className: 'custom-osm-pin',
      html: `<div style="width:28px;height:28px;border-radius:50%;background:${bgColor};border:2.5px solid ${borderColor};color:#fff;font:700 13px/23px system-ui,sans-serif;text-align:center;box-shadow:0 2px 6px rgba(0,0,0,0.4);">${letter}</div>`,
      iconSize: [28, 28],
      iconAnchor: [14, 14],
    });
  }

  async function reverseGeocodePin(lat, lng) {
    try {
      const res = await fetch(`/api/reverse?lat=${encodeURIComponent(lat)}&lng=${encodeURIComponent(lng)}`);
      if (!res.ok) return `${lat.toFixed(4)}, ${lng.toFixed(4)}`;
      const data = await res.json();
      return data.label || `${lat.toFixed(4)}, ${lng.toFixed(4)}`;
    } catch {
      return `${lat.toFixed(4)}, ${lng.toFixed(4)}`;
    }
  }

  async function handlePinPlacement(target, lat, lng, { autoSwitchMode = false } = {}) {
    const coords = { lat: Number(lat.toFixed(5)), lng: Number(lng.toFixed(5)) };
    if (target === 'pickup') {
      pickupCoords = coords;
      els.pickup.value = `${coords.lat}, ${coords.lng}`;
    } else {
      dropCoords = coords;
      els.drop.value = `${coords.lat}, ${coords.lng}`;
    }
    updateMapMarkers();
    syncExternalMapLinks();

    els.routeStatus.className = 'route-status';
    els.routeStatus.textContent = `Resolving ${target} location on OpenStreetMap…`;

    const label = await reverseGeocodePin(coords.lat, coords.lng);
    if (target === 'pickup') {
      els.pickup.value = label;
      if (autoSwitchMode && !els.drop.value.trim()) {
        setPinMode('drop');
      }
    } else {
      els.drop.value = label;
    }
    syncExternalMapLinks();

    if (els.pickup.value.trim() && els.drop.value.trim()) {
      await fetchAndApplyRoute();
    } else {
      els.routeStatus.className = 'route-status is-ok';
      els.routeStatus.textContent =
        target === 'pickup'
          ? `Pickup set (${label}). Now tap the map or search to set Drop.`
          : `Drop set (${label}). Now set Pickup.`;
    }
  }

  function updateMapMarkers(encodedPolyline = '') {
    if (!leafletMap || !window.L) return;

    if (pickupCoords) {
      const popupEl = document.createElement('span');
      popupEl.textContent = `Pickup: ${els.pickup.value.trim() || 'Start'}`;
      if (!pickupMarker) {
        pickupMarker = window.L.marker([pickupCoords.lat, pickupCoords.lng], {
          draggable: true,
          icon: makePinIcon('A', '#16a34a', '#14532d'),
        }).addTo(leafletMap);
        pickupMarker.on('dragend', () => {
          const pos = pickupMarker.getLatLng();
          handlePinPlacement('pickup', pos.lat, pos.lng);
        });
      } else {
        pickupMarker.setLatLng([pickupCoords.lat, pickupCoords.lng]);
      }
      pickupMarker.bindPopup(popupEl);
    } else if (pickupMarker) {
      leafletMap.removeLayer(pickupMarker);
      pickupMarker = null;
    }

    if (dropCoords) {
      const popupEl = document.createElement('span');
      popupEl.textContent = `Drop: ${els.drop.value.trim() || 'End'}`;
      if (!dropMarker) {
        dropMarker = window.L.marker([dropCoords.lat, dropCoords.lng], {
          draggable: true,
          icon: makePinIcon('B', '#dc2626', '#7f1d1d'),
        }).addTo(leafletMap);
        dropMarker.on('dragend', () => {
          const pos = dropMarker.getLatLng();
          handlePinPlacement('drop', pos.lat, pos.lng);
        });
      } else {
        dropMarker.setLatLng([dropCoords.lat, dropCoords.lng]);
      }
      dropMarker.bindPopup(popupEl);
    } else if (dropMarker) {
      leafletMap.removeLayer(dropMarker);
      dropMarker = null;
    }

    if (routePolylineLayer) {
      leafletMap.removeLayer(routePolylineLayer);
      routePolylineLayer = null;
    }

    const points = decodePolyline(encodedPolyline || '');
    if (points.length > 1) {
      routePolylineLayer = window.L.polyline(points, {
        color: '#d97706',
        weight: 5,
        opacity: 0.92,
      }).addTo(leafletMap);
      leafletMap.fitBounds(routePolylineLayer.getBounds(), { padding: [28, 28] });
    } else if (pickupCoords && dropCoords) {
      leafletMap.fitBounds(
        [
          [pickupCoords.lat, pickupCoords.lng],
          [dropCoords.lat, dropCoords.lng],
        ],
        { padding: [28, 28] },
      );
    } else if (pickupCoords) {
      leafletMap.setView([pickupCoords.lat, pickupCoords.lng], 14);
    } else if (dropCoords) {
      leafletMap.setView([dropCoords.lat, dropCoords.lng], 14);
    }
  }

  function initInteractiveOsmMap() {
    if (!window.L || !els.routeMapEl || leafletMap) return;
    leafletMap = window.L.map(els.routeMapEl, { zoomControl: true }).setView([18.5204, 73.8567], 12);
    window.L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap contributors',
    }).addTo(leafletMap);

    leafletMap.on('click', (e) => {
      handlePinPlacement(activePinMode, e.latlng.lat, e.latlng.lng, { autoSwitchMode: true });
    });

    if (pickupCoords || dropCoords) {
      updateMapMarkers();
    }
    setTimeout(() => leafletMap?.invalidateSize(), 100);
  }

  if (window.L) {
    initInteractiveOsmMap();
  } else {
    window.addEventListener('load', initInteractiveOsmMap, { once: true });
  }

  async function fetchAndApplyRoute() {
    const origin = els.pickup.value.trim();
    const destination = els.drop.value.trim();
    if ((!origin && !pickupCoords) || (!destination && !dropCoords)) {
      els.routeStatus.className = 'route-status is-error';
      els.routeStatus.textContent = 'Select or pin both Pickup and Drop locations.';
      return;
    }

    els.calcRouteBtn.disabled = true;
    els.routeStatus.className = 'route-status';
    els.routeStatus.textContent = 'Calculating driving route…';

    try {
      const response = await fetch('/api/route', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          origin,
          destination,
          originCoords: pickupCoords,
          destinationCoords: dropCoords,
        }),
      });
      const data = await response.json();
      if (!response.ok) {
        els.routeStatus.className = 'route-status is-error';
        els.routeStatus.textContent = data.error || 'Could not calculate route.';
        return;
      }

      if (data.originCoords) pickupCoords = data.originCoords;
      if (data.destinationCoords) dropCoords = data.destinationCoords;
      latestRouteBand = data.routeBand || null;

      if (data.suggestedZone?.zone === 'rural' && els.zoneRural) {
        els.zoneRural.checked = true;
      } else if (data.suggestedZone?.zone === 'urban' && els.zoneUrban) {
        els.zoneUrban.checked = true;
      }

      els.distance.value = String(data.distanceKm);
      setFieldError(els.distance, els.distanceError, '');
      els.route.value = `${data.originLabel || origin} → ${data.destinationLabel || destination}`;
      if (data.googleMapsUrl) els.openGmapsLink.href = data.googleMapsUrl;
      if (data.osmUrl) els.openOsmLink.href = data.osmUrl;

      const providerLabel =
        data.provider === 'google-routes' ? 'Google Maps Routes' : 'OpenStreetMap + OSRM';
      const bandSuffix =
        latestRouteBand && latestRouteBand.alternativeCount > 1
          ? ` (${latestRouteBand.minDistanceKm}–${latestRouteBand.maxDistanceKm} km across ${latestRouteBand.alternativeCount} routes)`
          : '';
      const trafficSuffix =
        latestRouteBand && latestRouteBand.trafficDelayMinutes > 0
          ? ` • +${latestRouteBand.trafficDelayMinutes} min traffic`
          : '';
      const zoneSuffix = data.suggestedZone?.reason ? ` • ${data.suggestedZone.reason}` : '';
      els.routeStatus.className = 'route-status is-ok';
      els.routeStatus.textContent = `${data.distanceKm} km • ~${data.durationText}${bandSuffix}${trafficSuffix} (${providerLabel})${zoneSuffix}`;

      initInteractiveOsmMap();
      updateMapMarkers(data.encodedPolyline || '');
      render();
    } catch {
      els.routeStatus.className = 'route-status is-error';
      els.routeStatus.textContent = 'Route lookup unavailable. Enter km manually below.';
    } finally {
      els.calcRouteBtn.disabled = false;
    }
  }

  // Uber-style interactive dropdowns for Pickup & Drop
  function setupPlaceAutocomplete(inputEl, dropdownEl, target) {
    let fetchTimer = null;
    let items = [];
    let highlightedIndex = -1;

    function closeDropdown() {
      dropdownEl.hidden = true;
      inputEl.setAttribute('aria-expanded', 'false');
      highlightedIndex = -1;
    }

    function selectItem(item) {
      inputEl.value = item.label;
      const coords =
        Number.isFinite(item.lat) && Number.isFinite(item.lng)
          ? { lat: item.lat, lng: item.lng }
          : null;
      if (target === 'pickup') {
        pickupCoords = coords;
      } else {
        dropCoords = coords;
      }
      closeDropdown();
      initInteractiveOsmMap();
      updateMapMarkers();
      syncExternalMapLinks();

      if (els.pickup.value.trim() && els.drop.value.trim()) {
        fetchAndApplyRoute();
      } else if (target === 'pickup' && !els.drop.value.trim()) {
        els.drop.focus();
      }
    }

    function renderDropdown(list) {
      items = list.slice(0, 6);
      highlightedIndex = -1;
      if (items.length === 0) {
        closeDropdown();
        return;
      }

      dropdownEl.innerHTML = '';
      items.forEach((item, idx) => {
        const li = document.createElement('li');
        li.setAttribute('role', 'option');
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'place-option';
        btn.dataset.index = String(idx);

        const main = document.createElement('span');
        main.className = 'place-option-main';
        main.textContent = item.label;

        const sub = document.createElement('span');
        sub.className = 'place-option-sub';
        sub.textContent = item.secondaryText || 'Pune / Pimpri-Chinchwad';

        btn.append(main, sub);
        btn.addEventListener('mousedown', (e) => {
          e.preventDefault();
          selectItem(item);
        });
        li.appendChild(btn);
        dropdownEl.appendChild(li);
      });

      dropdownEl.hidden = false;
      inputEl.setAttribute('aria-expanded', 'true');
    }

    function filterLocal(q) {
      const clean = q.trim().toLowerCase();
      if (!clean) return DEFAULT_PUNE_SUGGESTIONS.slice(0, 6);
      return DEFAULT_PUNE_SUGGESTIONS.filter(
        (p) =>
          p.label.toLowerCase().includes(clean) || p.secondaryText.toLowerCase().includes(clean),
      ).slice(0, 6);
    }

    inputEl.addEventListener('focus', () => {
      const local = filterLocal(inputEl.value);
      renderDropdown(local);
    });

    inputEl.addEventListener('input', () => {
      if (target === 'pickup') pickupCoords = null;
      else dropCoords = null;
      syncExternalMapLinks();

      const q = inputEl.value.trim();
      renderDropdown(filterLocal(q));

      clearTimeout(fetchTimer);
      if (q.length < 2) return;

      fetchTimer = setTimeout(async () => {
        try {
          const res = await fetch(`/api/places?q=${encodeURIComponent(q)}`);
          if (!res.ok) return;
          const data = await res.json();
          if (
            Array.isArray(data.suggestions) &&
            data.suggestions.length > 0 &&
            document.activeElement === inputEl
          ) {
            renderDropdown(data.suggestions);
          }
        } catch {
          // Keep local Pune suggestions
        }
      }, 240);
    });

    inputEl.addEventListener('keydown', (e) => {
      if (dropdownEl.hidden || items.length === 0) return;
      const optionBtns = dropdownEl.querySelectorAll('.place-option');
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        highlightedIndex = (highlightedIndex + 1) % items.length;
        optionBtns.forEach((b, i) => b.classList.toggle('is-highlighted', i === highlightedIndex));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        highlightedIndex = (highlightedIndex - 1 + items.length) % items.length;
        optionBtns.forEach((b, i) => b.classList.toggle('is-highlighted', i === highlightedIndex));
      } else if (e.key === 'Enter' && highlightedIndex >= 0) {
        e.preventDefault();
        selectItem(items[highlightedIndex]);
      } else if (e.key === 'Escape') {
        closeDropdown();
      }
    });

    inputEl.addEventListener('blur', () => {
      setTimeout(closeDropdown, 140);
    });
  }

  setupPlaceAutocomplete(els.pickup, els.pickupDropdown, 'pickup');
  setupPlaceAutocomplete(els.drop, els.dropDropdown, 'drop');

  els.pinModePickupBtn.addEventListener('click', () => setPinMode('pickup'));
  els.pinModeDropBtn.addEventListener('click', () => setPinMode('drop'));

  els.swapRouteBtn.addEventListener('click', () => {
    const prevPickup = els.pickup.value;
    const prevPickupCoords = pickupCoords;
    els.pickup.value = els.drop.value;
    els.drop.value = prevPickup;
    pickupCoords = dropCoords;
    dropCoords = prevPickupCoords;
    syncExternalMapLinks();
    updateMapMarkers();
    if (els.pickup.value.trim() && els.drop.value.trim()) {
      fetchAndApplyRoute();
    }
  });

  els.calcRouteBtn.addEventListener('click', fetchAndApplyRoute);

  els.routePresetBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const originLabel = btn.dataset.origin || '';
      const destLabel = btn.dataset.dest || '';
      const originHub = DEFAULT_PUNE_SUGGESTIONS.find((p) => p.label === originLabel);
      const destHub = DEFAULT_PUNE_SUGGESTIONS.find((p) => p.label === destLabel);
      pickupCoords = originHub ? { lat: originHub.lat, lng: originHub.lng } : null;
      dropCoords = destHub ? { lat: destHub.lat, lng: destHub.lng } : null;
      els.pickup.value = originLabel;
      els.drop.value = destLabel;
      syncExternalMapLinks();
      fetchAndApplyRoute();
    });
  });

  els.useGpsBtn.addEventListener('click', () => {
    if (!navigator.geolocation) {
      els.routeStatus.className = 'route-status is-error';
      els.routeStatus.textContent = 'Geolocation is not supported in this browser.';
      return;
    }
    els.routeStatus.className = 'route-status';
    els.routeStatus.textContent = 'Getting current GPS coordinates…';
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        initInteractiveOsmMap();
        handlePinPlacement('pickup', pos.coords.latitude, pos.coords.longitude, {
          autoSwitchMode: true,
        });
      },
      () => {
        els.routeStatus.className = 'route-status is-error';
        els.routeStatus.textContent = 'Location permission denied. Search or tap the map instead.';
      },
      { enableHighAccuracy: true, timeout: 8000 },
    );
  });

  syncExternalMapLinks();

  els.presetDemoBtn.addEventListener('click', () => {
    applyPreset({
      distance: '6.2',
      asked: '170',
      hour: 14,
      minute: 30,
      zone: 'urban',
      bags: 0,
      meter: '',
    });
  });

  els.presetNightBtn.addEventListener('click', () => {
    applyPreset({
      distance: '6.2',
      asked: '155',
      hour: 1,
      minute: 30,
      zone: 'urban',
      bags: 0,
      meter: '',
    });
  });

  els.presetOldMeterBtn.addEventListener('click', () => {
    applyPreset({
      distance: '6.2',
      asked: '124',
      hour: 14,
      minute: 30,
      zone: 'urban',
      bags: 0,
      meter: '98',
    });
  });

  els.clearFormBtn.addEventListener('click', () => {
    els.distance.value = '';
    els.asked.value = '';
    if (els.cabUpfront) els.cabUpfront.value = '';
    if (els.cabAcCheckbox) els.cabAcCheckbox.checked = false;
    if (els.cabOffappCheckbox) els.cabOffappCheckbox.checked = false;
    els.datetime.value = formatDateTimeLocal(new Date());
    els.zoneUrban.checked = true;
    els.bags.value = '0';
    els.meter.value = '';
    els.vehicle.value = '';
    els.route.value = '';
    els.pickup.value = '';
    els.drop.value = '';
    pickupCoords = null;
    dropCoords = null;
    latestRouteBand = null;
    setPinMode('pickup');
    updateMapMarkers();
    els.routeStatus.textContent =
      'Search a location above or tap the map to drop Pickup & Drop pins (drag pins to adjust).';
    els.routeStatus.className = 'route-status';
    syncExternalMapLinks();
    setFieldError(els.distance, els.distanceError, '');
    setFieldError(els.asked, els.askedError, '');
    setFieldError(els.meter, els.meterError, '');
    setFieldError(els.cabUpfront, els.cabUpfrontError, '');
    if (els.agentFindingsCard) els.agentFindingsCard.hidden = true;
    if (els.agentErrorBanner) els.agentErrorBanner.hidden = true;
    complaintEditedManually = false;
    els.resetComplaintBtn.hidden = true;
    render();
    els.distance.focus();
  });

  els.complaintText.addEventListener('input', () => {
    complaintEditedManually = true;
    els.resetComplaintBtn.hidden = false;
    const whatsappBase = `https://wa.me/${tariffConfig.rto?.whatsappNumber || '918275330101'}?text=`;
    els.whatsappLink.href = whatsappEditedUrl(whatsappBase, els.complaintText.value);
  });

  els.resetComplaintBtn.addEventListener('click', () => {
    complaintEditedManually = false;
    els.resetComplaintBtn.hidden = true;
    render();
  });

  els.copyComplaintBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(els.complaintText.value);
      els.copyStatus.textContent = 'Copied to clipboard!';
      setTimeout(() => {
        els.copyStatus.textContent = '';
      }, 3000);
    } catch {
      els.complaintText.select();
      els.copyStatus.textContent = 'Selected text — press Ctrl/Cmd+C to copy.';
    }
  });

  // Meter photo OCR flow (click/camera + drag-and-drop)
  function resetPhotoUi() {
    els.photoInput.value = '';
    els.ocrPreviewCard.hidden = true;
    els.ocrPreviewImg.removeAttribute('src');
    els.clearPhotoBtn.hidden = true;
    els.ocrLoading.hidden = true;
    els.ocrResult.hidden = true;
    els.ocrError.hidden = true;
  }

  async function processMeterFile(file) {
    if (!file) return;

    els.ocrPreviewCard.hidden = false;
    els.clearPhotoBtn.hidden = false;
    els.ocrLoading.hidden = false;
    els.ocrResult.hidden = true;
    els.ocrError.hidden = true;

    try {
      const prepared = await prepareImageForUpload(file);
      els.ocrPreviewImg.src = prepared.previewUrl;

      const response = await fetch('/api/ocr-meter', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          imageBase64: prepared.base64,
          mimeType: prepared.mimeType,
        }),
      });

      const data = await response.json();
      els.ocrLoading.hidden = true;

      if (!response.ok) {
        els.ocrError.textContent =
          data.error || 'Could not scan meter photo. Please type the fare manually.';
        els.ocrError.hidden = false;
        return;
      }

      els.ocrResult.hidden = false;
      const conf = ['high', 'medium', 'low'].includes(data.confidence) ? data.confidence : 'low';
      els.ocrConfidencePill.className = `confidence-pill confidence-${conf}`;
      els.ocrConfidencePill.textContent = `${conf} confidence`;

      if (typeof data.fare === 'number') {
        els.ocrResultHeading.textContent = `Detected meter fare: ₹${data.fare}`;
        els.meter.value = String(data.fare);
        setFieldError(els.meter, els.meterError, '');
        render();
      } else {
        els.ocrResultHeading.textContent = 'Unreadable meter photo';
      }
      els.ocrResultNote.textContent = data.note || '';
    } catch (err) {
      els.ocrLoading.hidden = true;
      els.ocrError.textContent =
        err.message || 'Meter scan failed. Please enter the meter fare manually.';
      els.ocrError.hidden = false;
    }
  }

  els.clearPhotoBtn.addEventListener('click', resetPhotoUi);

  els.trySampleMeterBtn?.addEventListener('click', async () => {
    try {
      const healthRes = await fetch('/api/health');
      const health = healthRes.ok ? await healthRes.json() : { ocrConfigured: false };
      if (health.ocrConfigured) {
        const imgRes = await fetch('/images/digital-meter-sample.jpg');
        const blob = await imgRes.blob();
        const file = new File([blob], 'digital-meter-sample.jpg', { type: 'image/jpeg' });
        await processMeterFile(file);
        return;
      }
    } catch {
      // Fallback cleanly to visual sample preview when OCR key isn't configured
    }

    els.ocrPreviewCard.hidden = false;
    els.clearPhotoBtn.hidden = false;
    els.ocrLoading.hidden = true;
    els.ocrError.hidden = true;
    els.ocrResult.hidden = false;
    els.ocrPreviewImg.src = '/images/digital-meter-sample.jpg';
    els.ocrConfidencePill.className = 'confidence-pill confidence-high';
    els.ocrConfidencePill.textContent = 'sample';
    els.ocrResultHeading.textContent = 'Sample meter photo: ₹124';
    els.ocrResultNote.textContent =
      'Red LED meter reads 124.00 (matches 6.2 km tariff). Upload your own photo for Gemini OCR.';
    els.meter.value = '124';
    setFieldError(els.meter, els.meterError, '');
    render();
  });

  els.photoInput.addEventListener('change', () => {
    const file = els.photoInput.files?.[0];
    if (file) processMeterFile(file);
  });

  ['dragenter', 'dragover'].forEach((evt) => {
    els.ocrDropzone.addEventListener(evt, (e) => {
      e.preventDefault();
      els.ocrDropzone.classList.add('is-dragover');
    });
  });

  ['dragleave', 'drop'].forEach((evt) => {
    els.ocrDropzone.addEventListener(evt, (e) => {
      e.preventDefault();
      els.ocrDropzone.classList.remove('is-dragover');
    });
  });

  els.ocrDropzone.addEventListener('drop', (e) => {
    const file = e.dataTransfer?.files?.[0];
    if (file && file.type.startsWith('image/')) {
      processMeterFile(file);
    }
  });

  // Vehicle Number Plate OCR flow (`POST /api/ocr-plate`)
  function resetPlateUi() {
    if (!els.platePhotoInput) return;
    els.platePhotoInput.value = '';
    els.platePreviewCard.hidden = true;
    els.platePreviewImg.removeAttribute('src');
    els.clearPlateBtn.hidden = true;
    els.plateOcrLoading.hidden = true;
    els.plateOcrResult.hidden = true;
    els.plateOcrError.hidden = true;
    if (els.plateRtoBadge) els.plateRtoBadge.hidden = true;
  }

  async function processPlateFile(file) {
    if (!file || !els.platePreviewCard) return;

    els.platePreviewCard.hidden = false;
    els.clearPlateBtn.hidden = false;
    els.plateOcrLoading.hidden = false;
    els.plateOcrResult.hidden = true;
    els.plateOcrError.hidden = true;

    try {
      const prepared = await prepareImageForUpload(file);
      els.platePreviewImg.src = prepared.previewUrl;

      const response = await fetch('/api/ocr-plate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          imageBase64: prepared.base64,
          mimeType: prepared.mimeType,
        }),
      });

      const data = await response.json();
      els.plateOcrLoading.hidden = true;

      if (!response.ok) {
        els.plateOcrError.textContent =
          data.error || 'Could not scan number plate photo. Please type the vehicle number manually.';
        els.plateOcrError.hidden = false;
        return;
      }

      els.plateOcrResult.hidden = false;
      const conf = ['high', 'medium', 'low'].includes(data.confidence) ? data.confidence : 'low';
      els.plateConfidencePill.className = `confidence-pill confidence-${conf}`;
      els.plateConfidencePill.textContent = `${conf} confidence`;

      if (typeof data.plate === 'string' && data.plate.length > 0) {
        els.plateOcrHeading.textContent = `Detected plate: ${data.plate}`;
        els.vehicle.value = data.plate;
        if (els.plateRtoBadge && data.rtoCode) {
          els.plateRtoBadge.textContent = data.isPuneRegion
            ? `${data.rtoCode} • Pune/PCMC`
            : data.rtoCode;
          els.plateRtoBadge.hidden = false;
        }
        render();
      } else {
        els.plateOcrHeading.textContent = 'Unreadable number plate';
        if (els.plateRtoBadge) els.plateRtoBadge.hidden = true;
      }
      els.plateOcrNote.textContent = data.note || '';
    } catch (err) {
      els.plateOcrLoading.hidden = true;
      els.plateOcrError.textContent =
        err.message || 'Plate scan failed. Please enter the vehicle number manually.';
      els.plateOcrError.hidden = false;
    }
  }

  els.clearPlateBtn?.addEventListener('click', resetPlateUi);
  els.platePhotoInput?.addEventListener('change', () => {
    const file = els.platePhotoInput.files?.[0];
    if (file) processPlateFile(file);
  });

  if (els.plateDropzone) {
    ['dragenter', 'dragover'].forEach((evt) => {
      els.plateDropzone.addEventListener(evt, (e) => {
        e.preventDefault();
        els.plateDropzone.classList.add('is-dragover');
      });
    });

    ['dragleave', 'drop'].forEach((evt) => {
      els.plateDropzone.addEventListener(evt, (e) => {
        e.preventDefault();
        els.plateDropzone.classList.remove('is-dragover');
      });
    });

    els.plateDropzone.addEventListener('drop', (e) => {
      const file = e.dataTransfer?.files?.[0];
      if (file && file.type.startsWith('image/')) {
        processPlateFile(file);
      }
    });
  }

  // Apply initial language & render
  setLanguage(currentLang);
}

init();
