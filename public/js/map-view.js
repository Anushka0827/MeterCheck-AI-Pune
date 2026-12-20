/**
 * @file public/js/map-view.js
 * @description Consumer-grade interactive map view for MeterCheck (Pune & PCMC).
 * Fetches `GET /api/maps-config`. When `googleMapsEnabled && browserApiKey` is returned,
 * dynamically loads Google Maps JS API (`libraries=geometry`) with a minimal monochrome
 * Uber-inspired map style, custom black SVG Pickup (circle) & Destination (square) draggable
 * markers, `#111111` route Polyline, and automatic `fitBounds`.
 * Seamlessly falls back to Leaflet (`window.L`) with Carto Positron / OSM light tiles when
 * `browserApiKey` is absent or Google Maps JS fails to load — never fabricating coordinates,
 * distances, or durations.
 */

const PUNE_DEFAULT_CENTER = Object.freeze({
  lat: 18.5204,
  lng: 73.8567,
  zoom: 12,
});

const UBER_MONOCHROME_MAP_STYLES = [
  { elementType: 'geometry', stylers: [{ color: '#f5f5f5' }] },
  { elementType: 'labels.icon', stylers: [{ visibility: 'off' }] },
  { elementType: 'labels.text.fill', stylers: [{ color: '#626262' }] },
  { elementType: 'labels.text.stroke', stylers: [{ color: '#ffffff' }] },
  {
    featureType: 'administrative.land_parcel',
    elementType: 'labels.text.fill',
    stylers: [{ color: '#9ca3af' }],
  },
  {
    featureType: 'poi',
    elementType: 'geometry',
    stylers: [{ color: '#eeeeee' }],
  },
  {
    featureType: 'poi',
    elementType: 'labels.text',
    stylers: [{ visibility: 'simplified' }],
  },
  {
    featureType: 'poi.business',
    stylers: [{ visibility: 'off' }],
  },
  {
    featureType: 'poi.park',
    elementType: 'geometry',
    stylers: [{ color: '#e9ece9' }],
  },
  {
    featureType: 'road',
    elementType: 'geometry',
    stylers: [{ color: '#ffffff' }],
  },
  {
    featureType: 'road.arterial',
    elementType: 'geometry.stroke',
    stylers: [{ color: '#e5e7eb' }],
  },
  {
    featureType: 'road.highway',
    elementType: 'geometry',
    stylers: [{ color: '#e2e5e9' }],
  },
  {
    featureType: 'road.highway',
    elementType: 'geometry.stroke',
    stylers: [{ color: '#cfd4dc' }],
  },
  {
    featureType: 'road.local',
    elementType: 'labels.text.fill',
    stylers: [{ color: '#7b818a' }],
  },
  {
    featureType: 'transit.line',
    elementType: 'geometry',
    stylers: [{ color: '#dfe3e8' }],
  },
  {
    featureType: 'transit.station',
    stylers: [{ visibility: 'simplified' }],
  },
  {
    featureType: 'water',
    elementType: 'geometry',
    stylers: [{ color: '#d8dee6' }],
  },
  {
    featureType: 'water',
    elementType: 'labels.text.fill',
    stylers: [{ color: '#626262' }],
  },
];

// Crisp custom monochrome SVGs (Pickup = black circle + white inner dot; Destination = black square + white inner square)
const PICKUP_MARKER_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="28" height="28" viewBox="0 0 28 28"><circle cx="14" cy="14" r="11" fill="#111111" stroke="#FFFFFF" stroke-width="2.5"/><circle cx="14" cy="14" r="3.8" fill="#FFFFFF"/></svg>`;

const DESTINATION_MARKER_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="28" height="28" viewBox="0 0 28 28"><rect x="3" y="3" width="22" height="22" rx="4" fill="#111111" stroke="#FFFFFF" stroke-width="2.5"/><rect x="10.2" y="10.2" width="7.6" height="7.6" rx="1" fill="#FFFFFF"/></svg>`;

const PICKUP_SVG_DATA_URL = `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(PICKUP_MARKER_SVG)}`;
const DESTINATION_SVG_DATA_URL = `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(DESTINATION_MARKER_SVG)}`;

let googleMapsLoaderPromise = null;

/**
 * Decode an encoded polyline string into an array of `{ lat, lng }` points.
 * @param {string} encoded
 * @returns {Array<{ lat: number, lng: number }>}
 */
export function decodeEncodedPolyline(encoded) {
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

    const pLat = lat / 1e5;
    const pLng = lng / 1e5;
    if (Number.isFinite(pLat) && Number.isFinite(pLng)) {
      points.push({ lat: pLat, lng: pLng });
    }
  }
  return points;
}

function isValidCoordPair(coords) {
  return Boolean(
    coords &&
      typeof coords === 'object' &&
      typeof coords.lat === 'number' &&
      typeof coords.lng === 'number' &&
      Number.isFinite(coords.lat) &&
      Number.isFinite(coords.lng) &&
      Math.abs(coords.lat) <= 90 &&
      Math.abs(coords.lng) <= 180,
  );
}

/**
 * Dynamically load Google Maps JS API (`libraries=geometry`) with auth-failure and timeout guards.
 * @param {string} browserApiKey
 * @param {{ language?: string, region?: string }} [opts]
 */
function loadGoogleMapsScript(browserApiKey, { language = 'en', region = 'IN' } = {}) {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return Promise.reject(new Error('Browser DOM unavailable'));
  }
  if (window.google?.maps?.Map) {
    return Promise.resolve(window.google.maps);
  }
  if (googleMapsLoaderPromise) {
    return googleMapsLoaderPromise;
  }

  googleMapsLoaderPromise = new Promise((resolve, reject) => {
    let settled = false;
    const prevAuthFailure = window.gm_authFailure;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      googleMapsLoaderPromise = null;
      reject(err);
    };

    const succeed = () => {
      if (settled) return;
      if (window.google?.maps?.Map) {
        settled = true;
        resolve(window.google.maps);
      } else {
        fail(new Error('Google Maps initialized without Map constructor'));
      }
    };

    const timer = setTimeout(() => {
      fail(new Error('Google Maps script load timed out'));
    }, 6500);

    window.gm_authFailure = (...args) => {
      clearTimeout(timer);
      if (typeof prevAuthFailure === 'function') {
        try {
          prevAuthFailure(...args);
        } catch {
          // Ignore upstream handler error
        }
      }
      fail(new Error('Google Maps API key authentication failed'));
    };

    const callbackName = `__mcGoogleMapsInit_${Date.now().toString(36)}`;
    window[callbackName] = () => {
      clearTimeout(timer);
      try {
        delete window[callbackName];
      } catch {
        window[callbackName] = undefined;
      }
      succeed();
    };

    const params = new URLSearchParams({
      key: browserApiKey,
      libraries: 'geometry',
      region: region || 'IN',
      language: language || 'en',
      callback: callbackName,
    });

    const script = document.createElement('script');
    script.src = `https://maps.googleapis.com/maps/api/js?${params.toString()}`;
    script.async = true;
    script.defer = true;
    script.onerror = () => {
      clearTimeout(timer);
      try {
        delete window[callbackName];
      } catch {
        window[callbackName] = undefined;
      }
      fail(new Error('Failed to load Google Maps JS SDK'));
    };

    document.head.appendChild(script);
  });

  return googleMapsLoaderPromise;
}

/**
 * Wait briefly for deferred Leaflet (`window.L`) script if still loading.
 * @param {number} [timeoutMs=3000]
 */
function waitForLeaflet(timeoutMs = 3000) {
  if (typeof window === 'undefined') return Promise.resolve(null);
  if (window.L && typeof window.L.map === 'function') return Promise.resolve(window.L);

  return new Promise((resolve) => {
    const start = Date.now();
    const check = () => {
      if (window.L && typeof window.L.map === 'function') {
        resolve(window.L);
        return;
      }
      if (Date.now() - start >= timeoutMs) {
        resolve(null);
        return;
      }
      setTimeout(check, 80);
    };
    check();
  });
}

async function fetchMapsClientConfig(fetchFn) {
  if (typeof fetchFn !== 'function') return null;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), 3500) : null;
  try {
    const res = await fetchFn('/api/maps-config', {
      method: 'GET',
      headers: { Accept: 'application/json' },
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Create an interactive Google Maps (with seamless Leaflet Positron/OSM fallback) controller.
 *
 * @param {HTMLElement | null} containerEl
 * @param {object} [options]
 * @param {(event: { type: 'pickup' | 'destination', lat: number, lng: number, source: 'drag' | 'map-click' }) => void} [options.onPinChange]
 * @param {typeof fetch} [options.fetchFn]
 */
export function createMapView(containerEl, { onPinChange, fetchFn } = {}) {
  const effectiveFetch =
    fetchFn || (typeof fetch === 'function' ? fetch.bind(globalThis) : null);

  let provider = 'uninitialized';
  let destroyed = false;
  let pinSelectionMode = null; // 'pickup' | 'destination' | null

  let state = {
    pickupCoords: null,
    destinationCoords: null,
    pickupLabel: '',
    destinationLabel: '',
    encodedPolyline: '',
  };

  // Google Maps instances
  let gmap = null;
  let gmapsApi = null;
  let gPickupMarker = null;
  let gDestMarker = null;
  let dark=globalThis.document?.documentElement?.dataset?.theme==='dark'
  const styles=()=>dark?[
  {elementType:'geometry',stylers:[{color:'#212c3a'}]},
  {elementType:'labels.text.stroke',stylers:[{color:'#18212e'}]},
  {elementType:'labels.text.fill',stylers:[{color:'#c2d2df'}]},
  {featureType:'road',elementType:'geometry',stylers:[{color:'#42536a'}]},
  {featureType:'road.highway',elementType:'geometry',stylers:[{color:'#657995'}]},
  {featureType:'poi.park',elementType:'geometry',stylers:[{color:'#183f37'}]},
  {featureType:'water',elementType:'geometry',stylers:[{color:'#0c1829'}]},
  {featureType:'poi',elementType:'labels.icon',stylers:[{visibility:'off'}]}
  ]:UBER_MONOCHROME_MAP_STYLES
  let gPolyline = null;
  let gMapClickListener = null;

  // Leaflet instances
  let lmap = null;
  let L = null;
  let lPickupMarker = null;
  let lDestMarker = null;
  let lPolyline = null;

  function emitPinChange(type, lat, lng, source) {
    if (destroyed || typeof onPinChange !== 'function') return;
    const cleanLat = Number(Number(lat).toFixed(6));
    const cleanLng = Number(Number(lng).toFixed(6));
    if (!Number.isFinite(cleanLat) || !Number.isFinite(cleanLng)) return;
    onPinChange({ type, lat: cleanLat, lng: cleanLng, source });
  }

  function syncCursorStyle() {
    if (!containerEl) return;
    containerEl.classList.toggle('is-pinning', Boolean(pinSelectionMode));
    if (gmap) {
      gmap.setOptions({
        draggableCursor: pinSelectionMode ? 'crosshair' : null,
      });
    }
  }

  function renderGoogleState({ fit = false } = {}) {
    if (!gmap || !gmapsApi) return;

    // 1. Pickup marker (black circle)
    if (isValidCoordPair(state.pickupCoords)) {
      const pos = { lat: state.pickupCoords.lat, lng: state.pickupCoords.lng };
      if (!gPickupMarker) {
        gPickupMarker = new gmapsApi.Marker({
          position: pos,
          map: gmap,
          draggable: true,
          title: state.pickupLabel || 'Pickup',
          icon: {
            url: PICKUP_SVG_DATA_URL,
            scaledSize: new gmapsApi.Size(28, 28),
            anchor: new gmapsApi.Point(14, 14),
          },
          zIndex: 20,
        });
        gPickupMarker.addListener('dragend', () => {
          const nextPos = gPickupMarker.getPosition();
          if (nextPos) {
            const lat = nextPos.lat();
            const lng = nextPos.lng();
            state.pickupCoords = { lat, lng };
            emitPinChange('pickup', lat, lng, 'drag');
          }
        });
      } else {
        gPickupMarker.setPosition(pos);
        gPickupMarker.setTitle(state.pickupLabel || 'Pickup');
        if (!gPickupMarker.getMap()) gPickupMarker.setMap(gmap);
      }
    } else if (gPickupMarker) {
      gPickupMarker.setMap(null);
    }

    // 2. Destination marker (black square)
    if (isValidCoordPair(state.destinationCoords)) {
      const pos = { lat: state.destinationCoords.lat, lng: state.destinationCoords.lng };
      if (!gDestMarker) {
        gDestMarker = new gmapsApi.Marker({
          position: pos,
          map: gmap,
          draggable: true,
          title: state.destinationLabel || 'Destination',
          icon: {
            url: DESTINATION_SVG_DATA_URL,
            scaledSize: new gmapsApi.Size(28, 28),
            anchor: new gmapsApi.Point(14, 14),
          },
          zIndex: 21,
        });
        gDestMarker.addListener('dragend', () => {
          const nextPos = gDestMarker.getPosition();
          if (nextPos) {
            const lat = nextPos.lat();
            const lng = nextPos.lng();
            state.destinationCoords = { lat, lng };
            emitPinChange('destination', lat, lng, 'drag');
          }
        });
      } else {
        gDestMarker.setPosition(pos);
        gDestMarker.setTitle(state.destinationLabel || 'Destination');
        if (!gDestMarker.getMap()) gDestMarker.setMap(gmap);
      }
    } else if (gDestMarker) {
      gDestMarker.setMap(null);
    }

    // 3. Route polyline (#111111)
    if (gPolyline) {
      gPolyline.setMap(null);
      gPolyline = null;
    }

    let pathPoints = [];
    if (state.encodedPolyline) {
      if (gmapsApi.geometry?.encoding?.decodePath) {
        try {
          const decoded = gmapsApi.geometry.encoding.decodePath(state.encodedPolyline);
          pathPoints = decoded.map((pt) => ({ lat: pt.lat(), lng: pt.lng() }));
        } catch {
          pathPoints = decodeEncodedPolyline(state.encodedPolyline);
        }
      } else {
        pathPoints = decodeEncodedPolyline(state.encodedPolyline);
      }
    }

    if (pathPoints.length > 1) {
      gPolyline = new gmapsApi.Polyline({
        path: pathPoints,
        geodesic: true,
        strokeColor: dark?'#76bdff':'#2563eb',
        strokeOpacity: 0.95,
        strokeWeight: 4.5,
        map: gmap,
        zIndex: 10,
      });
    }

    // 4. Fit bounds when requested
    if (fit) {
      if (pathPoints.length > 1) {
        const bounds = new gmapsApi.LatLngBounds();
        for (const pt of pathPoints) bounds.extend(pt);
        if (isValidCoordPair(state.pickupCoords)) bounds.extend(state.pickupCoords);
        if (isValidCoordPair(state.destinationCoords)) bounds.extend(state.destinationCoords);
        gmap.fitBounds(bounds, { top: 44, right: 44, bottom: 44, left: 44 });
      } else if (isValidCoordPair(state.pickupCoords) && isValidCoordPair(state.destinationCoords)) {
        const bounds = new gmapsApi.LatLngBounds();
        bounds.extend(state.pickupCoords);
        bounds.extend(state.destinationCoords);
        gmap.fitBounds(bounds, { top: 48, right: 48, bottom: 48, left: 48 });
      } else if (isValidCoordPair(state.pickupCoords)) {
        gmap.panTo(state.pickupCoords);
        gmap.setZoom(15);
      } else if (isValidCoordPair(state.destinationCoords)) {
        gmap.panTo(state.destinationCoords);
        gmap.setZoom(15);
      }
    }
  }

  function makeLeafletSvgIcon(svgMarkup, className) {
    return L.divIcon({
      className: `mc-map-marker ${className}`,
      html: svgMarkup,
      iconSize: [28, 28],
      iconAnchor: [14, 14],
    });
  }

  function renderLeafletState({ fit = false } = {}) {
    if (!lmap || !L) return;

    // 1. Pickup marker
    if (isValidCoordPair(state.pickupCoords)) {
      const latLng = [state.pickupCoords.lat, state.pickupCoords.lng];
      if (!lPickupMarker) {
        lPickupMarker = L.marker(latLng, {
          draggable: true,
          icon: makeLeafletSvgIcon(PICKUP_MARKER_SVG, 'mc-marker-pickup'),
          title: state.pickupLabel || 'Pickup',
        }).addTo(lmap);
        lPickupMarker.on('dragend', () => {
          const pos = lPickupMarker.getLatLng();
          state.pickupCoords = { lat: pos.lat, lng: pos.lng };
          emitPinChange('pickup', pos.lat, pos.lng, 'drag');
        });
      } else {
        lPickupMarker.setLatLng(latLng);
      }
    } else if (lPickupMarker) {
      lmap.removeLayer(lPickupMarker);
      lPickupMarker = null;
    }

    // 2. Destination marker
    if (isValidCoordPair(state.destinationCoords)) {
      const latLng = [state.destinationCoords.lat, state.destinationCoords.lng];
      if (!lDestMarker) {
        lDestMarker = L.marker(latLng, {
          draggable: true,
          icon: makeLeafletSvgIcon(DESTINATION_MARKER_SVG, 'mc-marker-destination'),
          title: state.destinationLabel || 'Destination',
        }).addTo(lmap);
        lDestMarker.on('dragend', () => {
          const pos = lDestMarker.getLatLng();
          state.destinationCoords = { lat: pos.lat, lng: pos.lng };
          emitPinChange('destination', pos.lat, pos.lng, 'drag');
        });
      } else {
        lDestMarker.setLatLng(latLng);
      }
    } else if (lDestMarker) {
      lmap.removeLayer(lDestMarker);
      lDestMarker = null;
    }

    // 3. Route polyline (#111111)
    if (lPolyline) {
      lmap.removeLayer(lPolyline);
      lPolyline = null;
    }

    const decoded = decodeEncodedPolyline(state.encodedPolyline);
    if (decoded.length > 1) {
      const latLngs = decoded.map((p) => [p.lat, p.lng]);
      lPolyline = L.polyline(latLngs, {
        color: dark?'#76bdff':'#2563eb',
        weight: 4.5,
        opacity: 0.94,
        lineCap: 'round',
        lineJoin: 'round',
      }).addTo(lmap);
    }

    // 4. Fit bounds
    if (fit) {
      if (lPolyline) {
        lmap.fitBounds(lPolyline.getBounds(), { padding: [38, 38], maxZoom: 16 });
      } else if (isValidCoordPair(state.pickupCoords) && isValidCoordPair(state.destinationCoords)) {
        lmap.fitBounds(
          [
            [state.pickupCoords.lat, state.pickupCoords.lng],
            [state.destinationCoords.lat, state.destinationCoords.lng],
          ],
          { padding: [42, 42], maxZoom: 16 },
        );
      } else if (isValidCoordPair(state.pickupCoords)) {
        lmap.setView([state.pickupCoords.lat, state.pickupCoords.lng], 15);
      } else if (isValidCoordPair(state.destinationCoords)) {
        lmap.setView([state.destinationCoords.lat, state.destinationCoords.lng], 15);
      }
    }
  }

  function renderCurrentState(opts = {}) {
    if (provider === 'google') {
      renderGoogleState(opts);
    } else if (provider === 'leaflet') {
      renderLeafletState(opts);
    }
  }

  async function initGoogleMap(center, mapsCfg) {
    const gmaps = await loadGoogleMapsScript(mapsCfg.browserApiKey, {
      language: mapsCfg.language || 'en',
      region: mapsCfg.region || 'IN',
    });
    if (destroyed || !containerEl) return false;

    containerEl.innerHTML = '';
    gmapsApi = gmaps;
    gmap = new gmaps.Map(containerEl, {
      center: { lat: center.lat, lng: center.lng },
      zoom: center.zoom,
      styles: styles(),
      disableDefaultUI: true,
      zoomControl: true,
      clickableIcons: false,
      gestureHandling: 'greedy',
      mapTypeControl: false,
      streetViewControl: false,
      fullscreenControl: false,
    });

    gMapClickListener = gmap.addListener('click', (event) => {
      if (!pinSelectionMode || !event?.latLng) return;
      const lat = event.latLng.lat();
      const lng = event.latLng.lng();
      if (pinSelectionMode === 'pickup') {
        state.pickupCoords = { lat, lng };
      } else {
        state.destinationCoords = { lat, lng };
      }
      renderGoogleState({ fit: false });
      emitPinChange(pinSelectionMode, lat, lng, 'map-click');
    });

    provider = 'google';
    syncCursorStyle();
    renderGoogleState({ fit: Boolean(state.encodedPolyline || (state.pickupCoords && state.destinationCoords)) });
    return true;
  }

  async function initLeafletFallback(center) {
    const leaflet = await waitForLeaflet(3000);
    if (destroyed || !containerEl || !leaflet) return false;

    containerEl.innerHTML = '';
    L = leaflet;
    lmap = L.map(containerEl, {
      zoomControl: true,
      attributionControl: true,
    }).setView([center.lat, center.lng], center.zoom);

    const positronLayer = L.tileLayer(
      'https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png',
      {
        maxZoom: 19,
        subdomains: 'abcd',
        attribution: '&copy; OpenStreetMap &copy; CARTO',
      },
    );

    let fallbackSwitched = false;
    positronLayer.on('tileerror', () => {
      if (fallbackSwitched || !lmap) return;
      fallbackSwitched = true;
      try {
        lmap.removeLayer(positronLayer);
      } catch {
        // Ignore layer removal race
      }
      L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 19,
        attribution: '&copy; OpenStreetMap contributors',
      }).addTo(lmap);
    });

    positronLayer.addTo(lmap);

    lmap.on('click', (event) => {
      if (!pinSelectionMode || !event?.latlng) return;
      const { lat, lng } = event.latlng;
      if (pinSelectionMode === 'pickup') {
        state.pickupCoords = { lat, lng };
      } else {
        state.destinationCoords = { lat, lng };
      }
      renderLeafletState({ fit: false });
      emitPinChange(pinSelectionMode, lat, lng, 'map-click');
    });

    provider = 'leaflet';
    syncCursorStyle();
    renderLeafletState({ fit: Boolean(state.encodedPolyline || (state.pickupCoords && state.destinationCoords)) });
    setTimeout(() => {
      if (!destroyed && lmap) lmap.invalidateSize();
    }, 120);
    return true;
  }

  function renderOfflinePlaceholder() {
    if (!containerEl || destroyed) return;
    provider = 'offline';
    containerEl.innerHTML = '';
    const msg = document.createElement('div');
    msg.className = 'mc-map-offline-note';
    msg.textContent =
      'Interactive map unavailable offline. Enter Pune pickup and destination to calculate fare.';
    containerEl.appendChild(msg);
  }

  const ready = (async () => {
    if (!containerEl || typeof window === 'undefined') {
      provider = 'offline';
      return { provider };
    }

    const cfg = await fetchMapsClientConfig(effectiveFetch);
    const center = {
      lat: Number.isFinite(Number(cfg?.defaultCenter?.lat))
        ? Number(cfg.defaultCenter.lat)
        : PUNE_DEFAULT_CENTER.lat,
      lng: Number.isFinite(Number(cfg?.defaultCenter?.lng))
        ? Number(cfg.defaultCenter.lng)
        : PUNE_DEFAULT_CENTER.lng,
      zoom: Number.isFinite(Number(cfg?.defaultCenter?.zoom))
        ? Number(cfg.defaultCenter.zoom)
        : PUNE_DEFAULT_CENTER.zoom,
    };

    if (cfg?.googleMapsEnabled && typeof cfg.browserApiKey === 'string' && cfg.browserApiKey.trim()) {
      try {
        const ok = await initGoogleMap(center, cfg);
        if (ok) return { provider };
      } catch {
        // Seamlessly fall back to Leaflet on missing/restricted key or network block
      }
    }

    const leafletOk = await initLeafletFallback(center);
    if (!leafletOk) {
      renderOfflinePlaceholder();
    }
    return { provider };
  })();

  return Object.freeze({
    ready,
    setTheme(enabled){
      dark=enabled
      gmap?.setOptions({styles:styles()})
      gPolyline?.setOptions({strokeColor:dark?'#76bdff':'#2563eb'})
      lPolyline?.setStyle({color:dark?'#76bdff':'#2563eb'})
    },
    getProvider() {
      return provider;
    },
    setPins({
      pickupCoords = state.pickupCoords,
      destinationCoords = state.destinationCoords,
      pickupLabel = state.pickupLabel,
      destinationLabel = state.destinationLabel,
      fit = false,
    } = {}) {
      state.pickupCoords = isValidCoordPair(pickupCoords)
        ? { lat: pickupCoords.lat, lng: pickupCoords.lng }
        : null;
      state.destinationCoords = isValidCoordPair(destinationCoords)
        ? { lat: destinationCoords.lat, lng: destinationCoords.lng }
        : null;
      state.pickupLabel = String(pickupLabel || '');
      state.destinationLabel = String(destinationLabel || '');
      renderCurrentState({ fit });
    },
    setRoute({
      encodedPolyline = '',
      pickupCoords = state.pickupCoords,
      destinationCoords = state.destinationCoords,
      pickupLabel = state.pickupLabel,
      destinationLabel = state.destinationLabel,
      fit = true,
    } = {}) {
      state.encodedPolyline = typeof encodedPolyline === 'string' ? encodedPolyline : '';
      state.pickupCoords = isValidCoordPair(pickupCoords)
        ? { lat: pickupCoords.lat, lng: pickupCoords.lng }
        : null;
      state.destinationCoords = isValidCoordPair(destinationCoords)
        ? { lat: destinationCoords.lat, lng: destinationCoords.lng }
        : null;
      state.pickupLabel = String(pickupLabel || '');
      state.destinationLabel = String(destinationLabel || '');
      renderCurrentState({ fit });
    },
    clearRoute() {
      state.encodedPolyline = '';
      renderCurrentState({ fit: false });
    },
    clearAll() {
      state.pickupCoords = null;
      state.destinationCoords = null;
      state.pickupLabel = '';
      state.destinationLabel = '';
      state.encodedPolyline = '';
      renderCurrentState({ fit: false });
    },
    setPinSelectionMode(mode) {
      pinSelectionMode = mode === 'pickup' || mode === 'destination' ? mode : null;
      syncCursorStyle();
      return pinSelectionMode;
    },
    getPinSelectionMode() {
      return pinSelectionMode;
    },
    panTo(coords, zoom = 15) {
      if (!isValidCoordPair(coords)) return;
      if (provider === 'google' && gmap) {
        gmap.panTo(coords);
        if (Number.isFinite(zoom)) gmap.setZoom(zoom);
      } else if (provider === 'leaflet' && lmap) {
        lmap.setView([coords.lat, coords.lng], zoom);
      }
    },
    resize() {
      if (destroyed) return;
      if (provider === 'google' && gmap && gmapsApi?.event) {
        const center = gmap.getCenter();
        gmapsApi.event.trigger(gmap, 'resize');
        if (center) gmap.setCenter(center);
      } else if (provider === 'leaflet' && lmap) {
        lmap.invalidateSize();
      }
    },
    destroy() {
      destroyed = true;
      if (gMapClickListener?.remove) gMapClickListener.remove();
      if (gPickupMarker) gPickupMarker.setMap(null);
      if (gDestMarker) gDestMarker.setMap(null);
      if (gPolyline) gPolyline.setMap(null);
      if (lmap) {
        try {
          lmap.remove();
        } catch {
          // Ignore teardown error
        }
      }
      gmap = null;
      lmap = null;
    },
  });
}
