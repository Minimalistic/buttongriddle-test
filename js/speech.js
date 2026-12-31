// speechSynthesis wrapper. Android quirks handled here so nothing else
// has to know: getVoices() is empty until 'voiceschanged' fires, and
// overlapping utterances must be cancelled, never queued.
// v4: also plays recorded clips. One rule across both: starting any sound
// stops whatever is playing (TTS or recording), so taps never pile up.
// Which voice may speak is decided in voices.js. This file always names it,
// and stays silent when there is none, because an unnamed voice is the
// browser's pick and may run online.
import { chooseVoice, saidYes } from './voices.js';

let voices = [];
const listeners = new Set();
let clip = null; // the one <audio> currently playing, if any
let utterance = null; // held so Chrome doesn't GC it mid-speech and drop onend
let generation = 0; // bumped on every stop; a running sequence checks it

export function initSpeech() {
  if (!('speechSynthesis' in window)) return;
  const load = () => {
    const found = speechSynthesis.getVoices();
    if (found.length) {
      voices = found;
      listeners.forEach((fn) => fn(voices));
    }
  };
  speechSynthesis.addEventListener('voiceschanged', load);
  load();
}

export function onVoices(fn) {
  listeners.add(fn);
  if (voices.length) fn(voices);
}

// { voice, automatic, ask }: see chooseVoice()
export function voiceFor(settings) {
  return chooseVoice(voices, settings.voiceURI, { language: navigator.language, saidYes });
}

export function speak(text, settings) {
  stopSpeech();
  sayOnce(text, settings);
}

// Play a recording; if the device can't play it (say, a WebM clip on an
// iPad), fall back to TTS of `text`, if there is a voice that may speak.
export function playClip(url, text, settings) {
  stopSpeech();
  playOnce(url, text, settings);
}

// The sentence strip: items { audioURL, text } in order, recordings where
// present, TTS otherwise. Runs of TTS items are spoken as one phrase, as
// before recordings existed. Any new sound or stopSpeech() cuts it short.
// One <audio> element, created here inside the tap, plays every clip: iPad
// Safari only lets an element play without a fresh gesture once a gesture
// has started it, so per-clip elements could be refused after the first.
export async function playSequence(items, settings) {
  stopSpeech();
  const mine = generation;
  const element = new Audio();
  const steps = [];
  for (const item of items) {
    const last = steps[steps.length - 1];
    if (!item.audioURL && last && !last.audioURL) last.text += ` ${item.text}`;
    else steps.push({ ...item });
  }
  for (const { audioURL, text } of steps) {
    if (generation !== mine) return;
    await (audioURL ? playOnce(audioURL, text, settings, element) : sayOnce(text, settings));
  }
}

export function stopSpeech() {
  generation++;
  if ('speechSynthesis' in window) speechSynthesis.cancel(); // no queue buildup, ever
  if (clip) {
    const stopped = clip;
    clip = null;
    stopped.pause();
    stopped.onended?.(); // settle its promise so a waiting sequence can exit
  }
}

// Resolves when the utterance ends (or errors), so sequences can await it.
// Some engines never fire onend; a generous timeout keeps a sequence moving.
function sayOnce(text, settings) {
  return new Promise((resolve) => {
    if (!('speechSynthesis' in window) || !text) return resolve();
    const { voice } = voiceFor(settings);
    if (!voice) return resolve();
    const current = new SpeechSynthesisUtterance(text);
    utterance = current;
    current.voice = voice;
    current.lang = voice.lang; // Android picks its voice by language alone
    current.rate = settings.speechRate ?? 1;
    const timeout = setTimeout(finish, Math.max(5000, text.length * 200));
    function finish() {
      clearTimeout(timeout);
      if (utterance === current) utterance = null;
      resolve();
    }
    current.onend = finish;
    current.onerror = finish;
    speechSynthesis.speak(current);
  });
}

function playOnce(url, text, settings, element = null) {
  return new Promise((resolve) => {
    const audio = element ?? new Audio();
    audio.src = url;
    clip = audio;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (clip === audio) clip = null;
      resolve();
    };
    // error event and play() rejection can both fire; fall back once.
    const fallback = (err) => {
      if (settled) return;
      if (clip !== audio) return finish(); // stopped, not broken
      settled = true;
      clip = null;
      console.warn('[ButtonGriddle] recording would not play; using text-to-speech', err);
      sayOnce(text, settings).then(resolve);
    };
    audio.onended = finish;
    audio.onerror = () => fallback(audio.error);
    audio.play().catch(fallback);
  });
}
