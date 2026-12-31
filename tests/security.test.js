import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import net from "node:net";
import { test } from "node:test";
import { IDBFactory } from "fake-indexeddb";
import {
  credentialAad,
  createWrappedDek,
  dataAad,
  decryptBytes,
  derivePinMaterial,
  encryptBytes,
  KDF_ITERATIONS,
  randomSalt,
  unwrapDek,
  validatePin,
} from "../js/crypto.js";
import { trackerAuth } from "../js/auth.js";
import { getCredential, getDataRecords, openSecurityDb, putDataRecord } from "../js/security-store.js";

globalThis.indexedDB = new IDBFactory();

test("local PIN setup, cooldown, restart, change, removal, and encrypted data preservation", async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (...args) => {
    fetchCalls++;
    return originalFetch(...args);
  };
  try {
    assert.equal(validatePin("0420"), true);
    assert.equal(validatePin("420"), false);
    assert.equal(validatePin("04200"), false);
    assert.equal(validatePin("12a4"), false);
    assert.equal(KDF_ITERATIONS, 600000);

    const salt = randomSalt();
    assert.equal(salt.byteLength, 32);
    const material = await derivePinMaterial("0420", salt);
    assert.equal(material.passwordHash.byteLength, 32);
    assert.equal(material.kek.extractable, false);
    const wrapped = await createWrappedDek(material.kek);
    assert.equal(wrapped.dek.extractable, false);
    assert.equal(wrapped.dek_iv.byteLength, 12);
    const unwrapped = await unwrapDek(material.kek, wrapped.wrapped_dek, wrapped.dek_iv, credentialAad());
    const cipher = await encryptBytes(unwrapped, new TextEncoder().encode("private"), dataAad("sample"));
    assert.equal(new TextDecoder().decode(await decryptBytes(unwrapped, cipher.ciphertext, cipher.iv, dataAad("sample"))), "private");
    await assert.rejects(decryptBytes(unwrapped, cipher.ciphertext, cipher.iv, dataAad("different")));

    const initial = await trackerAuth.initialize();
    assert.equal(initial.needsSetup, true);
    const photo = new Blob([new Uint8Array([1, 2, 3, 4])], { type: "image/png" });
    const originalRecord = {
      id: "entry-1",
      title: "Kept entry",
      text: "preserved note",
      images: [{ id: "photo-1", name: "photo.png", width: 2, height: 2 }],
      imageBlobs: [{ id: "photo-1", blob: photo }],
      blob: photo,
    };
    await trackerAuth.importPlainRecord("entry-1", originalRecord);
    const setup = await trackerAuth.setupPin("0420");
    assert.equal(setup.ok, true);

    const db = await openSecurityDb();
    assert.equal(db.version, 1);
    assert.deepEqual([...db.objectStoreNames].sort(), ["tracker_data", "tracker_meta", "tracker_security"]);
    const credential = await getCredential();
    assert.equal(credential.app_name, "tracker");
    assert.equal(credential.iterations, 600000);
    assert.equal(credential.algorithm, "PBKDF2");
    assert.equal(credential.encryption_algorithm, "AES-256-GCM");
    assert.equal(credential.salt.byteLength, 32);
    assert.equal(credential.password_hash.byteLength, 32);
    assert.equal(credential.wrapped_dek.byteLength, 48);
    assert.equal(credential.dek_iv.byteLength, 12);
    assert.equal(credential.extractable, undefined);
    const stored = await getDataRecords();
    assert.equal(stored.length, 1);
    assert.equal(stored[0].protected, true);
    assert.equal(JSON.stringify({ credential, stored }).includes("0420"), false);

    trackerAuth.lock();
    assert.equal((await trackerAuth.verifyAndUnlock("1111")).ok, false);
    for (let attempt = 0; attempt < 4; attempt++) {
      assert.equal((await trackerAuth.verifyAndUnlock("1111")).ok, false);
    }
    const cooldown = await trackerAuth.verifyAndUnlock("1111");
    assert.equal(cooldown.rateLimited, true);
    assert.ok(cooldown.lockedUntil - Date.now() <= 30000);
    assert.equal((await trackerAuth.verifyAndUnlock("0420")).rateLimited, true);
    const realNow = Date.now;
    Date.now = () => realNow() + 31000;
    try {
      assert.equal((await trackerAuth.verifyAndUnlock("0420")).ok, true);
    } finally {
      Date.now = realNow;
    }

    trackerAuth.lock();
    await trackerAuth.initialize();
    assert.equal(trackerAuth.isUnlocked(), false);
    assert.equal((await trackerAuth.verifyAndUnlock("0420")).ok, true);
    const dataBeforeChange = (await trackerAuth.getAllStoredRecords()).find((row) => row.record_id === "entry-1").payload;
    const oldCredential = await getCredential();
    assert.equal((await trackerAuth.changePin("0420", "9876")).ok, true);
    const changedCredential = await getCredential();
    assert.notDeepEqual([...oldCredential.salt], [...changedCredential.salt]);
    trackerAuth.lock();
    assert.equal((await trackerAuth.verifyAndUnlock("0420")).ok, false);
    assert.equal((await trackerAuth.verifyAndUnlock("9876")).ok, true);
    const dataAfterChange = (await trackerAuth.getAllStoredRecords()).find((row) => row.record_id === "entry-1").payload;
    assert.equal(dataAfterChange.title, dataBeforeChange.title);
    assert.equal(dataAfterChange.text, dataBeforeChange.text);
    assert.deepEqual(
      [...new Uint8Array(await dataAfterChange.imageBlobs[0].blob.arrayBuffer())],
      [1, 2, 3, 4]
    );

    const protectedRow = (await getDataRecords())[0];
    const originalPayload = structuredClone(protectedRow.payload);
    const corrupted = structuredClone(protectedRow.payload);
    corrupted.encPayload.ct[0] ^= 1;
    await putDataRecord(protectedRow.record_id, corrupted, true);
    trackerAuth.lock();
    await assert.rejects(trackerAuth.verifyAndUnlock("9876"), /failed authentication/);
    await putDataRecord(protectedRow.record_id, originalPayload, true);
    assert.equal((await trackerAuth.verifyAndUnlock("9876")).ok, true);

    assert.equal((await trackerAuth.removePin("9876")).ok, true);
    const status = await trackerAuth.getStatus();
    assert.equal(status.securityMode, "unprotected");
    assert.equal(status.configured, false);
    assert.equal(status.unlocked, true);
    assert.equal(await getCredential(), undefined);
    const plainRows = await trackerAuth.getAllStoredRecords();
    const preserved = plainRows.find((row) => row.record_id === "entry-1").payload;
    assert.equal(preserved.title, dataBeforeChange.title);
    assert.deepEqual([...new Uint8Array(await preserved.imageBlobs[0].blob.arrayBuffer())], [1, 2, 3, 4]);
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("legacy auth endpoints are gone and diary API remains unauthorized", async () => {
  const portServer = net.createServer();
  portServer.listen(0, "127.0.0.1");
  await once(portServer, "listening");
  const { port } = portServer.address();
  await new Promise((resolve) => portServer.close(resolve));

  const child = spawn(process.execPath, ["server.js"], {
    cwd: process.cwd(),
    env: { ...process.env, PORT: String(port), HOST: "127.0.0.1" },
    stdio: "ignore",
  });
  const base = `http://127.0.0.1:${port}`;
  try {
    let ready = false;
    for (let attempt = 0; attempt < 40 && !ready; attempt++) {
      try {
        const response = await fetch(`${base}/api/auth/verify`);
        ready = response.status === 410;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    assert.equal(ready, true);

    const verify = await fetch(`${base}/api/auth/verify`, { method: "POST", body: JSON.stringify({ pin: "0420" }) });
    assert.equal(verify.status, 410);
    assert.equal((await verify.json()).code, "LOCAL_AUTH_ONLY");
    const setup = await fetch(`${base}/api/auth/setup`, { method: "POST", body: JSON.stringify({ pin: "0420" }) });
    assert.equal(setup.status, 410);
    assert.equal((await setup.json()).code, "LOCAL_AUTH_ONLY");
    const diary = await fetch(`${base}/api/diary`);
    assert.equal(diary.status, 401);
    assert.equal((await diary.json()).code, "UNAUTHORIZED");
  } finally {
    child.kill();
    await once(child, "exit");
  }
});
