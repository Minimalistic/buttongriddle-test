// Caregiver layer: 7-tap entry, PIN gate, button editor, settings panel,
// and the baseline/reset/snapshot flows. All dialogs are <dialog> elements —
// no alert/confirm/prompt anywhere.
import { PALETTE, BUTTON_LIBRARY, APP_VERSION, newButton, newBoard, defaultConfig, migrate, fitSlot } from './schema.js';
import * as db from './db.js';
import { speak, playClip, stopSpeech, onVoices, voiceFor } from './speech.js';
import { voiceKind, voiceMark, voiceChoices, explainList, saidYes, saidKeep, saveAnswer, forgetOtherYeses } from './voices.js';
import { startRecording, MicUnavailableError, MAX_RECORDING_MS } from './recorder.js';
import { exportBoard, parsePackageFile } from './backup.js';

const TAP_COUNT = 7;
const TAP_WINDOW_MS = 3000;
const FORGOT = Symbol('forgot');
const PHOTO_NOTE_KEY = 'bg-photo-note-shown';

export function initEdit(app) {
  const $ = (id) => document.getElementById(id);

  // ----- 7-tap corner entry -----
  let taps = [];
  $('corner-logo').addEventListener('click', async () => {
    const now = performance.now();
    taps = taps.filter((t) => now - t < TAP_WINDOW_MS);
    taps.push(now);
    if (taps.length < TAP_COUNT) return;
    taps = [];
    if (app.isEditing()) return;
    if (await requirePin()) app.setEditing(true);
  });

  $('edit-done').addEventListener('click', () => app.setEditing(false));
  $('edit-settings').addEventListener('click', openSettings);
  $('app-version').textContent = `v${APP_VERSION}`;

  // ----- dialog plumbing -----
  // Enter in a text field would implicitly submit through the form's first
  // button, which is Cancel in every dialog here. Route it to the primary
  // button instead (respecting disabled), and let textareas keep newlines.
  const TYPING_INPUTS = 'input:not([type]), input[type=text], input[type=password], input[type=search]';
  function onDialogEnter(e) {
    if (e.key !== 'Enter' || !e.target.matches?.(TYPING_INPUTS)) return;
    e.preventDefault();
    const primary = e.currentTarget.querySelector('.dlg-actions .primary');
    if (primary && !primary.disabled) primary.click();
  }

  function showDialog(dlg) {
    return new Promise((resolve) => {
      dlg.returnValue = 'cancel';
      dlg.addEventListener('keydown', onDialogEnter);
      dlg.showModal();
      dlg.addEventListener('close', () => {
        dlg.removeEventListener('keydown', onDialogEnter);
        resolve(dlg.returnValue);
      }, { once: true });
    });
  }

  async function confirmAction({ title, message, okLabel = 'OK', word = null }) {
    const dlg = $('dlg-confirm');
    $('confirm-title').textContent = title;
    $('confirm-message').textContent = message;
    $('confirm-ok').textContent = okLabel;
    const wordInput = $('confirm-word');
    const error = $('confirm-error');
    wordInput.hidden = !word;
    wordInput.value = '';
    error.hidden = true;
    if (word) wordInput.setAttribute('aria-label', `Type ${word} to confirm`);

    const guard = (e) => {
      if (e.submitter?.value === 'ok' && word && wordInput.value.trim().toUpperCase() !== word) {
        e.preventDefault();
        error.textContent = `Type ${word} to confirm.`;
        error.hidden = false;
      }
    };
    $('confirm-form').addEventListener('submit', guard);
    const result = await showDialog(dlg);
    $('confirm-form').removeEventListener('submit', guard);
    return result === 'ok';
  }

  async function infoDialog(title, message) {
    const dlg = $('dlg-confirm');
    $('confirm-title').textContent = title;
    $('confirm-message').textContent = message;
    $('confirm-ok').textContent = 'OK';
    $('confirm-word').hidden = true;
    $('confirm-error').hidden = true;
    await showDialog(dlg);
  }

  // ----- PIN -----
  async function sha256Hex(text) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  // One round of the PIN dialog. Resolves to the typed PIN, FORGOT, or null.
  async function askPin({ title, hint = '', error = '', allowForgot = false }) {
    const dlg = $('dlg-pin');
    $('pin-title').textContent = title;
    $('pin-hint').textContent = hint;
    const errorEl = $('pin-error');
    errorEl.textContent = error;
    errorEl.hidden = !error;
    const input = $('pin-input');
    input.value = '';
    const forgotBtn = $('pin-forgot');
    forgotBtn.hidden = !allowForgot;
    const onForgot = () => dlg.close('forgot');
    forgotBtn.addEventListener('click', onForgot);
    const result = await showDialog(dlg);
    forgotBtn.removeEventListener('click', onForgot);
    if (result === 'forgot') return FORGOT;
    if (result !== 'ok') return null;
    return /^\d{4}$/.test(input.value) ? input.value : askPin({ title, hint, error: 'Enter 4 digits.', allowForgot });
  }

  async function askNewPin(hint = 'Choose a 4-digit passcode for caregiver access.') {
    let error = '';
    while (true) {
      const first = await askPin({ title: 'Set passcode', hint, error });
      if (first === null || first === FORGOT) return null;
      const second = await askPin({ title: 'Set passcode', hint: 'Enter it again to confirm.' });
      if (second === null || second === FORGOT) return null;
      if (first === second) return first;
      error = 'Passcodes did not match — try again.';
    }
  }

  async function requirePin() {
    const config = app.getConfig();
    if (!config.settings.pinHash) {
      const pin = await askNewPin();
      if (!pin) return false;
      config.settings.pinHash = await sha256Hex(pin);
      await app.save();
      return true;
    }
    let fails = 0;
    while (true) {
      const pin = await askPin({
        title: 'Enter passcode',
        error: fails ? 'Wrong passcode.' : '',
        allowForgot: fails >= 5,
      });
      if (pin === null) return false;
      if (pin === FORGOT) return forgotPinReset();
      if (await sha256Hex(pin) === config.settings.pinHash) return true;
      fails++;
    }
  }

  // Forgot-PIN path: never destroys data silently. Typed confirmation,
  // reverts to baseline (or starter board), current board saved as a
  // snapshot, and a fresh PIN is set as part of the flow.
  async function forgotPinReset() {
    const confirmed = await confirmAction({
      title: 'Reset board',
      message: 'This puts the board back to its original setup and clears the passcode. '
        + 'The current board is kept as a restorable snapshot.',
      okLabel: 'Reset',
      word: 'RESET',
    });
    if (!confirmed) return false;
    const pin = await askNewPin('First, choose a new 4-digit passcode.');
    if (!pin) return false;
    await applyReplacement(await baselineOrStarter(), 'forgot-pin reset', await sha256Hex(pin));
    return true;
  }

  async function baselineOrStarter() {
    return (await db.getBoard('baseline')) ?? defaultConfig();
  }

  // Snapshot current board, then replace it. pinHash is device-local:
  // restores and resets never resurrect an old PIN. migrate() because
  // baselines/snapshots written by older app versions may still be v1.
  async function applyReplacement(nextConfig, reason, pinHash = app.getConfig().settings.pinHash) {
    await db.pushSnapshot(app.getConfig(), reason);
    const config = migrate(structuredClone(nextConfig));
    config.settings.pinHash = pinHash;
    forgetOtherYeses(config.settings.voiceURI);
    await app.setConfig(config);
    await db.gcImages();
    syncSettingsPanel(); // Settings stays open behind a reset, restore or import
    askAboutVoice(); // the new setup may name a voice nobody here has agreed to
  }

  // ----- button editor -----
  const swatchesEl = $('editor-swatches');
  const editorState = {
    button: null, slot: 0, color: null, image: null, removeImage: false,
    recording: null, removeRecording: false, recorder: null, waitingForMic: false, recordingToken: null, // v4 recorded voice
  };

  function buildSwatches() {
    swatchesEl.textContent = '';
    const none = document.createElement('button');
    none.type = 'button';
    none.className = 'swatch none';
    none.textContent = 'none';
    none.addEventListener('click', () => selectColor(null));
    swatchesEl.appendChild(none);
    for (const color of PALETTE) {
      const swatch = document.createElement('button');
      swatch.type = 'button';
      swatch.className = 'swatch';
      swatch.style.background = color;
      swatch.dataset.color = color;
      swatch.setAttribute('aria-label', `Color ${color}`);
      swatch.addEventListener('click', () => selectColor(color));
      swatchesEl.appendChild(swatch);
    }
  }
  buildSwatches();

  // New buttons pre-select the board's least-used palette color: variety for
  // free while a caregiver builds a board fast, still one tap to change/clear.
  function suggestColor(board) {
    if (!board) return null;
    const counts = new Map(PALETTE.map((color) => [color, 0]));
    for (const b of board.buttons) {
      if (counts.has(b.color)) counts.set(b.color, counts.get(b.color) + 1);
    }
    return PALETTE.reduce((best, color) => (counts.get(color) < counts.get(best) ? color : best));
  }

  function selectColor(color) {
    editorState.color = color;
    for (const swatch of swatchesEl.children) {
      swatch.classList.toggle('selected', (swatch.dataset.color ?? null) === color);
    }
    renderPreview();
  }

  function renderPreview() {
    const preview = $('editor-preview');
    preview.textContent = '';
    preview.style.background = editorState.color ?? 'var(--tile-bg)';
    let url = null;
    if (editorState.image) url = editorState.image.previewURL;
    else if (!editorState.removeImage && editorState.button?.imageKey) {
      url = app.imageURL(editorState.button.imageKey);
    }
    if (url) {
      const img = document.createElement('img');
      img.src = url;
      img.alt = '';
      preview.appendChild(img);
    }
    const label = document.createElement('span');
    label.className = 'tile-label';
    label.textContent = $('editor-label').value || '…';
    preview.appendChild(label);
    preview.classList.toggle('text-only', !url);
    $('editor-remove-photo').hidden = !url;
  }

  async function pickImage(file) {
    if (!file) return;
    if (!localStorage.getItem(PHOTO_NOTE_KEY)) {
      localStorage.setItem(PHOTO_NOTE_KEY, '1');
      await infoDialog('About photos',
        'Photos stay on this device only. They are included in backup files you '
        + 'export, so keep that in mind for sensitive images.');
    }
    try {
      const blob = await downscaleImage(file);
      if (editorState.image) URL.revokeObjectURL(editorState.image.previewURL);
      editorState.image = { blob, previewURL: URL.createObjectURL(blob) };
      editorState.removeImage = false;
      renderPreview();
    } catch {
      await infoDialog('Photo problem', 'That image could not be read. Try a different photo.');
    }
  }

  async function downscaleImage(file) {
    const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const scale = Math.min(1, 800 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    return new Promise((resolve, reject) => {
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('encode failed'))), 'image/jpeg', 0.8);
    });
  }

  $('editor-camera').addEventListener('change', (e) => pickImage(e.target.files[0]));
  $('editor-gallery').addEventListener('change', (e) => pickImage(e.target.files[0]));
  $('editor-remove-photo').addEventListener('click', () => {
    if (editorState.image) URL.revokeObjectURL(editorState.image.previewURL);
    editorState.image = null;
    editorState.removeImage = true;
    renderPreview();
  });
  $('editor-label').addEventListener('input', renderPreview);
  // Test plays what a tap will play: the recording if there is one, else TTS.
  $('editor-test').addEventListener('click', () => {
    const text = $('editor-spoken').value || $('editor-label').value;
    const url = currentRecordingURL();
    if (url) playClip(url, text, app.getConfig().settings);
    else if (voiceFor(app.getConfig().settings).voice) speak(text, app.getConfig().settings);
    else $('editor-recording-status').textContent = 'No voice is on. Record your own here, or choose one in Settings.';
  });

  // ----- recorded voice -----
  function currentRecordingURL() {
    if (editorState.recording) return editorState.recording.previewURL;
    if (!editorState.removeRecording && editorState.button?.audioKey) {
      return app.imageURL(editorState.button.audioKey);
    }
    return null;
  }

  function renderRecording(status = '') {
    const has = !!currentRecordingURL();
    const live = !!editorState.recorder;
    $('editor-record').textContent = live ? 'Stop' : (has ? 'Record again' : 'Record voice');
    $('editor-record').disabled = editorState.waitingForMic; // no second mic request
    $('editor-play-recording').hidden = !has || live;
    $('editor-remove-recording').hidden = !has || live;
    $('editor-recording-status').textContent = status;
  }

  function showRecordingError(message) {
    const el = $('editor-recording-error');
    el.textContent = message;
    el.hidden = !message;
  }

  // Abandon any take in progress (or a mic request still pending): the
  // token makes a late getUserMedia or onstop land on nobody.
  function abandonRecording() {
    editorState.recordingToken = null;
    editorState.recorder?.stop();
    editorState.recorder = null;
    editorState.waitingForMic = false;
  }

  function discardPendingRecording() {
    abandonRecording();
    if (editorState.recording) URL.revokeObjectURL(editorState.recording.previewURL);
    editorState.recording = null;
  }

  function keepTake(blob) {
    if (!blob) return false;
    if (editorState.recording) URL.revokeObjectURL(editorState.recording.previewURL);
    editorState.recording = { blob, previewURL: URL.createObjectURL(blob) };
    editorState.removeRecording = false;
    return true;
  }

  $('editor-record').addEventListener('click', async () => {
    if (editorState.recorder) {
      editorState.recorder.stop();
      return;
    }
    if (editorState.waitingForMic) return;
    showRecordingError('');
    stopSpeech();
    const token = {};
    editorState.recordingToken = token;
    editorState.waitingForMic = true;
    // The permission prompt (browser or OS) can sit unanswered; say so.
    renderRecording('Waiting for the microphone…');
    let take;
    try {
      take = await startRecording();
    } catch (err) {
      if (editorState.recordingToken !== token) return;
      editorState.waitingForMic = false;
      if (!(err instanceof MicUnavailableError)) throw err;
      console.warn('[ButtonGriddle] microphone unavailable', err);
      showRecordingError("Recording needs microphone access. You can allow it in the browser's site settings.");
      renderRecording();
      return;
    }
    if (editorState.recordingToken !== token) {
      take.stop(); // editor closed while the prompt was up: release the mic
      return;
    }
    editorState.waitingForMic = false;
    editorState.recorder = take;
    renderRecording(`Recording… (stops by itself at ${MAX_RECORDING_MS / 1000} seconds)`);
    const blob = await take.done;
    if (editorState.recordingToken !== token || editorState.recorder !== take) return;
    editorState.recorder = null;
    renderRecording(keepTake(blob) ? 'Recording ready. Save to keep it.' : 'Nothing was recorded. Try again.');
  });
  $('editor-play-recording').addEventListener('click', () => {
    const url = currentRecordingURL();
    const text = $('editor-spoken').value || $('editor-label').value;
    if (url) playClip(url, text, app.getConfig().settings);
  });
  $('editor-remove-recording').addEventListener('click', () => {
    discardPendingRecording();
    editorState.removeRecording = true;
    renderRecording('Recording removed. Save to confirm.');
  });

  async function openEditor(button, slot) {
    editorState.button = button;
    editorState.slot = slot;
    editorState.image = null;
    editorState.removeImage = false;
    abandonRecording();
    editorState.recording = null;
    editorState.removeRecording = false;
    showRecordingError('');
    renderRecording();
    $('editor-title').textContent = button ? 'Edit button' : 'New button';
    $('editor-library').hidden = !!button; // library only makes sense for new buttons
    $('editor-label').value = button?.label ?? '';
    $('editor-spoken').value = button?.spokenText ?? '';
    $('editor-camera').value = '';
    $('editor-gallery').value = '';
    $('editor-delete').hidden = !button;
    selectColor(button ? (button.color ?? null) : suggestColor(app.getActiveBoard()));

    const result = await showDialog($('dlg-editor'));
    stopSpeech();
    // Save mid-take keeps what was recorded so far; any other close abandons it.
    const liveTake = editorState.recorder;
    if (result === 'ok' && liveTake) {
      editorState.recorder = null;
      editorState.recordingToken = null;
      liveTake.stop();
      keepTake(await liveTake.done);
    }
    abandonRecording();
    const pendingImage = editorState.image;
    const pendingRecording = editorState.recording;
    editorState.recording = null;
    if (result !== 'ok') {
      if (pendingImage) URL.revokeObjectURL(pendingImage.previewURL);
      if (pendingRecording) URL.revokeObjectURL(pendingRecording.previewURL);
      if (result === 'library') return openLibrary(slot);
      return;
    }

    const board = app.getActiveBoard();
    const label = $('editor-label').value.trim();
    if (!board || !label) return;
    const spokenText = $('editor-spoken').value.trim() || label;

    let imageKey = button?.imageKey ?? null;
    if (editorState.removeImage) imageKey = null;
    let audioKey = button?.audioKey ?? null;
    if (editorState.removeRecording) audioKey = null;
    try {
      if (pendingRecording) {
        URL.revokeObjectURL(pendingRecording.previewURL);
        audioKey = `aud-${crypto.randomUUID()}`;
        await db.putImage(audioKey, pendingRecording.blob); // shared media store
        app.addImageURL(audioKey, pendingRecording.blob);
      }
      if (pendingImage) {
        // Revoke up front — addImageURL mints its own URL from the blob, and
        // revoking here can't leak if putImage throws below.
        URL.revokeObjectURL(pendingImage.previewURL);
        imageKey = `img-${crypto.randomUUID()}`;
        await db.putImage(imageKey, pendingImage.blob);
        app.addImageURL(imageKey, pendingImage.blob);
      }

      if (button) {
        Object.assign(button, { label, spokenText, color: editorState.color, imageKey, audioKey });
      } else {
        fitSlot(board, slot);
        board.buttons.push(newButton({
          label, spokenText, color: editorState.color, imageKey, audioKey, slot,
        }));
      }
      await app.save();
      await db.gcImages();
      app.render();
    } catch (err) {
      // A caregiver's edit must never vanish silently (this bit us on iOS:
      // WebKit rejected Blob puts and the button was quietly dropped).
      console.error('[ButtonGriddle] button save failed', err);
      await infoDialog('Save problem',
        'The button could not be saved. Please try again — if it keeps failing, try without a photo.');
    }
  }

  // ----- library picker -----
  // Copies, never links: a pick becomes a fresh button on this board. Only
  // the photo and recording blobs are shared (same keys — gcImages refcounts
  // across boards), so duplicating a button costs metadata, not storage.
  $('editor-library').addEventListener('click', () => $('dlg-editor').close('library'));

  async function openLibrary(slot) {
    const list = $('library-list');
    list.textContent = '';
    let chosen = null;

    const makeItem = (source, hint) => {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'library-item';
      const url = source.imageKey ? app.imageURL(source.imageKey) : null;
      if (url) {
        const img = document.createElement('img');
        img.src = url;
        img.alt = '';
        item.appendChild(img);
      } else {
        const dot = document.createElement('span');
        dot.className = 'library-dot';
        if (source.color) dot.style.background = source.color;
        item.appendChild(dot);
      }
      const text = document.createElement('span');
      text.className = 'library-text';
      const label = document.createElement('span');
      label.className = 'library-label';
      label.textContent = source.label;
      const detail = document.createElement('span');
      detail.className = 'library-spoken';
      detail.textContent = hint;
      text.append(label, detail);
      item.appendChild(text);
      item.addEventListener('click', () => {
        chosen = source;
        $('dlg-library').close('ok');
      });
      return item;
    };

    const addSection = (title, entries) => {
      if (!entries.length) return;
      const heading = document.createElement('p');
      heading.className = 'section-label';
      heading.textContent = title;
      list.appendChild(heading);
      entries.forEach((entry) => list.appendChild(entry));
    };

    // Buttons already built on this device come first — they carry the
    // client's real photos and phrasing, which beats any curated text.
    addSection('On your boards', app.getConfig().boards.flatMap((board) =>
      board.buttons.map((b) => makeItem(b, `“${b.spokenText}” — ${board.name}`))));
    for (const { category, items } of BUTTON_LIBRARY) {
      addSection(category, items.map((item) => makeItem(item, `“${item.spokenText}”`)));
    }

    const result = await showDialog($('dlg-library'));
    if (result !== 'ok' || !chosen) return;
    const board = app.getActiveBoard();
    if (!board) return;
    fitSlot(board, slot);
    board.buttons.push(newButton({
      label: chosen.label,
      spokenText: chosen.spokenText,
      color: chosen.color ?? null,
      imageKey: chosen.imageKey ?? null,
      audioKey: chosen.audioKey ?? null,
      slot,
    }));
    await app.save();
    app.render();
  }

  $('editor-delete').addEventListener('click', async () => {
    $('dlg-editor').close('cancel');
    const button = editorState.button;
    const confirmed = await confirmAction({
      title: 'Delete button',
      message: `Delete "${button.label}"? You can undo with Restore previous version in Settings.`,
      okLabel: 'Delete',
    });
    if (!confirmed) return;
    const board = app.getActiveBoard();
    await db.pushSnapshot(app.getConfig(), `delete ${button.label}`);
    board.buttons = board.buttons.filter((b) => b.id !== button.id);
    await app.save();
    await db.gcImages();
    app.render();
  });

  // ----- board edit callbacks (used by renderBoard via app) -----
  // Drag ended on a cell — occupied cells swap, empty cells just take it.
  function moveToSlot(button, slot) {
    if (!Number.isInteger(slot)) return app.render();
    const occupant = app.getActiveBoard().buttons.find((b) => b.slot === slot && b.id !== button.id);
    if (occupant) occupant.slot = button.slot;
    button.slot = slot;
    app.save();
    app.render();
  }

  function toggleVisible(button) {
    button.visible = !button.visible;
    app.save();
    app.render();
  }

  // ----- settings panel -----
  const rateEl = $('set-rate');
  const holdEl = $('set-hold');
  const debounceEl = $('set-debounce');

  let voiceList = [];
  let askingAboutVoice = false;
  onVoices((voices) => {
    voiceList = voices;
    const select = $('set-voice');
    select.textContent = '';
    select.appendChild(new Option('', ''));
    for (const voice of voices) {
      select.appendChild(new Option(`${voice.name} (${voice.lang})${voiceMark(voice)}`, voice.voiceURI));
    }
    syncVoice();
    askAboutVoice();
  });

  // Shows the voice that really speaks, which isn't always the saved one: a
  // backup can name a voice this tablet lacks, or one nobody here agreed to.
  function syncVoice() {
    const { voiceURI } = app.getConfig().settings;
    const { voice, automatic } = voiceFor(app.getConfig().settings);
    const select = $('set-voice');
    if (select.options.length) select.options[0].text = automatic ? 'Automatic (stays on this tablet)' : 'No voice, recordings only';
    select.value = voice && voice.voiceURI === voiceURI ? voiceURI : '';
    const note = $('set-voice-note');
    const silent = voiceList.length
      ? 'Only recorded buttons make sound. Choose a voice, or record your own.'
      : 'This tablet has no voices, so only recorded buttons make sound.';
    note.textContent = [voice ? '' : silent, explainList(voiceList)].filter(Boolean).join(' ');
    note.hidden = !note.textContent;
  }

  // Explains a voice that may use the internet. Closing it any way but
  // "Use this voice" keeps the words on the tablet.
  async function agreeToVoice(voice, { needsPasscode = false } = {}) {
    const { use, keepLabel, keep } = voiceChoices(voice, voiceFor(app.getConfig().settings).voice);
    $('voice-use').textContent = use;
    $('voice-keep').textContent = keep;
    $('voice-keep-label').textContent = keepLabel;
    $('voice-keep-btn').textContent = keepLabel;
    while (await showDialog($('dlg-voice')) === 'ok') {
      // Backing out of the passcode returns to the question, so nobody
      // answers for the caregiver by accident.
      if (needsPasscode && app.getConfig().settings.pinHash && !await requirePin()) continue;
      saveAnswer(voice.voiceURI, true);
      return true;
    }
    saveAnswer(voice.voiceURI, false);
    return false;
  }

  // Only when there is nothing else to speak with, and not after a Keep. A
  // yes doesn't settle it: a reset forgets the voice, so it asks again.
  async function askAboutVoice() {
    if (askingAboutVoice) return;
    const { ask } = voiceFor(app.getConfig().settings);
    if (!ask || saidKeep(ask.voiceURI)) return;
    const open = document.querySelector('dialog[open]');
    if (open) {
      open.addEventListener('close', askAboutVoice, { once: true });
      return;
    }
    askingAboutVoice = true;
    try {
      if (await agreeToVoice(ask, { needsPasscode: true })) {
        app.getConfig().settings.voiceURI = ask.voiceURI;
        forgetOtherYeses(ask.voiceURI);
        await app.save();
      }
    } finally {
      askingAboutVoice = false;
    }
    syncVoice();
  }

  $('set-voice').addEventListener('change', async () => {
    const { settings } = app.getConfig();
    const picked = voiceList.find((voice) => voice.voiceURI === $('set-voice').value);
    if (picked && voiceKind(picked) !== 'tablet' && !saidYes(picked.voiceURI) && !await agreeToVoice(picked)) {
      syncVoice();
      return;
    }
    settings.voiceURI = picked?.voiceURI ?? null;
    forgetOtherYeses(settings.voiceURI);
    // "No voice" is an answer too: don't ask again at the next start.
    const { ask } = voiceFor(settings);
    if (ask) saveAnswer(ask.voiceURI, false);
    await app.save();
    syncVoice();
  });

  function syncSettingsPanel() {
    const { settings } = app.getConfig();
    // Layout is per-board since v2; the section only appears with a board open.
    const board = app.getActiveBoard();
    $('set-grid-wrap').hidden = !board;
    if (board) {
      $('set-cols').value = board.gridCols;
      $('set-rows').value = board.gridRows;
    }
    $('set-strip').checked = settings.sentenceStrip;
    $('set-check').checked = settings.checkScreen;
    syncVoice();
    rateEl.value = settings.speechRate;
    holdEl.value = settings.holdMs;
    debounceEl.value = settings.debounceMs;
    $('set-rate-value').textContent = `${settings.speechRate}×`;
    $('set-hold-value').textContent = settings.holdMs ? `${settings.holdMs / 1000}s` : 'off';
    $('set-debounce-value').textContent = `${debounceEl.value} ms`;
  }

  function openSettings() {
    syncSettingsPanel();
    syncStorageNote();
    showDialog($('dlg-settings'));
  }

  // Deliberate updates: section appears only when a new version is waiting.
  // "Update now" stays disabled until a backup export succeeds this session —
  // the same lock-it-in habit as handing over the tablet.
  app.onUpdateReady(() => { $('update-section').hidden = false; });
  $('update-backup').addEventListener('click', async () => {
    if (await exportBackupWithFeedback()) $('update-apply').disabled = false;
  });
  $('update-apply').addEventListener('click', () => app.applyUpdate());

  // Storage health, refreshed each time Settings opens. Persisted storage is
  // the browser's promise not to auto-evict IndexedDB under disk pressure —
  // without it, an unused tablet can silently lose every board and photo.
  async function syncStorageNote() {
    const note = $('storage-note');
    if (!navigator.storage?.persisted) { note.hidden = true; return; }
    try {
      const persisted = await navigator.storage.persisted();
      const { usage } = await navigator.storage.estimate?.() ?? {};
      const size = usage ? ` Boards and photos use ${formatBytes(usage)}.` : '';
      note.classList.toggle('warning', !persisted);
      note.textContent = persisted
        ? `Storage protected: this device won't automatically clear boards.${size}`
        : `⚠ Storage not protected: if the tablet runs very low on space, the browser may erase boards and photos. Keep an exported backup somewhere safe.${size}`;
      note.hidden = false;
    } catch {
      note.hidden = true;
    }
  }

  function formatBytes(bytes) {
    if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
    if (bytes >= 1024 * 1024) return `${Math.round(bytes / (1024 * 1024))} MB`;
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }

  // Settings apply live — the board behind the dialog is the preview.
  const applySetting = (mutate) => async () => {
    mutate(app.getConfig().settings);
    await app.save();
    syncSettingsPanel();
    app.render();
  };
  const applyBoardSetting = (mutate) => async () => {
    const board = app.getActiveBoard();
    if (!board) return;
    mutate(board);
    await app.save();
    syncSettingsPanel();
    app.render();
  };
  $('set-cols').addEventListener('change', applyBoardSetting((b) => { b.gridCols = clamp($('set-cols').value, 1, 8); }));
  $('set-rows').addEventListener('change', applyBoardSetting((b) => { b.gridRows = clamp($('set-rows').value, 1, 8); }));
  $('set-strip').addEventListener('change', applySetting((s) => { s.sentenceStrip = $('set-strip').checked; }));
  $('set-check').addEventListener('change', applySetting((s) => { s.checkScreen = $('set-check').checked; }));
  rateEl.addEventListener('change', applySetting((s) => { s.speechRate = Number(rateEl.value); }));
  holdEl.addEventListener('change', applySetting((s) => { s.holdMs = Number(holdEl.value); }));
  debounceEl.addEventListener('change', applySetting((s) => { s.debounceMs = Number(debounceEl.value); }));

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, Number(value) || min));
  }

  $('set-change-pin').addEventListener('click', async () => {
    const pin = await askNewPin('Choose a new 4-digit passcode.');
    if (!pin) return;
    app.getConfig().settings.pinHash = await sha256Hex(pin);
    await app.save();
  });

  // Dev-only while field testing: wipe IndexedDB, localStorage, caches, and
  // the service worker so this device matches a first visit to the website.
  $('set-reset-app').addEventListener('click', async () => {
    const confirmed = await confirmAction({
      title: 'Reset app (development only)',
      message: 'This erases every board, photo, snapshot, and setting on this device — '
        + 'including the passcode — and reloads the app fresh from the website.',
      okLabel: 'Erase everything',
      word: 'ERASE',
    });
    if (!confirmed) return;
    try {
      await db.destroyDb();
      localStorage.clear();
      if ('serviceWorker' in navigator) {
        const regs = await navigator.serviceWorker.getRegistrations();
        await Promise.all(regs.map((reg) => reg.unregister()));
      }
      if ('caches' in window) {
        const keys = await caches.keys();
        await Promise.all(keys.map((key) => caches.delete(key)));
      }
    } catch (err) {
      console.error('[ButtonGriddle] app reset failed', err);
      await infoDialog('Reset problem',
        'Something on this device refused to be erased. Reloading anyway — '
        + 'if the app is in a bad state, clear site data in Chrome settings.');
    }
    location.reload();
  });

  $('set-export').addEventListener('click', () => exportBackupWithFeedback());

  // Backup passphrase dialog. Export (choosing) asks twice and stays
  // disabled until both match; import (opening) asks once. For export, the
  // dialog stays open showing "Encrypting…" until work() settles, because
  // key derivation takes a moment on a slow tablet.
  async function askBackupPassphrase({ choosing, error = '', work = null }) {
    const dlg = $('dlg-passphrase');
    const input = $('passphrase-input');
    const again = $('passphrase-again');
    const ok = $('passphrase-ok');
    const status = $('passphrase-status');
    $('passphrase-title').textContent = choosing ? 'Protect this backup' : 'Open backup';
    $('passphrase-hint').textContent = choosing
      ? 'The backup is encrypted with this passphrase. Write this down. '
        + 'Nobody can recover a forgotten passphrase, including us.'
      : 'Enter the passphrase this backup was saved with.';
    ok.textContent = choosing ? 'Export' : 'Open';
    input.value = '';
    again.value = '';
    again.hidden = !choosing;
    input.autocomplete = choosing ? 'new-password' : 'current-password';
    status.textContent = '';
    $('passphrase-error').textContent = error;
    $('passphrase-error').hidden = !error;
    const sync = () => {
      ok.disabled = choosing && (input.value.length < 8 || input.value !== again.value);
    };
    sync();
    input.addEventListener('input', sync);
    again.addEventListener('input', sync);

    let passphrase = null;
    let busy = false;
    const onSubmit = async (e) => {
      if (e.submitter?.value !== 'ok') return;
      passphrase = input.value;
      if (!work) return; // let the dialog close
      e.preventDefault();
      busy = true;
      ok.disabled = true;
      status.textContent = 'Encrypting…';
      try {
        await work(passphrase);
      } finally {
        busy = false;
        dlg.close('ok');
      }
    };
    // Escape mid-encrypt would report "cancelled" while the file still saves.
    const onCancel = (e) => { if (busy) e.preventDefault(); };
    const form = $('passphrase-form');
    form.addEventListener('submit', onSubmit);
    dlg.addEventListener('cancel', onCancel);
    const result = await showDialog(dlg);
    form.removeEventListener('submit', onSubmit);
    dlg.removeEventListener('cancel', onCancel);
    input.removeEventListener('input', sync);
    again.removeEventListener('input', sync);
    ok.disabled = false;
    input.value = '';
    again.value = '';
    return result === 'ok' ? passphrase : null;
  }

  // Export must never fail silently — it's the safety net for updates and
  // resets, and a dead-looking button here means a caregiver skips the backup.
  async function exportBackupWithFeedback() {
    let failed = null;
    const passphrase = await askBackupPassphrase({
      choosing: true,
      work: async (chosen) => {
        try {
          await exportBoard(app.getConfig(), chosen);
        } catch (err) {
          failed = err;
        }
      },
    });
    if (passphrase == null) return false;
    if (failed) {
      console.error('[ButtonGriddle] backup export failed', failed);
      await infoDialog('Export problem',
        'The backup could not be created. Please try again — if it keeps failing, restart the app first.');
      return false;
    }
    return true;
  }

  $('set-import').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    let result;
    try {
      result = await parsePackageFile(file, (error) => askBackupPassphrase({ choosing: false, error }));
    } catch (err) {
      console.error('[ButtonGriddle] backup import failed', err);
      result = { ok: false, errors: ['That file could not be read as a backup.'] };
    }
    if (result.cancelled) return;
    if (!result.ok) {
      await infoDialog('Import failed', result.errors.join(' '));
      return;
    }
    const confirmed = await confirmAction({
      title: 'Replace board',
      message: 'Replace the current board with the imported one? It also becomes the new '
        + '"original setup". The current board is kept as a restorable snapshot.',
      okLabel: 'Replace',
    });
    if (!confirmed) return;
    await db.putBoard('baseline', result.config);
    await applyReplacement(result.config, 'import');
    app.render();
  });

  $('set-save-baseline').addEventListener('click', async () => {
    const config = structuredClone(app.getConfig());
    config.settings.pinHash = null;
    await db.putBoard('baseline', config);
    await infoDialog('Saved', 'This board is now the "original setup" that Reset returns to.');
  });

  $('set-reset-baseline').addEventListener('click', async () => {
    const confirmed = await confirmAction({
      title: 'Reset to original setup',
      message: 'This puts the board back to its original setup. The current board is kept '
        + 'as a restorable snapshot.',
      okLabel: 'Reset',
      word: 'RESET',
    });
    if (!confirmed) return;
    await applyReplacement(await baselineOrStarter(), 'reset to baseline');
    app.render();
  });

  $('set-restore-snapshot').addEventListener('click', async () => {
    const snapshot = await db.latestSnapshot();
    if (!snapshot) {
      await infoDialog('Nothing to restore', 'No previous version has been saved yet.');
      return;
    }
    const confirmed = await confirmAction({
      title: 'Restore previous version',
      message: `Go back to the board as it was before "${snapshot.reason}"?`,
      okLabel: 'Restore',
    });
    if (!confirmed) return;
    await applyReplacement(snapshot.config, 'restore snapshot');
    app.render();
  });

  // ----- board editor (home screen: add / rename / color / delete) -----
  const boardSwatchesEl = $('board-swatches');
  const boardEditorState = { board: null, color: null };

  function buildBoardSwatches() {
    boardSwatchesEl.textContent = '';
    const none = document.createElement('button');
    none.type = 'button';
    none.className = 'swatch none';
    none.textContent = 'none';
    none.addEventListener('click', () => selectBoardColor(null));
    boardSwatchesEl.appendChild(none);
    for (const color of PALETTE) {
      const swatch = document.createElement('button');
      swatch.type = 'button';
      swatch.className = 'swatch';
      swatch.style.background = color;
      swatch.dataset.color = color;
      swatch.setAttribute('aria-label', `Color ${color}`);
      swatch.addEventListener('click', () => selectBoardColor(color));
      boardSwatchesEl.appendChild(swatch);
    }
  }
  buildBoardSwatches();

  function selectBoardColor(color) {
    boardEditorState.color = color;
    for (const swatch of boardSwatchesEl.children) {
      swatch.classList.toggle('selected', (swatch.dataset.color ?? null) === color);
    }
  }

  async function openBoardEditor(board) {
    boardEditorState.board = board;
    $('board-title').textContent = board ? 'Board settings' : 'New board';
    $('board-name').value = board?.name ?? '';
    // Never orphan the device on zero boards — the last one can't be deleted.
    $('board-delete').hidden = !board || app.getConfig().boards.length <= 1;
    selectBoardColor(board?.color ?? null);

    const result = await showDialog($('dlg-board'));
    if (result !== 'ok') return;
    const name = $('board-name').value.trim();
    if (!name) return;

    if (board) {
      Object.assign(board, { name, color: boardEditorState.color });
      await app.save();
      app.render();
    } else {
      const created = newBoard({ name, color: boardEditorState.color });
      app.getConfig().boards.push(created);
      await app.save();
      app.openBoard(created.id); // straight into the empty board to add buttons
    }
  }

  $('board-delete').addEventListener('click', async () => {
    $('dlg-board').close('cancel');
    const board = boardEditorState.board;
    const confirmed = await confirmAction({
      title: 'Delete board',
      message: `Delete "${board.name}" and its ${board.buttons.length} buttons? `
        + 'You can undo with Restore previous version in Settings.',
      okLabel: 'Delete',
    });
    if (!confirmed) return;
    const config = app.getConfig();
    await db.pushSnapshot(config, `delete board ${board.name}`);
    config.boards = config.boards.filter((b) => b.id !== board.id);
    await app.save();
    await db.gcImages();
    app.render();
  });

  return { openEditor, openBoardEditor, moveToSlot, toggleVisible };
}
