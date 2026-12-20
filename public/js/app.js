/**
 * @file public/js/app.js
 * @description State-driven 8-screen consumer mobile & split-desktop application controller
 * for MeterCheck (Pune & PCMC Auto-Rickshaw & Cab Fare Verification).
 *
 * Principles:
 *  - Deterministic fare calculations (`tariff-engine.js` & `journey-state.js`)
 *  - Interactive Google Maps JS primary view with seamless Leaflet light fallback (`map-view.js`)
 *  - Real WebAudio 12-bar waveform & 10-state voice controller (`voice-client.js`)
 *  - English, Hindi, and Marathi localization (`i18n.js`)
 *  - Opt-in user-isolated persistence (`/api/storage`) + offline-ready Service Worker (`/sw.js`)
 */

import { DEFAULT_TARIFF_CONFIG, evaluateRide } from './tariff-engine.js';
import { resolvePuneRtoJurisdiction } from './pune-on-ground.js';
import { buildEvidenceCardModel, shareOrDownloadEvidenceCard } from './pwa-mobile.js';
import { fareSummary } from './fare-summary.js';
import { createMapView } from './map-view.js';
import * as I18nModule from './i18n.js';
import * as VoiceModule from './voice-client.js';
import * as JourneyModule from './journey-state.js';

const STORAGE_KEYS = Object.freeze({
  profile: 'mc_user_profile_v2',
  journeys: 'mc_saved_journeys_v2',
  complaints: 'mc_saved_complaints_v2',
  recentPlaces: 'mc_recent_places_v2',
  splashShown: 'mc_splash_shown_v2',
});

const PUNE_POPULAR_HUBS = Object.freeze([
  { label: 'Pune Railway Station', secondaryText: 'Agarkar Nagar, Pune', lat: 18.5289, lng: 73.8744 },
  { label: 'Shivajinagar Metro Station', secondaryText: 'Shivajinagar, Pune', lat: 18.5314, lng: 73.8446 },
  { label: 'Swargate Bus Stand', secondaryText: 'Swargate, Pune', lat: 18.5018, lng: 73.8636 },
  { label: 'Kothrud Stand', secondaryText: 'Paud Road, Kothrud, Pune', lat: 18.5074, lng: 73.8077 },
  { label: 'Hinjewadi Phase 1', secondaryText: 'Rajiv Gandhi Infotech Park, Pune', lat: 18.5913, lng: 73.7389 },
  { label: 'Pune Airport (Lohegaon)', secondaryText: 'Lohegaon, Pune', lat: 18.5821, lng: 73.9197 },
  { label: 'Viman Nagar', secondaryText: 'Nagar Road, Pune', lat: 18.5679, lng: 73.9143 },
  { label: 'Hadapsar Gadital', secondaryText: 'Hadapsar, Pune', lat: 18.5089, lng: 73.9259 },
  { label: 'Wakad Chowk', secondaryText: 'Wakad, Pimpri-Chinchwad', lat: 18.5987, lng: 73.7604 },
  { label: 'Baner Road', secondaryText: 'Baner, Pune', lat: 18.559, lng: 73.7868 },
]);

const DEMO_JOURNEY_PRESET = Object.freeze({
  pickup: 'Swargate Bus Stand',
  destination: 'Kothrud Stand',
  pickupCoords: { lat: 18.5018, lng: 73.8636 },
  destinationCoords: { lat: 18.5074, lng: 73.8077 },
});

const OUTCOME_TONE_CLASS = Object.freeze({
  consistent: 'outcome-success',
  additional_info_required: 'outcome-warning',
  recalibration_issue: 'outcome-warning',
  exceeds_meter: 'outcome-error',
  fare_discrepancy: 'outcome-error',
  insufficient_evidence: 'outcome-warning',
});

const VOICE_STATE_FALLBACK_LABELS = Object.freeze({
  idle: 'Idle',
  requesting_permission: 'Requesting microphone permission',
  connecting: 'Connecting',
  listening: 'Listening',
  processing: 'Processing',
  speaking: 'Speaking',
  waiting_confirmation: 'Waiting for confirmation',
  reconnecting: 'Reconnecting',
  error: 'Error',
  ended: 'Ended',
});

// Defensive wrappers around sibling module exports
const normalizeLanguage = (lang) =>
  typeof I18nModule.normalizeLanguage === 'function'
    ? I18nModule.normalizeLanguage(lang)
    : ['en', 'hi', 'mr'].includes(String(lang || '').toLowerCase())
      ? String(lang).toLowerCase()
      : 'en';

const t = (lang, key, fallback = '') =>
  typeof I18nModule.t === 'function' ? I18nModule.t(lang, key, fallback) : fallback;

const applyTranslations = (lang, root) => {
  const fn = I18nModule.applyTranslations || I18nModule.applyTranslationsToDom;
  if (typeof fn === 'function') {
    return fn(lang, root);
  }
  return normalizeLanguage(lang);
};

function computeTimeGreeting(lang, displayName = '') {
  const cleanName = String(displayName || '').trim();
  if (typeof I18nModule.getTimeAwareGreeting === 'function') {
    return I18nModule.getTimeAwareGreeting(lang, new Date(), cleanName);
  }
  const hour = new Date().getHours();
  const baseKey =
    hour >= 5 && hour < 12
      ? 'greeting.morning'
      : hour >= 12 && hour < 17
        ? 'greeting.afternoon'
        : 'greeting.evening';
  const baseFallback =
    hour >= 5 && hour < 12
      ? 'Good morning'
      : hour >= 12 && hour < 17
        ? 'Good afternoon'
        : 'Good evening';
  const base = t(lang, baseKey, baseFallback);
  return cleanName ? `${base}, ${cleanName}` : base;
}

function formatLocalDateTimeInput(date = new Date()) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${y}-${m}-${day}T${hh}:${mm}`;
}

function formatReadableDateTime(isoStr, lang = 'en') {
  if (!isoStr) return '—';
  const parsed = new Date(isoStr);
  if (Number.isNaN(parsed.getTime())) return String(isoStr);
  const bcp47 = I18nModule.BCP47_MAP?.[lang] || 'en-IN';
  try {
    return parsed.toLocaleString(bcp47, { dateStyle: 'medium', timeStyle: 'short' });
  } catch {
    return parsed.toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' });
  }
}

function readJsonStorage(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function writeJsonStorage(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota errors in private browsing
  }
}

function parseOptionalNumber(rawValue) {
  if (rawValue === null || rawValue === undefined) return null;
  const trimmed = String(rawValue).replace(/[₹,\s]/g, '').trim();
  if (!trimmed) return null;
  const num = Number(trimmed);
  return Number.isFinite(num) ? num : Number.NaN;
}

/**
 * Resize uploaded meter/plate/screenshot images client-side (max 1600px) so mobile photos stay fast
 * and never exceed 5 MB; images stay strictly in memory and are never persisted.
 */
async function prepareImageForOcr(file) {
  if (
    file.size <= 1.2 * 1024 * 1024 &&
    ['image/jpeg', 'image/png', 'image/webp'].includes(file.type)
  ) {
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('Failed to read selected photo.'));
      reader.readAsDataURL(file);
    });
    const base64 = dataUrl.split(',')[1] || '';
    return { base64, mimeType: file.type, previewUrl: dataUrl };
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Could not decode selected image.'));
      el.src = objectUrl;
    });

    const maxDim = 1600;
    const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
    const width = Math.max(1, Math.round(img.width * scale));
    const height = Math.max(1, Math.round(img.height * scale));

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0, width, height);

    const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
    const base64 = dataUrl.split(',')[1] || '';
    return { base64, mimeType: 'image/jpeg', previewUrl: dataUrl };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

function createFallbackJourneyStore(initial = {}, tariffConfig = DEFAULT_TARIFF_CONFIG) {
  let state = {
    pickup: '',
    destination: '',
    pickupCoords: null,
    destinationCoords: null,
    distanceKm: null,
    durationMinutes: null,
    durationText: '',
    encodedPolyline: '',
    routeBand: null,
    rideDateTime: formatLocalDateTimeInput(),
    vehicleCategory: 'auto',
    municipalZone: 'urban',
    luggageCount: 0,
    meterReading: null,
    amountDemanded: null,
    upfrontAppFare: null,
    additionalCharges: 0,
    acSurchargeDemanded: false,
    vehicleRegistration: '',
    preferredLanguage: 'en',
    evidenceConfidence: { meter: null, plate: null, booking: null },
    expectedFareResult: null,
    investigationResult: null,
    revision: 0,
    ...initial,
  };
  const listeners = new Set();
  const tokens = new Map();
  const history = [];

  const notify = (prev) => {
    for (const fn of listeners) fn({ ...state }, prev);
  };

  return {
    getState: () => ({ ...state }),
    updateJourney(patch = {}) {
      const prev = { ...state };
      history.push(prev);
      if (history.length > 25) history.shift();
      state = { ...state, ...patch, revision: state.revision + 1 };
      if (typeof JourneyModule.calculateExpectedFareForJourney === 'function') {
        state.expectedFareResult = JourneyModule.calculateExpectedFareForJourney(state, tariffConfig);
      }
      notify(prev);
      return { ...state };
    },
    addLuggage(c = 1) {
      return this.updateJourney({ luggageCount: Math.max(0, (state.luggageCount || 0) + c) });
    },
    removeLuggage(c = 1) {
      return this.updateJourney({ luggageCount: Math.max(0, (state.luggageCount || 0) - c) });
    },
    canUndo: () => history.length > 0,
    undo() {
      if (!history.length) return { ...state };
      const prev = state;
      state = { ...history.pop(), revision: prev.revision + 1 };
      notify(prev);
      return { ...state };
    },
    resetJourney({ keepPreferences = true } = {}) {
      const prev = { ...state };
      const lang = state.preferredLanguage;
      state = {
        ...createFallbackJourneyStore({}, tariffConfig).getState(),
        ...(keepPreferences ? { preferredLanguage: lang } : {}),
        revision: prev.revision + 1,
      };
      notify(prev);
      return { ...state };
    },
    nextAsyncToken(ch = 'default') {
      const v = (tokens.get(ch) || 0) + 1;
      tokens.set(ch, v);
      return v;
    },
    isLatestToken(ch = 'default', tok) {
      return tokens.get(ch) === tok;
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}

async function initApp() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  // 1. Register Offline-First Service Worker
  if ('serviceWorker' in navigator) {
    const regSw = () => {
      navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});
    };
    if (document.readyState === 'complete') regSw();
    else window.addEventListener('load', regSw, { once: true });
  }

  // 2. Load Tariff Config (fallback to bundled DEFAULT_TARIFF_CONFIG offline)
  let tariffConfig = DEFAULT_TARIFF_CONFIG;
  try {
    const res = await fetch('/config/tariff.json');
    if (res.ok) {
      tariffConfig = await res.json();
    }
  } catch {
    // Offline fallback uses DEFAULT_TARIFF_CONFIG
  }

  // 3. Load User Profile & Opt-In Saved History
  const storedProfile = readJsonStorage(STORAGE_KEYS.profile, null);
  let profile = {
    uid: storedProfile?.uid || '',
    sessionToken: storedProfile?.sessionToken || '',
    displayName: typeof storedProfile?.displayName === 'string' ? storedProfile.displayName.trim() : '',
    preferredLanguage: normalizeLanguage(storedProfile?.preferredLanguage || 'en'),
    historyOptIn: Boolean(storedProfile?.historyOptIn),
    isGuest: storedProfile?.isGuest !== false,
    onboarded: Boolean(storedProfile?.onboarded),
  };

  let savedJourneys = Array.isArray(readJsonStorage(STORAGE_KEYS.journeys, []))
    ? readJsonStorage(STORAGE_KEYS.journeys, [])
    : [];
  let savedComplaints = Array.isArray(readJsonStorage(STORAGE_KEYS.complaints, []))
    ? readJsonStorage(STORAGE_KEYS.complaints, [])
    : [];
  let recentPlaces = Array.isArray(readJsonStorage(STORAGE_KEYS.recentPlaces, []))
    ? readJsonStorage(STORAGE_KEYS.recentPlaces, [])
    : [];

  function persistLocalProfile() {
    writeJsonStorage(STORAGE_KEYS.profile, profile);
  }

  // 4. Canonical Journey Store
  const journeyStore =
    typeof JourneyModule.createJourneyStore === 'function'
      ? JourneyModule.createJourneyStore(
          {
            preferredLanguage: profile.preferredLanguage,
            rideDateTime: formatLocalDateTimeInput(),
          },
          { tariffConfig },
        )
      : createFallbackJourneyStore(
          {
            preferredLanguage: profile.preferredLanguage,
            rideDateTime: formatLocalDateTimeInput(),
          },
          tariffConfig,
        );

  // 5. Query DOM Elements (1-to-1 matched with public/index.html)
  const els = {
    appShell: document.getElementById('app-shell'),
    mapStage: document.getElementById('map-stage'),
    mapCanvas: document.getElementById('map-canvas'),
    mapPinBanner: document.getElementById('map-pin-banner'),
    mapPinPickupBtn: document.getElementById('map-pin-pickup-btn'),
    mapPinDestBtn: document.getElementById('map-pin-dest-btn'),
    mapPinDoneBtn: document.getElementById('map-pin-done-btn'),

    topbar: document.getElementById('app-topbar'),
    topbarBackBtn: document.getElementById('topbar-back-btn'),
    topbarBrand: document.getElementById('topbar-brand'),
    offlineStatusPill: document.getElementById('offline-status-pill'),
    modeToggleBtns: document.querySelectorAll('.mode'),
    splashLangBtns: document.querySelectorAll('#welcome-splash .language-switch [data-lang]'),
    splashEnterBtn: document.getElementById('enter'),
    splashStartBtn: document.getElementById('start'),
    splashTalkBtn: document.getElementById('talk'),
    splashSpeakBtn: document.getElementById('speak'),
    splashSampleBtn: document.getElementById('sample'),
    splashGoBtns: document.querySelectorAll('[data-go]'),
    langBtnEn: document.getElementById('lang-btn-en'),
    langBtnHi: document.getElementById('lang-btn-hi'),
    langBtnMr: document.getElementById('lang-btn-mr'),

    screens: {
      welcome: document.getElementById('screen-welcome'),
      home: document.getElementById('screen-home'),
      locations: document.getElementById('screen-locations'),
      'route-vehicle': document.getElementById('screen-route-vehicle'),
      'expected-fare': document.getElementById('screen-expected-fare'),
      'verify-fare': document.getElementById('screen-verify-fare'),
      result: document.getElementById('screen-result'),
      complaint: document.getElementById('screen-complaint'),
      activity: document.getElementById('screen-activity'),
      profile: document.getElementById('screen-profile'),
    },

    // Screen 1: Welcome
    welcomeSplash: document.getElementById('welcome-splash'),
    welcomeOnboarding: document.getElementById('welcome-onboarding'),
    onboardingNameInput: document.getElementById('onboarding-name-input'),
    onboardingLangBtns: document.querySelectorAll('.onboarding-lang-btn'),
    onboardingContinueBtn: document.getElementById('onboarding-continue-btn'),
    onboardingGuestBtn: document.getElementById('onboarding-guest-btn'),

    // Screen 2: Home
    homeGreeting: document.getElementById('home-greeting'),
    homeHeadline: document.getElementById('home-headline'),
    homeSearchTrigger: document.getElementById('home-search-trigger'),
    homeResumeCard: document.getElementById('home-resume-card'),
    homeResumeRoute: document.getElementById('home-resume-route'),
    homeResumeBtn: document.getElementById('home-resume-btn'),
    homeVoiceBtn: document.getElementById('home-voice-btn'),
    homeDemoBtn: document.getElementById('home-demo-btn'),
    homeRecentSection: document.getElementById('home-recent-section'),
    homeRecentList: document.getElementById('home-recent-list'),

    // Screen 3: Locations
    pickupInput: document.getElementById('pickup-input'),
    pickupClearBtn: document.getElementById('pickup-clear-btn'),
    destinationInput: document.getElementById('destination-input'),
    destinationClearBtn: document.getElementById('destination-clear-btn'),
    swapLocationsBtn: document.getElementById('swap-locations-btn'),
    useGpsBtn: document.getElementById('use-gps-btn'),
    pinOnMapBtn: document.getElementById('pin-on-map-btn'),
    locationStatusBanner: document.getElementById('location-status-banner'),
    placesListHeading: document.getElementById('places-list-heading'),
    placesSuggestionsList: document.getElementById('places-suggestions-list'),
    confirmLocationsBtn: document.getElementById('confirm-locations-btn'),

    // Screen 4: Route & Vehicle
    rvRouteSummary: document.getElementById('rv-route-summary'),
    rvDistanceVal: document.getElementById('rv-distance-val'),
    rvDurationVal: document.getElementById('rv-duration-val'),
    rvRouteBandNote: document.getElementById('rv-route-band-note'),
    rvEditLocationsBtn: document.getElementById('rv-edit-locations-btn'),
    rvManualDistanceWrap: document.getElementById('rv-manual-distance-wrap'),
    rvManualDistanceInput: document.getElementById('rv-manual-distance-input'),
    vehicleCardAuto: document.getElementById('vehicle-card-auto'),
    vehicleCardCab: document.getElementById('vehicle-card-cab'),
    viewExpectedFareBtn: document.getElementById('view-expected-fare-btn'),

    // Screen 5: Expected Fare
    expectedFareAmount: document.getElementById('expected-fare-amount'),
    efRouteLine: document.getElementById('ef-route-line'),
    efDistanceChip: document.getElementById('ef-distance-chip'),
    efDurationChip: document.getElementById('ef-duration-chip'),
    efVehicleChip: document.getElementById('ef-vehicle-chip'),
    efTariffSource: document.getElementById('ef-tariff-source'),
    efEffectiveDate: document.getElementById('ef-effective-date'),
    fareBreakdownDetails: document.getElementById('fare-breakdown-details'),
    efBreakdownList: document.getElementById('ef-breakdown-list'),
    efDetourNote: document.getElementById('ef-detour-note'),
    conditionDatetimeInput: document.getElementById('condition-datetime-input'),
    conditionNowBtn: document.getElementById('condition-now-btn'),
    autoConditionsGroup: document.getElementById('auto-conditions-group'),
    zoneBtnUrban: document.getElementById('zone-btn-urban'),
    zoneBtnRural: document.getElementById('zone-btn-rural'),
    luggageDecBtn: document.getElementById('luggage-dec-btn'),
    luggageCountVal: document.getElementById('luggage-count-val'),
    luggageIncBtn: document.getElementById('luggage-inc-btn'),
    cabConditionsGroup: document.getElementById('cab-conditions-group'),
    cabUpfrontFareInput: document.getElementById('cab-upfront-fare-input'),
    checkActualFareBtn: document.getElementById('check-actual-fare-btn'),
    editJourneyBtn: document.getElementById('edit-journey-btn'),

    // Screen 6: Fare Verification
    verifyDemandedInput: document.getElementById('verify-demanded-input'),
    verifyDemandedError: document.getElementById('verify-demanded-error'),
    verifyAutoMeterSection: document.getElementById('verify-auto-meter-section'),
    verifyMeterInput: document.getElementById('verify-meter-input'),
    meterPhotoInput: document.getElementById('meter-photo-input'),
    meterScanTriggerBtn: document.getElementById('meter-scan-trigger-btn'),
    meterOcrFeedback: document.getElementById('meter-ocr-feedback'),
    meterOcrThumb: document.getElementById('meter-ocr-thumb'),
    meterOcrConfidence: document.getElementById('meter-ocr-confidence'),
    meterOcrClearBtn: document.getElementById('meter-ocr-clear-btn'),
    meterOcrNote: document.getElementById('meter-ocr-note'),
    verifyCabBookingSection: document.getElementById('verify-cab-booking-section'),
    verifyCabBookedInput: document.getElementById('verify-cab-booked-input'),
    verifyCabBookedError: document.getElementById('verify-cab-booked-error'),
    cabScreenshotInput: document.getElementById('cab-screenshot-input'),
    cabScreenshotBtn: document.getElementById('cab-screenshot-btn'),
    cabOcrFeedback: document.getElementById('cab-ocr-feedback'),
    cabOcrConfidence: document.getElementById('cab-ocr-confidence'),
    cabOcrClearBtn: document.getElementById('cab-ocr-clear-btn'),
    cabOcrNote: document.getElementById('cab-ocr-note'),
    verifyCabAcCheckbox: document.getElementById('verify-cab-ac-checkbox'),
    verifyPlateInput: document.getElementById('verify-plate-input'),
    platePhotoInput: document.getElementById('plate-photo-input'),
    plateScanTriggerBtn: document.getElementById('plate-scan-trigger-btn'),
    plateOcrFeedback: document.getElementById('plate-ocr-feedback'),
    plateOcrThumb: document.getElementById('plate-ocr-thumb'),
    plateOcrConfidence: document.getElementById('plate-ocr-confidence'),
    plateOcrRto: document.getElementById('plate-ocr-rto'),
    plateOcrClearBtn: document.getElementById('plate-ocr-clear-btn'),
    plateOcrNote: document.getElementById('plate-ocr-note'),
    verifyExtraChargesInput: document.getElementById('verify-extra-charges-input'),
    runVerifyFareBtn: document.getElementById('run-verify-fare-btn'),

    // Screen 7: AI Investigation Result
    resultOutcomeBadge: document.getElementById('result-outcome-badge'),
    resultRoute: document.getElementById('result-route'),
    resExpectedFare: document.getElementById('res-expected-fare'),
    resMeterReading: document.getElementById('res-meter-reading'),
    resDemandedFare: document.getElementById('res-demanded-fare'),
    resDifferenceVal: document.getElementById('res-difference-val'),
    resultExplanation: document.getElementById('result-explanation'),
    readResultBtn: document.getElementById('read-result'),
    resultEvidenceList: document.getElementById('result-evidence-list'),
    resultMissingWrap: document.getElementById('result-missing-wrap'),
    resultMissingList: document.getElementById('result-missing-list'),
    resultNextAction: document.getElementById('result-next-action'),
    resultSaveToast: document.getElementById('result-save-toast'),
    actionAskAiBtn: document.getElementById('action-ask-ai-btn'),
    actionPrepareComplaintBtn: document.getElementById('action-prepare-complaint-btn'),
    actionSaveJourneyBtn: document.getElementById('action-save-journey-btn'),

    // Screen 8: RTO Complaint
    complaintStatusPill: document.getElementById('complaint-status-pill'),
    complaintSummaryGrid: document.getElementById('complaint-summary-grid'),
    complaintVehicleInput: document.getElementById('complaint-vehicle-input'),
    complaintResetBtn: document.getElementById('complaint-reset-btn'),
    complaintTextarea: document.getElementById('complaint-textarea'),
    complaintFeedbackMsg: document.getElementById('complaint-feedback-msg'),
    complaintWhatsappLink: document.getElementById('complaint-whatsapp-link'),
    complaintCopyBtn: document.getElementById('complaint-copy-btn'),
    complaintShareCardBtn: document.getElementById('complaint-share-card-btn'),

    // Activity & Profile Tabs
    activityClearAllBtn: document.getElementById('activity-clear-all-btn'),
    activityOptinBanner: document.getElementById('activity-optin-banner'),
    activityEmptyState: document.getElementById('activity-empty-state'),
    activityStartBtn: document.getElementById('activity-start-btn'),
    activityJourneysSection: document.getElementById('activity-journeys-section'),
    activityJourneysList: document.getElementById('activity-journeys-list'),
    activityComplaintsSection: document.getElementById('activity-complaints-section'),
    activityComplaintsList: document.getElementById('activity-complaints-list'),

    profileNameInput: document.getElementById('profile-name-input'),
    profileLangBtns: document.querySelectorAll('.profile-lang-btn'),
    profileOptinCheckbox: document.getElementById('profile-optin-checkbox'),
    profileSaveBtn: document.getElementById('profile-save-btn'),
    profileSaveStatus: document.getElementById('profile-save-status'),
    profileInstallWrap: document.getElementById('profile-install-wrap'),
    profileInstallBtn: document.getElementById('profile-install-btn'),

    // Bottom Navigation
    bottomNav: document.getElementById('bottom-nav'),
    navTabHome: document.getElementById('nav-tab-home'),
    navTabActivity: document.getElementById('nav-tab-activity'),
    navTabProfile: document.getElementById('nav-tab-profile'),

    // Voice Overlay
    voiceOverlay: document.getElementById('voice-overlay'),
    voiceStatePill: document.getElementById('voice-state-pill'),
    voiceCloseBtn: document.getElementById('voice-close-btn'),
    voiceLangBtns: document.querySelectorAll('.voice-lang-btn'),
    voiceBars: document.querySelectorAll('#voice-waveform .voice-bar'),
    voiceUserTranscript: document.getElementById('voice-user-transcript'),
    voiceAssistantReply: document.getElementById('voice-assistant-reply'),
    voiceErrorMsg: document.getElementById('voice-error-msg'),
    voiceExtractedCard: document.getElementById('voice-extracted-card'),
    voiceExtractedSummary: document.getElementById('voice-extracted-summary'),
    voiceMuteBtn: document.getElementById('voice-mute-btn'),
    voiceMuteLabel: document.getElementById('voice-mute-label'),
    voicePrimaryMicBtn: document.getElementById('voice-primary-mic-btn'),
    voicePrimaryMicLabel: document.getElementById('voice-primary-mic-label'),
    voiceStopActionBtn: document.getElementById('voice-stop-action-btn'),
    voiceRetryBtn: document.getElementById('voice-retry-btn'),
    voiceSwitchTextBtn: document.getElementById('voice-switch-text-btn'),
    voiceTextForm: document.getElementById('voice-text-form'),
    voiceTextInput: document.getElementById('voice-text-input'),
    voiceTextSendBtn: document.getElementById('voice-text-send-btn'),
    voiceConfirmJourneyBtn: document.getElementById('voice-confirm-journey-btn'),

    // AI Chat Drawer
    aiChatDrawer: document.getElementById('ai-chat-drawer'),
    aiDrawerUndoBtn: document.getElementById('ai-drawer-undo-btn'),
    aiDrawerCloseBtn: document.getElementById('ai-drawer-close-btn'),
    aiChatMessages: document.getElementById('ai-chat-messages'),
    aiChatForm: document.getElementById('ai-chat-form'),
    aiChatInput: document.getElementById('ai-chat-input'),
    aiChatSendBtn: document.getElementById('ai-chat-send-btn'),

    // Confirmation Dialog
    confirmDialog: document.getElementById('confirm-dialog'),
    confirmDialogTitle: document.getElementById('confirm-dialog-title'),
    confirmDialogBody: document.getElementById('confirm-dialog-body'),
    confirmDialogCancel: document.getElementById('confirm-dialog-cancel'),
    confirmDialogAccept: document.getElementById('confirm-dialog-accept'),
  };

  // =========================================================
  // NAVIGATION & SCREEN STATE
  // =========================================================
  let currentScreen = 'welcome';
  let lastHomeJourneyScreen = 'home';
  let activeLocationField = 'destination';
  let mapPinModeActive = false;
  let complaintManuallyEdited = false;
  let aiSupplementalExplanation = '';
  let pendingConfirmCallback = null;
  let deferredInstallPrompt = null;

  const BACK_TARGETS = Object.freeze({
    locations: 'home',
    'route-vehicle': 'locations',
    'expected-fare': 'route-vehicle',
    'verify-fare': 'expected-fare',
    result: 'verify-fare',
    complaint: 'result',
  });

  // Initialize Interactive Google Maps / Leaflet View
  const mapView = createMapView(els.mapCanvas, {
    onPinChange: async ({ type, lat, lng }) => {
      const coordObj = { lat, lng };
      showLocationStatus(
        type === 'pickup' ? 'Resolving pinned pickup location...' : 'Resolving pinned destination...',
      );

      let resolvedLabel = `${lat.toFixed(4)}, ${lng.toFixed(4)}`;
      try {
        const res = await fetch(
          `/api/reverse?lat=${encodeURIComponent(lat)}&lng=${encodeURIComponent(lng)}`,
        );
        if (res.ok) {
          const data = await res.json();
          if (typeof data.label === 'string' && data.label.trim()) {
            resolvedLabel = data.label.trim();
          }
        }
      } catch {
        // Keep clean rounded coordinate string if offline
      }

      if (type === 'pickup') {
        els.pickupInput.value = resolvedLabel;
        els.pickupClearBtn.hidden = !resolvedLabel;
        journeyStore.updateJourney({
          pickup: resolvedLabel,
          pickupCoords: coordObj,
        });
      } else {
        els.destinationInput.value = resolvedLabel;
        els.destinationClearBtn.hidden = !resolvedLabel;
        journeyStore.updateJourney({
          destination: resolvedLabel,
          destinationCoords: coordObj,
        });
      }

      hideLocationStatus();
      syncMapFromState({ fit: false });

      if (currentScreen !== 'locations') {
        const st = journeyStore.getState();
        if (st.pickup && st.destination) {
          await fetchRouteForCurrentLocations({ navigateOnSuccess: false });
        }
      }
    },
  });

  function syncMapFromState({ fit = false } = {}) {
    const st = journeyStore.getState();
    if (st.encodedPolyline) {
      mapView.setRoute({
        encodedPolyline: st.encodedPolyline,
        pickupCoords: st.pickupCoords,
        destinationCoords: st.destinationCoords,
        pickupLabel: st.pickup,
        destinationLabel: st.destination,
        fit,
      });
    } else {
      mapView.setPins({
        pickupCoords: st.pickupCoords,
        destinationCoords: st.destinationCoords,
        pickupLabel: st.pickup,
        destinationLabel: st.destination,
        fit,
      });
    }
  }

  function updateMobileMapVisibility() {
    const showOnMobile =
      currentScreen === 'route-vehicle' ||
      currentScreen === 'expected-fare' ||
      (currentScreen === 'locations' && mapPinModeActive);
    els.appShell.dataset.mapMobile = showOnMobile ? 'visible' : 'hidden';
    els.mapPinBanner.hidden = !(currentScreen === 'locations' && mapPinModeActive);
    setTimeout(() => mapView.resize(), 60);
  }

  function navigateTo(screenName) {
    if (!els.screens[screenName]) return;
    currentScreen = screenName;
    els.appShell.dataset.activeScreen = screenName;

    if (
      ['home', 'locations', 'route-vehicle', 'expected-fare', 'verify-fare', 'result', 'complaint'].includes(
        screenName,
      )
    ) {
      lastHomeJourneyScreen = screenName;
    }

    for (const [key, sectionEl] of Object.entries(els.screens)) {
      if (sectionEl) sectionEl.hidden = key !== screenName;
    }

    const isWelcome = screenName === 'welcome';
    els.topbar.hidden = isWelcome;
    els.bottomNav.hidden = isWelcome;

    const hasBack = Object.prototype.hasOwnProperty.call(BACK_TARGETS, screenName);
    els.topbarBackBtn.hidden = !hasBack;

    // Sync Bottom Navigation active state
    const activeTab =
      screenName === 'activity' ? 'activity' : screenName === 'profile' ? 'profile' : 'home';
    [
      [els.navTabHome, 'home'],
      [els.navTabActivity, 'activity'],
      [els.navTabProfile, 'profile'],
    ].forEach(([btn, tabKey]) => {
      if (!btn) return;
      const isCurrent = tabKey === activeTab;
      btn.classList.toggle('is-active', isCurrent);
      if (isCurrent) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    });

    if (screenName !== 'locations' && mapPinModeActive) {
      setPinOnMapActive(false);
    }

    updateMobileMapVisibility();
    renderActiveScreen();
    window.scrollTo({ top: 0, behavior: 'auto' });
  }

  // =========================================================
  // STORAGE & SESSION API HELPERS (`/api/storage`)
  // =========================================================
  function storageHeaders() {
    const headers = { 'Content-Type': 'application/json' };
    if (profile.sessionToken) {
      headers.Authorization = `Bearer ${profile.sessionToken}`;
      headers['X-MeterCheck-Session'] = profile.sessionToken;
    }
    return headers;
  }

  async function initRemoteSession({ forceReinit = false } = {}) {
    if (profile.uid && profile.sessionToken && !forceReinit) return true;
    try {
      const res = await fetch('/api/storage', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'session:init',
          displayName: profile.displayName,
          preferredLanguage: profile.preferredLanguage,
          isGuest: !profile.displayName,
          historyOptIn: profile.historyOptIn,
        }),
      });
      if (!res.ok) return false;
      const data = await res.json();
      if (data.uid && data.sessionToken) {
        profile.uid = data.uid;
        profile.sessionToken = data.sessionToken;
        if (data.profile) {
          profile.historyOptIn = Boolean(data.profile.historyOptIn ?? profile.historyOptIn);
        }
        persistLocalProfile();
        return true;
      }
    } catch {
      // Non-blocking offline/local fallback
    }
    return false;
  }

  async function callStorageProtected(requestFn) {
    await initRemoteSession();
    if (!profile.uid || !profile.sessionToken) return null;
    try {
      let res = await requestFn();
      if (res.status === 401 || res.status === 403) {
        const refreshed = await initRemoteSession({ forceReinit: true });
        if (refreshed) {
          res = await requestFn();
        }
      }
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    }
  }

  async function syncFromRemoteStorage() {
    if (!profile.onboarded) return;
    const data = await callStorageProtected(() =>
      fetch(`/api/storage?uid=${encodeURIComponent(profile.uid)}`, {
        method: 'GET',
        headers: storageHeaders(),
      }),
    );
    if (!data) return;
    if (Array.isArray(data.journeys) && data.journeys.length > 0) {
      savedJourneys = data.journeys;
      writeJsonStorage(STORAGE_KEYS.journeys, savedJourneys);
    }
    if (Array.isArray(data.complaints) && data.complaints.length > 0) {
      savedComplaints = data.complaints;
      writeJsonStorage(STORAGE_KEYS.complaints, savedComplaints);
    }
    if (data.profile && typeof data.profile.displayName === 'string' && data.profile.displayName) {
      profile.displayName = data.profile.displayName;
      persistLocalProfile();
    }
    renderActiveScreen();
  }

  async function pushProfileUpdate() {
    persistLocalProfile();
    await callStorageProtected(() =>
      fetch('/api/storage', {
        method: 'POST',
        headers: storageHeaders(),
        body: JSON.stringify({
          action: 'profile:update',
          uid: profile.uid,
          displayName: profile.displayName,
          preferredLanguage: profile.preferredLanguage,
          historyOptIn: profile.historyOptIn,
          isGuest: !profile.displayName,
        }),
      }),
    );
  }

  // =========================================================
  // LANGUAGE & INTERNATIONALIZATION
  // =========================================================
  function setPreferredLanguage(nextLang, { persist = true } = {}) {
    const normalized = normalizeLanguage(nextLang);
    profile.preferredLanguage = normalized;
    journeyStore.updateJourney({ preferredLanguage: normalized });

    // Header pills
    [
      [els.langBtnEn, 'en'],
      [els.langBtnHi, 'hi'],
      [els.langBtnMr, 'mr'],
    ].forEach(([btn, code]) => {
      if (!btn) return;
      const active = code === normalized;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    });

    // Onboarding, Profile & Voice Overlay language selectors
    const syncGroup = (nodeList) => {
      nodeList.forEach((btn) => {
        const active = btn.dataset.lang === normalized;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-pressed', String(active));
      });
    };
    syncGroup(els.onboardingLangBtns);
    syncGroup(els.profileLangBtns);
    syncGroup(els.voiceLangBtns);
    syncGroup(els.splashLangBtns);

    applyTranslations(normalized, document);
    complaintManuallyEdited = false;
    renderActiveScreen();

    if (persist) {
      persistLocalProfile();
      if (profile.onboarded) {
        pushProfileUpdate();
      }
    }
  }

  // =========================================================
  // CLEAN CONFIRMATION MODAL
  // =========================================================
  function openConfirmDialog({ title, body, acceptLabel = 'Confirm', onAccept }) {
    els.confirmDialogTitle.textContent = title;
    els.confirmDialogBody.textContent = body;
    els.confirmDialogAccept.textContent = acceptLabel;
    pendingConfirmCallback = onAccept;
    els.confirmDialog.hidden = false;
    els.confirmDialogAccept.focus();
  }

  function closeConfirmDialog() {
    els.confirmDialog.hidden = true;
    pendingConfirmCallback = null;
  }

  els.confirmDialogCancel?.addEventListener('click', closeConfirmDialog);
  els.confirmDialogAccept?.addEventListener('click', async () => {
    const fn = pendingConfirmCallback;
    closeConfirmDialog();
    if (typeof fn === 'function') {
      await fn();
    }
  });

  // =========================================================
  // SCREEN RENDERERS (SCREENS 1 TO 8 + ACTIVITY + PROFILE)
  // =========================================================
  function hasActiveUserJourney(st = journeyStore.getState()) {
    return Boolean(
      st.pickup ||
        st.destination ||
        st.distanceKm !== null ||
        st.amountDemanded !== null ||
        st.meterReading !== null ||
        st.upfrontAppFare !== null,
    );
  }

  function renderHomeScreen() {
    const lang = profile.preferredLanguage;
    const st = journeyStore.getState();

    els.homeGreeting.textContent = computeTimeGreeting(lang, profile.displayName);

    if (st.pickup && st.destination) {
      els.homeResumeCard.hidden = false;
      els.homeResumeRoute.textContent = `${st.pickup} to ${st.destination}`;
    } else {
      els.homeResumeCard.hidden = true;
    }

    if (savedJourneys.length > 0) {
      els.homeRecentSection.hidden = false;
      els.homeRecentList.innerHTML = '';
      savedJourneys.slice(0, 3).forEach((item) => {
        const li = document.createElement('li');
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'place-item-btn';

        const copy = document.createElement('span');
        copy.className = 'place-item-copy';

        const title = document.createElement('span');
        title.className = 'place-item-title';
        title.textContent = String(item.routeSummary || 'Pune journey').replace('->', 'to');

        const sub = document.createElement('span');
        sub.className = 'place-item-sub tabular';
        const farePart = item.expectedFare ? `Expected ₹${item.expectedFare}` : '';
        const distPart = item.distanceKm ? `${item.distanceKm} km` : '';
        sub.textContent = [distPart, farePart, item.journeyDate || ''].filter(Boolean).join(' · ');

        copy.append(title, sub);
        btn.appendChild(copy);
        btn.addEventListener('click', () => loadSavedJourneyIntoFlow(item));
        li.appendChild(btn);
        els.homeRecentList.appendChild(li);
      });
    } else {
      els.homeRecentSection.hidden = true;
    }
  }

  function renderLocationsScreen() {
    const st = journeyStore.getState();
    if (document.activeElement !== els.pickupInput) {
      els.pickupInput.value = st.pickup || '';
    }
    if (document.activeElement !== els.destinationInput) {
      els.destinationInput.value = st.destination || '';
    }
    els.pickupClearBtn.hidden = !els.pickupInput.value.trim();
    els.destinationClearBtn.hidden = !els.destinationInput.value.trim();
    renderPlaceSuggestionsList(
      activeLocationField === 'pickup' ? els.pickupInput.value : els.destinationInput.value,
    );
  }

  function renderRouteVehicleScreen() {
    const st = journeyStore.getState();
    const lang = profile.preferredLanguage;

    els.rvRouteSummary.textContent =
      st.pickup && st.destination
        ? `${st.pickup} to ${st.destination}`
        : st.destination || st.pickup || t(lang, 'locations.heading', 'Selected route');

    els.rvDistanceVal.textContent =
      st.distanceKm !== null ? `${st.distanceKm} km` : 'Distance pending';
    els.rvDurationVal.textContent = st.durationText
      ? st.durationText
      : st.durationMinutes !== null
        ? `${Math.round(st.durationMinutes)} min`
        : '—';

    if (st.routeBand && st.routeBand.alternativeCount > 1) {
      els.rvRouteBandNote.hidden = false;
      els.rvRouteBandNote.textContent = `Valid routes span ${st.routeBand.minDistanceKm}–${st.routeBand.maxDistanceKm} km`;
    } else {
      els.rvRouteBandNote.hidden = true;
    }

    // Show manual road distance input ONLY if route API could not resolve distance offline
    els.rvManualDistanceWrap.hidden = st.distanceKm !== null && st.distanceKm > 0;
    if (!els.rvManualDistanceWrap.hidden && document.activeElement !== els.rvManualDistanceInput) {
      els.rvManualDistanceInput.value = st.distanceKm ? String(st.distanceKm) : '';
    }

    const isCab = st.vehicleCategory === 'cab';
    els.vehicleCardAuto.classList.toggle('is-selected', !isCab);
    els.vehicleCardAuto.setAttribute('aria-checked', String(!isCab));
    els.vehicleCardCab.classList.toggle('is-selected', isCab);
    els.vehicleCardCab.setAttribute('aria-checked', String(isCab));

    syncMapFromState({ fit: true });
  }

  function getExpectedFareSnapshot(st = journeyStore.getState()) {
    if (st.expectedFareResult) return st.expectedFareResult;
    if (typeof JourneyModule.calculateExpectedFareForJourney === 'function') {
      return JourneyModule.calculateExpectedFareForJourney(st, tariffConfig);
    }
    return null;
  }

  function renderExpectedFareScreen() {
    const st = journeyStore.getState();
    const lang = profile.preferredLanguage;
    const isCab = st.vehicleCategory === 'cab';
    const fareSnap = getExpectedFareSnapshot(st);

    els.efRouteLine.textContent =
      st.pickup && st.destination ? `${st.pickup} to ${st.destination}` : '';
    els.efDistanceChip.textContent = st.distanceKm !== null ? `${st.distanceKm} km` : '— km';
    els.efDurationChip.textContent = st.durationText
      ? st.durationText
      : st.durationMinutes !== null
        ? `${Math.round(st.durationMinutes)} min`
        : '— min';
    els.efVehicleChip.textContent = isCab
      ? t(lang, 'vehicle.cab', 'Cab')
      : t(lang, 'vehicle.auto', 'Auto-rickshaw');

    els.autoConditionsGroup.hidden = isCab;
    els.cabConditionsGroup.hidden = !isCab;

    if (document.activeElement !== els.conditionDatetimeInput) {
      els.conditionDatetimeInput.value = (st.rideDateTime || formatLocalDateTimeInput()).slice(0, 16);
    }

    if (isCab) {
      if (document.activeElement !== els.cabUpfrontFareInput) {
        els.cabUpfrontFareInput.value = st.upfrontAppFare !== null ? String(st.upfrontAppFare) : '';
      }
      els.efTariffSource.textContent = 'Upfront app booking quote';
      els.efEffectiveDate.textContent = 'Consumer fare comparison';

      if (fareSnap && fareSnap.status === 'ready' && fareSnap.expectedFare !== null) {
        els.expectedFareAmount.textContent = `₹${fareSnap.expectedFare}`;
      } else {
        els.expectedFareAmount.textContent = 'Enter quote';
      }

      const bookedRow = st.upfrontAppFare !== null ? `₹${st.upfrontAppFare}` : 'Not entered';
      const extraRow = `₹${st.additionalCharges || 0}`;
      els.efBreakdownList.innerHTML = [
        ['Booked app fare', bookedRow],
        ['Receipted tolls / charges', extraRow],
      ]
        .map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`)
        .join('');
      els.efDetourNote.textContent =
        fareSnap?.detourAllowanceNote ||
        'Auto-rickshaw RTO meter tariffs are never applied to cabs. Enter the upfront fare from your booking app.';
    } else {
      els.efTariffSource.textContent = t(
        lang,
        'expected.tariffSource',
        'Pune & PCMC RTO Notification',
      );
      els.efEffectiveDate.textContent = t(lang, 'expected.effectiveDate', 'Effective 1 Sep 2026');

      const isRural = st.municipalZone === 'rural';
      els.zoneBtnUrban.classList.toggle('is-active', !isRural);
      els.zoneBtnUrban.setAttribute('aria-pressed', String(!isRural));
      els.zoneBtnRural.classList.toggle('is-active', isRural);
      els.zoneBtnRural.setAttribute('aria-pressed', String(isRural));
      els.luggageCountVal.textContent = String(st.luggageCount || 0);

      if (fareSnap && fareSnap.status === 'ready' && fareSnap.expectedFare !== null) {
        els.expectedFareAmount.textContent = `₹${fareSnap.expectedFare}`;
        const nightPct = Math.round(((fareSnap.nightFactor || 1) - 1) * 100);
        const rows = [
          [t(lang, 'expected.baseFare', 'Base fare (first 1.5 km)'), `₹${fareSnap.baseFare}`],
          [
            `${t(lang, 'expected.extraDistance', 'Additional distance charges')} (${fareSnap.extraKm} km)`,
            `₹${fareSnap.extraDistanceCharge}`,
          ],
          [
            `${t(lang, 'expected.nightSurcharge', 'Night surcharge')}${nightPct > 0 ? ` (+${nightPct}%)` : ''}`,
            `₹${fareSnap.nightSurchargeAmount}`,
          ],
          [
            `${t(lang, 'expected.luggageCharges', 'Luggage charges')} (${st.luggageCount || 0})`,
            `₹${fareSnap.luggageCharge}`,
          ],
        ];
        els.efBreakdownList.innerHTML = rows
          .map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`)
          .join('');
        els.efDetourNote.textContent = `Optional +10% detour allowance: up to ₹${fareSnap.fairLimitWithDetour}. ${t(
          lang,
          'expected.detourNote',
          'Guidance for minor traffic detours, not official RTO tariff law.',
        )}`;
      } else {
        els.expectedFareAmount.textContent = '₹—';
        els.efBreakdownList.innerHTML = '';
        els.efDetourNote.textContent = 'Select pickup and destination to calculate expected fare.';
      }
    }

    syncMapFromState({ fit: true });
  }

  function renderVerifyFareScreen() {
    const st = journeyStore.getState();
    const isCab = st.vehicleCategory === 'cab';

    els.verifyAutoMeterSection.hidden = isCab;
    els.verifyCabBookingSection.hidden = !isCab;

    if (document.activeElement !== els.verifyDemandedInput) {
      els.verifyDemandedInput.value = st.amountDemanded !== null ? String(st.amountDemanded) : '';
    }
    if (document.activeElement !== els.verifyMeterInput) {
      els.verifyMeterInput.value = st.meterReading !== null ? String(st.meterReading) : '';
    }
    if (document.activeElement !== els.verifyCabBookedInput) {
      els.verifyCabBookedInput.value = st.upfrontAppFare !== null ? String(st.upfrontAppFare) : '';
    }
    if (els.verifyCabAcCheckbox) {
      els.verifyCabAcCheckbox.checked = Boolean(st.acSurchargeDemanded);
    }
    if (document.activeElement !== els.verifyPlateInput) {
      els.verifyPlateInput.value = st.vehicleRegistration || '';
    }
    if (document.activeElement !== els.verifyExtraChargesInput) {
      els.verifyExtraChargesInput.value = st.additionalCharges ? String(st.additionalCharges) : '';
    }
  }

  function getInvestigationSnapshot(st = journeyStore.getState()) {
    if (st.investigationResult) return st.investigationResult;
    if (typeof JourneyModule.investigateJourneyDiscrepancy === 'function') {
      return JourneyModule.investigateJourneyDiscrepancy(st, tariffConfig);
    }
    return null;
  }

  function renderResultScreen() {
    const st = journeyStore.getState();
    const lang = profile.preferredLanguage;
    const inv = getInvestigationSnapshot(st);
    els.resultSaveToast.hidden = true;

    if (!inv) return;

    if (els.resultRoute) {
      els.resultRoute.textContent =
        st.pickup && st.destination
          ? `${st.pickup} to ${st.destination}`
          : st.pickup || st.destination || '';
    }

    const fs = typeof fareSummary === 'function' ? fareSummary(st, lang) : null;
    const code = inv.outcomeCode || 'additional_info_required';
    const localizedLabel = t(
      lang,
      `outcome.${code}`,
      inv.outcomeLabel || JourneyModule.OUTCOME_LABELS?.[code] || 'Fare review summary',
    );
    els.resultOutcomeBadge.textContent = localizedLabel;
    els.resultOutcomeBadge.className = `outcome-badge ${OUTCOME_TONE_CLASS[code] || 'outcome-warning'}`;
    if (fs && fs.delta > 0) {
      els.resultOutcomeBadge.dataset.extra = 'true';
    } else {
      delete els.resultOutcomeBadge.dataset.extra;
    }

    els.resExpectedFare.textContent =
      inv.expectedFare !== null && inv.expectedFare !== undefined ? `₹${inv.expectedFare}` : '—';

    if (st.vehicleCategory === 'cab') {
      els.resMeterReading.textContent = 'Not applicable';
    } else {
      els.resMeterReading.textContent =
        inv.meterReading !== null && inv.meterReading !== undefined
          ? `₹${inv.meterReading}`
          : 'Not provided';
    }

    els.resDemandedFare.textContent =
      inv.amountDemanded !== null && inv.amountDemanded !== undefined
        ? `₹${inv.amountDemanded}`
        : 'Not entered';

    if (inv.absoluteDifference !== null && inv.absoluteDifference !== undefined) {
      const sign = inv.absoluteDifference > 0 ? '+' : inv.absoluteDifference < 0 ? '−' : '';
      const absVal = Math.abs(inv.absoluteDifference);
      const pctSuffix =
        inv.percentageDifference !== null && inv.percentageDifference !== undefined
          ? ` (${inv.percentageDifference > 0 ? '+' : ''}${inv.percentageDifference}%)`
          : '';
      els.resDifferenceVal.textContent = `${sign}₹${absVal}${pctSuffix}`;
    } else {
      els.resDifferenceVal.textContent = '—';
    }

    els.resultExplanation.textContent = aiSupplementalExplanation || inv.explanation || '';

    els.resultEvidenceList.innerHTML = '';
    const evidenceItems = Array.isArray(inv.evidenceUsed) ? inv.evidenceUsed : [];
    for (const ev of evidenceItems) {
      const li = document.createElement('li');
      li.textContent = ev;
      els.resultEvidenceList.appendChild(li);
    }

    const missingItems = Array.isArray(inv.missingInformation) ? inv.missingInformation : [];
    if (missingItems.length > 0) {
      els.resultMissingWrap.hidden = false;
      els.resultMissingList.innerHTML = '';
      for (const m of missingItems) {
        const li = document.createElement('li');
        li.textContent = m;
        els.resultMissingList.appendChild(li);
      }
    } else {
      els.resultMissingWrap.hidden = true;
      els.resultMissingList.innerHTML = '';
    }

    els.resultNextAction.textContent = inv.recommendedNextAction || '';
  }

  function buildComplaintDraftForCurrentState(st = journeyStore.getState()) {
    const lang = profile.preferredLanguage;
    const isCab = st.vehicleCategory === 'cab';
    const fareSnap = getExpectedFareSnapshot(st);
    const inv = getInvestigationSnapshot(st);
    const routeText =
      st.pickup && st.destination
        ? `${st.pickup} to ${st.destination}`
        : st.pickup || st.destination || '';

    let evaluationForComplaint = null;
    if (!isCab && st.distanceKm > 0 && st.amountDemanded !== null) {
      try {
        evaluationForComplaint = evaluateRide(
          {
            distanceKm: st.distanceKm,
            asked: st.amountDemanded,
            rideDateTime: st.rideDateTime,
            zone: st.municipalZone,
            bags: st.luggageCount || 0,
            meter: st.meterReading,
          },
          tariffConfig,
        );
      } catch {
        evaluationForComplaint = null;
      }
    }

    if (!evaluationForComplaint) {
      const expected = fareSnap?.expectedFare ?? inv?.expectedFare ?? 0;
      const fairLim = fareSnap?.fairLimitWithDetour ?? expected;
      const asked = st.amountDemanded ?? 0;
      evaluationForComplaint = {
        distanceKm: st.distanceKm,
        zone: st.municipalZone,
        bags: st.luggageCount || 0,
        nightFactor: fareSnap?.nightFactor || 1,
        tariffFare: expected,
        fairLimit: fairLim,
        asked,
        overFairLimit: Math.max(0, asked - fairLim),
        overTariff: asked - expected,
        verdictCode: inv?.outcomeCode === 'consistent' ? 'within_tariff' : 'overcharge',
        verdictLabel: inv?.outcomeLabel || 'Possible fare discrepancy',
        meter: {
          provided: st.meterReading !== null,
          meter: st.meterReading,
          calibrated: inv?.outcomeCode !== 'recalibration_issue',
          flags: [],
        },
      };
    }

    if (typeof I18nModule.buildMultilingualComplaint === 'function') {
      return I18nModule.buildMultilingualComplaint(
        {
          evaluation: evaluationForComplaint,
          mode: isCab ? 'cab' : 'auto',
          language: lang,
          vehicleNumber: st.vehicleRegistration || '',
          route: routeText,
          rideDateTime: st.rideDateTime,
          passengerName: profile.displayName || '',
          passengerMobile: '',
        },
        tariffConfig,
      );
    }

    const fallbackMsg = [
      'Pune RTO Fare Verification Report',
      `Vehicle: ${st.vehicleRegistration || '[Vehicle Registration]'}`,
      `Route: ${routeText || '[Pickup to Destination]'}`,
      `Date & Time: ${formatReadableDateTime(st.rideDateTime, lang)}`,
      `Distance: ${st.distanceKm ? `${st.distanceKm} km` : 'Not specified'}`,
      `Expected Fare: ₹${evaluationForComplaint.tariffFare}`,
      `Meter Reading: ${st.meterReading !== null ? `₹${st.meterReading}` : 'Not recorded'}`,
      `Amount Demanded: ₹${evaluationForComplaint.asked}`,
      `Summary: ${inv?.explanation || ''}`,
    ].join('\n');

    return {
      message: fallbackMsg,
      whatsappUrl: `https://wa.me/918275330101?text=${encodeURIComponent(fallbackMsg)}`,
    };
  }

  function renderComplaintScreen() {
    const st = journeyStore.getState();
    const lang = profile.preferredLanguage;
    const inv = getInvestigationSnapshot(st);
    const fareSnap = getExpectedFareSnapshot(st);

    els.complaintFeedbackMsg.hidden = true;
    els.complaintStatusPill.textContent = t(
      lang,
      'complaint.draftStatus',
      'Draft prepared — not yet submitted',
    );

    if (document.activeElement !== els.complaintVehicleInput) {
      els.complaintVehicleInput.value = st.vehicleRegistration || '';
    }

    const routeDisplay =
      st.pickup && st.destination ? `${st.pickup} to ${st.destination}` : 'Pune local journey';
    const expectedVal = fareSnap?.expectedFare ?? inv?.expectedFare;
    const diffVal = inv?.absoluteDifference;

    const metaPairs = [
      ['Route', routeDisplay],
      ['Date & time', formatReadableDateTime(st.rideDateTime, lang)],
      ['Distance', st.distanceKm ? `${st.distanceKm} km` : '—'],
      ['Expected fare', expectedVal !== null && expectedVal !== undefined ? `₹${expectedVal}` : '—'],
      ['Meter reading', st.meterReading !== null ? `₹${st.meterReading}` : 'Not recorded'],
      ['Amount demanded', st.amountDemanded !== null ? `₹${st.amountDemanded}` : '—'],
      [
        'Fare difference',
        diffVal !== null && diffVal !== undefined
          ? `${diffVal > 0 ? '+' : ''}₹${diffVal}`
          : '—',
      ],
    ];
    els.complaintSummaryGrid.innerHTML = metaPairs
      .map(([dt, dd]) => {
        const dtEl = document.createElement('dt');
        dtEl.textContent = dt;
        const ddEl = document.createElement('dd');
        ddEl.textContent = dd;
        return `${dtEl.outerHTML}${ddEl.outerHTML}`;
      })
      .join('');

    const draft = buildComplaintDraftForCurrentState(st);
    if (!complaintManuallyEdited) {
      els.complaintTextarea.value = draft.message;
    }
    els.complaintResetBtn.hidden = !complaintManuallyEdited;

    const whatsappPhone = tariffConfig?.rto?.whatsappNumber || '918275330101';
    els.complaintWhatsappLink.href = `https://wa.me/${whatsappPhone}?text=${encodeURIComponent(
      els.complaintTextarea.value || draft.message,
    )}`;
  }

  function renderActivityScreen() {
    const lang = profile.preferredLanguage;
    els.activityOptinBanner.hidden = Boolean(profile.historyOptIn);

    const hasItems = savedJourneys.length > 0 || savedComplaints.length > 0;
    els.activityEmptyState.hidden = hasItems;
    els.activityClearAllBtn.hidden = !hasItems;

    if (savedJourneys.length > 0) {
      els.activityJourneysSection.hidden = false;
      els.activityJourneysList.innerHTML = '';
      savedJourneys.forEach((item) => {
        const li = document.createElement('li');
        li.className = 'saved-item-card';

        const top = document.createElement('div');
        top.className = 'saved-item-top';

        const routeEl = document.createElement('p');
        routeEl.className = 'saved-item-route';
        routeEl.textContent = String(item.routeSummary || 'Pune journey').replace('->', 'to');

        const pill = document.createElement('span');
        const code = item.verificationStatus || 'consistent';
        pill.className = `status-pill ${OUTCOME_TONE_CLASS[code] || 'status-pill-neutral'}`;
        pill.textContent = t(
          lang,
          `outcome.${code}`,
          JourneyModule.OUTCOME_LABELS?.[code] || 'Saved',
        );

        top.append(routeEl, pill);

        const meta = document.createElement('p');
        meta.className = 'saved-item-meta tabular';
        const parts = [
          item.vehicleType === 'cab' ? 'Cab' : 'Auto-rickshaw',
          item.distanceKm ? `${item.distanceKm} km` : null,
          item.expectedFare !== null && item.expectedFare !== undefined
            ? `Expected ₹${item.expectedFare}`
            : null,
          item.demandedFare !== null && item.demandedFare !== undefined
            ? `Demanded ₹${item.demandedFare}`
            : null,
          item.journeyDate || null,
        ].filter(Boolean);
        meta.textContent = parts.join(' · ');

        const actions = document.createElement('div');
        actions.className = 'saved-item-actions';

        const openBtn = document.createElement('button');
        openBtn.type = 'button';
        openBtn.className = 'btn-text-compact';
        openBtn.textContent = 'View';
        openBtn.addEventListener('click', () => loadSavedJourneyIntoFlow(item));

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'btn-text-compact text-danger';
        delBtn.textContent = t(lang, 'activity.delete', 'Delete');
        delBtn.addEventListener('click', () => deleteSingleJourney(item.journeyId));

        actions.append(openBtn, delBtn);
        li.append(top, meta, actions);
        els.activityJourneysList.appendChild(li);
      });
    } else {
      els.activityJourneysSection.hidden = true;
    }

    if (savedComplaints.length > 0) {
      els.activityComplaintsSection.hidden = false;
      els.activityComplaintsList.innerHTML = '';
      savedComplaints.forEach((comp) => {
        const li = document.createElement('li');
        li.className = 'saved-item-card';

        const top = document.createElement('div');
        top.className = 'saved-item-top';

        const title = document.createElement('p');
        title.className = 'saved-item-route';
        title.textContent = comp.routeSummary || 'Pune RTO Complaint Draft';

        const badge = document.createElement('span');
        badge.className = 'status-pill status-pill-warning';
        badge.textContent = t(lang, 'complaint.draftStatus', 'Draft prepared — not yet submitted');

        top.append(title, badge);

        const meta = document.createElement('p');
        meta.className = 'saved-item-meta tabular';
        meta.textContent = formatReadableDateTime(comp.createdAt, lang);

        li.append(top, meta);
        els.activityComplaintsList.appendChild(li);
      });
    } else {
      els.activityComplaintsSection.hidden = true;
    }
  }

  function renderProfileScreen() {
    if (document.activeElement !== els.profileNameInput) {
      els.profileNameInput.value = profile.displayName || '';
    }
    els.profileOptinCheckbox.checked = Boolean(profile.historyOptIn);
    els.profileInstallWrap.hidden = !deferredInstallPrompt;
  }

  function renderActiveScreen() {
    switch (currentScreen) {
      case 'home':
        renderHomeScreen();
        break;
      case 'locations':
        renderLocationsScreen();
        break;
      case 'route-vehicle':
        renderRouteVehicleScreen();
        break;
      case 'expected-fare':
        renderExpectedFareScreen();
        break;
      case 'verify-fare':
        renderVerifyFareScreen();
        break;
      case 'result':
        renderResultScreen();
        break;
      case 'complaint':
        renderComplaintScreen();
        break;
      case 'activity':
        renderActivityScreen();
        break;
      case 'profile':
        renderProfileScreen();
        break;
      default:
        break;
    }
  }

  journeyStore.subscribe(() => {
    els.aiDrawerUndoBtn.hidden = !journeyStore.canUndo();
    renderActiveScreen();
  });

  // =========================================================
  // SCREEN 1 — WELCOME, STUDIO LANDING & ONBOARDING EVENTS
  // =========================================================
  let pendingPostOnboardScreen = 'home';

  function showOnboardingForm(targetAfter = 'home') {
    pendingPostOnboardScreen = targetAfter || 'home';
    navigateTo('welcome');
    els.welcomeSplash.hidden = true;
    els.welcomeOnboarding.hidden = false;
    setTimeout(() => els.onboardingNameInput?.focus(), 30);
  }

  function enterAppOrOnboard(targetScreen = 'home') {
    if (profile.onboarded) {
      navigateTo(targetScreen);
    } else {
      showOnboardingForm(targetScreen);
    }
  }

  function completeOnboarding({ asGuest = false } = {}) {
    const rawName = asGuest ? '' : els.onboardingNameInput.value.trim();
    profile.displayName = rawName;
    profile.isGuest = !rawName;
    profile.onboarded = true;
    persistLocalProfile();
    initRemoteSession({ forceReinit: true });
    const dest = pendingPostOnboardScreen || 'home';
    pendingPostOnboardScreen = 'home';
    navigateTo(dest);
  }

  els.onboardingLangBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      setPreferredLanguage(btn.dataset.lang || 'en', { persist: false });
    });
  });

  els.splashLangBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      setPreferredLanguage(btn.dataset.lang || 'en', { persist: true });
    });
  });

  els.welcomeOnboarding?.addEventListener('submit', (e) => {
    e.preventDefault();
    completeOnboarding({ asGuest: false });
  });
  els.onboardingGuestBtn?.addEventListener('click', () => completeOnboarding({ asGuest: true }));

  const welcomeBackLink = els.welcomeOnboarding?.querySelector('.welcome-tools a[href="/"]');
  welcomeBackLink?.addEventListener('click', (e) => {
    e.preventDefault();
    els.welcomeOnboarding.hidden = true;
    els.welcomeSplash.hidden = false;
  });

  els.splashEnterBtn?.addEventListener('click', () => enterAppOrOnboard('home'));
  els.splashStartBtn?.addEventListener('click', () => enterAppOrOnboard('locations'));
  els.splashGoBtns.forEach((btn) => {
    btn.addEventListener('click', () => enterAppOrOnboard(btn.dataset.go || 'locations'));
  });
  [els.splashTalkBtn, els.splashSpeakBtn].forEach((btn) => {
    btn?.addEventListener('click', () => {
      if (!profile.onboarded) {
        profile.isGuest = true;
        profile.onboarded = true;
        persistLocalProfile();
        initRemoteSession();
      }
      navigateTo('home');
      openVoiceOverlay();
    });
  });
  els.splashSampleBtn?.addEventListener('click', () => {
    if (!profile.onboarded) {
      profile.isGuest = true;
      profile.onboarded = true;
      persistLocalProfile();
      initRemoteSession();
    }
    executeDemoJourney();
  });

  // Theme Mode Switcher (.mode buttons)
  const MOON_ICON_SVG =
    '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>';
  const SUN_ICON_SVG =
    '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>';

  function applyThemeMode(isDark, { persist = true } = {}) {
    if (isDark) {
      document.documentElement.dataset.theme = 'dark';
    } else {
      delete document.documentElement.dataset.theme;
    }
    els.modeToggleBtns.forEach((btn) => {
      btn.innerHTML = isDark ? SUN_ICON_SVG : MOON_ICON_SVG;
    });
    const themeMeta = document.querySelector('meta[name="theme-color"]');
    if (themeMeta) {
      themeMeta.setAttribute('content', isDark ? '#10141b' : '#FFFFFF');
    }
    mapView.setTheme?.(isDark);
    if (persist) {
      try {
        localStorage.setItem('mc_theme', isDark ? 'dark' : 'light');
      } catch {}
    }
  }

  let initialDark = false;
  try {
    initialDark = localStorage.getItem('mc_theme') === 'dark';
  } catch {}
  applyThemeMode(initialDark, { persist: false });

  els.modeToggleBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const currentlyDark = document.documentElement.dataset.theme === 'dark';
      applyThemeMode(!currentlyDark, { persist: true });
    });
  });

  els.topbarBrand?.addEventListener('click', () => navigateTo('home'));
  els.topbarBrand?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      navigateTo('home');
    }
  });

  // =========================================================
  // TOPBAR & BOTTOM NAVIGATION EVENTS
  // =========================================================
  [els.langBtnEn, els.langBtnHi, els.langBtnMr].forEach((btn) => {
    btn?.addEventListener('click', () => {
      setPreferredLanguage(btn.dataset.lang || 'en', { persist: true });
    });
  });

  els.topbarBackBtn?.addEventListener('click', () => {
    const target = BACK_TARGETS[currentScreen] || 'home';
    navigateTo(target);
  });

  els.navTabHome?.addEventListener('click', () => {
    if (currentScreen === 'activity' || currentScreen === 'profile') {
      navigateTo(lastHomeJourneyScreen || 'home');
    } else {
      navigateTo('home');
    }
  });

  els.navTabActivity?.addEventListener('click', () => navigateTo('activity'));
  els.navTabProfile?.addEventListener('click', () => navigateTo('profile'));

  // =========================================================
  // SCREEN 2 — HOME EVENTS & DEMO JOURNEY
  // =========================================================
  els.homeSearchTrigger?.addEventListener('click', () => {
    navigateTo('locations');
    const st = journeyStore.getState();
    setTimeout(() => {
      if (!st.pickup) els.pickupInput.focus();
      else els.destinationInput.focus();
    }, 40);
  });

  els.homeResumeBtn?.addEventListener('click', () => {
    const st = journeyStore.getState();
    if (st.investigationResult) navigateTo('result');
    else if (st.distanceKm && st.distanceKm > 0) navigateTo('expected-fare');
    else navigateTo('locations');
  });

  async function executeDemoJourney() {
    aiSupplementalExplanation = '';
    complaintManuallyEdited = false;
    journeyStore.resetJourney({ keepPreferences: true });
    journeyStore.updateJourney({
      pickup: DEMO_JOURNEY_PRESET.pickup,
      destination: DEMO_JOURNEY_PRESET.destination,
      pickupCoords: DEMO_JOURNEY_PRESET.pickupCoords,
      destinationCoords: DEMO_JOURNEY_PRESET.destinationCoords,
      vehicleCategory: 'auto',
      rideDateTime: formatLocalDateTimeInput(),
    });
    await fetchRouteForCurrentLocations({ navigateOnSuccess: true });
  }

  els.homeDemoBtn?.addEventListener('click', () => {
    const lang = profile.preferredLanguage;
    if (hasActiveUserJourney()) {
      openConfirmDialog({
        title: 'Start demo journey?',
        body: t(
          lang,
          'home.confirmDemoOverwrite',
          'Replace your current journey with the demo route?',
        ),
        acceptLabel: 'Load demo',
        onAccept: executeDemoJourney,
      });
    } else {
      executeDemoJourney();
    }
  });

  els.homeVoiceBtn?.addEventListener('click', () => openVoiceOverlay());

  // =========================================================
  // SCREEN 3 — PICKUP & DESTINATION + PLACES AUTOCOMPLETE + ROUTING
  // =========================================================
  let placesDebounceTimer = null;

  function showLocationStatus(msg, isWarning = false) {
    els.locationStatusBanner.textContent = msg;
    els.locationStatusBanner.className = isWarning
      ? 'notice-banner notice-banner-warning'
      : 'notice-banner';
    els.locationStatusBanner.hidden = false;
  }

  function hideLocationStatus() {
    els.locationStatusBanner.hidden = true;
    els.locationStatusBanner.textContent = '';
  }

  function rememberRecentPlace(place) {
    if (!place?.label) return;
    const entry = {
      label: place.label,
      secondaryText: place.secondaryText || 'Pune & PCMC',
      lat: Number.isFinite(place.lat) ? place.lat : null,
      lng: Number.isFinite(place.lng) ? place.lng : null,
    };
    recentPlaces = [
      entry,
      ...recentPlaces.filter((p) => p.label.toLowerCase() !== entry.label.toLowerCase()),
    ].slice(0, 6);
    writeJsonStorage(STORAGE_KEYS.recentPlaces, recentPlaces);
  }

  function selectPlaceSuggestion(item) {
    const coords =
      Number.isFinite(item.lat) && Number.isFinite(item.lng)
        ? { lat: Number(item.lat), lng: Number(item.lng) }
        : null;

    rememberRecentPlace(item);
    hideLocationStatus();

    if (activeLocationField === 'pickup') {
      els.pickupInput.value = item.label;
      els.pickupClearBtn.hidden = false;
      journeyStore.updateJourney({
        pickup: item.label,
        pickupCoords: coords,
      });
      syncMapFromState({ fit: false });
      if (!els.destinationInput.value.trim()) {
        activeLocationField = 'destination';
        els.destinationInput.focus();
        renderPlaceSuggestionsList('');
        return;
      }
    } else {
      els.destinationInput.value = item.label;
      els.destinationClearBtn.hidden = false;
      journeyStore.updateJourney({
        destination: item.label,
        destinationCoords: coords,
      });
      syncMapFromState({ fit: false });
      if (!els.pickupInput.value.trim()) {
        activeLocationField = 'pickup';
        els.pickupInput.focus();
        renderPlaceSuggestionsList('');
        return;
      }
    }

    if (els.pickupInput.value.trim() && els.destinationInput.value.trim()) {
      fetchRouteForCurrentLocations({ navigateOnSuccess: true });
    }
  }

  function renderPlaceItems(items, headingText) {
    els.placesListHeading.textContent = headingText;
    els.placesSuggestionsList.innerHTML = '';

    items.slice(0, 8).forEach((item) => {
      const li = document.createElement('li');
      li.setAttribute('role', 'option');

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'place-item-btn';

      const iconWrap = document.createElement('span');
      iconWrap.className = 'place-item-icon';
      iconWrap.setAttribute('aria-hidden', 'true');
      iconWrap.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z"/><circle cx="12" cy="10" r="3"/></svg>`;

      const copy = document.createElement('span');
      copy.className = 'place-item-copy';

      const main = document.createElement('span');
      main.className = 'place-item-title';
      main.textContent = item.label;

      const sub = document.createElement('span');
      sub.className = 'place-item-sub';
      sub.textContent = item.secondaryText || 'Pune & Pimpri-Chinchwad';

      copy.append(main, sub);
      btn.append(iconWrap, copy);
      btn.addEventListener('click', () => selectPlaceSuggestion(item));
      li.appendChild(btn);
      els.placesSuggestionsList.appendChild(li);
    });
  }

  function renderPlaceSuggestionsList(query) {
    const q = String(query || '').trim();
    const lang = profile.preferredLanguage;

    if (!q) {
      if (recentPlaces.length > 0) {
        const merged = [
          ...recentPlaces,
          ...PUNE_POPULAR_HUBS.filter(
            (h) => !recentPlaces.some((r) => r.label.toLowerCase() === h.label.toLowerCase()),
          ),
        ];
        renderPlaceItems(merged, t(lang, 'locations.recent', 'Recent & popular locations'));
      } else {
        renderPlaceItems(PUNE_POPULAR_HUBS, 'Pune & PCMC hubs');
      }
      return;
    }

    const lower = q.toLowerCase();
    const localMatches = PUNE_POPULAR_HUBS.filter(
      (p) =>
        p.label.toLowerCase().includes(lower) || p.secondaryText.toLowerCase().includes(lower),
    );
    renderPlaceItems(
      localMatches.length > 0 ? localMatches : PUNE_POPULAR_HUBS.slice(0, 5),
      'Matching locations',
    );
  }

  function attachLocationInputHandlers(inputEl, clearBtn, fieldType) {
    inputEl?.addEventListener('focus', () => {
      activeLocationField = fieldType;
      if (mapPinModeActive) {
        setPinTarget(fieldType);
      }
      renderPlaceSuggestionsList(inputEl.value);
    });

    inputEl?.addEventListener('input', () => {
      activeLocationField = fieldType;
      const val = inputEl.value;
      clearBtn.hidden = !val.trim();

      if (fieldType === 'pickup') {
        journeyStore.updateJourney({ pickup: val.trim(), pickupCoords: null });
      } else {
        journeyStore.updateJourney({ destination: val.trim(), destinationCoords: null });
      }

      renderPlaceSuggestionsList(val);

      clearTimeout(placesDebounceTimer);
      const cleanQ = val.trim();
      if (cleanQ.length < 2) return;

      const placesToken = journeyStore.nextAsyncToken('places');
      placesDebounceTimer = setTimeout(async () => {
        try {
          const res = await fetch(`/api/places?q=${encodeURIComponent(cleanQ)}`);
          if (!res.ok || !journeyStore.isLatestToken('places', placesToken)) return;
          const data = await res.json();
          if (Array.isArray(data.suggestions) && data.suggestions.length > 0) {
            renderPlaceItems(data.suggestions, 'Pune & PCMC results');
          }
        } catch {
          // Keep offline Pune hub matches
        }
      }, 220);
    });

    clearBtn?.addEventListener('click', () => {
      inputEl.value = '';
      clearBtn.hidden = true;
      if (fieldType === 'pickup') {
        journeyStore.updateJourney({ pickup: '', pickupCoords: null });
      } else {
        journeyStore.updateJourney({ destination: '', destinationCoords: null });
      }
      syncMapFromState({ fit: false });
      inputEl.focus();
      renderPlaceSuggestionsList('');
    });
  }

  attachLocationInputHandlers(els.pickupInput, els.pickupClearBtn, 'pickup');
  attachLocationInputHandlers(els.destinationInput, els.destinationClearBtn, 'destination');

  els.swapLocationsBtn?.addEventListener('click', () => {
    const st = journeyStore.getState();
    const nextPickup = els.destinationInput.value.trim();
    const nextDest = els.pickupInput.value.trim();
    els.pickupInput.value = nextPickup;
    els.destinationInput.value = nextDest;
    els.pickupClearBtn.hidden = !nextPickup;
    els.destinationClearBtn.hidden = !nextDest;

    journeyStore.updateJourney({
      pickup: nextPickup,
      destination: nextDest,
      pickupCoords: st.destinationCoords,
      destinationCoords: st.pickupCoords,
    });
    syncMapFromState({ fit: true });
  });

  function setPinTarget(target) {
    const mode = target === 'pickup' ? 'pickup' : 'destination';
    activeLocationField = mode;
    mapView.setPinSelectionMode(mode);
    els.mapPinPickupBtn.classList.toggle('is-active', mode === 'pickup');
    els.mapPinPickupBtn.setAttribute('aria-pressed', String(mode === 'pickup'));
    els.mapPinDestBtn.classList.toggle('is-active', mode === 'destination');
    els.mapPinDestBtn.setAttribute('aria-pressed', String(mode === 'destination'));
  }

  function setPinOnMapActive(active) {
    mapPinModeActive = Boolean(active);
    els.pinOnMapBtn.setAttribute('aria-pressed', String(mapPinModeActive));
    if (mapPinModeActive) {
      setPinTarget(activeLocationField);
    } else {
      mapView.setPinSelectionMode(null);
    }
    updateMobileMapVisibility();
  }

  els.pinOnMapBtn?.addEventListener('click', () => {
    setPinOnMapActive(!mapPinModeActive);
  });
  els.mapPinPickupBtn?.addEventListener('click', () => setPinTarget('pickup'));
  els.mapPinDestBtn?.addEventListener('click', () => setPinTarget('destination'));
  els.mapPinDoneBtn?.addEventListener('click', () => setPinOnMapActive(false));

  els.useGpsBtn?.addEventListener('click', () => {
    const lang = profile.preferredLanguage;
    if (!navigator.geolocation) {
      showLocationStatus(
        t(
          lang,
          'locations.gpsDenied',
          'Location access is unavailable. Search for a pickup point or pin on the map.',
        ),
        true,
      );
      return;
    }

    showLocationStatus('Detecting your current location...');
    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        const lat = Number(pos.coords.latitude.toFixed(6));
        const lng = Number(pos.coords.longitude.toFixed(6));
        let label = 'Current location';
        try {
          const revRes = await fetch(
            `/api/reverse?lat=${encodeURIComponent(lat)}&lng=${encodeURIComponent(lng)}`,
          );
          if (revRes.ok) {
            const revData = await revRes.json();
            if (revData.label) label = revData.label;
          }
        } catch {
          label = `${lat.toFixed(4)}, ${lng.toFixed(4)}`;
        }

        els.pickupInput.value = label;
        els.pickupClearBtn.hidden = false;
        journeyStore.updateJourney({
          pickup: label,
          pickupCoords: { lat, lng },
        });
        hideLocationStatus();
        syncMapFromState({ fit: false });
        mapView.panTo({ lat, lng }, 15);

        if (!els.destinationInput.value.trim()) {
          activeLocationField = 'destination';
          els.destinationInput.focus();
        } else {
          fetchRouteForCurrentLocations({ navigateOnSuccess: true });
        }
      },
      () => {
        showLocationStatus(
          t(
            lang,
            'locations.gpsDenied',
            'Location access is turned off. Search for a place or move the map pin.',
          ),
          true,
        );
      },
      { enableHighAccuracy: true, timeout: 9000, maximumAge: 15000 },
    );
  });

  async function fetchRouteForCurrentLocations({ navigateOnSuccess = true } = {}) {
    const pickupText = els.pickupInput.value.trim() || journeyStore.getState().pickup;
    const destText = els.destinationInput.value.trim() || journeyStore.getState().destination;
    const st = journeyStore.getState();

    if (!pickupText && !st.pickupCoords) {
      showLocationStatus('Please enter or select a pickup location.', true);
      els.pickupInput.focus();
      return false;
    }
    if (!destText && !st.destinationCoords) {
      showLocationStatus('Please enter or select a destination.', true);
      els.destinationInput.focus();
      return false;
    }

    hideLocationStatus();
    const routeToken = journeyStore.nextAsyncToken('route');
    els.confirmLocationsBtn.disabled = true;
    const origBtnText = els.confirmLocationsBtn.textContent;
    els.confirmLocationsBtn.textContent = 'Calculating route...';

    try {
      const response = await fetch('/api/route', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          origin: pickupText,
          destination: destText,
          originCoords: st.pickupCoords,
          destinationCoords: st.destinationCoords,
        }),
      });

      if (!journeyStore.isLatestToken('route', routeToken)) return false;

      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        // Never fabricate coordinates or distance; move to Screen 4 with honest manual km field if needed
        journeyStore.updateJourney({
          pickup: pickupText,
          destination: destText,
        });
        if (navigateOnSuccess) {
          navigateTo('route-vehicle');
        } else {
          showLocationStatus(
            data.error || 'Could not resolve road distance right now. Enter road km on the next step.',
            true,
          );
        }
        return false;
      }

      const patch = {
        pickup: data.originLabel || pickupText,
        destination: data.destinationLabel || destText,
        pickupCoords: data.originCoords || st.pickupCoords,
        destinationCoords: data.destinationCoords || st.destinationCoords,
        distanceKm: data.distanceKm,
        durationMinutes: data.durationMinutes ?? null,
        durationText: data.durationText || '',
        encodedPolyline: data.encodedPolyline || '',
        routeBand: data.routeBand || null,
      };
      if (data.suggestedZone?.zone === 'rural' || data.suggestedZone?.zone === 'urban') {
        patch.municipalZone = data.suggestedZone.zone;
      }

      journeyStore.updateJourney(patch);
      syncMapFromState({ fit: true });

      if (navigateOnSuccess) {
        navigateTo('route-vehicle');
      }
      return true;
    } catch {
      if (journeyStore.isLatestToken('route', routeToken)) {
        journeyStore.updateJourney({
          pickup: pickupText,
          destination: destText,
        });
        if (navigateOnSuccess) {
          navigateTo('route-vehicle');
        }
      }
      return false;
    } finally {
      els.confirmLocationsBtn.disabled = false;
      els.confirmLocationsBtn.textContent = origBtnText;
    }
  }

  els.confirmLocationsBtn?.addEventListener('click', () => {
    fetchRouteForCurrentLocations({ navigateOnSuccess: true });
  });

  // =========================================================
  // SCREEN 4 — ROUTE & VEHICLE SELECTION EVENTS
  // =========================================================
  els.rvEditLocationsBtn?.addEventListener('click', () => navigateTo('locations'));

  els.rvManualDistanceInput?.addEventListener('input', () => {
    const parsed = parseOptionalNumber(els.rvManualDistanceInput.value);
    if (parsed !== null && Number.isFinite(parsed) && parsed > 0) {
      journeyStore.updateJourney({ distanceKm: parsed });
    }
  });

  els.vehicleCardAuto?.addEventListener('click', () => {
    journeyStore.updateJourney({ vehicleCategory: 'auto' });
  });

  els.vehicleCardCab?.addEventListener('click', () => {
    journeyStore.updateJourney({ vehicleCategory: 'cab' });
  });

  els.viewExpectedFareBtn?.addEventListener('click', () => {
    const st = journeyStore.getState();
    if (st.vehicleCategory === 'auto' && (!st.distanceKm || st.distanceKm <= 0)) {
      const manualVal = parseOptionalNumber(els.rvManualDistanceInput.value);
      if (manualVal !== null && Number.isFinite(manualVal) && manualVal > 0) {
        journeyStore.updateJourney({ distanceKm: manualVal });
      } else {
        els.rvManualDistanceWrap.hidden = false;
        els.rvManualDistanceInput.focus();
        return;
      }
    }
    navigateTo('expected-fare');
  });

  // =========================================================
  // SCREEN 5 — EXPECTED FARE & INLINE CONDITIONS EVENTS
  // =========================================================
  els.conditionDatetimeInput?.addEventListener('change', () => {
    if (els.conditionDatetimeInput.value) {
      journeyStore.updateJourney({ rideDateTime: els.conditionDatetimeInput.value });
    }
  });

  els.conditionNowBtn?.addEventListener('click', () => {
    const nowStr = formatLocalDateTimeInput();
    els.conditionDatetimeInput.value = nowStr;
    journeyStore.updateJourney({ rideDateTime: nowStr });
  });

  els.zoneBtnUrban?.addEventListener('click', () => {
    journeyStore.updateJourney({ municipalZone: 'urban' });
  });

  els.zoneBtnRural?.addEventListener('click', () => {
    journeyStore.updateJourney({ municipalZone: 'rural' });
  });

  els.luggageDecBtn?.addEventListener('click', () => {
    journeyStore.removeLuggage(1);
  });

  els.luggageIncBtn?.addEventListener('click', () => {
    journeyStore.addLuggage(1);
  });

  els.cabUpfrontFareInput?.addEventListener('input', () => {
    const num = parseOptionalNumber(els.cabUpfrontFareInput.value);
    journeyStore.updateJourney({
      upfrontAppFare: num !== null && Number.isFinite(num) && num > 0 ? num : null,
    });
  });

  els.checkActualFareBtn?.addEventListener('click', () => {
    navigateTo('verify-fare');
    setTimeout(() => els.verifyDemandedInput.focus(), 40);
  });

  els.editJourneyBtn?.addEventListener('click', () => {
    navigateTo('locations');
  });

  // =========================================================
  // SCREEN 6 — FARE VERIFICATION & OPTIONAL OCR SCANS
  // =========================================================
  function formatConfidenceBadge(tier, lang = profile.preferredLanguage) {
    const clean = ['high', 'medium', 'low'].includes(String(tier || '').toLowerCase())
      ? String(tier).toLowerCase()
      : 'low';
    const label = t(
      lang,
      `verify.confidence.${clean}`,
      clean.charAt(0).toUpperCase() + clean.slice(1),
    );
    const pillClass =
      clean === 'high'
        ? 'status-pill status-pill-success'
        : clean === 'medium'
          ? 'status-pill status-pill-warning'
          : 'status-pill status-pill-error';
    return { clean, label: `${label} confidence`, pillClass };
  }

  els.meterScanTriggerBtn?.addEventListener('click', () => els.meterPhotoInput.click());

  els.meterPhotoInput?.addEventListener('change', async () => {
    const file = els.meterPhotoInput.files?.[0];
    if (!file) return;

    els.meterOcrFeedback.hidden = false;
    els.meterOcrConfidence.className = 'status-pill status-pill-neutral';
    els.meterOcrConfidence.textContent = 'Reading photo...';
    els.meterOcrNote.textContent = 'Extracting displayed meter amount...';

    try {
      const prepared = await prepareImageForOcr(file);
      els.meterOcrThumb.src = prepared.previewUrl;
      els.meterOcrThumb.hidden = false;

      const res = await fetch('/api/ocr-meter', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          imageBase64: prepared.base64,
          mimeType: prepared.mimeType,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        els.meterOcrConfidence.className = 'status-pill status-pill-warning';
        els.meterOcrConfidence.textContent = 'Manual entry';
        els.meterOcrNote.textContent =
          data.error || 'Could not scan photo right now. Enter the meter reading manually above.';
        return;
      }

      const conf = formatConfidenceBadge(data.confidence);
      els.meterOcrConfidence.className = conf.pillClass;
      els.meterOcrConfidence.textContent = conf.label;
      els.meterOcrNote.textContent = data.note || '';

      if (typeof data.fare === 'number' && Number.isFinite(data.fare)) {
        els.verifyMeterInput.value = String(data.fare);
        journeyStore.updateJourney({
          meterReading: data.fare,
          evidenceConfidence: { meter: conf.clean },
        });
      } else {
        journeyStore.updateJourney({
          evidenceConfidence: { meter: 'low' },
        });
      }
    } catch {
      els.meterOcrConfidence.className = 'status-pill status-pill-warning';
      els.meterOcrConfidence.textContent = 'Manual entry';
      els.meterOcrNote.textContent = 'Enter the displayed meter reading manually above.';
    }
  });

  els.meterOcrClearBtn?.addEventListener('click', () => {
    els.meterPhotoInput.value = '';
    els.meterOcrFeedback.hidden = true;
    els.meterOcrThumb.removeAttribute('src');
    els.meterOcrThumb.hidden = true;
    journeyStore.updateJourney({ evidenceConfidence: { meter: null } });
  });

  // Cab Booking Screenshot OCR
  els.cabScreenshotBtn?.addEventListener('click', () => els.cabScreenshotInput.click());

  els.cabScreenshotInput?.addEventListener('change', async () => {
    const file = els.cabScreenshotInput.files?.[0];
    if (!file) return;

    els.cabOcrFeedback.hidden = false;
    els.cabOcrConfidence.className = 'status-pill status-pill-neutral';
    els.cabOcrConfidence.textContent = 'Reading screenshot...';
    els.cabOcrNote.textContent = 'Extracting booked fare...';

    try {
      const prepared = await prepareImageForOcr(file);
      const res = await fetch('/api/ocr-meter', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          imageBase64: prepared.base64,
          mimeType: prepared.mimeType,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        els.cabOcrConfidence.className = 'status-pill status-pill-warning';
        els.cabOcrConfidence.textContent = 'Manual entry';
        els.cabOcrNote.textContent =
          data.error || 'Enter your upfront booked fare manually in the box above.';
        return;
      }

      const conf = formatConfidenceBadge(data.confidence);
      els.cabOcrConfidence.className = conf.pillClass;
      els.cabOcrConfidence.textContent = conf.label;
      els.cabOcrNote.textContent = data.note || '';

      if (typeof data.fare === 'number' && Number.isFinite(data.fare) && data.fare > 0) {
        els.verifyCabBookedInput.value = String(data.fare);
        els.verifyCabBookedError.hidden = true;
        journeyStore.updateJourney({
          upfrontAppFare: data.fare,
          evidenceConfidence: { booking: conf.clean },
        });
      }
    } catch {
      els.cabOcrConfidence.className = 'status-pill status-pill-warning';
      els.cabOcrConfidence.textContent = 'Manual entry';
      els.cabOcrNote.textContent = 'Enter your upfront booked fare manually above.';
    }
  });

  els.cabOcrClearBtn?.addEventListener('click', () => {
    els.cabScreenshotInput.value = '';
    els.cabOcrFeedback.hidden = true;
    journeyStore.updateJourney({ evidenceConfidence: { booking: null } });
  });

  // Vehicle Number Plate OCR (`POST /api/ocr-plate`)
  els.plateScanTriggerBtn?.addEventListener('click', () => els.platePhotoInput.click());

  els.platePhotoInput?.addEventListener('change', async () => {
    const file = els.platePhotoInput.files?.[0];
    if (!file) return;

    els.plateOcrFeedback.hidden = false;
    els.plateOcrRto.hidden = true;
    els.plateOcrConfidence.className = 'status-pill status-pill-neutral';
    els.plateOcrConfidence.textContent = 'Reading plate...';
    els.plateOcrNote.textContent = 'Extracting vehicle registration...';

    try {
      const prepared = await prepareImageForOcr(file);
      els.plateOcrThumb.src = prepared.previewUrl;
      els.plateOcrThumb.hidden = false;

      const res = await fetch('/api/ocr-plate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          imageBase64: prepared.base64,
          mimeType: prepared.mimeType,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        els.plateOcrConfidence.className = 'status-pill status-pill-warning';
        els.plateOcrConfidence.textContent = 'Manual entry';
        els.plateOcrNote.textContent =
          data.error || 'Enter the vehicle number manually above.';
        return;
      }

      const conf = formatConfidenceBadge(data.confidence);
      els.plateOcrConfidence.className = conf.pillClass;
      els.plateOcrConfidence.textContent = conf.label;
      els.plateOcrNote.textContent = data.note || '';

      if (typeof data.plate === 'string' && data.plate.trim()) {
        els.verifyPlateInput.value = data.plate.trim();
        if (data.rtoCode) {
          els.plateOcrRto.textContent = data.isPuneRegion
            ? `${data.rtoCode} Pune/PCMC`
            : data.rtoCode;
          els.plateOcrRto.hidden = false;
        }
        journeyStore.updateJourney({
          vehicleRegistration: data.plate.trim(),
          evidenceConfidence: { plate: conf.clean },
        });
      }
    } catch {
      els.plateOcrConfidence.className = 'status-pill status-pill-warning';
      els.plateOcrConfidence.textContent = 'Manual entry';
      els.plateOcrNote.textContent = 'Enter the vehicle number manually above.';
    }
  });

  els.plateOcrClearBtn?.addEventListener('click', () => {
    els.platePhotoInput.value = '';
    els.plateOcrFeedback.hidden = true;
    els.plateOcrThumb.removeAttribute('src');
    els.plateOcrThumb.hidden = true;
    els.plateOcrRto.hidden = true;
    journeyStore.updateJourney({ evidenceConfidence: { plate: null } });
  });

  // Live sync on Screen 6 text inputs
  els.verifyDemandedInput?.addEventListener('input', () => {
    els.verifyDemandedError.hidden = true;
  });

  els.verifyPlateInput?.addEventListener('blur', () => {
    const raw = els.verifyPlateInput.value.trim();
    if (!raw) {
      journeyStore.updateJourney({ vehicleRegistration: '' });
      return;
    }
    const resolved = resolvePuneRtoJurisdiction(raw);
    const normalized = resolved.validFormat && resolved.normalizedPlate ? resolved.normalizedPlate : raw.toUpperCase();
    els.verifyPlateInput.value = normalized;
    journeyStore.updateJourney({ vehicleRegistration: normalized });
  });

  els.runVerifyFareBtn?.addEventListener('click', async () => {
    const st = journeyStore.getState();
    const demanded = parseOptionalNumber(els.verifyDemandedInput.value);
    const meterVal = parseOptionalNumber(els.verifyMeterInput.value);
    const cabBookedVal = parseOptionalNumber(els.verifyCabBookedInput.value);
    const extraChargesVal = parseOptionalNumber(els.verifyExtraChargesInput.value);

    if (
      (demanded === null || !Number.isFinite(demanded) || demanded < 0) &&
      (st.vehicleCategory === 'cab' || meterVal === null || !Number.isFinite(meterVal))
    ) {
      els.verifyDemandedError.textContent = 'Enter the fare demanded by the driver.';
      els.verifyDemandedError.hidden = false;
      els.verifyDemandedInput.focus();
      return;
    }

    if (st.vehicleCategory === 'cab') {
      if (cabBookedVal === null || !Number.isFinite(cabBookedVal) || cabBookedVal <= 0) {
        els.verifyCabBookedError.textContent = 'Enter the upfront booked fare from your cab app.';
        els.verifyCabBookedError.hidden = false;
        els.verifyCabBookedInput.focus();
        return;
      }
      els.verifyCabBookedError.hidden = true;
    }

    els.verifyDemandedError.hidden = true;
    aiSupplementalExplanation = '';
    complaintManuallyEdited = false;

    const patch = {
      amountDemanded: demanded !== null && Number.isFinite(demanded) ? demanded : null,
      meterReading:
        st.vehicleCategory === 'auto' && meterVal !== null && Number.isFinite(meterVal) && meterVal >= 0
          ? meterVal
          : null,
      additionalCharges:
        extraChargesVal !== null && Number.isFinite(extraChargesVal) && extraChargesVal >= 0
          ? extraChargesVal
          : 0,
      vehicleRegistration: els.verifyPlateInput.value.trim(),
    };

    if (st.vehicleCategory === 'cab') {
      patch.upfrontAppFare = cabBookedVal;
      patch.acSurchargeDemanded = Boolean(els.verifyCabAcCheckbox.checked);
    }

    const updatedState = journeyStore.updateJourney(patch);
    const deterministicInv =
      typeof JourneyModule.investigateJourneyDiscrepancy === 'function'
        ? JourneyModule.investigateJourneyDiscrepancy(updatedState, tariffConfig)
        : updatedState.investigationResult;
    journeyStore.updateJourney({ investigationResult: deterministicInv });

    navigateTo('result');

    // Non-blocking agent assist enrichment if online
    const invToken = journeyStore.nextAsyncToken('investigate');
    try {
      const res = await fetch('/api/agent/assist', {
        method: 'POST',
        headers: storageHeaders(),
        body: JSON.stringify({
          language: profile.preferredLanguage,
          mode: updatedState.vehicleCategory,
          journeyState: updatedState,
          context: buildLegacyContextFromState(updatedState),
          ...(profile.uid && profile.sessionToken ? { uid: profile.uid } : {}),
        }),
      });
      if (!res.ok || !journeyStore.isLatestToken('investigate', invToken)) return;
      const data = await res.json();
      if (data.investigationResult) {
        journeyStore.updateJourney({ investigationResult: data.investigationResult });
      }
      if (typeof data.reply === 'string' && data.reply.trim()) {
        aiSupplementalExplanation = data.reply.trim();
        renderActiveScreen();
      } else if (typeof data.summary === 'string' && data.summary.trim()) {
        aiSupplementalExplanation = data.summary.trim();
        renderActiveScreen();
      }
    } catch {
      // Deterministic Screen 7 result is already displayed immediately
    }
  });

  function buildLegacyContextFromState(st) {
    return {
      origin: st.pickup || '',
      destination: st.destination || '',
      distanceKm: st.distanceKm,
      asked: st.amountDemanded,
      meter: st.meterReading,
      upfrontAppFare: st.upfrontAppFare,
      acSurchargeDemanded: Boolean(st.acSurchargeDemanded),
      rideDateTime: st.rideDateTime,
      zone: st.municipalZone,
      bags: st.luggageCount || 0,
      vehicleNumber: st.vehicleRegistration || '',
    };
  }

  // =========================================================
  // SCREEN 7 — LISTEN BUTTON & THREE CONTEXTUAL ACTIONS
  // =========================================================
  els.readResultBtn?.addEventListener('click', () => {
    const st = journeyStore.getState();
    const lang = profile.preferredLanguage;
    const fs = typeof fareSummary === 'function' ? fareSummary(st, lang) : null;
    const inv = getInvestigationSnapshot(st);
    const spokenText = fs?.spoken || inv?.explanation || '';
    if (spokenText && voiceController?.speakText) {
      voiceController.setMuted?.(false);
      voiceController.speakText(spokenText, lang);
    }
  });

  els.actionAskAiBtn?.addEventListener('click', () => openAiChatDrawer());

  els.actionPrepareComplaintBtn?.addEventListener('click', () => {
    navigateTo('complaint');
  });

  async function persistCurrentJourney({ optInConfirmed = false } = {}) {
    if (optInConfirmed && !profile.historyOptIn) {
      profile.historyOptIn = true;
      persistLocalProfile();
    }

    const st = journeyStore.getState();
    const fareSnap = getExpectedFareSnapshot(st);
    const inv = getInvestigationSnapshot(st);
    const routeSummary =
      st.pickup && st.destination
        ? `${st.pickup} -> ${st.destination}`
        : st.pickup || st.destination || 'Pune local trip';

    const payload = {
      vehicleType: st.vehicleCategory,
      routeSummary,
      distanceKm: st.distanceKm,
      journeyDate: (st.rideDateTime || formatLocalDateTimeInput()).slice(0, 10),
      expectedFare: fareSnap?.expectedFare ?? inv?.expectedFare ?? null,
      meterFare: st.meterReading,
      demandedFare: st.amountDemanded,
      fareDifference: inv?.absoluteDifference ?? null,
      verificationStatus: inv?.outcomeCode || 'consistent',
      tariffVersion: '2026-09-01',
    };

    const apiRes = await callStorageProtected(() =>
      fetch('/api/storage', {
        method: 'POST',
        headers: storageHeaders(),
        body: JSON.stringify({
          action: 'journey:save',
          uid: profile.uid,
          optIn: true,
          journey: payload,
        }),
      }),
    );

    const record = apiRes?.journey || {
      journeyId: `local_${Date.now().toString(36)}`,
      ...payload,
      createdAt: new Date().toISOString(),
    };

    // Deduplicate locally by journeyId or routeSummary+expectedFare+demandedFare
    const existingIdx = savedJourneys.findIndex(
      (j) =>
        j.journeyId === record.journeyId ||
        (j.routeSummary === record.routeSummary &&
          j.expectedFare === record.expectedFare &&
          j.demandedFare === record.demandedFare &&
          j.journeyDate === record.journeyDate),
    );
    if (existingIdx >= 0) {
      savedJourneys[existingIdx] = record;
    } else {
      savedJourneys.unshift(record);
    }
    writeJsonStorage(STORAGE_KEYS.journeys, savedJourneys);

    els.resultSaveToast.textContent = t(
      profile.preferredLanguage,
      'result.journeySaved',
      'Journey saved to Activity.',
    );
    els.resultSaveToast.hidden = false;
  }

  els.actionSaveJourneyBtn?.addEventListener('click', () => {
    if (!profile.historyOptIn) {
      openConfirmDialog({
        title: 'Save journey to Activity?',
        body: 'Only coarse route names and fare amounts are saved. Raw GPS coordinates, photos, and voice audio are never stored.',
        acceptLabel: 'Enable & save',
        onAccept: () => persistCurrentJourney({ optInConfirmed: true }),
      });
    } else {
      persistCurrentJourney({ optInConfirmed: true });
    }
  });

  // =========================================================
  // SCREEN 8 — RTO COMPLAINT EVENTS
  // =========================================================
  els.complaintVehicleInput?.addEventListener('input', () => {
    const raw = els.complaintVehicleInput.value.trim();
    const resolved = resolvePuneRtoJurisdiction(raw);
    const plate = resolved.validFormat && resolved.normalizedPlate ? resolved.normalizedPlate : raw.toUpperCase();
    journeyStore.updateJourney({ vehicleRegistration: plate });
  });

  els.complaintTextarea?.addEventListener('input', () => {
    complaintManuallyEdited = true;
    els.complaintResetBtn.hidden = false;
    const whatsappPhone = tariffConfig?.rto?.whatsappNumber || '918275330101';
    els.complaintWhatsappLink.href = `https://wa.me/${whatsappPhone}?text=${encodeURIComponent(
      els.complaintTextarea.value,
    )}`;
  });

  els.complaintResetBtn?.addEventListener('click', () => {
    complaintManuallyEdited = false;
    els.complaintResetBtn.hidden = true;
    renderComplaintScreen();
  });

  els.complaintCopyBtn?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(els.complaintTextarea.value);
      els.complaintFeedbackMsg.textContent = 'Complaint draft copied to clipboard.';
      els.complaintFeedbackMsg.className = 'notice-banner notice-banner-success';
      els.complaintFeedbackMsg.hidden = false;
    } catch {
      els.complaintTextarea.select();
      els.complaintFeedbackMsg.textContent = 'Draft selected. Use Copy on your device.';
      els.complaintFeedbackMsg.className = 'notice-banner';
      els.complaintFeedbackMsg.hidden = false;
    }
  });

  els.complaintWhatsappLink?.addEventListener('click', async () => {
    if (!profile.historyOptIn) return;
    const st = journeyStore.getState();
    const routeSummary =
      st.pickup && st.destination ? `${st.pickup} to ${st.destination}` : 'Pune RTO Complaint';
    const localDraft = {
      complaintId: `cmp_${Date.now().toString(36)}`,
      routeSummary,
      draftStatus: 'prepared',
      createdAt: new Date().toISOString(),
    };
    savedComplaints = [localDraft, ...savedComplaints].slice(0, 25);
    writeJsonStorage(STORAGE_KEYS.complaints, savedComplaints);

    callStorageProtected(() =>
      fetch('/api/storage', {
        method: 'POST',
        headers: storageHeaders(),
        body: JSON.stringify({
          action: 'complaint:save',
          uid: profile.uid,
          complaint: { draftStatus: 'prepared' },
        }),
      }),
    );
  });

  els.complaintShareCardBtn?.addEventListener('click', async () => {
    const st = journeyStore.getState();
    const fareSnap = getExpectedFareSnapshot(st);
    const inv = getInvestigationSnapshot(st);
    const code = inv?.outcomeCode || 'fare_discrepancy';
    const verdictTone =
      code === 'consistent'
        ? 'green'
        : code === 'exceeds_meter' || code === 'fare_discrepancy'
          ? 'red'
          : 'amber';

    els.complaintShareCardBtn.disabled = true;
    try {
      const model = buildEvidenceCardModel({
        route:
          st.pickup && st.destination
            ? `${st.pickup} to ${st.destination}`
            : 'Pune / PCMC Journey',
        vehicleNumber: st.vehicleRegistration || '',
        distanceKm: st.distanceKm,
        tariffFare: fareSnap?.expectedFare ?? inv?.expectedFare,
        fairLimit: fareSnap?.fairLimitWithDetour ?? fareSnap?.expectedFare,
        asked: st.amountDemanded,
        verdictLabel: inv?.outcomeLabel || 'Fare Verification',
        verdictTone,
        meterText: st.meterReading !== null ? `₹${st.meterReading}` : 'Not recorded',
        timestamp: st.rideDateTime,
      });

      const outcome = await shareOrDownloadEvidenceCard(model, els.complaintTextarea.value || '');
      els.complaintFeedbackMsg.className = 'notice-banner notice-banner-success';
      els.complaintFeedbackMsg.textContent =
        outcome.method === 'web-share'
          ? 'Evidence card shared.'
          : 'Downloaded metercheck-evidence.png. Attach it in WhatsApp if needed.';
      els.complaintFeedbackMsg.hidden = false;
    } catch {
      els.complaintFeedbackMsg.className = 'notice-banner notice-banner-warning';
      els.complaintFeedbackMsg.textContent =
        'Unable to export evidence image on this browser. Use Copy text or Open in WhatsApp.';
      els.complaintFeedbackMsg.hidden = false;
    } finally {
      els.complaintShareCardBtn.disabled = false;
    }
  });

  // =========================================================
  // ACTIVITY & PROFILE TAB EVENTS
  // =========================================================
  function loadSavedJourneyIntoFlow(item) {
    const parts = String(item.routeSummary || '').split(/\s*(?:->|to)\s*/i);
    const pickup = parts[0] || '';
    const destination = parts[1] || '';
    aiSupplementalExplanation = '';
    complaintManuallyEdited = false;

    journeyStore.updateJourney({
      pickup,
      destination,
      distanceKm: item.distanceKm ?? null,
      vehicleCategory: item.vehicleType === 'cab' ? 'cab' : 'auto',
      meterReading: item.meterFare ?? null,
      amountDemanded: item.demandedFare ?? null,
      upfrontAppFare: item.vehicleType === 'cab' ? item.expectedFare ?? null : null,
    });

    if (item.demandedFare !== null && item.demandedFare !== undefined) {
      navigateTo('result');
    } else if (item.distanceKm) {
      navigateTo('expected-fare');
    } else {
      navigateTo('locations');
    }
  }

  async function deleteSingleJourney(journeyId) {
    savedJourneys = savedJourneys.filter((j) => j.journeyId !== journeyId);
    writeJsonStorage(STORAGE_KEYS.journeys, savedJourneys);
    renderActivityScreen();

    if (journeyId && !String(journeyId).startsWith('local_')) {
      await callStorageProtected(() =>
        fetch(
          `/api/storage?uid=${encodeURIComponent(profile.uid)}&journeyId=${encodeURIComponent(journeyId)}`,
          { method: 'DELETE', headers: storageHeaders() },
        ),
      );
    }
  }

  els.activityStartBtn?.addEventListener('click', () => navigateTo('locations'));

  els.activityClearAllBtn?.addEventListener('click', () => {
    openConfirmDialog({
      title: 'Clear saved history?',
      body: 'This permanently deletes your saved journeys and prepared complaint drafts.',
      acceptLabel: 'Clear history',
      onAccept: async () => {
        savedJourneys = [];
        savedComplaints = [];
        writeJsonStorage(STORAGE_KEYS.journeys, []);
        writeJsonStorage(STORAGE_KEYS.complaints, []);
        renderActivityScreen();

        await callStorageProtected(() =>
          fetch(`/api/storage?uid=${encodeURIComponent(profile.uid)}&all=true`, {
            method: 'DELETE',
            headers: storageHeaders(),
          }),
        );
      },
    });
  });

  els.profileLangBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      setPreferredLanguage(btn.dataset.lang || 'en', { persist: true });
    });
  });

  els.profileSaveBtn?.addEventListener('click', async () => {
    profile.displayName = els.profileNameInput.value.trim();
    profile.isGuest = !profile.displayName;
    profile.historyOptIn = Boolean(els.profileOptinCheckbox.checked);
    await pushProfileUpdate();

    els.profileSaveStatus.textContent = 'Preferences saved.';
    els.profileSaveStatus.hidden = false;
    setTimeout(() => {
      els.profileSaveStatus.hidden = true;
    }, 2500);
  });

  els.profileOptinCheckbox?.addEventListener('change', () => {
    profile.historyOptIn = Boolean(els.profileOptinCheckbox.checked);
    pushProfileUpdate();
  });

  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    deferredInstallPrompt = event;
    if (currentScreen === 'profile') renderProfileScreen();
  });

  els.profileInstallBtn?.addEventListener('click', async () => {
    if (!deferredInstallPrompt) return;
    try {
      await deferredInstallPrompt.prompt();
      await deferredInstallPrompt.userChoice;
    } catch {
      // User dismissed prompt
    } finally {
      deferredInstallPrompt = null;
      els.profileInstallWrap.hidden = true;
    }
  });

  // Connectivity indicator
  const syncOnlineIndicator = () => {
    els.offlineStatusPill.hidden = navigator.onLine !== false;
  };
  window.addEventListener('online', syncOnlineIndicator);
  window.addEventListener('offline', syncOnlineIndicator);
  syncOnlineIndicator();

  // =========================================================
  // VOICE MODE OVERLAY (12-Bar Real Waveform + All 10 States)
  // =========================================================
  function resetWaveformBars() {
    els.voiceBars.forEach((bar) => {
      bar.style.height = '6px';
    });
  }

  function applyAgentOrVoicePayloadToJourney(payload) {
    if (!payload || typeof payload !== 'object') return false;
    let changed = false;

    if (payload.journeyState && typeof payload.journeyState === 'object') {
      const js = payload.journeyState;
      const patch = {};
      for (const k of [
        'pickup',
        'destination',
        'pickupCoords',
        'destinationCoords',
        'distanceKm',
        'durationMinutes',
        'durationText',
        'encodedPolyline',
        'routeBand',
        'rideDateTime',
        'vehicleCategory',
        'municipalZone',
        'luggageCount',
        'meterReading',
        'amountDemanded',
        'upfrontAppFare',
        'additionalCharges',
        'acSurchargeDemanded',
        'vehicleRegistration',
      ]) {
        if (js[k] !== undefined && js[k] !== null && js[k] !== '') {
          patch[k] = js[k];
          changed = true;
        }
      }
      if (changed) journeyStore.updateJourney(patch);
    }

    const assist = payload.assistResult || payload;
    const ext = assist?.extractedParams;
    if (ext && typeof ext === 'object') {
      const patch = {};
      if (ext.origin) patch.pickup = ext.origin;
      if (ext.destination) patch.destination = ext.destination;
      if (typeof ext.distanceKm === 'number' && ext.distanceKm > 0) patch.distanceKm = ext.distanceKm;
      if (typeof ext.asked === 'number' && ext.asked >= 0) patch.amountDemanded = ext.asked;
      if (typeof ext.meter === 'number' && ext.meter >= 0) patch.meterReading = ext.meter;
      if (typeof ext.upfrontAppFare === 'number' && ext.upfrontAppFare > 0) {
        patch.upfrontAppFare = ext.upfrontAppFare;
      }
      if (ext.zone === 'rural' || ext.zone === 'urban') patch.municipalZone = ext.zone;
      if (typeof ext.bags === 'number') patch.luggageCount = ext.bags;
      if (ext.rideDateTime) patch.rideDateTime = ext.rideDateTime;
      if (ext.vehicleNumber) patch.vehicleRegistration = ext.vehicleNumber;
      if (assist.mode === 'cab' || assist.mode === 'auto') patch.vehicleCategory = assist.mode;

      if (Object.keys(patch).length > 0) {
        journeyStore.updateJourney(patch);
        changed = true;
      }
    }

    syncMapFromState({ fit: true });
    return changed;
  }

  function renderVoiceExtractedCard() {
    const st = journeyStore.getState();
    const parts = [];
    if (st.pickup || st.destination) {
      parts.push(`${st.pickup || 'Pickup'} to ${st.destination || 'Destination'}`);
    }
    if (st.distanceKm) parts.push(`${st.distanceKm} km`);
    const exp = getExpectedFareSnapshot(st)?.expectedFare;
    if (exp !== null && exp !== undefined) parts.push(`Expected ₹${exp}`);
    if (st.amountDemanded !== null) parts.push(`Demanded ₹${st.amountDemanded}`);

    if (parts.length > 0) {
      els.voiceExtractedSummary.textContent = parts.join(' · ');
      els.voiceExtractedCard.hidden = false;
      els.voiceConfirmJourneyBtn.hidden = false;
    } else {
      els.voiceExtractedCard.hidden = true;
      els.voiceConfirmJourneyBtn.hidden = true;
    }
  }

  const voiceController =
    typeof VoiceModule.createVoiceController === 'function'
      ? VoiceModule.createVoiceController({
          getLanguage: () => profile.preferredLanguage,
          getMode: () => journeyStore.getState().vehicleCategory,
          getContext: () => buildLegacyContextFromState(journeyStore.getState()),
          getJourneyState: () => journeyStore.getState(),
          ttsEnabled: false,
          silenceDurationMs: 900,
          maxRecordingMs: 8500,
          maxClientRetries: 1,
          onStateChange: (state) => {
            const lang = profile.preferredLanguage;
            const fallbackLabel = VOICE_STATE_FALLBACK_LABELS[state] || 'Idle';
            els.voiceStatePill.textContent = t(lang, `voice.state.${state}`, fallbackLabel);

            const isError = state === 'error';
            const isActive = state === 'listening' || state === 'speaking';
            els.voiceStatePill.className = isError
              ? 'status-pill status-pill-error'
              : isActive
                ? 'status-pill status-pill-success'
                : 'status-pill status-pill-neutral';

            els.voiceRetryBtn.hidden = !isError;

            if (state === 'listening') {
              els.voicePrimaryMicLabel.textContent = 'Finish speaking';
            } else if (state === 'processing' || state === 'connecting') {
              els.voicePrimaryMicLabel.textContent = t(lang, 'voice.state.processing', 'Processing');
            } else {
              els.voicePrimaryMicLabel.textContent = 'Tap to speak';
            }

            if (state !== 'listening' && state !== 'speaking') {
              resetWaveformBars();
            }
          },
          onAudioLevel: ({ bars }) => {
            if (!Array.isArray(bars)) return;
            els.voiceBars.forEach((barEl, idx) => {
              const norm = Math.max(0, Math.min(1, Number(bars[idx] || 0)));
              const px = Math.round(6 + norm * 40);
              barEl.style.height = `${px}px`;
            });
          },
          onTranscript: (text) => {
            if (text) {
              els.voiceUserTranscript.textContent = text;
            }
          },
          onVoiceResult: (data) => {
            els.voiceErrorMsg.hidden = true;
            if (data?.language && data.language !== profile.preferredLanguage) {
              setPreferredLanguage(data.language, { persist: true });
            }
            const replyText =
              data?.spokenReply || data?.assistResult?.reply || data?.assistResult?.summary || '';
            if (replyText) {
              els.voiceAssistantReply.textContent = replyText;
              els.voiceAssistantReply.hidden = false;
            }
            if (['decline', 'clarify'].includes(data.intent?.action)) {
              els.voiceExtractedCard.hidden = true;
              els.voiceConfirmJourneyBtn.hidden = true;
              return;
            }
            applyAgentOrVoicePayloadToJourney(data);
            renderVoiceExtractedCard();
          },
          onError: (err) => {
            resetWaveformBars();
            els.voiceErrorMsg.textContent =
              err?.message || 'Microphone unavailable. You can switch to text below.';
            els.voiceErrorMsg.hidden = false;
          },
        })
      : null;

  function openVoiceOverlay() {
    els.voiceOverlay.hidden = false;
    els.voiceErrorMsg.hidden = true;
    resetWaveformBars();
    renderVoiceExtractedCard();
    els.voicePrimaryMicBtn.focus();
  }

  function closeVoiceOverlay() {
    voiceController?.closeSession?.();
    voiceController?.stopListening?.({ cancel: true });
    voiceController?.stopSpeaking?.();
    resetWaveformBars();
    els.voiceOverlay.hidden = true;
  }

  els.voiceCloseBtn?.addEventListener('click', closeVoiceOverlay);

  els.voiceLangBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      setPreferredLanguage(btn.dataset.lang || 'en', { persist: true });
    });
  });

  els.voicePrimaryMicBtn?.addEventListener('click', () => {
    if (!voiceController) return;
    els.voiceErrorMsg.hidden = true;
    const st = voiceController.getState();
    if (st === 'listening') {
      voiceController.stopListening({ cancel: false });
    } else {
      voiceController.startListening();
    }
  });

  els.voiceStopActionBtn?.addEventListener('click', () => {
    if (!voiceController) return;
    voiceController.stopListening({ cancel: true });
    voiceController.stopSpeaking();
    resetWaveformBars();
  });

  els.voiceRetryBtn?.addEventListener('click', () => {
    els.voiceErrorMsg.hidden = true;
    voiceController?.retry?.();
  });

  els.voiceMuteBtn?.addEventListener('click', () => {
    if (!voiceController) return;
    const nextMuted = !voiceController.isMuted();
    voiceController.setMuted(nextMuted);
    els.voiceMuteBtn.setAttribute('aria-pressed', String(nextMuted));
    els.voiceMuteLabel.textContent = nextMuted
      ? t(profile.preferredLanguage, 'voice.unmute', 'Unmute')
      : t(profile.preferredLanguage, 'voice.mute', 'Mute');
  });

  els.voiceSwitchTextBtn?.addEventListener('click', () => {
    els.voiceTextForm.hidden = !els.voiceTextForm.hidden;
    if (!els.voiceTextForm.hidden) {
      els.voiceTextInput.focus();
    }
  });

  async function handleVoiceTextSubmit(e) {
    e?.preventDefault();
    const text = els.voiceTextInput.value.trim();
    if (!text || !voiceController?.submitText) return;
    els.voiceTextInput.value = '';
    els.voiceUserTranscript.textContent = text;
    await voiceController.submitText(text);
  }

  els.voiceTextForm?.addEventListener('submit', handleVoiceTextSubmit);
  els.voiceTextSendBtn?.addEventListener('click', handleVoiceTextSubmit);

  els.voiceConfirmJourneyBtn?.addEventListener('click', async () => {
    voiceController?.confirmDetails?.();
    closeVoiceOverlay();

    const st = journeyStore.getState();
    if (st.pickup && st.destination && !st.distanceKm) {
      await fetchRouteForCurrentLocations({ navigateOnSuccess: false });
    }
    const refreshed = journeyStore.getState();
    if (refreshed.amountDemanded !== null) {
      navigateTo('result');
    } else if (refreshed.distanceKm || refreshed.vehicleCategory === 'cab') {
      navigateTo('expected-fare');
    } else {
      navigateTo('locations');
    }
  });

  // =========================================================
  // MULTI-TURN AI CHAT DRAWER ("Ask MeterCheck AI")
  // =========================================================
  function appendChatBubble(role, text) {
    if (!text) return;
    const div = document.createElement('div');
    div.className = `chat-bubble ${role === 'user' ? 'chat-bubble-user' : 'chat-bubble-assistant'}`;
    div.textContent = text;
    els.aiChatMessages.appendChild(div);
    els.aiChatMessages.scrollTop = els.aiChatMessages.scrollHeight;
  }

  function openAiChatDrawer() {
    els.aiChatDrawer.hidden = false;
    els.aiDrawerUndoBtn.hidden = !journeyStore.canUndo();
    if (els.aiChatMessages.children.length === 0) {
      const inv = getInvestigationSnapshot();
      appendChatBubble(
        'assistant',
        inv?.explanation ||
          'Ask about Pune & PCMC RTO rules, night windows, luggage charges, or adjust any detail of your journey.',
      );
    }
    els.aiChatInput.focus();
  }

  function closeAiChatDrawer() {
    els.aiChatDrawer.hidden = true;
  }

  els.aiDrawerCloseBtn?.addEventListener('click', closeAiChatDrawer);

  els.aiDrawerUndoBtn?.addEventListener('click', () => {
    journeyStore.undo();
    appendChatBubble('assistant', 'Reverted the last journey change.');
    els.aiDrawerUndoBtn.hidden = !journeyStore.canUndo();
  });

  els.aiChatForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const query = els.aiChatInput.value.trim();
    if (!query) return;

    els.aiChatInput.value = '';
    appendChatBubble('user', query);
    els.aiChatSendBtn.disabled = true;

    const chatToken = journeyStore.nextAsyncToken('chat');
    try {
      const st = journeyStore.getState();
      const res = await fetch('/api/agent/assist', {
        method: 'POST',
        headers: storageHeaders(),
        body: JSON.stringify({
          query,
          language: profile.preferredLanguage,
          mode: st.vehicleCategory,
          journeyState: st,
          context: buildLegacyContextFromState(st),
          ...(profile.uid && profile.sessionToken ? { uid: profile.uid } : {}),
        }),
      });
      if (!journeyStore.isLatestToken('chat', chatToken)) return;
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        appendChatBubble(
          'assistant',
          data.error || 'Unable to reach MeterCheck AI right now. Deterministic fare summary remains active.',
        );
        return;
      }

      if (!['decline', 'clarify'].includes(data.intent?.action)) {
        applyAgentOrVoicePayloadToJourney(data);
      }
      const reply = data.reply || data.summary || 'Updated journey details.';
      appendChatBubble('assistant', reply);
    } catch {
      appendChatBubble(
        'assistant',
        'Network unavailable. Your local Pune RTO fare calculation remains active.',
      );
    } finally {
      els.aiChatSendBtn.disabled = false;
    }
  });

  // Escape key closes active modal/drawer cleanly
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!els.confirmDialog.hidden) closeConfirmDialog();
    else if (!els.voiceOverlay.hidden) closeVoiceOverlay();
    else if (!els.aiChatDrawer.hidden) closeAiChatDrawer();
  });

  window.addEventListener('resize', () => mapView.resize());

  // =========================================================
  // INITIAL BOOT SEQUENCE (Studio Landing, ?source=pwa, Returning User -> Screen 2)
  // =========================================================
  setPreferredLanguage(profile.preferredLanguage, { persist: false });

  const searchParams = new URLSearchParams(window.location.search || '');
  const isPwaLaunch =
    searchParams.get('source') === 'pwa' ||
    Boolean(window.matchMedia?.('(display-mode: standalone)')?.matches);
  const forceLanding = searchParams.get('landing') === '1';

  if (profile.onboarded && !forceLanding) {
    navigateTo('home');
    syncFromRemoteStorage();
  } else if (isPwaLaunch && !forceLanding) {
    navigateTo('welcome');
    els.welcomeSplash.hidden = false;
    els.welcomeOnboarding.hidden = true;
    const reducedMotion = Boolean(
      window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches,
    );
    const splashDurationMs = reducedMotion ? 0 : 900;
    if (splashDurationMs === 0) {
      showOnboardingForm('home');
    } else {
      setTimeout(() => {
        if (currentScreen === 'welcome' && !profile.onboarded) {
          showOnboardingForm('home');
        }
      }, splashDurationMs);
    }
  } else {
    navigateTo('welcome');
    els.welcomeSplash.hidden = false;
    els.welcomeOnboarding.hidden = true;
  }
}

initApp();
