import {
  DEFAULT_TARIFF_CONFIG,
  buildComplaint,
  evaluateRide,
} from './tariff-engine.js';

const VERDICT_ICONS = {
  green: `<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/></svg>`,
  amber: `<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>`,
  red: `<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polygon points="7.86 2 16.14 2 22 7.86 22 16.14 16.14 22 7.86 22 2 16.14 2 7.86 7.86 2"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/></svg>`,
};

const METER_STATUS_LABELS = {
  not_provided: 'Not entered',
  unrecalibrated: 'Unrecalibrated',
  flagged: 'Flagged',
  aligned: 'Aligned',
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

const DEFAULT_PUNE_SUGGESTIONS = [
  'Pune Railway Station',
  'Shivajinagar Metro Station',
  'Swargate Bus Stand',
  'Hinjewadi Phase 1',
  'Hinjewadi Phase 2',
  'Hinjewadi Phase 3',
  'Hadapsar Gadital',
  'Magarpatta City',
  'Kharadi EON IT Park',
  'Viman Nagar',
  'Pune Airport (Lohegaon)',
  'Kothrud Stand',
  'Wakad Chowk',
  'Baner Road',
  'Katraj Chowk',
  'PCMC Bhosari',
];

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
 * Resize an uploaded meter image client-side (max 1600px on longest side)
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
    meta.content = value || 'light dark';
  };

  toggleBtn.addEventListener('click', () => {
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

    exampleBannerDesc: document.getElementById('example-banner-desc'),
    loadHinjewadiBtn: document.getElementById('load-hinjewadi-btn'),
    presetDemoBtn: document.getElementById('preset-demo-btn'),
    presetNightBtn: document.getElementById('preset-night-btn'),
    presetOldMeterBtn: document.getElementById('preset-old-meter-btn'),
    clearFormBtn: document.getElementById('clear-form-btn'),

    pickup: document.getElementById('pickup-input'),
    drop: document.getElementById('drop-input'),
    placesDatalist: document.getElementById('pune-places-list'),
    useGpsBtn: document.getElementById('use-gps-btn'),
    swapRouteBtn: document.getElementById('swap-route-btn'),
    calcRouteBtn: document.getElementById('calc-route-btn'),
    routeStatus: document.getElementById('route-status'),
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

    zoneNightBadge: document.getElementById('zone-night-badge'),
    verdictBanner: document.getElementById('verdict-banner'),
    verdictIcon: document.getElementById('verdict-icon'),
    verdictStatus: document.getElementById('verdict-status'),
    verdictSummary: document.getElementById('verdict-summary'),
    figTariff: document.getElementById('fig-tariff'),
    figFair: document.getElementById('fig-fair'),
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
    fairKmInline: document.getElementById('fair-km-inline'),
    fareBreakdown: document.getElementById('fare-breakdown'),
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

  // Pre-load the verified example values on first load
  els.datetime.value = getTodayAtTimeLocal(14, 30);

  let complaintEditedManually = false;

  function setFieldError(inputEl, errorEl, message) {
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

    const isDemo = d === '6.2' && a === '170' && m === '' && els.zoneUrban.checked && !isNight;
    const isNightPreset = d === '6.2' && a === '155' && m === '' && els.zoneUrban.checked && isNight;
    const isOldMeterPreset = d === '6.2' && a === '124' && m === '98' && els.zoneUrban.checked && !isNight;

    els.presetDemoBtn.classList.toggle('is-active', isDemo);
    els.presetNightBtn.classList.toggle('is-active', isNightPreset);
    els.presetOldMeterBtn.classList.toggle('is-active', isOldMeterPreset);

    if (isDemo) {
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

  function render() {
    syncPresetButtons();

    const dRaw = els.distance.value.trim();
    const aRaw = els.asked.value.trim();
    const mRaw = els.meter.value.trim();

    const dNum = dRaw ? Number(dRaw) : NaN;
    const aNum = aRaw ? Number(aRaw) : NaN;
    const mNum = mRaw ? Number(mRaw) : null;

    const validDistance = Number.isFinite(dNum) && dNum > 0;
    const validAsked = Number.isFinite(aNum) && aNum >= 0;
    const validDateTime = Boolean(els.datetime.value);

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
      els.meterCheckCard.className = 'meter-check-card status-not_provided';
      els.meterStatusBadge.textContent = METER_STATUS_LABELS.not_provided;
      els.meterCheckStatus.textContent =
        'Enter ride details to evaluate meter calibration.';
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
    els.verdictStatus.textContent = evaluation.verdictLabel.toUpperCase();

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
    els.fairKmInline.textContent = evaluation.fairDistanceKm.toFixed(2).replace(/\.?0+$/, '');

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

    els.meterCheckCard.className = `meter-check-card status-${evaluation.meter.status}`;
    els.meterStatusBadge.textContent =
      METER_STATUS_LABELS[evaluation.meter.status] || 'Checked';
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

    const { message } = buildComplaint(
      {
        evaluation,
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

  // Validation timing: blur checks, input clears errors
  els.distance.addEventListener('blur', () => {
    validateNumericField(els.distance, els.distanceError, {
      required: true,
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
    els.pickup.value = 'Hinjewadi Phase 1';
    els.drop.value = 'Hadapsar Gadital';
    syncGoogleMapsLink();
    fetchAndApplyRoute();
    document.getElementById('ride-tester')?.scrollIntoView({ behavior: 'smooth' });
  });

  // Google Maps / Pune Route Finder
  let leafletMap = null;
  let routeLayerGroup = null;
  let gpsOriginCoords = null;
  let placeFetchTimer = null;

  function populatePlaceSuggestions(items) {
    const unique = [];
    const seen = new Set();
    for (const item of items) {
      const text = typeof item === 'string' ? item : item.label;
      if (text && !seen.has(text.toLowerCase())) {
        seen.add(text.toLowerCase());
        unique.push(typeof item === 'string' ? { label: item, secondaryText: '' } : item);
      }
    }
    els.placesDatalist.innerHTML = unique
      .map((item) =>
        item.secondaryText
          ? `<option value="${item.label.replace(/"/g, '&quot;')}">${item.secondaryText}</option>`
          : `<option value="${item.label.replace(/"/g, '&quot;')}"></option>`,
      )
      .join('');
  }

  populatePlaceSuggestions(DEFAULT_PUNE_SUGGESTIONS);

  function syncGoogleMapsLink() {
    const origin = els.pickup.value.trim() || 'Pune Railway Station';
    const dest = els.drop.value.trim() || 'Hinjewadi Phase 1';
    els.openGmapsLink.href = buildGoogleMapsLink(origin, dest);
  }

  function renderLeafletRouteMap(routeData) {
    if (!window.L || !els.routeMapEl) return;
    const points = decodePolyline(routeData.encodedPolyline || '');
    const hasCoords =
      points.length > 0 || (routeData.originCoords && routeData.destinationCoords);
    if (!hasCoords) return;

    els.routeMapWrap.hidden = false;
    if (!leafletMap) {
      leafletMap = window.L.map(els.routeMapEl, { zoomControl: true });
      window.L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 19,
        attribution: '&copy; OpenStreetMap contributors',
      }).addTo(leafletMap);
      routeLayerGroup = window.L.layerGroup().addTo(leafletMap);
    }

    routeLayerGroup.clearLayers();
    let bounds;

    if (points.length > 1) {
      const polyline = window.L.polyline(points, {
        color: '#d97706',
        weight: 5,
        opacity: 0.9,
      }).addTo(routeLayerGroup);
      bounds = polyline.getBounds();
    }

    if (routeData.originCoords) {
      const originPopup = document.createElement('span');
      originPopup.textContent = `Pickup: ${routeData.originLabel || 'Start'}`;
      window.L.circleMarker([routeData.originCoords.lat, routeData.originCoords.lng], {
        radius: 7,
        color: '#14532d',
        fillColor: '#22c55e',
        fillOpacity: 1,
        weight: 2,
      })
        .bindPopup(originPopup)
        .addTo(routeLayerGroup);
    }

    if (routeData.destinationCoords) {
      const destPopup = document.createElement('span');
      destPopup.textContent = `Drop: ${routeData.destinationLabel || 'End'}`;
      window.L.circleMarker([routeData.destinationCoords.lat, routeData.destinationCoords.lng], {
        radius: 7,
        color: '#7f1d1d',
        fillColor: '#ef4444',
        fillOpacity: 1,
        weight: 2,
      })
        .bindPopup(destPopup)
        .addTo(routeLayerGroup);
    }

    if (bounds) {
      leafletMap.fitBounds(bounds, { padding: [24, 24] });
    } else if (routeData.originCoords && routeData.destinationCoords) {
      leafletMap.fitBounds(
        [
          [routeData.originCoords.lat, routeData.originCoords.lng],
          [routeData.destinationCoords.lat, routeData.destinationCoords.lng],
        ],
        { padding: [24, 24] },
      );
    }
    setTimeout(() => leafletMap?.invalidateSize(), 60);
  }

  async function fetchAndApplyRoute() {
    const origin = els.pickup.value.trim();
    const destination = els.drop.value.trim();
    if (!origin || !destination) {
      els.routeStatus.className = 'route-status is-error';
      els.routeStatus.textContent = 'Enter both pickup and drop locations.';
      return;
    }

    els.calcRouteBtn.disabled = true;
    els.routeStatus.className = 'route-status';
    els.routeStatus.textContent = 'Fetching route distance…';

    try {
      const response = await fetch('/api/route', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          origin,
          destination,
          originCoords: gpsOriginCoords,
        }),
      });
      const data = await response.json();
      if (!response.ok) {
        els.routeStatus.className = 'route-status is-error';
        els.routeStatus.textContent = data.error || 'Could not calculate route.';
        return;
      }

      els.distance.value = String(data.distanceKm);
      setFieldError(els.distance, els.distanceError, '');
      els.route.value = `${data.originLabel || origin} → ${data.destinationLabel || destination}`;
      if (data.googleMapsUrl) {
        els.openGmapsLink.href = data.googleMapsUrl;
      }

      const providerLabel =
        data.provider === 'google-routes' ? 'Google Maps Routes' : 'OpenStreetMap Routing';
      els.routeStatus.className = 'route-status is-ok';
      els.routeStatus.textContent = `${data.distanceKm} km • ~${data.durationText} (${providerLabel})`;

      renderLeafletRouteMap(data);
      render();
    } catch {
      els.routeStatus.className = 'route-status is-error';
      els.routeStatus.textContent = 'Route lookup unavailable. Enter km manually below.';
    } finally {
      els.calcRouteBtn.disabled = false;
    }
  }

  function schedulePlaceLookup(query) {
    clearTimeout(placeFetchTimer);
    if (!query || query.trim().length < 2) {
      populatePlaceSuggestions(DEFAULT_PUNE_SUGGESTIONS);
      return;
    }
    placeFetchTimer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/places?q=${encodeURIComponent(query.trim())}`);
        if (!res.ok) return;
        const data = await res.json();
        if (Array.isArray(data.suggestions) && data.suggestions.length > 0) {
          populatePlaceSuggestions(data.suggestions);
        }
      } catch {
        // Keep local Pune suggestions
      }
    }, 260);
  }

  els.pickup.addEventListener('input', () => {
    gpsOriginCoords = null;
    syncGoogleMapsLink();
    schedulePlaceLookup(els.pickup.value);
  });

  els.drop.addEventListener('input', () => {
    syncGoogleMapsLink();
    schedulePlaceLookup(els.drop.value);
  });

  els.swapRouteBtn.addEventListener('click', () => {
    const prevPickup = els.pickup.value;
    els.pickup.value = els.drop.value;
    els.drop.value = prevPickup;
    gpsOriginCoords = null;
    syncGoogleMapsLink();
    if (els.pickup.value.trim() && els.drop.value.trim()) {
      fetchAndApplyRoute();
    }
  });

  els.calcRouteBtn.addEventListener('click', fetchAndApplyRoute);

  els.routePresetBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      els.pickup.value = btn.dataset.origin || '';
      els.drop.value = btn.dataset.dest || '';
      gpsOriginCoords = null;
      syncGoogleMapsLink();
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
        const lat = Number(pos.coords.latitude.toFixed(5));
        const lng = Number(pos.coords.longitude.toFixed(5));
        gpsOriginCoords = { lat, lng };
        els.pickup.value = `${lat}, ${lng}`;
        syncGoogleMapsLink();
        els.routeStatus.className = 'route-status is-ok';
        els.routeStatus.textContent = 'GPS pickup set. Enter drop location and click Get route distance.';
        if (els.drop.value.trim()) {
          fetchAndApplyRoute();
        }
      },
      () => {
        els.routeStatus.className = 'route-status is-error';
        els.routeStatus.textContent = 'Location permission denied. Type your pickup area instead.';
      },
      { enableHighAccuracy: true, timeout: 8000 },
    );
  });

  syncGoogleMapsLink();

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
    els.datetime.value = formatDateTimeLocal(new Date());
    els.zoneUrban.checked = true;
    els.bags.value = '0';
    els.meter.value = '';
    els.vehicle.value = '';
    els.route.value = '';
    els.pickup.value = '';
    els.drop.value = '';
    gpsOriginCoords = null;
    els.routeStatus.textContent = '';
    els.routeStatus.className = 'route-status';
    els.routeMapWrap.hidden = true;
    syncGoogleMapsLink();
    setFieldError(els.distance, els.distanceError, '');
    setFieldError(els.asked, els.askedError, '');
    setFieldError(els.meter, els.meterError, '');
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

  render();
}

init();
