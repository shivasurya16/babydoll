export const APP_NAME = "tracker";
export const CREDENTIAL_VERSION = 1;
export const KDF_ITERATIONS = 600000;
export const KDF_ALGORITHM = "PBKDF2";
export const KDF_HASH = "SHA-256";
export const ENCRYPTION_ALGORITHM = "AES-256-GCM";
export const PIN_PATTERN = /^\d{4}$/;

const SALT_LENGTH = 32;
const IV_LENGTH = 12;
const KEY_LENGTH = 32;
const encoder = new TextEncoder();

export function validatePin(pin) {
  return typeof pin === "string" && PIN_PATTERN.test(pin);
}

export function constantTimeEqual(left, right) {
  if (!(left instanceof Uint8Array) || !(right instanceof Uint8Array)) return false;
  let diff = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i++) {
    diff |= (left[i] || 0) ^ (right[i] || 0);
  }
  return diff === 0;
}

export function credentialAad(appName = APP_NAME, version = CREDENTIAL_VERSION) {
  return encoder.encode(`${appName}:credential:${version}`);
}

export function dataAad(recordId, version = CREDENTIAL_VERSION) {
  return encoder.encode(`${APP_NAME}:data:${version}:${String(recordId)}`);
}

function ensureCrypto() {
  if (!globalThis.crypto?.subtle || !globalThis.crypto?.getRandomValues) {
    throw new Error("Secure browser cryptography is unavailable.");
  }
}

function wipe(bytes) {
  if (bytes instanceof Uint8Array) bytes.fill(0);
}

function asBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  throw new Error("Invalid encrypted data.");
}

export async function derivePinMaterial(pin, salt) {
  ensureCrypto();
  if (!validatePin(pin)) throw new Error("PIN must contain exactly four digits.");
  const saltBytes = asBytes(salt);
  if (saltBytes.length !== SALT_LENGTH) throw new Error("Invalid PIN salt.");

  const pinBytes = encoder.encode(pin);
  let derived = null;
  let kekBytes = null;
  let passwordHash = null;
  try {
    const baseKey = await crypto.subtle.importKey("raw", pinBytes, KDF_ALGORITHM, false, ["deriveBits"]);
    derived = new Uint8Array(await crypto.subtle.deriveBits({
      name: KDF_ALGORITHM,
      hash: KDF_HASH,
      salt: saltBytes,
      iterations: KDF_ITERATIONS,
    }, baseKey, 512));
    passwordHash = derived.slice(0, KEY_LENGTH);
    kekBytes = derived.slice(KEY_LENGTH);
    const kek = await crypto.subtle.importKey(
      "raw",
      kekBytes,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );
    return { passwordHash, kek };
  } finally {
    wipe(pinBytes);
    wipe(derived);
    wipe(kekBytes);
  }
}

export async function createWrappedDek(kek, aad = credentialAad()) {
  ensureCrypto();
  const rawDek = crypto.getRandomValues(new Uint8Array(KEY_LENGTH));
  const dekIv = crypto.getRandomValues(new Uint8Array(IV_LENGTH));
  try {
    const dek = await crypto.subtle.importKey(
      "raw",
      rawDek,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );
    const wrappedDek = new Uint8Array(await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: dekIv, additionalData: asBytes(aad), tagLength: 128 },
      kek,
      rawDek
    ));
    return { dek, wrapped_dek: wrappedDek, dek_iv: dekIv };
  } finally {
    wipe(rawDek);
  }
}

export async function unwrapDek(kek, wrappedDek, dekIv, aad = credentialAad()) {
  ensureCrypto();
  const rawDek = new Uint8Array(await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: asBytes(dekIv), additionalData: asBytes(aad), tagLength: 128 },
    kek,
    asBytes(wrappedDek)
  ));
  try {
    if (rawDek.length !== KEY_LENGTH) throw new Error("Invalid wrapped data key.");
    return await crypto.subtle.importKey(
      "raw",
      rawDek,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );
  } finally {
    wipe(rawDek);
  }
}

export async function encryptBytes(dek, plaintext, aad) {
  ensureCrypto();
  const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH));
  const bytes = asBytes(plaintext);
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: asBytes(aad), tagLength: 128 },
    dek,
    bytes
  ));
  return { iv, ciphertext };
}

export async function decryptBytes(dek, ciphertext, iv, aad) {
  ensureCrypto();
  return new Uint8Array(await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: asBytes(iv), additionalData: asBytes(aad), tagLength: 128 },
    dek,
    asBytes(ciphertext)
  ));
}

export function randomSalt() {
  ensureCrypto();
  return crypto.getRandomValues(new Uint8Array(SALT_LENGTH));
}
