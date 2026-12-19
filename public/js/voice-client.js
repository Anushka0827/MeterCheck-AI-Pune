/**
 * @file public/js/voice-client.js
 * @description Browser ESM voice controller for MeterCheck AI (`en-IN`, `mr-IN`, `hi-IN`).
 * Uses Web Speech API (`SpeechRecognition` / `webkitSpeechRecognition`) when available,
 * falls back automatically to `navigator.mediaDevices.getUserMedia` + `MediaRecorder`
 * (`audioBase64` -> `POST /api/agent/voice-session`), and speaks `spokenReply` via `speechSynthesis`.
 */

import { BCP47_MAP, normalizeLanguage } from './i18n.js';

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

function hasMediaRecorderSupport() {
  const nav = typeof navigator !== 'undefined' ? navigator : globalThis?.navigator;
  const RecorderCtor =
    typeof MediaRecorder !== 'undefined' ? MediaRecorder : globalThis?.MediaRecorder;
  return Boolean(nav?.mediaDevices && typeof nav.mediaDevices.getUserMedia === 'function' && RecorderCtor);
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
  return btoa(binary);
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
  return (
    voices.find((v) =>
      String(v.lang || '')
        .toLowerCase()
        .startsWith(prefix),
    ) || null
  );
}

/**
 * Create a browser voice interaction controller for MeterCheck AI.
 *
 * @param {object} [options]
 * @param {() => string} [options.getLanguage]
 * @param {() => string} [options.getMode]
 * @param {() => Record<string, unknown>} [options.getContext]
 * @param {(state: string, meta?: Record<string, unknown>) => void} [options.onStateChange]
 * @param {(text: string, meta?: { isFinal: boolean, language: string }) => void} [options.onTranscript]
 * @param {(result: Record<string, any>) => void} [options.onVoiceResult]
 * @param {(err: Error) => void} [options.onError]
 * @param {boolean} [options.autoSpeak=true]
 * @param {string} [options.endpoint='/api/agent/voice-session']
 * @param {typeof fetch} [options.fetchFn]
 * @param {number} [options.maxRecordingMs=20000]
 */
export function createVoiceController({
  getLanguage = () => 'en',
  getMode = () => 'auto',
  getContext = () => ({}),
  onStateChange = () => {},
  onTranscript = () => {},
  onVoiceResult = () => {},
  onError = () => {},
  autoSpeak = true,
  endpoint = '/api/agent/voice-session',
  fetchFn = typeof fetch === 'function' ? fetch.bind(globalThis) : null,
  maxRecordingMs = 20_000,
} = {}) {
  let currentState = 'idle';
  let muted = false;
  let activeRecognition = null;
  let activeRecorder = null;
  let activeStream = null;
  let recordingTimer = null;
  let activeUtterance = null;
  let cancelledByUser = false;

  function setState(nextState, meta = {}) {
    currentState = nextState;
    onStateChange(nextState, { state: nextState, ...meta });
  }

  function cleanupMediaStream() {
    if (recordingTimer !== null) {
      clearTimeout(recordingTimer);
      recordingTimer = null;
    }
    if (activeStream) {
      for (const track of activeStream.getTracks?.() || []) {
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

  function stopSpeaking() {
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
    if (currentState === 'speaking') {
      setState('idle');
    }
  }

  function speakText(text, lang = getLanguage()) {
    const cleanText = String(text || '').trim();
    if (!cleanText || muted) return false;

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

    stopSpeaking();

    const normalizedLang = normalizeLanguage(lang);
    const targetBcp47 = BCP47_MAP[normalizedLang] || 'en-IN';
    const utterance = new UtteranceCtor(cleanText);
    utterance.lang = targetBcp47;

    const chosenVoice = selectBestVoice(synth, targetBcp47, normalizedLang);
    if (chosenVoice) {
      utterance.voice = chosenVoice;
    }

    activeUtterance = utterance;
    utterance.onend = () => {
      if (activeUtterance === utterance) {
        activeUtterance = null;
        if (currentState === 'speaking') {
          setState('idle', { language: normalizedLang });
        }
      }
    };
    utterance.onerror = () => {
      if (activeUtterance === utterance) {
        activeUtterance = null;
        if (currentState === 'speaking') {
          setState('idle', { language: normalizedLang });
        }
      }
    };

    setState('speaking', { language: normalizedLang, bcp47: targetBcp47 });
    synth.speak(utterance);
    return true;
  }

  async function submitVoicePayload(requestBody) {
    if (typeof fetchFn !== 'function') {
      throw new Error('Fetch API is unavailable in this browser environment.');
    }

    setState('processing', { language: requestBody.language });

    const response = await fetchFn(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(requestBody),
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const err = new Error(data?.error || `Voice session request failed (${response.status}).`);
      err.statusCode = response.status;
      throw err;
    }

    if (typeof data.recognizedText === 'string' && data.recognizedText.trim()) {
      onTranscript(data.recognizedText, {
        isFinal: true,
        language: data.language || requestBody.language,
      });
    }

    onVoiceResult(data);

    const didSpeak =
      autoSpeak && !muted && data.spokenReply
        ? speakText(data.spokenReply, data.language || requestBody.language)
        : false;

    if (!didSpeak && currentState === 'processing') {
      setState('idle', { language: data.language || requestBody.language });
    }

    return data;
  }

  async function startMediaRecorderFallback(lang, mode) {
    const nav = typeof navigator !== 'undefined' ? navigator : globalThis?.navigator;
    const RecorderCtor =
      typeof MediaRecorder !== 'undefined' ? MediaRecorder : globalThis?.MediaRecorder;

    const stream = await nav.mediaDevices.getUserMedia({ audio: true });
    activeStream = stream;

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
      setState('error', { error: err.message });
      onError(err);
    };

    recorder.onstop = async () => {
      const effectiveMime = (recorder.mimeType || preferredMime || 'audio/webm')
        .split(';')[0]
        .trim()
        .toLowerCase();
      cleanupMediaStream();

      if (cancelledByUser || chunks.length === 0) {
        setState('idle', { language: lang });
        return;
      }

      try {
        const audioBlob = new Blob(chunks, { type: effectiveMime });
        const audioBase64 = await blobToBase64(audioBlob);
        const contextSnapshot =
          typeof getContext === 'function' ? getContext() || {} : {};

        await submitVoicePayload({
          language: lang,
          transcript: null,
          audioBase64,
          audioMimeType: effectiveMime,
          mode,
          context: contextSnapshot,
        });
      } catch (err) {
        const normalizedErr = err instanceof Error ? err : new Error(String(err));
        setState('error', { error: normalizedErr.message });
        onError(normalizedErr);
      }
    };

    recorder.start();
    setState('listening', {
      language: lang,
      bcp47: BCP47_MAP[lang],
      method: 'media-recorder',
    });

    if (Number.isFinite(maxRecordingMs) && maxRecordingMs > 0) {
      recordingTimer = setTimeout(() => {
        if (activeRecorder && activeRecorder.state === 'recording') {
          try {
            activeRecorder.stop();
          } catch {
            cleanupMediaStream();
          }
        }
      }, maxRecordingMs);
    }
  }

  async function startListening() {
    if (currentState === 'listening') {
      return;
    }

    stopSpeaking();
    cancelledByUser = false;

    const lang = normalizeLanguage(typeof getLanguage === 'function' ? getLanguage() : 'en');
    const mode =
      typeof getMode === 'function' && getMode() === 'cab' ? 'cab' : 'auto';
    const SpeechRecognitionCtor = getSpeechRecognitionCtor();

    if (SpeechRecognitionCtor) {
      try {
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
            setState('idle', { language: lang });
            return;
          }
          const err = new Error(
            code === 'not-allowed' || code === 'service-not-allowed'
              ? 'Microphone permission was denied. Please allow microphone access or type your query.'
              : `Voice recognition error (${code}).`,
          );
          setState('error', { error: err.message });
          onError(err);
        };

        recognition.onend = async () => {
          activeRecognition = null;
          if (submitted) return;
          const spoken = (finalTranscript.trim() || latestInterim).trim();
          if (!spoken) {
            if (currentState === 'listening') {
              setState('idle', { language: lang });
            }
            return;
          }

          submitted = true;
          try {
            const contextSnapshot =
              typeof getContext === 'function' ? getContext() || {} : {};
            await submitVoicePayload({
              language: lang,
              transcript: spoken,
              audioBase64: null,
              audioMimeType: null,
              mode,
              context: contextSnapshot,
            });
          } catch (err) {
            const normalizedErr = err instanceof Error ? err : new Error(String(err));
            setState('error', { error: normalizedErr.message });
            onError(normalizedErr);
          }
        };

        recognition.start();
        setState('listening', {
          language: lang,
          bcp47: BCP47_MAP[lang],
          method: 'speech-recognition',
        });
        return;
      } catch (err) {
        activeRecognition = null;
        if (!hasMediaRecorderSupport()) {
          const normalizedErr = err instanceof Error ? err : new Error(String(err));
          setState('error', { error: normalizedErr.message });
          onError(normalizedErr);
          return;
        }
      }
    }

    if (hasMediaRecorderSupport()) {
      try {
        await startMediaRecorderFallback(lang, mode);
        return;
      } catch (err) {
        cleanupMediaStream();
        const normalizedErr = err instanceof Error ? err : new Error(String(err));
        setState('error', { error: normalizedErr.message });
        onError(normalizedErr);
        return;
      }
    }

    const unsupportedErr = new Error(
      'Voice input is not supported in this browser. Please type your trip details instead.',
    );
    setState('error', { error: unsupportedErr.message });
    onError(unsupportedErr);
  }

  function stopListening({ cancel = false } = {}) {
    cancelledByUser = Boolean(cancel);

    if (activeRecognition) {
      const rec = activeRecognition;
      activeRecognition = null;
      try {
        if (cancel && typeof rec.abort === 'function') {
          rec.abort();
        } else {
          rec.stop();
        }
      } catch {
        setState('idle');
      }
      return;
    }

    if (activeRecorder) {
      try {
        if (activeRecorder.state !== 'inactive') {
          activeRecorder.stop();
          return;
        }
      } catch {
        // Fall through to stream cleanup
      }
      cleanupMediaStream();
      setState('idle');
    }
  }

  function isSupported() {
    return Boolean(getSpeechRecognitionCtor() || hasMediaRecorderSupport());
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
    startListening,
    stopListening,
    speakText,
    stopSpeaking,
    isSupported,
    setMuted,
    isMuted,
    getState,
  });
}
