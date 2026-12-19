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

const OSM_USER_AGENT = 'MeterCheckPune/1.0 (+https://github.com/Anushka0827/MeterCheck)';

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

function parseGoogleDurationSeconds(durationStr) {
  const match = String(durationStr || '').match(/^(\d+(?:\.\d+)?)s$/);
  return match ? Number(match[1]) : 0;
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
          .map((p) => ({
            label: p.structuredFormat?.mainText?.text || p.text?.text || '',
            secondaryText: p.structuredFormat?.secondaryText?.text || '',
            placeId: p.placeId || '',
          }))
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
 * Reverse geocode lat/lng coordinates to a readable Pune area name via Nominatim.
 */
export async function reverseGeocodeCoords({
  lat,
  lng,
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

  if (apiKey) {
    const gOrigin = parsedOrigin
      ? { location: { latLng: { latitude: parsedOrigin.lat, longitude: parsedOrigin.lng } } }
      : { address: normalizePuneAddress(cleanOrigin) };
    const gDest = parsedDest
      ? { location: { latLng: { latitude: parsedDest.lat, longitude: parsedDest.lng } } }
      : { address: normalizePuneAddress(cleanDest) };

    const response = await fetchWithReliability(
      'https://routes.googleapis.com/directions/v2:computeRoutes',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': apiKey,
          'X-Goog-FieldMask':
            'routes.distanceMeters,routes.duration,routes.polyline.encodedPolyline,routes.legs.startLocation,routes.legs.endLocation',
        },
        body: JSON.stringify({
          origin: gOrigin,
          destination: gDest,
          travelMode: 'DRIVE',
          regionCode: 'IN',
          languageCode: 'en',
        }),
      },
      { fetchFn, ...reliabilityOpts },
    );

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      const err = new Error(
        `Google Routes API failed (${response.status}): ${errText.slice(0, 160) || response.statusText}`,
      );
      err.statusCode = response.status === 429 ? 429 : 502;
      throw err;
    }

    const data = await response.json();
    const route = data?.routes?.[0];
    if (!route || typeof route.distanceMeters !== 'number') {
      const err = new Error('No driving route found between these Pune locations.');
      err.statusCode = 404;
      throw err;
    }

    const leg = route.legs?.[0];
    const startLatLng = leg?.startLocation?.latLng;
    const endLatLng = leg?.endLocation?.latLng;
    const durationSec = parseGoogleDurationSeconds(route.duration);

    const resolvedOriginCoords = startLatLng
      ? { lat: startLatLng.latitude, lng: startLatLng.longitude }
      : parsedOrigin;
    const resolvedDestCoords = endLatLng
      ? { lat: endLatLng.latitude, lng: endLatLng.longitude }
      : parsedDest;

    return {
      provider: 'google-routes',
      distanceKm: Math.round((route.distanceMeters / 1000) * 10) / 10,
      durationMinutes: Math.max(1, Math.round(durationSec / 60)),
      durationText: formatDurationMinutes(durationSec),
      encodedPolyline: route.polyline?.encodedPolyline || '',
      originLabel: cleanOrigin || 'GPS pickup',
      destinationLabel: cleanDest || 'Drop location',
      originCoords: resolvedOriginCoords,
      destinationCoords: resolvedDestCoords,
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

  const osrmUrl = `https://router.project-osrm.org/route/v1/driving/${from.lng},${from.lat};${to.lng},${to.lat}?overview=full&geometries=polyline`;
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
  const route = osrmData?.routes?.[0];
  if (!route || typeof route.distance !== 'number') {
    const err = new Error('Could not calculate a driving route between those points.');
    err.statusCode = 404;
    throw err;
  }

  const durationSec = Number(route.duration || 0);
  return {
    provider: 'osrm',
    distanceKm: Math.round((route.distance / 1000) * 10) / 10,
    durationMinutes: Math.max(1, Math.round(durationSec / 60)),
    durationText: formatDurationMinutes(durationSec),
    encodedPolyline: route.geometry || '',
    originLabel: from.label,
    destinationLabel: to.label,
    originCoords: { lat: from.lat, lng: from.lng },
    destinationCoords: { lat: to.lat, lng: to.lng },
    googleMapsUrl: buildGoogleMapsDirectionsUrl({
      origin: cleanOrigin || `${from.lat},${from.lng}`,
      destination: cleanDest || `${to.lat},${to.lng}`,
      originCoords: { lat: from.lat, lng: from.lng },
      destinationCoords: { lat: to.lat, lng: to.lng },
    }),
    osmUrl: buildOsmDirectionsUrl({
      originCoords: { lat: from.lat, lng: from.lng },
      destinationCoords: { lat: to.lat, lng: to.lng },
    }),
  };
}
