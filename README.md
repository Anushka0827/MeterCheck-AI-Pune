# MeterCheck AI · Pune & PCMC

[Live website](https://metercheck-ai-352717451485.asia-south1.run.app/) · [Mobile web app](https://metercheck-ai-352717451485.asia-south1.run.app/?source=pwa)
[Watch the two-minute demo](https://anushka0827.github.io/MeterCheck-AI-Pune/) · [Download MP4](https://raw.githubusercontent.com/Anushka0827/MeterCheck-AI-Pune/main/docs/demo.mp4)


Built by Anushka Ugale for Gemini 4 Sprints, Pune Edition.

MeterCheck compares the amount requested by an auto or cab driver with the meter or app fare. Choose English, Hindi or Marathi, speak or type a question, or scan a meter or plate photo. Review the detected values and decide whether to open an editable WhatsApp complaint draft.

**Try it:** Select **Try voice mode**, tap the microphone and say “My app shows ₹120 and the driver wants ₹150.” Look for ₹30 extra. On mobile, open the mobile web app and choose Add to Home Screen to install it.

## Features

### 1. Instant Fare Verification

- Calculate expected auto-rickshaw fares using the applicable Pune RTO tariff.
- Supports Pune and Pimpri-Chinchwad fare rules.
- Includes night surcharges and applicable luggage charges.
- Displays a clearly labeled 10% route-detour allowance as a rule of thumb, not a legal provision.

### 2. Gemini Vision Meter OCR

- Upload a photograph of an auto-rickshaw meter.
- Gemini Vision extracts the displayed fare.
- Returns structured JSON containing `fare`, `confidence`, and `note`.
- Prompts users to manually verify the extracted reading.
- Server-side API integration with rate limiting.
- No meter photographs are stored.

### 3. Unrecalibrated Meter Awareness

Distinguishes between:

- Unrecalibrated meters.
- Potentially fast meters.
- Driver-over-meter demands.

### 4. RTO WhatsApp Complaint Generator

Generate an editable complaint containing:

- Vehicle registration number
- Journey route
- Date and time
- Travel distance
- Applicable tariff fare
- Amount demanded
- Meter reading
- Fare difference

Copy the complaint or open WhatsApp with the message pre-filled for the Pune RTO.

**Pune RTO WhatsApp:** [+91 82753 30101](https://wa.me/918275330101)

### 5. Google Maps Platform & OpenStreetMap Route Picker

- Search Pickup & Drop locations with live Pune/PCMC autocomplete suggestions, tap **Use current location**, or **drag pins directly on the interactive Google Map** (with automatic OpenStreetMap/Leaflet fallback when offline or unconfigured).
- Automatically calculates road distance (km), traffic-aware ETA, and municipal surcharge zone (`urban` vs `rural`) via **Google Maps Platform (Routes, Places, Geocoding, Maps JS)** or OpenStreetMap Nominatim + OSRM fallback.
- Includes opt-in **Google Cloud Firestore** journey history (`asia-south1`) with strict HMAC session isolation and PII/coordinate stripping.

### 6. Responsive Interface

- Mobile-first design
- Light and dark themes
- Accessible HTML and CSS
- Tabular monospace meter digits

---

## Pune Auto-Rickshaw Tariff

**Effective: 1 September 2026**

| Fare Component | Applicable Rate |
|---|---:|
| First 1.5 km | ₹30 |
| Every additional km | ₹20/km |
| Night surcharge (inside city limits) | +25% |
| Night surcharge (outside municipal limits) | +40% |
| Eligible luggage | ₹3 per piece |

**Night surcharge timings:**

- Inside city limits: Midnight to 5:00 AM.
- Outside municipal limits: 11:00 PM to 5:00 AM.

The additional 10% route allowance is an estimation guideline, not an official tariff provision.

**Tariff configuration:**

- `config/tariff.json`
- `public/js/tariff-engine.js`

---

## How It Works

1. Enter your journey details.
2. Calculate the expected fare.
3. Upload a meter photograph for Gemini Vision-based OCR.
4. Compare the expected fare against the meter reading and amount demanded.
5. Generate a complaint and send it to the Pune RTO through WhatsApp.

---

## Technology Stack

- **Backend:** Node.js (ESM HTTP server & serverless handlers)
- **AI / Voice / OCR:** Google Gemini API (`gemini-3.5-flash-lite`, `gemini-2.5-flash-preview-tts`, 10-tool function calling)
- **Maps & Persistence:** Google Maps Platform + Google Cloud Firestore (with OSM/in-memory fallbacks)
- **Frontend:** Progressive 8-screen mobile-first PWA (HTML, CSS, Vanilla ES Modules)
- **Deployment:** Google Cloud Run (`asia-south1`, Mumbai)

---

## Getting Started

### Prerequisites

- Node.js
- npm
- Gemini API key (optional; used for voice, agent assistance and photo recognition)

### 1. Clone the Repository

```bash
git clone https://github.com/Anushka0827/MeterCheck-AI-Pune.git
cd MeterCheck-AI-Pune
```

### 2. Install Dependencies

```bash
npm install
```

### 3. Configure Environment Variables

Create a `.env` file using the example:

```bash
cp .env.example .env
```

Add your Gemini API key:

```env
GEMINI_API_KEY=your_gemini_api_key
GEMINI_MODEL=gemini-3.5-flash-lite
```

### 4. Run Locally

```bash
node --env-file=.env src/server.js
```

Or:

```bash
npm start
```

**Note:** Fare calculation and complaint generation work without a Gemini API key. Meter OCR requires `GEMINI_API_KEY`.

### 5. Open the Application

Visit:

`http://localhost:8080`

---

## API Reference

### Meter OCR

`POST /api/ocr-meter`

Processes an uploaded meter photograph in memory using the Gemini Vision API (`gemini-2.5-flash`). Returns `fare: null` with `"confidence": "low"` when digits are unreadable.

**Response format:**

```json
{
  "fare": 124,
  "confidence": "high",
  "note": "Red LED digits clearly show 124.00. Please verify against the photo."
}
```

Confidence values use discrete tiers: `"high" | "medium" | "low"`. See [Design.md](Design.md) for all frozen API contracts and system architecture.

---

### Route, Places & Reverse Geocoding

- `POST /api/route` — computes driving distance (km), duration, encoded polyline, OpenStreetMap URL, and Google Maps URL.
- `GET /api/places?q=...` — returns Pune & PCMC place autocomplete suggestions.
- `GET /api/reverse?lat=...&lng=...` — resolves tapped/dragged map coordinates to readable Pune area names.
- Uses **OpenStreetMap (Nominatim + OSRM + Leaflet)** by default (free, no key needed). Optional `GOOGLE_MAPS_API_KEY` switches backend routing/places to Google Maps Platform.

---

## Running Tests

```bash
npm test
```

---

## Cloud deployment

The sprint demo runs on Cloud Run in Mumbai. Use the Dockerfile with Node 22. Provide secrets through Secret Manager and keep the local .env out of Git. Use a referrer-restricted GOOGLE_MAPS_BROWSER_KEY for the client and a separate GOOGLE_MAPS_API_KEY for server routing. Configure a stable SESSION_SECRET and GOOGLE_CLOUD_PROJECT for opt-in Firestore history.

The optional scripts/deploy-event.py provisions cloud resources and publishes the service. Set CLOUDSDK_CORE_ACCOUNT and GOOGLE_CLOUD_PROJECT in the environment and review project permissions and billing before running it.

## Privacy & Security

- Gemini API requests are handled server-side.
- Meter photographs are not stored.
- OCR endpoint includes rate limiting.
- Extracted meter readings require manual verification.
- API credentials must never be committed to Git.

---

## Disclaimer

MeterCheck Pune is an informational fare-checking tool. OCR results and fare calculations should be independently verified.

The tool does not establish whether a driver has committed an offence, certify meter calibration, or guarantee the outcome of an RTO complaint.

Always refer to applicable official Pune RTO tariff notifications for authoritative fare rules.

---

## License & Authorship

**Copyright © 2026 Anushka Nitin Ugale ([@Anushka0827](https://github.com/Anushka0827)). All rights reserved.**

This project was created solo by **Anushka Nitin Ugale** for **PromptWars x HackAegis x DYPTC** (6 December 2026). See [LICENSE](LICENSE) for terms. No permission is granted to copy, reuse, redistribute, or claim this codebase as your own without written permission.

---

**Built to make everyday auto-rickshaw journeys in Pune more transparent.**
