/**
 * @file public/js/voice-client.js
 * @description Browser ESM voice controller for MeterCheck AI (`en-IN`, `mr-IN`, `hi-IN`).
 *
 * Root-cause architecture:
 * 1. Captures real microphone audio FIRST via `navigator.mediaDevices.getUserMedia` + `MediaRecorder`
 *    so mixed Hinglish / Marathi-English speech is transcribed accurately by Gemini on the server
 *    and never fails on browser `SpeechRecognition` network/language errors.
 * 2. Connects the live `MediaStream` to `AudioContext` + `AnalyserNode` (`fftSize = 64`) to drive
 *    a real 12-bar audio waveform (`onAudioLevel({ rms, bars })`) strictly while capturing, plus
 *    smart silence auto-stop (>= 400 ms speech followed by >= 1600 ms quiet).
 * 3. Optionally runs `SpeechRecognition` in parallel ONLY for non-blocking live interim captions,
 *    completely ignoring browser recognition errors while `MediaRecorder` is active.
 * 4. Plays server-synthesized Gemini TTS WAV (`spokenAudioBase64`) via `Audio` with interruption
 *    support, falling back cleanly to `speechSynthesis` after awaiting `voiceschanged` (up to 400 ms).
 * 5. Guarantees full hardware release (`MediaStreamTrack.stop()`, `AudioContext.close()`, `cancelAnimationFrame`)
 *    across `stopListening()`, `closeSession()`, and `destroy()`.
 */

import { BCP47_MAP, normalizeLanguage } from './i18n.js';

export const VOICE_STATES = Object.freeze({
  IDLE: 'idle',
  REQUESTING_PERMISSION: 'requesting_permission',
  CONNECTING: 'connecting',
  LISTENING: 'listening',
  PROCESSING: 'processing',
  SPEAKING: 'speaking',
  WAITING_CONFIRMATION: 'waiting_confirmation',
  RECONNECTING: 'reconnecting',
  ERROR: 'error',
  ENDED: 'ended',
});

const BAR_COUNT = 12;
const ZERO_BARS = Object.freeze(new Array(BAR_COUNT).fill(0));

const PREFERRED_RECORDER_MIME_TYPES = Object.freeze([
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4',
  'audio/ogg;codecs=opus',
  'audio/ogg',
  'audio/wav',
]);

function getSpeechRecognitionCtor() {
  if (typeof globalThis === 'undefined') return null;
  const win = typeof window !== 'undefined' ? window : globalThis;
  return win.SpeechRecognition || win.webkitSpeechRecognition || null;
}

function getAudioContextCtor() {
  if (typeof globalThis === 'undefined') return null;
  const win = typeof window !== 'undefined' ? window : globalThis;
  return win.AudioContext || win.webkitAudioContext || null;
}

function getAudioElementCtor() {
  if (typeof globalThis === 'undefined') return null;
  const win = typeof window !== 'undefined' ? window : globalThis;
  return typeof win.Audio === 'function' ? win.Audio : null;
}

function hasMediaRecorderSupport() {
  const nav = typeof navigator !== 'undefined' ? navigator : globalThis?.navigator;
  const RecorderCtor =
    typeof MediaRecorder !== 'undefined' ? MediaRecorder : globalThis?.MediaRecorder;
  return Boolean(
    nav?.mediaDevices && typeof nav.mediaDevices.getUserMedia === 'function' && RecorderCtor,
  );
}

function pickRecorderMimeType() {
  const RecorderCtor =
    typeof MediaRecorder !== 'undefined' ? MediaRecorder : globalThis?.MediaRecorder;
  if (!RecorderCtor || typeof RecorderCtor.isTypeSupported !== 'function') {
    return 'audio/webm';
  }
  for (const candidate of PREFERRED_RECORDER_MIME_TYPES) {
    try {
      if (RecorderCtor.isTypeSupported(candidate)) {
        return candidate;
      }
    } catch {
      // Ignore browser MIME probe quirks
    }
  }
  return 'audio/webm';
}

function nowMs() {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

function scheduleFrame(cb) {
  if (typeof globalThis.requestAnimationFrame === 'function') {
    return { type: 'raf', id: globalThis.requestAnimationFrame(cb) };
  }
  return { type: 'timeout', id: setTimeout(cb, 33) };
}

function cancelScheduledFrame(handle) {
  if (!handle) return;
  if (handle.type === 'raf' && typeof globalThis.cancelAnimationFrame === 'function') {
    globalThis.cancelAnimationFrame(handle.id);
  } else {
    clearTimeout(handle.id);
  }
}

/**
 * Convert an audio Blob (or ArrayBuffer-like object) to a pure base64 string without stack overflow.
 * @param {Blob} blob
 * @returns {Promise<string>}
 */
async function blobToBase64(blob) {
  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, offset + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  if (typeof btoa === 'function') {
    return btoa(binary);
  }
  return Buffer.from(bytes).toString('base64');
}

function selectBestVoice(synth, targetBcp47, langCode) {
  if (!synth || typeof synth.getVoices !== 'function') return null;
  const voices = synth.getVoices() || [];
  if (voices.length === 0) return null;

  const lowerBcp47 = targetBcp47.toLowerCase();
  const exact = voices.find((v) => String(v.lang || '').toLowerCase() === lowerBcp47);
  if (exact) return exact;

  const normalizedDash = lowerBcp47.replace('_', '-');
  const dashMatch = voices.find(
    (v) => String(v.lang || '').toLowerCase().replace('_', '-') === normalizedDash,
  );
  if (dashMatch) return dashMatch;

  const prefix = `${langCode.toLowerCase()}`;
  const langMatch = voices.find((v) =>
    String(v.lang || '')
      .toLowerCase()
      .startsWith(prefix),
  );
  if (langMatch) return langMatch;

  // Marathi Devanagari shares script phonetics with Hindi (`hi-IN`) when `mr-IN` OS voice is absent
  if (prefix === 'mr') {
    const hindiFallback = voices.find((v) =>
      String(v.lang || '')
        .toLowerCase()
        .startsWith('hi'),
    );
    if (hindiFallback) return hindiFallback;
  }

  return null;
}

/**
 * Wait up to `timeoutMs` for `speechSynthesis` voices to populate if initially empty.
 * Resolves synchronously when voices are already present.
 */
function ensureVoicesReady(synth, timeoutMs = 400) {
  if (!synth || typeof synth.getVoices !== 'function') {
    return Promise.resolve([]);
  }
  const initial = synth.getVoices() || [];
  if (initial.length > 0) {
    return Promise.resolve(initial);
  }

  return new Promise((resolve) => {
    let settled = false;
    let timer = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      if (typeof synth.removeEventListener === 'function') {
        try {
          synth.removeEventListener('voiceschanged', onVoicesChanged);
        } catch {
          // Ignore listener removal errors
        }
      }
      resolve(synth.getVoices?.() || []);
    };

    const onVoicesChanged = () => {
      const updated = synth.getVoices?.() || [];
      if (updated.length > 0) {
        finish();
      }
    };

    if (typeof synth.addEventListener === 'function') {
      try {
        synth.addEventListener('voiceschanged', onVoicesChanged);
      } catch {
        // Ignore listener registration errors
      }
    }

    timer = setTimeout(finish, timeoutMs);
  });
}

function computeWaveformBarsFromAnalyser(analyser, timeData, freqData) {
  analyser.getByteTimeDomainData(timeData);
  let sumSquares = 0;
  for (let i = 0; i < timeData.length; i += 1) {
    const centered = (timeData[i] - 128) / 128;
    sumSquares += centered * centered;
  }
  const rawRms = Math.sqrt(sumSquares / Math.max(1, timeData.length));
  const rms = Math.min(1, Math.round(rawRms * 3.4 * 1000) / 1000);

  if (rms < 0.012) {
    return { rms: 0, bars: ZERO_BARS.slice() };
  }

  analyser.getByteFrequencyData(freqData);
  const usableBins = Math.max(BAR_COUNT, Math.min(freqData.length, 24));
  const bars = new Array(BAR_COUNT);
  for (let b = 0; b < BAR_COUNT; b += 1) {
    const startIdx = Math.floor((b * usableBins) / BAR_COUNT);
    const endIdx = Math.max(startIdx + 1, Math.floor(((b + 1) * usableBins) / BAR_COUNT));
    let bucketSum = 0;
    for (let k = startIdx; k < endIdx; k += 1) {
      bucketSum += freqData[k] || 0;
    }
    const avgNorm = bucketSum / ((endIdx - startIdx) * 255);
    const blended = Math.min(1, Math.max(0, avgNorm * 0.8 + rms * 0.35));
    bars[b] = Math.round(blended * 1000) / 1000;
  }

  return { rms, bars };
}

function hasConfirmableDetails(data) {
  const js = data?.journeyState;
  const extracted = data?.assistResult?.extractedParams;
  const evaluation = data?.assistResult?.evaluation;
  const expected = data?.assistResult?.expectedFareResult || js?.expectedFareResult;
  return Boolean(
    evaluation ||
      expected?.expectedFare ||
      js?.pickup ||
      js?.destination ||
      js?.distanceKm ||
      js?.amountDemanded !== null && js?.amountDemanded !== undefined ||
      extracted?.origin ||
      extracted?.destination ||
      extracted?.distanceKm ||
      extracted?.asked !== null && extracted?.asked !== undefined,
  );
}

/**
 * Create a browser voice interaction controller for MeterCheck AI.
 *
 * @param {object} [options]
 * @param {() => string} [options.getLanguage]
 * @param {() => string} [options.getMode]
 * @param {() => Record<string, unknown>} [options.getContext]
 * @param {(() => Record<string, unknown> | null) | null} [options.getJourneyState]
 * @param {(state: string, meta?: Record<string, unknown>) => void} [options.onStateChange]
 * @param {(text: string, meta?: { isFinal: boolean, language: string }) => void} [options.onTranscript]
 * @param {(level: { rms: number, bars: number[] }) => void} [options.onAudioLevel]
 * @param {(result: Record<string, any>) => void} [options.onVoiceResult]
 * @param {(err: Error) => void} [options.onError]
 * @param {boolean} [options.autoSpeak=true]
 * @param {boolean} [options.awaitConfirmation=true]
 * @param {string} [options.endpoint='/api/agent/voice-session']
 * @param {typeof fetch} [options.fetchFn]
 * @param {number} [options.maxRecordingMs=20000]
 * @param {number} [options.silenceThreshold=0.055]
 * @param {number} [options.minSpeechDurationMs=400]
 * @param {number} [options.silenceDurationMs=1600]
 * @param {number} [options.maxClientRetries=0]
 */
export function createVoiceController({
  getLanguage = () => 'en',
  getMode = () => 'auto',
  getContext = () => ({}),
  getJourneyState = null,
  onStateChange = () => {},
  onTranscript = () => {},
  onAudioLevel = () => {},
  onVoiceResult = () => {},
  onError = () => {},
  autoSpeak = true,
  ttsEnabled = undefined,
  awaitConfirmation = true,
  endpoint = '/api/agent/voice-session',
  fetchFn = typeof fetch === 'function' ? fetch.bind(globalThis) : null,
  maxRecordingMs = 20_000,
  silenceThreshold = 0.055,
  minSpeechDurationMs = 400,
  silenceDurationMs = 1_600,
  maxClientRetries = 0,
} = {}) {
  let currentState = VOICE_STATES.IDLE;
  let muted = false;
  let activeRecognition = null;
  let companionRecognition = null;
  let activeRecorder = null;
  let activeStream = null;
  let activeAudioCtx = null;
  let activeSourceNode = null;
  let activeAnalyser = null;
  let captureMeterFrame = null;
  let playbackMeterFrame = null;
  let playbackAudioCtx = null;
  let recordingTimer = null;
  let activeUtterance = null;
  let activeAudioEl = null;
  let cancelledByUser = false;
  let destroyed = false;
  let lastFailedPayload = null;

  function emitZeroAudioLevel() {
    try {
      onAudioLevel({ rms: 0, bars: ZERO_BARS.slice() });
    } catch {
      // Ignore UI callback errors
    }
  }

  function setState(nextState, meta = {}) {
    currentState = nextState;
    onStateChange(nextState, { state: nextState, ...meta });
  }

  function stopCaptureMeterLoop() {
    if (captureMeterFrame !== null) {
      cancelScheduledFrame(captureMeterFrame);
      captureMeterFrame = null;
    }
    if (activeSourceNode) {
      try {
        activeSourceNode.disconnect();
      } catch {
        // Ignore disconnect errors
      }
      activeSourceNode = null;
    }
    activeAnalyser = null;
    if (activeAudioCtx) {
      const ctxToClose = activeAudioCtx;
      activeAudioCtx = null;
      try {
        const closePromise = ctxToClose.close?.();
        if (closePromise && typeof closePromise.catch === 'function') {
          closePromise.catch(() => {});
        }
      } catch {
        // Ignore AudioContext close errors
      }
    }
    emitZeroAudioLevel();
  }

  function stopCompanionRecognition() {
    if (!companionRecognition) return;
    const rec = companionRecognition;
    companionRecognition = null;
    rec.onresult = null;
    rec.onerror = null;
    rec.onend = null;
    try {
      if (typeof rec.abort === 'function') {
        rec.abort();
      } else if (typeof rec.stop === 'function') {
        rec.stop();
      }
    } catch {
      // Ignore companion preview abort errors
    }
  }

  function cleanupMediaStream() {
    if (recordingTimer !== null) {
      clearTimeout(recordingTimer);
      recordingTimer = null;
    }
    stopCompanionRecognition();
    stopCaptureMeterLoop();

    if (activeStream) {
      const tracks = typeof activeStream.getTracks === 'function' ? activeStream.getTracks() : [];
      for (const track of tracks) {
        try {
          track.stop();
        } catch {
          // Ignore track cleanup errors
        }
      }
      activeStream = null;
    }
    activeRecorder = null;
  }

  function stopPlaybackMeterLoop() {
    if (playbackMeterFrame !== null) {
      cancelScheduledFrame(playbackMeterFrame);
      playbackMeterFrame = null;
    }
    if (playbackAudioCtx) {
      const ctx = playbackAudioCtx;
      playbackAudioCtx = null;
      try {
        const p = ctx.close?.();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch {
        // Ignore close errors
      }
    }
    emitZeroAudioLevel();
  }

  function startPlaybackMeterLoop(audioEl = null) {
    stopPlaybackMeterLoop();
    const AudioContextCtor = getAudioContextCtor();
    let analyser = null;
    let timeData = null;
    let freqData = null;

    if (audioEl && AudioContextCtor) {
      try {
        const ctx = new AudioContextCtor();
        if (typeof ctx.createMediaElementSource === 'function' && typeof ctx.createAnalyser === 'function') {
          const src = ctx.createMediaElementSource(audioEl);
          analyser = ctx.createAnalyser();
          analyser.fftSize = 64;
          analyser.smoothingTimeConstant = 0.72;
          src.connect(analyser);
          analyser.connect(ctx.destination);
          playbackAudioCtx = ctx;
          timeData = new Uint8Array(analyser.fftSize);
          freqData = new Uint8Array(analyser.frequencyBinCount);
          if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
            ctx.resume().catch(() => {});
          }
        } else {
          ctx.close?.().catch?.(() => {});
        }
      } catch {
        analyser = null;
      }
    }

    let step = 0;
    const tick = () => {
      if (currentState !== VOICE_STATES.SPEAKING) {
        stopPlaybackMeterLoop();
        return;
      }
      if (audioEl && (audioEl.paused || audioEl.ended || activeAudioEl !== audioEl)) {
        stopPlaybackMeterLoop();
        return;
      }
      if (!audioEl && !activeUtterance) {
        stopPlaybackMeterLoop();
        return;
      }

      if (analyser && timeData && freqData) {
        const level = computeWaveformBarsFromAnalyser(analyser, timeData, freqData);
        try {
          onAudioLevel(level);
        } catch {
          // Ignore callback errors
        }
      } else {
        // Active TTS output envelope strictly while audio/utterance is actively speaking
        step += 1;
        const bars = new Array(BAR_COUNT);
        let sum = 0;
        for (let i = 0; i < BAR_COUNT; i += 1) {
          const wave = 0.28 + 0.22 * Math.abs(Math.sin((step + i * 1.7) * 0.35));
          bars[i] = Math.round(wave * 1000) / 1000;
          sum += wave;
        }
        try {
          onAudioLevel({ rms: Math.round((sum / BAR_COUNT) * 1000) / 1000, bars });
        } catch {
          // Ignore callback errors
        }
      }

      playbackMeterFrame = scheduleFrame(tick);
    };

    playbackMeterFrame = scheduleFrame(tick);
  }

  function stopSpeaking({ silent = false } = {}) {
    stopPlaybackMeterLoop();

    if (activeAudioEl) {
      const audio = activeAudioEl;
      activeAudioEl = null;
      audio.onended = null;
      audio.onerror = null;
      try {
        audio.pause?.();
        audio.src = '';
      } catch {
        // Ignore HTMLAudioElement cleanup errors
      }
    }

    const synth =
      typeof window !== 'undefined' && window.speechSynthesis
        ? window.speechSynthesis
        : globalThis?.speechSynthesis;
    if (synth && typeof synth.cancel === 'function') {
      try {
        synth.cancel();
      } catch {
        // Ignore synthesis cancel errors
      }
    }
    activeUtterance = null;

    if (!silent && currentState === VOICE_STATES.SPEAKING) {
      setState(VOICE_STATES.IDLE);
    }
  }

  function speakWithUtteranceNow(cleanText, normalizedLang, postState = VOICE_STATES.IDLE) {
    const synth =
      typeof window !== 'undefined' && window.speechSynthesis
        ? window.speechSynthesis
        : globalThis?.speechSynthesis;
    const UtteranceCtor =
      typeof SpeechSynthesisUtterance !== 'undefined'
        ? SpeechSynthesisUtterance
        : globalThis?.SpeechSynthesisUtterance;

    if (!synth || typeof synth.speak !== 'function' || !UtteranceCtor) {
      return false;
    }

    const targetBcp47 = BCP47_MAP[normalizedLang] || 'en-IN';
    const utterance = new UtteranceCtor(cleanText);
    utterance.lang = targetBcp47;

    const chosenVoice = selectBestVoice(synth, targetBcp47, normalizedLang);
    if (chosenVoice) {
      utterance.voice = chosenVoice;
    }

    activeUtterance = utterance;
    const finishUtterance = () => {
      if (activeUtterance === utterance) {
        activeUtterance = null;
        stopPlaybackMeterLoop();
        if (currentState === VOICE_STATES.SPEAKING) {
          setState(postState, { language: normalizedLang });
        }
      }
    };
    utterance.onend = finishUtterance;
    utterance.onerror = finishUtterance;

    setState(VOICE_STATES.SPEAKING, {
      language: normalizedLang,
      bcp47: targetBcp47,
      source: 'speech-synthesis',
    });
    startPlaybackMeterLoop(null);
    synth.speak(utterance);
    return true;
  }

  function speakText(text, lang = getLanguage(), { postState = VOICE_STATES.IDLE } = {}) {
    const cleanText = String(text || '').trim();
    if (!cleanText || muted || destroyed) return false;

    const synth =
      typeof window !== 'undefined' && window.speechSynthesis
        ? window.speechSynthesis
        : globalThis?.speechSynthesis;
    const UtteranceCtor =
      typeof SpeechSynthesisUtterance !== 'undefined'
        ? SpeechSynthesisUtterance
        : globalThis?.SpeechSynthesisUtterance;

    if (!synth || typeof synth.speak !== 'function' || !UtteranceCtor) {
      return false;
    }

    stopSpeaking({ silent: true });
    const normalizedLang = normalizeLanguage(lang);

    const existingVoices = synth.getVoices?.() || [];
    if (existingVoices.length > 0) {
      return speakWithUtteranceNow(cleanText, normalizedLang, postState);
    }

    // Voices not yet hydrated by browser: enter speaking state and wait up to 400ms for `voiceschanged`
    setState(VOICE_STATES.SPEAKING, {
      language: normalizedLang,
      bcp47: BCP47_MAP[normalizedLang] || 'en-IN',
      source: 'speech-synthesis',
    });
    ensureVoicesReady(synth, 400).then(() => {
      if (destroyed || muted || currentState !== VOICE_STATES.SPEAKING) return;
      const spoke = speakWithUtteranceNow(cleanText, normalizedLang, postState);
      if (!spoke && currentState === VOICE_STATES.SPEAKING) {
        setState(postState, { language: normalizedLang });
      }
    });
    return true;
  }

  function playAudioBase64(
    audioBase64,
    mimeType = 'audio/wav',
    { language = getLanguage(), fallbackText = '', postState = VOICE_STATES.IDLE } = {},
  ) {
    const cleanAudio = typeof audioBase64 === 'string' ? audioBase64.trim() : '';
    if (!cleanAudio || muted || destroyed) return false;

    const AudioCtor = getAudioElementCtor();
    if (!AudioCtor) {
      return fallbackText
        ? speakText(fallbackText, language, { postState })
        : false;
    }

    stopSpeaking({ silent: true });
    const normalizedLang = normalizeLanguage(language);
    const safeMime = String(mimeType || 'audio/wav').trim() || 'audio/wav';
    const dataUri = cleanAudio.startsWith('data:')
      ? cleanAudio
      : `data:${safeMime};base64,${cleanAudio}`;

    let audio;
    try {
      audio = new AudioCtor(dataUri);
    } catch {
      return fallbackText
        ? speakText(fallbackText, normalizedLang, { postState })
        : false;
    }

    activeAudioEl = audio;
    let fallbackTriggered = false;

    const handlePlaybackFailure = () => {
      if (fallbackTriggered) return;
      fallbackTriggered = true;
      if (activeAudioEl === audio) {
        activeAudioEl = null;
      }
      stopPlaybackMeterLoop();
      const didFallback = fallbackText
        ? speakText(fallbackText, normalizedLang, { postState })
        : false;
      if (!didFallback && currentState === VOICE_STATES.SPEAKING) {
        setState(postState, { language: normalizedLang });
      }
    };

    audio.onended = () => {
      if (activeAudioEl === audio) {
        activeAudioEl = null;
        stopPlaybackMeterLoop();
        if (currentState === VOICE_STATES.SPEAKING) {
          setState(postState, { language: normalizedLang });
        }
      }
    };

    audio.onerror = handlePlaybackFailure;

    setState(VOICE_STATES.SPEAKING, {
      language: normalizedLang,
      bcp47: BCP47_MAP[normalizedLang] || 'en-IN',
      source: 'gemini-tts',
    });
    startPlaybackMeterLoop(audio);

    try {
      const playResult = audio.play?.();
      if (playResult && typeof playResult.catch === 'function') {
        playResult.catch(handlePlaybackFailure);
      }
    } catch {
      handlePlaybackFailure();
    }

    return true;
  }

  async function submitVoicePayload(requestBody) {
    if (typeof fetchFn !== 'function') {
      throw new Error('Fetch API is unavailable in this browser environment.');
    }

    setState(VOICE_STATES.PROCESSING, { language: requestBody.language });

    let response;
    let attempt = 0;
    const maxAttempts = Math.max(1, Number(maxClientRetries || 0) + 1);

    while (attempt < maxAttempts) {
      try {
        response = await fetchFn(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        });
        break;
      } catch (netErr) {
        attempt += 1;
        if (attempt >= maxAttempts || destroyed) {
          lastFailedPayload = { ...requestBody };
          throw netErr;
        }
        setState(VOICE_STATES.RECONNECTING, { attempt, language: requestBody.language });
      }
    }

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      lastFailedPayload = { ...requestBody };
      const err = new Error(data?.error || `Voice session request failed (${response.status}).`);
      err.statusCode = response.status;
      throw err;
    }
    lastFailedPayload = null;

    const resolvedLang = normalizeLanguage(data.language || requestBody.language);

    if (typeof data.recognizedText === 'string' && data.recognizedText.trim()) {
      onTranscript(data.recognizedText, {
        isFinal: true,
        language: resolvedLang,
      });
    }

    onVoiceResult(data);

    const postTurnState =
      awaitConfirmation && hasConfirmableDetails(data)
        ? VOICE_STATES.WAITING_CONFIRMATION
        : VOICE_STATES.IDLE;

    let didSpeak = false;
    if (autoSpeak && !muted) {
      if (typeof data.spokenAudioBase64 === 'string' && data.spokenAudioBase64.trim().length > 0) {
        didSpeak = playAudioBase64(data.spokenAudioBase64, data.spokenAudioMimeType || 'audio/wav', {
          language: resolvedLang,
          fallbackText: data.spokenReply || '',
          postState: postTurnState,
        });
      } else if (data.spokenReply) {
        didSpeak = speakText(data.spokenReply, resolvedLang, { postState: postTurnState });
      }
    }

    if (
      !didSpeak &&
      (currentState === VOICE_STATES.PROCESSING || currentState === VOICE_STATES.RECONNECTING)
    ) {
      setState(postTurnState, { language: resolvedLang });
    }

    return data;
  }

  function startNonBlockingPreviewRecognition(lang) {
    const SpeechRecognitionCtor = getSpeechRecognitionCtor();
    if (!SpeechRecognitionCtor) return;

    try {
      const rec = new SpeechRecognitionCtor();
      companionRecognition = rec;
      rec.lang = BCP47_MAP[lang] || 'en-IN';
      rec.continuous = true;
      rec.interimResults = true;
      rec.maxAlternatives = 1;

      rec.onresult = (event) => {
        if (currentState !== VOICE_STATES.LISTENING || !activeRecorder) return;
        let combined = '';
        for (let i = 0; i < (event?.results?.length || 0); i += 1) {
          combined += `${String(event.results[i]?.[0]?.transcript || '')} `;
        }
        const preview = combined.trim();
        if (preview) {
          onTranscript(preview, { isFinal: false, language: lang });
        }
      };

      // Strictly ignore all browser SpeechRecognition errors while MediaRecorder is capturing
      rec.onerror = () => {};
      rec.onend = () => {};

      rec.start();
    } catch {
      companionRecognition = null;
    }
  }

  function attachMicrophoneAnalyserAndSilenceDetector(stream) {
    const AudioContextCtor = getAudioContextCtor();
    if (!AudioContextCtor) return;

    try {
      const audioCtx = new AudioContextCtor();
      activeAudioCtx = audioCtx;
      if (audioCtx.state === 'suspended' && typeof audioCtx.resume === 'function') {
        audioCtx.resume().catch(() => {});
      }

      const source = audioCtx.createMediaStreamSource(stream);
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 64;
      analyser.smoothingTimeConstant = 0.72;
      source.connect(analyser);

      activeSourceNode = source;
      activeAnalyser = analyser;

      const timeData = new Uint8Array(analyser.fftSize);
      const freqData = new Uint8Array(analyser.frequencyBinCount);

      let lastTs = nowMs();
      let speechAccumulatedMs = 0;
      let quietSinceTs = null;
      let peakSpeechRms = 0;

      const meterStep = () => {
        if (
          destroyed ||
          currentState !== VOICE_STATES.LISTENING ||
          !activeRecorder ||
          activeRecorder.state !== 'recording' ||
          !activeAnalyser
        ) {
          stopCaptureMeterLoop();
          return;
        }

        const currentTs = nowMs();
        const dt = Math.min(100, Math.max(0, currentTs - lastTs));
        lastTs = currentTs;

        const { rms, bars } = computeWaveformBarsFromAnalyser(activeAnalyser, timeData, freqData);
        try {
          onAudioLevel({ rms, bars });
        } catch {
          // Ignore UI level callback errors
        }

        if (rms >= silenceThreshold) {
          speechAccumulatedMs += dt;
          if (rms > peakSpeechRms) peakSpeechRms = rms;
          quietSinceTs = null;
        } else if (
          speechAccumulatedMs >= minSpeechDurationMs &&
          rms < Math.max(silenceThreshold * 0.75, Math.min(silenceThreshold * 1.15, peakSpeechRms * 0.35))
        ) {
          if (quietSinceTs === null) {
            quietSinceTs = currentTs;
          } else if (currentTs - quietSinceTs >= silenceDurationMs) {
            // Smart silence auto-stop after clear speech + natural pause
            stopListening({ cancel: false });
            return;
          }
        }

        captureMeterFrame = scheduleFrame(meterStep);
      };

      captureMeterFrame = scheduleFrame(meterStep);
    } catch {
      // WebAudio unavailable in environment; MediaRecorder still captures cleanly
      stopCaptureMeterLoop();
    }
  }

  async function startMediaRecorderCapture(lang, mode) {
    const nav = typeof navigator !== 'undefined' ? navigator : globalThis?.navigator;
    const RecorderCtor =
      typeof MediaRecorder !== 'undefined' ? MediaRecorder : globalThis?.MediaRecorder;

    setState(VOICE_STATES.REQUESTING_PERMISSION, { language: lang });

    let stream;
    try {
      stream = await nav.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch (permErr) {
      cleanupMediaStream();
      const errName = String(permErr?.name || '');
      const denied =
        errName === 'NotAllowedError' ||
        errName === 'PermissionDeniedError' ||
        errName === 'SecurityError';
      const err = new Error(
        denied
          ? 'Microphone permission was denied. Please allow microphone access or switch to text.'
          : permErr?.message || 'Unable to access microphone.',
      );
      setState(VOICE_STATES.ERROR, { error: err.message });
      onError(err);
      return;
    }

    if (destroyed || cancelledByUser) {
      activeStream = stream;
      cleanupMediaStream();
      if (!destroyed) setState(VOICE_STATES.IDLE, { language: lang });
      return;
    }

    activeStream = stream;
    setState(VOICE_STATES.CONNECTING, { language: lang });

    const preferredMime = pickRecorderMimeType();
    const recorder = preferredMime
      ? new RecorderCtor(stream, { mimeType: preferredMime })
      : new RecorderCtor(stream);
    activeRecorder = recorder;

    const chunks = [];
    recorder.ondataavailable = (event) => {
      if (event?.data && event.data.size > 0) {
        chunks.push(event.data);
      }
    };

    recorder.onerror = (event) => {
      cleanupMediaStream();
      const err =
        event?.error instanceof Error
          ? event.error
          : new Error('Microphone recording failed. Please check microphone permissions.');
      setState(VOICE_STATES.ERROR, { error: err.message });
      onError(err);
    };

    recorder.onstop = async () => {
      const effectiveMime = (recorder.mimeType || preferredMime || 'audio/webm')
        .split(';')[0]
        .trim()
        .toLowerCase();
      cleanupMediaStream();

      if (destroyed) {
        setState(VOICE_STATES.ENDED);
        return;
      }

      if (cancelledByUser || chunks.length === 0) {
        setState(VOICE_STATES.IDLE, { language: lang });
        return;
      }

      try {
        const audioBlob = new Blob(chunks, { type: effectiveMime });
        const audioBase64 = await blobToBase64(audioBlob);
        const contextSnapshot = typeof getContext === 'function' ? getContext() || {} : {};
        const journeySnapshot =
          typeof getJourneyState === 'function' ? getJourneyState() || null : null;

        await submitVoicePayload({
          language: lang,
          transcript: null,
          audioBase64,
          audioMimeType: effectiveMime,
          mode,
          context: contextSnapshot,
          ...(typeof ttsEnabled === 'boolean' ? { tts: ttsEnabled } : {}),
          ...(journeySnapshot ? { journeyState: journeySnapshot } : {}),
        });
      } catch (err) {
        const normalizedErr = err instanceof Error ? err : new Error(String(err));
        setState(VOICE_STATES.ERROR, { error: normalizedErr.message });
        onError(normalizedErr);
      }
    };

    recorder.start();
    setState(VOICE_STATES.LISTENING, {
      language: lang,
      bcp47: BCP47_MAP[lang],
      method: 'media-recorder',
    });

    attachMicrophoneAnalyserAndSilenceDetector(stream);
    startNonBlockingPreviewRecognition(lang);

    if (Number.isFinite(maxRecordingMs) && maxRecordingMs > 0) {
      recordingTimer = setTimeout(() => {
        if (activeRecorder && activeRecorder.state === 'recording') {
          stopListening({ cancel: false });
        }
      }, maxRecordingMs);
    }
  }

  function startSpeechRecognitionOnlyFallback(lang, mode, SpeechRecognitionCtor) {
    setState(VOICE_STATES.REQUESTING_PERMISSION, { language: lang });

    const recognition = new SpeechRecognitionCtor();
    activeRecognition = recognition;
    recognition.lang = BCP47_MAP[lang] || 'en-IN';
    recognition.continuous = false;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;

    let finalTranscript = '';
    let latestInterim = '';
    let submitted = false;

    recognition.onresult = (event) => {
      let interim = '';
      for (let i = event.resultIndex || 0; i < event.results.length; i += 1) {
        const res = event.results[i];
        const piece = String(res?.[0]?.transcript || '');
        if (res.isFinal) {
          finalTranscript += `${piece} `;
        } else {
          interim += piece;
        }
      }
      latestInterim = interim.trim();
      const combined = `${finalTranscript}${latestInterim}`.trim();
      if (combined) {
        onTranscript(combined, {
          isFinal: Boolean(finalTranscript.trim() && !latestInterim),
          language: lang,
        });
      }
    };

    recognition.onerror = (event) => {
      activeRecognition = null;
      const code = String(event?.error || 'speech-error');
      if (code === 'aborted' && cancelledByUser) {
        setState(VOICE_STATES.IDLE, { language: lang });
        return;
      }
      const err = new Error(
        code === 'not-allowed' || code === 'service-not-allowed'
          ? 'Microphone permission was denied. Please allow microphone access or switch to text.'
          : `Voice recognition error (${code}).`,
      );
      setState(VOICE_STATES.ERROR, { error: err.message });
      onError(err);
    };

    recognition.onend = async () => {
      activeRecognition = null;
      if (destroyed) {
        setState(VOICE_STATES.ENDED);
        return;
      }
      if (submitted || cancelledByUser) {
        if (cancelledByUser && currentState === VOICE_STATES.LISTENING) {
          setState(VOICE_STATES.IDLE, { language: lang });
        }
        return;
      }

      const spoken = (finalTranscript.trim() || latestInterim).trim();
      if (!spoken) {
        if (currentState === VOICE_STATES.LISTENING) {
          setState(VOICE_STATES.IDLE, { language: lang });
        }
        return;
      }

      submitted = true;
      try {
        const contextSnapshot = typeof getContext === 'function' ? getContext() || {} : {};
        const journeySnapshot =
          typeof getJourneyState === 'function' ? getJourneyState() || null : null;
        await submitVoicePayload({
          language: lang,
          transcript: spoken,
          audioBase64: null,
          audioMimeType: null,
          mode,
          context: contextSnapshot,
          ...(typeof ttsEnabled === 'boolean' ? { tts: ttsEnabled } : {}),
          ...(journeySnapshot ? { journeyState: journeySnapshot } : {}),
        });
      } catch (err) {
        const normalizedErr = err instanceof Error ? err : new Error(String(err));
        setState(VOICE_STATES.ERROR, { error: normalizedErr.message });
        onError(normalizedErr);
      }
    };

    recognition.start();
    setState(VOICE_STATES.LISTENING, {
      language: lang,
      bcp47: BCP47_MAP[lang],
      method: 'speech-recognition',
    });
  }

  async function startListening() {
    if (
      currentState === VOICE_STATES.LISTENING ||
      currentState === VOICE_STATES.REQUESTING_PERMISSION ||
      currentState === VOICE_STATES.CONNECTING
    ) {
      return;
    }

    destroyed = false;
    stopSpeaking({ silent: true });
    cancelledByUser = false;

    const lang = normalizeLanguage(typeof getLanguage === 'function' ? getLanguage() : 'en');
    const mode = typeof getMode === 'function' && getMode() === 'cab' ? 'cab' : 'auto';

    // 1. Primary path: Real microphone MediaStream + MediaRecorder + WebAudio analyser + Gemini audio
    if (hasMediaRecorderSupport()) {
      await startMediaRecorderCapture(lang, mode);
      return;
    }

    // 2. Fallback ONLY for environments lacking getUserMedia / MediaRecorder (e.g. mocked unit tests)
    const SpeechRecognitionCtor = getSpeechRecognitionCtor();
    if (SpeechRecognitionCtor) {
      try {
        startSpeechRecognitionOnlyFallback(lang, mode, SpeechRecognitionCtor);
        return;
      } catch (err) {
        activeRecognition = null;
        const normalizedErr = err instanceof Error ? err : new Error(String(err));
        setState(VOICE_STATES.ERROR, { error: normalizedErr.message });
        onError(normalizedErr);
        return;
      }
    }

    const unsupportedErr = new Error(
      'Voice input is not supported in this browser. Please switch to text instead.',
    );
    setState(VOICE_STATES.ERROR, { error: unsupportedErr.message });
    onError(unsupportedErr);
  }

  function stopListening({ cancel = false } = {}) {
    cancelledByUser = Boolean(cancel);
    stopCompanionRecognition();

    if (activeRecorder) {
      const rec = activeRecorder;
      try {
        if (rec.state !== 'inactive') {
          rec.stop();
          if (cancel) {
            cleanupMediaStream();
            setState(VOICE_STATES.IDLE);
          }
          return;
        }
      } catch {
        // Fall through to full stream cleanup
      }
      cleanupMediaStream();
      setState(VOICE_STATES.IDLE);
      return;
    }

    cleanupMediaStream();

    if (activeRecognition) {
      const rec = activeRecognition;
      activeRecognition = null;
      try {
        if (cancel && typeof rec.abort === 'function') {
          rec.abort();
          setState(VOICE_STATES.IDLE);
        } else {
          rec.stop();
        }
      } catch {
        setState(VOICE_STATES.IDLE);
      }
    }
  }

  /**
   * Submit typed text from the Voice Overlay's "Switch to text" bar through the exact same
   * multi-turn `/api/agent/voice-session` pipeline.
   */
  async function submitText(rawText) {
    const clean = String(rawText || '').trim();
    if (!clean) return null;

    destroyed = false;
    stopListening({ cancel: true });
    stopSpeaking({ silent: true });

    const lang = normalizeLanguage(typeof getLanguage === 'function' ? getLanguage() : 'en');
    const mode = typeof getMode === 'function' && getMode() === 'cab' ? 'cab' : 'auto';
    const contextSnapshot = typeof getContext === 'function' ? getContext() || {} : {};
    const journeySnapshot =
      typeof getJourneyState === 'function' ? getJourneyState() || null : null;

    try {
      return await submitVoicePayload({
        language: lang,
        transcript: clean,
        audioBase64: null,
        audioMimeType: null,
        mode,
        context: contextSnapshot,
        ...(typeof ttsEnabled === 'boolean' ? { tts: ttsEnabled } : {}),
        ...(journeySnapshot ? { journeyState: journeySnapshot } : {}),
      });
    } catch (err) {
      const normalizedErr = err instanceof Error ? err : new Error(String(err));
      setState(VOICE_STATES.ERROR, { error: normalizedErr.message });
      onError(normalizedErr);
      return null;
    }
  }

  function confirmDetails() {
    stopSpeaking({ silent: true });
    if (currentState !== VOICE_STATES.ENDED) {
      setState(VOICE_STATES.IDLE, { confirmed: true });
    }
  }

  async function retry() {
    if (lastFailedPayload) {
      const payloadToRetry = lastFailedPayload;
      lastFailedPayload = null;
      destroyed = false;
      try {
        return await submitVoicePayload(payloadToRetry);
      } catch (err) {
        const normalizedErr = err instanceof Error ? err : new Error(String(err));
        setState(VOICE_STATES.ERROR, { error: normalizedErr.message });
        onError(normalizedErr);
        return null;
      }
    }
    return startListening();
  }

  function releaseAllResources() {
    cancelledByUser = true;
    cleanupMediaStream();
    if (activeRecognition) {
      const rec = activeRecognition;
      activeRecognition = null;
      rec.onresult = null;
      rec.onerror = null;
      rec.onend = null;
      try {
        if (typeof rec.abort === 'function') rec.abort();
        else rec.stop?.();
      } catch {
        // Ignore recognition abort errors
      }
    }
    stopSpeaking({ silent: true });
    emitZeroAudioLevel();
  }

  function closeSession() {
    releaseAllResources();
    setState(VOICE_STATES.ENDED);
  }

  function destroy() {
    destroyed = true;
    releaseAllResources();
    setState(VOICE_STATES.ENDED);
  }

  function isSupported() {
    return Boolean(hasMediaRecorderSupport() || getSpeechRecognitionCtor());
  }

  function setMuted(nextMuted) {
    muted = Boolean(nextMuted);
    if (muted) {
      stopSpeaking();
    }
    return muted;
  }

  function isMuted() {
    return muted;
  }

  function getState() {
    return currentState;
  }

  return Object.freeze({
    VOICE_STATES,
    startListening,
    stopListening,
    speakText,
    playAudioBase64,
    stopSpeaking,
    submitText,
    confirmDetails,
    retry,
    closeSession,
    destroy,
    isSupported,
    setMuted,
    isMuted,
    getState,
  });
}
