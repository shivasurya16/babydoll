// Little Wins Artifact. One page, one window: shut book, open diary and everything between are states of it.
import { $, clamp, lerp, easeInOutCubic, tween, prefs, wait, ui, phone, deviceWord } from "./util.js";
import { book, SIZES, restPx, loadArt, draw, geometry, open, close, onBook, flash, stamp } from "./book.js";
import { browserStorage, fileStorage, migrate, formatStamp } from "./storage.js";
import { pages, setWins, placePages, show, latest, spreadCount, spreadOf, pageOf, pageFor, repaginate } from "./pages.js";
import { whenIdle, settled, flip, flipTo, turning, onStep, debug as turnDebug } from "./turn.js";
import { initZoom, openZoom } from "./zoom.js";
import { land } from "./add.js";
import { initLook, closeLook, coverHex } from "./look.js";
import { hello, helloAction, greeting } from "./hello.js";
import { trackerLock } from "./tracker-lock.js";
import { securityUI } from "./security-ui.js";
import { trackerAuth } from "./auth.js";

const bookEl = $("book"), hint = $("hint");
const OPTIONS = { frame: false, transparent: true, hasShadow: false, dragHeight: 0,
                  alwaysOnTop: false, minWidth: 200, minHeight: 200 };

const app = {
  desktop: null,      // the desktop capability, only when its window API is there
  overlay: false,     // the transparent window over the work area is live
  win: null,          // our window, in screen points
  store: browserStorage(),
  wins: [],
};
let pendingFileMigration = null;
let pendingDiaryStateWrite = Promise.resolve();
let diaryStateWriteError = null;

function saveDiaryState(draft) {
  const write = pendingDiaryStateWrite.then(() =>
    trackerAuth.storePlainRecord("diary_state", { draft })
  );
  pendingDiaryStateWrite = write.then(() => {
    diaryStateWriteError = null;
  }, (error) => {
    diaryStateWriteError = error;
    say(`could not save the private draft: ${error.message || error}`, 0);
  });
  return write;
}

function clearDiaryState() {
  const write = pendingDiaryStateWrite.then(() => trackerAuth.deleteRecord("diary_state"));
  pendingDiaryStateWrite = write.then(() => {
    diaryStateWriteError = null;
  }, (error) => {
    diaryStateWriteError = error;
    say(`could not clear the private draft: ${error.message || error}`, 0);
  });
  return write;
}

async function flushDiaryState() {
  await pendingDiaryStateWrite;
  if (diaryStateWriteError) throw diaryStateWriteError;
}

// ---------------------------------------------------------------- the line under the shut book
let hintTimer = 0;
function say(text, ms = 4000) {
  clearTimeout(hintTimer);
  hint.replaceChildren();
  hint.textContent = text;
  if (ms) hintTimer = setTimeout(() => { if (hint.textContent === text) hint.textContent = ""; }, ms);
}
function offer(label, action) {
  clearTimeout(hintTimer);
  const b = document.createElement("button");
  b.textContent = label;
  b.onclick = action;
  hint.replaceChildren(b);
  helloAction(label, action);                         // the hello card offers the same step
}

// ---------------------------------------------------------------- where the shut book rests
function inside(r) {
  const S = restPx();
  return { x: clamp(r.x, 0, Math.max(0, innerWidth - S)), y: clamp(r.y, 0, Math.max(0, innerHeight - S - 30)) };
}
// On the real desktop the book is pocket-sized. On the page's own desk it is the whole picture, so it fills more of it.
const cardHeight = () => $("hello").scrollHeight || innerHeight * 0.5;
function restSize() {
  if (app.overlay) return restPx();
  if (phone() && greeting()) return Math.round(clamp(Math.min(innerWidth * 0.86, (innerHeight - cardHeight() - 20) / 0.9), 130, 360));   // above the hello card, in the room it leaves
  const room = greeting() ? innerWidth / 2 - 50 : innerWidth * 0.9;
  return Math.round(clamp(Math.min(room, innerHeight * 0.9), 180, 600));
}
function restingPlace() {
  const S = book.size;
  if (app.overlay) return inside(prefs.get("pos", { x: innerWidth - restPx() - 70, y: innerHeight - restPx() - 90 }));
  if (greeting() && phone())                          // the diary and the card under it, centred together
    return { x: (innerWidth - S) / 2, y: Math.max(0, (innerHeight - 0.9 * S - cardHeight()) / 2) - 0.08 * S };
  if (greeting()) return { x: Math.max(10, innerWidth / 2 - S - 30), y: (innerHeight - S) / 2 - 10 };   // the hello card is beside it
  return { x: (innerWidth - S) / 2, y: (innerHeight - S) / 2 - 10 };
}
function settle() {
  if (book.state === "shut") { book.size = restSize(); book.rest = restingPlace(); }
  document.documentElement.style.setProperty("--hello-top", Math.round(book.rest.y + book.size * 0.98) + "px");
  place();
}
function place() {
  draw();
  hint.style.left = book.rest.x + "px";
  hint.style.top = book.rest.y + book.size * 0.985 + "px";
  hint.style.width = book.size + "px";
}
addEventListener("resize", () => {
  if (book.state === "moving") return;
  settle();
  if (book.state === "open") whenIdle(() => repaginate());
});

// ---------------------------------------------------------------- click-through (installed app)
// The window covers the work area and ignores the mouse, except over the book or anything marked .hit.
let ignoring = null, dragging = false, pointerOn = false;
function solid(x, y) {
  if (book.state !== "shut" || ui.modal) return true;
  if (onBook(x, y)) return true;
  const e = document.elementFromPoint(x, y);
  return !!e && e !== bookEl && !bookEl.contains(e) && !!e.closest(".hit");
}
function setIgnore(v) {
  if (!app.overlay || v === ignoring) return;
  ignoring = v;
  app.desktop.window.setIgnoreMouseEvents(v, { forward: true }).catch(() => {});
}
function point(x, y) {
  pointerOn = book.state === "shut" && onBook(x, y);
  bookEl.classList.toggle("hover", pointerOn);
  bookEl.style.cursor = pointerOn ? "pointer" : "default";
  if (!dragging) setIgnore(!solid(x, y));
}
addEventListener("mousemove", (e) => point(e.clientX, e.clientY));
document.addEventListener("mouseleave", () => {
  pointerOn = false; bookEl.classList.remove("hover");
  if (!dragging && book.state === "shut") setIgnore(true);
});
// A file dragged from Finder sends a click-through window no mouse moves, so also ask where the cursor is.
// The window can be zoomed, so screen points are scaled into page pixels.
async function watchCursor() {
  while (app.overlay) {
    await wait(140);
    if (book.state !== "shut" || dragging || !app.win) continue;
    try {
      const c = await app.desktop.screen.getCursorScreenPoint();
      const k = innerWidth / app.win.width;
      point((c.x - app.win.x) * k, (c.y - app.win.y) * k);
    } catch { /* keep going */ }
  }
}

// ---------------------------------------------------------------- a phone shows one page at a time
// The open book is wider than the window there, and slides under it from one page to the other.
let panRun = 0, panAim = null;                        // panAim: where a slide in progress is heading
function panTo(v, ms = 420) {
  const from = book.pan, id = ++panRun;
  panAim = v;
  if (!phone() || from === v) { book.pan = v; return Promise.resolve(); }
  return tween(ms, (k) => { if (id === panRun) { book.pan = lerp(from, v, easeInOutCubic(k)); draw(); } });
}
// On a phone one page shows at a time; spreadOf / pageOf / pageFor come from pages.js dynamic flow.
// A swipe or an edge tap: to the other page of this spread, or a real turn to the next one.
// Turning back from the very first page shuts the cover.
onStep((dir) => {
  if (book.state !== "open" || ui.modal) return;
  closeLook();
  const at = (panAim ?? book.pan) >= 0.5 ? 1 : 0;      // quick swipes count from where the last one is heading
  if (dir > 0) {
    if (!at) panTo(1);
    else if (pages.spread + 1 < spreadCount()) { flip(1); panTo(0, 620); }
  } else if (at) panTo(0);
  else if (pages.spread > 0) { flip(-1); panTo(1, 620); }
  else closeDiary();
});

let bookBusy = false;
let bookSync = Promise.resolve();

function runBookSync(fn) {
  const next = bookSync.then(async () => {
    bookBusy = true;
    try {
      return await fn();
    } finally {
      bookBusy = false;
    }
  });
  bookSync = next.catch(() => {});
  return next;
}

async function openDiary() {
  if (bookBusy || trackerLock.isTransitioning() || book.state !== "shut" || ui.modal) return;
  const needsAuth = !trackerLock.isUnlocked();
  if (needsAuth) {
    concealDiaryContent();
  }
  await runBookSync(async () => {
    if (book.state !== "shut") return;
    setIgnore(false);
    const hovered = bookEl.classList.contains("hover");
    bookEl.classList.remove("hover");
    if (!(await open({ hovered }))) return;
    if (needsAuth && !trackerLock.isUnlocked()) {
      // Only reveal the PIN screen after the full opening animation finishes.
      return;
    }
    whenIdle(() => { repaginate(); book.pan = panAim = pageFor(pages.spread); draw(); });
  });
  if (needsAuth && !trackerLock.isUnlocked() && book.state === "open") {
    trackerLock.requireUnlock();
  }
}

async function closeDiary() {
  if (bookBusy || trackerLock.isTransitioning() || book.state !== "open" || ui.modal) return;
  await trackerLock.lock("manual");
}

addEventListener("keydown", (e) => { if (e.key === "Escape" && !ui.modal && !bookBusy && trackerLock.isUnlocked()) closeDiary(); });
bookEl.addEventListener("keydown", (e) => { if (e.key === "Enter" && book.state === "shut" && !bookBusy) { e.preventDefault(); openDiary(); } });
// A click on the desk closes the book, but only a plain click that both starts and ends clear of it:
// a page dragged past the edge, or a corner clicked a hair outside, does not count.
const clearOfBook = (x, y) => {
  const b = geometry().book, pad = phone() ? 2 : b.w * 0.05;
  return x < b.x - pad || x > b.x + b.w + pad || y < b.y - pad || y > b.y + b.h + pad;
};
let deskDown = null;
addEventListener("pointerdown", (e) => {
  deskDown = book.state === "open" && e.button === 0 && clearOfBook(e.clientX, e.clientY) ? { x: e.clientX, y: e.clientY, t: performance.now() } : null;
}, true);
$("desk").addEventListener("click", (e) => {
  const d = deskDown; deskDown = null;
  if (book.state !== "open" || ui.modal || !d || turning()) return;
  if (Math.hypot(e.clientX - d.x, e.clientY - d.y) > 6 || performance.now() - d.t > 700) return;
  if (clearOfBook(e.clientX, e.clientY)) closeDiary();
});

// The ribbon's tail: a click turns to the latest page.
$("tailHit").addEventListener("click", (e) => {
  e.stopPropagation();
  if (book.state !== "open" || ui.modal || !trackerLock.isUnlocked()) return;
  whenIdle(() => { flipTo(latest()); panTo(pageFor(latest()), 620); });
});

// ---------------------------------------------------------------- the shut book: click to open, drag to move
let down = null;
bookEl.addEventListener("pointerdown", (e) => {
  if (book.state !== "shut" || e.button !== 0 || !onBook(e.clientX, e.clientY)) return;
  down = { x: e.clientX, y: e.clientY, rest: { ...book.rest } };
  bookEl.setPointerCapture(e.pointerId);
});
bookEl.addEventListener("pointermove", (e) => {
  if (!down) return;
  const dx = e.clientX - down.x, dy = e.clientY - down.y;
  if (!dragging && Math.hypot(dx, dy) < 5) return;
  if (!app.overlay) return;                           // moving the book around is for the real desktop
  dragging = true;
  bookEl.classList.add("dragging");
  book.rest = inside({ x: down.rest.x + dx, y: down.rest.y + dy });
  place();
});
const release = (e) => {
  if (!down) return;
  const wasDrag = dragging, moved = Math.hypot(e.clientX - down.x, e.clientY - down.y);
  down = null; dragging = false;
  bookEl.classList.remove("dragging");
  if (wasDrag) prefs.set("pos", book.rest);
  else if (e.type === "pointerup" && moved < 5) openDiary();
};
bookEl.addEventListener("pointerup", release);
bookEl.addEventListener("pointercancel", release);

// ---------------------------------------------------------------- adding an entry: text-only, photo-only, or both
let chain = Promise.resolve();
const byDate = (a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0);
// When a picture is from. A date in the file's name wins ("Screenshot 2026-11-23 at 4.58.30 PM.png", or any
// name with 2026-11-23 in it), then the file's own date; one made just now is simply dated now.
function taken(file) {
  const m = /(\d{4})-(\d{2})-(\d{2})(?:\D{1,6}(\d{1,2})\.(\d{2})(?:\.(\d{2}))?\s*([ap]m)?)?/i.exec(file.name || "");
  if (m) {
    let h = m[4] ? +m[4] : 12;
    if (m[7]) h = (h % 12) + (/p/i.test(m[7]) ? 12 : 0);
    const d = new Date(+m[1], +m[2] - 1, +m[3], h, +(m[5] || 0), +(m[6] || 0));
    if (!isNaN(d) && d.getMonth() === +m[2] - 1 && d.getTime() < Date.now() - 60000) return d.toISOString();
    if (!isNaN(d) && d.getMonth() === +m[2] - 1 && d.getTime() <= Date.now()) return undefined;
  }
  return file.lastModified > 0 && file.lastModified < Date.now() - 60000 ? new Date(file.lastModified).toISOString() : undefined;
}
async function keep(entry, how = "show") {
  try {
    const w = await app.store.add(entry);
    app.wins.push(w);
    app.wins.sort(byDate);                            // an older picture goes in on its own day, not at the end
    if (how === "quiet") return;                      // part of a big batch: it is simply there when the book gets to it
    await (chain = chain.then(() => showAdd(w, how === "quick")).catch((e) => console.error(e)));
  } catch (err) {
    flash("shake");
    say("could not keep that: " + (err.message || err));
  }
}
// Several pictures dropped directly on the book: each becomes a photo-only entry in order.
async function addPictures(files) {
  const now = new Date().toISOString();
  const list = [...files].map((f) => ({ f, at: taken(f) })).sort((a, b) => ((a.at || now) < (b.at || now) ? -1 : (a.at || now) > (b.at || now) ? 1 : 0));
  const shown = 4, from = list.length - shown, before = app.wins.length;
  for (let i = 0; i < list.length; i++) {
    if (from > 0 && i < from) say(`taping in ${i + 1} of ${list.length}\u2026`, 0);
    else if (from > 0 && i === from) say("");
    await keep({ title: "", text: "", blobs: [list[i].f], createdAt: list[i].at }, i < from ? "quiet" : i < list.length - 1 ? "quick" : "show");
  }
  const got = app.wins.length - before;
  if (got < list.length) say(`${list.length - got} of those ${list.length} pictures could not be kept`, 8000);
}
function addWin(data) {
  const files = [...(data.files || [])].filter((f) => f.type.startsWith("image/"));
  const text = files.length ? "" : (data.getData("text/plain") || "").trim();
  if (!files.length && !text) { flash("shake"); return; }
  return files.length ? addPictures(files) : keep({ title: "", text: text.slice(0, 2000), blobs: [] });
}
document.addEventListener("lwa-add-entry", () => {
  if (!ui.modal && trackerLock.isUnlocked()) writeWin();
});
$("flat").addEventListener("lwa-press", (e) => {
  const t = e.detail.target;
  if (t instanceof Element && !ui.modal && trackerLock.isUnlocked() && t.closest(".slot.next .plus, .addFab")) writeWin();
});
function pickPictures() {
  const input = $("pics");
  input.value = "";
  input.onchange = () => { const files = [...(input.files || [])].filter((f) => f.type.startsWith("image/")); if (files.length) addPictures(files); };
  input.click();
}
// The add animation, over everything else. One at a time; a second win waits its turn.
async function showAdd(w, quick) {
  while (book.state === "moving" || ui.modal) await wait(60);
  ui.modal++;
  try {
    const wasShut = book.state === "shut";
    closeLook();
    await settled();
    pages.pending = w.id;
    if (wasShut) {                                    // it opens at the page the win goes on
      setWins(app.wins, app.store, { focusWin: w });
      show(spreadOf(w));
      book.pan = panAim = pageOf(w);
      setIgnore(false);
      bookEl.classList.remove("hover");
      await open({ ms: 800 });
      whenIdle(() => { repaginate({ focusWin: w }); book.pan = panAim = pageOf(w); draw(); });
    } else {                                          // already open: one real turn to that page, if it is elsewhere
      setWins(app.wins, app.store, { jump: false });
      await Promise.all([flipTo(spreadOf(w)), panTo(pageOf(w), 620)]);
    }
    await land(w, quick ? 140 : 750);
    pages.pending = null;                             // and it stays open: add a note, look around, close it yourself
  } finally { pages.pending = null; ui.modal--; }
}

// ---------------------------------------------------------------- flexible add entry editor (text, photo, or both)
const wEl = $("write"), wCard = $("wCard"), wStamp = $("wStamp"),
      wTitleInput = $("wTitleInput"), wField = $("wField"),
      wDrop = $("wDrop"), wPreviews = $("wPreviews"), wBrowse = $("wBrowse"), wPick = $("wPick"),
      wMsg = $("wMsg"), wSave = $("wSave"), wCancel = $("wCancel");
let wPhotos = [];                                     // [{ id, blob, url }]

function hasWriteContent() {
  return Boolean(wTitleInput.value.trim() || wField.value.trim() || wPhotos.length > 0);
}
function updateWriteSave() {
  const ok = hasWriteContent();
  wSave.disabled = !ok;
  if (ok && wMsg.textContent) { wMsg.hidden = true; wMsg.textContent = ""; }
}
function renderWritePreviews() {
  wPreviews.replaceChildren();
  wPreviews.hidden = wPhotos.length === 0;
  for (const ph of wPhotos) {
    const wrap = document.createElement("div");
    wrap.className = "wThumb";
    const img = document.createElement("img");
    img.src = ph.url;
    img.alt = "";
    img.draggable = false;
    const rm = document.createElement("button");
    rm.type = "button";
    rm.className = "wThumbRm";
    rm.title = "remove photo";
    rm.setAttribute("aria-label", "Remove photo");
    rm.textContent = "×";
    rm.onclick = () => {
      URL.revokeObjectURL(ph.url);
      wPhotos = wPhotos.filter((x) => x.id !== ph.id);
      renderWritePreviews();
      updateWriteSave();
    };
    wrap.append(img, rm);
    wPreviews.append(wrap);
  }
}
function attachWriteFiles(files) {
  const imgs = [...files].filter((f) => f.type && f.type.startsWith("image/"));
  if (!imgs.length) return;
  for (const blob of imgs) {
    const id = "w-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6);
    wPhotos.push({ id, blob, url: URL.createObjectURL(blob) });
  }
  renderWritePreviews();
  updateWriteSave();
}
function clearWritePhotos() {
  for (const ph of wPhotos) URL.revokeObjectURL(ph.url);
  wPhotos = [];
  renderWritePreviews();
}

function writeWin() {
  if (ui.modal || !trackerLock.isUnlocked() || book.state === "moving" || !wEl.hidden) return;
  ui.modal++;
  clearWritePhotos();
  wTitleInput.value = "";
  wField.value = "";
  wMsg.hidden = true;
  wMsg.textContent = "";
  const s = formatStamp(new Date());
  wStamp.textContent = `${s.day}, ${s.date} · ${s.time}`;
  updateWriteSave();
  wEl.hidden = false;
  setIgnore(false);
  wField.focus();
}
function endWrite(save) {
  if (wEl.hidden) return;
  const title = wTitleInput.value.trim();
  const text = wField.value.trim();
  if (save && !title && !text && !wPhotos.length) {
    wMsg.textContent = "write a note or attach a photo first";
    wMsg.hidden = false;
    return;
  }
  const blobs = wPhotos.map((p) => p.blob);
  clearWritePhotos();
  wEl.hidden = true;
  ui.modal--;
  if (app.overlay && !pointerOn && book.state === "shut") setIgnore(true);
  if (save && (title || text || blobs.length)) {
    keep({ title, text, blobs });
  }
}

wTitleInput.addEventListener("input", updateWriteSave);
wField.addEventListener("input", updateWriteSave);
wTitleInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); endWrite(true); }
  if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); endWrite(false); }
});
wField.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); endWrite(true); }
  if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); endWrite(false); }
});
wEl.addEventListener("paste", (e) => {
  if (wEl.hidden) return;
  const files = [...(e.clipboardData?.files || [])].filter((f) => f.type && f.type.startsWith("image/"));
  if (!files.length) return;
  e.preventDefault();
  attachWriteFiles(files);
});
wBrowse.addEventListener("click", () => {
  wPick.value = "";
  wPick.click();
});
wPick.addEventListener("change", () => {
  if (wPick.files?.length) attachWriteFiles(wPick.files);
});
wCard.addEventListener("dragover", (e) => {
  if (wEl.hidden) return;
  e.preventDefault();
  e.stopPropagation();
  wDrop.classList.add("drag");
});
wCard.addEventListener("dragleave", (e) => {
  if (!wCard.contains(e.relatedTarget)) wDrop.classList.remove("drag");
});
wCard.addEventListener("drop", (e) => {
  if (wEl.hidden) return;
  e.preventDefault();
  e.stopPropagation();
  wDrop.classList.remove("drag");
  attachWriteFiles(e.dataTransfer?.files || []);
});
wSave.addEventListener("click", () => endWrite(true));
wCancel.addEventListener("click", () => endWrite(false));
wEl.addEventListener("pointerdown", (e) => { if (e.target === wEl) endWrite(false); });
addEventListener("keydown", (e) => { if (!wEl.hidden && e.key === "Escape") { e.preventDefault(); e.stopPropagation(); endWrite(false); } }, true);

addEventListener("dragover", (e) => { e.preventDefault(); point(e.clientX, e.clientY); });
addEventListener("drop", (e) => {
  e.preventDefault();
  if (ui.modal || !trackerLock.isUnlocked() || (book.state === "shut" && !onBook(e.clientX, e.clientY))) return;
  addWin(e.dataTransfer);
});
addEventListener("paste", (e) => {
  if (e.target.closest?.("input, textarea, [contenteditable]") || ui.modal || !trackerLock.isUnlocked()) return;
  addWin(e.clipboardData);
});

// ---------------------------------------------------------------- storage
async function loadWins() {
  try { app.wins = await app.store.list(); }
  catch (err) { app.wins = []; say("could not read your wins: " + (err.message || err), 0); }
  whenIdle(() => setWins(app.wins, app.store));
}
async function useFiles() {
  if (trackerLock.isProtected() || trackerLock.needsMigration() || trackerLock.isUnrecoverableLegacy()) return;
  const files = fileStorage(app.desktop);
  try {
    await files.list();                               // proves the folder can be read before switching
    const old = app.store;
    app.store = files;
    if (old.kind === "browser") await migrate(old, files).catch(() => {});
    await loadWins();
  } catch (err) { say("staying in this browser's storage: " + (err.message || err)); }
}

async function prepareSecurityStorage() {
  const draft = prefs.get("draft", null);
  if (draft) await trackerAuth.importPlainRecord("diary_state", { draft });
  if (app.store.kind !== "files") return;
  const previous = app.store;
  const wins = await previous.list();
  const browser = browserStorage();
  const existingIds = new Set((await browser.list()).map((win) => String(win.id)));
  for (const win of wins) {
    if (existingIds.has(String(win.id))) continue;
    const pictures = previous.blobs ? await previous.blobs(win) : [];
    await browser.importRecord(win, pictures);
    existingIds.add(String(win.id));
  }
  pendingFileMigration = { source: previous, wins };
  app.store = browser;
  app.wins = await browser.list();
}

async function finishFileMigrationAfterProtection() {
  if (!pendingFileMigration) return;
  const { source, wins } = pendingFileMigration;
  let failures = 0;
  for (const win of wins) {
    try { await source.remove(win); }
    catch { failures++; }
  }
  pendingFileMigration = null;
  if (failures) say(`PIN protection is on, but ${failures} old file copy/copies remain in the previous file location.`, 0);
}

// ---------------------------------------------------------------- back up and restore
const downloads = Promise.resolve(window.claude?.use?.("downloads")).catch(() => null);
const dataUrl = (blob) => new Promise((ok, bad) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = bad; r.readAsDataURL(blob); });
function fromDataUrl(u) {
  const [head, body] = String(u).split(",", 2), bin = atob(body), bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: /^data:([^;]+)/.exec(head)?.[1] || "image/png" });
}
async function backup(note) {
  if (!app.wins.length) return note("nothing to back up yet");
  note("gathering your wins\u2026");
  try {
    const out = { app: "little-wins-artifact", version: 2, exported: new Date().toISOString(), wins: [] };
    for (const w of app.wins) {
      const bs = app.store.blobs ? await app.store.blobs(w).catch(() => []) : [];
      const imgs = [];
      for (const b of bs) imgs.push(await dataUrl(b));
      out.wins.push({
        createdAt: w.createdAt,
        date: w.date,
        day: w.day,
        time: w.time,
        kind: w.kind,
        title: w.title || "",
        text: w.text || "",
        images: imgs,
        image: imgs[0] || null,
      });
    }
    const data = new Blob([JSON.stringify(out)], { type: "application/json" });
    const filename = `little-wins-backup-${new Date().toISOString().slice(0, 10)}.json`;
    const dl = await Promise.race([downloads, wait(1500).then(() => null)]);
    if (dl) {
      try { await dl.save({ filename, data }); return note(`backed up ${out.wins.length} wins`); }
      catch (e) { if (e?.code === "declined") return note("not saved"); }
    }
    const a = document.createElement("a");
    a.href = URL.createObjectURL(data); a.download = filename; a.click();
    note(`backed up ${out.wins.length} wins`);
  } catch (e) { note("could not back up: " + (e.message || e)); }
}
function restore(note) {
  const input = $("pick");
  input.value = "";
  input.onchange = async () => {
    const file = input.files?.[0];
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      if (data?.app !== "little-wins-artifact" || !Array.isArray(data.wins)) throw new Error("that is not a Little Wins backup");
      let n = 0;
      for (const w of data.wins) {
        const title = String(w.title || "").slice(0, 100);
        const text = String(w.text || "").slice(0, 2000);
        if (app.wins.some((x) => x.createdAt === w.createdAt && (x.title || "") === title && (x.text || "") === text)) continue;
        const rawUrls = Array.isArray(w.images) && w.images.length ? w.images : (w.image ? [w.image] : []);
        const blobs = rawUrls.filter(Boolean).map(fromDataUrl);
        if (!title && !text && !blobs.length) continue;
        await app.store.add({ title, text, blobs, createdAt: w.createdAt });
        n++;
      }
      await loadWins();
      note(n ? `restored ${n} wins` : "those wins are already here");
    } catch (e) { note("could not restore: " + (e.message || e)); }
  };
  input.click();
}

initZoom({
  find: (id) => app.wins.find((w) => w.id === id),
  urls: (w) => (app.store.urls ? app.store.urls(w) : Promise.resolve([])),
  save: (w, patch) => app.store.update(w, patch),
  isProtected: () => trackerLock.isProtected(),
  saveDraft: (draft) => saveDiaryState(draft),
  clearDraft: () => clearDiaryState(),
  isUnlocked: () => trackerLock.isUnlocked(),
  async redate(w, createdAt) {                        // the win moves to its new day, and the book turns to it
    try { await app.store.update(w, { createdAt }); } catch (e) { return say("could not change that day: " + (e.message || e)); }
    app.wins.sort(byDate);
    whenIdle(() => { setWins(app.wins, app.store, { jump: false }); flipTo(spreadOf(w)); panTo(pageOf(w), 620); });
  },
  say,
  async remove(w) {
    try { await app.store.remove(w); } catch (e) { return say("could not remove that: " + (e.message || e)); }
    app.wins = app.wins.filter((x) => x !== w);
    whenIdle(() => setWins(app.wins, app.store, { jump: false }));
  },
});
initLook({
  backup, restore, pickPictures, writeWin,
  isProtected: () => trackerLock.isProtected(),
  setPin: () => securityUI.setPin(),
  changePin: () => securityUI.changePin(),
  removePin: () => securityUI.removePin(),
  lock: () => { closeLook(); securityUI.lock(); },
  count: () => app.wins.length,
  kept: () => (app.store.kind === "files" ? "they go to the Trash." : "this cannot be undone, so back up first if you want them."),
  async clearAll() {
    const all = [...app.wins];
    let left = 0;
    for (const w of all) { try { await app.store.remove(w); app.wins = app.wins.filter((x) => x !== w); } catch { left++; } }
    prefs.set("example", prefs.get("example", null) || "cleared");     // an emptied diary stays empty
    prefs.set("draft", null);
    whenIdle(() => setWins(app.wins, app.store));
    return left ? `could not remove ${left} of them` : "the diary is empty";
  },
  folder: () => (app.store.reveal ? () => app.store.reveal().catch(() => {}) : null),
  where: () => (app.store.kind === "files" ? "your wins are files in Documents / Little Wins Artifact"
    : `kept only on this ${deviceWord()}, so back up now and then`),
  // The hotkey and the menu bar item each need their own permission, so they are asked for one at a time, when wanted.
  async desk() {
    const d = app.desktop;
    if (!d) return [];
    const st = await d.permissions.state().catch(() => ({}));
    return [["shortcuts", "hotkey (ctrl+opt+W)"], ["menu-bar", "menu bar item"]]
      .filter(([n]) => st[n] && st[n] !== "unavailable")
      .map(([n, label]) => ({ label, on: st[n] === "granted", async ask() {
        let r;
        try {
          if (st[n] === "denied") { await d.permissions.manage(); r = await d.permissions.state(); }
          else r = await d.permissions.request([n]);
        } catch { return false; }
        st[n] = r[n];
        await extras(r).catch(() => {});
        return r[n] === "granted";
      } }));
  },
  // How big the shut diary is on the desktop. It keeps its middle where it was; if open, it shuts to the new size.
  sizes() {
    if (!app.overlay) return null;
    return { all: Object.keys(SIZES), now: prefs.get("size", "medium"), set(name) {
      const was = book.size, c = { x: book.rest.x + was / 2, y: book.rest.y + was / 2 };
      prefs.set("size", name);
      book.size = restPx();
      book.rest = inside({ x: c.x - book.size / 2, y: c.y - book.size / 2 });
      prefs.set("pos", book.rest);
      place();
    } };
  },
  renamed() { stamp(); whenIdle(() => setWins(app.wins, app.store, { jump: false })); },
  recovered() { place(); app.desktop?.app.dock.setIcon(icon()).catch(() => {}); },
});

// ---------------------------------------------------------------- installed app
function icon() {
  const c = document.createElement("canvas");
  c.width = c.height = 256;
  const g = c.getContext("2d");
  g.translate(128, 128); g.rotate(-0.12);
  g.fillStyle = "#b3261e"; g.fillRect(-34, 70, 20, 52);
  g.fillStyle = coverHex(); g.beginPath(); g.roundRect(-74, -104, 148, 208, [4, 22, 22, 4]); g.fill();
  g.fillStyle = "rgba(255,255,255,.14)"; g.fillRect(40, -104, 13, 208);
  return c.toDataURL("image/png");
}
function trayIcon() {                                   // a template: black on transparent
  const c = document.createElement("canvas");
  c.width = c.height = 64;
  const g = c.getContext("2d");
  g.fillStyle = "#000";
  g.beginPath(); g.roundRect(15, 6, 36, 48, [2, 7, 7, 2]); g.fill();
  g.fillRect(24, 50, 6, 12);
  g.clearRect(41, 6, 2.5, 48);
  return c.toDataURL("image/png");
}
// Hotkeys and the menu bar item: each only if its permission is there.
async function extras(st) {
  const d = app.desktop, front = (fn) => async () => { await d.window.show().catch(() => {}); fn(); };
  if (st.shortcuts === "granted" && !app.keys) {
    app.keys = true;
    d.globalShortcut.register("Control+Alt+W", front(writeWin)).catch(() => {});
  }
  if (st["menu-bar"] === "granted" && !app.tray) {
    app.tray = true;
    d.tray.set({ icon: trayIcon(), toolTip: "Little Wins", menu: [
      { label: "Open the diary", click: front(openDiary) },
      { label: "Write a win", click: front(writeWin) },
    ] }).catch(() => { app.tray = false; });
  }
}

async function startOverlay() {
  const w = app.desktop.window;
  const r = await w.setOptions(OPTIONS);              // same values every time: different ones reload the page
  if (r.reloading) return false;
  if (r.applied === "next_open") { say("quit Little Wins and open it again to put it on the desktop", 0); return false; }
  let b = await w.getBounds();
  const displays = await app.desktop.screen.getAllDisplays();
  const mx = b.x + b.width / 2, my = b.y + b.height / 2;
  const d = displays.find((s) => mx >= s.bounds.x && mx < s.bounds.x + s.bounds.width
    && my >= s.bounds.y && my < s.bounds.y + s.bounds.height) || displays[0];
  await w.setBounds(d.workArea);
  for (let i = 0; i < 20; i++) {                      // trust what the window became, not what was asked
    b = await w.getBounds();
    if (Math.abs(b.width - d.workArea.width) < 2 && Math.abs(b.height - d.workArea.height) < 2) break;
    await wait(50);
  }
  app.win = b;
  app.overlay = true;
  document.body.classList.add("overlay");
  await wait(60);
  settle();
  setIgnore(true);
  watchCursor();
  return true;
}

async function lightUp() {
  const d = await (window.claude?.use?.("desktop") ?? null);
  if (!d?.window) {                                   // a browser, or desktop features are off
    const st = await d?.install?.state().catch(() => "unavailable");
    if (st === "available") offer("install as a Mac app", () => d.install.request().catch(() => {}));
    return;
  }
  app.desktop = d;
  if (greeting()) await d.window.place({ anchor: "center", width: 1000, height: 720 }).catch(() => {});   // room for the hello card
  d.app.dock.setIcon(icon()).catch(() => {});
  const apply = async (st) => {
    if (st.overlay === "granted" && !app.overlay) await startOverlay().catch((e) => say("floating window: " + e.message));
    if (st["full-access"] === "granted" && app.store.kind !== "files") await useFiles();
    await extras(st).catch(() => {});
  };
  const st = await d.permissions.state().catch(() => ({}));
  await apply(st);
  const ask = ["overlay"].filter((n) => st[n] === "prompt");   // one question; the hotkey and menu bar item are switched on under Aa
  if (ask.length) offer("put the diary on my desktop", async () => {     // asked from a click, never on load
    hint.textContent = "";
    await apply(await d.permissions.request(ask).catch(() => ({})));
  });
}

// ---------------------------------------------------------------- start
addEventListener("lwa-storage-lost", () => say("this browser will not keep wins after you close the page", 0));
await loadArt(prefs.get("cover", "black")).catch(() => loadArt("black"));   // a cover whose art is not here yet
placePages();
document.fonts?.ready.then(() => { if (book.state === "shut") settle(); else whenIdle(() => repaginate({ force: true })); });
await hello({ open: openDiary, done() { settle(); whenIdle(() => setWins(app.wins, app.store, { jump: false })); } });
settle();
// test hook: hold the motion at any point, and look at state
window.__lwa = { app, book, pages, writeWin, ui, turn: turnDebug, pose(v) { book.state = v >= 1 ? "open" : v > 0 ? "moving" : "shut"; bookEl.classList.toggle("busy", v > 0); book.t = v; draw(); } };
async function ensureDiaryLoaded() {
  await loadWins();
  // An empty diary gets one example win taped in, once, so it is clear what goes here. It can be removed like any other.
  if (!app.wins.length && !prefs.get("example", null)) {
    try {
      const blob = await (await fetch("art/example.png")).blob();
      const w = await app.store.add({ title: "", text: "this made my week", blobs: [blob] });
      prefs.set("example", w.id);
      await loadWins();
    } catch { /* the diary just starts empty */ }
  }
}

function concealDiaryContent() {
  closeLook();
  if (!wEl.hidden) endWrite(false);
  const zEl = $("zoom");
  if (zEl && !zEl.hidden) $("zCancel")?.click();
  if (trackerLock.isProtected()) prefs.set("draft", null);
  app.wins = [];
  whenIdle(() => setWins([], app.store, { jump: false }));
}

async function closeBookForLock() {
  if (trackerLock.isProtected()) {
    concealDiaryContent();
  } else {
    closeLook();
    if (!wEl.hidden) endWrite(false);
    const zEl = $("zoom");
    if (zEl && !zEl.hidden) $("zCancel")?.click();
  }
  await runBookSync(async () => {
    await settled();
    if (book.state === "open") {
      await close();
      settle();
      if (app.overlay && !pointerOn) setIgnore(true);
    }
  });
}

async function openBookForUnlock() {
  await runBookSync(async () => {
    setIgnore(false);
    if (book.state === "shut") {
      const hovered = bookEl.classList.contains("hover");
      bookEl.classList.remove("hover");
      await open({ hovered });
    }
    await ensureDiaryLoaded();
    await settled();
    setWins(app.wins, app.store, { jump: false });
    repaginate();
    book.pan = panAim = pageFor(pages.spread);
    draw();
    const records = await trackerAuth.getAllStoredRecords();
    const privateDraft = records.find((record) => record.record_id === "diary_state")?.payload?.draft;
    const draft = trackerLock.isProtected() ? privateDraft : (privateDraft || prefs.get("draft", null));
    if (trackerLock.isProtected()) prefs.set("draft", null);
    const at = draft ? app.wins.findIndex((w) => w.id === draft.id) : -1;
    if (at >= 0) {
      whenIdle(() => { show(spreadOf(app.wins[at])); openZoom(draft.id, draft); });
    }
  });
}

trackerLock.init({
  async onUnlock() {
    await openBookForUnlock();
  },
  async onLock() {
    await closeBookForLock();
  },
  async beforeLock() {
    await flushDiaryState();
  },
  async prepareSecurityStorage() {
    await prepareSecurityStorage();
  },
  clearMemoryCache() {
    app.store.lockCache?.();
  },
  async onProtectionStateChange(enabled) {
    if (enabled) prefs.set("draft", null);
    if (enabled) await finishFileMigrationAfterProtection();
  },
});

const hasSession = await trackerLock.checkSession();
if (hasSession) {
  await ensureDiaryLoaded();
} else {
  app.wins = [];
  setWins([], app.store, { jump: false });
}
await lightUp().catch(() => {});
// A new version reloads the page: a half-typed note comes back where it was when already unlocked.
if (hasSession) {
  const draft = prefs.get("draft", null), at = draft ? app.wins.findIndex((w) => w.id === draft.id) : -1;
  if (at >= 0 && book.state === "shut") { await openDiary(); whenIdle(() => { show(spreadOf(app.wins[at])); openZoom(draft.id, draft); }); }
}
