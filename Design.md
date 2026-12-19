# MeterCheck AI — System Design & Frozen Contracts

**Track:** Google Gemini 4 Sprints – Pune (Open Innovation / AI for India)  
**Core Principle:** *"Gemini reasons. Deterministic software calculates. Verified sources establish the rules."*

---

## 1. Product Overview

**MeterCheck AI** is a mobile-first urban mobility fare verification and grievance-redressal assistant focused initially on **Pune and Pimpri-Chinchwad (PCMC)**. Commuters face unrecalibrated auto-rickshaw meters following the **1 September 2026** tariff revision, inflated off-meter quotes at crowded transit hubs, unexplained cab surcharges (such as unauthorized AC charges or off-platform demands), and high friction when filing evidence-backed complaints with the Pune RTO.

MeterCheck AI combines:
1. **Deterministic Fare Arithmetic** (`public/js/tariff-engine.js`, `config/tariff.json`) so official RTO math never hallucinates.
2. **Gemini Multimodal & Agentic Reasoning** (`gemini-2.5-flash` and Live native audio) to extract meter/plate evidence, converse in **English (`en`)**, **Marathi (`mr`)**, and **Hindi (`hi`)**, invoke deterministic verification tools, and draft editable RTO WhatsApp complaints.

---

## 2. Feature Matrix (Implemented vs. Sprint Scope)

| Capability | Phase 1 Status | Sprint Target | Owner |
|---|---|---|---|
| Pune & PCMC 1 Sep 2026 deterministic tariff engine | Implemented | Preserve untouched | Coordinator |
| Unrecalibrated meter guard (cards valid until 28 Feb 2027) | Implemented | Preserve + explain in EN/MR/HI | Worker A / B |
| OpenStreetMap + Google Routes/Places distance & pin picker | Implemented | Tool-callable by Gemini agent | Worker A |
| Gemini Vision meter fare OCR (`POST /api/ocr-meter`) | Implemented | Preserve schema + reliability | Worker D |
| Centralized config, redacting logger, timeouts & retries | Implemented (Phase 1) | Shared across all workers | Coordinator |
| Vehicle number plate OCR (`POST /api/ocr-plate`) | Frozen Contract | Implement in Phase 2 | Worker D |
| Agentic fare & cab-dispute investigator (`POST /api/agent/assist`) | Frozen Contract | Implement in Phase 2 | Worker A |
| Multilingual voice & i18n (`en`, `mr`, `hi`, `POST /api/agent/voice-session`) | Frozen Contract | Implement in Phase 2 | Worker B |
| Passenger UI for Cab/Auto, Plate OCR, Voice & AI Investigator | Planned | Implement in Phase 2 | Worker C |
| Container hardening, smoke tests & Cloud Run deployment | Partial (`Dockerfile`) | Deploy to `geminisprints26pnq-4866` | Worker E + Coordinator |

---

## 3. System Architecture

```mermaid
flowchart TD
    User["Commuter (Mobile / Desktop Web)"] --> UI["Vanilla Web UI (EN / MR / HI + Leaflet OSM + Mic/Camera)"]
    UI -->|"Local instant preview"| ClientEngine["Shared Pure Tariff Engine (tariff-engine.js)"]
    UI -->|"HTTP JSON API (X-Request-Id)"| Server["Node.js ESM Server (Cloud Run / Vercel Functions)"]

    Server --> Limiter["Sliding-Window Rate Limiter + Redacting Logger"]
    Limiter --> MeterOCR["Meter OCR (lib/gemini-ocr.js)"]
    Limiter --> PlateOCR["Plate OCR (lib/plate-ocr.js)"]
    Limiter --> Agent["Fare Investigator Agent (lib/fare-agent.js)"]
    Limiter --> Voice["Voice & Multilingual Session (lib/voice-session.js)"]
    Limiter --> Maps["Route & Places Service (lib/maps-service.js)"]

    Agent -->|"Tool Call: evaluateRide"| ServerEngine["Deterministic Tariff & Cab Rules"]
    Agent -->|"Tool Call: computeDrivingRoute"| Maps
    ServerEngine --> TariffJSON["Verified Rules (config/tariff.json)"]

    MeterOCR --> GeminiAPI["Google Gemini API (gemini-2.5-flash)"]
    PlateOCR --> GeminiAPI
    Agent --> GeminiAPI
    Voice --> GeminiLive["Gemini Live / Audio API"]
    Maps --> RouteProviders["OpenStreetMap (Nominatim + OSRM) / Google Maps API"]
```

---

## 4. Agent Tool Responsibilities

Gemini is **never** permitted to perform mental arithmetic for official fares or invent regulatory rules. Instead, `lib/fare-agent.js` exposes strict deterministic function declarations to Gemini:

1. `calculate_official_auto_fare({ distanceKm, asked, rideDateTime, zone, bags, meter })`
   - Calls `evaluateRide(...)` in `public/js/tariff-engine.js` against `config/tariff.json`.
   - Returns exact `tariffFare`, `fairLimit`, `verdictCode`, `overFairLimit`, and `meter` calibration status.
2. `lookup_pune_driving_route({ origin, destination })`
   - Calls `computeDrivingRoute(...)` in `lib/maps-service.js` to ground `distanceKm` and `durationText`.
3. `evaluate_cab_dispute({ distanceKm, upfrontAppFare, demandedAmount, acRefusedOrExtraCharged, offAppDemand })`
   - Applies transparent, non-invented consumer discrepancy checks (e.g., demanded fare vs. booked app fare, extra AC surcharge demands, off-meter/off-app coercion) clearly labeled as consumer-protection guidance rather than auto-rickshaw RTO tariff law.
4. `draft_rto_complaint({ evaluation, vehicleNumber, route, rideDateTime, language })`
   - Produces an editable Pune RTO WhatsApp message (`918275330101`) localized in `en`, `mr`, or `hi`.

---

## 5. Frozen Shared API Contracts

All JSON API responses include `Content-Type: application/json; charset=utf-8`, `X-Request-Id: <uuid>`, and standard security headers (`X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`).

### 5.1 `POST /api/ocr-meter` *(Implemented — Frozen)*

- **Purpose:** Extract only the displayed Rupee (`₹`) fare from an auto-rickshaw meter photograph without guessing.
- **Request Schema (`application/json`, max 7 MB wrapper / 5 MB image):**
  ```json
  {
    "imageBase64": "<base64-encoded bytes or data URL>",
    "mimeType": "image/jpeg | image/png | image/webp | image/heic | image/heif"
  }
  ```
- **Response Schema (`200 OK`):**
  ```json
  {
    "fare": 124,
    "confidence": "high",
    "note": "Red LED digits clearly show 124.00 in the FARE window."
  }
  ```
  - `fare`: `number | null` (`0` to `50000`, rounded to at most 2 decimals; `null` if blurry, glared, cut off, or not a fare meter).
  - `confidence`: `"high" | "medium" | "low"` (forced to `"low"` whenever `fare` is `null`).
  - `note`: `string` (`1`–`240` chars).
- **Validation & Error Responses:**
  - `400`: Invalid JSON, unsupported `mimeType`, or malformed base64.
  - `413`: Image exceeds 5 MB (`maxImageBytes`).
  - `429`: Per-IP rate limit exceeded (`Retry-After` header set).
  - `502` / `504`: Upstream Gemini error or timeout.
  - `503`: `GEMINI_API_KEY` not configured.
- **Privacy Requirements:** Image bytes exist strictly in request memory, are never written to disk, and are redacted (`[REDACTED_MEDIA]`) by `lib/logger.js`.

---

### 5.2 `POST /api/ocr-plate` *(Frozen Contract for Phase 2 — Worker D)*

- **Purpose:** Extract an Indian vehicle registration number (e.g., `MH-12-AB-1234` Pune or `MH-14-...` PCMC) from a passenger's photo of the auto/cab to pre-fill the editable RTO complaint.
- **Request Schema (`application/json`, max 7 MB wrapper / 5 MB image):**
  ```json
  {
    "imageBase64": "<base64-encoded bytes or data URL>",
    "mimeType": "image/jpeg | image/png | image/webp | image/heic | image/heif"
  }
  ```
- **Response Schema (`200 OK`):**
  ```json
  {
    "plate": "MH-12-AB-1234",
    "rtoCode": "MH-12",
    "isPuneRegion": true,
    "confidence": "high",
    "note": "Yellow rear number plate clearly legible; verify characters before filing."
  }
  ```
  - `plate`: `string | null` (normalized uppercase `XX-00-XX-0000` when readable; `null` if any digit/letter is ambiguous — **never guess**).
  - `rtoCode`: `string | null` (e.g., `"MH-12"` Pune, `"MH-14"` Pimpri-Chinchwad, or `null`).
  - `isPuneRegion`: `boolean` (`true` for `MH-12` / `MH-14`).
  - `confidence`: `"high" | "medium" | "low"` (forced to `"low"` if `plate` is `null`).
  - `note`: `string` (`1`–`240` chars reminding user to verify against photo).
- **Validation & Error Responses:** Same status codes (`400`, `405`, `413`, `429`, `502`, `503`, `504`) and rate-limiter bucket rules as `/api/ocr-meter`.
- **Privacy Requirements:** Never store the image; never log the extracted `plate` value (`lib/logger.js` redacts both `plate` keys and Indian registration regex patterns).

---

### 5.3 `POST /api/agent/assist` *(Frozen Contract for Phase 2 — Worker A)*

- **Purpose:** Multimodal/multilingual fare investigation endpoint using Gemini tool calling over deterministic fare, cab-dispute, and routing tools.
- **Request Schema (`application/json`, max 64 KB):**
  ```json
  {
    "query": "Driver is asking 250 rupees from Shivajinagar to Kothrud at 11:30 pm, meter shows 96",
    "language": "en",
    "mode": "auto",
    "context": {
      "origin": "Shivajinagar Metro Station",
      "destination": "Kothrud Stand",
      "distanceKm": 6.2,
      "asked": 250,
      "meter": 96,
      "upfrontAppFare": null,
      "acSurchargeDemanded": false,
      "rideDateTime": "2026-12-19T23:30",
      "zone": "urban",
      "bags": 0,
      "vehicleNumber": ""
    }
  }
  ```
  - `query`: `string` (`1`–`1200` chars, required if `context.distanceKm` or `context.asked` is missing; optional when structured `context` is complete).
  - `language`: `"en" | "mr" | "hi"` (defaults to `"en"`).
  - `mode`: `"auto" | "cab"` (defaults to `"auto"`).
  - `context`: optional partial ride snapshot from the UI form.
- **Response Schema (`200 OK`):**
  ```json
  {
    "language": "en",
    "mode": "auto",
    "summary": "For a 6.2 km urban trip at 11:30 pm, no urban night surcharge applies yet (starts at midnight). The official Pune RTO tariff is ₹124 (fair up to ₹136). Asking ₹250 is an overcharge of ₹114 above the fair limit.",
    "extractedParams": {
      "origin": "Shivajinagar Metro Station",
      "destination": "Kothrud Stand",
      "distanceKm": 6.2,
      "asked": 250,
      "meter": 96,
      "zone": "urban",
      "bags": 0,
      "rideDateTime": "2026-12-19T23:30"
    },
    "evaluation": {
      "tariffFare": 124,
      "fairLimit": 136,
      "asked": 250,
      "verdictCode": "overcharge",
      "verdictLabel": "Overcharge",
      "verdictTone": "red",
      "overFairLimit": 114,
      "overTariff": 126,
      "meter": {
        "provided": true,
        "meter": 96,
        "calibrated": false,
        "status": "unrecalibrated",
        "flags": [],
        "message": "Meter probably not recalibrated; temporary tariff card applies until 28 Feb 2027."
      }
    },
    "discrepancy": {
      "classification": "overcharge_unrecalibrated_meter",
      "confidence": "high",
      "uncertaintyNote": "Distance relies on OSRM shortest driving route; +10% route margin applied."
    },
    "citations": [
      {
        "title": "Pune & PCMC RTO Auto Tariff (Effective 1 Sep 2026)",
        "detail": "₹30 first 1.5 km + ₹20/km extra; urban night +25% applies 00:00–05:00 only."
      }
    ],
    "recommendedActions": [
      "Pay according to the official 1 Sep 2026 tariff card (₹124, fair up to ₹136) since the meter (₹96) appears unrecalibrated.",
      "If the driver insists on ₹250, record the vehicle plate safely and submit the pre-filled Pune RTO WhatsApp complaint."
    ],
    "complaintDraft": {
      "message": "...",
      "whatsappUrl": "https://wa.me/918275330101?text=..."
    },
    "toolsInvoked": ["calculate_official_auto_fare"]
  }
  ```
- **Validation & Error Responses:** `400` invalid schema/unsupported language, `405` non-POST, `413` body > 64 KB, `429` rate limit, `502`/`504` upstream failure, `503` missing `GEMINI_API_KEY` (note: if `GEMINI_API_KEY` is absent and complete numeric `context` is supplied, deterministic fallback is permitted with `"toolsInvoked": ["deterministic_fallback"]`).
- **Privacy Requirements:** Never log `query`, `vehicleNumber`, `origin`, `destination`, or `complaintDraft.message`. Log only `language`, `mode`, `toolsInvoked`, token counts, and `durationMs`.

---

### 5.4 `POST /api/agent/voice-session` *(Frozen Contract for Phase 2 — Worker B)*

- **Purpose:** Process short passenger voice/spoken turns (audio clip or browser-transcribed speech in `en`, `mr`, or `hi`) and/or mint safe session configuration for voice interaction without exposing `GEMINI_API_KEY` to the browser.
- **Request Schema (`application/json`, max 7 MB when `audioBase64` is provided):**
  ```json
  {
    "language": "mr",
    "transcript": "हिंजवडी ते हडपसर ऑटोसाठी ड्रायव्हरने ८५० रुपये मागितले",
    "audioBase64": null,
    "audioMimeType": null,
    "mode": "auto",
    "context": {}
  }
  ```
  - At least one of `transcript` (`1`–`1200` chars) or `audioBase64` (`audio/webm`, `audio/wav`, `audio/mp4`, `audio/ogg`, `audio/pcm`, max 5 MB) is required.
- **Response Schema (`200 OK`):**
  ```json
  {
    "language": "mr",
    "bcp47": "mr-IN",
    "recognizedText": "हिंजवडी ते हडपसर ऑटोसाठी ड्रायव्हरने ८५० रुपये मागितले",
    "spokenReply": "हिंजवडी ते हडपसर २६ किमीसाठी अधिकृत पुणे आरटीओ भाडे ५२० रुपये आहे आणि १० टक्के मार्ग सवलतीसह ५७२ रुपयांपर्यंत योग्य आहे. ८५० रुपये ही अतिरिक्त मागणी आहे.",
    "assistResult": {
      "extractedParams": { "distanceKm": 26.1, "asked": 850 },
      "evaluation": { "tariffFare": 522, "fairLimit": 574, "verdictCode": "overcharge" },
      "complaintDraft": { "message": "...", "whatsappUrl": "https://wa.me/918275330101?text=..." }
    }
  }
  ```
- **Validation & Error Responses:** `400` missing audio & transcript or unsupported MIME/language, `413` audio > 5 MB, `429` rate limit (`10 req/min/IP`), `502`/`503`/`504`.
- **Privacy Requirements:** Raw voice audio (`audioBase64`) and transcripts (`transcript`, `recognizedText`) are processed strictly in memory and redacted (`[REDACTED_MEDIA]`, `[REDACTED_PII]`) from all logs.

---

### 5.5 `GET /api/health` *(Implemented & Extended)*

- **Purpose:** Liveness, readiness, and non-secret capability discovery for the UI and Cloud Run health probes.
- **Response Schema (`200 OK`):**
  ```json
  {
    "ok": true,
    "ocrConfigured": true,
    "mapsProvider": "osm-osrm",
    "effectiveDate": "2026-09-01",
    "supportedLanguages": ["en", "mr", "hi"],
    "features": {
      "meterOcr": true,
      "plateOcr": false,
      "agentAssist": false,
      "voiceSession": false,
      "cabInvestigation": false
    }
  }
  ```
- **Privacy Requirements:** Exposes boolean capability flags only — never secret values, project IDs, or internal paths.

---

## 6. Data Flow

1. **Instant Local Loop:** Typing distance/quote in the form runs `evaluateRide` client-side in <1 ms for zero-latency feedback.
2. **Evidence Extraction Loop:** Uploading a meter or plate photo sends base64 bytes to `/api/ocr-meter` or `/api/ocr-plate` → Gemini Vision returns structured JSON + confidence → UI displays `"Check against the photo"` and populates editable inputs.
3. **Multilingual Voice / Agent Loop:** Speaking or typing a natural-language dispute in Marathi, Hindi, or English calls `/api/agent/voice-session` or `/api/agent/assist` → Gemini extracts trip entities and invokes deterministic tools (`computeDrivingRoute`, `evaluateRide`, `evaluate_cab_dispute`) → returns grounded explanation, cited rules, spoken summary, and localized WhatsApp complaint.

---

## 7. Configuration & Privacy Architecture

- **Separation of Concerns:**
  - `config/tariff.json`: Verified Pune & PCMC RTO tariff rules, night windows, luggage rate, and helpline number.
  - `config/app-config.js`: Verified Gemini model IDs, generation configs, supported languages (`en`, `mr`, `hi`), timeouts, bounded retry settings, payload/rate limits, and feature flags. Secrets are accessed exclusively via `getServerCredentials()`.
- **Mandatory Redaction (`lib/logger.js`):**
  - Redacts API keys (`AIza...`, `x-goog-api-key`, `Bearer ...`), base64 media, Indian vehicle plates (`MH-12-...`), 10-digit mobile numbers (preserving public RTO helpline `8275330101`), coordinates, and conversational fields across nested objects and error strings.

---

## 8. Deployment & Testing Strategy

- **Target Cloud Environment:** Google Cloud Run (`asia-south1`) in workshop project `geminisprints26pnq-4866` using `Dockerfile` (`PORT=8080`), while preserving `api/*.js` + `vercel.json` compatibility.
- **Automated Test Suite (`npm test` via `node --test`):**
  - `test/tariff-engine.test.js` — All 7 mandatory Pune RTO test cases, night boundaries, unrecalibrated vs. fast meter flags, and complaint URL formatting.
  - `test/maps.test.js` — Google Routes/Places, OSRM/Nominatim fallback, polyline decoding, and `/api/reverse`.
  - `test/server.test.js` — HTTP server & Vercel handler parity, rate limiting, and OCR error paths.
  - `test/foundation.test.js` — Centralized config, redacting logger, timeouts, bounded retries, and `/api/reverse` error handling.

---

## 9. Known Limitations

1. **Route Distance Variance:** Shortest OSRM/Google driving paths can differ from actual traffic detours; the `+10%` fair-limit margin is transparently labeled as a rule of thumb, not law.
2. **OCR Conditions:** Night glare, cracked acrylic, or angled plates can degrade OCR; unreadable inputs return `null` and require passenger confirmation.
3. **Cab Scope:** App-cab pricing is not governed by the auto-rickshaw meter tariff card; cab mode evaluates discrepancy against upfront booked fare, unauthorized AC surcharges, and off-app demands.
4. **Legal Disclaimer:** MeterCheck AI provides tariff information and evidence formatting, not legal advice; enforcement rests with the Pune RTO.

---

## 10. Swarm Parallel Execution & File Ownership

To prevent merge conflicts during Phase 2 parallel execution, file ownership is strictly partitioned:

| Role | Exclusive Owned Paths | Read-Only Dependencies |
|---|---|---|
| **Lead Coordinator** | `src/server.js`, `package.json`, `vercel.json`, `api/health.js`, `config/app-config.js`, `config/tariff.json`, `public/js/tariff-engine.js`, `Design.md` | All worker modules during Phase 3 integration |
| **Worker A — Gemini Intelligence** | `lib/fare-agent.js`, `lib/cab-dispute-rules.js`, `api/agent-assist.js`, `test/fare-agent.test.js` | `public/js/tariff-engine.js`, `lib/maps-service.js`, `config/app-config.js`, `lib/logger.js`, `lib/fetch-with-retry.js` |
| **Worker B — Voice & Multilingual** | `lib/voice-session.js`, `api/voice-session.js`, `public/js/i18n.js`, `public/js/voice-client.js`, `test/voice-session.test.js` | `config/app-config.js`, `lib/logger.js`, `lib/fetch-with-retry.js`, `Design.md` |
| **Worker C — Frontend Experience** | `public/index.html`, `public/styles.css`, `public/js/app.js` | `public/js/tariff-engine.js`, frozen contracts in `Design.md` |
| **Worker D — Multimodal OCR** | `lib/plate-ocr.js`, `api/ocr-plate.js`, `test/plate-ocr.test.js` | `lib/gemini-ocr.js`, `config/app-config.js`, `lib/logger.js`, `lib/fetch-with-retry.js` |
| **Worker E — Cloud Run Readiness** | `Dockerfile`, `.dockerignore`, `.gcloudignore`, `scripts/smoke-test.mjs`, `test/smoke.test.js` | `config/app-config.js`, `Design.md` |

### Dependency & Integration Order
1. **Concurrent Wave (Workers A, B, C, D, E):** All five workers execute concurrently against the frozen contracts in Section 5 without touching `src/server.js` or `package.json`.
2. **Coordinator Integration (Phase 3):**
   - Wire `POST /api/ocr-plate`, `POST /api/agent/assist`, and `POST /api/agent/voice-session` into `src/server.js` and `vercel.json` rewrites (`api/agent-assist.js` → `/api/agent/assist`, `api/voice-session.js` → `/api/agent/voice-session`).
   - Flip corresponding feature flags in `config/app-config.js` (`plateOcr`, `agentAssist`, `voiceSession`, `cabInvestigation` → `true`).
   - Connect `public/js/i18n.js` and `public/js/voice-client.js` imports in `public/js/app.js` if mocked during parallel dev.
3. **Independent Verification & Cloud Run Deploy (Phases 4–5):** Run full `npm test` + `scripts/smoke-test.mjs`, then deploy to Cloud Run (`geminisprints26pnq-4866`, `asia-south1`).
