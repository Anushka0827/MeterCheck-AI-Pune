# MeterCheck Pune

Instant Pune & Pimpri-Chinchwad auto-rickshaw fare checker (effective **1 Sep 2026**) with Gemini Vision meter OCR and a ready-to-send Pune RTO WhatsApp complaint builder.

## Features
- **Verified 1 Sep 2026 Pune RTO tariff engine** ([config/tariff.json](config/tariff.json) & [public/js/tariff-engine.js](public/js/tariff-engine.js)):
  - First 1.5 km: ₹30; extra km: ₹20/km
  - Night surcharge: +25% inside city limits (midnight–5 am), +40% outside municipal limits (11 pm–5 am)
  - Luggage: ₹3 per piece (60×40 cm+)
  - Fair route margin: +10% rule-of-thumb detour allowance (clearly labeled as not law)
- **Unrecalibrated meter awareness**: Distinguishes likely unrecalibrated meters (tariff cards remain valid until **28 Feb 2027**) from fast meters or driver-over-meter demands.
- **Google Maps & Route Distance Finder** (`POST /api/route`, `GET /api/places`): Auto-calculates Pune driving distance & ETA from Pickup → Drop (using Google Maps Routes API v2 + Places Autocomplete when `GOOGLE_MAPS_API_KEY` is set, with automatic OpenStreetMap + OSRM fallback and deep-link to Google Maps).
- **Gemini Vision meter OCR** (`POST /api/ocr-meter`): Server-side Gemini API call with strict JSON `{ fare, confidence, note }`, rate-limiting, no photo storage, and manual verification prompt.
- **RTO WhatsApp complaint generator**: Builds an editable complaint with vehicle number, route, date/time, distance, tariff fare, amount demanded, meter reading, and difference, with one-tap Copy and Open in WhatsApp (`https://wa.me/918275330101?text=...`).
- **Mobile-first, light & dark themes**: Accessible HTML/CSS with `color-scheme: light dark`, `light-dark()`, and tabular monospace meter digits.

## Run locally

```bash
cp .env.example .env
# Add your GEMINI_API_KEY to .env for meter photo OCR
node --env-file=.env src/server.js
```

Or without `.env` (fare checker and complaint generator work without an API key; OCR requires `GEMINI_API_KEY`):

```bash
npm start
```

Open `http://localhost:8080`.

## Run tests

```bash
npm test
```

## Deploy to Cloud Run

```bash
gcloud run deploy metercheck-pune \
  --source . \
  --region asia-south1 \
  --allow-unauthenticated \
  --set-env-vars GEMINI_MODEL=gemini-2.5-flash \
  --set-secrets GEMINI_API_KEY=gemini-api-key:latest
```
