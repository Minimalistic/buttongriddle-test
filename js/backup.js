// Board packages: the export/import format, and (later) the contract a
// provisioning portal will emit. Images travel inline as base64 data URLs.
import { validatePackage, imageKeysInConfig, audioKeysInConfig } from './schema.js';
import { encryptPackage, decryptEnvelope, isEncryptedEnvelope, BackupDecryptError } from './crypto.js';
import * as db from './db.js';

// Pure package assembly, exported for tests: this shape IS the backup file
// format, and the pinHash strip is a contract — PIN stays on the device.
export function buildPackage(config, images, audio = {}) {
  return {
    schemaVersion: config.schemaVersion,
    settings: { ...config.settings, pinHash: null },
    boards: config.boards,
    images,
    audio,
  };
}

// Backups are always encrypted: they carry client photos, and a lost file
// should reveal nothing. Plain packages are import-only (demo, provisioning).
export async function exportBoard(config, passphrase) {
  const images = {};
  for (const key of imageKeysInConfig(config)) {
    const blob = await db.getImage(key);
    if (blob) images[key] = await blobToDataURL(blob);
  }
  const audio = {};
  for (const key of audioKeysInConfig(config)) {
    const blob = await db.getImage(key); // one blob store for photos and recordings
    if (blob) audio[key] = await blobToDataURL(blob);
  }
  const envelope = await encryptPackage(buildPackage(config, images, audio), passphrase);
  const file = new Blob([JSON.stringify(envelope)], { type: 'application/json' });
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  link.download = `griddle-backup-${new Date().toISOString().slice(0, 10)}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

// Parses + validates a package file. Returns { ok, config, errors }, or
// { ok: false, cancelled: true } if the user backs out of the passphrase.
// Encrypted backups call askPassphrase(errorText) until one opens the file;
// nothing touches IndexedDB before that. On success the images are already
// written, but the config is NOT applied — the caller owns snapshotting
// and replacing the board.
export async function parsePackageFile(file, askPassphrase) {
  let pkg;
  try {
    pkg = JSON.parse(await file.text());
  } catch {
    return { ok: false, errors: ['That file is not a readable backup (invalid JSON).'] };
  }
  if (isEncryptedEnvelope(pkg)) {
    let error = '';
    for (;;) {
      const passphrase = await askPassphrase(error);
      if (passphrase == null) return { ok: false, cancelled: true };
      try {
        pkg = await decryptEnvelope(pkg, passphrase);
        break;
      } catch (err) {
        if (!(err instanceof BackupDecryptError)) throw err;
        if (err.code !== 'wrong-passphrase') return { ok: false, errors: [err.message] };
        error = err.message;
      }
    }
  }
  const result = validatePackage(pkg);
  if (!result.ok) return result;

  // Decode everything before writing anything, so a corrupt file never
  // leaves half its media in the store.
  const blobs = [];
  for (const [key, dataURL] of Object.entries(result.images)) {
    const blob = dataURLToBlob(dataURL);
    if (!blob) return { ok: false, errors: [`Photo "${key}" in the backup is corrupted.`] };
    blobs.push([key, blob]);
  }
  for (const [key, dataURL] of Object.entries(result.audio)) {
    const blob = dataURLToBlob(dataURL);
    if (!blob) return { ok: false, errors: [`Recording "${key}" in the backup is corrupted.`] };
    blobs.push([key, blob]);
  }
  for (const [key, blob] of blobs) await db.putImage(key, blob);
  return { ok: true, config: result.config };
}

function blobToDataURL(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

// Manual decode instead of fetch(dataURL) — keeps CSP connect-src tight.
// Exported for tests only; app code goes through parsePackageFile.
export function dataURLToBlob(dataURL) {
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(dataURL);
  if (!match) return null;
  try {
    const binary = atob(match[2]);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: match[1] });
  } catch {
    return null;
  }
}
