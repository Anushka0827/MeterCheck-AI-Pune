import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildGoogleMapsDirectionsUrl,
  buildOsmDirectionsUrl,
  computeDrivingRoute,
  decodePolyline,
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
