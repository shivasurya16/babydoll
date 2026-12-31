import {
  APP_NAME,
  CREDENTIAL_VERSION,
  KDF_ALGORITHM,
  KDF_HASH,
  KDF_ITERATIONS,
  ENCRYPTION_ALGORITHM,
  constantTimeEqual,
  credentialAad,
  dataAad,
  decryptBytes,
  derivePinMaterial,
  encryptBytes,
  randomSalt,
  unwrapDek,
  validatePin,
  createWrappedDek,
} from "./crypto.js";
import {
  CREDENTIAL_ID,
  clearFailedAttempts,
  commitGeneration,
  deleteDataRecord,
  getAttemptState,
  getCredential,
  getDataRecords,
  getGenerationRecords,
  getSecurityStatus,
  initializeSecurityStore,
  openPreviousSecurityDb,
  putDataRecord,
  recordFailedAttempt,
  retireLegacyStorageAfterMigration,
  stageGeneration,
} from "./security-store.js";

const utf8 = new TextEncoder();
const decoder = new TextDecoder();
const LOCKOUT_MS = 30000;
export const MIN_PIN_LEN = 4;
export const MAX_PIN_LEN = 4;
let activeDek = null;
let initialized = false;
let configured = false;
let unlocked = false;
let migration = null;
let legacyRecoverable = false;

function wipe(bytes) {
  if (bytes instanceof Uint8Array) bytes.fill(0);
}

function cloneWithoutBinaryFields(row) {
  const { blob, imageBlobs, enc, encPayload, encBlobs, ...metadata } = row;
  return metadata;
}

async function encryptJsonWithKey(entryId, value, dek) {
  const plaintext = utf8.encode(JSON.stringify(value));
  try {
    const encrypted = await encryptBytes(dek, plaintext, dataAad(`json:${entryId}`));
    return { iv: encrypted.iv, ct: encrypted.ciphertext };
  } finally {
    wipe(plaintext);
  }
}

async function decryptJsonWithKey(entryId, encrypted, dek) {
  const plaintext = await decryptBytes(dek, encrypted.ct, encrypted.iv, dataAad(`json:${entryId}`));
  try {
    return JSON.parse(decoder.decode(plaintext));
  } finally {
    wipe(plaintext);
  }
}

async function sealRow(recordId, row, dek) {
  const metadata = cloneWithoutBinaryFields(row);
  const encPayload = await encryptJsonWithKey(recordId, metadata, dek);
  const sourceBlobs = Array.isArray(row.imageBlobs) && row.imageBlobs.length
    ? row.imageBlobs
    : row.blob && row.images?.[0] ? [{ id: row.images[0].id, blob: row.blob }] : [];
  const encBlobs = [];
  for (const item of sourceBlobs) {
    if (!item?.id || !item.blob) continue;
    const raw = new Uint8Array(await item.blob.arrayBuffer());
    try {
      const encrypted = await encryptBytes(dek, raw, dataAad(`blob:${recordId}:${item.id}`));
      encBlobs.push({ id: item.id, iv: encrypted.iv, ct: encrypted.ciphertext, type: item.blob.type || "image/png" });
    } finally {
      wipe(raw);
    }
  }
  return { id: String(recordId), enc: 2, encPayload, encBlobs };
}

async function unsealRow(recordId, encryptedRow, dek) {
  const metadata = await decryptJsonWithKey(recordId, encryptedRow.encPayload, dek);
  const imageBlobs = [];
  for (const item of encryptedRow.encBlobs || []) {
    const bytes = await decryptBytes(dek, item.ct, item.iv, dataAad(`blob:${recordId}:${item.id}`));
    try {
      imageBlobs.push({ id: item.id, blob: new Blob([bytes], { type: item.type || "image/png" }) });
    } finally {
      wipe(bytes);
    }
  }
  return {
    ...metadata,
    imageBlobs,
    ...(imageBlobs[0] ? { blob: imageBlobs[0].blob } : {}),
  };
}

function credentialRecord(salt, passwordHash, wrapped, createdAt = new Date().toISOString()) {
  const now = new Date().toISOString();
  return {
    id: CREDENTIAL_ID,
    app_name: APP_NAME,
    salt,
    password_hash: passwordHash,
    wrapped_dek: wrapped.wrapped_dek,
    dek_iv: wrapped.dek_iv,
    algorithm: KDF_ALGORITHM,
    encryption_algorithm: ENCRYPTION_ALGORITHM,
    iterations: KDF_ITERATIONS,
    version: CREDENTIAL_VERSION,
    created_at: createdAt,
    updated_at: now,
  };
}

function validCredential(record) {
  return Boolean(record &&
    record.id === CREDENTIAL_ID &&
    record.app_name === APP_NAME &&
    record.algorithm === KDF_ALGORITHM &&
    record.encryption_algorithm === ENCRYPTION_ALGORITHM &&
    record.iterations === KDF_ITERATIONS &&
    record.version === CREDENTIAL_VERSION &&
    record.salt?.byteLength === 32 &&
    record.password_hash?.byteLength === 32 &&
    record.dek_iv?.byteLength === 12 &&
    record.wrapped_dek?.byteLength === 48);
}

function requestValue(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("Could not inspect previous Tracker storage."));
  });
}

async function inspectLegacyData() {
  const db = await openPreviousSecurityDb();
  if (!db) return { rows: [], legacyCredential: null, currentCredential: null, deviceKey: null, encryptedCount: 0, recoverable: false };
  const stores = ["wins", "meta", "tracker_auth"].filter((name) => db.objectStoreNames.contains(name));
  if (!stores.includes("wins")) {
    db.close();
    return { rows: [], legacyCredential: null, currentCredential: null, deviceKey: null, encryptedCount: 0, recoverable: false };
  }
  const tx = db.transaction(stores, "readonly");
  const [rows, legacyCredential, currentCredential, deviceKeyRecord] = await Promise.all([
    requestValue(tx.objectStore("wins").getAll()),
    stores.includes("meta") ? requestValue(tx.objectStore("meta").get("password_auth")) : null,
    stores.includes("tracker_auth") ? requestValue(tx.objectStore("tracker_auth").get("tracker_pin_record_v1")) : null,
    stores.includes("tracker_auth") ? requestValue(tx.objectStore("tracker_auth").get("tracker_device_key_v1")) : null,
  ]);
  db.close();
  const hasLegacyCredential = Boolean(legacyCredential?.id === "password_auth" &&
    legacyCredential.kdf?.algorithm === "PBKDF2" &&
    legacyCredential.salt && legacyCredential.verifier &&
    legacyCredential.dekWrap?.iv && legacyCredential.dekWrap?.wrappedKey);
  const hasCurrentCredential = Boolean(currentCredential?.id === "tracker_pin_record_v1" &&
    currentCredential.kdf?.algorithm === "PBKDF2" &&
    currentCredential.deviceBinding === "HMAC-SHA256" &&
    currentCredential.salt && currentCredential.verifier &&
    currentCredential.dekWrap?.iv && currentCredential.dekWrap?.wrappedKey &&
    deviceKeyRecord?.key?.type === "secret" && deviceKeyRecord.key.extractable === false);
  const encryptedCount = rows.filter((row) => row?.enc === 1 || row?.enc === 2).length;
  return {
    rows,
    legacyCredential: hasLegacyCredential ? legacyCredential : null,
    currentCredential: hasCurrentCredential ? currentCredential : null,
    deviceKey: hasCurrentCredential ? deviceKeyRecord.key : null,
    encryptedCount,
    recoverable: encryptedCount === 0 || hasCurrentCredential || hasLegacyCredential,
  };
}

async function derivePreviousCurrentDek(pin, credential, deviceKey) {
  if (typeof pin !== "string" || !/^\d{4,8}$/.test(pin)) return null;
  const pinBytes = utf8.encode(pin);
  const domain = utf8.encode("tracker-device-pin-v1:");
  let domainInput;
  let boundBytes;
  let derived;
  let kekBytes;
  let verifierSeed;
  let tagged;
  try {
    domainInput = new Uint8Array(domain.length + pinBytes.length);
    domainInput.set(domain);
    domainInput.set(pinBytes, domain.length);
    boundBytes = new Uint8Array(await crypto.subtle.sign("HMAC", deviceKey, domainInput));
    const baseKey = await crypto.subtle.importKey("raw", boundBytes, "PBKDF2", false, ["deriveBits"]);
    derived = new Uint8Array(await crypto.subtle.deriveBits({
      name: "PBKDF2",
      salt: new Uint8Array(credential.salt),
      iterations: Number(credential.kdf.iterations) || 600000,
      hash: credential.kdf.hash || "SHA-256",
    }, baseKey, 512));
    kekBytes = derived.slice(0, 32);
    verifierSeed = derived.slice(32);
    const verifierDomain = utf8.encode("tracker-auth-verifier-v1:");
    tagged = new Uint8Array(verifierDomain.length + verifierSeed.length);
    tagged.set(verifierDomain);
    tagged.set(verifierSeed, verifierDomain.length);
    const verifier = new Uint8Array(await crypto.subtle.digest("SHA-256", tagged));
    const matches = constantTimeEqual(verifier, new Uint8Array(credential.verifier));
    wipe(verifier);
    if (!matches) return null;
    const kek = await crypto.subtle.importKey("raw", kekBytes, { name: "AES-GCM", length: 256 }, false, ["unwrapKey"]);
    const rawDek = new Uint8Array(await crypto.subtle.unwrapKey(
      "raw",
      credential.dekWrap.wrappedKey,
      kek,
      { name: "AES-GCM", iv: new Uint8Array(credential.dekWrap.iv) },
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    ));
    try { return await crypto.subtle.importKey("raw", rawDek, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]); }
    finally { wipe(rawDek); }
  } finally {
    wipe(pinBytes);
    wipe(domainInput);
    wipe(boundBytes);
    wipe(derived);
    wipe(kekBytes);
    wipe(verifierSeed);
    wipe(tagged);
  }
}

async function deriveLegacyDek(pin, record) {
  if (typeof pin !== "string" || !/^\d{4,8}$/.test(pin)) return null;
  const salt = new Uint8Array(record.salt);
  const pinBytes = utf8.encode(pin);
  let derived;
  let keyBytes;
  let verifierSeed;
  let tagged;
  try {
    const baseKey = await crypto.subtle.importKey("raw", pinBytes, "PBKDF2", false, ["deriveBits"]);
    derived = new Uint8Array(await crypto.subtle.deriveBits({
      name: "PBKDF2",
      salt,
      iterations: Number(record.kdf.iterations) || 600000,
      hash: record.kdf.hash || "SHA-256",
    }, baseKey, 512));
    keyBytes = derived.slice(0, 32);
    verifierSeed = derived.slice(32, 64);
    const domain = utf8.encode("little-wins-auth-verifier-v2:");
    tagged = new Uint8Array(domain.length + verifierSeed.length);
    tagged.set(domain);
    tagged.set(verifierSeed, domain.length);
    const verifier = new Uint8Array(await crypto.subtle.digest("SHA-256", tagged));
    const matches = constantTimeEqual(verifier, new Uint8Array(record.verifier));
    wipe(verifier);
    if (!matches) return null;
    const kek = await crypto.subtle.importKey(
      "raw", keyBytes, { name: "AES-GCM", length: 256 }, false, ["unwrapKey"]
    );
    const rawDek = new Uint8Array(await crypto.subtle.unwrapKey(
      "raw",
      record.dekWrap.wrappedKey,
      kek,
      { name: "AES-GCM", iv: new Uint8Array(record.dekWrap.iv) },
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    ));
    try { return await crypto.subtle.importKey("raw", rawDek, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]); }
    finally { wipe(rawDek); }
  } finally {
    wipe(pinBytes);
    wipe(derived);
    wipe(keyBytes);
    wipe(verifierSeed);
    wipe(tagged);
  }
}

async function decryptPreviousRowData(row, dek, aad) {
  const params = row.aad === 2 && aad
    ? { name: "AES-GCM", iv: new Uint8Array(row.iv), additionalData: aad, tagLength: 128 }
    : { name: "AES-GCM", iv: new Uint8Array(row.iv), tagLength: 128 };
  return new Uint8Array(await crypto.subtle.decrypt(params, dek, row.ct));
}

async function decodeLegacyRows(snapshot, legacyDek = null, currentDek = null) {
  const plain = [];
  for (const row of snapshot.rows) {
    if (!row?.id) throw new Error("A previous Tracker data record has no id.");
    if (row.enc === 1 || row.enc === 2) {
      const dek = row.enc === 1 ? legacyDek : currentDek;
      if (!dek) throw new Error("The previous data key could not be recovered.");
      const entryAad = row.enc === 2 && row.encPayload.aad === 2
        ? utf8.encode(`tracker-win-v2:${String(row.id)}`)
        : null;
      const metadataBytes = await decryptPreviousRowData(row.encPayload, dek, entryAad);
      let metadata;
      try { metadata = JSON.parse(decoder.decode(metadataBytes)); }
      finally { wipe(metadataBytes); }
      const imageBlobs = [];
      for (const item of row.encBlobs || []) {
        const blobAad = item.aad === 2
          ? utf8.encode(`tracker-blob-v2:${String(row.id)}:${String(item.id)}`)
          : null;
        const blobBytes = await decryptPreviousRowData(item, dek, blobAad);
        const blob = new Blob([blobBytes], { type: item.type || "image/png" });
        wipe(blobBytes);
        imageBlobs.push({ id: item.id, blob });
      }
      plain.push({
        record_id: String(row.id),
        payload: { ...metadata, imageBlobs, ...(imageBlobs[0] ? { blob: imageBlobs[0].blob } : {}) },
      });
    } else {
      const { enc, encPayload, encBlobs, ...payload } = row;
      plain.push({ record_id: String(row.id), payload });
    }
  }
  return plain;
}

async function migrateLegacyPin(legacyPin, newPin) {
  const lockout = await lockoutStatus();
  if (lockout.remainingMs) {
    return {
      ok: false,
      rateLimited: true,
      lockedUntil: Date.now() + lockout.remainingMs,
      remainingAttempts: Math.max(0, 5 - lockout.attempts),
      error: "Too many incorrect attempts. Please wait before trying again.",
    };
  }
  const snapshot = await inspectLegacyData();
  if (!snapshot.encryptedCount || !snapshot.recoverable) {
    return { ok: false, error: "Previous encrypted Tracker records do not have a recoverable key. They were left untouched." };
  }
  let legacyDek = null;
  let currentDek = null;
  if (snapshot.currentCredential) currentDek = await derivePreviousCurrentDek(legacyPin, snapshot.currentCredential, snapshot.deviceKey);
  if (snapshot.legacyCredential) {
    legacyDek = await deriveLegacyDek(legacyPin, snapshot.legacyCredential);
  }
  if (snapshot.rows.some((row) => row?.enc === 1) && !legacyDek) {
    return failPin("Previous PIN is incorrect. Existing encrypted records were preserved.");
  }
  if (snapshot.rows.some((row) => row?.enc === 2) && !currentDek) {
    return failPin("Previous PIN is incorrect. Existing encrypted records were preserved.");
  }

  const recoveredRecords = await decodeLegacyRows(snapshot, legacyDek, currentDek);
  if (recoveredRecords.length !== snapshot.rows.length) throw new Error("Previous Tracker records could not all be recovered.");
  const recordsById = new Map((await readAllPlain(null)).map((record) => [record.record_id, record]));
  for (const record of recoveredRecords) recordsById.set(record.record_id, record);
  const records = [...recordsById.values()];
  const salt = randomSalt();
  const { passwordHash, kek } = await derivePinMaterial(newPin, salt);
  try {
    const wrapped = await createWrappedDek(kek);
    const nextCredential = credentialRecord(salt, passwordHash, wrapped);
    const generation = await prepareGeneration(records, true, wrapped.dek);
    await commitGeneration(generation, {
      credential: nextCredential,
      securityMode: "protected",
      migrationComplete: true,
    });
    const verifiedRows = await readAllPlain(wrapped.dek);
    if (verifiedRows.length !== records.length) throw new Error("Migrated Tracker data did not pass verification.");
    await verifyRecordSnapshots(records, verifiedRows);
    activeDek = wrapped.dek;
    configured = true;
    unlocked = true;
    initialized = true;
    migration = { state: "complete", records: records.length };
    let cleanupWarning = null;
    try { await retireLegacyStorageAfterMigration(); }
    catch (error) { cleanupWarning = `Previous local copies could not be retired: ${error.message || error}`; }
    wipe(passwordHash);
    return { ok: true, cleanupWarning };
  } catch (error) {
    wipe(passwordHash);
    throw error;
  } finally {
    legacyDek = null;
    currentDek = null;
  }
}

async function lockoutStatus() {
  const state = await getAttemptState();
  const remainingMs = Math.max(0, Number(state.cooldown_until) - Date.now());
  if (!remainingMs && state.cooldown_until) await clearFailedAttempts();
  return { remainingMs, attempts: Number(state.failures) || 0 };
}

async function failPin(message) {
  const state = await recordFailedAttempt();
  return {
    ok: false,
    error: message,
    lockedUntil: state.cooldown_until || 0,
    rateLimited: Boolean(state.cooldown_until),
    remainingAttempts: Math.max(0, 5 - state.failures),
  };
}

async function readAllPlain(dek) {
  const records = await getDataRecords();
  const plain = [];
  for (const record of records) {
    if (!record?.record_id) throw new Error("Stored Tracker data record is malformed.");
    if (!record.protected) {
      plain.push({ record_id: record.record_id, payload: record.payload });
    } else {
      if (!dek || !record.payload?.encPayload) throw new Error("Protected Tracker data cannot be recovered.");
      plain.push({ record_id: record.record_id, payload: await unsealRow(record.record_id, record.payload, dek) });
    }
  }
  return plain;
}

async function prepareGeneration(records, protectedMode, dek) {
  const prepared = [];
  for (const record of records) {
    prepared.push({
      record_id: record.record_id,
      payload: protectedMode ? await sealRow(record.record_id, record.payload, dek) : record.payload,
    });
  }
  const generation = await stageGeneration(prepared, protectedMode);
  const staged = await getGenerationRecords(generation);
  if (staged.length !== records.length) throw new Error("Could not verify the staged Tracker records.");
  const stagedPlain = [];
  for (const row of staged) {
    stagedPlain.push({
      record_id: row.record_id,
      payload: protectedMode ? await unsealRow(row.record_id, row.payload, dek) : row.payload,
    });
  }
  await verifyRecordSnapshots(records, stagedPlain);
  return generation;
}

async function verifyRecordSnapshots(expected, actual) {
  if (expected.length !== actual.length) throw new Error("Tracker record count changed during security update.");
  const actualById = new Map(actual.map((record) => [record.record_id, record.payload]));
  for (const source of expected) {
    if (!actualById.has(source.record_id)) throw new Error("A Tracker record was missing from the staged update.");
    const target = actualById.get(source.record_id);
    if (JSON.stringify(cloneWithoutBinaryFields(source.payload)) !== JSON.stringify(cloneWithoutBinaryFields(target))) {
      throw new Error(`Tracker record ${source.record_id} failed staged-data verification.`);
    }
    const sourceBlobs = source.payload.imageBlobs?.length
      ? source.payload.imageBlobs
      : source.payload.blob && source.payload.images?.[0]
        ? [{ id: source.payload.images[0].id, blob: source.payload.blob }] : [];
    const targetBlobs = target.imageBlobs?.length
      ? target.imageBlobs
      : target.blob && target.images?.[0]
        ? [{ id: target.images[0].id, blob: target.blob }] : [];
    if (sourceBlobs.length !== targetBlobs.length) throw new Error(`Tracker record ${source.record_id} lost an image.`);
    for (let index = 0; index < sourceBlobs.length; index++) {
      const sourceImage = sourceBlobs[index];
      const targetImage = targetBlobs[index];
      if (sourceImage.id !== targetImage.id) throw new Error(`Tracker record ${source.record_id} changed an image id.`);
      const sourceBytes = new Uint8Array(await sourceImage.blob.arrayBuffer());
      const targetBytes = new Uint8Array(await targetImage.blob.arrayBuffer());
      const same = constantTimeEqual(sourceBytes, targetBytes);
      wipe(sourceBytes);
      wipe(targetBytes);
      if (!same) throw new Error(`Tracker record ${source.record_id} failed image verification.`);
    }
  }
}

async function verifyCredential(pin, countFailure = true) {
  if (!validatePin(pin)) return { ok: false, error: "Enter exactly four digits." };
  const lockout = await lockoutStatus();
  if (lockout.remainingMs) {
    return {
      ok: false,
      rateLimited: true,
      lockedUntil: Date.now() + lockout.remainingMs,
      remainingAttempts: Math.max(0, 5 - lockout.attempts),
      error: "Too many incorrect attempts. Please wait before trying again.",
    };
  }

  const credential = await getCredential();
  if (!validCredential(credential)) throw new Error("Tracker PIN credential is missing or invalid.");
  const { passwordHash, kek } = await derivePinMaterial(pin, credential.salt);
  try {
    if (!constantTimeEqual(passwordHash, new Uint8Array(credential.password_hash))) {
      return countFailure ? failPin("Incorrect PIN. Please try again.") : { ok: false, error: "Current PIN is incorrect." };
    }
    let dek;
    try {
      dek = await unwrapDek(kek, credential.wrapped_dek, credential.dek_iv, credentialAad(credential.app_name, credential.version));
      await readAllPlain(dek);
    } catch (error) {
      throw new Error("PIN matched, but protected Tracker data failed authentication.", { cause: error });
    }
    await clearFailedAttempts();
    return { ok: true, credential, dek };
  } finally {
    wipe(passwordHash);
  }
}

export async function initializeAuth() {
  const result = await initializeSecurityStore();
  migration = result.migration;
  const [credential, status] = await Promise.all([getCredential(), getSecurityStatus()]);
  if (status.migration?.state === "legacy_encrypted") {
    const snapshot = await inspectLegacyData();
    legacyRecoverable = snapshot.recoverable;
    migration = { ...status.migration, recoverable: snapshot.recoverable };
    initialized = true;
    configured = Boolean(credential);
    unlocked = false;
    return getAuthStatus();
  }
  if (status.security_mode === "protected" && !validCredential(credential)) {
    throw new Error("Tracker data is marked protected, but its PIN credential is missing. Existing data was not modified.");
  }
  configured = validCredential(credential);
  unlocked = !configured && status.security_mode === "unprotected" && status.setup_complete;
  activeDek = null;
  initialized = true;
  return getAuthStatus();
}

export async function getAuthStatus() {
  const status = await getSecurityStatus();
  const attempts = await lockoutStatus();
  const credential = await getCredential();
  configured = validCredential(credential);
  return {
    configured,
    disabled: !configured && status.security_mode === "unprotected" && status.setup_complete,
    unlocked: configured ? unlocked && Boolean(activeDek) : unlocked,
    needsSetup: !configured && !status.setup_complete && status.migration?.state !== "legacy_encrypted",
    migrationRequired: status.migration?.state === "legacy_encrypted" && legacyRecoverable,
    unrecoverableLegacy: status.migration?.state === "legacy_encrypted" && !legacyRecoverable,
    legacyEncryptedCount: Number(status.migration?.encrypted_records) || 0,
    lockedUntil: attempts.remainingMs ? Date.now() + attempts.remainingMs : 0,
    remainingAttempts: Math.max(0, 5 - attempts.attempts),
    pinMinLength: 4,
    pinMaxLength: 4,
    securityMode: status.security_mode,
    migration,
  };
}

export const trackerAuth = {
  async initialize() {
    if (!initialized) await initializeAuth();
    return getAuthStatus();
  },
  async getStatus() { return getAuthStatus(); },
  isConfigured() { return configured; },
  isDisabled() { return !configured && unlocked; },
  isUnlocked() { return initialized && (configured ? unlocked && Boolean(activeDek) : unlocked); },
  hasEncryptionKey() { return Boolean(activeDek); },
  needsMigration() { return migration?.state === "legacy_encrypted" && legacyRecoverable; },
  isUnrecoverableLegacy() { return migration?.state === "legacy_encrypted" && !legacyRecoverable; },
  unlockUnprotected() {
    if (configured || trackerAuth.isUnrecoverableLegacy()) return false;
    unlocked = true;
    return true;
  },

  async setupPin(pin) {
    if (!validatePin(pin)) return { ok: false, error: "PIN must contain exactly four digits." };
    const [existing, status] = await Promise.all([getCredential(), getSecurityStatus()]);
    if (validCredential(existing)) return { ok: false, error: "A Tracker PIN is already configured." };
    if (status.migration?.state === "legacy_encrypted") {
      return { ok: false, error: "Existing encrypted records need their previous key before PIN setup can continue." };
    }

    const records = await readAllPlain(null);
    const salt = randomSalt();
    const { passwordHash, kek } = await derivePinMaterial(pin, salt);
    try {
      const wrapped = await createWrappedDek(kek);
      const nextCredential = credentialRecord(salt, passwordHash, wrapped);
      const generation = await prepareGeneration(records, true, wrapped.dek);
      await commitGeneration(generation, { credential: nextCredential, securityMode: "protected" });
      const verifiedRows = await readAllPlain(wrapped.dek);
      await verifyRecordSnapshots(records, verifiedRows);
      activeDek = wrapped.dek;
      configured = true;
      unlocked = true;
      initialized = true;
      let cleanupWarning = null;
      try { await retireLegacyStorageAfterMigration(); }
      catch (error) { cleanupWarning = `Previous local copies could not be retired: ${error.message || error}`; }
      wipe(passwordHash);
      return { ok: true, cleanupWarning };
    } catch (error) {
      wipe(passwordHash);
      throw error;
    }
  },

  async verifyAndUnlock(pin) {
    if (!initialized) await initializeAuth();
    if (trackerAuth.isUnrecoverableLegacy()) {
      return { ok: false, error: "Previous encrypted records were preserved but need the previous PIN and key format." };
    }
    const result = await verifyCredential(pin);
    if (!result.ok) return result;
    activeDek = result.dek;
    configured = true;
    unlocked = true;
    return { ok: true };
  },
  async verifyLegacyPinAndMigrate(legacyPin, newPin) {
    if (!validatePin(newPin)) return { ok: false, error: "PIN must contain exactly four digits." };
    return migrateLegacyPin(legacyPin, newPin);
  },

  async verifyCurrentPin(pin) {
    const result = await verifyCredential(pin);
    if (!result.ok) return result;
    activeDek = result.dek;
    configured = true;
    unlocked = true;
    return { ok: true };
  },

  async changePin(currentPin, newPin) {
    if (!validatePin(newPin)) return { ok: false, error: "PIN must contain exactly four digits." };
    const verified = await verifyCredential(currentPin);
    if (!verified.ok) return verified;
    const records = await readAllPlain(verified.dek);
    const salt = randomSalt();
    const { passwordHash, kek } = await derivePinMaterial(newPin, salt);
    try {
      const wrapped = await createWrappedDek(kek);
      const nextCredential = credentialRecord(salt, passwordHash, wrapped, verified.credential.created_at);
      const generation = await prepareGeneration(records, true, wrapped.dek);
      await commitGeneration(generation, { credential: nextCredential, securityMode: "protected" });
      activeDek = wrapped.dek;
      verified.dek = null;
      configured = true;
      unlocked = true;
      wipe(passwordHash);
      return { ok: true };
    } catch (error) {
      wipe(passwordHash);
      throw error;
    }
  },

  async removePin(currentPin) {
    const verified = await verifyCredential(currentPin);
    if (!verified.ok) return verified;
    const records = await readAllPlain(verified.dek);
    const generation = await prepareGeneration(records, false, null);
    await commitGeneration(generation, { credential: null, securityMode: "unprotected" });
    activeDek = null;
    verified.dek = null;
    configured = false;
    unlocked = true;
    return { ok: true };
  },

  lock() {
    activeDek = null;
    unlocked = false;
  },

  async encryptJson(entryId, value) {
    if (!activeDek || !unlocked) throw new Error("Tracker is locked.");
    return encryptJsonWithKey(entryId, value, activeDek);
  },
  async decryptJson(entryId, encrypted, { key = null } = {}) {
    const dek = key || activeDek;
    if (!dek) throw new Error("Tracker is locked.");
    return decryptJsonWithKey(entryId, encrypted, dek);
  },
  async encryptBlob(entryId, imageId, blob) {
    if (!activeDek || !unlocked) throw new Error("Tracker is locked.");
    const raw = new Uint8Array(await blob.arrayBuffer());
    try {
      const encrypted = await encryptBytes(activeDek, raw, dataAad(`blob:${entryId}:${imageId}`));
      return { iv: encrypted.iv, ct: encrypted.ciphertext, type: blob.type || "image/png" };
    } finally {
      wipe(raw);
    }
  },
  async decryptBlob(entryId, imageId, encrypted, { key = null } = {}) {
    const dek = key || activeDek;
    if (!dek) throw new Error("Tracker is locked.");
    const raw = await decryptBytes(dek, encrypted.ct, encrypted.iv, dataAad(`blob:${entryId}:${imageId}`));
    try {
      return new Blob([raw], { type: encrypted.type || "image/png" });
    } finally {
      wipe(raw);
    }
  },
  async storePlainRecord(recordId, payload) {
    if (!unlocked) throw new Error("Tracker is locked.");
    if (activeDek) {
      const payloadEncrypted = await sealRow(recordId, payload, activeDek);
      return putDataRecord(recordId, payloadEncrypted, true);
    }
    return putDataRecord(recordId, payload, false);
  },
  async importPlainRecord(recordId, payload) {
    const status = await getSecurityStatus();
    if (configured || status.security_mode !== "unprotected") {
      throw new Error("Cannot import plaintext records while Tracker protection is active.");
    }
    return putDataRecord(recordId, payload, false);
  },
  async deleteRecord(recordId) {
    if (!unlocked) throw new Error("Tracker is locked.");
    return deleteDataRecord(recordId);
  },
  async getAllStoredRecords() {
    if (configured && !activeDek) throw new Error("Tracker is locked.");
    const rows = await getDataRecords();
    const out = [];
    for (const row of rows) {
      out.push({
        ...row,
        payload: row.protected
          ? await unsealRow(row.record_id, row.payload, activeDek)
          : row.payload,
      });
    }
    return out;
  },
};

export { LOCKOUT_MS };
