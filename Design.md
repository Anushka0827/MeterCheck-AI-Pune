# MeterCheck AI — System Design & Architecture

**Track:** Google Gemini Sprints – Pune & Pimpri-Chinchwad (Urban Mobility & AI for India)
**Core Principle:** *"Gemini reasons. Deterministic software calculates. Verified sources establish the rules."*

---

## 1. Product Overview & Visual Design System

**MeterCheck AI** is a consumer-grade, mobile-first urban mobility fare verification and grievance-redressal assistant built for **Pune and Pimpri-Chinchwad (PCMC)** commuters. It helps passengers check expected auto-rickshaw and cab fares before paying, detect unrecalibrated meters following the **1 September 2026** RTO tariff revision (temporary tariff cards valid until **28 February 2027**), verify app-cab quotes, converse by voice or text in **English (`en`)**, **Marathi (`mr`)**, and **Hindi (`hi`)**, and prepare editable Pune RTO WhatsApp (`8275330101`) grievance drafts.

### Monochrome Consumer Visual Tokens (`public/styles.css`, `public/mobile-pwa.css`)
- **Surfaces & Text:** Primary background `#FFFFFF`, Secondary surface `#F5F5F5`, Primary ink `#111111`, Secondary ink `#626262`, Borders `#E5E7EB` (with optional user-toggled dark theme).
- **Primary Actions & Touch Ergonomics:** `#111111` CTA background with `#FFFFFF` label, `>= 52px` primary button height (`>= 48px` coarse-pointer targets), `8px` spacing grid, `12px`/`16px` radii, tabular numerals (`font-variant-numeric: tabular-nums`), and zero passenger-facing emoji clutter.
- **Semantic Status Tokens:** Success `#16794B`, Warning `#A65D03`, Error `#B42318`.

### 8-Screen Progressive Journey (`public/index.html`, `public/js/app.js`)
1. **Welcome & Onboarding:** Studio landing + first-time optional name/guest setup (respects `prefers-reduced-motion`; returning users skip directly to Home).
2. **Personalized Home (`Home` Tab):** Time-aware greeting, `"Where are you going?"` search trigger, `"Try voice mode"`, and a single optional `"Try a demo journey"` action.
3. **Pickup & Destination:** Debounced Pune/PCMC autocomplete (`GET /api/places`), GPS current location (`GET /api/reverse`) with graceful permission-denied fallback, swap/clear controls, and interactive draggable map pins.
4. **Route & Vehicle Selection:** Interactive Google Maps JS (`GET /api/maps-config`) with automatic Carto/OSM Leaflet fallback (`public/js/map-view.js`), road distance & duration (`POST /api/route`), and strict **Auto-rickshaw** vs **Cab** selection.
5. **Expected Fare:** Instant deterministic `₹` calculation (`public/js/journey-state.js` + `public/js/tariff-engine.js`), expandable fare breakdown, inline time/zone/luggage controls for Auto, and upfront booked fare comparison for Cab (**auto RTO meter rates are never applied to cabs**).
6. **Fare Verification:** Driver quote input, optional Gemini Vision meter photo scan (`POST /api/ocr-meter`) and vehicle registration plate scan (`POST /api/ocr-plate`) with confidence badges and manual edit confirmation.
7. **Investigation Result:** Maps strictly to **6 calm, non-accusatory outcomes** (`consistent`, `additional_info_required`, `recalibration_issue`, `exceeds_meter`, `fare_discrepancy`, `insufficient_evidence`), spoken readout (`public/js/fare-summary.js`), and three actions: **Ask MeterCheck AI**, **Prepare a complaint**, and **Save journey**.
8. **RTO Complaint Draft:** Editable localized grievance text clearly marked `"Draft prepared — not yet submitted"`, reviewed `https://wa.me/918275330101` handoff (never auto-submitted), copy button, and downloadable/shareable PNG evidence card (`public/js/pwa-mobile.js`).
- **Activity & Profile Tabs:** Opt-in saved journeys & prepared complaint drafts (`GET/POST/PATCH/DELETE /api/storage`) with individual delete & clear-all controls, plus collapsible 1 Sep 2026 Pune RTO tariff reference.

---

## 2. System Architecture

```mermaid
flowchart TD
    User["Commuter (Mobile PWA / Desktop Split View)"] --> Shell["8-Screen Web App (app.js + i18n.js + map-view.js)"]
    Shell -->|"Instant local state & math"| Store["Canonical Journey Store (journey-state.js + tariff-engine.js)"]
    Shell -->|"WebAudio 12-bar waveform + MediaRecorder"| VoiceUI["Voice Controller (voice-client.js)"]
    Shell -->|"HTTP JSON + X-Request-Id + HMAC Session"| Server["Node.js ESM Server (src/server.js / api/*.js)"]

    Server --> Limiter["Sliding-Window Rate Limiter + Redacting Logger (lib/logger.js)"]
    Limiter --> Maps["Route, Places & Maps Config (lib/maps-service.js + api/maps-config.js)"]
    Limiter --> OCR["Meter & Plate Vision OCR (lib/gemini-ocr.js + lib/plate-ocr.js)"]
    Limiter --> Agent["10-Tool Multi-Turn Fare Agent (lib/fare-agent.js)"]
    Limiter --> VoiceAPI["Multilingual Voice & WAV TTS Pipeline (lib/voice-session.js)"]
    Limiter --> Storage["Opt-In Storage Repository (lib/storage-repo.js + api/storage.js)"]

    Agent -->|"Shared getSavedJourneysFn (verified UID)"| Storage
    Agent -->|"Deterministic tools"| Store
    Agent -->|"Route & zone lookup"| Maps
    VoiceAPI -->|"Multi-turn investigation"| Agent

    OCR --> GeminiFlash["Gemini API (gemini-3.5-flash-lite)"]
    Agent --> GeminiFlash
    VoiceAPI --> GeminiFlash
    VoiceAPI --> GeminiTTS["Gemini TTS (gemini-2.5-flash-preview-tts -> 44B RIFF WAV)"]
    Maps --> UpstreamMaps["Google Routes & Places API / OSM Nominatim & OSRM"]
    Storage --> Firestore["Cloud Firestore REST v1 / Honest Memory Fallback"]
```

---

## 3. Multi-Turn 10-Tool Agent (`lib/fare-agent.js`)

Gemini never performs mental fare arithmetic or invents rules. `POST /api/agent/assist` orchestrates multi-turn `journeyState` updates (including stateless `undo` history) across **10 validated function-calling tools**, backed by a deterministic multilingual NLU fallback (`en`, `mr`, `hi`, Hinglish, Marathi-English) when offline or without `GEMINI_API_KEY`:

1. `resolve_location` — Autocomplete Pune/PCMC places or reverse-geocode `(lat, lng)`.
2. `calculate_route` — Driving distance (`km`), duration, polyline, alternate `routeBand`, and PMC/PCMC vs outside municipal zone detection.
3. `retrieve_tariff` — Verified 1 Sep 2026 Pune & PCMC RTO auto tariff or cab consumer rules.
4. `calculate_expected_fare` — Deterministic expected fare without requiring `amountDemanded` (strict Auto vs Cab separation).
5. `extract_meter_reading` — Gemini Vision meter fare extraction with confidence gating.
6. `extract_vehicle_number` — Indian registration normalization (`MH-12`, `MH-14`, `BH` series).
7. `update_journey` — Partial conversational delta updates (`pickup`, `destination`, night time, `luggageDelta`, `vehicleCategory`, `undo`, `reset`).
8. `investigate_discrepancy` — Non-accusatory 6-outcome comparison across expected fare, meter reading, and driver quote.
9. `prepare_complaint` — Localized (`en`/`mr`/`hi`) editable WhatsApp draft (`draftStatus: "prepared_not_submitted"`, `autoSubmitted: false`).
10. `retrieve_saved_journeys` — Reads opt-in user journey history from the shared `storageRepo` after HMAC session ownership verification.

---

## 4. Voice Pipeline (`public/js/voice-client.js`, `lib/voice-session.js`)

- **Real Audio Capture & Waveform:** Prioritizes `navigator.mediaDevices.getUserMedia` + `MediaRecorder` piped into `AudioContext` + `AnalyserNode` (`fftSize = 64`) to drive a live 12-bar waveform (`onAudioLevel`) and smart silence auto-stop (`>= 400ms` speech followed by `>= 1600ms` quiet), while running `SpeechRecognition` strictly as an optional non-blocking interim preview.
- **10 Explicit States (`VOICE_STATES`):** `idle`, `requesting_permission`, `connecting`, `listening`, `processing`, `speaking`, `waiting_confirmation`, `reconnecting`, `error`, `ended` — with guaranteed `MediaStreamTrack.stop()` and `AudioContext.close()` hardware cleanup on stop/close.
- **Server Transcription & Gemini TTS:** `POST /api/agent/voice-session` transcribes mixed Marathi/Hindi/English audio in memory via `gemini-3.5-flash-lite`, updates `journeyState`, builds a 1–2 sentence localized `spokenReply`, and synthesizes natural speech via `gemini-2.5-flash-preview-tts` (`Kore` voice) wrapped in a 44-byte `RIFF/WAVE` PCM16LE container (`pcm16ToWavBase64`), falling back cleanly to browser `speechSynthesis` (`voiceschanged`-aware) if TTS is unavailable.

---

## 5. Persistence, Security & Offline Architecture

- **Firestore REST v1 + Honest Fallback (`lib/storage-repo.js`, `api/storage.js`):**
  - Supports `users/{uid}`, `users/{uid}/journeys/{journeyId}`, `users/{uid}/complaints/{complaintId}`, and `tariffs/{tariffId}` via zero-dependency Cloud Firestore REST v1, falling back non-blockingly to in-memory storage.
  - **Honesty Rule:** Reports `persistenceMode: "firestore"` (`firestoreVerified: true`) **only** after a verified 2xx Firestore response; otherwise reports `"memory-fallback"`.
  - **HMAC-SHA256 Ownership & Opt-In:** Every user-scoped read/write/delete verifies `<uid>.<hmac>` ownership (`401` on missing/invalid token, `403` on cross-user `uid` mismatch or `OPT_IN_REQUIRED`). Deterministic `fingerprint` prevents duplicate journey saves, and raw GPS coordinates, photos, audio, plates, and secrets are stripped before storage.
- **Maps Client Config (`GET /api/maps-config`):** Serves `GOOGLE_MAPS_BROWSER_KEY` when configured (`provider: "google"`) or `"osm-fallback"` when unset — never reading or exposing `GEMINI_API_KEY` or `GOOGLE_MAPS_API_KEY`.
- **Offline Service Worker (`public/sw.js`):** Precaches the 8-screen app shell, `/js/journey-state.js`, `/js/map-view.js`, `/js/tariff-engine.js`, local Leaflet assets, and `/config/tariff.json` for 100% offline Pune RTO fare math, while strictly bypassing cache for all `/api/*` and non-GET requests.
- **Redacting Structured Logger (`lib/logger.js`):** Redacts API keys, session tokens, base64 media, vehicle plates, personal mobile numbers (preserving public helpline `8275330101`), coordinates, and transcripts across all logs.
- **Deployment Targets:** Production-hardened `Dockerfile` (`node:22-slim`, non-root `USER node`, `/api/health` `HEALTHCHECK` on `PORT=8080`) for Google Cloud Run (`asia-south1`), plus full serverless parity via `api/*.js` and `vercel.json`.
