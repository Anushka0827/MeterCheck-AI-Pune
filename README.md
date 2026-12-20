# MeterCheck AI

A multilingual auto and cab fare checker for Pune and Pimpri-Chinchwad, built by Anushka Ugale for Gemini 4 Sprints, Pune Edition.

[Web demo](https://metercheck-ai-352717451485.asia-south1.run.app/) · [Mobile web app](https://metercheck-ai-352717451485.asia-south1.run.app/?source=pwa)

[Watch the two-minute walkthrough](https://anushka0827.github.io/MeterCheck-AI-Pune/) · [Download MP4](https://raw.githubusercontent.com/Anushka0827/MeterCheck-AI-Pune/main/docs/demo.mp4)

## Run locally

Use Node.js 22 or later. The server uses built-in Node modules and the browser assets are bundled. From the project root, run the following commands.

```sh
npm test
npm start
```

Open http://localhost:8080 and select **Try a demo journey**. For a quick check, use a driver request of ₹150 and a meter reading of ₹120. The difference should be ₹30. Switch to Hindi or Marathi on the results screen.

## Optional services

Copy .env.example to .env and run `node --env-file=.env src/server.js` for local integrations. Keep credentials outside version control.

- Gemini handles audio transcription, text questions, photo reading and speech generation. The browser can fall back to device speech synthesis.
- The browser key is visible to visitors. Restrict it to the Maps JavaScript API and your allowed web origins. The server key is for Routes, Places and Geocoding. Without Maps credentials, the app can use OpenStreetMap and OSRM.
- Cloud Run uses its service identity for Firestore. Set GOOGLE_CLOUD_PROJECT and a stable, random SESSION_SECRET. Local storage on the server is temporary without Firestore.
- The optional scripts/deploy-event.py provisions Google Cloud resources and deploys publicly. It requires CLOUDSDK_CORE_ACCOUNT and GOOGLE_CLOUD_PROJECT in the shell. Review the script and project billing before using it.

## Implementation

The server routes are in src/server.js. The browser fare calculations, shared comparison, language strings and trip state live in public/js. The Gemini and storage adapters live in lib. The test suite covers fare math, multilingual voice turns, Maps, session isolation, API behavior and offline caching.

The tariff table is versioned in config/tariff.json. Check rates against current local notifications before using them for a new region. Trip estimates depend on route selection. Verify extracted photo values and the final invoice before acting. Complaint drafts are editable and require the rider to send them.

The sprint builds on an earlier Pune fare calculator. This review snapshot omits account-specific deployment settings. Third-party dependencies retain their accompanying licenses.
