/**
 * @file lib/maps-service.js
 * @description Pune & Pimpri-Chinchwad routing, autocomplete, and reverse-geocoding service.
 * Primary: Google Maps Routes API v2 & Places API (New) when GOOGLE_MAPS_API_KEY is configured.
 * Fallback: OpenStreetMap Nominatim + OSRM driving router with configurable timeouts and retries.
 */

import { defaultAppConfig } from '../config/app-config.js';
import { fetchWithReliability } from './fetch-with-retry.js';

const PUNE_CENTER = Object.freeze({
  latitude: 18.5204,
  longitude: 73.8567,
  radiusMeters: 38_000,
});

const OSM_USER_AGENT = 'MeterCheckPune/1.0 (+https://github.com/Anushka0827/MeterCheck-AI-Pune)';

export const PUNE_POPULAR_PLACES = Object.freeze([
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
]);

/**
 * Build a universal Google Maps driving directions URL for an origin & destination.
 */
export function buildGoogleMapsDirectionsUrl({
  origin = '',
  destination = '',
  originCoords = null,
  destinationCoords = null,
}) {
  const originParam =
    originCoords && Number.isFinite(originCoords.lat) && Number.isFinite(originCoords.lng)
      ? `${originCoords.lat},${originCoords.lng}`
      : String(origin || '').trim();
  const destParam =
    destinationCoords &&
    Number.isFinite(destinationCoords.lat) &&
    Number.isFinite(destinationCoords.lng)
      ? `${destinationCoords.lat},${destinationCoords.lng}`
      : String(destination || '').trim();

  const url = new URL('https://www.google.com/maps/dir/');
  url.searchParams.set('api', '1');
  if (originParam) url.searchParams.set('origin', originParam);
  if (destParam) url.searchParams.set('destination', destParam);
  url.searchParams.set('travelmode', 'driving');
  return url.toString();
}

/**
 * Build a direct OpenStreetMap OSRM driving directions URL.
 */
export function buildOsmDirectionsUrl({ originCoords = null, destinationCoords = null } = {}) {
  if (
    originCoords &&
    destinationCoords &&
    Number.isFinite(originCoords.lat) &&
    Number.isFinite(originCoords.lng) &&
    Number.isFinite(destinationCoords.lat) &&
    Number.isFinite(destinationCoords.lng)
  ) {
    const routeParam = `${originCoords.lat.toFixed(5)},${originCoords.lng.toFixed(5)};${destinationCoords.lat.toFixed(5)},${destinationCoords.lng.toFixed(5)}`;
    return `https://www.openstreetmap.org/directions?engine=fossgis_osrm_car&route=${encodeURIComponent(routeParam)}`;
  }
  return 'https://www.openstreetmap.org/?mlat=18.5204&mlon=73.8567#map=12/18.5204/73.8567';
}

/**
 * Decode a Google Maps / OSRM encoded polyline string into [[lat, lng], ...].
 * @param {string} encoded
 * @returns {Array<[number, number]>}
 */
export function decodePolyline(encoded) {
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

/**
 * Parse "lat, lng" strings if the user passed raw coordinates.
 * @param {string} text
 * @returns {{ lat: number, lng: number } | null}
 */
export function parseLatLngText(text) {
  const match = String(text || '')
    .trim()
    .match(/^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/);
  if (!match) return null;
  const lat = Number(match[1]);
  const lng = Number(match[2]);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return null;
  }
  return { lat, lng };
}

export function findLocalPuneSuggestions(query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return PUNE_POPULAR_PLACES.slice(0, 8);
  return PUNE_POPULAR_PLACES.filter(
    (item) =>
      item.label.toLowerCase().includes(q) || item.secondaryText.toLowerCase().includes(q),
  ).slice(0, 6);
}

function formatDurationMinutes(totalSeconds) {
  const mins = Math.max(1, Math.round(totalSeconds / 60));
  if (mins < 60) return `${mins} min`;
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem === 0 ? `${hrs} hr` : `${hrs} hr ${rem} min`;
}

function hasGoogleDuration(durationStr) {
  return typeof durationStr === 'string' && /^\d+(?:\.\d+)?s$/.test(durationStr.trim());
}

function parseGoogleDurationSeconds(durationStr) {
  const match = String(durationStr || '')
    .trim()
    .match(/^(\d+(?:\.\d+)?)s$/);
  return match ? Number(match[1]) : 0;
}

function roundDistanceKm(meters) {
  return Math.round((Number(meters || 0) / 1000) * 10) / 10;
}

function redactApiKey(text, apiKey = '') {
  if (typeof text !== 'string' || text.length === 0) return '';
  let sanitized = text
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[REDACTED_API_KEY]')
    .replace(/([?&](?:key|api_key|apikey)=)[^&\s"']+/gi, '$1[REDACTED_SECRET]');
  const cleanKey = String(apiKey || '').trim();
  if (cleanKey) {
    sanitized = sanitized.split(cleanKey).join('[REDACTED_API_KEY]');
    const encoded = encodeURIComponent(cleanKey);
    if (encoded !== cleanKey) {
      sanitized = sanitized.split(encoded).join('[REDACTED_API_KEY]');
    }
  }
  return sanitized;
}

function isValidLatLng(coords) {
  return Boolean(
    coords &&
      typeof coords === 'object' &&
      Number.isFinite(coords.lat) &&
      Number.isFinite(coords.lng) &&
      Math.abs(coords.lat) <= 90 &&
      Math.abs(coords.lng) <= 180,
  );
}

function isInsidePuneMunicipalLimits({ lat, lng }) {
  // Hinjewadi MIDC Phases 1/2/3 & Pirangut lie west of lng <= 73.745
  if (lng <= 73.745) return false;

  // PMC (Pune Municipal Corporation): lat ~18.435..18.605, lng ~73.765..73.955 (excluding Hinjewadi west of 73.755)
  const inPmc = lat >= 18.435 && lat <= 18.605 && lng >= 73.755 && lng <= 73.955;
  // PCMC (Pimpri-Chinchwad Municipal Corporation): lat ~18.580..18.685, lng ~73.745..73.885
  const inPcmc = lat >= 18.58 && lat <= 18.685 && lng > 73.745 && lng <= 73.885;

  return inPmc || inPcmc;
}

/**
 * Detect whether a trip stays within PMC / PCMC municipal limits ('urban', +25% night 12am–5am)
 * or crosses outside municipal limits ('rural', +40% night 11pm–5am).
 * @param {{ originCoords?: { lat: number, lng: number } | null, destinationCoords?: { lat: number, lng: number } | null }} [params]
 * @returns {{ zone: 'urban' | 'rural', authority: string, reason: string }}
 */
export function detectPuneMunicipalZone({ originCoords = null, destinationCoords = null } = {}) {
  const validPoints = [originCoords, destinationCoords].filter(isValidLatLng);
  if (validPoints.length === 0) {
    return {
      zone: 'urban',
      authority: 'PMC / PCMC',
      reason: 'Default urban zone (coordinates unavailable).',
    };
  }

  const crossesOutsideLimits = validPoints.some((pt) => !isInsidePuneMunicipalLimits(pt));
  if (crossesOutsideLimits) {
    return {
      zone: 'rural',
      authority: 'Outside Municipal Limits',
      reason: 'Trip crosses outside PMC/PCMC municipal limits (+40% night window 11 pm–5 am).',
    };
  }

  return {
    zone: 'urban',
    authority: 'PMC / PCMC',
    reason: 'Trip stays within Pune / Pimpri-Chinchwad municipal limits (+25% night window 12 am–5 am).',
  };
}

const PLUS_CODE_RE = /^[23456789CFGHJMPQRVWX]{4,}\+[23456789CFGHJMPQRVWX]*/i;

function extractGoogleGeocodeLabel(results) {
  if (!Array.isArray(results) || results.length === 0) return '';

  for (const result of results) {
    const components = Array.isArray(result?.address_components) ? result.address_components : [];

    const findByTypes = (candidateTypes) => {
      for (const wanted of candidateTypes) {
        const hit = components.find(
          (c) =>
            Array.isArray(c?.types) &&
            c.types.includes(wanted) &&
            !c.types.includes('plus_code') &&
            typeof c.long_name === 'string' &&
            c.long_name.trim().length > 0 &&
            !PLUS_CODE_RE.test(c.long_name.trim()),
        );
        if (hit) return hit.long_name.trim();
      }
      return '';
    };

    const sublocality = findByTypes([
      'sublocality_level_1',
      'sublocality',
      'neighborhood',
      'sublocality_level_2',
      'route',
      'premise',
      'establishment',
    ]);

    const locality = findByTypes([
      'locality',
      'postal_town',
      'administrative_area_level_3',
      'administrative_area_level_2',
    ]);

    if (sublocality && locality && sublocality.toLowerCase() !== locality.toLowerCase()) {
      return `${sublocality}, ${locality}`;
    }
    if (sublocality) return sublocality;
    if (locality) return locality;

    if (typeof result?.formatted_address === 'string' && result.formatted_address.trim()) {
      const parts = result.formatted_address
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s && !PLUS_CODE_RE.test(s) && !/^\d{6}$/.test(s) && !/^india$/i.test(s));
      if (parts.length >= 2) {
        return `${parts[0]}, ${parts[1]}`;
      }
      if (parts.length === 1) {
        return parts[0];
      }
    }
  }

  return '';
}

function normalizePuneAddress(text) {
  const clean = String(text || '').trim();
  if (!clean) return '';
  if (/\b(pune|pimpri|chinchwad|hinjewadi|maharashtra|india)\b/i.test(clean)) {
    return clean;
  }
  return `${clean}, Pune, Maharashtra, India`;
}

/**
 * Search place autocomplete suggestions scoped to Pune & PCMC.
 */
export async function searchPlaces({
  query,
  apiKey = '',
  fetchFn = fetch,
  timeoutMs = defaultAppConfig.timeouts.mapsPlacesMs,
  maxRetries = defaultAppConfig.retries.maxRetries,
  baseDelayMs = defaultAppConfig.retries.baseDelayMs,
}) {
  const cleanQuery = String(query || '').trim();
  if (cleanQuery.length < 2) {
    return { provider: 'local', suggestions: findLocalPuneSuggestions(cleanQuery) };
  }

  const localMatches = findLocalPuneSuggestions(cleanQuery);

  if (apiKey) {
    try {
      const response = await fetchWithReliability(
        'https://places.googleapis.com/v1/places:autocomplete',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Goog-Api-Key': apiKey,
          },
          body: JSON.stringify({
            input: cleanQuery,
            regionCode: 'in',
            languageCode: 'en',
            locationBias: {
              circle: {
                center: {
                  latitude: PUNE_CENTER.latitude,
                  longitude: PUNE_CENTER.longitude,
                },
                radius: PUNE_CENTER.radiusMeters,
              },
            },
          }),
        },
        { fetchFn, timeoutMs, maxRetries, baseDelayMs },
      );

      if (response.ok) {
        const data = await response.json();
        const predictions = Array.isArray(data?.suggestions) ? data.suggestions : [];
        const mapped = predictions
          .map((s) => s.placePrediction)
          .filter(Boolean)
          .slice(0, 6)
          .map((p) => {
            const label = p.structuredFormat?.mainText?.text || p.text?.text || '';
            const hubMatch = label
              ? PUNE_POPULAR_PLACES.find((h) => h.label.toLowerCase() === label.toLowerCase())
              : null;
            return {
              label,
              secondaryText: p.structuredFormat?.secondaryText?.text || '',
              placeId: p.placeId || '',
              ...(hubMatch ? { lat: hubMatch.lat, lng: hubMatch.lng } : {}),
            };
          })
          .filter((item) => item.label);

        if (mapped.length > 0) {
          return { provider: 'google-places', suggestions: mapped };
        }
      }
    } catch {
      // Fall through to OpenStreetMap Nominatim / local hub fallback
    }
  }

  // Fallback: OpenStreetMap Nominatim scoped around Pune + local hub matches
  try {
    const url = new URL('https://nominatim.openstreetmap.org/search');
    url.searchParams.set('q', normalizePuneAddress(cleanQuery));
    url.searchParams.set('format', 'jsonv2');
    url.searchParams.set('limit', '5');
    url.searchParams.set('countrycodes', 'in');
    url.searchParams.set('viewbox', '73.55,18.78,74.15,18.30');

    const res = await fetchWithReliability(
      url.toString(),
      {
        headers: {
          'User-Agent': OSM_USER_AGENT,
          Accept: 'application/json',
        },
      },
      { fetchFn, timeoutMs, maxRetries, baseDelayMs },
    );
    if (res.ok) {
      const rows = await res.json();
      if (Array.isArray(rows) && rows.length > 0) {
        const osmSuggestions = rows.slice(0, 5).map((r) => {
          const parts = String(r.display_name || '').split(',').map((s) => s.trim());
          return {
            label: parts[0] || cleanQuery,
            secondaryText: parts.slice(1, 3).join(', '),
            lat: Number(r.lat),
            lng: Number(r.lon),
          };
        });
        const merged = [...localMatches];
        for (const item of osmSuggestions) {
          if (!merged.some((m) => m.label.toLowerCase() === item.label.toLowerCase())) {
            merged.push(item);
          }
        }
        return { provider: 'osm-nominatim', suggestions: merged.slice(0, 6) };
      }
    }
  } catch {
    // Fall back gracefully to local matches
  }

  return { provider: 'local', suggestions: localMatches };
}

async function geocodeWithNominatim(placeText, fetchFn, reliabilityOpts = {}) {
  const raw = String(placeText || '').trim();
  const parsedCoords = parseLatLngText(raw);
  if (parsedCoords) {
    return { ...parsedCoords, label: `${parsedCoords.lat.toFixed(4)}, ${parsedCoords.lng.toFixed(4)}` };
  }

  const exactHub = PUNE_POPULAR_PLACES.find(
    (p) => p.label.toLowerCase() === raw.toLowerCase(),
  );
  if (exactHub) {
    return { lat: exactHub.lat, lng: exactHub.lng, label: exactHub.label };
  }

  const url = new URL('https://nominatim.openstreetmap.org/search');
  url.searchParams.set('q', normalizePuneAddress(raw));
  url.searchParams.set('format', 'jsonv2');
  url.searchParams.set('limit', '1');
  url.searchParams.set('countrycodes', 'in');
  url.searchParams.set('viewbox', '73.55,18.78,74.15,18.30');

  const res = await fetchWithReliability(
    url.toString(),
    {
      headers: {
        'User-Agent': OSM_USER_AGENT,
        Accept: 'application/json',
      },
    },
    { fetchFn, ...reliabilityOpts },
  );

  if (!res.ok) {
    const err = new Error(`Geocoding service unavailable (${res.status}).`);
    err.statusCode = 502;
    throw err;
  }

  const rows = await res.json();
  if (!Array.isArray(rows) || rows.length === 0) {
    const partialHub = PUNE_POPULAR_PLACES.find((p) =>
      p.label.toLowerCase().includes(raw.toLowerCase()),
    );
    if (partialHub) {
      return { lat: partialHub.lat, lng: partialHub.lng, label: partialHub.label };
    }
    const err = new Error(`Could not find "${raw}" in Pune. Try adding an area name (e.g. Baner, Kothrud, Hadapsar).`);
    err.statusCode = 404;
    throw err;
  }

  return {
    lat: Number(rows[0].lat),
    lng: Number(rows[0].lon),
    label: raw,
  };
}

/**
 * Reverse geocode lat/lng coordinates to a readable Pune area name via Google Geocoding API
 * (when apiKey is provided) with automatic fallback to OpenStreetMap Nominatim.
 */
export async function reverseGeocodeCoords({
  lat,
  lng,
  apiKey = '',
  fetchFn = fetch,
  timeoutMs = defaultAppConfig.timeouts.mapsReverseMs,
  maxRetries = defaultAppConfig.retries.maxRetries,
  baseDelayMs = defaultAppConfig.retries.baseDelayMs,
}) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    const err = new RangeError('Valid lat and lng are required.');
    err.statusCode = 400;
    throw err;
  }

  // Check if very close (~350m) to a known Pune landmark first
  for (const hub of PUNE_POPULAR_PLACES) {
    const dLat = Math.abs(hub.lat - lat);
    const dLng = Math.abs(hub.lng - lng);
    if (dLat < 0.003 && dLng < 0.003) {
      return { lat, lng, label: hub.label };
    }
  }

  const cleanApiKey = String(apiKey || '').trim();
  if (cleanApiKey) {
    try {
      const geocodeUrl = `https://maps.googleapis.com/maps/api/geocode/json?latlng=${lat},${lng}&key=${encodeURIComponent(cleanApiKey)}&region=in&language=en`;
      const gRes = await fetchWithReliability(
        geocodeUrl,
        {
          headers: { Accept: 'application/json' },
        },
        { fetchFn, timeoutMs, maxRetries, baseDelayMs },
      );
      if (gRes.ok) {
        const gData = await gRes.json();
        if (!gData?.status || gData.status === 'OK') {
          const gLabel = extractGoogleGeocodeLabel(gData?.results);
          if (gLabel) {
            return { lat, lng, label: gLabel };
          }
        }
      }
    } catch {
      // Never log or leak apiKey; fall back cleanly to Nominatim
    }
  }

  try {
    const url = new URL('https://nominatim.openstreetmap.org/reverse');
    url.searchParams.set('format', 'jsonv2');
    url.searchParams.set('lat', String(lat));
    url.searchParams.set('lon', String(lng));
    url.searchParams.set('zoom', '16');

    const res = await fetchWithReliability(
      url.toString(),
      {
        headers: { 'User-Agent': OSM_USER_AGENT, Accept: 'application/json' },
      },
      { fetchFn, timeoutMs, maxRetries, baseDelayMs },
    );
    if (res.ok) {
      const data = await res.json();
      const addr = data?.address || {};
      const primary =
        data?.name ||
        addr.road ||
        addr.neighbourhood ||
        addr.suburb ||
        addr.village ||
        addr.town;
      const area = addr.suburb || addr.city_district || addr.city || '';
      const label =
        primary && area && primary !== area
          ? `${primary}, ${area}`
          : primary || String(data?.display_name || '').split(',').slice(0, 2).join(', ').trim();
      if (label) {
        return { lat, lng, label };
      }
    }
  } catch {
    // Graceful fallback to coordinates
  }

  return { lat, lng, label: `${lat.toFixed(4)}, ${lng.toFixed(4)}` };
}

/**
 * Compute driving route distance (km), duration, encoded polyline, and Google Maps link.
 */
export async function computeDrivingRoute({
  origin = '',
  destination = '',
  originCoords = null,
  destinationCoords = null,
  apiKey = '',
  fetchFn = fetch,
  timeoutMs = defaultAppConfig.timeouts.mapsRouteMs,
  maxRetries = defaultAppConfig.retries.maxRetries,
  baseDelayMs = defaultAppConfig.retries.baseDelayMs,
}) {
  const cleanOrigin = String(origin || '').trim();
  const cleanDest = String(destination || '').trim();
  const reliabilityOpts = { timeoutMs, maxRetries, baseDelayMs };

  const parsedOrigin = originCoords || parseLatLngText(cleanOrigin);
  const parsedDest = destinationCoords || parseLatLngText(cleanDest);

  if (!cleanOrigin && !parsedOrigin) {
    const err = new Error('Please enter a pickup location or use GPS.');
    err.statusCode = 400;
    throw err;
  }
  if (!cleanDest && !parsedDest) {
    const err = new Error('Please enter a drop location.');
    err.statusCode = 400;
    throw err;
  }

  const googleMapsUrl = buildGoogleMapsDirectionsUrl({
    origin: cleanOrigin,
    destination: cleanDest,
    originCoords: parsedOrigin,
    destinationCoords: parsedDest,
  });

  const cleanApiKey = String(apiKey || '').trim();
  if (cleanApiKey) {
    const gOrigin = parsedOrigin
      ? { location: { latLng: { latitude: parsedOrigin.lat, longitude: parsedOrigin.lng } } }
      : { address: normalizePuneAddress(cleanOrigin) };
    const gDest = parsedDest
      ? { location: { latLng: { latitude: parsedDest.lat, longitude: parsedDest.lng } } }
      : { address: normalizePuneAddress(cleanDest) };

    let response;
    try {
      response = await fetchWithReliability(
        'https://routes.googleapis.com/directions/v2:computeRoutes',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Goog-Api-Key': cleanApiKey,
            'X-Goog-FieldMask':
              'routes.distanceMeters,routes.duration,routes.staticDuration,routes.polyline.encodedPolyline,routes.legs.startLocation,routes.legs.endLocation',
          },
          body: JSON.stringify({
            origin: gOrigin,
            destination: gDest,
            travelMode: 'DRIVE',
            routingPreference: 'TRAFFIC_AWARE',
            computeAlternativeRoutes: true,
            regionCode: 'IN',
            languageCode: 'en',
          }),
        },
        { fetchFn, ...reliabilityOpts },
      );
    } catch (fetchErr) {
      if (fetchErr && typeof fetchErr.message === 'string') {
        fetchErr.message = redactApiKey(fetchErr.message, cleanApiKey);
      }
      throw fetchErr;
    }

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      const safeErrText = redactApiKey(errText, cleanApiKey);
      const err = new Error(
        `Google Routes API failed (${response.status}): ${safeErrText.slice(0, 160) || response.statusText}`,
      );
      err.statusCode = response.status === 429 ? 429 : 502;
      throw err;
    }

    const data = await response.json();
    const validRoutes = Array.isArray(data?.routes)
      ? data.routes.filter(
          (r) => r && typeof r.distanceMeters === 'number' && Number.isFinite(r.distanceMeters),
        )
      : [];
    const route = validRoutes[0];
    if (!route) {
      const err = new Error('No driving route found between these Pune locations.');
      err.statusCode = 404;
      throw err;
    }

    const leg = route.legs?.[0];
    const startLatLng = leg?.startLocation?.latLng;
    const endLatLng = leg?.endLocation?.latLng;
    const durationSec = parseGoogleDurationSeconds(route.duration);
    const staticDurationSec = parseGoogleDurationSeconds(route.staticDuration);
    const trafficDelayMinutes = hasGoogleDuration(route.staticDuration)
      ? Math.max(0, Math.round((durationSec - staticDurationSec) / 60))
      : 0;

    const routeDistancesKm = validRoutes.map((r) => roundDistanceKm(r.distanceMeters));
    const routeBand = {
      minDistanceKm: Math.min(...routeDistancesKm),
      maxDistanceKm: Math.max(...routeDistancesKm),
      alternativeCount: validRoutes.length,
      trafficDelayMinutes,
    };

    const resolvedOriginCoords = startLatLng
      ? { lat: startLatLng.latitude, lng: startLatLng.longitude }
      : parsedOrigin;
    const resolvedDestCoords = endLatLng
      ? { lat: endLatLng.latitude, lng: endLatLng.longitude }
      : parsedDest;

    return {
      provider: 'google-routes',
      distanceKm: roundDistanceKm(route.distanceMeters),
      durationMinutes: Math.max(1, Math.round(durationSec / 60)),
      durationText: formatDurationMinutes(durationSec),
      encodedPolyline: route.polyline?.encodedPolyline || '',
      originLabel: cleanOrigin || 'GPS pickup',
      destinationLabel: cleanDest || 'Drop location',
      originCoords: resolvedOriginCoords,
      destinationCoords: resolvedDestCoords,
      routeBand,
      suggestedZone: detectPuneMunicipalZone({
        originCoords: resolvedOriginCoords,
        destinationCoords: resolvedDestCoords,
      }),
      googleMapsUrl,
      osmUrl: buildOsmDirectionsUrl({
        originCoords: resolvedOriginCoords,
        destinationCoords: resolvedDestCoords,
      }),
    };
  }

  // Fallback: Nominatim geocoding + OSRM driving directions
  const from = parsedOrigin
    ? { ...parsedOrigin, label: cleanOrigin || 'GPS pickup' }
    : await geocodeWithNominatim(cleanOrigin, fetchFn, reliabilityOpts);
  const to = parsedDest
    ? { ...parsedDest, label: cleanDest || 'Pinned drop' }
    : await geocodeWithNominatim(cleanDest, fetchFn, reliabilityOpts);

  const osrmUrl = `https://router.project-osrm.org/route/v1/driving/${from.lng},${from.lat};${to.lng},${to.lat}?overview=full&geometries=polyline&alternatives=true`;
  const osrmRes = await fetchWithReliability(
    osrmUrl,
    {
      headers: { 'User-Agent': OSM_USER_AGENT, Accept: 'application/json' },
    },
    { fetchFn, ...reliabilityOpts },
  );

  if (!osrmRes.ok) {
    const err = new Error(`Routing service unavailable (${osrmRes.status}).`);
    err.statusCode = 502;
    throw err;
  }

  const osrmData = await osrmRes.json();
  const validOsrmRoutes = Array.isArray(osrmData?.routes)
    ? osrmData.routes.filter((r) => r && typeof r.distance === 'number' && Number.isFinite(r.distance))
    : [];
  const route = validOsrmRoutes[0];
  if (!route) {
    const err = new Error('Could not calculate a driving route between those points.');
    err.statusCode = 404;
    throw err;
  }

  const durationSec = Number(route.duration || 0);
  const osrmDistancesKm = validOsrmRoutes.map((r) => roundDistanceKm(r.distance));
  const routeBand = {
    minDistanceKm: Math.min(...osrmDistancesKm),
    maxDistanceKm: Math.max(...osrmDistancesKm),
    alternativeCount: validOsrmRoutes.length,
    trafficDelayMinutes: 0,
  };
  const resolvedOriginCoords = { lat: from.lat, lng: from.lng };
  const resolvedDestCoords = { lat: to.lat, lng: to.lng };

  return {
    provider: 'osrm',
    distanceKm: roundDistanceKm(route.distance),
    durationMinutes: Math.max(1, Math.round(durationSec / 60)),
    durationText: formatDurationMinutes(durationSec),
    encodedPolyline: route.geometry || '',
    originLabel: from.label,
    destinationLabel: to.label,
    originCoords: resolvedOriginCoords,
    destinationCoords: resolvedDestCoords,
    routeBand,
    suggestedZone: detectPuneMunicipalZone({
      originCoords: resolvedOriginCoords,
      destinationCoords: resolvedDestCoords,
    }),
    googleMapsUrl: buildGoogleMapsDirectionsUrl({
      origin: cleanOrigin || `${from.lat},${from.lng}`,
      destination: cleanDest || `${to.lat},${to.lng}`,
      originCoords: resolvedOriginCoords,
      destinationCoords: resolvedDestCoords,
    }),
    osmUrl: buildOsmDirectionsUrl({
      originCoords: resolvedOriginCoords,
      destinationCoords: resolvedDestCoords,
    }),
  };
}
