// Device-local password authentication & client-side AES-256-GCM encryption for the diary.
// Everything runs 100% inside this browser profile using Web Crypto API and IndexedDB.
// Passwords, salts, verification hashes, and encryption keys are never sent to any server
// and are never stored in localStorage, sessionStorage, cookies, or environment variables.

export const DB_NAME = "little-wins-artifact";
export const DB_VERSION = 2;
export const WINS_STORE = "wins";
export const META_STORE = "meta";

const AUTH_KEY = "password_auth";
const DISABLED_KEY = "protection_disabled";
const LOCKOUT_KEY = "lockout_state";

const RECORD_VERSION = 2;
export const KDF_ALGORITHM = "PBKDF2";
export const KDF_HASH = "SHA-256";
export const KDF_ITERATIONS = 600000;
const SALT_BYTES = 32;
const IV_BYTES = 12;
const VERIFIER_DOMAIN = new TextEncoder().encode("little-wins-auth-verifier-v2:");

export const PIN_LEN = 4;
const PIN_RE = /^\d{4}$/;
export const MIN_PASSWORD_LEN = 4;
export const MAX_PASSWORD_LEN = 128;

const LOCK_THRESHOLD = 5;
const LOCK_DURATIONS_MS = [60 * 1000, 120 * 1000, 300 * 1000];
const SOFT_DELAYS_MS = { 3: 2000, 4: 4000 };
const ATTEMPT_WINDOW_MS = 10 * 60 * 1000;

let dbPromise = null;
let activeDek = null;          // Non-extractable AES-256-GCM CryptoKey held in memory only while unlocked
let sessionUnlocked = false;   // True when unlocked (either via password or when protection is explicitly off)
let protectionConfigured = false;
let protectionDisabled = false;
let lastStatusLoaded = false;

function ensureWebCrypto() {
  if (!globalThis.crypto?.subtle || !globalThis.crypto?.getRandomValues) {
    throw new Error("Secure browser cryptography is unavailable in this environment.");
  }
}

export function openDiaryDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(WINS_STORE)) {
        db.createObjectStore(WINS_STORE, { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains(META_STORE)) {
        db.createObjectStore(META_STORE, { keyPath: "id" });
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

export function resetDbConnectionForTests() {
  dbPromise = null;
  activeDek = null;
  sessionUnlocked = false;
  protectionConfigured = false;
  protectionDisabled = false;
  lastStatusLoaded = false;
}

async function metaGet(key) {
  const db = await openDiaryDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(META_STORE, "readonly");
    const req = tx.objectStore(META_STORE).get(key);
    tx.oncomplete = () => resolve(req.result || null);
    tx.onerror = () => reject(tx.error || new Error("Could not read local security settings."));
    tx.onabort = () => reject(tx.error || new Error("Local storage read aborted."));
  });
}

async function metaPut(record) {
  const db = await openDiaryDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(META_STORE, "readwrite");
    tx.objectStore(META_STORE).put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("Could not save local security settings."));
    tx.onabort = () => reject(tx.error || new Error("Local storage write aborted."));
  });
}

async function metaDelete(key) {
  const db = await openDiaryDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(META_STORE, "readwrite");
    tx.objectStore(META_STORE).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("Could not clear local security settings."));
    tx.onabort = () => reject(tx.error || new Error("Local storage delete aborted."));
  });
}

async function metaReplaceAuth(authRecord) {
  const db = await openDiaryDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(META_STORE, "readwrite");
    const store = tx.objectStore(META_STORE);
    store.put(authRecord);
    store.delete(DISABLED_KEY);
    store.delete(LOCKOUT_KEY);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("Could not save password record."));
    tx.onabort = () => reject(tx.error || new Error("Password record update aborted."));
  });
}

async function metaDisableAuth() {
  const db = await openDiaryDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(META_STORE, "readwrite");
    const store = tx.objectStore(META_STORE);
    store.delete(AUTH_KEY);
    store.delete(LOCKOUT_KEY);
    store.put({ id: DISABLED_KEY, value: true, updatedAt: new Date().toISOString() });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("Could not update local security settings."));
    tx.onabort = () => reject(tx.error || new Error("Local security update aborted."));
  });
}

function toUint8(val) {
  if (val instanceof Uint8Array) return val;
  if (val instanceof ArrayBuffer) return new Uint8Array(val);
  if (ArrayBuffer.isView(val)) return new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
  throw new Error("Invalid binary data in local storage.");
}

function constantTimeEqual(a, b) {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array)) return false;
  const maxLen = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < maxLen; i++) {
    const x = i < a.length ? a[i] : 0;
    const y = i < b.length ? b[i] : 0;
    diff |= x ^ y;
  }
  return diff === 0;
}

function wipeBytes(arr) {
  if (arr instanceof Uint8Array) arr.fill(0);
}

export function validateNewPin(pin) {
  if (typeof pin !== "string" || !PIN_RE.test(pin)) {
    return { ok: false, error: `Please enter a ${PIN_LEN}-digit PIN.` };
  }
  return { ok: true };
}

export function validateNewPassword(password) {
  return validateNewPin(password);
}

export function evaluatePasswordStrength(password) {
  if (!password) return { score: 0, label: "" };
  let score = 0;
  if (password.length >= 6) score += 1;
  if (password.length >= 10) score += 1;
  const classes = [
    /[a-z]/.test(password),
    /[A-Z]/.test(password),
    /\d/.test(password),
    /[^a-zA-Z0-9]/.test(password),
  ].filter(Boolean).length;
  if (classes >= 2) score += 1;
  if (classes >= 3 || (password.length >= 14 && classes >= 2)) score += 1;
  const capped = Math.min(4, Math.max(1, score));
  const labels = { 1: "weak", 2: "fair", 3: "good", 4: "strong" };
  return { score: capped, label: labels[capped] };
}

// Derive a 256-bit AES-GCM Key Encryption Key (KEK) and a domain-separated SHA-256 auth verifier
// from the password and salt using PBKDF2-SHA256 (>= 600,000 iterations).
async function deriveKeyMaterial(password, saltBytes, iterations = KDF_ITERATIONS, hash = KDF_HASH) {
  ensureWebCrypto();
  const encoder = new TextEncoder();
  const pwBytes = encoder.encode(password);
  let baseKey = null;
  let derived = null;
  let kekBytes = null;
  let verifierInput = null;
  let tagged = null;
  try {
    baseKey = await crypto.subtle.importKey("raw", pwBytes, "PBKDF2", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits(
      {
        name: KDF_ALGORITHM,
        salt: saltBytes,
        iterations,
        hash,
      },
      baseKey,
      512
    );
    derived = new Uint8Array(bits);
    kekBytes = derived.slice(0, 32);
    verifierInput = derived.slice(32, 64);

    tagged = new Uint8Array(VERIFIER_DOMAIN.length + verifierInput.length);
    tagged.set(VERIFIER_DOMAIN, 0);
    tagged.set(verifierInput, VERIFIER_DOMAIN.length);
    const verifierHash = new Uint8Array(await crypto.subtle.digest("SHA-256", tagged));

    const kek = await crypto.subtle.importKey(
      "raw",
      kekBytes,
      { name: "AES-GCM", length: 256 },
      false,
      ["wrapKey", "unwrapKey"]
    );

    return { kek, verifier: verifierHash };
  } finally {
    wipeBytes(pwBytes);
    wipeBytes(derived);
    wipeBytes(kekBytes);
    wipeBytes(verifierInput);
    wipeBytes(tagged);
    baseKey = null;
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

// Re-import raw DEK bytes as non-extractable runtime key when setting up / changing password.
async function toNonExtractableDek(extractableDek, kek, dekWrap) {
  return unwrapDek(dekWrap, kek, { extractable: false });
}

function isValidAuthRecord(rec) {
  return Boolean(
    rec &&
    rec.id === AUTH_KEY &&
    rec.kdf?.algorithm === KDF_ALGORITHM &&
    rec.kdf?.hash === KDF_HASH &&
    typeof rec.kdf?.iterations === "number" &&
    rec.kdf.iterations >= 100000 &&
    rec.salt &&
    rec.verifier &&
    rec.dekWrap?.iv &&
    rec.dekWrap?.wrappedKey
  );
}

// ---------- Persistent rate limiting & progressive delay (no password data stored) ----------
async function readLockout() {
  const rec = await metaGet(LOCKOUT_KEY);
  const now = Date.now();
  if (!rec) return { count: 0, firstAt: now, lockedUntil: 0, lockLevel: 0 };
  const prevCount = Number(rec.count) || 0;
  const prevLevel = Number(rec.lockLevel) || 0;
  if (rec.lockedUntil && now >= rec.lockedUntil) {
    const wasHardLock = prevCount >= LOCK_THRESHOLD;
    const next = {
      count: wasHardLock ? 0 : prevCount,
      firstAt: wasHardLock ? now : (Number(rec.firstAt) || now),
      lockedUntil: 0,
      lockLevel: prevLevel,
    };
    await metaPut({ id: LOCKOUT_KEY, ...next });
    return next;
  }
  if (!rec.lockedUntil && now - (Number(rec.firstAt) || 0) > ATTEMPT_WINDOW_MS) {
    await metaDelete(LOCKOUT_KEY);
    return { count: 0, firstAt: now, lockedUntil: 0, lockLevel: 0 };
  }
  return {
    count: prevCount,
    firstAt: Number(rec.firstAt) || now,
    lockedUntil: Number(rec.lockedUntil) || 0,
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

  await metaPut({
    id: LOCKOUT_KEY,
    count,
    firstAt: cur.firstAt || now,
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
  await metaDelete(LOCKOUT_KEY);
}

// ---------- Public local auth & crypto interface ----------
export const localCrypto = {
  async getStatus() {
    ensureWebCrypto();
    const [authRec, disabledRec, lockout] = await Promise.all([
      metaGet(AUTH_KEY),
      metaGet(DISABLED_KEY),
      readLockout(),
    ]);
    protectionConfigured = isValidAuthRecord(authRec);
    protectionDisabled = !protectionConfigured && Boolean(disabledRec?.value);
    lastStatusLoaded = true;

    const now = Date.now();
    const lockedUntil = lockout.lockedUntil > now ? lockout.lockedUntil : 0;

    return {
      configured: protectionConfigured,
      protectionDisabled,
      needsSetup: !protectionConfigured && !protectionDisabled,
      unlocked: sessionUnlocked && (!protectionConfigured || Boolean(activeDek)),
      hasDek: Boolean(activeDek),
      lockedUntil,
      remainingAttempts: Math.max(0, LOCK_THRESHOLD - lockout.count),
    };
  },

  isConfigured() {
    return protectionConfigured;
  },

  isDisabled() {
    return protectionDisabled;
  },

  isUnlocked() {
    if (!lastStatusLoaded) return false;
    if (protectionConfigured) return sessionUnlocked && Boolean(activeDek);
    return sessionUnlocked;
  },

  hasEncryptionKey() {
    return Boolean(activeDek);
  },

  unlockUnprotected() {
    if (protectionConfigured) return false;
    sessionUnlocked = true;
    return true;
  },

  async disableOnFirstRun() {
    await metaDisableAuth();
    activeDek = null;
    protectionConfigured = false;
    protectionDisabled = true;
    sessionUnlocked = true;
    lastStatusLoaded = true;
    return { ok: true };
  },

  async setupPin(newPin) {
    return this.setupPassword(newPin);
  },

  async setupPassword(newPassword) {
    ensureWebCrypto();
    const check = validateNewPin(newPassword);
    if (!check.ok) return { ok: false, error: check.error };

    const existing = await metaGet(AUTH_KEY);
    if (isValidAuthRecord(existing)) {
      return { ok: false, error: "A PIN is already set on this device." };
    }

    const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
    const { kek, verifier } = await deriveKeyMaterial(newPassword, salt, KDF_ITERATIONS, KDF_HASH);
    let tempDek = await generateDek();
    try {
      const dekWrap = await wrapDek(tempDek, kek);
      const nowIso = new Date().toISOString();
      const record = {
        id: AUTH_KEY,
        version: RECORD_VERSION,
        kdf: {
          algorithm: KDF_ALGORITHM,
          hash: KDF_HASH,
          iterations: KDF_ITERATIONS,
        },
        salt,
        verifier,
        dekWrap,
        encryptionEnabled: true,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      await metaReplaceAuth(record);
      activeDek = await toNonExtractableDek(tempDek, kek, dekWrap);
      protectionConfigured = true;
      protectionDisabled = false;
      sessionUnlocked = true;
      lastStatusLoaded = true;
      return { ok: true };
    } finally {
      tempDek = null;
    }
  },

  async verifyAndUnlock(password) {
    ensureWebCrypto();
    const authRec = await metaGet(AUTH_KEY);
    if (!isValidAuthRecord(authRec)) {
      protectionConfigured = false;
      return { ok: false, error: "No local PIN is configured on this device." };
    }

    const lockout = await readLockout();
    const now = Date.now();
    if (lockout.lockedUntil > now) {
      return {
        ok: false,
        rateLimited: true,
        lockedUntil: lockout.lockedUntil,
        remainingAttempts: Math.max(0, LOCK_THRESHOLD - lockout.count),
        error: "Too many attempts. Please wait a moment.",
      };
    }

    const salt = toUint8(authRec.salt);
    const storedVerifier = toUint8(authRec.verifier);
    const iterations = Number(authRec.kdf.iterations) || KDF_ITERATIONS;
    const hash = authRec.kdf.hash || KDF_HASH;

    const candidatePassword = typeof password === "string" ? password : "";
    const { kek, verifier } = await deriveKeyMaterial(candidatePassword, salt, iterations, hash);
    const matched = constantTimeEqual(verifier, storedVerifier);

    if (!matched) {
      const fail = await recordFailure();
      return {
        ok: false,
        rateLimited: fail.lockedUntil > Date.now(),
        lockedUntil: fail.lockedUntil,
        remainingAttempts: fail.remainingAttempts,
        error: fail.isHardLock
          ? "Too many incorrect attempts. Please wait before trying again."
          : "Incorrect PIN. Please try again.",
      };
    }

    try {
      const dek = await unwrapDek(authRec.dekWrap, kek, { extractable: false });
      await clearLockout();
      activeDek = dek;
      protectionConfigured = true;
      protectionDisabled = false;
      sessionUnlocked = true;
      lastStatusLoaded = true;
      return { ok: true };
    } catch {
      const fail = await recordFailure();
      return {
        ok: false,
        rateLimited: fail.lockedUntil > Date.now(),
        lockedUntil: fail.lockedUntil,
        remainingAttempts: fail.remainingAttempts,
        error: "Could not unlock your diary key. Please check your PIN.",
      };
    }
  },

  async verifyCurrentPassword(currentPassword, { extractable = false } = {}) {
    ensureWebCrypto();
    const authRec = await metaGet(AUTH_KEY);
    if (!isValidAuthRecord(authRec)) {
      return { ok: false, error: "No local PIN is set." };
    }

    const lockout = await readLockout();
    const now = Date.now();
    if (lockout.lockedUntil > now) {
      return {
        ok: false,
        rateLimited: true,
        lockedUntil: lockout.lockedUntil,
        remainingAttempts: Math.max(0, LOCK_THRESHOLD - lockout.count),
        error: "Too many attempts. Please wait a moment.",
      };
    }

    const salt = toUint8(authRec.salt);
    const storedVerifier = toUint8(authRec.verifier);
    const iterations = Number(authRec.kdf.iterations) || KDF_ITERATIONS;
    const hash = authRec.kdf.hash || KDF_HASH;
    const { kek, verifier } = await deriveKeyMaterial(
      typeof currentPassword === "string" ? currentPassword : "",
      salt,
      iterations,
      hash
    );

    if (!constantTimeEqual(verifier, storedVerifier)) {
      const fail = await recordFailure();
      return {
        ok: false,
        rateLimited: fail.lockedUntil > Date.now(),
        lockedUntil: fail.lockedUntil,
        remainingAttempts: fail.remainingAttempts,
        error: fail.isHardLock
          ? "Too many incorrect attempts. Please wait before trying again."
          : "Current PIN is incorrect.",
      };
    }

    const dek = await unwrapDek(authRec.dekWrap, kek, { extractable });
    await clearLockout();
    return { ok: true, authRec, dek };
  },

  async changePin(currentPin, newPin) {
    return this.changePassword(currentPin, newPin);
  },

  async changePassword(currentPassword, newPassword) {
    ensureWebCrypto();
    const check = validateNewPin(newPassword);
    if (!check.ok) return { ok: false, error: check.error };

    const verified = await this.verifyCurrentPassword(currentPassword, { extractable: true });
    if (!verified.ok) return verified;

    let tempDek = verified.dek;
    try {
      const newSalt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
      const { kek, verifier } = await deriveKeyMaterial(newPassword, newSalt, KDF_ITERATIONS, KDF_HASH);
      const newDekWrap = await wrapDek(tempDek, kek);
      const updatedRecord = {
        id: AUTH_KEY,
        version: RECORD_VERSION,
        kdf: {
          algorithm: KDF_ALGORITHM,
          hash: KDF_HASH,
          iterations: KDF_ITERATIONS,
        },
        salt: newSalt,
        verifier,
        dekWrap: newDekWrap,
        encryptionEnabled: true,
        createdAt: verified.authRec.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      await metaReplaceAuth(updatedRecord);
      activeDek = await toNonExtractableDek(tempDek, kek, newDekWrap);
      protectionConfigured = true;
      protectionDisabled = false;
      sessionUnlocked = true;
      return { ok: true };
    } finally {
      tempDek = null;
    }
  },

  async removePin(currentPin, decryptAllEntries) {
    return this.removePassword(currentPin, decryptAllEntries);
  },

  async removePassword(currentPassword, decryptAllEntries) {
    ensureWebCrypto();
    const verified = await this.verifyCurrentPassword(currentPassword, { extractable: false });
    if (!verified.ok) return verified;

    // Ensure the runtime DEK is available to decrypt every existing entry before removing the lock record.
    activeDek = verified.dek;
    if (typeof decryptAllEntries === "function") {
      await decryptAllEntries();
    }

    await metaDisableAuth();
    activeDek = null;
    protectionConfigured = false;
    protectionDisabled = true;
    sessionUnlocked = true;
    lastStatusLoaded = true;
    return { ok: true };
  },

  lock() {
    activeDek = null;
    sessionUnlocked = false;
  },

  // ---------- AES-256-GCM content & attachment encryption helpers ----------
  async encryptJson(obj) {
    if (!activeDek) throw new Error("Diary encryption key is locked.");
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
    const plaintext = new TextEncoder().encode(JSON.stringify(obj));
    try {
      const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, activeDek, plaintext);
      return { iv, ct: new Uint8Array(ct) };
    } finally {
      wipeBytes(plaintext);
    }
  },

  async decryptJson(enc) {
    if (!activeDek) throw new Error("Diary is locked.");
    const iv = toUint8(enc.iv);
    const ct = toUint8(enc.ct);
    const ptBuf = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, activeDek, ct);
    const ptBytes = new Uint8Array(ptBuf);
    try {
      return JSON.parse(new TextDecoder().decode(ptBytes));
    } finally {
      wipeBytes(ptBytes);
    }
  },

  async encryptBlob(blob) {
    if (!activeDek) throw new Error("Diary encryption key is locked.");
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
    const raw = new Uint8Array(await blob.arrayBuffer());
    try {
      const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, activeDek, raw);
      return { iv, ct: new Uint8Array(ct), type: blob.type || "image/png" };
    } finally {
      wipeBytes(raw);
    }
  },

  async decryptBlob(encBlob) {
    if (!activeDek) throw new Error("Diary is locked.");
    const iv = toUint8(encBlob.iv);
    const ct = toUint8(encBlob.ct);
    const ptBuf = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, activeDek, ct);
    return new Blob([ptBuf], { type: encBlob.type || "image/png" });
  },
};
