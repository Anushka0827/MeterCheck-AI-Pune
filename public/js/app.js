import { fareSummary } from "./fare-summary.js";
import { createJourneyStore } from "./journey-state.js";
import { createMapView } from "./map-view.js";
import { createVoiceController } from "./voice-client.js";
import {
  applyTranslations,
  getTimeAwareGreeting,
  buildMultilingualComplaint,
} from "./i18n.js";
const $ = (id) => document.getElementById(id),
  all = (q) => [...document.querySelectorAll(q)],
  show = (id, v = true) => ($(id).hidden = !v),
  txt = (id, x) => ($(id).textContent = x ?? "—"),
  val = (id) => $(id).value.trim(),
  num = (id) => (val(id) === "" ? null : Number(val(id))),
  money = (x) => (x == null ? "—" : "₹" + x);
const store = createJourneyStore(),
  state = store.getState,
  update = store.updateJourney;
let lang = localStorage.mcLang || "en",
  screen = "welcome",
  map,
  stack = [],
  session = JSON.parse(localStorage.mcSession || "null"),
  pins = {},
  demo = false;
function alertUser(e) {
  let el = $("notice");
  if (!el) {
    el = document.createElement("aside");
    el.id = "notice";
    el.role = "alert";
    document.body.append(el);
  }
  el.textContent = e.message || e;
  el.hidden = false;
  clearTimeout(el.timer);
  el.timer = setTimeout(() => (el.hidden = true), 4800);
}
function click(id, fn) {
  $(id).onclick = async (e) => {
    try {
      await fn(e);
    } catch (err) {
      alertUser(err);
    }
  };
}
async function api(url, body, headers = {}) {
  const r = await fetch("/api/" + url, {
    method: body ? "POST" : "GET",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  const d = await r.json();
  if (!r.ok) throw Error(d.error || "Request failed");
  return d;
}
function active(el, b) {
  el.classList.toggle("is-active", b);
  if (el.classList.contains("vehicle-card"))
    el.classList.toggle("is-selected", b);
  el.setAttribute("aria-pressed", b);
}
const local = (en, hi, mr) => ({ en, hi, mr })[lang] || en;
function setTheme(mode) {
  document.documentElement.dataset.theme = mode;
  const dark = mode === "dark";
  document.querySelector('meta[name="theme-color"]').content = dark
    ? "#10141b"
    : "#ffffff";
  for (const el of all(".mode")) {
    el.textContent = dark ? "☀" : "☾";
    el.setAttribute("aria-label", dark ? "Light mode" : "Dark mode");
    el.onclick = () => {
      localStorage.mcTheme = dark ? "light" : "dark";
      setTheme(localStorage.mcTheme);
    };
  }
  map?.setTheme(dark);
}
const mobileEntry =
  new URLSearchParams(location.search).get("source") === "pwa" ||
  matchMedia("(display-mode: standalone)").matches;
function welcomeName() {
  const name = localStorage.mcName;
  txt(
    "home-greeting",
    name
      ? local("Welcome, " + name, "स्वागत है, " + name, name + ", तुमचे स्वागत आहे")
      : getTimeAwareGreeting(lang),
  );
}
function openApp() {
  if (localStorage.mcName?.trim()) {
    go("home");
    return;
  }
  show("welcome-splash", false);
  show("welcome-onboarding");
  window.scrollTo(0, 0);
}
$("welcome-onboarding").onsubmit = (e) => {
  e.preventDefault();
  const name = val("onboarding-name-input");
  if (!name) {
    $("onboarding-name-input").focus();
    return;
  }
  localStorage.mcName = name;
  welcomeName();
  go("home");
};
function language(l) {
  lang = localStorage.mcLang = l;
  applyTranslations(l);
  all("[data-lang]").forEach((el) => active(el, el.dataset.lang === l));
  welcomeName();
  txt(
    "welcome-brand-heading",
    local(
      "Welcome to MeterCheck",
      "MeterCheck में आपका स्वागत है",
      "MeterCheck मध्ये तुमचे स्वागत आहे",
    ),
  );
  txt("name-label", local("Your name", "आपका नाम", "तुमचे नाव"));
  $("onboarding-name-input").placeholder = local(
    "Enter your name",
    "अपना नाम लिखें",
    "तुमचे नाव लिहा",
  );
  txt("onboarding-continue-btn", local("Next →", "आगे →", "पुढे →"));
  if (screen === "result") {
    voice.stopSpeaking();
    result();
  }
  update({ preferredLanguage: l });
}
all("[data-lang]").forEach(
  (el) => (el.onclick = () => language(el.dataset.lang)),
);
function go(next, push = true) {
  if (next !== screen && push) stack.push(screen);
  if (screen === "result" && next !== screen) voice.stopSpeaking();
  screen = next;
  if (screen === "welcome") {
    show("welcome-splash");
    show("welcome-onboarding", false);
  }
  const welcome = screen === "welcome",
    maps = ["locations", "route-vehicle", "expected-fare"].includes(screen);
  $("app-shell").dataset.activeScreen = screen;
  $("app-shell").dataset.mapMobile = maps ? "visible" : "hidden";
  all(".app-screen").forEach(
    (el) => (el.hidden = el.id !== "screen-" + screen),
  );
  show("app-topbar", !welcome);
  show("bottom-nav", ["home", "profile", "activity"].includes(screen));
  show("topbar-back-btn", screen !== "home");
  all("[data-tab]").forEach((el) => active(el, el.dataset.tab === screen));
  window.scrollTo(0, 0);
  $("sheet-stage").scrollTop = 0;
  if (!welcome) {
    localStorage.mcVisited = "1";
    map ??= createMapView($("map-canvas"), {
      onPinChange: ({ type, lat, lng }) => {
        if (screen !== "locations") go("locations");
        pin(type, { lat, lng });
      },
    });
    requestAnimationFrame(() => map.resize());
  }
  if (screen === "activity") historyList().catch(alertUser);
  if (screen === "profile") {
    $("profile-name-input").value = localStorage.mcName || "";
    $("profile-optin-checkbox").checked = !!session?.profile?.historyOptIn;
  }
  if (screen === "expected-fare") fare();
  if (screen === "route-vehicle") routeSummary();
  if (screen === "verify-fare") verifyForm();
  if (screen === "result") result();
}
function fresh() {
  store.resetJourney();
  update({ preferredLanguage: lang });
  demo = false;
  pins = {};
  map?.clearAll();
  for (let id of [
    "pickup-input",
    "destination-input",
    "rv-manual-distance-input",
    "verify-extra-charges-input",
    "verify-meter-input",
    "verify-demanded-input",
    "verify-plate-input",
    "verify-cab-booked-input",
    "cab-upfront-fare-input",
  ])
    $(id).value = "";
  show("location-status-banner", false);
  show("result-save-toast", false);
  for (let k of ["meter", "cab", "plate"]) show(k + "-ocr-feedback", false);
}
function plan() {
  fresh();
  go("locations");
}
click("start", plan);
click("enter", openApp);
click("topbar-brand", () => go("welcome"));
click("topbar-back-btn", () => go(stack.pop() || "home", false));
all("[data-go]").forEach(
  (el) =>
    (el.onclick = () =>
      el.dataset.go === "locations" ? plan() : go(el.dataset.go)),
);
all("[data-tab]").forEach(
  (el) =>
    (el.onclick = () => {
      stack = ["welcome", "home"];
      go(el.dataset.tab, false);
    }),
);
click("home-search-trigger", plan);
click("activity-start-btn", plan);
function sample() {
  fresh();
  demo = true;
  update({
    pickup: "Pune Station",
    destination: "Swargate",
    pickupCoords: { lat: 18.5285, lng: 73.8744 },
    destinationCoords: { lat: 18.5018, lng: 73.8636 },
    distanceKm: 5.2,
    durationText: "18 min · Demo",
    rideDateTime: new Date().toISOString().slice(0, 10) + "T14:00",
    amountDemanded: 160,
    meterReading: 105,
  });
  go("route-vehicle");
}
click("sample", sample);
click("home-demo-btn", sample);
function pin(type, c, label) {
  pins[type] = c;
  $(type + "-input").value =
    label || c.lat.toFixed(5) + ", " + c.lng.toFixed(5);
  map.setPins({
    pickupCoords: pins.pickup || null,
    destinationCoords: pins.destination || null,
    fit: true,
  });
  $("places-suggestions-list").replaceChildren();
}
let timer,
  seq = 0;
for (const type of ["pickup", "destination"]) {
  const el = $(type + "-input");
  el.oninput = () => {
    delete pins[type];
    const q = el.value.trim(),
      token = ++seq;
    clearTimeout(timer);
    $("places-suggestions-list").replaceChildren();
    if (q.length < 2) return;
    timer = setTimeout(async () => {
      try {
        let d = await api("places?q=" + encodeURIComponent(q));
        if (token !== seq || document.activeElement !== el) return;
        for (let item of d.suggestions || []) {
          let b = document.createElement("button");
          b.className = "btn btn-secondary";
          b.textContent = item.label;
          b.onclick = () =>
            pin(
              type,
              item.lat != null ? { lat: item.lat, lng: item.lng } : null,
              item.label,
            );
          $("places-suggestions-list").append(b);
        }
      } catch {}
    }, 300);
  };
  click(type + "-clear-btn", () => {
    el.value = "";
    el.oninput();
    el.focus();
  });
}
click("swap-locations-btn", () => {
  const a = $("pickup-input"),
    b = $("destination-input");
  [a.value, b.value] = [b.value, a.value];
  [pins.pickup, pins.destination] = [pins.destination, pins.pickup];
});
click("use-gps-btn", () =>
  navigator.geolocation.getCurrentPosition(
    (p) =>
      pin(
        "pickup",
        { lat: p.coords.latitude, lng: p.coords.longitude },
        "Current location",
      ),
    alertUser,
  ),
);
function selectPin(k) {
  show("map-pin-banner", !!k);
  map.setPinSelectionMode(k);
  if (k) window.scrollTo(0, 0);
}
click("pin-on-map-btn", () => selectPin("pickup"));
click("map-pin-pickup-btn", () => selectPin("pickup"));
click("map-pin-dest-btn", () => selectPin("destination"));
click("map-pin-done-btn", () => selectPin(null));
async function route() {
  const origin = val("pickup-input"),
    destination = val("destination-input");
  if (!origin || !destination)
    return alertUser("Enter both stops or choose pins.");
  selectPin(null);
  demo = false;
  const btn = $("confirm-locations-btn");
  btn.disabled = true;
  show("location-status-banner");
  txt("location-status-banner", "Finding road distance…");
  let d = {};
  try {
    d = await api("route", {
      origin,
      destination,
      originCoords: pins.pickup,
      destinationCoords: pins.destination,
    });
  } catch {
    alertUser("Route unavailable. Enter the road distance in km.");
  } finally {
    btn.disabled = false;
    show("location-status-banner", false);
  }
  if (screen !== "locations") return;
  update({
    pickup: origin,
    destination,
    pickupCoords: d.originCoords || pins.pickup || null,
    destinationCoords: d.destinationCoords || pins.destination || null,
    distanceKm: d.distanceKm || null,
    durationText: d.durationText || "",
    encodedPolyline: d.encodedPolyline || "",
    municipalZone: d.suggestedZone?.zone || "urban",
    routeBand: d.routeBand || null,
  });
  $("rv-manual-distance-input").value = "";
  go("route-vehicle");
}
click("confirm-locations-btn", route);
function edit() {
  const s = state();
  pins = { pickup: s.pickupCoords, destination: s.destinationCoords };
  $("pickup-input").value = s.pickup;
  $("destination-input").value = s.destination;
  go("locations");
}
for (let id of ["rv-edit-locations-btn", "edit-journey-btn"]) click(id, edit);
const line = (s) => [s.pickup, s.destination].filter(Boolean).join(" → ");
function routeSummary() {
  const s = state();
  txt("rv-route-summary", line(s));
  txt("rv-distance-val", s.distanceKm ? s.distanceKm + " km" : "Manual");
  txt("rv-duration-val", s.durationText || "—");
  show("rv-manual-distance-wrap", !s.distanceKm);
  map.setRoute(s);
  for (let k of ["auto", "cab"])
    active($("vehicle-card-" + k), s.vehicleCategory === k);
}
for (let k of ["auto", "cab"])
  click("vehicle-card-" + k, () => {
    update({ vehicleCategory: k });
    routeSummary();
  });
click("view-expected-fare-btn", () => {
  if (!state().distanceKm) {
    const km = num("rv-manual-distance-input");
    if (!(km > 0 && km <= 500))
      return alertUser("Enter a distance between 0 and 500 km.");
    update({ distanceKm: km });
  }
  go("expected-fare");
});
function fare() {
  const s = state(),
    f = s.expectedFareResult || {},
    auto = s.vehicleCategory === "auto";
  txt("expected-fare-amount", money(f.expectedFare));
  txt("ef-route-line", line(s));
  txt("ef-distance-chip", s.distanceKm + " km");
  txt("ef-duration-chip", s.durationText || "—");
  txt("ef-vehicle-chip", s.vehicleCategory);
  txt(
    "ef-detour-note",
    auto ? f.detourAllowanceNote : "Compare with the booked app fare.",
  );
  show("auto-conditions-group", auto);
  show("cab-conditions-group", !auto);
  show("ef-tariff-source", auto);
  show("ef-effective-date", auto);
  $("condition-datetime-input").value = s.rideDateTime;
  txt("luggage-count-val", s.luggageCount);
  if (document.activeElement !== $("cab-upfront-fare-input"))
    $("cab-upfront-fare-input").value = s.upfrontAppFare ?? "";
  for (let k of ["urban", "rural"])
    active($("zone-btn-" + k), s.municipalZone === k);
  const dl = $("ef-breakdown-list");
  dl.replaceChildren();
  for (const [k, v] of auto
    ? [
        ["Base", f.baseFare],
        ["Distance", f.extraDistanceCharge],
        ["Night", f.nightSurchargeAmount],
        ["Luggage", f.luggageCharge],
      ]
    : [["Booked", s.upfrontAppFare]]) {
    let dt = document.createElement("dt"),
      dd = document.createElement("dd");
    dt.textContent = k;
    dd.textContent = money(v);
    dl.append(dt, dd);
  }
}
function adjust(p) {
  update(p);
  fare();
}
for (let k of ["urban", "rural"])
  click("zone-btn-" + k, () => adjust({ municipalZone: k }));
click("luggage-inc-btn", () => adjust({ luggageDelta: 1 }));
click("luggage-dec-btn", () => adjust({ luggageDelta: -1 }));
$("condition-datetime-input").onchange = (e) =>
  adjust({ rideDateTime: e.target.value });
click("condition-now-btn", () =>
  adjust({
    rideDateTime: new Date(Date.now() + 19800000).toISOString().slice(0, 16),
  }),
);
$("cab-upfront-fare-input").oninput = () =>
  adjust({ upfrontAppFare: num("cab-upfront-fare-input") });
click("check-actual-fare-btn", () => go("verify-fare"));
function verifyForm() {
  let s = state(),
    auto = s.vehicleCategory === "auto";
  show("verify-auto-meter-section", auto);
  show("verify-cab-booking-section", !auto);
  for (let [k, v] of Object.entries({
    demanded: s.amountDemanded,
    meter: s.meterReading,
    plate: s.vehicleRegistration,
    "cab-booked": s.upfrontAppFare,
    "extra-charges": s.additionalCharges || "",
  }))
    $("verify-" + k + "-input").value = v ?? "";
  $("verify-cab-ac-checkbox").checked = s.acSurchargeDemanded;
}
click("run-verify-fare-btn", () => {
  const cab = state().vehicleCategory === "cab",
    asked = num("verify-demanded-input"),
    booked = num("verify-cab-booked-input");
  const meter = num("verify-meter-input"),
    extra = num("verify-extra-charges-input");
  if (
    (!cab && meter !== null && (!Number.isFinite(meter) || meter <= 0)) ||
    (extra !== null && (!Number.isFinite(extra) || extra < 0))
  )
    return alertUser(
      local("Check the entered amounts.", "रकम फिर से जाँचें।", "रक्कम पुन्हा तपासा."),
    );
  if (
    !Number.isFinite(asked) ||
    (cab && !Number.isFinite(booked)) ||
    !(asked > 0) ||
    (cab && !(booked > 0))
  )
    return alertUser("Enter the quoted fare and, for cabs, the booked fare.");
  update({
    amountDemanded: asked,
    upfrontAppFare: cab ? booked : null,
    meterReading: cab ? null : num("verify-meter-input"),
    additionalCharges: num("verify-extra-charges-input") || 0,
    vehicleRegistration: val("verify-plate-input"),
    acSurchargeDemanded: cab && $("verify-cab-ac-checkbox").checked,
  });
  go("result");
});
function result() {
  let s = state(),
    r = s.investigationResult;
  if (!r) return;
  const brief = fareSummary(s, lang);
  txt("result-route", line(s));
  show("result-route", !!line(s));
  const cab = s.vehicleCategory === "cab";
  const badge = $("result-outcome-badge");
  badge.dataset.extra = String(brief?.delta > 0);
  txt("result-outcome-badge", brief?.badge || r.outcomeLabel);
  txt("res-expected-fare", money(r.expectedFare));
  txt("res-meter-reading", money(cab ? s.upfrontAppFare : s.meterReading));
  $("res-meter-reading").previousElementSibling.textContent = cab
    ? local("App fare", "ऐप का किराया", "ॲपवरील भाडे")
    : local("Meter", "मीटर", "मीटर");
  txt("res-demanded-fare", money(s.amountDemanded));
  txt(
    "res-difference-val",
    money(brief ? Math.abs(brief.delta) : r.absoluteDifference),
  );
  $("res-difference-val").previousElementSibling.textContent =
    brief?.delta < 0
      ? local("Less by", "कम", "कमी")
      : local("Extra asked", "ज़्यादा माँगे", "जास्त मागितले");
  txt("result-explanation", brief?.summary || r.explanation);
  txt("result-next-action", brief?.next || r.recommendedNextAction);
  txt("read-result", local("Listen to summary", "सारांश सुनें", "सारांश ऐका"));
  txt(
    "details-label",
    local("Trip details", "यात्रा की जानकारी", "प्रवासाचा तपशील"),
  );
  $("read-result").onclick = () => {
    if (!voice.speakText(brief?.spoken || r.explanation, lang))
      alertUser(
        local(
          "Audio unavailable. Check your device voice settings.",
          "आवाज़ की सेटिंग जाँचें।",
          "आवाजाची सेटिंग तपासा.",
        ),
      );
  };
  show("result-missing-wrap", !!r.missingInformation?.length);
  for (let [k, a] of [
    ["evidence", r.evidenceUsed],
    ["missing", r.missingInformation],
  ])
    $("result-" + k + "-list").replaceChildren(
      ...(a || []).map((x) => {
        let li = document.createElement("li");
        li.textContent = x;
        return li;
      }),
    );
  show(
    "action-prepare-complaint-btn",
    !demo && (brief ? brief.delta > 0 : s.amountDemanded > r.expectedFare),
  );
  show("action-save-journey-btn", !demo);
}
import {
  buildEvidenceCardModel,
  shareOrDownloadEvidenceCard,
} from "./pwa-mobile.js";
function evaluation() {
  const s = state(),
    r = s.investigationResult;
  return {
    tariffFare: r.expectedFare,
    fairLimit: r.fairLimitWithDetour || r.expectedFare,
    asked: s.amountDemanded,
    distanceKm: s.distanceKm,
    zone: s.municipalZone,
    bags: s.luggageCount,
    nightFactor: s.expectedFareResult?.nightFactor,
    meter: { provided: s.meterReading != null, meter: s.meterReading },
    verdict: "red",
    route: line(s),
    vehicleNumber: val("complaint-vehicle-input"),
    rideDateTime: s.rideDateTime,
  };
}
function draft() {
  const s = state(),
    e = evaluation(),
    d = buildMultilingualComplaint({
      ...e,
      evaluation: e,
      mode: s.vehicleCategory,
      language: lang,
    });
  $("complaint-textarea").value = d.message;
  $("complaint-whatsapp-link").href = d.whatsappUrl;
  txt("complaint-summary-grid", line(s) + " · " + money(s.amountDemanded));
  show("complaint-share-card-btn", s.vehicleCategory === "auto");
}
click("action-prepare-complaint-btn", () => {
  $("complaint-vehicle-input").value = state().vehicleRegistration;
  draft();
  go("complaint");
});
click("complaint-reset-btn", draft);
$("complaint-vehicle-input").onchange = draft;
$("complaint-textarea").oninput = (e) => {
  const u = new URL($("complaint-whatsapp-link").href);
  u.searchParams.set("text", e.target.value);
  $("complaint-whatsapp-link").href = u.href;
};
click("complaint-copy-btn", async () => {
  await navigator.clipboard.writeText(val("complaint-textarea"));
  alertUser("Copied");
});
click("complaint-share-card-btn", () =>
  shareOrDownloadEvidenceCard(
    buildEvidenceCardModel(evaluation()),
    val("complaint-textarea"),
  ),
);
for (let [k, file, trigger, target] of [
  [
    "meter",
    "meter-photo-input",
    "meter-scan-trigger-btn",
    "verify-meter-input",
  ],
  [
    "plate",
    "plate-photo-input",
    "plate-scan-trigger-btn",
    "verify-plate-input",
  ],
  [
    "cab",
    "cab-screenshot-input",
    "cab-screenshot-btn",
    "verify-cab-booked-input",
  ],
]) {
  click(trigger, () => $(file).click());
  click(k + "-ocr-clear-btn", () => {
    $(file).value = "";
    $(target).value = "";
    show(k + "-ocr-feedback", false);
  });
  $(file).onchange = async () => {
    let f = $(file).files[0];
    if (!f) return;
    show(k + "-ocr-feedback");
    txt(k + "-ocr-note", "Reading…");
    try {
      const bitmap = await createImageBitmap(f),
        canvas = document.createElement("canvas"),
        scale = Math.min(1, 1400 / Math.max(bitmap.width, bitmap.height));
      canvas.width = bitmap.width * scale;
      canvas.height = bitmap.height * scale;
      canvas
        .getContext("2d")
        .drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      bitmap.close();
      const image = canvas.toDataURL("image/jpeg", 0.82);
      if ($(k + "-ocr-thumb")) {
        $(k + "-ocr-thumb").src = image;
        show(k + "-ocr-thumb");
      }
      const d = await api(k === "plate" ? "ocr-plate" : "ocr-meter", {
        imageBase64: image.split(",")[1],
        mimeType: "image/jpeg",
      });
      let x = k === "plate" ? d.plate : d.fare;
      if (x != null) $(target).value = x;
      txt(k + "-ocr-confidence", d.confidence);
      txt(
        k + "-ocr-note",
        x != null
          ? "Review the value before continuing."
          : "Please enter manually.",
      );
    } catch (e) {
      txt(k + "-ocr-note", e.message + " · Enter manually.");
    }
  };
}
const voice = createVoiceController({
  getLanguage: () => lang,
  getMode: () => state().vehicleCategory,
  getJourneyState: state,
  onStateChange: (x) => txt("voice-state-pill", x),
  onTranscript: (x) => txt("voice-user-transcript", x),
  onAudioLevel: ({ bars }) =>
    all(".voice-bar").forEach(
      (b, i) => (b.style.height = 6 + 42 * (bars[i] || 0) + "px"),
    ),
  onError: (e) => {
    txt("voice-error-msg", e.message);
    show("voice-error-msg");
    show("voice-text-form");
    show("voice-retry-btn");
  },
  onVoiceResult: (d) => {
    txt("voice-assistant-reply", d.spokenReply);
    show("voice-assistant-reply");
    if (d.journeyState) {
      update(d.journeyState);
      const current = state();
      const summary = fareSummary(current, lang);
      const complete = !!(summary && current.investigationResult);
      txt(
        "voice-confirm-journey-btn",
        complete
          ? local("See fare comparison", "किराया देखें", "भाडे तपासा")
          : local("Review journey", "यात्रा देखें", "प्रवास तपासा"),
      );
      show("voice-confirm-journey-btn");
      show("voice-extracted-card");
      txt(
        "voice-extracted-summary",
        [line(current), summary?.summary, summary?.badge, summary?.next]
          .filter(Boolean)
          .join(" • ") || money(current.expectedFareResult?.expectedFare),
      );
    }
  },
});
function closeVoice() {
  voice.closeSession();
  show("voice-overlay", false);
}
for (let id of ["talk", "speak", "home-voice-btn"])
  click(id, () => {
    if (screen === "welcome") go("home");
    if (demo) {
      fresh();
      show("voice-extracted-card", false);
      show("voice-confirm-journey-btn", false);
      show("voice-assistant-reply", false);
    }
    txt(
      "voice-user-transcript",
      local(
        "Tap to speak. Try “Hey MeterCheck, the app shows ₹120 and the driver wants ₹150.”",
        "माइक दबाकर बोलें, “हे मीटरचेक, ऐप पर ₹120 हैं और ड्राइवर ₹150 माँग रहा है।”",
        "माइक दाबून बोला, “हे मीटरचेक, ॲपवर ₹120 आहेत आणि चालक ₹150 मागतोय.”",
      ),
    );
    show("voice-overlay");
    show("voice-error-msg", false);
  });
click("voice-close-btn", closeVoice);
click("voice-primary-mic-btn", () => voice.startListening());
click("voice-stop-action-btn", () => {
  voice.stopListening();
  voice.stopSpeaking();
});
click("voice-retry-btn", () => voice.retry());
click("voice-switch-text-btn", () => {
  show("voice-text-form");
  $("voice-text-input").focus();
});
click("voice-mute-btn", () => {
  const muted = voice.setMuted(!voice.isMuted());
  active($("voice-mute-btn"), muted);
  txt("voice-mute-label", muted ? "Unmute" : "Mute");
});
click("voice-text-send-btn", () => {
  let q = val("voice-text-input");
  $("voice-text-input").value = "";
  return voice.submitText(q);
});
$("voice-text-form").onsubmit = (e) => {
  e.preventDefault();
  $("voice-text-send-btn").click();
};
click("voice-confirm-journey-btn", () => {
  closeVoice();
  if (fareSummary(state(), lang) && state().investigationResult) {
    map?.setRoute(state());
    go("result");
  } else if (state().distanceKm) go("route-vehicle");
  else edit();
});
click("action-ask-ai-btn", () => show("ai-chat-drawer"));
click("ai-drawer-close-btn", () => show("ai-chat-drawer", false));
click("ai-drawer-undo-btn", () => {
  store.undo();
  if (state().investigationResult) result();
  else go("verify-fare");
  show("ai-chat-drawer", false);
});
$("ai-chat-form").onsubmit = async (e) => {
  e.preventDefault();
  let q = val("ai-chat-input");
  if (!q) return;
  try {
    const d = await api("agent/assist", {
      query: q,
      language: lang,
      mode: state().vehicleCategory,
      journeyState: state(),
    });
    if (d.journeyState) {
      update(d.journeyState);
      show("ai-drawer-undo-btn");
      if (state().investigationResult) result();
    }
    let p = document.createElement("p");
    p.textContent =
      q +
      " — " +
      (d.reply ||
        d.summary ||
        d.answer ||
        d.explanation ||
        state().investigationResult?.explanation ||
        "Please add details.");
    $("ai-chat-messages").append(p);
    $("ai-chat-input").value = "";
  } catch (e) {
    alertUser(e);
  }
};
function storage(action, body = {}) {
  return api(
    "storage" + (!action ? "?uid=" + encodeURIComponent(session.uid) : ""),
    action ? { action, uid: session?.uid, ...body } : undefined,
    session ? { "X-MeterCheck-Session": session.sessionToken } : {},
  );
}
click("profile-save-btn", async () => {
  localStorage.mcName = val("profile-name-input");
  language(lang);
  const prefs = {
    preferredLanguage: lang,
    historyOptIn: $("profile-optin-checkbox").checked,
  };
  if (session || prefs.historyOptIn) {
    const d = await storage(session ? "profile:update" : "session:init", prefs);
    session = { ...session, ...d };
    localStorage.mcSession = JSON.stringify(session);
  }
  alertUser(
    session?.persistenceMode === "firestore"
      ? "Preferences saved · Firestore"
      : session
        ? "Temporary server storage only"
        : "Saved on device",
  );
});
click("action-save-journey-btn", async () => {
  if (!session?.profile?.historyOptIn) {
    go("profile");
    return alertUser(
      "Enable history, save preferences, then go back to save your journey.",
    );
  }
  let s = state();
  let d = await storage("journey:save", {
    optIn: true,
    journey: {
      pickup: s.pickup,
      destination: s.destination,
      distanceKm: s.distanceKm,
      vehicleCategory: s.vehicleCategory,
      rideDateTime: s.rideDateTime,
      expectedFare: s.expectedFareResult.expectedFare,
      meterReading: s.meterReading,
      amountDemanded: s.amountDemanded,
      verificationStatus: s.investigationResult.outcomeCode,
    },
  });
  show("result-save-toast");
  txt(
    "result-save-toast",
    d.persistenceMode === "firestore"
      ? "Saved to history"
      : "Saved temporarily",
  );
});
async function historyList() {
  const a = session ? (await storage()).journeys : [];
  show("activity-empty-state", !a.length);
  show("activity-journeys-section", !!a.length);
  show("activity-clear-all-btn", !!a.length);
  $("activity-journeys-list").replaceChildren(
    ...a.map((j) => {
      let p = document.createElement("p");
      p.className = "surface-card";
      p.textContent =
        j.routeSummary +
        " · " +
        j.distanceKm +
        " km · " +
        money(j.demandedFare);
      return p;
    }),
  );
}
click("activity-clear-all-btn", async () => {
  if (confirm("Clear saved journeys?")) {
    await storage("journey:clear");
    await historyList();
  }
});
language(lang);
setTheme(localStorage.mcTheme || "light");
if (mobileEntry) openApp();
else if (location.hash === "#tariff-card") {
  go("profile");
  $("profile-tariff-details").open = true;
}
if ("serviceWorker" in navigator)
  navigator.serviceWorker.register("/sw.js").catch(() => {});
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  show("profile-install-wrap");
  click("profile-install-btn", async () => {
    await e.prompt();
    show("profile-install-wrap", false);
  });
});
const grip = document.createElement("button");
grip.className = "grip";
grip.ariaLabel = "Resize map";
$("sheet-stage").prepend(grip);
let startY, startH;
grip.onpointerdown = (e) => {
  startY = e.clientY;
  startH = $("map-stage").offsetHeight;
  grip.setPointerCapture(e.pointerId);
};
grip.onpointermove = (e) => {
  if (grip.hasPointerCapture(e.pointerId)) {
    $("map-stage").style.height =
      Math.max(130, Math.min(innerHeight * 0.65, startH + e.clientY - startY)) +
      "px";
    map?.resize();
  }
};
grip.onclick = (e) => {
  if (e.detail === 0) {
    $("map-stage").style.height =
      $("map-stage").offsetHeight > 260 ? "192px" : "340px";
    map?.resize();
  }
};
