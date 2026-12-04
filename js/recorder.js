// Microphone capture for recorded-voice buttons. MediaRecorder picks the
// platform's own format (WebM/Opus in Chrome, MP4/AAC in Safari). The blob
// type drops codec parameters so it survives the data-URL round trip in
// backups. The mic is only requested when someone taps Record.

export const MAX_RECORDING_MS = 10_000;

export class MicUnavailableError extends Error {}

// Starts recording once the mic is live. Returns { stop, done }: done
// resolves to the finished Blob (or null if nothing was captured) after
// stop() or the 10-second cap, whichever comes first.
export async function startRecording() {
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
    throw new MicUnavailableError('no recording support');
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (err) {
    throw new MicUnavailableError(err.message);
  }
  const releaseMic = () => stream.getTracks().forEach((track) => track.stop());
  let recorder;
  try {
    recorder = new MediaRecorder(stream);
  } catch (err) {
    releaseMic(); // never leave the mic indicator on after a failure
    throw new MicUnavailableError(err.message);
  }
  const chunks = [];
  const stop = () => {
    if (recorder.state !== 'inactive') recorder.stop();
  };
  const done = new Promise((resolve) => {
    recorder.ondataavailable = (e) => {
      if (e.data.size) chunks.push(e.data);
    };
    recorder.onstop = () => {
      clearTimeout(timer);
      releaseMic();
      resolve(chunks.length ? new Blob(chunks, { type: audioType(recorder, chunks) }) : null);
    };
  });
  const timer = setTimeout(stop, MAX_RECORDING_MS);
  try {
    recorder.start();
  } catch (err) {
    clearTimeout(timer);
    releaseMic();
    throw new MicUnavailableError(err.message);
  }
  return { stop, done };
}

// Some engines label audio-only captures as video/mp4 or video/webm; import
// only accepts audio/*, so relabel here to keep export and import agreeing.
function audioType(recorder, chunks) {
  const type = (recorder.mimeType || chunks[0]?.type || 'audio/webm').split(';')[0];
  return type.startsWith('audio/') ? type : `audio/${type.split('/')[1] || 'webm'}`;
}
