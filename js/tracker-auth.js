// Fresh, standalone device-local PIN authentication & AES-256-GCM encryption engine for Tracker.
// Stored exclusively inside this browser profile's IndexedDB ("tracker_auth" object store).
//
// Security design:
// - Variable-length numeric PIN (4–8 digits). No default, shared, hardcoded, or env-var PINs.
// - Zero backend communication, zero localStorage/sessionStorage credentials, zero plaintext storage.
// - Device-bound protection: a non-extractable HMAC-SHA256 CryptoKey generated on this device
//   (stored inside IndexedDB as a non-extractable CryptoKey) binds the PIN to this browser profile
//   before stretching with PBKDF2-SHA256 (600,000 iterations) and a 32-byte CSPRNG salt.
// - Separate verification & decryption: constant-time verifier check AND AES-256-GCM key unwrap
//   of a random 256-bit Data Encryption Key (DEK) must both succeed before unlocking.
// - Runtime DEK is held strictly in JS memory as a non-extractable CryptoKey and cleared on lock.
// - Content & media encryption uses AES-256-GCM with fresh 12-byte random IVs and AAD binding.
// - Persistent failed-attempt counter, escalating cooldowns, and temporary lockouts in IndexedDB.
// - Completely independent from any Diary PIN store or credentials (never shared).

export const DB_NAME = "little-wins-artifact";
export const DB_VERSION = 3;
export const WINS_STORE = "wins";
export const LEGACY_META_STORE = "meta";
export const TRACKER_AUTH_STORE = "tracker_auth";

const TRACKER_CRED_KEY = "tracker_pin_record_v1";
const TRACKER_DEVICE_KEY = "tracker_device_key_v1";
const TRACKER_LOCKOUT_KEY = "tracker_lockout_v1";
const TRACKER_RESET_KEY = "tracker_reset_state_v1";
const TRACKER_DISABLED_KEY = "tracker_protection_disabled_v1";

// Legacy auth record identifiers (cleared safely during one-time security reset; never reused for new auth)
const LEGACY_AUTH_KEYS = ["password_auth", "protection_disabled", "lockout_state"];
const LEGACY_AUTH_ID = "password_auth";

const CREDENTIAL_VERSION = 1;
export const MIN_PIN_LEN = 4;
export const MAX_PIN_LEN = 8;
const PIN_RE = /^\d{4,8}$/;

export const KDF_ALGORITHM = "PBKDF2";
export const KDF_HASH = "SHA-256";
export const KDF_ITERATIONS = 600000;
export const DEVICE_BINDING_ALGO = "HMAC-SHA256";
const SALT_BYTES = 32;
const IV_BYTES = 12;

const DEVICE_PIN_DOMAIN = new TextEncoder().encode("tracker-device-pin-v1:");
const VERIFIER_DOMAIN = new TextEncoder().encode("tracker-auth-verifier-v1:");
const LEGACY_VERIFIER_DOMAIN = new TextEncoder().encode("little-wins-auth-verifier-v2:");

// Failed-attempt protection thresholds
const LOCK_THRESHOLD = 5;
const SOFT_DELAYS_MS = { 3: 3000, 4: 8000 };
const LOCK_DURATIONS_MS = [60 * 1000, 120 * 1000, 300 * 1000, 900 * 1000];
const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;

let dbPromise = null;
let activeDek = null;           // Non-extractable AES-256-GCM runtime CryptoKey (memory only)
let sessionUnlocked = false;
let configured = false;
let disabled = false;
let statusLoaded = false;
let resetState = null;

function ensureWebCrypto() {
  if (!globalThis.crypto?.subtle || !globalThis.crypto?.getRandomValues) {
    throw new Error("Secure browser cryptography is unavailable in this environment.");
  }
}

function wipeBytes(buf) {
  if (buf instanceof Uint8Array) buf.fill(0);
}

function toUint8(val) {
  if (val instanceof Uint8Array) return val;
  if (val instanceof ArrayBuffer) return new Uint8Array(val);
  if (ArrayBuffer.isView(val)) return new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
  throw new Error("Invalid binary field in local security record.");
}

function constantTimeEqual(a, b) {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array)) return false;
  const maxLen = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (i < a.length ? a[i] : 0) ^ (i < b.length ? b[i] : 0);
  }
  return diff === 0;
}

export function validateTrackerPin(pin) {
  if (typeof pin !== "string" || !PIN_RE.test(pin)) {
    return {
      ok: false,
      error: `Enter a numeric PIN between ${MIN_PIN_LEN} and ${MAX_PIN_LEN} digits.`,
    };
  }
  return { ok: true };
}

export function openTrackerDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      // Preserve existing Tracker application data store untouched
      if (!db.objectStoreNames.contains(WINS_STORE)) {
        db.createObjectStore(WINS_STORE, { keyPath: "id" });
      }
      // Keep legacy meta store only for safe inspection/migration without destroying data
      if (!db.objectStoreNames.contains(LEGACY_META_STORE)) {
        db.createObjectStore(LEGACY_META_STORE, { keyPath: "id" });
      }
      // Create brand-new isolated Tracker authentication store
      if (!db.objectStoreNames.contains(TRACKER_AUTH_STORE)) {
        db.createObjectStore(TRACKER_AUTH_STORE, { keyPath: "id" });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      dbPromise = null;
      reject(req.error || new Error("Could not open local browser storage."));
    };
  });
  return dbPromise;
}

export function resetStateForTests() {
  dbPromise = null;
  activeDek = null;
  sessionUnlocked = false;
  configured = false;
  disabled = false;
  statusLoaded = false;
  resetState = null;
}

// ---------- Low-level IndexedDB helpers ----------
async function storeGet(storeName, key) {
  const db = await openTrackerDb();
  if (!db.objectStoreNames.contains(storeName)) return null;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readonly");
    const req = tx.objectStore(storeName).get(key);
    tx.oncomplete = () => resolve(req.result || null);
    tx.onerror = () => reject(tx.error || new Error("Local storage read failed."));
    tx.onabort = () => reject(tx.error || new Error("Local storage read aborted."));
  });
}

async function storePut(storeName, record) {
  const db = await openTrackerDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    tx.objectStore(storeName).put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("Local storage write failed."));
    tx.onabort = () => reject(tx.error || new Error("Local storage write aborted."));
  });
}

async function storeDelete(storeName, key) {
  const db = await openTrackerDb();
  if (!db.objectStoreNames.contains(storeName)) return;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    tx.objectStore(storeName).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("Local storage delete failed."));
    tx.onabort = () => reject(tx.error || new Error("Local storage delete aborted."));
  });
}

async function countLegacyEncryptedRows() {
  const db = await openTrackerDb();
  if (!db.objectStoreNames.contains(WINS_STORE)) return { total: 0, legacyEncrypted: 0, trackerEncrypted: 0 };
  return new Promise((resolve, reject) => {
    const tx = db.transaction(WINS_STORE, "readonly");
    const req = tx.objectStore(WINS_STORE).getAll();
    tx.oncomplete = () => {
      const rows = req.result || [];
      let legacyEncrypted = 0;
      let trackerEncrypted = 0;
      for (const r of rows) {
        if (r?.enc === 1 && r?.encPayload) legacyEncrypted++;
        else if (r?.enc === 2 && r?.encPayload) trackerEncrypted++;
      }
      resolve({ total: rows.length, legacyEncrypted, trackerEncrypted });
    };
    tx.onerror = () => reject(tx.error || new Error("Could not inspect local Tracker records."));
    tx.onabort = () => reject(tx.error || new Error("Inspection of local records aborted."));
  });
}

async function clearObsoleteLegacyStorage() {
  // Remove obsolete Tracker/legacy PIN entries from localStorage & sessionStorage.
  // Explicitly preserve user look preferences (lwa.cover, lwa.rule, lwa.hand, lwa.name,
  // lwa.welcomed, lwa.example, lwa.pos, lwa.size, lwa.font) and never touch diary_* keys.
  let clearedWebStorageKeys = 0;
  const obsoletePattern = /^(?:lwa\.(?:pin|pass|password|auth|lockout|draft)|tracker[._-]?(?:pin|pass|password|auth|lockout)|babydoll[._-]?(?:pin|pass|auth))/i;
  for (const storage of [globalThis.localStorage, globalThis.sessionStorage]) {
    if (!storage) continue;
    try {
      const toRemove = [];
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        if (!key) continue;
        if (/^diary[._-]/i.test(key)) continue; // Leave any independent Diary credentials untouched
        if (obsoletePattern.test(key)) toRemove.push(key);
      }
      for (const key of toRemove) {
        storage.removeItem(key);
        clearedWebStorageKeys++;
      }
    } catch {
      /* storage unavailable in restricted context */
    }
  }
  return clearedWebStorageKeys;
}

async function clearLegacyMetaAuth() {
  const db = await openTrackerDb();
  if (!db.objectStoreNames.contains(LEGACY_META_STORE)) return false;
  let removedAny = false;
  for (const key of LEGACY_AUTH_KEYS) {
    const existing = await storeGet(LEGACY_META_STORE, key);
    if (existing) {
      await storeDelete(LEGACY_META_STORE, key);
      removedAny = true;
    }
  }
  return removedAny;
}

async function replaceTrackerAuthAtomic(credRecord) {
  const db = await openTrackerDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(TRACKER_AUTH_STORE, "readwrite");
    const s = tx.objectStore(TRACKER_AUTH_STORE);
    s.put(credRecord);
    s.delete(TRACKER_DISABLED_KEY);
    s.delete(TRACKER_LOCKOUT_KEY);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("Could not save Tracker PIN credential."));
    tx.onabort = () => reject(tx.error || new Error("Tracker PIN credential write aborted."));
  });
}

async function disableTrackerAuthAtomic() {
  const db = await openTrackerDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(TRACKER_AUTH_STORE, "readwrite");
    const s = tx.objectStore(TRACKER_AUTH_STORE);
    s.delete(TRACKER_CRED_KEY);
    s.delete(TRACKER_LOCKOUT_KEY);
    s.put({ id: TRACKER_DISABLED_KEY, value: true, updatedAt: new Date().toISOString() });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("Could not update Tracker protection state."));
    tx.onabort = () => reject(tx.error || new Error("Tracker protection update aborted."));
  });
}

// ---------- Non-extractable device-bound key (HMAC-SHA256) ----------
async function getOrCreateDeviceKey() {
  ensureWebCrypto();
  const existing = await storeGet(TRACKER_AUTH_STORE, TRACKER_DEVICE_KEY);
  if (existing?.key && existing.key.type === "secret" && existing.key.extractable === false) {
    return existing.key;
  }
  const key = await crypto.subtle.generateKey(
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false, // Non-extractable: raw bytes can never be exported to JS
    ["sign"]
  );
  await storePut(TRACKER_AUTH_STORE, {
    id: TRACKER_DEVICE_KEY,
    algorithm: DEVICE_BINDING_ALGO,
    extractable: false,
    key,
    createdAt: new Date().toISOString(),
  });
  return key;
}

async function getExistingDeviceKey() {
  const existing = await storeGet(TRACKER_AUTH_STORE, TRACKER_DEVICE_KEY);
  return existing?.key || null;
}

// ---------- Key derivation (device-bound HMAC-SHA256 + PBKDF2-SHA256) ----------
async function deriveTrackerKeyMaterial(pin, saltBytes, deviceKey, iterations = KDF_ITERATIONS, hash = KDF_HASH) {
  ensureWebCrypto();
  const pinBytes = new TextEncoder().encode(pin);
  let domainInput = null;
  let boundBytes = null;
  let derived = null;
  let kekBytes = null;
  let verifierSeed = null;
  let tagged = null;
  try {
    // Step 1: bind numeric PIN with non-extractable device-local HMAC-SHA256 key
    domainInput = new Uint8Array(DEVICE_PIN_DOMAIN.length + pinBytes.length);
    domainInput.set(DEVICE_PIN_DOMAIN, 0);
    domainInput.set(pinBytes, DEVICE_PIN_DOMAIN.length);
    const sig = await crypto.subtle.sign("HMAC", deviceKey, domainInput);
    boundBytes = new Uint8Array(sig);

    // Step 2: stretch device-bound value with PBKDF2-SHA256 (>= 600,000 iterations)
    const baseKey = await crypto.subtle.importKey("raw", boundBytes, "PBKDF2", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits(
      { name: KDF_ALGORITHM, salt: saltBytes, iterations, hash },
      baseKey,
      512
    );
    derived = new Uint8Array(bits);
    kekBytes = derived.slice(0, 32);
    verifierSeed = derived.slice(32, 64);

    // Step 3: domain-separated verifier digest
    tagged = new Uint8Array(VERIFIER_DOMAIN.length + verifierSeed.length);
    tagged.set(VERIFIER_DOMAIN, 0);
    tagged.set(verifierSeed, VERIFIER_DOMAIN.length);
    const verifier = new Uint8Array(await crypto.subtle.digest("SHA-256", tagged));

    // Step 4: non-extractable AES-256-GCM KEK strictly for wrap/unwrap
    const kek = await crypto.subtle.importKey(
      "raw",
      kekBytes,
      { name: "AES-GCM", length: 256 },
      false,
      ["wrapKey", "unwrapKey"]
    );

    return { kek, verifier };
  } finally {
    wipeBytes(pinBytes);
    wipeBytes(domainInput);
    wipeBytes(boundBytes);
    wipeBytes(derived);
    wipeBytes(kekBytes);
    wipeBytes(verifierSeed);
    wipeBytes(tagged);
  }
}

// Legacy-only derivation used solely to migrate existing enc:1 rows without destroying user data
async function deriveLegacyKeyMaterial(legacyPin, saltBytes, iterations, hash) {
  const pwBytes = new TextEncoder().encode(legacyPin);
  let derived = null;
  let kekBytes = null;
  let verifierInput = null;
  let tagged = null;
  try {
    const baseKey = await crypto.subtle.importKey("raw", pwBytes, "PBKDF2", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits(
      { name: "PBKDF2", salt: saltBytes, iterations, hash },
      baseKey,
      512
    );
    derived = new Uint8Array(bits);
    kekBytes = derived.slice(0, 32);
    verifierInput = derived.slice(32, 64);

    tagged = new Uint8Array(LEGACY_VERIFIER_DOMAIN.length + verifierInput.length);
    tagged.set(LEGACY_VERIFIER_DOMAIN, 0);
    tagged.set(verifierInput, LEGACY_VERIFIER_DOMAIN.length);
    const verifier = new Uint8Array(await crypto.subtle.digest("SHA-256", tagged));

    const kek = await crypto.subtle.importKey(
      "raw",
      kekBytes,
      { name: "AES-GCM", length: 256 },
      false,
      ["unwrapKey"]
    );
    return { kek, verifier };
  } finally {
    wipeBytes(pwBytes);
    wipeBytes(derived);
    wipeBytes(kekBytes);
    wipeBytes(verifierInput);
    wipeBytes(tagged);
  }
}

async function generateDek() {
  ensureWebCrypto();
  return crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
}

async function wrapDek(dek, kek) {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const wrapped = await crypto.subtle.wrapKey("raw", dek, kek, { name: "AES-GCM", iv });
  return {
    algorithm: "AES-GCM",
    iv,
    wrappedKey: new Uint8Array(wrapped),
  };
}

async function unwrapDek(dekWrap, kek, { extractable = false } = {}) {
  const iv = toUint8(dekWrap.iv);
  const wrappedKey = toUint8(dekWrap.wrappedKey);
  return crypto.subtle.unwrapKey(
    "raw",
    wrappedKey,
    kek,
    { name: "AES-GCM", iv },
    { name: "AES-GCM", length: 256 },
    extractable,
    ["encrypt", "decrypt"]
  );
}

function isValidTrackerRecord(rec) {
  return Boolean(
    rec &&
    rec.id === TRACKER_CRED_KEY &&
    rec.kdf?.algorithm === KDF_ALGORITHM &&
    rec.kdf?.hash === KDF_HASH &&
    typeof rec.kdf?.iterations === "number" &&
    rec.kdf.iterations >= 100000 &&
    rec.deviceBinding === DEVICE_BINDING_ALGO &&
    rec.salt &&
    rec.verifier &&
    rec.dekWrap?.iv &&
    rec.dekWrap?.wrappedKey
  );
}

function isValidLegacyRecord(rec) {
  return Boolean(
    rec &&
    rec.id === LEGACY_AUTH_ID &&
    rec.kdf?.algorithm === "PBKDF2" &&
    rec.salt &&
    rec.verifier &&
    rec.dekWrap?.iv &&
    rec.dekWrap?.wrappedKey
  );
}

// ---------- Persistent failed-attempt protection ----------
async function readLockout() {
  const rec = await storeGet(TRACKER_AUTH_STORE, TRACKER_LOCKOUT_KEY);
  const now = Date.now();
  if (!rec) {
    return { count: 0, firstAt: now, lastAttemptAt: 0, lockedUntil: 0, lockLevel: 0 };
  }
  const effectiveNow = Math.max(now, Number(rec.lastAttemptAt) || 0);
  const prevCount = Number(rec.count) || 0;
  const prevLevel = Number(rec.lockLevel) || 0;
  const prevLockedUntil = Number(rec.lockedUntil) || 0;

  if (prevLockedUntil && effectiveNow >= prevLockedUntil) {
    const wasHardLock = prevCount >= LOCK_THRESHOLD;
    const next = {
      id: TRACKER_LOCKOUT_KEY,
      count: wasHardLock ? 0 : prevCount,
      firstAt: wasHardLock ? now : (Number(rec.firstAt) || now),
      lastAttemptAt: now,
      lockedUntil: 0,
      lockLevel: prevLevel,
    };
    await storePut(TRACKER_AUTH_STORE, next);
    return next;
  }

  if (!prevLockedUntil && effectiveNow - (Number(rec.firstAt) || 0) > ATTEMPT_WINDOW_MS) {
    await storeDelete(TRACKER_AUTH_STORE, TRACKER_LOCKOUT_KEY);
    return { count: 0, firstAt: now, lastAttemptAt: 0, lockedUntil: 0, lockLevel: 0 };
  }

  return {
    count: prevCount,
    firstAt: Number(rec.firstAt) || now,
    lastAttemptAt: Number(rec.lastAttemptAt) || now,
    lockedUntil: prevLockedUntil,
    lockLevel: prevLevel,
  };
}

async function recordFailure() {
  const now = Date.now();
  const cur = await readLockout();
  const count = cur.count + 1;
  let lockLevel = cur.lockLevel;
  let lockedUntil = 0;

  if (count >= LOCK_THRESHOLD) {
    const dur = LOCK_DURATIONS_MS[Math.min(lockLevel, LOCK_DURATIONS_MS.length - 1)];
    lockedUntil = now + dur;
    lockLevel = Math.min(lockLevel + 1, LOCK_DURATIONS_MS.length);
  } else if (SOFT_DELAYS_MS[count]) {
    lockedUntil = now + SOFT_DELAYS_MS[count];
  }

  await storePut(TRACKER_AUTH_STORE, {
    id: TRACKER_LOCKOUT_KEY,
    count,
    firstAt: cur.firstAt || now,
    lastAttemptAt: now,
    lockedUntil,
    lockLevel,
  });

  return {
    count,
    remainingAttempts: Math.max(0, LOCK_THRESHOLD - count),
    lockedUntil,
    isHardLock: count >= LOCK_THRESHOLD,
  };
}

async function clearLockout() {
  await storeDelete(TRACKER_AUTH_STORE, TRACKER_LOCKOUT_KEY);
}

// ---------- One-time Tracker PIN security reset (preserves all Tracker data) ----------
async function performOneTimeResetIfNeeded() {
  const existingReset = await storeGet(TRACKER_AUTH_STORE, TRACKER_RESET_KEY);
  const existingTrackerCred = await storeGet(TRACKER_AUTH_STORE, TRACKER_CRED_KEY);

  // If the reset already ran and a new Tracker PIN credential exists, nothing to reset.
  if (existingReset && isValidTrackerRecord(existingTrackerCred)) {
    resetState = existingReset;
    return existingReset;
  }

  // Always sweep obsolete web-storage PIN keys safely (preserving look prefs & diary_* keys)
  const clearedWebKeys = await clearObsoleteLegacyStorage();

  // Inspect existing Tracker records without deleting or modifying them
  const rowStats = await countLegacyEncryptedRows();
  const legacyAuthRec = await storeGet(LEGACY_META_STORE, LEGACY_AUTH_ID);

  // Case A: Safe clean reset (no legacy encrypted records depend on old auth record)
  if (rowStats.legacyEncrypted === 0) {
    const clearedLegacyMeta = await clearLegacyMetaAuth();
    // If reset hadn't run yet, also ensure we start from a clean Tracker auth state
    if (!existingReset) {
      await storeDelete(TRACKER_AUTH_STORE, TRACKER_DISABLED_KEY);
      await storeDelete(TRACKER_AUTH_STORE, TRACKER_LOCKOUT_KEY);
    }
    const marker = {
      id: TRACKER_RESET_KEY,
      version: 1,
      mode: "clean_reset",
      clearedLegacyMeta,
      clearedWebKeys,
      preservedRecords: rowStats.total,
      completedAt: new Date().toISOString(),
    };
    await storePut(TRACKER_AUTH_STORE, marker);
    resetState = marker;
    return marker;
  }

  // Case B: Existing records are encrypted with the legacy password_auth DEK!
  // Do NOT destroy password_auth; require one-time migration so zero user data is lost.
  if (isValidLegacyRecord(legacyAuthRec)) {
    const marker = {
      id: TRACKER_RESET_KEY,
      version: 1,
      mode: "migration_required",
      legacyEncryptedCount: rowStats.legacyEncrypted,
      preservedRecords: rowStats.total,
      clearedWebKeys,
      completedAt: null,
      checkedAt: new Date().toISOString(),
    };
    await storePut(TRACKER_AUTH_STORE, marker);
    resetState = marker;
    return marker;
  }

  // Case C: Encrypted records exist without any recoverable legacy key. Preserve rows and surface warning.
  const marker = {
    id: TRACKER_RESET_KEY,
    version: 1,
    mode: "unrecoverable_legacy",
    legacyEncryptedCount: rowStats.legacyEncrypted,
    preservedRecords: rowStats.total,
    clearedWebKeys,
    completedAt: null,
    checkedAt: new Date().toISOString(),
  };
  await storePut(TRACKER_AUTH_STORE, marker);
  resetState = marker;
  return marker;
}

// ---------- AAD encoding helpers ----------
function aadForEntry(id) {
  return new TextEncoder().encode(`tracker-win-v2:${String(id)}`);
}

function aadForBlob(id, imageId) {
  return new TextEncoder().encode(`tracker-blob-v2:${String(id)}:${String(imageId)}`);
}

// ---------- Public Tracker authentication & encryption API ----------
export const trackerAuth = {
  async initialize() {
    ensureWebCrypto();
    await performOneTimeResetIfNeeded();
    return this.getStatus();
  },

  async getStatus() {
    ensureWebCrypto();
    const [credRec, disabledRec, lockout, resetRec] = await Promise.all([
      storeGet(TRACKER_AUTH_STORE, TRACKER_CRED_KEY),
      storeGet(TRACKER_AUTH_STORE, TRACKER_DISABLED_KEY),
      readLockout(),
      storeGet(TRACKER_AUTH_STORE, TRACKER_RESET_KEY),
    ]);

    resetState = resetRec || resetState;
    configured = isValidTrackerRecord(credRec);
    disabled = !configured && Boolean(disabledRec?.value);
    statusLoaded = true;

    const now = Date.now();
    const lockedUntil = lockout.lockedUntil > now ? lockout.lockedUntil : 0;
    const migrationRequired = !configured && resetState?.mode === "migration_required";
    const unrecoverableLegacy = !configured && resetState?.mode === "unrecoverable_legacy";

    return {
      configured,
      disabled,
      needsSetup: !configured && !disabled && !migrationRequired && !unrecoverableLegacy,
      migrationRequired,
      unrecoverableLegacy,
      legacyEncryptedCount: Number(resetState?.legacyEncryptedCount) || 0,
      unlocked: sessionUnlocked && (!configured || Boolean(activeDek)),
      hasDek: Boolean(activeDek),
      lockedUntil,
      remainingAttempts: Math.max(0, LOCK_THRESHOLD - lockout.count),
      pinMinLength: MIN_PIN_LEN,
      pinMaxLength: MAX_PIN_LEN,
      deviceBound: configured ? credRec.deviceBinding === DEVICE_BINDING_ALGO : true,
      credentialVersion: configured ? credRec.version : CREDENTIAL_VERSION,
      createdAt: configured ? credRec.createdAt : null,
      updatedAt: configured ? credRec.updatedAt : null,
    };
  },

  isConfigured() {
    return configured;
  },

  isDisabled() {
    return disabled;
  },

  isUnlocked() {
    if (!statusLoaded) return false;
    if (configured) return sessionUnlocked && Boolean(activeDek);
    return sessionUnlocked;
  },

  hasEncryptionKey() {
    return Boolean(activeDek);
  },

  needsMigration() {
    return !configured && resetState?.mode === "migration_required";
  },

  isUnrecoverableLegacy() {
    return !configured && resetState?.mode === "unrecoverable_legacy";
  },

  unlockUnprotected() {
    if (configured || this.needsMigration()) return false;
    sessionUnlocked = true;
    return true;
  },

  // Fresh first-time Tracker PIN setup (4–8 numeric digits)
  async setupPin(newPin) {
    ensureWebCrypto();
    const check = validateTrackerPin(newPin);
    if (!check.ok) return { ok: false, error: check.error };

    const existing = await storeGet(TRACKER_AUTH_STORE, TRACKER_CRED_KEY);
    if (isValidTrackerRecord(existing)) {
      return { ok: false, error: "A Tracker PIN is already configured on this device." };
    }

    const deviceKey = await getOrCreateDeviceKey();
    const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
    const { kek, verifier } = await deriveTrackerKeyMaterial(newPin, salt, deviceKey, KDF_ITERATIONS, KDF_HASH);
    let tempDek = await generateDek();
    try {
      const dekWrap = await wrapDek(tempDek, kek);
      const nowIso = new Date().toISOString();
      const record = {
        id: TRACKER_CRED_KEY,
        version: CREDENTIAL_VERSION,
        kdf: {
          algorithm: KDF_ALGORITHM,
          hash: KDF_HASH,
          iterations: KDF_ITERATIONS,
        },
        deviceBinding: DEVICE_BINDING_ALGO,
        pinPolicy: { minLength: MIN_PIN_LEN, maxLength: MAX_PIN_LEN },
        salt,
        verifier,
        dekWrap,
        encryption: { algorithm: "AES-GCM", keyLength: 256, aadBound: true },
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      await replaceTrackerAuthAtomic(record);
      // Load runtime DEK strictly as non-extractable
      activeDek = await unwrapDek(dekWrap, kek, { extractable: false });
      configured = true;
      disabled = false;
      sessionUnlocked = true;
      statusLoaded = true;
      return { ok: true };
    } finally {
      tempDek = null;
    }
  },

  // Verify numeric PIN and unwrap the AES-256-GCM DEK (both gates must succeed!)
  async verifyAndUnlock(pin) {
    ensureWebCrypto();
    const lockout = await readLockout();
    const now = Date.now();
    if (lockout.lockedUntil > now) {
      return {
        ok: false,
        rateLimited: true,
        lockedUntil: lockout.lockedUntil,
        remainingAttempts: Math.max(0, LOCK_THRESHOLD - lockout.count),
        error: "Too many incorrect attempts. Please wait before trying again.",
      };
    }

    const check = validateTrackerPin(pin);
    if (!check.ok) return { ok: false, error: check.error };

    const [credRec, deviceKey] = await Promise.all([
      storeGet(TRACKER_AUTH_STORE, TRACKER_CRED_KEY),
      getExistingDeviceKey(),
    ]);

    if (!isValidTrackerRecord(credRec) || !deviceKey) {
      configured = false;
      return { ok: false, error: "Tracker PIN is not configured on this device." };
    }

    const salt = toUint8(credRec.salt);
    const storedVerifier = toUint8(credRec.verifier);
    const iterations = Number(credRec.kdf.iterations) || KDF_ITERATIONS;
    const hash = credRec.kdf.hash || KDF_HASH;

    const { kek, verifier } = await deriveTrackerKeyMaterial(pin, salt, deviceKey, iterations, hash);

    // Gate 1: Constant-time verifier comparison
    const verifierMatched = constantTimeEqual(verifier, storedVerifier);
    if (!verifierMatched) {
      const fail = await recordFailure();
      return {
        ok: false,
        rateLimited: fail.lockedUntil > Date.now(),
        lockedUntil: fail.lockedUntil,
        remainingAttempts: fail.remainingAttempts,
        error: fail.isHardLock
          ? "Too many incorrect attempts. Tracker is temporarily locked."
          : "Incorrect PIN. Please try again.",
      };
    }

    // Gate 2: Recover the actual AES-256-GCM DEK by unwrapping (never confuse verifier match with key recovery)
    try {
      const unwrappedDek = await unwrapDek(credRec.dekWrap, kek, { extractable: false });
      await clearLockout();
      activeDek = unwrappedDek;
      configured = true;
      disabled = false;
      sessionUnlocked = true;
      statusLoaded = true;
      return { ok: true };
    } catch {
      const fail = await recordFailure();
      return {
        ok: false,
        rateLimited: fail.lockedUntil > Date.now(),
        lockedUntil: fail.lockedUntil,
        remainingAttempts: fail.remainingAttempts,
        error: "Verification succeeded, but your encryption key could not be unwrapped.",
      };
    }
  },

  // Verify current PIN for sensitive management actions (change PIN / remove PIN)
  async verifyCurrentPin(currentPin, { extractable = false } = {}) {
    ensureWebCrypto();
    const lockout = await readLockout();
    const now = Date.now();
    if (lockout.lockedUntil > now) {
      return {
        ok: false,
        rateLimited: true,
        lockedUntil: lockout.lockedUntil,
        remainingAttempts: Math.max(0, LOCK_THRESHOLD - lockout.count),
        error: "Too many incorrect attempts. Please wait before trying again.",
      };
    }

    const check = validateTrackerPin(currentPin);
    if (!check.ok) return { ok: false, error: check.error };

    const [credRec, deviceKey] = await Promise.all([
      storeGet(TRACKER_AUTH_STORE, TRACKER_CRED_KEY),
      getExistingDeviceKey(),
    ]);
    if (!isValidTrackerRecord(credRec) || !deviceKey) {
      return { ok: false, error: "No Tracker PIN is currently set." };
    }

    const salt = toUint8(credRec.salt);
    const storedVerifier = toUint8(credRec.verifier);
    const iterations = Number(credRec.kdf.iterations) || KDF_ITERATIONS;
    const hash = credRec.kdf.hash || KDF_HASH;

    const { kek, verifier } = await deriveTrackerKeyMaterial(currentPin, salt, deviceKey, iterations, hash);
    if (!constantTimeEqual(verifier, storedVerifier)) {
      const fail = await recordFailure();
      return {
        ok: false,
        rateLimited: fail.lockedUntil > Date.now(),
        lockedUntil: fail.lockedUntil,
        remainingAttempts: fail.remainingAttempts,
        error: fail.isHardLock
          ? "Too many incorrect attempts. Tracker is temporarily locked."
          : "Current PIN is incorrect.",
      };
    }

    try {
      const dek = await unwrapDek(credRec.dekWrap, kek, { extractable });
      await clearLockout();
      return { ok: true, credRec, dek };
    } catch {
      const fail = await recordFailure();
      return {
        ok: false,
        rateLimited: fail.lockedUntil > Date.now(),
        lockedUntil: fail.lockedUntil,
        remainingAttempts: fail.remainingAttempts,
        error: "Could not unlock your encryption key with that PIN.",
      };
    }
  },

  // Change PIN by re-wrapping the existing DEK under a fresh KEK & salt (all encrypted Tracker records stay intact!)
  async changePin(currentPin, newPin) {
    ensureWebCrypto();
    const check = validateTrackerPin(newPin);
    if (!check.ok) return { ok: false, error: check.error };

    const verified = await this.verifyCurrentPin(currentPin, { extractable: true });
    if (!verified.ok) return verified;

    let tempDek = verified.dek;
    try {
      const deviceKey = await getOrCreateDeviceKey();
      const newSalt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
      const { kek, verifier } = await deriveTrackerKeyMaterial(newPin, newSalt, deviceKey, KDF_ITERATIONS, KDF_HASH);
      const newDekWrap = await wrapDek(tempDek, kek);

      const updatedRecord = {
        id: TRACKER_CRED_KEY,
        version: CREDENTIAL_VERSION,
        kdf: {
          algorithm: KDF_ALGORITHM,
          hash: KDF_HASH,
          iterations: KDF_ITERATIONS,
        },
        deviceBinding: DEVICE_BINDING_ALGO,
        pinPolicy: { minLength: MIN_PIN_LEN, maxLength: MAX_PIN_LEN },
        salt: newSalt,
        verifier,
        dekWrap: newDekWrap,
        encryption: { algorithm: "AES-GCM", keyLength: 256, aadBound: true },
        createdAt: verified.credRec.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      await replaceTrackerAuthAtomic(updatedRecord);
      activeDek = await unwrapDek(newDekWrap, kek, { extractable: false });
      configured = true;
      disabled = false;
      sessionUnlocked = true;
      statusLoaded = true;
      return { ok: true };
    } finally {
      tempDek = null;
    }
  },

  // Safely disable PIN protection: unwraps DEK, decrypts every encrypted record first,
  // verifies success, and only then removes the Tracker PIN credential.
  async removePin(currentPin, decryptAllEntries) {
    ensureWebCrypto();
    const verified = await this.verifyCurrentPin(currentPin, { extractable: false });
    if (!verified.ok) return verified;

    activeDek = verified.dek;
    if (typeof decryptAllEntries === "function") {
      await decryptAllEntries();
    }

    await disableTrackerAuthAtomic();
    activeDek = null;
    configured = false;
    disabled = true;
    sessionUnlocked = true;
    statusLoaded = true;
    return { ok: true };
  },

  // One-time safe migration from legacy enc:1 rows (only invoked when existing encrypted records are detected)
  async verifyLegacyPinAndMigrate(legacyPin, newPin, reencryptCallback) {
    ensureWebCrypto();
    const lockout = await readLockout();
    const now = Date.now();
    if (lockout.lockedUntil > now) {
      return {
        ok: false,
        rateLimited: true,
        lockedUntil: lockout.lockedUntil,
        error: "Too many incorrect attempts. Please wait before trying again.",
      };
    }

    const newCheck = validateTrackerPin(newPin);
    if (!newCheck.ok) return { ok: false, error: newCheck.error };

    const legacyRec = await storeGet(LEGACY_META_STORE, LEGACY_AUTH_ID);
    if (!isValidLegacyRecord(legacyRec)) {
      return { ok: false, error: "Previous credential record is missing." };
    }

    const salt = toUint8(legacyRec.salt);
    const storedVerifier = toUint8(legacyRec.verifier);
    const iterations = Number(legacyRec.kdf.iterations) || 600000;
    const hash = legacyRec.kdf.hash || "SHA-256";
    const { kek, verifier } = await deriveLegacyKeyMaterial(String(legacyPin || ""), salt, iterations, hash);

    if (!constantTimeEqual(verifier, storedVerifier)) {
      const fail = await recordFailure();
      return {
        ok: false,
        rateLimited: fail.lockedUntil > Date.now(),
        lockedUntil: fail.lockedUntil,
        remainingAttempts: fail.remainingAttempts,
        error: fail.isHardLock
          ? "Too many incorrect attempts. Please wait before trying again."
          : "Previous PIN was incorrect. Encrypted records were kept safe.",
      };
    }

    let legacyDek = null;
    try {
      legacyDek = await unwrapDek(legacyRec.dekWrap, kek, { extractable: false });
      await clearLockout();
    } catch {
      const fail = await recordFailure();
      return {
        ok: false,
        rateLimited: fail.lockedUntil > Date.now(),
        lockedUntil: fail.lockedUntil,
        error: "Could not unlock the previous encryption key. No data was modified.",
      };
    }

    // Create the brand-new Tracker PIN credential & fresh DEK
    const setupRes = await this.setupPin(newPin);
    if (!setupRes.ok) {
      legacyDek = null;
      return setupRes;
    }

    // Re-encrypt all legacy enc:1 rows under the new Tracker DEK (enc:2 with AAD)
    try {
      if (typeof reencryptCallback === "function") {
        await reencryptCallback(legacyDek);
      }
      // Verify zero legacy encrypted rows remain before deleting the old auth record
      const after = await countLegacyEncryptedRows();
      if (after.legacyEncrypted > 0) {
        throw new Error("Some records could not be migrated. Previous credential was kept.");
      }
      await clearLegacyMetaAuth();
      const completedMarker = {
        id: TRACKER_RESET_KEY,
        version: 1,
        mode: "migrated_from_legacy",
        clearedLegacyMeta: true,
        preservedRecords: after.total,
        completedAt: new Date().toISOString(),
      };
      await storePut(TRACKER_AUTH_STORE, completedMarker);
      resetState = completedMarker;
      return { ok: true };
    } catch (err) {
      // Roll back the new credential so migration can be safely retried without losing legacy access
      await storeDelete(TRACKER_AUTH_STORE, TRACKER_CRED_KEY).catch(() => {});
      activeDek = null;
      configured = false;
      sessionUnlocked = false;
      throw err;
    } finally {
      legacyDek = null;
    }
  },

  // Explicitly lock Tracker and purge decrypted DEK from runtime memory
  lock() {
    activeDek = null;
    sessionUnlocked = false;
  },

  // ---------- AES-256-GCM encryption/decryption helpers (v2 with AAD binding) ----------
  async encryptJson(entryId, obj) {
    if (!activeDek) throw new Error("Tracker encryption key is locked.");
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
    const plaintext = new TextEncoder().encode(JSON.stringify(obj));
    try {
      const ct = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: aadForEntry(entryId) },
        activeDek,
        plaintext
      );
      return { iv, ct: new Uint8Array(ct), aad: 2 };
    } finally {
      wipeBytes(plaintext);
    }
  },

  async decryptJson(entryId, enc, { key = null } = {}) {
    const useKey = key || activeDek;
    if (!useKey) throw new Error("Tracker is locked.");
    const iv = toUint8(enc.iv);
    const ct = toUint8(enc.ct);
    const params = enc.aad === 2
      ? { name: "AES-GCM", iv, additionalData: aadForEntry(entryId) }
      : { name: "AES-GCM", iv };
    const ptBuf = await crypto.subtle.decrypt(params, useKey, ct);
    const ptBytes = new Uint8Array(ptBuf);
    try {
      return JSON.parse(new TextDecoder().decode(ptBytes));
    } finally {
      wipeBytes(ptBytes);
    }
  },

  async encryptBlob(entryId, imageId, blob) {
    if (!activeDek) throw new Error("Tracker encryption key is locked.");
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
    const raw = new Uint8Array(await blob.arrayBuffer());
    try {
      const ct = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: aadForBlob(entryId, imageId) },
        activeDek,
        raw
      );
      return { iv, ct: new Uint8Array(ct), type: blob.type || "image/png", aad: 2 };
    } finally {
      wipeBytes(raw);
    }
  },

  async decryptBlob(entryId, imageId, encBlob, { key = null } = {}) {
    const useKey = key || activeDek;
    if (!useKey) throw new Error("Tracker is locked.");
    const iv = toUint8(encBlob.iv);
    const ct = toUint8(encBlob.ct);
    const params = encBlob.aad === 2
      ? { name: "AES-GCM", iv, additionalData: aadForBlob(entryId, imageId) }
      : { name: "AES-GCM", iv };
    const ptBuf = await crypto.subtle.decrypt(params, useKey, ct);
    return new Blob([ptBuf], { type: encBlob.type || "image/png" });
  },
};
