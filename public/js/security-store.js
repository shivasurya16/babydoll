import { APP_NAME } from "./crypto.js";

export const DB_NAME = "tracker_security_db";
export const DB_VERSION = 1;
export const CREDENTIAL_ID = APP_NAME;
export const DATA_STORE = "tracker_data";
export const SECURITY_STORE = "tracker_security";
export const META_STORE = "tracker_meta";

const META_SECURITY_MODE = "security_mode";
const META_ACTIVE_GENERATION = "active_generation";
const META_SETUP_COMPLETE = "setup_complete";
const META_MIGRATION = "migration_v1";
const META_ATTEMPTS = "failed_attempts";
const LEGACY_DB_NAME = "little-wins-artifact";
const LEGACY_DATA_STORE = "wins";
const LEGACY_AUTH_STORE = "tracker_auth";
const LEGACY_META_STORE = "meta";

let dbPromise = null;

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("IndexedDB request failed."));
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error || new Error("IndexedDB transaction failed."));
    tx.onabort = () => reject(tx.error || new Error("IndexedDB transaction was aborted."));
  });
}

export function openSecurityDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(SECURITY_STORE)) db.createObjectStore(SECURITY_STORE, { keyPath: "id" });
      if (!db.objectStoreNames.contains(DATA_STORE)) db.createObjectStore(DATA_STORE, { keyPath: "id" });
      if (!db.objectStoreNames.contains(META_STORE)) db.createObjectStore(META_STORE, { keyPath: "id" });
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };
    request.onerror = () => {
      dbPromise = null;
      reject(request.error || new Error("Could not open Tracker security storage."));
    };
    request.onblocked = () => reject(new Error("Tracker security storage is blocked by another tab."));
  });
  return dbPromise;
}

function idFor(generation, recordId) {
  return `${generation}:${String(recordId)}`;
}

async function openLegacyDb() {
  if (typeof indexedDB.databases === "function") {
    const databases = await indexedDB.databases();
    if (!databases.some((database) => database.name === LEGACY_DB_NAME)) return null;
  }
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open(LEGACY_DB_NAME);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("Could not inspect previous local data."));
  });
  if (!db.objectStoreNames.contains(LEGACY_DATA_STORE)) {
    db.close();
    return null;
  }
  return db;
}

export async function openPreviousSecurityDb() {
  return openLegacyDb();
}

async function migrateExistingDiaryData(db) {
  const migration = await requestResult(db.transaction(META_STORE, "readonly").objectStore(META_STORE).get(META_MIGRATION));
  if (migration) return migration;

  const legacyDb = await openLegacyDb();
  if (!legacyDb) {
    const marker = { id: META_MIGRATION, state: "complete", records: 0, completed_at: new Date().toISOString() };
    const tx = db.transaction(META_STORE, "readwrite");
    tx.objectStore(META_STORE).put(marker);
    await txDone(tx);
    return marker;
  }

  let oldRows;
  try {
    const tx = legacyDb.transaction(LEGACY_DATA_STORE, "readonly");
    oldRows = await requestResult(tx.objectStore(LEGACY_DATA_STORE).getAll());
  } finally {
    legacyDb.close();
  }

  const encryptedRows = oldRows.filter((row) => row?.enc === 1 || row?.enc === 2);
  const generation = "import-1";
  const tx = db.transaction([META_STORE, DATA_STORE], "readwrite");
  const data = tx.objectStore(DATA_STORE);
  const meta = tx.objectStore(META_STORE);
  const plainRows = oldRows.filter((row) => row?.id && row?.enc !== 1 && row?.enc !== 2);
  for (const row of plainRows) {
    data.put({
      id: idFor(generation, row.id),
      record_id: String(row.id),
      generation,
      protected: false,
      payload: row,
    });
  }
  const marker = encryptedRows.length
    ? {
      id: META_MIGRATION,
      state: "legacy_encrypted",
      encrypted_records: encryptedRows.length,
      plaintext_records_imported: plainRows.length,
      detected_at: new Date().toISOString(),
    }
    : {
      id: META_MIGRATION,
      state: "complete",
      records: plainRows.length,
      completed_at: new Date().toISOString(),
    };
  meta.put(marker);
  meta.put({ id: META_ACTIVE_GENERATION, value: generation });
  meta.put({ id: META_SECURITY_MODE, value: "unprotected" });
  await txDone(tx);
  return marker;
}

async function seedMetadata(db) {
  const tx = db.transaction(META_STORE, "readwrite");
  const store = tx.objectStore(META_STORE);
  const mode = store.get(META_SECURITY_MODE);
  const generation = store.get(META_ACTIVE_GENERATION);
  mode.onsuccess = () => {
    if (!mode.result) store.put({ id: META_SECURITY_MODE, value: "unprotected" });
  };
  generation.onsuccess = () => {
    if (!generation.result) store.put({ id: META_ACTIVE_GENERATION, value: "g0" });
  };
  await txDone(tx);
}

export async function initializeSecurityStore() {
  const db = await openSecurityDb();
  await seedMetadata(db);
  const migration = await migrateExistingDiaryData(db);
  return { db, migration };
}

export async function getCredential() {
  const db = await openSecurityDb();
  return requestResult(db.transaction(SECURITY_STORE, "readonly").objectStore(SECURITY_STORE).get(CREDENTIAL_ID));
}

export async function getSecurityStatus() {
  const db = await openSecurityDb();
  const tx = db.transaction(META_STORE, "readonly");
  const [mode, generation, migration, attempts, setupComplete] = await Promise.all([
    requestResult(tx.objectStore(META_STORE).get(META_SECURITY_MODE)),
    requestResult(tx.objectStore(META_STORE).get(META_ACTIVE_GENERATION)),
    requestResult(tx.objectStore(META_STORE).get(META_MIGRATION)),
    requestResult(tx.objectStore(META_STORE).get(META_ATTEMPTS)),
    requestResult(tx.objectStore(META_STORE).get(META_SETUP_COMPLETE)),
  ]);
  return {
    security_mode: mode?.value || "unprotected",
    generation: generation?.value || "g0",
    migration: migration || null,
    attempts: attempts || { failures: 0, cooldown_until: 0 },
    setup_complete: setupComplete?.value === true,
  };
}

export async function getDataRecords() {
  const db = await openSecurityDb();
  const status = await getSecurityStatus();
  const tx = db.transaction(DATA_STORE, "readonly");
  const rows = await requestResult(tx.objectStore(DATA_STORE).getAll());
  return rows.filter((row) => row?.generation === status.generation);
}

export async function getGenerationRecords(generation) {
  const db = await openSecurityDb();
  const tx = db.transaction(DATA_STORE, "readonly");
  const rows = await requestResult(tx.objectStore(DATA_STORE).getAll());
  return rows.filter((row) => row?.generation === generation);
}

export async function putDataRecord(recordId, payload, protectedPayload = false) {
  const db = await openSecurityDb();
  const status = await getSecurityStatus();
  const tx = db.transaction(DATA_STORE, "readwrite");
  tx.objectStore(DATA_STORE).put({
    id: idFor(status.generation, recordId),
    record_id: String(recordId),
    generation: status.generation,
    protected: Boolean(protectedPayload),
    payload,
  });
  await txDone(tx);
}

export async function deleteDataRecord(recordId) {
  const db = await openSecurityDb();
  const status = await getSecurityStatus();
  const tx = db.transaction(DATA_STORE, "readwrite");
  tx.objectStore(DATA_STORE).delete(idFor(status.generation, recordId));
  await txDone(tx);
}

export async function stageGeneration(records, protectedMode) {
  const db = await openSecurityDb();
  const generation = `g-${crypto.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`}`;
  const tx = db.transaction(DATA_STORE, "readwrite");
  const store = tx.objectStore(DATA_STORE);
  for (const record of records) {
    if (!record?.record_id) throw new Error("Cannot stage a Tracker record without an id.");
    store.put({
      id: idFor(generation, record.record_id),
      record_id: String(record.record_id),
      generation,
      protected: Boolean(protectedMode),
      payload: record.payload,
    });
  }
  await txDone(tx);
  return generation;
}

export async function commitGeneration(generation, { credential = null, securityMode, migrationComplete = false }) {
  if (!generation || !["protected", "unprotected"].includes(securityMode)) {
    throw new Error("Invalid Tracker security state transition.");
  }
  const db = await openSecurityDb();
  const tx = db.transaction([SECURITY_STORE, DATA_STORE, META_STORE], "readwrite");
  const security = tx.objectStore(SECURITY_STORE);
  const meta = tx.objectStore(META_STORE);
  if (credential) security.put(credential);
  else security.delete(CREDENTIAL_ID);
  meta.put({ id: META_ACTIVE_GENERATION, value: generation });
  meta.put({ id: META_SECURITY_MODE, value: securityMode });
  meta.put({ id: META_SETUP_COMPLETE, value: true });
  meta.delete(META_ATTEMPTS);
  if (migrationComplete) {
    meta.put({
      id: META_MIGRATION,
      state: "complete",
      records_migrated: true,
      completed_at: new Date().toISOString(),
    });
  }

  const data = tx.objectStore(DATA_STORE);
  const cursorRequest = data.openCursor();
  cursorRequest.onsuccess = () => {
    const cursor = cursorRequest.result;
    if (!cursor) return;
    if (cursor.value?.generation !== generation) cursor.delete();
    cursor.continue();
  };
  await txDone(tx);
}

export async function getAttemptState() {
  const db = await openSecurityDb();
  const tx = db.transaction(META_STORE, "readonly");
  return (await requestResult(tx.objectStore(META_STORE).get(META_ATTEMPTS))) || { failures: 0, cooldown_until: 0 };
}

export async function recordFailedAttempt() {
  const db = await openSecurityDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(META_STORE, "readwrite");
    const store = tx.objectStore(META_STORE);
    const request = store.get(META_ATTEMPTS);
    let result;
    request.onsuccess = () => {
      const previous = request.result || { failures: 0, cooldown_until: 0 };
      const now = Date.now();
      const failures = previous.cooldown_until > now ? previous.failures : Number(previous.failures) || 0;
      const nextFailures = failures + 1;
      const cooldownUntil = nextFailures >= 5 ? now + 30000 : 0;
      result = { failures: nextFailures, cooldown_until: cooldownUntil };
      store.put({ id: META_ATTEMPTS, ...result });
    };
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error || new Error("Could not save PIN attempt status."));
    tx.onabort = () => reject(tx.error || new Error("Could not save PIN attempt status."));
  });
}

export async function clearFailedAttempts() {
  const db = await openSecurityDb();
  const tx = db.transaction(META_STORE, "readwrite");
  tx.objectStore(META_STORE).delete(META_ATTEMPTS);
  await txDone(tx);
}

export async function completeLegacyMigration(records) {
  const db = await openSecurityDb();
  const tx = db.transaction(META_STORE, "readwrite");
  tx.objectStore(META_STORE).put({
    id: META_MIGRATION,
    state: "complete",
    records: records.length,
    completed_at: new Date().toISOString(),
  });
  await txDone(tx);
}

export async function retireLegacyStorageAfterMigration() {
  const existingDb = await openLegacyDb();
  if (!existingDb) return { records: 0, credentials: 0 };
  existingDb.close();
  let blocked = false;
  const legacyDb = await new Promise((resolve, reject) => {
    const request = indexedDB.open(LEGACY_DB_NAME, 4);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(LEGACY_DATA_STORE)) db.createObjectStore(LEGACY_DATA_STORE, { keyPath: "id" });
      if (!db.objectStoreNames.contains(LEGACY_META_STORE)) db.createObjectStore(LEGACY_META_STORE, { keyPath: "id" });
      if (!db.objectStoreNames.contains(LEGACY_AUTH_STORE)) db.createObjectStore(LEGACY_AUTH_STORE, { keyPath: "id" });
    };
    request.onsuccess = () => {
      if (blocked) {
        request.result.close();
        return;
      }
      resolve(request.result);
    };
    request.onerror = () => reject(request.error || new Error("Could not retire the previous local data store."));
    request.onblocked = () => {
      blocked = true;
      reject(new Error("A previous Tracker tab is still using the old local data store. Close it and retry."));
    };
  });
  const stores = [LEGACY_DATA_STORE, LEGACY_META_STORE, LEGACY_AUTH_STORE]
    .filter((name) => legacyDb.objectStoreNames.contains(name));
  const tx = legacyDb.transaction(stores, "readwrite");
  let removedRecords = 0;
  let removedCredentials = 0;
  if (stores.includes(LEGACY_DATA_STORE)) {
    const data = tx.objectStore(LEGACY_DATA_STORE);
    const request = data.openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      cursor.delete();
      removedRecords++;
      cursor.continue();
    };
  }
  if (stores.includes(LEGACY_META_STORE)) {
    const meta = tx.objectStore(LEGACY_META_STORE);
    for (const id of ["password_auth", "protection_disabled", "lockout_state"]) {
      meta.delete(id);
      removedCredentials++;
    }
  }
  if (stores.includes(LEGACY_AUTH_STORE)) {
    const auth = tx.objectStore(LEGACY_AUTH_STORE);
    for (const id of [
      "tracker_pin_record_v1",
      "tracker_device_key_v1",
      "tracker_lockout_v1",
      "tracker_reset_state_v1",
      "tracker_protection_disabled_v1",
    ]) {
      auth.delete(id);
      removedCredentials++;
    }
  }
  try {
    await txDone(tx);
  } finally {
    legacyDb.close();
  }

  // The new encrypted generation has already been verified before this legacy-copy cleanup.
  for (const storage of [globalThis.localStorage, globalThis.sessionStorage]) {
    if (!storage) continue;
    const obsolete = [];
    for (let index = 0; index < storage.length; index++) {
      const key = storage.key(index);
      if (key && /^(?:lwa\.(?:pin|pass|password|auth|lockout)|tracker[._-]?(?:pin|pass|password|auth|lockout)|babydoll[._-]?(?:pin|pass|auth))/i.test(key)) {
        obsolete.push(key);
      }
    }
    for (const key of obsolete) storage.removeItem(key);
  }
  return { records: removedRecords, credentials: removedCredentials };
}
