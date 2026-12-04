// Backup encryption: passphrase → PBKDF2-SHA256 → AES-GCM, all Web Crypto.
// Built into every browser and Node, so no dependency, and pure (no DOM,
// no IndexedDB) so node --test covers it. The envelope format is a
// contract: the native app and any iCloud backup will read the same files.

export const ENVELOPE_FORMAT = 'buttongriddle-encrypted';
const VERSION = 1;
const KDF = 'PBKDF2-SHA256';
export const ITERATIONS = 600_000; // OWASP's PBKDF2-SHA256 floor
// Iterations come from the file on decrypt; bound them so a hand-edited
// envelope can't hang the app (too high) or weaken the key (too low).
const MIN_ITERATIONS = 100_000;
const MAX_ITERATIONS = 5_000_000;
export const MIN_PASSPHRASE = 8;
const SALT_BYTES = 16;
const IV_BYTES = 12;

export const WRONG_PASSPHRASE = "That passphrase didn't open this backup.";
export const NEEDS_NEWER_APP = 'This backup needs a newer version of the app.';

// Thrown for every decrypt failure; `code` lets the UI tell retryable
// (wrong passphrase) from final (unsupported file) without string matching.
export class BackupDecryptError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function isEncryptedEnvelope(value) {
  return !!value && typeof value === 'object' && value.format === ENVELOPE_FORMAT;
}

export async function encryptPackage(pkg, passphrase, { iterations = ITERATIONS } = {}) {
  // Enforced here, not just in the dialog, so every future caller
  // (native app, iCloud backup) gets the same floor.
  if (typeof passphrase !== 'string' || passphrase.length < MIN_PASSPHRASE) {
    throw new RangeError(`Passphrase must be at least ${MIN_PASSPHRASE} characters.`);
  }
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const header = { format: ENVELOPE_FORMAT, version: VERSION, kdf: KDF, iterations };
  const key = await deriveKey(passphrase, salt, iterations);
  const plaintext = new TextEncoder().encode(JSON.stringify(pkg));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: headerBytes(header) }, key, plaintext);
  return {
    ...header,
    salt: toBase64(salt),
    iv: toBase64(iv),
    ciphertext: toBase64(new Uint8Array(ciphertext)),
  };
}

export async function decryptEnvelope(envelope, passphrase) {
  if (envelope.version !== VERSION || envelope.kdf !== KDF
    || !Number.isInteger(envelope.iterations)
    || envelope.iterations < MIN_ITERATIONS || envelope.iterations > MAX_ITERATIONS) {
    throw new BackupDecryptError('unsupported', NEEDS_NEWER_APP);
  }
  const salt = fromBase64(envelope.salt);
  const iv = fromBase64(envelope.iv);
  const ciphertext = fromBase64(envelope.ciphertext);
  if (salt?.length !== SALT_BYTES || iv?.length !== IV_BYTES || !ciphertext) {
    throw new BackupDecryptError('wrong-passphrase', WRONG_PASSPHRASE);
  }
  const header = {
    format: ENVELOPE_FORMAT, version: envelope.version, kdf: envelope.kdf, iterations: envelope.iterations,
  };
  let plaintext;
  try {
    const key = await deriveKey(passphrase, salt, envelope.iterations);
    plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: headerBytes(header) }, key, ciphertext);
  } catch {
    // AES-GCM can't tell a wrong key from a tampered byte; both land here.
    throw new BackupDecryptError('wrong-passphrase', WRONG_PASSPHRASE);
  }
  try {
    return JSON.parse(new TextDecoder().decode(plaintext));
  } catch {
    throw new BackupDecryptError('unreadable', 'This backup opened but its contents are damaged.');
  }
}

async function deriveKey(passphrase, salt, iterations) {
  const material = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

// The header rides along as AES-GCM additional data, so editing version,
// kdf or iterations in the file fails authentication.
function headerBytes(header) {
  return new TextEncoder().encode(
    `${header.format}|${header.version}|${header.kdf}|${header.iterations}`);
}

// Chunked so a backup with many photos doesn't blow the argument limit
// of String.fromCharCode.
function toBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function fromBase64(text) {
  if (typeof text !== 'string') return null;
  try {
    const binary = atob(text);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}
