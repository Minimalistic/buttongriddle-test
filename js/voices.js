// Which voice may speak. A voice that runs online is sent the words on the
// buttons, so it stays silent until someone on this tablet says yes to it.
// No DOM here, so the rules can be tested in Node.

const ANSWERS_KEY = 'bg-voice-answers';

// Where the browser's "runs on this device" flag means something. Chrome on
// Android sets it for every voice, and on a tablet it often calls itself
// desktop Linux, so this names who to believe instead of who to doubt.
const FLAG_IS_REAL = /Macintosh|iPad|iPhone|iPod|Windows NT|CrOS/;

// 'tablet' (runs on this device), 'online', or 'unknown' (can't tell)
export function voiceKind(voice, userAgent = navigator.userAgent) {
  if (voice.localService === false) return 'online';
  return voice.localService === true && FLAG_IS_REAL.test(userAgent) ? 'tablet' : 'unknown';
}

// Android writes en_US where others write en-US
const tagOf = (lang) => (lang ?? '').replace('_', '-').toLowerCase();
const baseOf = (lang) => tagOf(lang).split('-')[0];

// Apple lists joke and robot voices (Bells, Zarvox, Eddy) among the real ones
const NOVELTY = /^com\.apple\.(speech\.synthesis\.voice|eloquence)\./;

// The voices in a language, best first: the device's own default, then an
// ordinary voice before a novelty one, then the same region. WebKit calls
// every voice the default, so the flag only counts when a single voice has it.
function inLanguage(voices, language) {
  const defaults = voices.filter((voice) => voice.default);
  const score = (voice) => (defaults.length === 1 && voice.default ? 4 : 0)
    + (NOVELTY.test(voice.voiceURI) ? 0 : 2)
    + (tagOf(voice.lang) === tagOf(language) ? 1 : 0);
  return voices.filter((voice) => baseOf(voice.lang) === baseOf(language))
    .sort((a, b) => score(b) - score(a));
}

// voice: the one that may speak now, or null for silence.
// automatic: the on-this-tablet voice used when nobody has picked one.
// ask: with no voice to use, the one to explain and ask about.
export function chooseVoice(voices, voiceURI, { language, saidYes, userAgent }) {
  const onTablet = (voice) => voiceKind(voice, userAgent) === 'tablet';
  const saved = voices.find((voice) => voice.voiceURI === voiceURI) ?? null;
  const automatic = inLanguage(voices.filter(onTablet), language)[0] ?? null;
  const voice = saved && (onTablet(saved) || saidYes(saved.voiceURI)) ? saved : automatic;
  const ask = voice ? null
    : saved ?? inLanguage(voices.filter((v) => !onTablet(v)), language)[0]
      ?? voices.find((v) => v.default && !onTablet(v)) ?? voices.find((v) => !onTablet(v)) ?? null;
  return { voice, automatic, ask };
}

// ----- answers: kept on this tablet, outside the boards' config, so no
// backup, reset or restore carries one -----
let answers = null; // voiceURI → 'yes' or 'keep'

function loadAnswers() {
  if (answers) return answers;
  try {
    answers = new Map(Object.entries(JSON.parse(localStorage.getItem(ANSWERS_KEY)) ?? {}));
  } catch (err) {
    console.warn('[ButtonGriddle] saved voice answers could not be read; asking again', err);
    answers = new Map();
  }
  return answers;
}

export const saidYes = (voiceURI) => loadAnswers().get(voiceURI) === 'yes';
export const saidKeep = (voiceURI) => loadAnswers().get(voiceURI) === 'keep';

export function saveAnswer(voiceURI, yes) {
  loadAnswers().set(voiceURI, yes ? 'yes' : 'keep');
  storeAnswers();
}

// Moving to another voice takes back a yes, so an older setup restored later
// can't bring that voice back without asking.
export function forgetOtherYeses(voiceURI) {
  for (const [uri, answer] of loadAnswers()) {
    if (answer === 'yes' && uri !== voiceURI) answers.delete(uri);
  }
  storeAnswers();
}

function storeAnswers() {
  try {
    localStorage.setItem(ANSWERS_KEY, JSON.stringify(Object.fromEntries(answers)));
  } catch (err) {
    // Still holds until the app closes; then it asks again.
    console.warn('[ButtonGriddle] voice answer could not be saved', err);
  }
}

// ----- what people are told: short, and true when the app can't tell -----
export const voiceMark = (voice) => ({ tablet: '', online: ', online', unknown: ', may be online' })[voiceKind(voice)];

// Browsers don't say who makes a voice. Some names do ("Google US English");
// otherwise it stays "the company that made it", never a guess.
const makerOf = (voice) => voice.name.match(/^(Google|Microsoft)\b/)?.[1] ?? "the company that made it, such as Google or this tablet's maker";

// The question's two choices, each with its upside and downside. current is
// the voice speaking now, if any: keeping it isn't always keeping words here.
export function voiceChoices(voice, current) {
  const gain = current ? 'You hear this voice' : 'Every button makes sound';
  const use = voiceKind(voice) === 'online'
    ? `${gain}, but your words go to ${makerOf(voice)}. It needs the internet.`
    : `${gain}, but your words may go to ${makerOf(voice)}. It may need the internet.`;
  if (!current) return { use, keepLabel: 'Keep words on this tablet', keep: 'Your words stay private, but only recorded buttons make sound.' };
  if (voiceKind(current) === 'tablet') return { use, keepLabel: 'Keep words on this tablet', keep: 'Your words stay private, but the voice may sound less natural.' };
  return { use, keepLabel: 'Keep the current voice', keep: `Nothing changes. That voice ${voiceKind(current) === 'online' ? 'is' : 'may be'} online too.` };
}

// Under the voice list, when a voice on it is marked: what "online" means, and
// the trade-off when there is also a voice sure to stay on this tablet
export function explainList(voices) {
  const kinds = voices.map((voice) => voiceKind(voice));
  if (kinds.every((kind) => kind === 'tablet')) return '';
  const online = "Online voices send the words on your buttons to the company that made them, such as Google or this tablet's maker.";
  return kinds.includes('tablet') ? `${online} Voices on this tablet keep your words private, but may sound less natural.` : online;
}
