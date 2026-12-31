// Where wins live. One small interface, two backends:
//   files   - installed app with full access: ~/Documents/Little Wins Artifact/YYYY-MM/<name>.json (+ .png)
//   browser - IndexedDB in this viewer's browser
// An entry: { id, createdAt, date, day, time, kind, title, text, images: [{ id, name, width, height }], image, width, height }
// Existing single-image / text-only entries in IndexedDB v1 are preserved and normalized on read.
import { trackerAuth, openTrackerDb, WINS_STORE } from "./tracker-auth.js";

const ROOT = "~/Documents/Little Wins Artifact";
const TZ = "Asia/Kolkata";
const pad = (n) => String(n).padStart(2, "0");
const newId = () => Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);

const DATE_FMT = new Intl.DateTimeFormat("en-IN", { timeZone: TZ, day: "numeric", month: "short", year: "numeric" });
const DAY_FMT = new Intl.DateTimeFormat("en-IN", { timeZone: TZ, weekday: "long" });
const TIME_FMT = new Intl.DateTimeFormat("en-IN", { timeZone: TZ, hour: "numeric", minute: "2-digit", hour12: true });
const MONTH_FMT = new Intl.DateTimeFormat("en-IN", { timeZone: TZ, month: "long" });
const DAYNUM_FMT = new Intl.DateTimeFormat("en-IN", { timeZone: TZ, day: "numeric" });
const YMD_FMT = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" });

export function formatStamp(isoOrDate) {
  const d = isoOrDate instanceof Date ? isoOrDate : new Date(isoOrDate);
  if (isNaN(d)) return { date: "", day: "", time: "", month: "", dayNum: "", ymd: "" };
  return {
    date: DATE_FMT.format(d),
    day: DAY_FMT.format(d),
    time: TIME_FMT.format(d).toLowerCase(),
    month: MONTH_FMT.format(d).toLowerCase(),
    dayNum: DAYNUM_FMT.format(d),
    ymd: YMD_FMT.format(d),
  };
}

export function stampFields(iso) {
  const s = formatStamp(iso);
  return { date: s.date, day: s.day, time: s.time };
}

export function entryKind(text, images, title = "") {
  const hasImg = Array.isArray(images) && images.length > 0;
  const hasText = Boolean((text && text.trim()) || (title && title.trim()));
  if (hasImg && hasText) return "mixed";
  if (hasImg) return "screenshot";
  return "note";
}

function normalizeImages(raw) {
  if (Array.isArray(raw.images)) {
    return raw.images
      .filter((x) => x && (x.id || x.name))
      .map((x, i) => ({
        id: x.id || `${raw.id}-img-${i}`,
        name: x.name || `${x.id || raw.id + "-" + i}.png`,
        width: x.width || 4,
        height: x.height || 3,
      }));
  }
  if (raw.image) {
    return [{
      id: `${raw.id}-0`,
      name: raw.image,
      width: raw.width || 4,
      height: raw.height || 3,
    }];
  }
  return [];
}

export function normalizeWin(raw) {
  const createdAt = raw.createdAt || new Date().toISOString();
  const stamp = stampFields(createdAt);
  const title = typeof raw.title === "string" ? raw.title : "";
  const text = typeof raw.text === "string" ? raw.text : "";
  const images = normalizeImages(raw);
  const first = images[0] || null;
  return {
    id: raw.id,
    createdAt,
    date: raw.date || stamp.date,
    day: raw.day || stamp.day,
    time: raw.time || stamp.time,
    title,
    text,
    images,
    kind: entryKind(text, images, title),
    image: first ? first.name : null,
    ...(first ? { width: first.width, height: first.height } : {}),
  };
}

function syncDerived(w) {
  const first = w.images?.[0] || null;
  w.kind = entryKind(w.text, w.images, w.title);
  w.image = first ? first.name : null;
  if (first) { w.width = first.width; w.height = first.height; }
  else { delete w.width; delete w.height; }
  return w;
}

// Any picture a browser can decode becomes a PNG, at most 2600 px on its long side.
export async function toPng(blob) {
  const bmp = await createImageBitmap(blob);
  const k = Math.min(1, 2600 / Math.max(bmp.width, bmp.height));
  if (k === 1 && blob.type === "image/png") {          // already what we keep: no need to draw and encode it again
    const same = { png: blob.slice(0, blob.size, "image/png"), width: bmp.width, height: bmp.height };
    bmp.close?.();
    return same;
  }
  const c = document.createElement("canvas");
  c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
  c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close?.();
  const png = await new Promise((r) => c.toBlob(r, "image/png"));
  if (!png) throw new Error("could not read that picture");
  return { png, width: c.width, height: c.height };
}

function fresh({ title, text, createdAt }) {
  const iso = createdAt || new Date().toISOString();
  const stamp = stampFields(iso);
  return {
    id: newId(),
    createdAt: iso,
    date: stamp.date,
    day: stamp.day,
    time: stamp.time,
    title: (title || "").trim(),
    text: (text || "").trim(),
    images: [],
    kind: "note",
    image: null,
  };
}

const byDate = (a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0);
const blobListFrom = (input) => {
  if (Array.isArray(input.blobs)) return input.blobs.filter(Boolean);
  if (input.blob) return [input.blob];
  return [];
};

// ---------------------------------------------------------------- files on disk
export function fileStorage(desktop) {
  const { fs, shell } = desktop;
  const urls = new Map(), where = new Map();       // imageId -> blob: URL, entryId -> { dir, name }
  const clean = (w) => { const { _dir, _name, ...rest } = w; return rest; };

  return {
    kind: "files",
    async list() {
      let months;
      try { months = await fs.readdir(ROOT); } catch (e) { if (String(e.message).startsWith("ENOENT")) return []; throw e; }
      const out = [];
      await Promise.all(months.filter((m) => m.isDirectory && /^\d{4}-\d{2}$/.test(m.name)).map(async (m) => {
        const dir = `${ROOT}/${m.name}`;
        const names = (await fs.readdir(dir)).filter((f) => f.isFile && f.name.endsWith(".json"));
        await Promise.all(names.map(async (f) => {
          try {
            const raw = JSON.parse(await fs.readFile(`${dir}/${f.name}`, "utf8"));
            if (!raw || !raw.id || !raw.createdAt) return;
            const w = normalizeWin(raw);
            where.set(w.id, { dir, name: f.name.slice(0, -5) });
            out.push(w);
          } catch { /* a file that is not ours */ }
        }));
      }));
      return out.sort(byDate);
    },
    async add(entry) {
      const w = fresh(entry);
      const rawBlobs = blobListFrom(entry);
      const d = new Date(w.createdAt);
      const dir = `${ROOT}/${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
      const name = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${w.id.slice(-6)}`;
      await fs.mkdir(dir, { recursive: true });
      for (let i = 0; i < rawBlobs.length; i++) {
        const size = await toPng(rawBlobs[i]);
        const imgId = `${w.id}-${i}-${Math.random().toString(36).slice(2, 5)}`;
        const fname = i === 0 ? `${name}.png` : `${name}-${i}.png`;
        await fs.writeFile(`${dir}/${fname}`, new Uint8Array(await size.png.arrayBuffer()));
        w.images.push({ id: imgId, name: fname, width: size.width, height: size.height });
        urls.set(imgId, URL.createObjectURL(size.png));
      }
      syncDerived(w);
      await fs.writeFile(`${dir}/${name}.json`, JSON.stringify(w, null, 1), "utf8");
      where.set(w.id, { dir, name });
      return w;
    },
    async update(w, patch = {}) {
      const at = where.get(w.id);
      if ("title" in patch) w.title = String(patch.title || "").trim();
      if ("text" in patch) w.text = String(patch.text || "").trim();
      if ("createdAt" in patch && patch.createdAt) {
        w.createdAt = patch.createdAt;
        Object.assign(w, stampFields(w.createdAt));
      }
      if (Array.isArray(patch.removeImageIds) && patch.removeImageIds.length) {
        const rm = new Set(patch.removeImageIds);
        const kept = [];
        for (const im of w.images || []) {
          if (rm.has(im.id)) {
            await shell.trashItem(`${at.dir}/${im.name}`).catch(() => {});
            const u = urls.get(im.id); if (u) URL.revokeObjectURL(u);
            urls.delete(im.id);
          } else kept.push(im);
        }
        w.images = kept;
      }
      if (Array.isArray(patch.addBlobs) && patch.addBlobs.length) {
        await fs.mkdir(at.dir, { recursive: true });
        for (const b of patch.addBlobs) {
          const size = await toPng(b);
          const imgId = `${w.id}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
          const fname = `${at.name}-${imgId.slice(-5)}.png`;
          await fs.writeFile(`${at.dir}/${fname}`, new Uint8Array(await size.png.arrayBuffer()));
          w.images.push({ id: imgId, name: fname, width: size.width, height: size.height });
          urls.set(imgId, URL.createObjectURL(size.png));
        }
      }
      syncDerived(w);
      await fs.writeFile(`${at.dir}/${at.name}.json`, JSON.stringify(clean(w), null, 1), "utf8");
      return w;
    },
    async remove(w) {                                 // to the Trash, never deleted for good
      const at = where.get(w.id);
      for (const im of w.images || []) {
        await shell.trashItem(`${at.dir}/${im.name}`).catch(() => {});
        const u = urls.get(im.id); if (u) URL.revokeObjectURL(u);
        urls.delete(im.id);
      }
      await shell.trashItem(`${at.dir}/${at.name}.json`);
      where.delete(w.id);
    },
    async urlFor(w, img) {
      if (!img) return null;
      if (!urls.has(img.id)) {
        const bytes = await fs.readFile(`${where.get(w.id).dir}/${img.name}`);
        urls.set(img.id, URL.createObjectURL(new Blob([bytes], { type: "image/png" })));
      }
      return urls.get(img.id);
    },
    async url(w) { return this.urlFor(w, w.images?.[0]); },
    async urls(w) {
      const list = w.images || [];
      return Promise.all(list.map(async (im) => ({ ...im, url: await this.urlFor(w, im) })));
    },
    async blob(w) {
      const first = w.images?.[0];
      return first ? (await fetch(await this.urlFor(w, first))).blob() : null;
    },
    async blobs(w) {
      const list = w.images || [];
      return Promise.all(list.map(async (im) => (await fetch(await this.urlFor(w, im))).blob()));
    },
    async reveal() { await fs.mkdir(ROOT, { recursive: true }); await shell.openPath(ROOT); },
  };
}

// ---------------------------------------------------------------- this browser
export function browserStorage() {
  const urls = new Map(), blobs = new Map();          // imageId -> blob: URL, imageId -> Blob
  let memory = null;                                  // used only if IndexedDB is refused

  let dbp = null;
  const tx = async (mode, fn) => {
    if (memory) return fn(null)?.result;
    try {
      dbp ||= openTrackerDb();
      const db = await dbp;
      return await new Promise((ok, bad) => {
        const t = db.transaction(WINS_STORE, mode), req = fn(t.objectStore(WINS_STORE));
        t.oncomplete = () => ok(req?.result);
        t.onerror = () => bad(t.error);
        t.onabort = () => bad(t.error);
      });
    } catch {
      memory = new Map();
      self.dispatchEvent(new CustomEvent("lwa-storage-lost"));
      return fn(null)?.result;
    }
  };

  function cacheRowBlobs(row, w) {
    if (Array.isArray(row.imageBlobs) && row.imageBlobs.length) {
      for (const item of row.imageBlobs) {
        if (item?.id && item?.blob) {
          blobs.set(item.id, item.blob);
          if (!urls.has(item.id)) urls.set(item.id, URL.createObjectURL(item.blob));
        }
      }
    } else if (row.blob && w.images[0]) {
      const id = w.images[0].id;
      blobs.set(id, row.blob);
      if (!urls.has(id)) urls.set(id, URL.createObjectURL(row.blob));
    }
  }

  function buildPlainRow(w, explicitBlobs = null) {
    const imageBlobs = explicitBlobs || (w.images || [])
      .map((im) => ({ id: im.id, blob: blobs.get(im.id) || null }))
      .filter((x) => x.blob);
    return {
      ...w,
      imageBlobs,
      blob: imageBlobs[0]?.blob || null,
    };
  }

  async function buildRow(w, explicitBlobs = null) {
    const imageBlobs = explicitBlobs || (w.images || [])
      .map((im) => ({ id: im.id, blob: blobs.get(im.id) || null }))
      .filter((x) => x.blob);

    if (!trackerAuth.hasEncryptionKey()) {
      return buildPlainRow(w, imageBlobs);
    }

    const payload = {
      createdAt: w.createdAt,
      date: w.date,
      day: w.day,
      time: w.time,
      title: w.title || "",
      text: w.text || "",
      images: w.images || [],
      kind: w.kind,
      image: w.image || null,
      ...(w.width ? { width: w.width } : {}),
      ...(w.height ? { height: w.height } : {}),
    };
    const encPayload = await trackerAuth.encryptJson(w.id, payload);
    const encBlobs = [];
    for (const item of imageBlobs) {
      const enc = await trackerAuth.encryptBlob(w.id, item.id, item.blob);
      encBlobs.push({ id: item.id, ...enc });
    }
    return {
      id: w.id,
      enc: 2,
      encPayload,
      encBlobs,
    };
  }

  async function decodeRow(r, { legacyKey = null } = {}) {
    if ((r?.enc === 2 || r?.enc === 1) && r.encPayload) {
      const useKey = r.enc === 1 ? legacyKey : null;
      if (r.enc === 1 && !useKey) return null;
      if (r.enc === 2 && !trackerAuth.hasEncryptionKey()) return null;
      const payload = await trackerAuth.decryptJson(r.id, r.encPayload, { key: useKey });
      const w = normalizeWin({ id: r.id, ...payload });
      if (Array.isArray(r.encBlobs)) {
        for (const item of r.encBlobs) {
          if (item?.id && item?.iv && item?.ct) {
            const b = await trackerAuth.decryptBlob(r.id, item.id, item, { key: useKey });
            blobs.set(item.id, b);
            if (!urls.has(item.id)) urls.set(item.id, URL.createObjectURL(b));
          }
        }
      }
      return w;
    }
    const w = normalizeWin(r);
    cacheRowBlobs(r, w);
    return w;
  }

  function clearMemoryCache() {
    for (const u of urls.values()) URL.revokeObjectURL(u);
    urls.clear();
    blobs.clear();
  }

  return {
    kind: "browser",
    get temporary() { return !!memory; },
    lockCache() {
      clearMemoryCache();
    },
    // Re-encrypt any legacy enc:1 rows (decrypted with legacyDek) into enc:2 rows under the new Tracker DEK
    async migrateFromLegacy(legacyDek) {
      if (!legacyDek || !trackerAuth.hasEncryptionKey()) return 0;
      const rows = (await tx("readonly", (s) => (s ? s.getAll() : { result: [...memory.values()] }))) || [];
      let migrated = 0;
      for (const r of rows) {
        if (!r || r.enc !== 1 || !r.encPayload) continue;
        const payload = await trackerAuth.decryptJson(r.id, r.encPayload, { key: legacyDek });
        const w = normalizeWin({ id: r.id, ...payload });
        const rowBlobs = [];
        if (Array.isArray(r.encBlobs)) {
          for (const item of r.encBlobs) {
            if (item?.id && item?.iv && item?.ct) {
              const b = await trackerAuth.decryptBlob(r.id, item.id, item, { key: legacyDek });
              rowBlobs.push({ id: item.id, blob: b });
            }
          }
        }
        const reencryptedRow = await buildRow(w, rowBlobs);
        await tx("readwrite", (s) => (s ? s.put(reencryptedRow) : memory.set(w.id, reencryptedRow)));
        migrated++;
      }
      return migrated;
    },
    async migrateEncryptAll() {
      if (!trackerAuth.hasEncryptionKey()) return 0;
      const rows = (await tx("readonly", (s) => (s ? s.getAll() : { result: [...memory.values()] }))) || [];
      let migrated = 0;
      for (const r of rows) {
        if (!r || r.enc === 2 || r.enc === 1) continue;
        const w = normalizeWin(r);
        const rowBlobs = [];
        if (Array.isArray(r.imageBlobs) && r.imageBlobs.length) {
          for (const item of r.imageBlobs) {
            if (item?.id && item?.blob) rowBlobs.push({ id: item.id, blob: item.blob });
          }
        } else if (r.blob && w.images[0]) {
          rowBlobs.push({ id: w.images[0].id, blob: r.blob });
        }
        const encryptedRow = await buildRow(w, rowBlobs);
        await tx("readwrite", (s) => (s ? s.put(encryptedRow) : memory.set(w.id, encryptedRow)));
        migrated++;
      }
      return migrated;
    },
    async migrateDecryptAll() {
      if (!trackerAuth.hasEncryptionKey()) return 0;
      const rows = (await tx("readonly", (s) => (s ? s.getAll() : { result: [...memory.values()] }))) || [];
      let migrated = 0;
      for (const r of rows) {
        if (!r || r.enc !== 2 || !r.encPayload) continue;
        const payload = await trackerAuth.decryptJson(r.id, r.encPayload);
        const w = normalizeWin({ id: r.id, ...payload });
        const rowBlobs = [];
        if (Array.isArray(r.encBlobs)) {
          for (const item of r.encBlobs) {
            if (item?.id && item?.iv && item?.ct) {
              const b = await trackerAuth.decryptBlob(r.id, item.id, item);
              rowBlobs.push({ id: item.id, blob: b });
            }
          }
        }
        const plainRow = buildPlainRow(w, rowBlobs);
        await tx("readwrite", (s) => (s ? s.put(plainRow) : memory.set(w.id, plainRow)));
        migrated++;
      }
      return migrated;
    },
    async list() {
      const rows = (await tx("readonly", (s) => (s ? s.getAll() : { result: [...memory.values()] }))) || [];
      const out = [];
      for (const r of rows) {
        const w = await decodeRow(r);
        if (w) out.push(w);
      }
      return out.sort(byDate);
    },
    async add(entry) {
      const w = fresh(entry);
      const rawBlobs = blobListFrom(entry);
      for (let i = 0; i < rawBlobs.length; i++) {
        const size = await toPng(rawBlobs[i]);
        const imgId = `${w.id}-${i}-${Math.random().toString(36).slice(2, 5)}`;
        w.images.push({ id: imgId, name: `${imgId}.png`, width: size.width, height: size.height });
        blobs.set(imgId, size.png);
        urls.set(imgId, URL.createObjectURL(size.png));
      }
      syncDerived(w);
      const row = await buildRow(w);
      await tx("readwrite", (s) => (s ? s.put(row) : memory.set(w.id, row)));
      return w;
    },
    async update(w, patch = {}) {
      if ("title" in patch) w.title = String(patch.title || "").trim();
      if ("text" in patch) w.text = String(patch.text || "").trim();
      if ("createdAt" in patch && patch.createdAt) {
        w.createdAt = patch.createdAt;
        Object.assign(w, stampFields(w.createdAt));
      }
      if (Array.isArray(patch.removeImageIds) && patch.removeImageIds.length) {
        const rm = new Set(patch.removeImageIds);
        w.images = (w.images || []).filter((im) => {
          if (rm.has(im.id)) {
            const u = urls.get(im.id); if (u) URL.revokeObjectURL(u);
            urls.delete(im.id);
            blobs.delete(im.id);
            return false;
          }
          return true;
        });
      }
      if (Array.isArray(patch.addBlobs) && patch.addBlobs.length) {
        for (const b of patch.addBlobs) {
          const size = await toPng(b);
          const imgId = `${w.id}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
          w.images.push({ id: imgId, name: `${imgId}.png`, width: size.width, height: size.height });
          blobs.set(imgId, size.png);
          urls.set(imgId, URL.createObjectURL(size.png));
        }
      }
      syncDerived(w);
      const row = await buildRow(w);
      await tx("readwrite", (s) => (s ? s.put(row) : memory.set(w.id, row)));
      return w;
    },
    async remove(w) {
      await tx("readwrite", (s) => (s ? s.delete(w.id) : memory.delete(w.id)));
      for (const im of w.images || []) {
        const u = urls.get(im.id); if (u) URL.revokeObjectURL(u);
        urls.delete(im.id);
        blobs.delete(im.id);
      }
    },
    async url(w) {
      const first = w.images?.[0];
      return first ? (urls.get(first.id) || null) : null;
    },
    async urls(w) {
      return (w.images || []).map((im) => ({ ...im, url: urls.get(im.id) || null })).filter((x) => x.url);
    },
    async blob(w) {
      const first = w.images?.[0];
      if (!first) return null;
      return blobs.get(first.id) || (urls.has(first.id) ? (await fetch(urls.get(first.id))).blob() : null);
    },
    async blobs(w) {
      const out = [];
      for (const im of w.images || []) {
        const b = blobs.get(im.id) || (urls.has(im.id) ? await (await fetch(urls.get(im.id))).blob() : null);
        if (b) out.push(b);
      }
      return out;
    },
    // Some browsers will not show a blob: link inside an embedded page; the same picture as a data: link still shows.
    async plain(w, imageId) {
      const id = imageId || w.images?.[0]?.id;
      const b = id ? blobs.get(id) : null;
      if (!b) return null;
      return new Promise((ok, bad) => {
        const r = new FileReader();
        r.onload = () => ok(r.result);
        r.onerror = () => bad(r.error);
        r.readAsDataURL(b);
      });
    },
  };
}

// Wins saved in the browser before files were allowed move to disk once, oldest first.
export async function migrate(from, to) {
  const wins = await from.list();
  for (const w of wins) {
    const allBlobs = from.blobs ? await from.blobs(w) : [];
    await to.add({ title: w.title, text: w.text, blobs: allBlobs, createdAt: w.createdAt });
    await from.remove(w);
  }
  return wins.length;
}
