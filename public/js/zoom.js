// Entry viewer & editor: click any diary entry to view, edit title/text, add/remove individual photos,
// change its day, or tear it out. Preserves original date, day, and time unless explicitly changed.
import { $, tween, clamp, easeInOutCubic, easeOutBack, prefs, ui } from "./util.js";
import { slotFor, patchCaption } from "./pages.js";
import { whenIdle } from "./turn.js";
import { formatStamp } from "./storage.js";

const root = $("zoom"), dim = $("zDim"), card = $("zCard"), stampEl = $("zStamp"), day = $("zDate"),
      gallery = $("zGallery"), zoomImg = $("zImg"), titleInput = $("zTitle"), field = $("zField"),
      addPhotoBtn = $("zAddPhoto"), pickInput = $("zPick"), msgEl = $("zMsg"),
      saveBtn = $("zSave"), cancelBtn = $("zCancel"), count = $("zCount"),
      del = $("zDel"), sure = $("zSure");

let Z = null, api = null;

export function initZoom(a) { api = a; }
export const zoomed = () => !!Z;

function pose(q) {                      // q 1 = starting in, 0 = resting in the centre
  const z = Z;
  card.style.transform = `translate(${(z.from.x - z.to.x) * q}px, ${(z.from.y - z.to.y) * q}px) scale(${1 - 0.14 * q}) rotate(${z.tilt * q}deg)`;
  const shown = clamp(1 - q);
  dim.style.opacity = 0.62 * shown;
  card.style.opacity = clamp(shown / 0.25);
}

function showMsg(text) {
  msgEl.textContent = text || "";
  msgEl.hidden = !text;
}

function visibleImages() {
  if (!Z) return [];
  const kept = Z.existing.filter((im) => !Z.removedIds.has(im.id)).map((im) => ({ kind: "existing", id: im.id, url: im.url }));
  const added = Z.added.map((im) => ({ kind: "added", id: im.id, url: im.url }));
  return [...kept, ...added];
}

function hasAnyContent() {
  if (!Z) return false;
  return Boolean(titleInput.value.trim() || field.value.trim() || visibleImages().length > 0);
}

function updateSaveState() {
  if (!Z) return;
  const ok = hasAnyContent();
  saveBtn.disabled = !ok;
  tally();
  if (ok && msgEl.textContent) showMsg("");
}

function renderGallery() {
  const imgs = visibleImages();
  gallery.replaceChildren();
  gallery.classList.toggle("single", imgs.length === 1);
  gallery.classList.toggle("multi", imgs.length > 1);
  gallery.hidden = imgs.length === 0;
  if (!imgs.length) {
    zoomImg.hidden = true;
    zoomImg.removeAttribute("src");
    return;
  }
  for (const im of imgs) {
    const wrap = document.createElement("div");
    wrap.className = "zThumb";
    const img = document.createElement("img");
    img.src = im.url;
    img.alt = "";
    img.draggable = false;
    img.onclick = () => {
      if (zoomImg.hidden || zoomImg.dataset.src !== im.url) {
        zoomImg.src = im.url;
        zoomImg.dataset.src = im.url;
        zoomImg.hidden = false;
      } else {
        zoomImg.hidden = true;
        zoomImg.removeAttribute("src");
        zoomImg.dataset.src = "";
      }
    };
    const rm = document.createElement("button");
    rm.type = "button";
    rm.className = "zThumbRm";
    rm.title = "remove photo";
    rm.setAttribute("aria-label", "Remove photo");
    rm.textContent = "×";
    rm.onclick = (e) => {
      e.stopPropagation();
      if (im.kind === "existing") {
        Z.removedIds.add(im.id);
      } else {
        const idx = Z.added.findIndex((x) => x.id === im.id);
        if (idx >= 0) {
          URL.revokeObjectURL(Z.added[idx].url);
          Z.added.splice(idx, 1);
        }
      }
      if (zoomImg.dataset.src === im.url) {
        zoomImg.hidden = true;
        zoomImg.removeAttribute("src");
        zoomImg.dataset.src = "";
      }
      renderGallery();
      updateSaveState();
    };
    wrap.append(img, rm);
    gallery.append(wrap);
  }
}

function addFiles(files) {
  if (!Z) return;
  const imgs = [...files].filter((f) => f.type && f.type.startsWith("image/"));
  if (!imgs.length) return;
  for (const blob of imgs) {
    const id = "tmp-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6);
    Z.added.push({ id, blob, url: URL.createObjectURL(blob) });
  }
  renderGallery();
  updateSaveState();
}

export function openZoom(id, draft) {
  if (Z || ui.modal) return;
  whenIdle(() => start(id, draft));
}

async function start(id, draft) {
  const win = api.find(id), slot = slotFor(id);
  if (!win || !slot || Z || ui.modal) return;
  const r = slot.getBoundingClientRect();
  const s = formatStamp(win.createdAt);
  const fullStamp = `${win.day || s.day}, ${win.date || s.date}${win.time || s.time ? " · " + (win.time || s.time) : ""}`;
  const existing = api.urls ? await api.urls(win).catch(() => []) : [];
  if (Z || ui.modal) return;

  Z = {
    win,
    src: slot,
    from: { x: r.left + r.width / 2, y: r.top + r.height / 2 },
    to: { x: innerWidth / 2, y: innerHeight / 2 },
    tilt: -0.4,
    existing,
    removedIds: new Set(),
    added: [],
    closing: false,
  };

  stampEl.textContent = fullStamp;
  day.value = s.ymd;
  day.max = formatStamp(new Date()).ymd;
  titleInput.value = typeof draft === "object" && draft?.title != null ? draft.title : (win.title || "");
  field.value = typeof draft === "string" ? draft : (typeof draft === "object" && draft?.text != null ? draft.text : (win.text || ""));
  sure.hidden = true;
  del.hidden = false;
  zoomImg.hidden = true;
  zoomImg.removeAttribute("src");
  zoomImg.dataset.src = "";
  showMsg("");
  renderGallery();
  updateSaveState();

  ui.modal++;
  root.hidden = false;
  pose(1);
  tween(340, (k) => { if (Z && !Z.closing) pose(1 - easeOutBack(k)); });
  field.focus({ preventScroll: true });
  field.setSelectionRange(field.value.length, field.value.length);
}

function tally() {
  count.textContent = field.value.length > 1600 ? `${field.value.length} / ${field.maxLength}` : "";
}

function cleanupAddedUrls(z) {
  for (const a of z.added) URL.revokeObjectURL(a.url);
}

async function shut(save) {
  if (!Z || Z.closing) return;
  const z = Z;
  const nextTitle = titleInput.value.trim();
  const nextText = field.value.trim();
  const removedIds = [...z.removedIds];
  const addedBlobs = z.added.map((a) => a.blob);

  if (save && !nextTitle && !nextText && visibleImages().length === 0) {
    showMsg("write a note, attach a photo, or tear it out");
    return;
  }

  z.closing = true;
  prefs.set("draft", null);
  const clearPrivateDraft = api.isUnlocked?.() === false ? null : api.clearDraft?.();

  let saving = null;
  let when = null;
  if (save) {
    const patch = {};
    if (nextTitle !== (z.win.title || "")) patch.title = nextTitle;
    if (nextText !== (z.win.text || "")) patch.text = nextText;
    if (removedIds.length) patch.removeImageIds = removedIds;
    if (addedBlobs.length) patch.addBlobs = addedBlobs;
    const origYmd = formatStamp(z.win.createdAt).ymd;
    if (day.value && day.value !== origYmd) {
      const [y, m, d] = day.value.split("-").map(Number);
      const t = new Date(z.win.createdAt);
      t.setFullYear(y, m - 1, d);
      if (!isNaN(t) && t <= new Date()) when = t.toISOString();
    }
    if (Object.keys(patch).length) {
      saving = api.save(z.win, patch).then(
        () => patchCaption(z.win),
        (e) => api.say("could not save changes: " + (e.message || e))
      );
    }
  }

  field.blur();
  titleInput.blur();
  day.blur();
  await tween(260, (k) => pose(easeInOutCubic(k)));
  cleanupAddedUrls(z);
  root.hidden = true;
  zoomImg.hidden = true;
  zoomImg.removeAttribute("src");
  Z = null;
  ui.modal--;
  await saving;
  await clearPrivateDraft;
  if (when) await api.redate(z.win, when);
}

async function tear() {
  if (!Z || Z.closing) return;
  const z = Z;
  z.closing = true;
  prefs.set("draft", null);
  await tween(340, (k) => {
    const e = k * k;
    card.style.transform = `translate(${-30 * e}px, ${innerHeight * 0.5 * e}px) rotate(${-14 * e}deg)`;
    card.style.opacity = 1 - e;
    dim.style.opacity = 0.62 * (1 - k);
  });
  cleanupAddedUrls(z);
  root.hidden = true;
  zoomImg.hidden = true;
  zoomImg.removeAttribute("src");
  Z = null;
  ui.modal--;
  await api.remove(z.win);
  if (api.isUnlocked?.() !== false) await api.clearDraft?.();
}

function saveDraft() {
  if (!Z) return;
  if (api.isProtected?.()) {
    prefs.set("draft", null);
    if (api.isUnlocked?.() !== false) {
      api.saveDraft?.({ id: Z.win.id, title: titleInput.value, text: field.value })?.catch((error) =>
        api.say(`could not save the private draft: ${error.message || error}`)
      );
    }
    return;
  }
  prefs.set("draft", { id: Z.win.id, title: titleInput.value, text: field.value });
}

titleInput.addEventListener("input", () => { updateSaveState(); saveDraft(); });
field.addEventListener("input", () => { updateSaveState(); saveDraft(); });
titleInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); shut(true); }
});
field.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); shut(true); }
});
day.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); shut(true); } });
addEventListener("keydown", (e) => { if (Z && e.key === "Escape") { e.preventDefault(); shut(false); } }, true);

// Paste photos directly into the open entry editor (Ctrl+V / Cmd+V)
root.addEventListener("paste", (e) => {
  if (!Z) return;
  const files = [...(e.clipboardData?.files || [])].filter((f) => f.type && f.type.startsWith("image/"));
  if (!files.length) return;
  e.preventDefault();
  addFiles(files);
});

// Drag & drop photos onto the open entry card
card.addEventListener("dragover", (e) => {
  if (!Z) return;
  e.preventDefault();
  e.stopPropagation();
  card.classList.add("drag");
});
card.addEventListener("dragleave", (e) => {
  if (!card.contains(e.relatedTarget)) card.classList.remove("drag");
});
card.addEventListener("drop", (e) => {
  if (!Z) return;
  e.preventDefault();
  e.stopPropagation();
  card.classList.remove("drag");
  const files = [...(e.dataTransfer?.files || [])].filter((f) => f.type && f.type.startsWith("image/"));
  if (files.length) addFiles(files);
});

addPhotoBtn.addEventListener("click", () => {
  pickInput.value = "";
  pickInput.click();
});
pickInput.addEventListener("change", () => {
  if (pickInput.files?.length) addFiles(pickInput.files);
});

zoomImg.addEventListener("click", () => {
  zoomImg.hidden = true;
  zoomImg.removeAttribute("src");
  zoomImg.dataset.src = "";
});

saveBtn.addEventListener("click", () => shut(true));
cancelBtn.addEventListener("click", () => shut(false));
dim.addEventListener("click", () => shut(true));
del.addEventListener("click", () => { del.hidden = true; sure.hidden = false; });
$("zNo").addEventListener("click", () => { del.hidden = false; sure.hidden = true; });
$("zYes").addEventListener("click", tear);

$("flat").addEventListener("lwa-press", (e) => {
  const t = e.detail.target;
  if (!(t instanceof Element) || ui.modal) return;
  const slot = t.closest(".slot[data-id]");
  if (slot && t.closest(".print, .cap, .written, .etitle")) openZoom(slot.dataset.id);
});
