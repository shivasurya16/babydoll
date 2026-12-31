// What is on the pages. Continuous vertical-flow pagination:
// entries sit sequentially from top to bottom with compact content-driven height.
// Each entry is measured against the actual rendered page height and width;
// if an entry cannot fit cleanly in the remaining space, the entire entry moves to the next page.
// Entry text is only ever set with textContent; pictures are blob: URLs from storage.
import { $, prefs } from "./util.js";
import { book, geometry } from "./book.js";
import { formatStamp } from "./storage.js";

const BLANK = 40;
const TILT = [-1.2, 1, 1.4, -0.9];
const TAPE = ["#d9bd85", "#8fbcae"];

export const pages = {
  wins: [],
  store: null,
  spread: 0,
  pending: null,        // an entry whose print has not landed yet
  pageList: [[]],       // array of pages; each page is an array of win objects
  location: new Map(),  // win.id -> { spread, side, pageIndex, slotIndex }
  layoutKey: "",
};
export const slots = [$("slotL"), $("slotR")];
const flat = $("flat");
const holder = $("pre");
const built = new Map();                              // "spread:side" -> element

export const written = () => {
  for (let i = pages.pageList.length - 1; i >= 0; i--) {
    if (pages.pageList[i]?.length) return Math.floor(i / 2) + 1;
  }
  return 0;
};
export const spreadCount = () => Math.max(1, written()) + BLANK;
export const latest = () => Math.max(0, written() - 1);
export const spreadOf = (win) => (win ? (pages.location.get(win.id)?.spread ?? 0) : 0);
export const pageOf = (win) => (win ? (pages.location.get(win.id)?.side ?? 0) : 0);
export const pageFor = (spread) => {
  const rightHas = pages.pageList[spread * 2 + 1]?.length > 0;
  return rightHas ? 1 : 0;
};

const make = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};

function shortStamp(win) {
  const s = formatStamp(win.createdAt);
  const day = (win.day || s.day || "").slice(0, 3).toLowerCase();
  const time = (win.time || s.time || "").toLowerCase();
  const dayNum = s.dayNum || String(new Date(win.createdAt).getDate());
  return {
    short: time ? `${day} ${dayNum} · ${time}` : `${day} ${dayNum}`,
    full: `${win.day || s.day}, ${win.date || s.date}${time ? " · " + time : ""}`,
  };
}

function getImages(win) {
  if (Array.isArray(win.images) && win.images.length) return win.images;
  if (win.image) return [{ id: `${win.id}-0`, name: win.image, width: win.width || 4, height: win.height || 3 }];
  return [];
}

// A compact photo box sized by its natural aspect ratio so height is exact before decode.
function size(img, firstImg, hasCaption) {
  const w = firstImg.width || 4, h = firstImg.height || 3;
  const maxW = 24.5;
  const maxH = hasCaption ? 12.6 : 15.0;
  const k = Math.min(maxW / w, maxH / h);
  img.style.width = `calc(var(--u) * ${(w * k).toFixed(2)})`;
  img.style.aspectRatio = `${w} / ${h}`;
}

function renderSlotContent(s, win, index, { loadImages = true } = {}) {
  const images = getImages(win);
  const hasTitle = Boolean(win.title && win.title.trim());
  const hasText = Boolean(win.text && win.text.trim());
  const hasCaption = hasTitle || hasText;
  const stamp = shortStamp(win);
  const date = make("span", "date", stamp.short);
  date.title = stamp.full;

  s.replaceChildren();
  s.classList.remove("text", "photo-only", "mixed");

  if (images.length > 0) {
    s.classList.add(hasCaption ? "mixed" : "photo-only");
    const firstImg = images[0];
    const print = make("div", "print");
    print.style.setProperty("--tilt", TILT[index % 4] + "deg");
    if (images.length > 1) print.classList.add("stack");
    const tape = make("div", "tape");
    tape.style.setProperty("--tape", TAPE[index % 2]);
    const img = make("img");
    img.alt = win.title || win.text || "";
    img.draggable = false;
    size(img, firstImg, hasCaption);
    if (loadImages) {
      const store = pages.store;
      img.onerror = () => {
        const step = (img.dataset.tried = String(+(img.dataset.tried || 0) + 1));
        const shipped = () => { if (win.id === prefs.get("example", null)) img.src = "art/example.png"; };
        if (step === "1" && store?.plain) store.plain(win, firstImg.id).then((u) => (u ? (img.src = u) : shipped()), shipped);
        else if (step === "1" || step === "2") { img.dataset.tried = "3"; shipped(); }
      };
      if (store?.urls) {
        store.urls(win).then((list) => { if (list[0]?.url) img.src = list[0].url; }).catch(() => {});
      } else if (store?.url) {
        store.url(win).then((u) => { if (u) img.src = u; }).catch(() => {});
      }
    }
    print.append(tape, img);
    if (images.length > 1) {
      const badge = make("span", "pcount", `${images.length}`);
      badge.title = `${images.length} photos`;
      print.append(badge);
    }

    s.append(print);
    const cap = make("div", "cap");
    cap.append(date);
    if (hasTitle) cap.append(make("span", "etitle inline", win.title.trim()));
    if (hasText) cap.append(make("span", "note", win.text.trim()));
    s.append(cap);
  } else {
    s.classList.add("text");
    const cap = make("div", "cap");
    cap.append(date);
    s.append(cap);
    if (hasTitle) s.append(make("div", "etitle", win.title.trim()));
    if (hasText) s.append(make("div", "written", win.text.trim()));
  }
}

function slot(win, index) {
  const s = make("div", "slot");
  s.dataset.id = win.id;
  s.dataset.index = String(index);
  if (pages.pending === win.id) s.classList.add("pending");
  renderSlotContent(s, win, index, { loadImages: true });
  return s;
}

// Compute live pixel metrics for left and right pages inside #flat so measurement matches reality.
function pageMetrics(side) {
  const O = book.meta.open;
  const spec = side ? O.rightPage : O.leftPage;
  const g = geometry();
  const W = g.W || flat.offsetWidth || 900;
  const H = g.H || flat.offsetHeight || 600;
  const pageW = Math.max(120, Math.round(spec.w * W));
  const pageH = Math.max(160, Math.round(spec.h * H));
  const u = W / 100;

  // Build an invisible probe matching exact page CSS padding & gap
  const probe = make("div", "page measure " + (side ? "right" : "left"));
  probe.style.width = pageW + "px";
  probe.style.height = pageH + "px";
  probe.style.position = "absolute";
  probe.style.left = "0";
  probe.style.top = "0";
  probe.style.right = "auto";
  probe.style.bottom = "auto";
  probe.style.visibility = "hidden";
  probe.style.pointerEvents = "none";

  let monthH = 0;
  if (side === 0) {
    const mh = make("div", "month", "december");
    probe.append(mh);
    holder.append(probe);
    const cs = getComputedStyle(probe);
    const gap = parseFloat(cs.rowGap || cs.gap) || Math.min(22, Math.max(14, u * 1.8));
    monthH = Math.ceil(mh.getBoundingClientRect().height) + gap;
  } else {
    holder.append(probe);
  }

  const cs = getComputedStyle(probe);
  const padTop = parseFloat(cs.paddingTop) || 0;
  const padBottom = parseFloat(cs.paddingBottom) || 0;
  const padLeft = parseFloat(cs.paddingLeft) || 0;
  const padRight = parseFloat(cs.paddingRight) || 0;
  const gap = parseFloat(cs.rowGap || cs.gap) || Math.min(22, Math.max(14, u * 1.8));
  const innerW = Math.max(80, Math.floor(pageW - padLeft - padRight));
  const maxH = Math.max(80, Math.floor(pageH - padTop - padBottom - monthH));
  probe.remove();

  return { W, H, pageW, pageH, innerW, maxH, gap, u };
}

function measureEntryHeight(win, index, innerW) {
  const probe = make("div", "page measure");
  probe.style.position = "absolute";
  probe.style.left = "0";
  probe.style.top = "0";
  probe.style.width = innerW + "px";
  probe.style.height = "auto";
  probe.style.padding = "0";
  probe.style.border = "0";
  probe.style.overflow = "visible";
  probe.style.visibility = "hidden";
  probe.style.pointerEvents = "none";

  const el = make("div", "slot");
  renderSlotContent(el, win, index, { loadImages: false });
  probe.append(el);
  holder.append(probe);
  const h = Math.ceil(el.getBoundingClientRect().height);
  probe.remove();
  return h;
}

// Lay out all entries sequentially across pages, moving an entire entry to the next page if it won't fit.
function paginate() {
  const g = geometry();
  const hand = prefs.get("hand", "Mansalva");
  const rule = prefs.get("rule", "dots");
  pages.layoutKey = `${Math.round(g.W)}x${Math.round(g.H)}:${hand}:${rule}`;

  const leftM = pageMetrics(0);
  const rightM = pageMetrics(1);
  const metrics = [leftM, rightM];

  const pageList = [[]];
  const loc = new Map();
  let pageIndex = 0;
  let curH = 0;

  for (let i = 0; i < pages.wins.length; i++) {
    const win = pages.wins[i];
    let side = pageIndex % 2;
    let m = metrics[side];
    let h = measureEntryHeight(win, pageList[pageIndex].length, m.innerW);
    const needed = curH === 0 ? h : curH + m.gap + h;

    if (curH > 0 && needed > m.maxH) {
      pageIndex++;
      pageList.push([]);
      curH = 0;
      side = pageIndex % 2;
      m = metrics[side];
      h = measureEntryHeight(win, 0, m.innerW);
    }

    const slotIndex = pageList[pageIndex].length;
    pageList[pageIndex].push({ win, oversize: h > m.maxH });
    loc.set(win.id, {
      spread: Math.floor(pageIndex / 2),
      side,
      pageIndex,
      slotIndex,
    });
    curH = curH === 0 ? Math.min(h, m.maxH) : curH + m.gap + h;
  }

  pages.pageList = pageList;
  pages.location = loc;
}

// One page of one spread. side 0 = left, 1 = right.
function build(spread, side) {
  const el = make("div", "page " + (side ? "right" : "left"));
  const pageIndex = spread * 2 + side;
  const items = pages.pageList[pageIndex] || [];

  if (side === 0) {
    const leadItem = items[0] || pages.pageList[spread * 2 + 1]?.[0];
    el.append(make("div", "month", leadItem ? formatStamp(leadItem.win.createdAt).month : ""));
  }

  items.forEach(({ win, oversize }, i) => {
    const s = slot(win, side * 2 + i);
    if (oversize) s.classList.add("oversize");
    el.append(s);
  });

  const onlyExample = pages.wins.length === 1 && pages.wins[0].id === prefs.get("example", null);
  if ((!pages.wins.length || onlyExample) && spread === 0 && side === 1 && items.length === 0) {
    el.append(make("div", "firstline", onlyExample
      ? "that one is an example. tap + add entry below to write a note or attach a photo"
      : "tap + add entry below to write a note, attach a photo, or keep both together"));
  }

  if (side === 1) {
    el.append(make("div", "aa", "Aa"));
    const fab = make("button", "addFab", null);
    fab.type = "button";
    fab.setAttribute("aria-label", "Add entry");
    fab.title = "Add entry";
    fab.append(make("span", "cross", "+"), make("span", null, "add entry"));
    fab.addEventListener("click", (e) => {
      e.stopPropagation();
      document.dispatchEvent(new CustomEvent("lwa-add-entry"));
    });
    el.append(fab);
  }

  el.dataset.spread = spread;
  return el;
}

export function pageEl(spread, side) {
  const key = spread + ":" + side;
  if (!built.has(key)) { const el = build(spread, side); built.set(key, el); holder.append(el); }
  return built.get(key);
}
export const stash = (el) => { if (el) holder.append(el); };

// Keep the open spread and its neighbours built; drop the rest.
export function tidy() {
  const keep = new Set();
  for (let s = pages.spread - 1; s <= pages.spread + 1; s++) {
    if (s < 0 || s >= spreadCount()) continue;
    for (const side of [0, 1]) { keep.add(s + ":" + side); pageEl(s, side); }
  }
  for (const [key, el] of built) if (!keep.has(key)) { el.remove(); built.delete(key); }
  flat.classList.toggle("marked", pages.spread === latest());   // the ribbon keeps your place: the latest spread
}

export function show(spread = pages.spread) {
  pages.spread = Math.max(0, Math.min(spread, spreadCount() - 1));
  for (const side of [0, 1]) {
    const old = slots[side].firstElementChild, el = pageEl(pages.spread, side);
    if (old !== el) { slots[side].replaceChildren(el); stash(old); }
  }
  tidy();
}

// Put the page boxes where the render says the paper is, as fractions of the flat book.
export function placePages() {
  const O = book.meta.open, pc = (v) => (v * 100).toFixed(3) + "%";
  for (const [el, b] of [[slots[0], O.leftPage], [slots[1], O.rightPage], [holder, O.rightPage]]) {
    el.style.left = pc(b.x); el.style.top = pc(b.y); el.style.width = pc(b.w); el.style.height = pc(b.h);
  }
}

function rebuildPages(targetSpread) {
  paginate();
  for (const el of built.values()) el.remove();
  built.clear();
  slots.forEach((s) => s.replaceChildren());
  show(targetSpread);
}

// Only call when no page is in the air (turn.js whenIdle).
export function setWins(wins, store, { jump = true, focusWin = null } = {}) {
  pages.wins = wins;
  pages.store = store;
  paginate();
  const target = focusWin ? spreadOf(focusWin) : (jump ? latest() : pages.spread);
  for (const el of built.values()) el.remove();
  built.clear();
  slots.forEach((s) => s.replaceChildren());
  show(target);
}

export function repaginate({ force = false, focusWin = null } = {}) {
  if (!pages.store) return;
  const g = geometry();
  const hand = prefs.get("hand", "Mansalva");
  const rule = prefs.get("rule", "dots");
  const nextKey = `${Math.round(g.W)}x${Math.round(g.H)}:${hand}:${rule}`;
  if (!force && nextKey === pages.layoutKey) return;
  const target = focusWin ? spreadOf(focusWin) : pages.spread;
  rebuildPages(target);
  if (focusWin) show(spreadOf(focusWin));
}

export const slotFor = (id) => slots.map((s) => [...s.querySelectorAll(".slot[data-id]")].find((e) => e.dataset.id === id)).find(Boolean);

// An entry changed (text, title, photos added/removed): recalculate flow so it never clips or overlaps.
export function patchCaption(win) {
  if (!pages.store) return;
  paginate();
  for (const el of built.values()) el.remove();
  built.clear();
  slots.forEach((s) => s.replaceChildren());
  show(spreadOf(win));
}
