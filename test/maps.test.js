import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildGoogleMapsDirectionsUrl,
  buildOsmDirectionsUrl,
  computeDrivingRoute,
  decodePolyline,
  detectPuneMunicipalZone,
  reverseGeocodeCoords,
  searchPlaces,
} from '../lib/maps-service.js';
import { createRouteHandler } from '../api/route.js';
import { createPlacesHandler } from '../api/places.js';
import { createReverseHandler } from '../api/reverse.js';
import { SlidingWindowRateLimiter } from '../lib/rate-limiter.js';

function createMockRes() {
  const headers = {};
  let body = '';
  return {
    statusCode: 200,
    headers,
    setHeader(k, v) {
      headers[k.toLowerCase()] = v;
    },
    end(chunk) {
      if (chunk) body += chunk;
    },
    json() {
      return JSON.parse(body);
    },
  };
}

test('buildGoogleMapsDirectionsUrl constructs driving directions link', () => {
  const url = buildGoogleMapsDirectionsUrl({
    origin: 'Hinjewadi Phase 1',
    destination: 'Hadapsar Gadital',
  });
  assert.ok(url.startsWith('https://www.google.com/maps/dir/'));
  assert.match(url, /travelmode=driving/);
  assert.match(url, /Hinjewadi\+Phase\+1/);
  assert.match(url, /Hadapsar\+Gadital/);
});

test('decodePolyline decodes standard encoded polyline strings', () => {
  // Known Google polyline sample: "_p~iF~ps|U_ulLnnqC_mqNvxq`@"
  const pts = decodePolyline('_p~iF~ps|U_ulLnnqC_mqNvxq`@');
  assert.equal(pts.length, 3);
  assert.ok(Math.abs(pts[0][0] - 38.5) < 0.001);
  assert.ok(Math.abs(pts[0][1] - -120.2) < 0.001);
});

test('computeDrivingRoute uses Google Routes API v2 when apiKey is set', async () => {
  let capturedUrl = '';
  let capturedHeaders = null;
  const mockFetch = async (url, init) => {
    capturedUrl = url;
    capturedHeaders = init.headers;
    return new Response(
      JSON.stringify({
        routes: [
          {
            distanceMeters: 26340,
            duration: '2880s',
            polyline: { encodedPolyline: '_p~iF~ps|U_ulLnnqC' },
            legs: [
              {
                startLocation: { latLng: { latitude: 18.5913, longitude: 73.7389 } },
                endLocation: { latLng: { latitude: 18.5089, longitude: 73.9259 } },
              },
            ],
          },
        ],
      }),
      { status: 200 },
    );
  };

  const result = await computeDrivingRoute({
    origin: 'Hinjewadi Phase 1',
    destination: 'Hadapsar Gadital',
    apiKey: 'gmaps-test-key',
    fetchFn: mockFetch,
  });

  assert.equal(capturedUrl, 'https://routes.googleapis.com/directions/v2:computeRoutes');
  assert.equal(capturedHeaders['X-Goog-Api-Key'], 'gmaps-test-key');
  assert.match(capturedHeaders['X-Goog-FieldMask'], /routes\.distanceMeters/);
  assert.equal(result.provider, 'google-routes');
  assert.equal(result.distanceKm, 26.3);
  assert.equal(result.durationMinutes, 48);
  assert.equal(result.durationText, '48 min');
  assert.ok(result.googleMapsUrl.includes('google.com/maps/dir'));
});

test('computeDrivingRoute falls back to OSRM for built-in Pune hubs when apiKey is empty', async () => {
  const mockFetch = async (url) => {
    assert.ok(url.startsWith('https://router.project-osrm.org/route/v1/driving/'));
    return new Response(
      JSON.stringify({
        routes: [
          {
            distance: 6240,
            duration: 960,
            geometry: '_p~iF~ps|U_ulLnnqC',
          },
        ],
      }),
      { status: 200 },
    );
  };

  const result = await computeDrivingRoute({
    origin: 'Pune Railway Station',
    destination: 'Shivajinagar Metro Station',
    apiKey: '',
    fetchFn: mockFetch,
  });

  assert.equal(result.provider, 'osrm');
  assert.equal(result.distanceKm, 6.2);
  assert.equal(result.durationText, '16 min');
  assert.equal(result.originCoords.lat, 18.5289);
});

test('searchPlaces uses Google Places API when apiKey is set and falls back cleanly without key', async () => {
  const googleRes = await searchPlaces({
    query: 'Hinjewadi',
    apiKey: 'gmaps-test-key',
    fetchFn: async (url) => {
      assert.equal(url, 'https://places.googleapis.com/v1/places:autocomplete');
      return new Response(
        JSON.stringify({
          suggestions: [
            {
              placePrediction: {
                placeId: 'abc',
                structuredFormat: {
                  mainText: { text: 'Hinjewadi Phase 1' },
                  secondaryText: { text: 'Pune, Maharashtra' },
                },
              },
            },
          ],
        }),
        { status: 200 },
      );
    },
  });
  assert.equal(googleRes.provider, 'google-places');
  assert.equal(googleRes.suggestions[0].label, 'Hinjewadi Phase 1');

  const localRes = await searchPlaces({
    query: 'Hadapsar',
    apiKey: '',
    fetchFn: async () => new Response('[]', { status: 200 }),
  });
  assert.ok(localRes.suggestions.some((s) => s.label.includes('Hadapsar')));
});

test('Vercel /api/route and /api/places handlers validate and rate-limit', async () => {
  const routeHandler = createRouteHandler({
    mapsApiKey: 'gmaps-test-key',
    fetchFn: async () =>
      new Response(
        JSON.stringify({
          routes: [{ distanceMeters: 12400, duration: '1500s', polyline: { encodedPolyline: '' } }],
        }),
        { status: 200 },
      ),
    rateLimiter: new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 1 }),
  });

  const okRes = createMockRes();
  await routeHandler(
    {
      method: 'POST',
      headers: { 'x-forwarded-for': '198.51.100.5' },
      body: { origin: 'Swargate', destination: 'Kothrud' },
    },
    okRes,
  );
  assert.equal(okRes.statusCode, 200);
  assert.equal(okRes.json().distanceKm, 12.4);

  const limitedRes = createMockRes();
  await routeHandler(
    {
      method: 'POST',
      headers: { 'x-forwarded-for': '198.51.100.5' },
      body: { origin: 'Swargate', destination: 'Kothrud' },
    },
    limitedRes,
  );
  assert.equal(limitedRes.statusCode, 429);

  const placesHandler = createPlacesHandler({
    mapsApiKey: '',
    fetchFn: async () => new Response('[]', { status: 200 }),
  });
  const placesRes = createMockRes();
  await placesHandler({ method: 'GET', url: '/api/places?q=Swargate' }, placesRes);
  assert.equal(placesRes.statusCode, 200);
  assert.ok(placesRes.json().suggestions.length > 0);
});

test('buildOsmDirectionsUrl, reverseGeocodeCoords, and /api/reverse work cleanly', async () => {
  const osmUrl = buildOsmDirectionsUrl({
    originCoords: { lat: 18.5913, lng: 73.7389 },
    destinationCoords: { lat: 18.5089, lng: 73.9259 },
  });
  assert.ok(osmUrl.startsWith('https://www.openstreetmap.org/directions?engine=fossgis_osrm_car'));

  // Near known Pune landmark returns hub name without external HTTP call
  const nearby = await reverseGeocodeCoords({
    lat: 18.529,
    lng: 73.8745,
    fetchFn: async () => {
      throw new Error('Should not call Nominatim when within known hub');
    },
  });
  assert.equal(nearby.label, 'Pune Railway Station');

  // Remote point calls Nominatim reverse
  const reverseHandler = createReverseHandler({
    fetchFn: async () =>
      new Response(
        JSON.stringify({
          name: 'FC Road',
          address: { road: 'Fergusson College Road', suburb: 'Shivajinagar' },
        }),
        { status: 200 },
      ),
  });
  const revRes = createMockRes();
  await reverseHandler({ method: 'GET', url: '/api/reverse?lat=18.5210&lng=73.8415' }, revRes);
  assert.equal(revRes.statusCode, 200);
  assert.equal(revRes.json().label, 'FC Road, Shivajinagar');
});

test('computeDrivingRoute sends TRAFFIC_AWARE + computeAlternativeRoutes and computes Google routeBand & suggestedZone', async () => {
  let capturedHeaders = null;
  let capturedBody = null;

  const mockFetch = async (_url, init) => {
    capturedHeaders = init.headers;
    capturedBody = JSON.parse(init.body);
    return new Response(
      JSON.stringify({
        routes: [
          {
            distanceMeters: 11240,
            duration: '1980s',
            staticDuration: '1320s',
            polyline: { encodedPolyline: '_p~iF~ps|U_ulLnnqC' },
            legs: [
              {
                startLocation: { latLng: { latitude: 18.5314, longitude: 73.8446 } },
                endLocation: { latLng: { latitude: 18.559, longitude: 73.7868 } },
              },
            ],
          },
          {
            distanceMeters: 13860,
            duration: '2100s',
            staticDuration: '1500s',
            polyline: { encodedPolyline: '_p~iF~ps|U_mqNvxq`@' },
          },
          {
            distanceMeters: 9840,
            duration: '2220s',
            staticDuration: '1440s',
            polyline: { encodedPolyline: '_p~iF~ps|U' },
          },
        ],
      }),
      { status: 200 },
    );
  };

  const result = await computeDrivingRoute({
    origin: 'Shivajinagar',
    destination: 'Baner',
    apiKey: 'gmaps-traffic-key',
    fetchFn: mockFetch,
  });

  assert.equal(capturedBody.routingPreference, 'TRAFFIC_AWARE');
  assert.equal(capturedBody.computeAlternativeRoutes, true);
  assert.equal(
    capturedHeaders['X-Goog-FieldMask'],
    'routes.distanceMeters,routes.duration,routes.staticDuration,routes.polyline.encodedPolyline,routes.legs.startLocation,routes.legs.endLocation',
  );

  assert.equal(result.provider, 'google-routes');
  assert.equal(result.distanceKm, 11.2);
  assert.deepEqual(result.routeBand, {
    minDistanceKm: 9.8,
    maxDistanceKm: 13.9,
    alternativeCount: 3,
    trafficDelayMinutes: 11,
  });
  assert.equal(result.suggestedZone.zone, 'urban');
  assert.equal(result.suggestedZone.authority, 'PMC / PCMC');
});

test('computeDrivingRoute computes OSRM multi-route routeBand with alternatives=true', async () => {
  let capturedUrl = '';
  const mockFetch = async (url) => {
    capturedUrl = url;
    return new Response(
      JSON.stringify({
        routes: [
          { distance: 8420, duration: 1140, geometry: '_p~iF~ps|U' },
          { distance: 10680, duration: 1260, geometry: '_p~iF~ps|U_ulLnnqC' },
        ],
      }),
      { status: 200 },
    );
  };

  const result = await computeDrivingRoute({
    origin: 'Hinjewadi Phase 2',
    destination: 'Wakad Chowk',
    apiKey: '',
    fetchFn: mockFetch,
  });

  assert.match(capturedUrl, /alternatives=true/);
  assert.equal(result.provider, 'osrm');
  assert.equal(result.distanceKm, 8.4);
  assert.deepEqual(result.routeBand, {
    minDistanceKm: 8.4,
    maxDistanceKm: 10.7,
    alternativeCount: 2,
    trafficDelayMinutes: 0,
  });
  assert.equal(result.suggestedZone.zone, 'rural');
  assert.equal(result.suggestedZone.authority, 'Outside Municipal Limits');
});

test('detectPuneMunicipalZone classifies PMC, PCMC, Outside Municipal Limits, and missing coords accurately', () => {
  // PMC -> PMC: Shivajinagar -> Kothrud = urban
  const pmcTrip = detectPuneMunicipalZone({
    originCoords: { lat: 18.5314, lng: 73.8446 },
    destinationCoords: { lat: 18.5074, lng: 73.8077 },
  });
  assert.equal(pmcTrip.zone, 'urban');
  assert.equal(pmcTrip.authority, 'PMC / PCMC');
  assert.match(pmcTrip.reason, /\+25%/);

  // PCMC -> PCMC: Wakad -> Bhosari = urban
  const pcmcTrip = detectPuneMunicipalZone({
    originCoords: { lat: 18.5987, lng: 73.7604 },
    destinationCoords: { lat: 18.6298, lng: 73.8477 },
  });
  assert.equal(pcmcTrip.zone, 'urban');
  assert.equal(pcmcTrip.authority, 'PMC / PCMC');

  // Outside Municipal Limits: Hinjewadi Phase 2/3 MIDC = rural
  const hinjewadiTrip = detectPuneMunicipalZone({
    originCoords: { lat: 18.5973, lng: 73.7186 },
    destinationCoords: { lat: 18.5825, lng: 73.6889 },
  });
  assert.equal(hinjewadiTrip.zone, 'rural');
  assert.equal(hinjewadiTrip.authority, 'Outside Municipal Limits');
  assert.match(hinjewadiTrip.reason, /\+40%/);

  // Outside Municipal Limits: Chakan (lat > 18.70) from Bhosari = rural
  const chakanTrip = detectPuneMunicipalZone({
    originCoords: { lat: 18.6298, lng: 73.8477 },
    destinationCoords: { lat: 18.7606, lng: 73.8636 },
  });
  assert.equal(chakanTrip.zone, 'rural');
  assert.equal(chakanTrip.authority, 'Outside Municipal Limits');

  // Outside Municipal Limits: Wagholi East (lng > 73.97) from Viman Nagar = rural
  const wagholiEastTrip = detectPuneMunicipalZone({
    originCoords: { lat: 18.5679, lng: 73.9143 },
    destinationCoords: { lat: 18.5808, lng: 73.985 },
  });
  assert.equal(wagholiEastTrip.zone, 'rural');
  assert.equal(wagholiEastTrip.authority, 'Outside Municipal Limits');

  // Missing coordinates default cleanly to urban
  const fallbackZone = detectPuneMunicipalZone({});
  assert.equal(fallbackZone.zone, 'urban');
  assert.equal(fallbackZone.authority, 'PMC / PCMC');
  assert.equal(fallbackZone.reason, 'Default urban zone (coordinates unavailable).');
});

test('reverseGeocodeCoords uses Google Geocoding with apiKey and falls back safely without leaking key', async () => {
  const secretKey = 'AIzaSyTestSecretKey9876543210abcdef';
  let capturedGoogleUrl = '';

  const googleResolved = await reverseGeocodeCoords({
    lat: 18.5642,
    lng: 73.7769,
    apiKey: secretKey,
    maxRetries: 0,
    fetchFn: async (url) => {
      capturedGoogleUrl = url;
      return new Response(
        JSON.stringify({
          status: 'OK',
          results: [
            {
              formatted_address: 'HQ7G+MP, Baner Rd, Baner, Pune, Maharashtra 411045, India',
              address_components: [
                { long_name: 'HQ7G+MP', types: ['plus_code'] },
                { long_name: 'Baner Road', types: ['route'] },
                {
                  long_name: 'Baner',
                  types: ['political', 'sublocality', 'sublocality_level_1'],
                },
                { long_name: 'Pune', types: ['locality', 'political'] },
                { long_name: 'Maharashtra', types: ['administrative_area_level_1', 'political'] },
              ],
            },
          ],
        }),
        { status: 200 },
      );
    },
  });

  assert.ok(capturedGoogleUrl.startsWith('https://maps.googleapis.com/maps/api/geocode/json?'));
  assert.match(capturedGoogleUrl, /region=in/);
  assert.match(capturedGoogleUrl, /language=en/);
  assert.equal(googleResolved.label, 'Baner, Pune');

  // Failure in Google Geocoding falls back cleanly to Nominatim without leaking apiKey
  let calledNominatim = false;
  const fallbackResolved = await reverseGeocodeCoords({
    lat: 18.5642,
    lng: 73.7769,
    apiKey: secretKey,
    maxRetries: 0,
    fetchFn: async (url) => {
      if (url.includes('maps.googleapis.com')) {
        throw new Error(`Upstream failure for ${url}`);
      }
      calledNominatim = true;
      return new Response(
        JSON.stringify({
          address: { neighbourhood: 'Balewadi High Street', city: 'Pune' },
        }),
        { status: 200 },
      );
    },
  });
  assert.equal(calledNominatim, true);
  assert.equal(fallbackResolved.label, 'Balewadi High Street, Pune');
  assert.ok(!JSON.stringify(fallbackResolved).includes(secretKey));

  // Verify Google Routes thrown error also redacts apiKey if echoed upstream
  await assert.rejects(
    () =>
      computeDrivingRoute({
        origin: 'Baner',
        destination: 'Kothrud',
        apiKey: secretKey,
        maxRetries: 0,
        fetchFn: async () =>
          new Response(`Invalid key ${secretKey} in request`, {
            status: 403,
            statusText: 'Forbidden',
          }),
      }),
    (err) => {
      assert.equal(err.statusCode, 502);
      assert.ok(!err.message.includes(secretKey), 'apiKey must never leak in error message');
      assert.match(err.message, /REDACTED/);
      return true;
    },
  );
});
