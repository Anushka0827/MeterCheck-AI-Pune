/**
 * @file public/js/i18n.js
 * @description Zero-dependency browser + Node ESM internationalization helper for MeterCheck AI.
 * Provides English (`en`), Marathi (`mr`), and Hindi (`hi`) UI translations, DOM binding helpers,
 * and deterministic Pune RTO WhatsApp complaint generation.
 */

export const SUPPORTED_UI_LANGUAGES = Object.freeze(['en', 'mr', 'hi']);
export const SUPPORTED_LANGUAGES = SUPPORTED_UI_LANGUAGES;

export const LANGUAGE_LABELS = Object.freeze({
  en: 'EN',
  mr: 'मराठी',
  hi: 'हिंदी',
});

export const BCP47_MAP = Object.freeze({
  en: 'en-IN',
  mr: 'mr-IN',
  hi: 'hi-IN',
});

const DEFAULT_RTO_CONFIG = Object.freeze({
  tariffCardValidUntil: '2027-02-28',
  rto: Object.freeze({
    whatsappNumber: '918275330101',
    displayPhone: '8275330101',
  }),
});

export const UI_STRINGS = Object.freeze({
  en: Object.freeze({
    heroKicker: 'PUNE & PCMC AUTO & CAB FARE VERIFIER',
    heroTitle: 'Know the fair Pune auto & cab fare in seconds',
    heroCopy:
      'Check driver quotes against the 1 Sep 2026 RTO tariff, detect unrecalibrated meters, verify cab disputes, and send a WhatsApp complaint with evidence.',
    testerTitle: 'Try the Fare Checker',
    modeAuto: 'Auto-Rickshaw',
    modeCab: 'App Cab / Taxi',
    voiceTitle: 'Voice & Multilingual Assistant',
    voiceHint: 'Speak or ask in English, Marathi, or Hindi — e.g. "Driver asked 250 rupees for 6.2 km"',
    voiceSpeakBtn: 'Speak Trip Dispute',
    voiceListening: 'Listening… Tap to stop',
    voiceAskBtn: 'Investigate Fare',
    voiceProcessing: 'Checking official Pune RTO rules…',
    voiceStopBtn: 'Stop Audio',
    distanceLabel: 'Route distance',
    askedLabel: 'Amount asked',
    upfrontFareLabel: 'Upfront booked app fare',
    datetimeLabel: 'Ride date & time',
    bagsLabel: 'Large bags (60×40 cm+)',
    zoneLegend: 'Ride zone',
    zoneUrbanTitle: 'Inside city (Pune / PCMC)',
    zoneRuralTitle: 'Outside municipal limits',
    meterScanTitle: 'Meter photo scan',
    plateScanTitle: 'Number plate scan',
    verdictHeading: 'METER VERDICT',
    withinTariff: 'Within tariff',
    aboveTariff: 'Above tariff',
    overcharge: 'Overcharge',
    tariffFareLabel: 'Tariff fare',
    fairUpToLabel: 'Fair up to',
    askedCardLabel: 'Asked',
    complaintHeading: 'Pune RTO WhatsApp Complaint',
    copyBtn: 'Copy complaint text',
    openWhatsappBtn: 'Open in WhatsApp (RTO 8275330101)',
    pickupPlaceholder: 'Search Pune pickup or tap map',
    dropPlaceholder: 'Search Pune drop or tap map',
    voiceInputPlaceholder: 'Describe your trip or fare dispute in English, Marathi, or Hindi…',
    'nav.skip': 'Skip to main content',
    'brand.sub': 'MeterCheck Pune & PCMC • 1 Sep 2026',
    'nav.testRide': 'Test a ride',
    'nav.tariff': 'Tariff',
    'theme.dark': 'Dark',
    'theme.light': 'Light',
    'hero.kicker': 'PUNE & PCMC AUTO & CAB FARE INVESTIGATOR',
    'hero.title': 'Know the fair Pune auto & cab fare in seconds',
    'hero.copy':
      'Verify driver quotes against the official 1 Sep 2026 Pune RTO tariff, investigate cab surcharges in English, मराठी, or हिंदी, scan meters & number plates, and draft an RTO WhatsApp complaint.',
    'hero.ctaPrimary': 'Investigate a ride ↓',
    'hero.ctaSecondary': 'Tariff rates',
    'hero.stat1': 'autos found guilty (Apr–Dec 2025)',
    'hero.stat2': 'licences suspended',
    'hero.stat3': 'RTO WhatsApp reports / yr',
    'hero.caption': 'Pune & PCMC autos • Cards valid until 28 Feb 2027',
    'how.step1Title': 'Speak, type, or snap',
    'how.step1Desc': 'Describe the dispute in EN/मराठी/हिंदी or scan meter & plate photos (never stored).',
    'how.step2Title': 'Deterministic verdict',
    'how.step2Desc': 'Exact 1 Sep 2026 RTO math + cab surcharge & old-meter guard until 28 Feb 2027.',
    'how.step3Title': 'Send to Pune RTO',
    'how.step3Desc': 'One-tap WhatsApp complaint in your chosen language with fare & plate proof.',
    'scenario.meterTariff': 'Meter tariff',
    'scenario.fairMargin': 'Fair (+10%)',
    'scenario.standQuote': 'Stand quote',
    'scenario.title': 'Quoted ₹850 off-meter for a ₹520 trip?',
    'scenario.testBtn': 'Test this trip ↓',
    'scenario.playbookTitle': 'What to do in overcrowded stands',
    'tester.heading': 'MeterCheck AI — Fare & Dispute Checker',
    'tester.hint': 'Ask by voice or text in Marathi, Hindi, or English — or edit trip details below for instant math.',
    'ai.heading': 'Voice & Natural-Language Fare Investigator',
    'ai.sub': 'Gemini extracts your route & quote, runs official Pune RTO / cab checks, and never guesses arithmetic.',
    'ai.speakBtn': 'Speak (EN / मराठी / हिंदी)',
    'ai.stopBtn': 'Stop audio',
    'ai.voiceIdle': 'Voice ready',
    'ai.queryLabel': 'Describe your auto or cab fare situation',
    'ai.queryPlaceholder': 'Describe your ride in English, मराठी, or हिंदी (e.g. Swargate to Kothrud auto asking ₹180)…',
    'ai.investigateBtn': 'Investigate Fare',
    'ai.tryPrompt': 'Try 1-tap:',
    'ai.findingsTitle': 'AI Investigation Findings',
    'ai.citationsLabel': 'Verified Rules & Sources',
    'ai.actionsLabel': 'Recommended Next Steps',
    'preset.badge': 'Example',
    'preset.clear': 'Clear',
    'form.heading': 'Ride & Dispute Details',
    'mode.auto': 'Auto-Rickshaw (RTO Meter)',
    'mode.cab': 'Cab / App Ride Dispute',
    'route.title': 'Pune Route Picker (OpenStreetMap)',
    'route.pickup': 'Pickup',
    'route.useGps': 'Use GPS',
    'route.pickupPlaceholder': 'Search Pune pickup or tap map',
    'route.drop': 'Drop',
    'route.dropPlaceholder': 'Search Pune drop or tap map',
    'route.tapPickup': 'Tap map: Pickup',
    'route.tapDrop': 'Tap map: Drop',
    'route.recalc': 'Recalculate',
    'form.distance': 'Route distance',
    'form.distanceHint': 'Maps or odometer (e.g. 6.2)',
    'form.asked': 'Amount asked',
    'form.askedHint': 'Fare quoted or demanded by driver',
    'cab.heading': 'Cab / Aggregator Dispute Details',
    'cab.tag': 'Consumer & Aggregator Guidance',
    'cab.scopeNote':
      'App-cab fares are governed by upfront booking & aggregator rules (not the auto-rickshaw RTO meter card). Enter your booked fare and flag any unauthorized demands:',
    'cab.upfrontLabel': 'Booked / Upfront App Fare ₹',
    'cab.upfrontHint': 'Fare shown in Uber, Ola, Rapido, or prepaid receipt',
    'cab.acLabel': 'Driver demanded extra for AC / refused AC',
    'cab.acSub': 'AC is included in standard AC cab bookings; extra AC cash demands are unauthorized.',
    'cab.offappLabel': 'Asked to cancel app / pay off-platform cash',
    'cab.offappSub': 'Off-app rides void live SOS tracking, trip insurance, and fare receipts.',
    'form.datetime': 'Ride date & time',
    'form.now': 'Now',
    'form.datetimeHint': 'Sets day vs. night rate',
    'form.bags': 'Large bags (60×40 cm+)',
    'form.bagsHint': '₹3 per piece',
    'form.zone': 'Ride zone',
    'form.zoneUrban': 'Inside city (Pune / PCMC)',
    'form.zoneUrbanSub': 'Night +25% (12 am–5 am)',
    'form.zoneRural': 'Outside municipal limits',
    'form.zoneRuralSub': 'Night +40% (11 pm–5 am)',
    'meter.scanTitle': 'Meter photo scan',
    'common.optional': 'Optional',
    'common.neverStored': 'Never stored',
    'meter.trySample': 'Try sample meter photo',
    'meter.uploadTitle': 'Snap or upload meter photo',
    'meter.readingLabel': 'Meter fare shown',
    'plate.sectionSummary': 'Vehicle number plate scan, route & contact (for RTO)',
    'plate.scanTitle': 'Number plate photo scan',
    'plate.uploadTitle': 'Snap / upload number plate',
    'plate.uploadSub': 'Auto-fills vehicle registration • Redacted from logs',
    'plate.verifyWarning': 'Verify plate characters against photo',
    'form.vehicle': 'Vehicle registration number',
    'form.route': 'Route (Pickup → Drop)',
    'form.name': 'Your name',
    'form.mobile': 'Your mobile',
    'slip.meterVerdict': 'METER VERDICT',
    'slip.cabVerdict': 'CAB VERDICT',
    'slip.tariffFare': 'Tariff fare',
    'slip.bookedFare': 'Booked fare',
    'slip.fairUpTo': 'Fair up to',
    'slip.asked': 'Asked',
    'slip.breakdown': 'Breakdown',
    'slip.meterCheck': 'Meter check',
    'slip.sendComplaint': 'Send RTO WhatsApp complaint',
    'complaint.heading': 'Pune RTO WhatsApp Complaint',
    'complaint.hint':
      'Generated in your selected language (EN / मराठी / हिंदी). Edit below, then copy or open in WhatsApp with your number-plate photo.',
    'complaint.reset': 'Reset text',
    'complaint.label': 'Complaint message',
    'complaint.copy': 'Copy',
    'complaint.whatsapp': 'Open in WhatsApp (8275330101)',
    'complaint.tip':
      'Tip: Confirm WhatsApp 8275330101 on the Pune RTO portal and attach a clear photo of the vehicle’s number plate before sending.',
    'tariff.heading': 'Verified Pune & PCMC Tariff (1 Sep 2026)',
    'tariff.caption': 'Official auto-rickshaw fares effective 1 Sep 2026',
    'tariff.colItem': 'Item',
    'tariff.colRate': 'Rate',
    'tariff.firstKm': 'First 1.5 km',
    'tariff.extraKm': 'Each extra km',
    'tariff.nightUrban': 'Night (inside city)',
    'tariff.nightRural': 'Night (outside limits)',
    'tariff.luggage': 'Luggage (60×40 cm+)',
    'tariff.cards': 'Temporary tariff cards',
    'tariff.cardsVal': 'Valid until 28 Feb 2027',
    'limits.heading': 'Scope & Honest Limits',
    'limits.item1':
      'Auto fares use official 1 Sep 2026 Pune RTO math; Cab mode provides transparent upfront-fare & consumer guidance (not auto meter law).',
    'limits.item2': '+10% route margin is a practical rule of thumb for traffic detours, not statutory law.',
    'limits.item3': 'Always verify Gemini Vision meter & number-plate OCR readings against your photo.',
    'limits.item4': 'Informational verification tool only, not legal advice; enforcement rests with Pune RTO.',

    // Time-aware greetings
    'greeting.morning': 'Good morning',
    'greeting.afternoon': 'Good afternoon',
    'greeting.evening': 'Good evening',

    // Screen 1 — Welcome & Onboarding
    'brand.name': 'MeterCheck',
    'welcome.brand': 'MeterCheck',
    'welcome.tagline': 'Know your fare before you pay.',
    'welcome.nameLabel': 'Your name',
    'welcome.namePlaceholder': 'Your name (optional)',
    'welcome.languageLabel': 'Preferred language',
    'welcome.continue': 'Continue',
    'welcome.guest': 'Continue as guest',
    'welcome.skip': 'Skip',
    'action.continue': 'Continue',
    'action.continueGuest': 'Continue as guest',
    'action.skip': 'Skip',

    // Bottom Navigation
    'nav.home': 'Home',
    'nav.activity': 'Activity',
    'nav.profile': 'Profile',
    'tab.home': 'Home',
    'tab.activity': 'Activity',
    'tab.profile': 'Profile',

    // Screen 2 — Personalized Home
    'home.whereGoing': 'Where are you going?',
    'screen.home.title': 'Where are you going?',
    'home.enterDestination': 'Enter destination',
    'home.tryVoice': 'Try voice mode',
    'action.tryVoiceMode': 'Try voice mode',
    'home.tryDemo': 'Try a demo journey',
    'action.tryDemoJourney': 'Try a demo journey',
    'home.demoBadge': 'Demo',
    'home.recentJourneys': 'Recent journeys',
    'home.confirmDemoOverwrite': 'Replace your current journey with the demo route?',

    // Screen 3 — Pickup & Destination
    'screen.locations.title': 'Pickup and destination',
    'locations.heading': 'Pickup and destination',
    'locations.pickupLabel': 'Pickup location',
    'locations.destinationLabel': 'Destination',
    'locations.useCurrent': 'Use current location',
    'action.useCurrentLocation': 'Use current location',
    'locations.pinOnMap': 'Pin on map',
    'action.pinOnMap': 'Pin on map',
    'locations.swap': 'Swap pickup and destination',
    'locations.clear': 'Clear location',
    'locations.recent': 'Recent locations',
    'locations.confirmRoute': 'Confirm route',
    'locations.gpsDenied': 'Location access is turned off. Search for a place or move the map pin.',

    // Screen 4 — Route & Vehicle Selection
    'screen.vehicle.title': 'Choose vehicle type',
    'vehicle.heading': 'Choose vehicle type',
    'vehicle.auto': 'Auto-rickshaw',
    'vehicle.autoDesc': 'Pune & PCMC RTO meter tariff',
    'vehicle.cab': 'Cab',
    'vehicle.cabDesc': 'Booked app fare comparison',
    'vehicle.viewExpectedFare': 'View expected fare',
    'action.viewExpectedFare': 'View expected fare',
    'route.distance': 'Estimated distance',
    'route.duration': 'Estimated time',

    // Screen 5 — Expected Fare
    'screen.expected.title': 'Expected fare',
    'expected.heading': 'Expected fare',
    'expected.tariffSource': 'Pune & PCMC RTO Notification',
    'expected.effectiveDate': 'Effective 1 Sep 2026',
    'expected.viewBreakdown': 'View fare breakdown',
    'expected.baseFare': 'Base fare',
    'expected.extraDistance': 'Additional distance charges',
    'expected.nightSurcharge': 'Night surcharge',
    'expected.luggageCharges': 'Luggage charges',
    'expected.detourNote': 'Optional +10% route allowance for minor traffic detours (guidance, not tariff law).',
    'expected.cabAwaitingQuote': 'Enter the upfront fare shown in your cab app to compare.',
    'expected.checkActualFare': 'Check my actual fare',
    'action.checkActualFare': 'Check my actual fare',
    'expected.editJourney': 'Edit journey',
    'action.editJourney': 'Edit journey',

    // Screen 6 — Fare Verification
    'screen.verify.title': 'Fare verification',
    'verify.heading': 'Fare verification',
    'verify.amountDemanded': 'Amount demanded by driver',
    'verify.meterReading': 'Meter reading',
    'verify.scanMeter': 'Scan or upload meter photo',
    'verify.scanPlate': 'Scan or enter vehicle number',
    'verify.additionalCharges': 'Additional charges',
    'verify.cabScreenshot': 'Scan booking fare screenshot',
    'verify.confirmExtracted': 'Confirm or edit extracted value',
    'verify.confidence.high': 'High',
    'verify.confidence.medium': 'Medium',
    'verify.confidence.low': 'Low',
    'verify.submit': 'Verify fare',
    'action.verifyFare': 'Verify fare',

    // Screen 7 — AI Investigation Result & 6 Non-Accusatory Outcomes
    'screen.result.title': 'Fare review summary',
    'result.heading': 'Fare review summary',
    'outcome.consistent': 'Fare appears consistent',
    'outcome.additional_info_required': 'Additional information required',
    'outcome.recalibration_issue': 'Possible meter recalibration issue',
    'outcome.exceeds_meter': 'Amount demanded exceeds displayed meter',
    'outcome.fare_discrepancy': 'Possible fare discrepancy',
    'outcome.insufficient_evidence': 'Insufficient evidence',
    'result.expectedFare': 'Expected fare',
    'result.meterReading': 'Meter reading',
    'result.amountDemanded': 'Amount demanded',
    'result.difference': 'Fare difference',
    'result.explanation': 'Explanation',
    'result.evidenceUsed': 'Evidence used',
    'result.missingInfo': 'Missing information',
    'result.recommendedAction': 'Recommended next action',
    'result.askAi': 'Ask MeterCheck AI',
    'action.askAi': 'Ask MeterCheck AI',
    'result.prepareComplaint': 'Prepare a complaint',
    'action.prepareComplaint': 'Prepare a complaint',
    'result.saveJourney': 'Save journey',
    'action.saveJourney': 'Save journey',
    'result.journeySaved': 'Journey saved',

    // Screen 8 — RTO Complaint
    'screen.complaint.title': 'RTO complaint',
    'complaint.draftStatus': 'Draft prepared — not yet submitted',
    'complaint.copyText': 'Copy text',
    'action.copyText': 'Copy text',
    'complaint.openWhatsapp': 'Open in WhatsApp (Pune RTO)',
    'action.openWhatsapp': 'Open in WhatsApp (Pune RTO)',
    'complaint.shareCard': 'Share evidence card',
    'action.shareEvidenceCard': 'Share evidence card',

    // Activity & Profile
    'activity.heading': 'Activity',
    'activity.savedJourneys': 'Saved journeys',
    'activity.preparedComplaints': 'Prepared complaints',
    'activity.empty': 'No saved journeys yet.',
    'activity.clearHistory': 'Clear history',
    'activity.delete': 'Delete',
    'profile.heading': 'Profile',
    'profile.displayName': 'Display name',
    'profile.preferredLanguage': 'Preferred language',
    'profile.historyOptIn': 'Save journey history when requested',
    'profile.historyOptInHint': 'Journeys are stored only when you choose to save them.',
    'profile.tariffReference': 'Pune RTO 1 Sep 2026 Tariff Card',

    // Voice Mode Overlay & All 10 Voice States
    'voice.overlayTitle': 'Voice assistant',
    'voice.state.idle': 'Idle',
    'voice.state.requesting_permission': 'Requesting microphone permission',
    'voice.state.connecting': 'Connecting',
    'voice.state.listening': 'Listening',
    'voice.state.processing': 'Processing',
    'voice.state.speaking': 'Speaking',
    'voice.state.waiting_confirmation': 'Waiting for confirmation',
    'voice.state.reconnecting': 'Reconnecting',
    'voice.state.error': 'Error',
    'voice.state.ended': 'Ended',
    'voice.mute': 'Mute',
    'voice.unmute': 'Unmute',
    'voice.stop': 'Stop',
    'voice.close': 'Close',
    'voice.retry': 'Retry',
    'voice.switchToText': 'Switch to text',
    'voice.confirmDetails': 'Confirm journey details',
    'voice.sendText': 'Send',
    'voice.promptHint':
      'Tap the microphone and describe your route or driver quote in English, हिंदी, or मराठी.',
    'voice.detectedDetails': 'Detected journey details',
    'voice.startListening': 'Tap to speak',
    'voice.textPlaceholder': 'e.g. Swargate to Kothrud auto asking 180',
    'chat.placeholder': 'Ask about rules or adjust journey details...',
    'common.done': 'Done',
    'common.offline': 'Offline',
    'common.edit': 'Edit',
    'common.now': 'Now',
    'common.remove': 'Remove',
    'common.send': 'Send',
    'common.undo': 'Undo',
    'common.cancel': 'Cancel',
    'common.confirm': 'Confirm',
    'home.activeJourney': 'Current journey',
    'home.resume': 'Resume',
    'locations.pinPickup': 'Pickup pin',
    'locations.pinDestination': 'Destination pin',
    'locations.pickupPlaceholder': 'Enter pickup location',
    'locations.destinationPlaceholder': 'Enter destination',
    'locations.suggestionsHeading': 'Pune & PCMC locations',
    'rv.manualDistanceLabel': 'Enter road distance (km)',
    'ef.tripConditions': 'Trip conditions',
    'ef.rideTime': 'Ride time',
    'ef.municipalZone': 'Municipal zone',
    'ef.zoneInside': 'Inside city',
    'ef.zoneOutside': 'Outside limits',
    'ef.luggage': 'Large luggage',
    'ef.luggageHint': '60×40 cm+ (₹3 each)',
    'ef.cabUpfrontLabel': 'Upfront booked app fare (₹)',
    'ef.cabUpfrontPlaceholder': 'Enter fare shown in booking app',
    'verify.subtitle':
      'Enter the amount requested by the driver. Meter and plate photos are optional.',
    'verify.meterPlaceholder': 'Displayed meter fare',
    'verify.cabBookedLabel': 'Upfront booked app fare (₹)',
    'verify.cabAcExtra': 'Driver demanded extra cash for AC',
    'verify.plateLabel': 'Vehicle number plate',
    'verify.extraChargesPlaceholder': '0 (tolls or parking)',
    'complaint.title': 'Pune RTO complaint draft',
    'complaint.subtitle':
      'Review or edit the details below before opening WhatsApp. MeterCheck never submits reports automatically.',
    'complaint.messageLabel': 'Editable complaint message',
    'complaint.resetDraft': 'Reset draft',
    'activity.optInNote':
      'Journey history is off by default. Enable saving in Profile or tap Save journey on any verification result.',
    'activity.emptyTitle': 'No saved journeys yet',
    'activity.emptySub':
      'Verified journeys and prepared RTO complaint drafts you choose to save will appear here.',
    'activity.startCheck': 'Check a fare',
    'profile.saveBtn': 'Save preferences',
    'profile.installApp': 'Install MeterCheck on home screen',
    'landing.nav.about': 'About',
    'landing.nav.build': 'How it’s built',
    'landing.nav.features': 'Key features',
    'landing.nav.faq': 'FAQ',
    'landing.nav.openApp': 'Open app →',
    'landing.hero.eyebrow': '●　PUNE　 /　 PCMC',
    'landing.hero.titleLine1': 'Know your fare.',
    'landing.hero.titleLine2': 'Own your ride.',
    'landing.hero.subtitle': 'Check auto and cab fares in Pune and Pimpri-Chinchwad before you pay.',
    'landing.hero.ctaStart': 'Check my fare →',
    'landing.hero.ctaVoice': 'Try voice mode',
    'landing.hero.ctaDemo': 'Try a demo journey →',
    'landing.about.eyebrow': '01　 /　 ABOUT',
    'landing.about.titleLine1': 'Made for Pune.',
    'landing.about.titleLine2': 'Built for riders.',
    'landing.about.p1': 'When the price changes at the end of a ride, MeterCheck helps you see the difference and decide what to ask the driver.',
    'landing.about.quote': '“The meter says ₹120, but the driver wants ₹150.”',
    'landing.about.p2': 'That’s ₹30 extra. Ask what the charge covers and request a receipt.',
    'landing.about.ctaSpeak': 'Ask by voice →',
    'landing.build.eyebrow': '02　 /　 HOW IT’S BUILT',
    'landing.build.title': 'From route to receipt.',
    'landing.build.s1Title': 'Google Maps',
    'landing.build.s1Desc': 'Routes and Places find your stops and estimate driving distance.',
    'landing.build.s2Title': 'Fare calculator',
    'landing.build.s2Desc': 'Local tariff rules account for distance, time and luggage. For cabs, the comparison starts with your booking price.',
    'landing.build.s3Title': 'Google Gemini',
    'landing.build.s3Desc': 'Gemini reads meter photos, understands spoken questions and explains the calculation in your language.',
    'landing.build.s4Title': 'Cloud Run and Firestore',
    'landing.build.s4Desc': 'The app runs in Mumbai. You can opt in to save journey history and clear it whenever you choose.',
    'landing.features.eyebrow': '03　 /　 KEY FEATURES',
    'landing.features.title': 'What you can do.',
    'landing.features.f1Title': 'Plan a ride',
    'landing.features.f1Desc': 'Choose two stops and see your route on a map.',
    'landing.features.f2Title': 'Check a quote',
    'landing.features.f2Desc': 'Compare the amount requested with a meter reading or an app fare.',
    'landing.features.f3Title': 'Speak or listen',
    'landing.features.f3Desc': 'Ask in English, Hindi or Marathi and hear the answer.',
    'landing.features.f4Title': 'Scan a photo',
    'landing.features.f4Desc': 'Capture the meter or number plate and review the reading.',
    'landing.features.f5Title': 'Prepare a complaint',
    'landing.features.f5Desc': 'Review the draft and decide whether to send it.',
    'landing.features.ctaPlan': 'Plan a journey →',
    'landing.faq.eyebrow': '04　 /　 FAQ',
    'landing.faq.title': 'Common questions',
    'landing.faq.q1': 'What if my app shows ₹120 and the driver asks for ₹150?',
    'landing.faq.a1': 'That’s ₹30 extra. Check your final bill for tolls or other charges. If the difference is unexplained, contact support in the booking app.',
    'landing.faq.q2': 'How do I use voice mode?',
    'landing.faq.a2': 'Choose Try voice mode, tap the microphone and allow access. Say “Hey MeterCheck, the meter shows ₹120 and the driver wants ₹150.” You can also type your question.',
    'landing.faq.q3': 'Is the estimate my final bill?',
    'landing.faq.a3': 'No. The route, time and luggage can change the estimate. Check the meter or your final booking invoice.',
    'landing.faq.q4': 'Do I need a Gmail account?',
    'landing.faq.a4': 'No. Enter your name on this device to personalise the app. Saving ride history is optional.',
    'landing.faq.q5': 'Can I install MeterCheck?',
    'landing.faq.a5': 'Open the app on your phone. In Chrome choose Install app or Add to Home screen. In Safari use Share, then Add to Home Screen.',
    'landing.faq.openPwa': 'Open the mobile app →',
    'landing.footer.builtBy': 'Built by solo developer',
    'landing.footer.backToTop': 'Back to top ↑',
  }),

  mr: Object.freeze({
    heroKicker: 'पुणे आणि पिंपरी-चिंचवड रिक्षा व कॅब भाडे तपासणी',
    heroTitle: 'काही सेकंदांत पुण्याचे योग्य रिक्षा व कॅब भाडे तपासा',
    heroCopy:
      '१ सप्टेंबर २०२६ च्या अधिकृत आरटीओ दरपत्रकानुसार भाडे तपासा, जुने मीटर ओळखा आणि पुराव्यासह पुणे आरटीओला व्हॉट्सॲप तक्रार पाठवा.',
    testerTitle: 'भाडे तपासणी करा',
    modeAuto: 'ऑटो-रिक्षा',
    modeCab: 'ॲप कॅब / टॅक्सी',
    voiceTitle: 'आवाज आणि बहुभाषिक सहाय्यक',
    voiceHint: 'मराठी, हिंदी किंवा इंग्रजीत बोला — उदा. "हिंजवडी ते हडपसर ८५० रुपये मागितले"',
    voiceSpeakBtn: 'आवाजाने तक्रार सांगा',
    voiceListening: 'ऐकत आहे… थांबवण्यासाठी दाबा',
    voiceAskBtn: 'भाडे तपासा',
    voiceProcessing: 'पुणे आरटीओ नियम तपासत आहे…',
    voiceStopBtn: 'आवाज थांबवा',
    distanceLabel: 'प्रवासाचे अंतर',
    askedLabel: 'मागितलेले भाडे',
    upfrontFareLabel: 'ॲपवर दाखवलेले बुकिंग भाडे',
    datetimeLabel: 'प्रवासाची तारीख आणि वेळ',
    bagsLabel: 'मोठ्या बॅगा (६०×४० सेमी+)',
    zoneLegend: 'प्रवास क्षेत्र',
    zoneUrbanTitle: 'शहरांतर्गत (पुणे / पिंपरी-चिंचवड)',
    zoneRuralTitle: 'मनपा हद्दीबाहेर (ग्रामीण)',
    meterScanTitle: 'मीटर फोटो स्कॅन',
    plateScanTitle: 'नंबर प्लेट फोटो स्कॅन',
    verdictHeading: 'भाडे निकाल',
    withinTariff: 'योग्य भाडे (दराच्या आत)',
    aboveTariff: 'दरापेक्षा थोडे जास्त',
    overcharge: 'जादा भाडे आकारणी (ओव्हरचार्ज)',
    tariffFareLabel: 'अधिकृत आरटीओ भाडे',
    fairUpToLabel: 'योग्य कमाल मर्यादा',
    askedCardLabel: 'मागितलेले भाडे',
    complaintHeading: 'पुणे आरटीओ व्हॉट्सॲप तक्रार',
    copyBtn: 'तक्रार मजकूर कॉपी करा',
    openWhatsappBtn: 'व्हॉट्सॲपवर पाठवा (आरटीओ 8275330101)',
    pickupPlaceholder: 'पिकअप ठिकाण शोधा किंवा नकाशावर टॅप करा',
    dropPlaceholder: 'ड्रॉप ठिकाण शोधा किंवा नकाशावर टॅप करा',
    voiceInputPlaceholder: 'तुमचा प्रवास किंवा भाड्याची तक्रार मराठीत लिहा किंवा बोला…',
    'nav.skip': 'मुख्य मजकुराकडे जा',
    'brand.sub': 'मीटरचेक पुणे व पिंपरी-चिंचवड • १ सप्टेंबर २०२६',
    'nav.testRide': 'प्रवास तपासा',
    'nav.tariff': 'दरपत्रक',
    'theme.dark': 'डार्क',
    'theme.light': 'लाईट',
    'hero.kicker': 'पुणे आणि पिंपरी-चिंचवड रिक्षा व कॅब भाडे तपासणी',
    'hero.title': 'काही सेकंदांत पुण्याचे योग्य रिक्षा व कॅब भाडे तपासा',
    'hero.copy':
      '१ सप्टेंबर २०२६ च्या अधिकृत पुणे आरटीओ दरपत्रकानुसार भाडे तपासा, मराठी/हिंदी/इंग्रजीत कॅब तक्रार तपासा, मीटर व नंबर प्लेट स्कॅन करा आणि आरटीओ व्हॉट्सॲप तक्रार तयार करा.',
    'hero.ctaPrimary': 'प्रवास भाडे तपासा ↓',
    'hero.ctaSecondary': 'आरटीओ दरपत्रक',
    'hero.stat1': 'दोषी रिक्षा (एप्रिल–डिसेंबर २०२५)',
    'hero.stat2': 'परवाने निलंबित',
    'hero.stat3': 'आरटीओ व्हॉट्सॲप तक्रारी / वर्ष',
    'hero.caption': 'पुणे व पिंपरी-चिंचवड रिक्षा • कार्ड २८ फेब्रुवारी २०२७ पर्यंत वैध',
    'how.step1Title': 'बोला, टाईप करा किंवा फोटो काढा',
    'how.step1Desc': 'मराठी/हिंदी/इंग्रजीत सांगा किंवा मीटर व नंबर प्लेट फोटो स्कॅन करा (कधीही साठवले जात नाहीत).',
    'how.step2Title': 'अचूक आरटीओ भाडे गणित',
    'how.step2Desc': '१ सप्टेंबर २०२६ चे अधिकृत सूत्र + जुने मीटर व कॅब अधिभार तपासणी.',
    'how.step3Title': 'पुणे आरटीओला पाठवा',
    'how.step3Desc': 'तुमच्या निवडलेल्या भाषेत भाडे व नंबर प्लेट पुराव्यासह व्हॉट्सॲप तक्रार पाठवा.',
    'scenario.meterTariff': 'मीटर भाडे',
    'scenario.fairMargin': 'योग्य (+१०%)',
    'scenario.standQuote': 'स्टँडवर मागणी',
    'scenario.title': '₹520 च्या प्रवासासाठी विनामीटर ₹850 मागितले?',
    'scenario.testBtn': 'हा प्रवास तपासा ↓',
    'scenario.playbookTitle': 'गर्दीच्या रिक्षा स्टँडवर काय करावे',
    'tester.heading': 'MeterCheck AI — भाडे आणि तक्रार तपासणी',
    'tester.hint': 'मराठी, हिंदी किंवा इंग्रजीत आवाजाने किंवा मजकुराने विचारा — किंवा खालील माहिती भरा.',
    'ai.heading': 'आवाज आणि बहुभाषिक भाडे तपासणी सहाय्यक',
    'ai.sub': 'Gemini तुमचा मार्ग व मागितलेले भाडे ओळखते आणि अधिकृत पुणे आरटीओ सूत्रानेच अचूक हिशोब करते.',
    'ai.speakBtn': 'बोला (मराठी / हिंदी / EN)',
    'ai.stopBtn': 'आवाज थांबवा',
    'ai.voiceIdle': 'आवाज तयार',
    'ai.queryLabel': 'तुमचा रिक्षा किंवा कॅब भाड्याचा प्रसंग सांगा',
    'ai.queryPlaceholder': 'तुमचा प्रवास किंवा तक्रार मराठीत लिहा किंवा बोला…',
    'ai.investigateBtn': 'भाडे तपासा',
    'ai.tryPrompt': '१-टॅप उदाहरण:',
    'ai.findingsTitle': 'AI भाडे तपासणी निष्कर्ष',
    'ai.citationsLabel': 'अधिकृत नियम आणि संदर्भ',
    'ai.actionsLabel': 'पुढील शिफारस केलेली पावले',
    'preset.badge': 'उदाहरण',
    'preset.clear': 'रिकामे करा',
    'form.heading': 'प्रवास आणि भाडे तपशील',
    'mode.auto': 'ऑटो-रिक्षा (आरटीओ मीटर)',
    'mode.cab': 'ॲप कॅब / टॅक्सी तक्रार',
    'route.title': 'पुणे मार्ग निवडक (OpenStreetMap)',
    'route.pickup': 'पिकअप',
    'route.useGps': 'GPS वापरा',
    'route.pickupPlaceholder': 'पिकअप ठिकाण शोधा किंवा नकाशावर टॅप करा',
    'route.drop': 'ड्रॉप',
    'route.dropPlaceholder': 'ड्रॉप ठिकाण शोधा किंवा नकाशावर टॅप करा',
    'route.tapPickup': 'नकाशा टॅप: पिकअप',
    'route.tapDrop': 'नकाशा टॅप: ड्रॉप',
    'route.recalc': 'पुन्हा मोजा',
    'form.distance': 'प्रवासाचे अंतर',
    'form.distanceHint': 'नकाशा किंवा ओडोमीटर (उदा. 6.2)',
    'form.asked': 'मागितलेले भाडे',
    'form.askedHint': 'चालकाने मागितलेली रक्कम',
    'cab.heading': 'कॅब / ॲग्रीगेटर भाडे तक्रार तपशील',
    'cab.tag': 'ग्राहक व बुकिंग संरक्षण मार्गदर्शन',
    'cab.scopeNote': 'ॲप-कॅब भाडे बुकिंग पावती व ॲग्रीगेटर नियमांनुसार असते (रिक्षा आरटीओ मीटर कार्ड लागू नाही). बुकिंग भाडे आणि अतिरिक्त मागण्या नोंदवा:',
    'cab.upfrontLabel': 'ॲपवर दाखवलेले बुकिंग भाडे ₹',
    'cab.upfrontHint': 'Uber, Ola, Rapido किंवा पावतीवरील भाडे',
    'cab.acLabel': 'चालकाने AC साठी जादा पैसे मागितले / AC नाकारला',
    'cab.acSub': 'AC कॅब बुकिंगमध्ये AC समाविष्ट असतो; जादा AC मागणी अनधिकृत आहे.',
    'cab.offappLabel': 'ॲप राइड रद्द करून रोख पैसे देण्यास सांगितले',
    'cab.offappSub': 'ऑफ-ॲप प्रवासामुळे SOS ट्रॅकिंग, विमा आणि पावती रद्द होते.',
    'form.datetime': 'प्रवासाची तारीख आणि वेळ',
    'form.now': 'आत्ता',
    'form.datetimeHint': 'दिवस / रात्र दर ठरवते',
    'form.bags': 'मोठ्या बॅगा (६०×४० सेमी+)',
    'form.bagsHint': '₹3 प्रति नग',
    'form.zone': 'प्रवास क्षेत्र',
    'form.zoneUrban': 'शहरांतर्गत (पुणे / पिंपरी-चिंचवड)',
    'form.zoneUrbanSub': 'रात्री +२५% (रात्री १२ ते पहाटे ५)',
    'form.zoneRural': 'मनपा हद्दीबाहेर (ग्रामीण)',
    'form.zoneRuralSub': 'रात्री +४०% (रात्री ११ ते पहाटे ५)',
    'meter.scanTitle': 'मीटर फोटो स्कॅन',
    'common.optional': 'पर्यायी',
    'common.neverStored': 'कधीही साठवले जात नाही',
    'meter.trySample': 'नमुना मीटर फोटो तपासा',
    'meter.uploadTitle': 'मीटरचा फोटो काढा किंवा अपलोड करा',
    'meter.readingLabel': 'मीटरवरील भाडे',
    'plate.sectionSummary': 'नंबर प्लेट स्कॅन, मार्ग आणि संपर्क (आरटीओ तक्रारीसाठी)',
    'plate.scanTitle': 'नंबर प्लेट फोटो स्कॅन',
    'plate.uploadTitle': 'नंबर प्लेट फोटो काढा / अपलोड करा',
    'plate.uploadSub': 'वाहन क्रमांक आपोआप भरतो • लॉगमधून गोपनीय',
    'plate.verifyWarning': 'फोटोशी वाहन क्रमांकाची अक्षरे तपासा',
    'form.vehicle': 'वाहन नोंदणी क्रमांक',
    'form.route': 'मार्ग (पिकअप → ड्रॉप)',
    'form.name': 'तुमचे नाव',
    'form.mobile': 'तुमचा मोबाईल',
    'slip.meterVerdict': 'भाडे निकाल',
    'slip.cabVerdict': 'कॅब भाडे निकाल',
    'slip.tariffFare': 'अधिकृत आरटीओ भाडे',
    'slip.bookedFare': 'बुकिंग भाडे',
    'slip.fairUpTo': 'योग्य कमाल मर्यादा',
    'slip.asked': 'मागितलेले भाडे',
    'slip.breakdown': 'भाडे तपशील',
    'slip.meterCheck': 'मीटर तपासणी',
    'slip.sendComplaint': 'आरटीओ व्हॉट्सॲप तक्रार पाठवा',
    'complaint.heading': 'पुणे आरटीओ व्हॉट्सॲप तक्रार',
    'complaint.hint': 'तुमच्या निवडलेल्या भाषेत तयार केलेली तक्रार. आवश्यक असल्यास संपादित करा आणि नंबर प्लेट फोटोसह व्हॉट्सॲपवर पाठवा.',
    'complaint.reset': 'मूळ मजकूर परत आणा',
    'complaint.label': 'तक्रार संदेश',
    'complaint.copy': 'कॉपी करा',
    'complaint.whatsapp': 'व्हॉट्सॲपवर उघडा (8275330101)',
    'complaint.tip': 'टीप: पाठवण्यापूर्वी वाहनाच्या नंबर प्लेटचा स्पष्ट फोटो जोडा.',
    'tariff.heading': 'अधिकृत पुणे व पिंपरी-चिंचवड दरपत्रक (१ सप्टेंबर २०२६)',
    'tariff.caption': '१ सप्टेंबर २०२६ पासून लागू अधिकृत ऑटो-रिक्षा भाडे दर',
    'tariff.colItem': 'तपशील',
    'tariff.colRate': 'दर',
    'tariff.firstKm': 'पहिले १.५ किमी',
    'tariff.extraKm': 'प्रत्येक पुढील किमी',
    'tariff.nightUrban': 'रात्रीचा दर (शहरांतर्गत)',
    'tariff.nightRural': 'रात्रीचा दर (हद्दीबाहेर)',
    'tariff.luggage': 'मोठे सामान (६०×४० सेमी+)',
    'tariff.cards': 'तात्पुरती दरपत्रके',
    'tariff.cardsVal': '२८ फेब्रुवारी २०२७ पर्यंत वैध',
    'limits.heading': 'व्याप्ती आणि मर्यादा',
    'limits.item1': 'ऑटो भाडे १ सप्टेंबर २०२६ च्या पुणे आरटीओ सूत्रानुसार मोजले जाते; कॅब मोड बुकिंग मार्गदर्शन देतो.',
    'limits.item2': '+१०% मार्ग सवलत ही ट्रॅफिक वळणासाठी व्यावहारिक मर्यादा आहे, कायदा नाही.',
    'limits.item3': 'Gemini Vision मीटर व नंबर प्लेट रीडिंग नेहमी फोटोशी तपासून पहा.',
    'limits.item4': 'हे केवळ माहितीसाठी साधन आहे; अंतिम कारवाईचा अधिकार पुणे आरटीओकडे आहे.',

    // Time-aware greetings
    'greeting.morning': 'शुभ सकाळ',
    'greeting.afternoon': 'शुभ दुपार',
    'greeting.evening': 'शुभ संध्याकाळ',

    // Screen 1 — Welcome & Onboarding
    'brand.name': 'MeterCheck',
    'welcome.brand': 'MeterCheck',
    'welcome.tagline': 'पैसे देण्यापूर्वी तुमचे योग्य भाडे जाणून घ्या.',
    'welcome.nameLabel': 'तुमचे नाव',
    'welcome.namePlaceholder': 'तुमचे नाव (पर्यायी)',
    'welcome.languageLabel': 'पसंतीची भाषा',
    'welcome.continue': 'पुढे जा',
    'welcome.guest': 'अतिथी म्हणून पुढे जा',
    'welcome.skip': 'वगळा',
    'action.continue': 'पुढे जा',
    'action.continueGuest': 'अतिथी म्हणून पुढे जा',
    'action.skip': 'वगळा',

    // Bottom Navigation
    'nav.home': 'मुखपृष्ठ',
    'nav.activity': 'प्रवास नोंद',
    'nav.profile': 'प्रोफाईल',
    'tab.home': 'मुखपृष्ठ',
    'tab.activity': 'प्रवास नोंद',
    'tab.profile': 'प्रोफाईल',

    // Screen 2 — Personalized Home
    'home.whereGoing': 'तुम्ही कुठे जात आहात?',
    'screen.home.title': 'तुम्ही कुठे जात आहात?',
    'home.enterDestination': 'जाण्याचे ठिकाण निवडा',
    'home.tryVoice': 'व्हॉइस मोड वापरा',
    'action.tryVoiceMode': 'व्हॉइस मोड वापरा',
    'home.tryDemo': 'नमुना प्रवास पहा',
    'action.tryDemoJourney': 'नमुना प्रवास पहा',
    'home.demoBadge': 'नमुना',
    'home.recentJourneys': 'अलीकडील प्रवास',
    'home.confirmDemoOverwrite': 'सध्याचा प्रवास बदलून नमुना मार्ग वापरायचा का?',

    // Screen 3 — Pickup & Destination
    'screen.locations.title': 'पिकअप आणि ड्रॉप ठिकाण',
    'locations.heading': 'पिकअप आणि ड्रॉप ठिकाण',
    'locations.pickupLabel': 'पिकअप ठिकाण',
    'locations.destinationLabel': 'जाण्याचे ठिकाण',
    'locations.useCurrent': 'सध्याचे ठिकाण वापरा',
    'action.useCurrentLocation': 'सध्याचे ठिकाण वापरा',
    'locations.pinOnMap': 'नकाशावर पिन लावा',
    'action.pinOnMap': 'नकाशावर पिन लावा',
    'locations.swap': 'पिकअप आणि ड्रॉप बदला',
    'locations.clear': 'ठिकाण काढा',
    'locations.recent': 'अलीकडील ठिकाणे',
    'locations.confirmRoute': 'मार्ग निश्चित करा',
    'locations.gpsDenied': 'लोकेशन परवानगी बंद आहे. ठिकाण शोधा किंवा नकाशावर पिन हलवा.',

    // Screen 4 — Route & Vehicle Selection
    'screen.vehicle.title': 'वाहन प्रकार निवडा',
    'vehicle.heading': 'वाहन प्रकार निवडा',
    'vehicle.auto': 'ऑटो-रिक्षा',
    'vehicle.autoDesc': 'पुणे व पिंपरी-चिंचवड आरटीओ मीटर दर',
    'vehicle.cab': 'कॅब',
    'vehicle.cabDesc': 'ॲप बुकिंग भाडे पडताळणी',
    'vehicle.viewExpectedFare': 'अपेक्षित भाडे पहा',
    'action.viewExpectedFare': 'अपेक्षित भाडे पहा',
    'route.distance': 'अंदाजे अंतर',
    'route.duration': 'अंदाजे वेळ',

    // Screen 5 — Expected Fare
    'screen.expected.title': 'अपेक्षित भाडे',
    'expected.heading': 'अपेक्षित भाडे',
    'expected.tariffSource': 'पुणे व पिंपरी-चिंचवड आरटीओ अधिसूचना',
    'expected.effectiveDate': '१ सप्टेंबर २०२६ पासून लागू',
    'expected.viewBreakdown': 'भाडे तपशील पहा',
    'expected.baseFare': 'मूळ भाडे',
    'expected.extraDistance': 'अतिरिक्त अंतर आकार',
    'expected.nightSurcharge': 'रात्रीचा अधिभार',
    'expected.luggageCharges': 'सामान आकार',
    'expected.detourNote': 'ट्रॅफिक वळणासाठी पर्यायी +१०% मार्ग सवलत (व्यावहारिक अंदाज, कायदा नाही).',
    'expected.cabAwaitingQuote': 'तुलना करण्यासाठी तुमच्या कॅब ॲपमधील बुकिंग भाडे प्रविष्ट करा.',
    'expected.checkActualFare': 'माझे प्रत्यक्ष भाडे तपासा',
    'action.checkActualFare': 'माझे प्रत्यक्ष भाडे तपासा',
    'expected.editJourney': 'प्रवास बदला',
    'action.editJourney': 'प्रवास बदला',

    // Screen 6 — Fare Verification
    'screen.verify.title': 'भाडे पडताळणी',
    'verify.heading': 'भाडे पडताळणी',
    'verify.amountDemanded': 'चालकाने मागितलेली रक्कम',
    'verify.meterReading': 'मीटर रीडिंग',
    'verify.scanMeter': 'मीटरचा फोटो स्कॅन किंवा अपलोड करा',
    'verify.scanPlate': 'वाहन क्रमांक स्कॅन किंवा प्रविष्ट करा',
    'verify.additionalCharges': 'अतिरिक्त आकार',
    'verify.cabScreenshot': 'बुकिंग भाडे स्क्रीनशॉट स्कॅन करा',
    'verify.confirmExtracted': 'ओळखलेली माहिती तपासा किंवा बदला',
    'verify.confidence.high': 'उच्च',
    'verify.confidence.medium': 'मध्यम',
    'verify.confidence.low': 'कमी',
    'verify.submit': 'भाडे तपासा',
    'action.verifyFare': 'भाडे तपासा',

    // Screen 7 — AI Investigation Result & 6 Non-Accusatory Outcomes
    'screen.result.title': 'भाडे तपासणी सारांश',
    'result.heading': 'भाडे तपासणी सारांश',
    'outcome.consistent': 'भाडे अधिकृत दराशी सुसंगत दिसत आहे',
    'outcome.additional_info_required': 'अधिक माहिती आवश्यक आहे',
    'outcome.recalibration_issue': 'मीटर रीकॅलिब्रेशन प्रलंबित असण्याची शक्यता',
    'outcome.exceeds_meter': 'मागितलेली रक्कम मीटरवरील आकड्यापेक्षा जास्त आहे',
    'outcome.fare_discrepancy': 'भाड्यात संभाव्य तफावत',
    'outcome.insufficient_evidence': 'तपासणीसाठी पुरेसा पुरावा उपलब्ध नाही',
    'result.expectedFare': 'अपेक्षित भाडे',
    'result.meterReading': 'मीटर रीडिंग',
    'result.amountDemanded': 'मागितलेली रक्कम',
    'result.difference': 'भाड्यातील फरक',
    'result.explanation': 'स्पष्टीकरण',
    'result.evidenceUsed': 'वापरलेला पुरावा',
    'result.missingInfo': 'अपूर्ण माहिती',
    'result.recommendedAction': 'पुढील योग्य पाऊल',
    'result.askAi': 'MeterCheck AI ला विचारा',
    'action.askAi': 'MeterCheck AI ला विचारा',
    'result.prepareComplaint': 'तक्रार तयार करा',
    'action.prepareComplaint': 'तक्रार तयार करा',
    'result.saveJourney': 'प्रवास जतन करा',
    'action.saveJourney': 'प्रवास जतन करा',
    'result.journeySaved': 'प्रवास जतन केला आहे',

    // Screen 8 — RTO Complaint
    'screen.complaint.title': 'आरटीओ तक्रार',
    'complaint.draftStatus': 'मसुदा तयार — अद्याप पाठवलेला नाही',
    'complaint.copyText': 'मजकूर कॉपी करा',
    'action.copyText': 'मजकूर कॉपी करा',
    'complaint.openWhatsapp': 'व्हॉट्सॲपवर उघडा (पुणे आरटीओ)',
    'action.openWhatsapp': 'व्हॉट्सॲपवर उघडा (पुणे आरटीओ)',
    'complaint.shareCard': 'पुरावा कार्ड शेअर करा',
    'action.shareEvidenceCard': 'पुरावा कार्ड शेअर करा',

    // Activity & Profile
    'activity.heading': 'प्रवास नोंद',
    'activity.savedJourneys': 'जतन केलेले प्रवास',
    'activity.preparedComplaints': 'तयार केलेल्या तक्रारी',
    'activity.empty': 'अद्याप कोणताही प्रवास जतन केलेला नाही.',
    'activity.clearHistory': 'सर्व नोंदी हटवा',
    'activity.delete': 'हटवा',
    'profile.heading': 'प्रोफाईल',
    'profile.displayName': 'तुमचे नाव',
    'profile.preferredLanguage': 'पसंतीची भाषा',
    'profile.historyOptIn': 'सांगितल्यावर प्रवास इतिहास जतन करा',
    'profile.historyOptInHint': 'तुम्ही स्वतः निवडल्याशिवाय कोणताही प्रवास जतन केला जात नाही.',
    'profile.tariffReference': 'पुणे आरटीओ १ सप्टेंबर २०२६ दरपत्रक',

    // Voice Mode Overlay & All 10 Voice States
    'voice.overlayTitle': 'व्हॉइस सहाय्यक',
    'voice.state.idle': 'तयार',
    'voice.state.requesting_permission': 'मायक्रोफोन परवानगी विनंती करत आहे',
    'voice.state.connecting': 'कनेक्ट होत आहे',
    'voice.state.listening': 'ऐकत आहे',
    'voice.state.processing': 'प्रक्रिया सुरू आहे',
    'voice.state.speaking': 'बोलत आहे',
    'voice.state.waiting_confirmation': 'पुष्टीची प्रतीक्षा करत आहे',
    'voice.state.reconnecting': 'पुन्हा कनेक्ट होत आहे',
    'voice.state.error': 'त्रुटी',
    'voice.state.ended': 'सत्र समाप्त',
    'voice.mute': 'आवाज बंद करा',
    'voice.unmute': 'आवाज सुरू करा',
    'voice.stop': 'थांबवा',
    'voice.close': 'बंद करा',
    'voice.retry': 'पुन्हा प्रयत्न करा',
    'voice.switchToText': 'मजकूराने सांगा',
    'voice.confirmDetails': 'प्रवास तपशील निश्चित करा',
    'voice.sendText': 'पाठवा',
    'voice.promptHint':
      'मायक्रोफोनवर टॅप करा आणि तुमचा मार्ग किंवा चालकाने मागितलेले भाडे मराठी, हिंदी किंवा इंग्रजीत सांगा.',
    'voice.detectedDetails': 'ओळखलेले प्रवास तपशील',
    'voice.startListening': 'बोलण्यासाठी टॅप करा',
    'voice.textPlaceholder': 'उदा. स्वारगेट ते कोथरूड रिक्षा १८० मागतोय',
    'chat.placeholder': 'नियम विचारा किंवा प्रवास तपशील बदला...',
    'common.done': 'पूर्ण',
    'common.offline': 'ऑफलाइन',
    'common.edit': 'बदला',
    'common.now': 'आत्ता',
    'common.remove': 'काढून टाका',
    'common.send': 'पाठवा',
    'common.undo': 'मागे घ्या',
    'common.cancel': 'रद्द करा',
    'common.confirm': 'निश्चित करा',
    'home.activeJourney': 'सध्याचा प्रवास',
    'home.resume': 'पुढे सुरू ठेवा',
    'locations.pinPickup': 'पिकअप पिन',
    'locations.pinDestination': 'जाण्याची पिन',
    'locations.pickupPlaceholder': 'पिकअप ठिकाण प्रविष्ट करा',
    'locations.destinationPlaceholder': 'जाण्याचे ठिकाण प्रविष्ट करा',
    'locations.suggestionsHeading': 'पुणे व पिंपरी-चिंचवड ठिकाणे',
    'rv.manualDistanceLabel': 'रस्त्याचे अंतर प्रविष्ट करा (किमी)',
    'ef.tripConditions': 'प्रवास अटी',
    'ef.rideTime': 'प्रवासाची वेळ',
    'ef.municipalZone': 'महापालिका क्षेत्र',
    'ef.zoneInside': 'शहरांतर्गत',
    'ef.zoneOutside': 'हद्दीबाहेर',
    'ef.luggage': 'मोठे सामान',
    'ef.luggageHint': '६०×४० सेमी+ (₹3 प्रति नग)',
    'ef.cabUpfrontLabel': 'ॲपवरील बुकिंग भाडे (₹)',
    'ef.cabUpfrontPlaceholder': 'बुकिंग ॲपमधील भाडे प्रविष्ट करा',
    'verify.subtitle':
      'चालकाने मागितलेली रक्कम प्रविष्ट करा. मीटर आणि नंबर प्लेटचे फोटो पर्यायी आहेत.',
    'verify.meterPlaceholder': 'मीटरवरील भाडे',
    'verify.cabBookedLabel': 'ॲपवरील बुकिंग भाडे (₹)',
    'verify.cabAcExtra': 'चालकाने AC साठी जादा रोख पैसे मागितले',
    'verify.plateLabel': 'वाहन क्रमांक',
    'verify.extraChargesPlaceholder': '0 (टोल किंवा पार्किंग)',
    'complaint.title': 'पुणे आरटीओ तक्रार मसुदा',
    'complaint.subtitle':
      'व्हॉट्सॲप उघडण्यापूर्वी खालील तपशील तपासा किंवा संपादित करा. MeterCheck कोणतीही तक्रार आपोआप पाठवत नाही.',
    'complaint.messageLabel': 'संपादन करण्यायोग्य तक्रार मजकूर',
    'complaint.resetDraft': 'मूळ मसुदा परत आणा',
    'activity.optInNote':
      'प्रवास इतिहास डीफॉल्टनुसार बंद असतो. प्रोफाईलमध्ये इतिहास सुरू करा किंवा निकालानंतर प्रवास जतन करा निवडा.',
    'activity.emptyTitle': 'अद्याप कोणताही जतन केलेला प्रवास नाही',
    'activity.emptySub':
      'तुम्ही जतन केलेले प्रवास आणि तयार केलेले आरटीओ तक्रार मसुदे येथे दिसतील.',
    'activity.startCheck': 'भाडे तपासा',
    'profile.saveBtn': 'पसंती जतन करा',
    'profile.installApp': 'मुख्य स्क्रीनवर MeterCheck इन्स्टॉल करा',
    'landing.nav.about': 'माहिती',
    'landing.nav.build': 'तंत्रज्ञान',
    'landing.nav.features': 'वैशिष्ट्ये',
    'landing.nav.faq': 'नेहमीचे प्रश्न',
    'landing.nav.openApp': 'ॲप उघडा →',
    'landing.hero.eyebrow': '●　पुणे　 /　 पिंपरी-चिंचवड',
    'landing.hero.titleLine1': 'तुमचे भाडे आधीच जाणा.',
    'landing.hero.titleLine2': 'आत्मविश्वासाने प्रवास करा.',
    'landing.hero.subtitle': 'पैसे देण्यापूर्वी पुणे आणि पिंपरी-चिंचवडमधील रिक्षा व कॅबचे अधिकृत भाडे तपासा.',
    'landing.hero.ctaStart': 'माझे भाडे तपासा →',
    'landing.hero.ctaVoice': 'आवाजाने विचारा',
    'landing.hero.ctaDemo': 'डेमो प्रवास पहा →',
    'landing.about.eyebrow': '01　 /　 माहिती',
    'landing.about.titleLine1': 'पुण्यासाठी तयार.',
    'landing.about.titleLine2': 'प्रवाशांसाठी उपयुक्त.',
    'landing.about.p1': 'प्रवासाअंती जास्त भाडे मागितले गेल्यास, MeterCheck तुम्हाला नेमका फरक दाखवते आणि चालकाला शांतपणे काय विचारायचे ते सुचवते.',
    'landing.about.quote': '“मीटरवर ₹120 आहेत, पण चालक ₹150 मागत आहे.”',
    'landing.about.p2': 'हा ₹30 चा अतिरिक्त फरक आहे. हे शुल्क कशासाठी आहे ते विचारा आणि पावतीची मागणी करा.',
    'landing.about.ctaSpeak': 'बोलून विचारा →',
    'landing.build.eyebrow': '02　 /　 तंत्रज्ञान',
    'landing.build.title': 'मार्गापासून पावतीपर्यंत.',
    'landing.build.s1Title': 'Google Maps',
    'landing.build.s1Desc': 'Routes आणि Places तुमचे थांबे शोधतात आणि रस्त्याचे अचूक अंतर मोजतात.',
    'landing.build.s2Title': 'अधिकृत भाडे गणक',
    'landing.build.s2Desc': 'पुणे आरटीओ नियमांनुसार अंतर, रात्रीची वेळ आणि सामानाचा हिशोब केला जातो. कॅबसाठी ॲपमधील बुकिंग भाड्याशी तुलना होते.',
    'landing.build.s3Title': 'Google Gemini',
    'landing.build.s3Desc': 'Gemini मीटरचे फोटो वाचते, तुमचे बोललेले प्रश्न समजून घेते आणि तुमच्या भाषेत भाड्याचा तपशील सांगते.',
    'landing.build.s4Title': 'Cloud Run आणि Firestore',
    'landing.build.s4Desc': 'हे ॲप मुंबई सर्व्हरवर चालते. तुम्ही हवे असल्यास प्रवास इतिहास जतन करू शकता आणि केव्हाही हटवू शकता.',
    'landing.features.eyebrow': '03　 /　 प्रमुख वैशिष्ट्ये',
    'landing.features.title': 'तुम्ही काय करू शकता.',
    'landing.features.f1Title': 'प्रवास नियोजित करा',
    'landing.features.f1Desc': 'पिकअप व ड्रॉप ठिकाणे निवडा आणि नकाशावर मार्ग पहा.',
    'landing.features.f2Title': 'मागितलेले भाडे तपासा',
    'landing.features.f2Desc': 'चालकाने मागितलेल्या रकमेची मीटर किंवा ॲप भाड्याशी तुलना करा.',
    'landing.features.f3Title': 'बोला किंवा ऐका',
    'landing.features.f3Desc': 'मराठी, हिंदी किंवा इंग्रजीत विचारा आणि आवाजात उत्तर ऐका.',
    'landing.features.f4Title': 'फोटो स्कॅन करा',
    'landing.features.f4Desc': 'रिक्षा मीटर किंवा नंबर प्लेटचा फोटो काढा आणि आकडा तपासा.',
    'landing.features.f5Title': 'तक्रार तयार करा',
    'landing.features.f5Desc': 'तयार झालेला आरटीओ व्हॉट्सॲप मसुदा तपासा आणि पाठवायचा की नाही ते ठरवा.',
    'landing.features.ctaPlan': 'प्रवास तपासा →',
    'landing.faq.eyebrow': '04　 /　 प्रश्नोत्तरे',
    'landing.faq.title': 'नेहमीचे प्रश्न',
    'landing.faq.q1': 'माझ्या ॲपवर ₹120 दिसत असतील आणि चालक ₹150 मागत असेल तर काय करावे?',
    'landing.faq.a1': 'हा ₹30 चा जादा फरक आहे. टोल किंवा पार्किंगची पावती तपासा. स्पष्ट कारण नसल्यास बुकिंग ॲप सपोर्टवर तक्रार नोंदवा.',
    'landing.faq.q2': 'व्हॉइस मोड कसा वापरावा?',
    'landing.faq.a2': 'आवाजाने विचारा वर क्लिक करा, मायक्रोफोन सुरू करा आणि सांगा: “स्वारगेट ते कोथरूड रिक्षा चालक १८० रुपये मागतोय.” तुम्ही टाइपही करू शकता.',
    'landing.faq.q3': 'दाखवलेले अपेक्षित भाडे हेच अंतिम बिल असते का?',
    'landing.faq.a3': 'नाही. मार्ग, रात्रीची वेळ आणि सामान यांनुसार भाडे बदलू शकते. नेहमी मीटर किंवा अंतिम बुकिंग पावती तपासा.',
    'landing.faq.q4': 'मला Gmail खात्याची गरज आहे का?',
    'landing.faq.a4': 'नाही. ॲप वैयक्तिक करण्यासाठी फक्त तुमचे नाव टाका. प्रवास इतिहास जतन करणे पूर्णपणे ऐच्छिक आहे.',
    'landing.faq.q5': 'मी फोनवर MeterCheck इन्स्टॉल करू शकतो का?',
    'landing.faq.a5': 'फोनवर ॲप उघडा. Chrome मध्ये Install app किंवा Add to Home screen निवडा. Safari मध्ये Share वर जाऊन Add to Home Screen निवडा.',
    'landing.faq.openPwa': 'मोबाईल ॲप उघडा →',
    'landing.footer.builtBy': 'सोलो डेव्हलपर द्वारा निर्मित:',
    'landing.footer.backToTop': 'वर जा ↑',
  }),

  hi: Object.freeze({
    heroKicker: 'पुणे और पिंपरी-चिंचवड ऑटो व कैब किराया जांच',
    heroTitle: 'कुछ ही सेकंड में पुणे का सही ऑटो और कैब किराया जानें',
    heroCopy:
      '1 सितंबर 2026 के आधिकारिक पुणे आरटीओ टैरिफ से किराया मिलाएं, बिना रीकैलिब्रेट किए मीटर पहचानें और सबूत के साथ व्हाट्सऐप शिकायत भेजें।',
    testerTitle: 'किराया जांचें',
    modeAuto: 'ऑटो-रिक्शा',
    modeCab: 'ऐप कैब / टैक्सी',
    voiceTitle: 'वॉइस और बहुभाषी सहायक',
    voiceHint: 'हिंदी, मराठी या अंग्रेजी में बोलें — जैसे "6.2 किमी के लिए ड्राइवर ने 250 रुपये मांगे"',
    voiceSpeakBtn: 'बोलकर किराया जांचें',
    voiceListening: 'सुन रहे हैं… रोकने के लिए टैप करें',
    voiceAskBtn: 'किराया जांचें',
    voiceProcessing: 'पुणे आरटीओ नियम जांचे जा रहे हैं…',
    voiceStopBtn: 'आवाज़ रोकें',
    distanceLabel: 'यात्रा की दूरी',
    askedLabel: 'मांगा गया किराया',
    upfrontFareLabel: 'ऐप में दिखाया गया बुकिंग किराया',
    datetimeLabel: 'यात्रा की तारीख और समय',
    bagsLabel: 'बड़े बैग (60×40 सेमी+)',
    zoneLegend: 'यात्रा क्षेत्र',
    zoneUrbanTitle: 'शहर के भीतर (पुणे / पिंपरी-चिंचवड)',
    zoneRuralTitle: 'नगर निगम सीमा के बाहर',
    meterScanTitle: 'मीटर फोटो स्कैन',
    plateScanTitle: 'नंबर प्लेट फोटो स्कैन',
    verdictHeading: 'किराया निष्कर्ष',
    withinTariff: 'निर्धारित दर के भीतर',
    aboveTariff: 'दर से थोड़ा अधिक',
    overcharge: 'अधिक किराया वसूली (ओवरचार्ज)',
    tariffFareLabel: 'आधिकारिक आरटीओ किराया',
    fairUpToLabel: 'उचित अधिकतम सीमा',
    askedCardLabel: 'मांगा गया किराया',
    complaintHeading: 'पुणे आरटीओ व्हाट्सऐप शिकायत',
    copyBtn: 'शिकायत कॉपी करें',
    openWhatsappBtn: 'व्हाट्सऐप में खोलें (आरटीओ 8275330101)',
    pickupPlaceholder: 'पिकअप स्थान खोजें या नक्शे पर टैप करें',
    dropPlaceholder: 'ड्रॉप स्थान खोजें या नक्शे पर टैप करें',
    voiceInputPlaceholder: 'अपनी यात्रा या किराया विवाद हिंदी में लिखें या बोलें…',
    'nav.skip': 'मुख्य सामग्री पर जाएं',
    'brand.sub': 'मीटरचेक पुणे व पिंपरी-चिंचवड • 1 सितंबर 2026',
    'nav.testRide': 'किराया जांचें',
    'nav.tariff': 'टैरिफ कार्ड',
    'theme.dark': 'डार्क',
    'theme.light': 'लाइट',
    'hero.kicker': 'पुणे और पिंपरी-चिंचवड ऑटो व कैब किराया जांच',
    'hero.title': 'कुछ ही सेकंड में पुणे का सही ऑटो और कैब किराया जानें',
    'hero.copy':
      '1 सितंबर 2026 के आधिकारिक पुणे आरटीओ टैरिफ से किराया मिलाएं, हिंदी/मराठी/अंग्रेजी में कैब विवाद जांचें, मीटर व नंबर प्लेट स्कैन करें और आरटीओ व्हाट्सऐप शिकायत बनाएं।',
    'hero.ctaPrimary': 'किराया जांचें ↓',
    'hero.ctaSecondary': 'टैरिफ दरें',
    'hero.stat1': 'दोषी ऑटो (अप्रैल–दिसंबर 2025)',
    'hero.stat2': 'लाइसेंस निलंबित',
    'hero.stat3': 'आरटीओ व्हाट्सऐप शिकायतें / वर्ष',
    'hero.caption': 'पुणे व पिंपरी-चिंचवड ऑटो • कार्ड 28 फ़रवरी 2027 तक मान्य',
    'how.step1Title': 'बोलें, लिखें या फोटो लें',
    'how.step1Desc': 'हिंदी/मराठी/EN में विवाद बताएं या मीटर व नंबर प्लेट स्कैन करें (कभी सेव नहीं होता)।',
    'how.step2Title': 'सटीक आरटीओ गणना',
    'how.step2Desc': '1 सितंबर 2026 का आधिकारिक गणित + पुराना मीटर व कैब अधिभार जांच।',
    'how.step3Title': 'पुणे आरटीओ को भेजें',
    'how.step3Desc': 'चुनी गई भाषा में किराया व नंबर प्लेट प्रमाण सहित व्हाट्सऐप शिकायत भेजें।',
    'scenario.meterTariff': 'मीटर किराया',
    'scenario.fairMargin': 'उचित (+10%)',
    'scenario.standQuote': 'स्टैंड मांग',
    'scenario.title': '₹520 की यात्रा के लिए बिना मीटर ₹850 मांगे गए?',
    'scenario.testBtn': 'यह यात्रा जांचें ↓',
    'scenario.playbookTitle': 'भीड़भाड़ वाले ऑटो स्टैंड पर क्या करें',
    'tester.heading': 'MeterCheck AI — किराया और विवाद जांचकर्ता',
    'tester.hint': 'हिंदी, मराठी या अंग्रेजी में बोलकर या लिखकर पूछें — या नीचे यात्रा विवरण भरें।',
    'ai.heading': 'वॉइस और बहुभाषी किराया जांच सहायक',
    'ai.sub': 'Gemini आपका मार्ग व किराया समझता है और आधिकारिक पुणे आरटीओ नियमों से सटीक गणना करता है।',
    'ai.speakBtn': 'बोलें (हिंदी / मराठी / EN)',
    'ai.stopBtn': 'आवाज़ रोकें',
    'ai.voiceIdle': 'वॉइस तैयार',
    'ai.queryLabel': 'अपनी ऑटो या कैब किराया स्थिति बताएं',
    'ai.queryPlaceholder': 'अपनी यात्रा या किराया विवाद हिंदी में लिखें या बोलें…',
    'ai.investigateBtn': 'किराया जांचें',
    'ai.tryPrompt': '1-टैप उदाहरण:',
    'ai.findingsTitle': 'AI किराया जांच निष्कर्ष',
    'ai.citationsLabel': 'सत्यापित नियम और स्रोत',
    'ai.actionsLabel': 'सुझाए गए अगले कदम',
    'preset.badge': 'उदाहरण',
    'preset.clear': 'साफ़ करें',
    'form.heading': 'यात्रा और विवाद विवरण',
    'mode.auto': 'ऑटो-रिक्शा (आरटीओ मीटर)',
    'mode.cab': 'ऐप कैब / टैक्सी विवाद',
    'route.title': 'पुणे मार्ग चयनकर्ता (OpenStreetMap)',
    'route.pickup': 'पिकअप',
    'route.useGps': 'GPS चुनें',
    'route.pickupPlaceholder': 'पिकअप स्थान खोजें या नक्शे पर टैप करें',
    'route.drop': 'ड्रॉप',
    'route.dropPlaceholder': 'ड्रॉप स्थान खोजें या नक्शे पर टैप करें',
    'route.tapPickup': 'नक्शा टैप: पिकअप',
    'route.tapDrop': 'नक्शा टैप: ड्रॉप',
    'route.recalc': 'पुनः गणना करें',
    'form.distance': 'यात्रा की दूरी',
    'form.distanceHint': 'मैप्स या ओडोमीटर (जैसे 6.2)',
    'form.asked': 'मांगा गया किराया',
    'form.askedHint': 'ड्राइवर द्वारा मांगी गई राशि',
    'cab.heading': 'कैब / एग्रीगेटर विवाद विवरण',
    'cab.tag': 'उपभोक्ता एवं बुकिंग मार्गदर्शन',
    'cab.scopeNote': 'ऐप-कैब किराया अपफ्रंट बुकिंग नियमों से तय होता है (ऑटो आरटीओ मीटर कार्ड लागू नहीं)। बुकिंग किराया और अवैध मांगें दर्ज करें:',
    'cab.upfrontLabel': 'ऐप बुकिंग किराया ₹',
    'cab.upfrontHint': 'Uber, Ola, Rapido या रसीद में दिखाया गया किराया',
    'cab.acLabel': 'ड्राइवर ने AC के अलग पैसे मांगे / AC बंद रखा',
    'cab.acSub': 'AC कैब बुकिंग में AC शामिल होता है; अलग से नकद मांगना अनुचित है।',
    'cab.offappLabel': 'ऐप राइड कैंसिल कर ऑफ-ऐप नकद देने को कहा',
    'cab.offappSub': 'ऑफ-ऐप यात्रा से लाइव SOS ट्रैकिंग, बीमा और रसीद समाप्त हो जाती है।',
    'form.datetime': 'यात्रा की तारीख और समय',
    'form.now': 'अभी',
    'form.datetimeHint': 'दिन व रात्रि दर तय करता है',
    'form.bags': 'बड़े बैग (60×40 सेमी+)',
    'form.bagsHint': '₹3 प्रति बैग',
    'form.zone': 'यात्रा क्षेत्र',
    'form.zoneUrban': 'शहर के भीतर (पुणे / पिंपरी-चिंचवड)',
    'form.zoneUrbanSub': 'रात्रि +25% (रात 12 से सुबह 5)',
    'form.zoneRural': 'नगर निगम सीमा के बाहर',
    'form.zoneRuralSub': 'रात्रि +40% (रात 11 से सुबह 5)',
    'meter.scanTitle': 'मीटर फोटो स्कैन',
    'common.optional': 'वैकल्पिक',
    'common.neverStored': 'कभी सेव नहीं होता',
    'meter.trySample': 'सैंपल मीटर फोटो आज़माएं',
    'meter.uploadTitle': 'मीटर फोटो लें या अपलोड करें',
    'meter.readingLabel': 'मीटर पर दिखाया किराया',
    'plate.sectionSummary': 'नंबर प्लेट स्कैन, मार्ग और संपर्क (आरटीओ के लिए)',
    'plate.scanTitle': 'नंबर प्लेट फोटो स्कैन',
    'plate.uploadTitle': 'नंबर प्लेट फोटो लें / अपलोड करें',
    'plate.uploadSub': 'वाहन नंबर स्वतः भरता है • लॉग से गोपनीय',
    'plate.verifyWarning': 'फोटो से नंबर प्लेट के अक्षर मिलाएं',
    'form.vehicle': 'वाहन पंजीकरण नंबर',
    'form.route': 'मार्ग (पिकअप → ड्रॉप)',
    'form.name': 'आपका नाम',
    'form.mobile': 'आपका मोबाइल',
    'slip.meterVerdict': 'किराया निष्कर्ष',
    'slip.cabVerdict': 'कैब किराया निष्कर्ष',
    'slip.tariffFare': 'आधिकारिक आरटीओ किराया',
    'slip.bookedFare': 'बुकिंग किराया',
    'slip.fairUpTo': 'उचित अधिकतम सीमा',
    'slip.asked': 'मांगा गया किराया',
    'slip.breakdown': 'किराया विवरण',
    'slip.meterCheck': 'मीटर जांच',
    'slip.sendComplaint': 'आरटीओ व्हाट्सऐप शिकायत भेजें',
    'complaint.heading': 'पुणे आरटीओ व्हाट्सऐप शिकायत',
    'complaint.hint': 'आपकी चुनी हुई भाषा में तैयार शिकायत। नीचे संपादित करें और नंबर प्लेट फोटो के साथ व्हाट्सऐप पर भेजें।',
    'complaint.reset': 'मूल पाठ रीसेट करें',
    'complaint.label': 'शिकायत संदेश',
    'complaint.copy': 'कॉपी करें',
    'complaint.whatsapp': 'व्हाट्सऐप में खोलें (8275330101)',
    'complaint.tip': 'सुझाव: भेजने से पहले वाहन की नंबर प्लेट की स्पष्ट फोटो संलग्न करें।',
    'tariff.heading': 'सत्यापित पुणे व पिंपरी-चिंचवड टैरिफ (1 सितंबर 2026)',
    'tariff.caption': '1 सितंबर 2026 से लागू आधिकारिक ऑटो-रिक्शा दरें',
    'tariff.colItem': 'मद',
    'tariff.colRate': 'दर',
    'tariff.firstKm': 'पहले 1.5 किमी',
    'tariff.extraKm': 'प्रत्येक अतिरिक्त किमी',
    'tariff.nightUrban': 'रात्रि दर (शहर के भीतर)',
    'tariff.nightRural': 'रात्रि दर (सीमा के बाहर)',
    'tariff.luggage': 'सामान (60×40 सेमी+)',
    'tariff.cards': 'अस्थायी टैरिफ कार्ड',
    'tariff.cardsVal': '28 फ़रवरी 2027 तक मान्य',
    'limits.heading': 'दायरा और सीमाएं',
    'limits.item1': 'ऑटो किराया 1 सितंबर 2026 के पुणे आरटीओ गणित पर आधारित है; कैब मोड बुकिंग मार्गदर्शन देता है।',
    'limits.item2': '+10% मार्ग मार्जिन ट्रैफिक डायवर्जन के लिए व्यावहारिक नियम है, कानून नहीं।',
    'limits.item3': 'Gemini Vision मीटर व नंबर प्लेट रीडिंग हमेशा अपनी फोटो से मिलाएं।',
    'limits.item4': 'यह केवल सूचनात्मक उपकरण है; प्रवर्तन का अधिकार पुणे आरटीओ के पास है।',

    // Time-aware greetings
    'greeting.morning': 'सुप्रभात',
    'greeting.afternoon': 'नमस्कार',
    'greeting.evening': 'शुभ संध्या',

    // Screen 1 — Welcome & Onboarding
    'brand.name': 'MeterCheck',
    'welcome.brand': 'MeterCheck',
    'welcome.tagline': 'भुगतान करने से पहले अपना सही किराया जानें।',
    'welcome.nameLabel': 'आपका नाम',
    'welcome.namePlaceholder': 'आपका नाम (वैकल्पिक)',
    'welcome.languageLabel': 'पसंदीदा भाषा',
    'welcome.continue': 'आगे बढ़ें',
    'welcome.guest': 'अतिथि के रूप में आगे बढ़ें',
    'welcome.skip': 'छोड़ें',
    'action.continue': 'आगे बढ़ें',
    'action.continueGuest': 'अतिथि के रूप में आगे बढ़ें',
    'action.skip': 'छोड़ें',

    // Bottom Navigation
    'nav.home': 'होम',
    'nav.activity': 'गतिविधि',
    'nav.profile': 'प्रोफ़ाइल',
    'tab.home': 'होम',
    'tab.activity': 'गतिविधि',
    'tab.profile': 'प्रोफ़ाइल',

    // Screen 2 — Personalized Home
    'home.whereGoing': 'आप कहाँ जा रहे हैं?',
    'screen.home.title': 'आप कहाँ जा रहे हैं?',
    'home.enterDestination': 'गंतव्य दर्ज करें',
    'home.tryVoice': 'वॉइस मोड आज़माएं',
    'action.tryVoiceMode': 'वॉइस मोड आज़माएं',
    'home.tryDemo': 'डेमो यात्रा देखें',
    'action.tryDemoJourney': 'डेमो यात्रा देखें',
    'home.demoBadge': 'डेमो',
    'home.recentJourneys': 'हाल की यात्राएं',
    'home.confirmDemoOverwrite': 'क्या आप वर्तमान यात्रा की जगह डेमो मार्ग खोलना चाहते हैं?',

    // Screen 3 — Pickup & Destination
    'screen.locations.title': 'पिकअप और गंतव्य',
    'locations.heading': 'पिकअप और गंतव्य',
    'locations.pickupLabel': 'पिकअप स्थान',
    'locations.destinationLabel': 'गंतव्य',
    'locations.useCurrent': 'वर्तमान स्थान चुनें',
    'action.useCurrentLocation': 'वर्तमान स्थान चुनें',
    'locations.pinOnMap': 'नक्शे पर पिन लगाएं',
    'action.pinOnMap': 'नक्शे पर पिन लगाएं',
    'locations.swap': 'पिकअप और ड्रॉप बदलें',
    'locations.clear': 'स्थान हटाएं',
    'locations.recent': 'हाल के स्थान',
    'locations.confirmRoute': 'मार्ग चुनें',
    'locations.gpsDenied': 'लोकेशन अनुमति बंद है। स्थान खोजें या नक्शे पर पिन लगाएं।',

    // Screen 4 — Route & Vehicle Selection
    'screen.vehicle.title': 'वाहन प्रकार चुनें',
    'vehicle.heading': 'वाहन प्रकार चुनें',
    'vehicle.auto': 'ऑटो-रिक्शा',
    'vehicle.autoDesc': 'पुणे एवं पिंपरी-चिंचवड आरटीओ मीटर दर',
    'vehicle.cab': 'कैब',
    'vehicle.cabDesc': 'ऐप बुकिंग किराया तुलना',
    'vehicle.viewExpectedFare': 'अपेक्षित किराया देखें',
    'action.viewExpectedFare': 'अपेक्षित किराया देखें',
    'route.distance': 'अनुमानित दूरी',
    'route.duration': 'अनुमानित समय',

    // Screen 5 — Expected Fare
    'screen.expected.title': 'अपेक्षित किराया',
    'expected.heading': 'अपेक्षित किराया',
    'expected.tariffSource': 'पुणे एवं पिंपरी-चिंचवड आरटीओ अधिसूचना',
    'expected.effectiveDate': '1 सितंबर 2026 से लागू',
    'expected.viewBreakdown': 'किराया विवरण देखें',
    'expected.baseFare': 'मूल किराया',
    'expected.extraDistance': 'अतिरिक्त दूरी शुल्क',
    'expected.nightSurcharge': 'रात्रि अधिभार',
    'expected.luggageCharges': 'सामान शुल्क',
    'expected.detourNote': 'ट्रैफिक मोड़ के लिए वैकल्पिक +10% मार्ग छूट (व्यावहारिक मार्गदर्शन, नियम नहीं)।',
    'expected.cabAwaitingQuote': 'तुलना करने के लिए अपने कैब ऐप में दिखाया गया किराया दर्ज करें।',
    'expected.checkActualFare': 'मेरा वास्तविक किराया जांचें',
    'action.checkActualFare': 'मेरा वास्तविक किराया जांचें',
    'expected.editJourney': 'यात्रा संपादित करें',
    'action.editJourney': 'यात्रा संपादित करें',

    // Screen 6 — Fare Verification
    'screen.verify.title': 'किराया सत्यापन',
    'verify.heading': 'किराया सत्यापन',
    'verify.amountDemanded': 'ड्राइवर द्वारा मांगी गई राशि',
    'verify.meterReading': 'मीटर रीडिंग',
    'verify.scanMeter': 'मीटर फोटो स्कैन या अपलोड करें',
    'verify.scanPlate': 'वाहन नंबर स्कैन या दर्ज करें',
    'verify.additionalCharges': 'अतिरिक्त शुल्क',
    'verify.cabScreenshot': 'बुकिंग किराया स्क्रीनशॉट स्कैन करें',
    'verify.confirmExtracted': 'निकाले गए मान की पुष्टि या संपादन करें',
    'verify.confidence.high': 'उच्च',
    'verify.confidence.medium': 'मध्यम',
    'verify.confidence.low': 'कम',
    'verify.submit': 'किराया सत्यापित करें',
    'action.verifyFare': 'किराया सत्यापित करें',

    // Screen 7 — AI Investigation Result & 6 Non-Accusatory Outcomes
    'screen.result.title': 'किराया समीक्षा सारांश',
    'result.heading': 'किराया समीक्षा सारांश',
    'outcome.consistent': 'किराया निर्धारित दर के अनुरूप प्रतीत होता है',
    'outcome.additional_info_required': 'अतिरिक्त जानकारी आवश्यक है',
    'outcome.recalibration_issue': 'संभावित मीटर रीकैलिब्रेशन अंतर',
    'outcome.exceeds_meter': 'मांगी गई राशि मीटर रीडिंग से अधिक है',
    'outcome.fare_discrepancy': 'संभावित किराया अंतर',
    'outcome.insufficient_evidence': 'पर्याप्त विवरण उपलब्ध नहीं है',
    'result.expectedFare': 'अपेक्षित किराया',
    'result.meterReading': 'मीटर रीडिंग',
    'result.amountDemanded': 'मांगी गई राशि',
    'result.difference': 'किराया अंतर',
    'result.explanation': 'स्पष्टीकरण',
    'result.evidenceUsed': 'प्रयुक्त विवरण',
    'result.missingInfo': 'अधूरी जानकारी',
    'result.recommendedAction': 'सुझाया गया अगला कदम',
    'result.askAi': 'MeterCheck AI से पूछें',
    'action.askAi': 'MeterCheck AI से पूछें',
    'result.prepareComplaint': 'शिकायत तैयार करें',
    'action.prepareComplaint': 'शिकायत तैयार करें',
    'result.saveJourney': 'यात्रा सहेजें',
    'action.saveJourney': 'यात्रा सहेजें',
    'result.journeySaved': 'यात्रा सहेजी गई',

    // Screen 8 — RTO Complaint
    'screen.complaint.title': 'आरटीओ शिकायत',
    'complaint.draftStatus': 'प्रारूप तैयार — अभी भेजा नहीं गया है',
    'complaint.copyText': 'पाठ कॉपी करें',
    'action.copyText': 'पाठ कॉपी करें',
    'complaint.openWhatsapp': 'व्हाट्सऐप में खोलें (पुणे आरटीओ)',
    'action.openWhatsapp': 'व्हाट्सऐप में खोलें (पुणे आरटीओ)',
    'complaint.shareCard': 'प्रमाण कार्ड साझा करें',
    'action.shareEvidenceCard': 'प्रमाण कार्ड साझा करें',

    // Activity & Profile
    'activity.heading': 'गतिविधि',
    'activity.savedJourneys': 'सहेजी गई यात्राएं',
    'activity.preparedComplaints': 'तैयार शिकायतें',
    'activity.empty': 'अभी तक कोई यात्रा सहेजी नहीं गई है।',
    'activity.clearHistory': 'इतिहास साफ़ करें',
    'activity.delete': 'हटाएं',
    'profile.heading': 'प्रोफ़ाइल',
    'profile.displayName': 'प्रदर्शित नाम',
    'profile.preferredLanguage': 'पसंदीदा भाषा',
    'profile.historyOptIn': 'अनुरोध करने पर यात्रा इतिहास सहेजें',
    'profile.historyOptInHint': 'यात्राएं केवल तभी सहेजी जाती हैं जब आप स्वयं चुनते हैं।',
    'profile.tariffReference': 'पुणे आरटीओ 1 सितंबर 2026 टैरिफ कार्ड',

    // Voice Mode Overlay & All 10 Voice States
    'voice.overlayTitle': 'वॉइस सहायक',
    'voice.state.idle': 'तैयार',
    'voice.state.requesting_permission': 'माइक्रोफ़ोन अनुमति मांगी जा रही है',
    'voice.state.connecting': 'कनेक्ट हो रहा है',
    'voice.state.listening': 'सुन रहा है',
    'voice.state.processing': 'समझ रहा है',
    'voice.state.speaking': 'बोल रहा है',
    'voice.state.waiting_confirmation': 'पुष्टि की प्रतीक्षा है',
    'voice.state.reconnecting': 'पुनः कनेक्ट हो रहा है',
    'voice.state.error': 'त्रुटि',
    'voice.state.ended': 'समाप्त',
    'voice.mute': 'म्यूट करें',
    'voice.unmute': 'अनम्यूट करें',
    'voice.stop': 'रोकें',
    'voice.close': 'बंद करें',
    'voice.retry': 'पुनः प्रयास करें',
    'voice.switchToText': 'लिखकर बताएं',
    'voice.confirmDetails': 'यात्रा विवरण की पुष्टि करें',
    'voice.sendText': 'भेजें',
    'voice.promptHint':
      'माइक्रोफ़ोन पर टैप करें और अपना मार्ग या ड्राइवर द्वारा मांगा गया किराया हिंदी, मराठी या अंग्रेज़ी में बताएं।',
    'voice.detectedDetails': 'पहचाना गया यात्रा विवरण',
    'voice.startListening': 'बोलने के लिए टैप करें',
    'voice.textPlaceholder': 'जैसे स्वारगेट से कोथरूड ऑटो 180 मांग रहा है',
    'chat.placeholder': 'नियम पूछें या यात्रा विवरण बदलें...',
    'common.done': 'पूर्ण',
    'common.offline': 'ऑफ़लाइन',
    'common.edit': 'बदलें',
    'common.now': 'अभी',
    'common.remove': 'हटाएं',
    'common.send': 'भेजें',
    'common.undo': 'वापस करें',
    'common.cancel': 'रद्द करें',
    'common.confirm': 'पुष्टि करें',
    'home.activeJourney': 'वर्तमान यात्रा',
    'home.resume': 'जारी रखें',
    'locations.pinPickup': 'पिकअप पिन',
    'locations.pinDestination': 'गंतव्य पिन',
    'locations.pickupPlaceholder': 'पिकअप स्थान दर्ज करें',
    'locations.destinationPlaceholder': 'गंतव्य स्थान दर्ज करें',
    'locations.suggestionsHeading': 'पुणे और पिंपरी-चिंचवड स्थान',
    'rv.manualDistanceLabel': 'सड़क दूरी दर्ज करें (किमी)',
    'ef.tripConditions': 'यात्रा की शर्तें',
    'ef.rideTime': 'यात्रा का समय',
    'ef.municipalZone': 'नगर निगम क्षेत्र',
    'ef.zoneInside': 'शहर के भीतर',
    'ef.zoneOutside': 'सीमा के बाहर',
    'ef.luggage': 'बड़ा सामान',
    'ef.luggageHint': '60×40 सेमी+ (₹3 प्रति बैग)',
    'ef.cabUpfrontLabel': 'ऐप में दिखाया गया बुकिंग किराया (₹)',
    'ef.cabUpfrontPlaceholder': 'बुकिंग ऐप में दिखाया गया किराया दर्ज करें',
    'verify.subtitle':
      'ड्राइवर द्वारा मांगी गई राशि दर्ज करें। मीटर और नंबर प्लेट की फोटो वैकल्पिक हैं।',
    'verify.meterPlaceholder': 'दिखाया गया मीटर किराया',
    'verify.cabBookedLabel': 'ऐप में दिखाया गया बुकिंग किराया (₹)',
    'verify.cabAcExtra': 'ड्राइवर ने AC के लिए अतिरिक्त नकद मांगा',
    'verify.plateLabel': 'वाहन नंबर प्लेट',
    'verify.extraChargesPlaceholder': '0 (टोल या पार्किंग)',
    'complaint.title': 'पुणे आरटीओ शिकायत प्रारूप',
    'complaint.subtitle':
      'व्हाट्सऐप खोलने से पहले नीचे दिए गए विवरण की समीक्षा या संपादन करें। MeterCheck कभी भी स्वतः शिकायत नहीं भेजता।',
    'complaint.messageLabel': 'संपादन योग्य शिकायत संदेश',
    'complaint.resetDraft': 'मूल प्रारूप वापस लाएं',
    'activity.optInNote':
      'यात्रा इतिहास डिफ़ॉल्ट रूप से बंद है। प्रोफ़ाइल में सहेजना सक्षम करें या परिणाम पर यात्रा सहेजें चुनें।',
    'activity.emptyTitle': 'अभी तक कोई सहेजी गई यात्रा नहीं है',
    'activity.emptySub':
      'आपके द्वारा सहेजी गई सत्यापित यात्राएं और तैयार आरटीओ शिकायत प्रारूप यहां दिखेंगे।',
    'activity.startCheck': 'किराया जांचें',
    'profile.saveBtn': 'प्राथमिकताएं सहेजें',
    'profile.installApp': 'होम स्क्रीन पर MeterCheck इंस्टॉल करें',
    'landing.nav.about': 'परिचय',
    'landing.nav.build': 'कैसे बना है',
    'landing.nav.features': 'मुख्य सुविधाएं',
    'landing.nav.faq': 'सामान्य प्रश्न',
    'landing.nav.openApp': 'ऐप खोलें →',
    'landing.hero.eyebrow': '●　पुणे　 /　 पिंपरी-चिंचवड',
    'landing.hero.titleLine1': 'अपना सही किराया जानें।',
    'landing.hero.titleLine2': 'बेफ़िक्र सफ़र करें।',
    'landing.hero.subtitle': 'भुगतान करने से पहले पुणे और पिंपरी-चिंचवड में ऑटो और कैब का सही किराया जांचें।',
    'landing.hero.ctaStart': 'मेरा किराया जांचें →',
    'landing.hero.ctaVoice': 'आवाज़ से पूछें',
    'landing.hero.ctaDemo': 'डेमो यात्रा देखें →',
    'landing.about.eyebrow': '01　 /　 परिचय',
    'landing.about.titleLine1': 'पुणे के लिए बना।',
    'landing.about.titleLine2': 'यात्रियों के साथ खड़ा।',
    'landing.about.p1': 'सफ़र के अंत में जब किराया अचानक बढ़ जाए, तो MeterCheck आपको सटीक अंतर दिखाता है और ड्राइवर से शांति से बात करने में मदद करता है।',
    'landing.about.quote': '“मीटर में ₹120 दिख रहा है, लेकिन ड्राइवर ₹150 मांग रहा है।”',
    'landing.about.p2': 'यह ₹30 अतिरिक्त है। पूछें कि यह शुल्क किस बात का है और रसीद मांगें।',
    'landing.about.ctaSpeak': 'बोलकर पूछें →',
    'landing.build.eyebrow': '02　 /　 तकनीक',
    'landing.build.title': 'रूट से रसीद तक।',
    'landing.build.s1Title': 'Google Maps',
    'landing.build.s1Desc': 'Routes और Places आपके स्टॉप ढूंढते हैं और सड़क की सटीक दूरी निकालते हैं।',
    'landing.build.s2Title': 'किराया कैलकुलेटर',
    'landing.build.s2Desc': 'पुणे आरटीओ नियमों के अनुसार दूरी, रात के समय और सामान की गणना होती है। कैब के लिए ऐप बुकिंग किराये से तुलना होती है।',
    'landing.build.s3Title': 'Google Gemini',
    'landing.build.s3Desc': 'Gemini मीटर की फोटो पढ़ता है, आपके बोले गए सवाल समझता है और आपकी भाषा में हिसाब समझाता है।',
    'landing.build.s4Title': 'Cloud Run और Firestore',
    'landing.build.s4Desc': 'यह ऐप मुंबई सर्वर पर चलता है। आप चाहें तो यात्रा इतिहास सहेज सकते हैं और कभी भी मिटा सकते हैं।',
    'landing.features.eyebrow': '03　 /　 मुख्य सुविधाएं',
    'landing.features.title': 'आप क्या कर सकते हैं।',
    'landing.features.f1Title': 'यात्रा चुनें',
    'landing.features.f1Desc': 'दो स्थान चुनें और नक्शे पर अपना मार्ग देखें।',
    'landing.features.f2Title': 'किराया जांचें',
    'landing.features.f2Desc': 'मांगी गई राशि की तुलना मीटर रीडिंग या ऐप किराये से करें।',
    'landing.features.f3Title': 'बोलें या सुनें',
    'landing.features.f3Desc': 'हिंदी, मराठी या अंग्रेज़ी में पूछें और आवाज़ में जवाब सुनें।',
    'landing.features.f4Title': 'फोटो स्कैन करें',
    'landing.features.f4Desc': 'ऑटो मीटर या नंबर प्लेट की फोटो लें और रीडिंग जांचें।',
    'landing.features.f5Title': 'शिकायत तैयार करें',
    'landing.features.f5Desc': 'तैयार आरटीओ व्हाट्सऐप प्रारूप जांचें और तय करें कि भेजना है या नहीं।',
    'landing.features.ctaPlan': 'यात्रा जांचें →',
    'landing.faq.eyebrow': '04　 /　 सामान्य प्रश्न',
    'landing.faq.title': 'अक्सर पूछे जाने वाले सवाल',
    'landing.faq.q1': 'अगर मेरे ऐप में ₹120 दिख रहा है और ड्राइवर ₹150 मांगे तो क्या करें?',
    'landing.faq.a1': 'यह ₹30 अतिरिक्त है। टोल या पार्किंग की रसीद जांचें। यदि कारण स्पष्ट न हो, तो बुकिंग ऐप सपोर्ट से संपर्क करें।',
    'landing.faq.q2': 'वॉइस मोड का उपयोग कैसे करें?',
    'landing.faq.a2': 'आवाज़ से पूछें चुनें, माइक्रोफ़ोन पर टैप करें और बोलें: “स्वारगेट से कोथरूड ऑटो ड्राइवर 180 रुपये मांग रहा है।” आप टाइप भी कर सकते हैं।',
    'landing.faq.q3': 'क्या दिखाया गया अनुमान ही अंतिम बिल है?',
    'landing.faq.a3': 'नहीं। मार्ग, समय और सामान से किराया बदल सकता है। हमेशा मीटर या अंतिम बुकिंग बिल जांचें।',
    'landing.faq.q4': 'क्या मुझे Gmail खाते की आवश्यकता है?',
    'landing.faq.a4': 'नहीं। ऐप को वैयक्तिक बनाने के लिए केवल अपना नाम दर्ज करें। यात्रा इतिहास सहेजना वैकल्पिक है।',
    'landing.faq.q5': 'क्या मैं अपने फ़ोन पर MeterCheck इंस्टॉल कर सकता हूं?',
    'landing.faq.a5': 'फ़ोन पर ऐप खोलें। Chrome में Install app या Add to Home screen चुनें। Safari में Share के बाद Add to Home Screen चुनें।',
    'landing.faq.openPwa': 'मोबाइल ऐप खोलें →',
    'landing.footer.builtBy': 'सोलो डेवलपर द्वारा निर्मित:',
    'landing.footer.backToTop': 'ऊपर जाएं ↑',
  }),
});

/**
 * Normalize a language code into one of `'en' | 'mr' | 'hi'`.
 * @param {unknown} lang
 * @returns {'en' | 'mr' | 'hi'}
 */
export function normalizeLanguage(lang) {
  const cleaned = String(lang ?? '')
    .trim()
    .toLowerCase()
    .split('-')[0];
  if (SUPPORTED_UI_LANGUAGES.includes(cleaned)) {
    return /** @type {'en' | 'mr' | 'hi'} */ (cleaned);
  }
  return 'en';
}

/**
 * Look up a localized UI string by language and key.
 * Falls back to English (`en`) and then to `fallback`.
 *
 * @param {string} lang
 * @param {string} key
 * @param {string} [fallback='']
 * @returns {string}
 */
export function t(lang, key, fallback = '') {
  const normalized = normalizeLanguage(lang);
  const dict = UI_STRINGS[normalized] || UI_STRINGS.en;
  if (Object.prototype.hasOwnProperty.call(dict, key) && typeof dict[key] === 'string') {
    return dict[key];
  }
  if (
    Object.prototype.hasOwnProperty.call(UI_STRINGS.en, key) &&
    typeof UI_STRINGS.en[key] === 'string'
  ) {
    return UI_STRINGS.en[key];
  }
  return fallback;
}

/**
 * Update an element's visible text while preserving child icons or required-field badges.
 * @param {Element} el
 * @param {string} text
 */
function setElementLocalizedText(el, text) {
  if (!el) return;

  if (typeof el.querySelector === 'function') {
    const explicitTarget = el.querySelector('[data-i18n-target]');
    if (explicitTarget) {
      explicitTarget.textContent = text;
      return;
    }
  }

  const hasChildElements =
    el.children && typeof el.children.length === 'number' && el.children.length > 0;

  if (!hasChildElements) {
    el.textContent = text;
    return;
  }

  // Preserve child SVG icons / required `*` spans by updating the primary non-whitespace text node
  if (el.childNodes && el.childNodes.length > 0) {
    for (const node of el.childNodes) {
      if (node.nodeType === 3 && String(node.nodeValue || '').trim().length > 0) {
        const leadingSpace = /^\s/.test(node.nodeValue) ? ' ' : '';
        const trailingSpace = /\s$/.test(node.nodeValue) ? ' ' : '';
        node.nodeValue = `${leadingSpace}${text}${trailingSpace}`;
        return;
      }
    }
  }

  el.textContent = text;
}

/**
 * Apply UI translations across DOM elements tagged with `[data-i18n]` and `[data-i18n-placeholder]`.
 *
 * @param {string} lang
 * @param {Document | Element | null} [root]
 * @returns {'en' | 'mr' | 'hi'}
 */
export function applyTranslationsToDom(
  lang,
  root = typeof document !== 'undefined' ? document : null,
) {
  const normalized = normalizeLanguage(lang);

  if (typeof document !== 'undefined' && document?.documentElement) {
    document.documentElement.lang = normalized;
  }
  if (root && 'documentElement' in root && root.documentElement) {
    root.documentElement.lang = normalized;
  }

  if (!root || typeof root.querySelectorAll !== 'function') {
    return normalized;
  }

  const textNodes = root.querySelectorAll('[data-i18n]');
  for (const el of textNodes) {
    const key = el.getAttribute?.('data-i18n') || el.dataset?.i18n;
    if (!key) continue;
    const translated = t(normalized, key, '');
    if (translated) {
      setElementLocalizedText(el, translated);
    }
  }

  const placeholderNodes = root.querySelectorAll('[data-i18n-placeholder]');
  for (const el of placeholderNodes) {
    const key = el.getAttribute?.('data-i18n-placeholder') || el.dataset?.i18nPlaceholder;
    if (!key) continue;
    const translated = t(normalized, key, '');
    if (translated) {
      if (typeof el.setAttribute === 'function') {
        el.setAttribute('placeholder', translated);
      }
      if ('placeholder' in el) {
        el.placeholder = translated;
      }
    }
  }

  const ariaNodes = root.querySelectorAll('[data-i18n-aria-label]');
  for (const el of ariaNodes) {
    const key = el.getAttribute?.('data-i18n-aria-label') || el.dataset?.i18nAriaLabel;
    if (!key) continue;
    const translated = t(normalized, key, '');
    if (translated && typeof el.setAttribute === 'function') {
      el.setAttribute('aria-label', translated);
    }
  }

  return normalized;
}

export const applyTranslations = applyTranslationsToDom;

/**
 * Return a localized time-aware greeting (`greeting.morning` / `afternoon` / `evening`),
 * appending `, <displayName>` ONLY when a non-empty user-provided name is given.
 *
 * @param {string} lang
 * @param {Date | number | string} [now=new Date()]
 * @param {string} [displayName='']
 * @returns {string}
 */
export function getTimeAwareGreeting(lang, now = new Date(), displayName = '') {
  const dateObj = now instanceof Date ? now : new Date(now);
  const hour = Number.isNaN(dateObj.getTime()) ? 10 : dateObj.getHours();
  const slotKey =
    hour >= 5 && hour < 12
      ? 'greeting.morning'
      : hour >= 12 && hour < 17
        ? 'greeting.afternoon'
        : 'greeting.evening';
  const base = t(lang, slotKey, 'Hello');
  const cleanName = String(displayName || '').trim();
  return cleanName ? `${base}, ${cleanName}` : base;
}

function formatLocalizedDateTime(rideDateTime, bcp47, placeholder) {
  if (!rideDateTime) return placeholder;
  const parsed = rideDateTime instanceof Date ? rideDateTime : new Date(rideDateTime);
  if (Number.isNaN(parsed.getTime())) {
    return String(rideDateTime);
  }
  try {
    return parsed.toLocaleString(bcp47, {
      dateStyle: 'medium',
      timeStyle: 'short',
    });
  } catch {
    return parsed.toISOString();
  }
}

function resolveVerdictLabel(verdictCode, fallbackLabel, lang) {
  if (verdictCode === 'within_tariff') return t(lang, 'withinTariff', fallbackLabel || 'Within tariff');
  if (verdictCode === 'above_tariff') return t(lang, 'aboveTariff', fallbackLabel || 'Above tariff');
  if (verdictCode === 'overcharge') return t(lang, 'overcharge', fallbackLabel || 'Overcharge');
  return fallbackLabel || String(verdictCode || 'Dispute');
}

/**
 * Build a complete, localized Pune RTO WhatsApp complaint message (`en`, `mr`, or `hi`)
 * and `wa.me/918275330101` deep-link using strictly deterministic numbers from `evaluation`.
 *
 * @param {object} params
 * @param {object} params.evaluation
 * @param {'auto' | 'cab' | string} [params.mode='auto']
 * @param {'en' | 'mr' | 'hi' | string} [params.language='en']
 * @param {string} [params.vehicleNumber='']
 * @param {string} [params.route='']
 * @param {string | Date} [params.rideDateTime='']
 * @param {string} [params.passengerName='']
 * @param {string} [params.passengerMobile='']
 * @param {object} [config]
 * @returns {{ message: string, whatsappUrl: string }}
 */
export function buildMultilingualComplaint(
  {
    evaluation,
    mode = 'auto',
    language = 'en',
    vehicleNumber = '',
    route = '',
    rideDateTime = '',
    passengerName = '',
    passengerMobile = '',
  },
  config = DEFAULT_RTO_CONFIG,
) {
  if (!evaluation || typeof evaluation !== 'object') {
    throw new TypeError('buildMultilingualComplaint requires a deterministic evaluation object.');
  }

  const lang = normalizeLanguage(language);
  const bcp47 = BCP47_MAP[lang];
  const isCab = mode === 'cab';

  const tariffFare = Number(
    evaluation.tariffFare ?? evaluation.upfrontAppFare ?? evaluation.referenceFare ?? 0,
  );
  const fairLimit = Number(evaluation.fairLimit ?? tariffFare);
  const asked = Number(evaluation.asked ?? evaluation.demandedAmount ?? 0);
  const distanceKm =
    evaluation.distanceKm !== undefined && evaluation.distanceKm !== null
      ? Number(evaluation.distanceKm)
      : null;
  const bags = Number(evaluation.bags ?? 0);
  const nightFactor = Number(evaluation.nightFactor ?? 1);
  const overFairLimit = Number(evaluation.overFairLimit ?? Math.max(0, asked - fairLimit));
  const overTariff = Number(evaluation.overTariff ?? asked - tariffFare);
  const meterInfo = evaluation.meter || { provided: false, meter: null, calibrated: null, flags: [] };
  const verdictText = resolveVerdictLabel(evaluation.verdictCode, evaluation.verdictLabel, lang);

  let lines;

  if (lang === 'mr') {
    const cleanVehicle = String(vehicleNumber || '').trim() || '[वाहन क्र., उदा. MH-12-XX-XXXX]';
    const cleanRoute = String(route || '').trim() || '[पिकअप ते ड्रॉप ठिकाण]';
    const cleanName = String(passengerName || '').trim() || '[तुमचे नाव]';
    const cleanMobile = String(passengerMobile || '').trim() || '[तुमचा मोबाईल क्रमांक]';
    const formattedTime = formatLocalizedDateTime(rideDateTime, bcp47, '[तारीख आणि वेळ]');
    const zoneLabel =
      evaluation.zone === 'rural' ? 'मनपा हद्दीबाहेर (ग्रामीण)' : 'पुणे / पिंपरी-चिंचवड शहरांतर्गत';
    const nightNote =
      nightFactor > 1 ? ` (${Math.round((nightFactor - 1) * 100)}% रात्रीचा अधिभार लागू)` : '';

    const meterLine = meterInfo.provided
      ? `₹${meterInfo.meter} (${
          meterInfo.calibrated
            ? meterInfo.flags?.length
              ? meterInfo.flags.map((f) => f.label).join('; ')
              : 'कॅलिब्रेटेड मीटर'
            : 'मीटर बहुधा जुने/अनकॅलिब्रेटेड आहे — २८ फेब्रुवारी २०२७ पर्यंत अधिकृत दरपत्रक लागू'
        })`
      : 'नोंदवलेले नाही';

    const diffText =
      overFairLimit > 0
        ? `₹${overFairLimit} योग्य मर्यादेपेक्षा जास्त (अधिकृत दरापेक्षा ₹${overTariff} जास्त)`
        : overTariff > 0
          ? `अधिकृत दरापेक्षा ₹${overTariff} जास्त (१०% मार्ग सवलतीच्या आत)`
          : '₹0 (अधिकृत दराच्या आत)';

    lines = [
      isCab
        ? 'पुणे आरटीओ कॅब / टॅक्सी भाडे तक्रार'
        : 'पुणे आरटीओ ऑटो-रिक्षा जादा भाडे तक्रार',
      '',
      `प्रवाशाचे नाव: ${cleanName}`,
      `मोबाईल: ${cleanMobile}`,
      `वाहन क्रमांक: ${cleanVehicle}`,
      `मार्ग: ${cleanRoute}`,
      `तारीख व वेळ: ${formattedTime}`,
      ...(distanceKm !== null ? [`अंतर: ${distanceKm} km | क्षेत्र: ${zoneLabel}${nightNote}`] : []),
      ...(!isCab ? [`मोठ्या बॅगा (६०×४० सेमी+): ${bags}`] : []),
      isCab
        ? `बुकिंग / संदर्भ भाडे: ₹${tariffFare} (योग्य मर्यादा: ₹${fairLimit})`
        : `अधिकृत आरटीओ भाडे (१ सप्टेंबर २०२६): ₹${tariffFare} (१०% मार्ग सवलतीसह ₹${fairLimit} पर्यंत योग्य)`,
      `चालकाने मागितलेले भाडे: ₹${asked}`,
      ...(!isCab ? [`मीटर रीडिंग: ${meterLine}`] : []),
      `फरक: ${diffText}`,
      '',
      isCab
        ? `तपशील: कॅब चालकाने ₹${tariffFare} बुकिंग भाडे असताना ₹${asked} ची मागणी केली (${verdictText}). कृपया पुणे आरटीओ नियमांनुसार योग्य कारवाई करावी.`
        : `तपशील: ${distanceKm !== null ? `${distanceKm} km प्रवासासाठी ` : ''}अधिकृत पुणे आरटीओ भाडे ₹${tariffFare} असताना रिक्षा चालकाने ₹${asked} मागितले (${verdictText}). कृपया पुणे आरटीओ नियमांनुसार कारवाई करावी.`,
      '',
      '[कृपया पाठवण्यापूर्वी वाहनाच्या नंबर प्लेटचा फोटो सोबत जोडावा.]',
    ];
  } else if (lang === 'hi') {
    const cleanVehicle = String(vehicleNumber || '').trim() || '[वाहन नं., जैसे MH-12-XX-XXXX]';
    const cleanRoute = String(route || '').trim() || '[पिकअप से ड्रॉप स्थान]';
    const cleanName = String(passengerName || '').trim() || '[आपका नाम]';
    const cleanMobile = String(passengerMobile || '').trim() || '[आपका मोबाइल नंबर]';
    const formattedTime = formatLocalizedDateTime(rideDateTime, bcp47, '[तारीख और समय]');
    const zoneLabel =
      evaluation.zone === 'rural' ? 'नगर निगम सीमा के बाहर' : 'पुणे / पिंपरी-चिंचवड शहर सीमा के भीतर';
    const nightNote =
      nightFactor > 1 ? ` (${Math.round((nightFactor - 1) * 100)}% रात्रि अधिभार लागू)` : '';

    const meterLine = meterInfo.provided
      ? `₹${meterInfo.meter} (${
          meterInfo.calibrated
            ? meterInfo.flags?.length
              ? meterInfo.flags.map((f) => f.label).join('; ')
              : 'कैलिब्रेटेड मीटर'
            : 'मीटर संभवतः रीकैलिब्रेट नहीं है — 28 फ़रवरी 2027 तक अस्थायी टैरिफ कार्ड मान्य'
        })`
      : 'दर्ज नहीं किया गया';

    const diffText =
      overFairLimit > 0
        ? `उचित सीमा से ₹${overFairLimit} अधिक (आधिकारिक दर से ₹${overTariff} अधिक)`
        : overTariff > 0
          ? `आधिकारिक दर से ₹${overTariff} अधिक (10% मार्ग छूट के भीतर)`
          : '₹0 (निर्धारित दर के भीतर)';

    lines = [
      isCab
        ? 'पुणे आरटीओ कैब / टैक्सी किराया शिकायत'
        : 'पुणे आरटीओ ऑटो-रिक्शा अधिक किराया शिकायत',
      '',
      `यात्री का नाम: ${cleanName}`,
      `मोबाइल: ${cleanMobile}`,
      `वाहन नंबर: ${cleanVehicle}`,
      `मार्ग: ${cleanRoute}`,
      `तारीख व समय: ${formattedTime}`,
      ...(distanceKm !== null ? [`दूरी: ${distanceKm} km | क्षेत्र: ${zoneLabel}${nightNote}`] : []),
      ...(!isCab ? [`बड़े बैग (60×40 सेमी+): ${bags}`] : []),
      isCab
        ? `ऐप बुकिंग / संदर्भ किराया: ₹${tariffFare} (उचित सीमा: ₹${fairLimit})`
        : `आरटीओ टैरिफ किराया (1 सितंबर 2026): ₹${tariffFare} (10% मार्ग छूट सहित ₹${fairLimit} तक उचित)`,
      `मांगा गया किराया: ₹${asked}`,
      ...(!isCab ? [`मीटर रीडिंग: ${meterLine}`] : []),
      `अंतर: ${diffText}`,
      '',
      isCab
        ? `विवरण: कैब चालक ने ₹${tariffFare} बुकिंग किराया होने पर भी ₹${asked} की मांग की (${verdictText})। कृपया पुणे आरटीओ नियमों के तहत कार्रवाई करें।`
        : `विवरण: ${distanceKm !== null ? `${distanceKm} km यात्रा के लिए ` : ''}आधिकारिक पुणे आरटीओ किराया ₹${tariffFare} होने पर ऑटो चालक ने ₹${asked} मांगे (${verdictText})। कृपया पुणे आरटीओ नियमों के अंतर्गत कार्रवाई करें।`,
      '',
      '[कृपया भेजने से पहले वाहन की नंबर प्लेट की फोटो संलग्न करें।]',
    ];
  } else {
    const cleanVehicle = String(vehicleNumber || '').trim() || '[Vehicle No., e.g. MH-12-XX-XXXX]';
    const cleanRoute = String(route || '').trim() || '[Pickup to Drop location]';
    const cleanName = String(passengerName || '').trim() || '[Your Name]';
    const cleanMobile = String(passengerMobile || '').trim() || '[Your Mobile Number]';
    const formattedTime = formatLocalizedDateTime(rideDateTime, bcp47, '[Date & time]');
    const zoneLabel =
      evaluation.zone === 'rural' ? 'Outside municipal limits' : 'Inside Pune/PCMC city limits';
    const nightNote =
      nightFactor > 1 ? ` (${Math.round((nightFactor - 1) * 100)}% night surcharge applied)` : '';

    const meterLine = meterInfo.provided
      ? `₹${meterInfo.meter} (${
          meterInfo.calibrated
            ? meterInfo.flags?.length
              ? meterInfo.flags.map((f) => f.label).join('; ')
              : 'Calibrated'
            : 'Likely unrecalibrated meter — temporary tariff card applies until 28 Feb 2027'
        })`
      : 'Not recorded';

    const diffText =
      overFairLimit > 0
        ? `₹${overFairLimit} above fair limit (₹${overTariff} above base RTO tariff)`
        : overTariff > 0
          ? `₹${overTariff} above base RTO tariff (within 10% route margin)`
          : '₹0 (within tariff)';

    lines = [
      isCab ? 'Pune RTO Cab / Taxi Fare Dispute Complaint' : 'Pune RTO Auto-Rickshaw Overcharge Complaint',
      '',
      `Name: ${cleanName}`,
      `Mobile: ${cleanMobile}`,
      `Vehicle Number: ${cleanVehicle}`,
      `Route: ${cleanRoute}`,
      `Date & Time: ${formattedTime}`,
      ...(distanceKm !== null ? [`Distance: ${distanceKm} km | Zone: ${zoneLabel}${nightNote}`] : []),
      ...(!isCab ? [`Large Bags (60×40 cm+): ${bags}`] : []),
      isCab
        ? `Booked / Reference Fare: ₹${tariffFare} (Fair up to ₹${fairLimit})`
        : `RTO Tariff Fare (1 Sep 2026): ₹${tariffFare} (Fair up to ₹${fairLimit} with 10% route allowance)`,
      `Amount Demanded: ₹${asked}`,
      ...(!isCab ? [`Meter Reading: ${meterLine}`] : []),
      `Difference: ${diffText}`,
      '',
      isCab
        ? `Description: Cab driver demanded ₹${asked} against the ₹${tariffFare} booked fare (verdict: ${verdictText}). Requesting review under Pune RTO passenger rules.`
        : `Description: Auto driver demanded ₹${asked} for a ${distanceKm !== null ? `${distanceKm} km ` : ''}trip where the official Pune RTO tariff is ₹${tariffFare} (verdict: ${verdictText}). Requesting action under Pune RTO rules.`,
      '',
      '[Please attach a photo of the vehicle showing its number plate before sending.]',
    ];
  }

  const message = lines.join('\n');
  const whatsappNumber = config?.rto?.whatsappNumber || '918275330101';
  const whatsappUrl = `https://wa.me/${whatsappNumber}?text=${encodeURIComponent(message)}`;

  return { message, whatsappUrl };
}
