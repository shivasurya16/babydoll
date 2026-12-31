// The book as an object: rendered frames while it lifts off the desk, then a flat CSS book whose cover swings.
// One pose function, t 0 (shut on the desk) to 1 (open, filling the stage).
import { $, clamp, lerp, easeInOutCubic, sineInOut, tween, prefs, phone } from "./util.js";

export const SIZES = { small: 180, medium: 250, large: 340 };   // px: image box of the shut book on the real desktop
export const restPx = () => SIZES[prefs.get("size", "medium")] || SIZES.medium;
const REST = SIZES.medium;
const FRAMES = 20;

export const book = {
  meta: null, color: null, frames: [], alpha: null,
  rest: { x: 0, y: 0 },                  // top-left of the shut book's box
  size: REST,                            // its box right now: REST on the real desktop, bigger on the page's own desk
  pan: 1,                                // on a phone, which page is in view: 0 the left one, 1 the right one
  t: 0, state: "shut",                   // shut | moving | open
  hoverStart: 0,                         // 1 when the motion began from the hovered pose
};

const el = { book: $("book"), lift: $("lift"), flat: $("flat"), leaf: $("leaf"), dim: $("dim"),
             tailShut: $("tailShut"), tailOpen: $("tailOpen"), desk: $("desk"),
             stamp: $("stamp"), stampFlat: $("stampFlat") };

// The notebook's name on the cover. The renders are blank there; the name is drawn into the quad each frame
// reports, so it tilts with the book. A CSS matrix3d that carries a w x h box onto four points (TL, TR, BR, BL).
const SW = 500, SH = 90;
function quad(p) {
  const s = [[0, 0], [SW, 0], [SW, SH], [0, SH]], M = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = s[i], [X, Y] = p[i];
    M.push([x, y, 1, 0, 0, 0, -x * X, -y * X, X], [0, 0, 0, x, y, 1, -x * Y, -y * Y, Y]);
  }
  for (let c = 0; c < 8; c++) {                                 // Gaussian elimination
    let r = c;
    for (let i = c + 1; i < 8; i++) if (Math.abs(M[i][c]) > Math.abs(M[r][c])) r = i;
    [M[c], M[r]] = [M[r], M[c]];
    for (let i = 0; i < 8; i++) if (i !== c) { const k = M[i][c] / M[c][c]; for (let j = c; j < 9; j++) M[i][j] -= k * M[c][j]; }
  }
  const h = M.map((row, i) => row[8] / row[i]);
  return `matrix3d(${h[0]},${h[3]},0,${h[6]},${h[1]},${h[4]},0,${h[7]},0,0,1,0,${h[2]},${h[5]},0,1)`;
}
export function stamp() {
  const name = prefs.get("name", "") || "little wins";
  for (const e of [el.stamp, el.stampFlat]) {
    e.textContent = name;
    e.style.fontSize = "62px";
    const w = e.scrollWidth;
    if (w > SW) e.style.fontSize = Math.floor((62 * SW) / w) + "px";
  }
}
let shown = -1;

const COVER_PALETTE = {
  black: { cover: "#1d1f24", edge: "#111216", spine: "#0f1013", hi: "#2f333b", band: "#111215", bandHi: "#282b32" },
  navy:  { cover: "#18284e", edge: "#101b36", spine: "#0d162d", hi: "#273c6e", band: "#101a33", bandHi: "#253762" },
  red:   { cover: "#8a211c", edge: "#611512", spine: "#52110e", hi: "#ab332d", band: "#5a1310", bandHi: "#7d211d" },
  green: { cover: "#1b4933", edge: "#113122", spine: "#0d271b", hi: "#2a6347", band: "#102c1e", bandHi: "#214b37" },
  tan:   { cover: "#a46f3b", edge: "#7b5128", spine: "#694421", hi: "#c08952", band: "#6e4722", bandHi: "#946435" },
};

function roundRectPath(g, x, y, w, h, r) {
  const [tl, tr, br, bl] = Array.isArray(r) ? r : [r, r, r, r];
  g.beginPath();
  g.moveTo(x + tl, y);
  g.lineTo(x + w - tr, y);
  g.quadraticCurveTo(x + w, y, x + w, y + tr);
  g.lineTo(x + w, y + h - br);
  g.quadraticCurveTo(x + w, y + h, x + w - br, y + h);
  g.lineTo(x + bl, y + h);
  g.quadraticCurveTo(x, y + h, x, y + h - bl);
  g.lineTo(x, y + tl);
  g.quadraticCurveTo(x, y, x + tl, y);
  g.closePath();
}

function drawCoverSurface(g, x, y, w, h, pal, { withBand = true, withRibbon = true, thickness = 0 } = {}) {
  const rad = [w * 0.018, w * 0.075, w * 0.075, w * 0.018];

  // Page block edge when tilted on the desk
  if (thickness > 0) {
    roundRectPath(g, x + thickness * 0.55, y + thickness, w, h, rad);
    g.fillStyle = "#e3d6b8";
    g.fill();
    g.strokeStyle = "rgba(84, 65, 42, 0.25)";
    g.lineWidth = 1;
    g.stroke();

    // Subtle page edge lines
    g.save();
    g.beginPath();
    roundRectPath(g, x + thickness * 0.55, y + thickness, w, h, rad);
    g.clip();
    g.strokeStyle = "rgba(120, 96, 66, 0.14)";
    for (let i = 2; i < thickness; i += 2.5) {
      g.beginPath();
      g.moveTo(x + w * 0.02, y + h + i - 1);
      g.lineTo(x + w + thickness, y + h + i - 1);
      g.stroke();
    }
    g.restore();

    // Bottom back board rim
    roundRectPath(g, x + thickness * 0.45, y + thickness + 1.5, w, h, rad);
    g.fillStyle = pal.edge;
    g.fill();
    // Re-draw crisp page block sandwich
    roundRectPath(g, x + thickness * 0.28, y + thickness * 0.52, w * 0.992, h * 0.992, rad);
    g.fillStyle = "#eadfc5";
    g.fill();
  }

  // Crimson bookmark ribbon tail peeking from bottom edge
  if (withRibbon) {
    const rx = x + w * 0.34;
    const ry = y + h - 4;
    const rw = Math.max(8, w * 0.068);
    const rh = h * 0.135;
    g.save();
    g.shadowColor = "rgba(10, 12, 18, 0.36)";
    g.shadowBlur = 6;
    g.shadowOffsetY = 3;
    g.beginPath();
    g.moveTo(rx, ry);
    g.lineTo(rx + rw, ry);
    g.lineTo(rx + rw, ry + rh);
    g.lineTo(rx + rw * 0.5, ry + rh - rw * 0.42);
    g.lineTo(rx, ry + rh);
    g.closePath();
    const rg = g.createLinearGradient(rx, ry, rx + rw, ry);
    rg.addColorStop(0, "#7c1c17");
    rg.addColorStop(0.5, "#ad2b24");
    rg.addColorStop(1, "#741914");
    g.fillStyle = rg;
    g.fill();
    g.restore();
  }

  // Hardcover body
  roundRectPath(g, x, y, w, h, rad);
  const bg = g.createLinearGradient(x, y, x + w, y + h);
  bg.addColorStop(0, pal.hi);
  bg.addColorStop(0.32, pal.cover);
  bg.addColorStop(1, pal.edge);
  g.fillStyle = bg;
  g.fill();

  // Subtle leather edge bevel
  g.save();
  roundRectPath(g, x, y, w, h, rad);
  g.clip();

  // Soft vertical spine crease
  const sg = g.createLinearGradient(x, 0, x + w * 0.11, 0);
  sg.addColorStop(0, "rgba(0,0,0,0.42)");
  sg.addColorStop(0.55, "rgba(0,0,0,0.16)");
  sg.addColorStop(0.7, "rgba(255,255,255,0.08)");
  sg.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = sg;
  g.fillRect(x, y, w * 0.11, h);

  // Subtle top-left sheen
  const sheen = g.createRadialGradient(x + w * 0.25, y + h * 0.16, 4, x + w * 0.25, y + h * 0.16, w * 0.9);
  sheen.addColorStop(0, "rgba(255,255,255,0.08)");
  sheen.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = sheen;
  g.fillRect(x, y, w, h);

  // Fine elastic band near right edge
  if (withBand) {
    const bx = x + w * 0.84;
    const bw = Math.max(7, w * 0.044);
    const bandG = g.createLinearGradient(bx, 0, bx + bw, 0);
    bandG.addColorStop(0, "rgba(0,0,0,0.5)");
    bandG.addColorStop(0.25, pal.bandHi);
    bandG.addColorStop(0.75, pal.band);
    bandG.addColorStop(1, "rgba(0,0,0,0.55)");
    g.fillStyle = bandG;
    g.fillRect(bx, y, bw, h);
    g.fillStyle = "rgba(0,0,0,0.28)";
    g.fillRect(bx - 2, y, 2, h);
    g.fillRect(bx + bw, y, 2, h);
  }
  g.restore();

  roundRectPath(g, x + 0.5, y + 0.5, w - 1, h - 1, rad);
  g.strokeStyle = "rgba(255,255,255,0.09)";
  g.lineWidth = 1;
  g.stroke();
}

function drawOpenSpread(pal, { withRibbon = true } = {}) {
  const W = 900, H = 600;
  const c = document.createElement("canvas");
  c.width = W; c.height = H;
  const g = c.getContext("2d");

  const bx = 0.13 * W, by = 0.08 * H, bw = 0.74 * W, bh = 0.84 * H;
  const lx = 0.148 * W, py = 0.102 * H, pw = 0.352 * W, ph = 0.796 * H;
  const gx = 0.5 * W;

  // Soft desk shadow under open book
  g.save();
  g.shadowColor = "rgba(10, 12, 18, 0.48)";
  g.shadowBlur = 32;
  g.shadowOffsetY = 14;
  roundRectPath(g, bx, by, bw, bh, 22);
  g.fillStyle = pal.cover;
  g.fill();
  g.restore();

  // Outer cover rim
  roundRectPath(g, bx, by, bw, bh, 22);
  const cg = g.createLinearGradient(bx, by, bx + bw, by + bh);
  cg.addColorStop(0, pal.hi);
  cg.addColorStop(0.5, pal.cover);
  cg.addColorStop(1, pal.edge);
  g.fillStyle = cg;
  g.fill();

  // Thick page stack under left/right pages
  roundRectPath(g, lx - 5, py - 2, pw * 2 + 10, ph + 7, 14);
  g.fillStyle = "#dfd2b4";
  g.fill();

  // Left cream page
  roundRectPath(g, lx, py, pw, ph, [14, 2, 2, 14]);
  const lg = g.createLinearGradient(lx, 0, gx, 0);
  lg.addColorStop(0, "#f2e9d3");
  lg.addColorStop(0.12, "#faf4e5");
  lg.addColorStop(0.84, "#f7f0de");
  lg.addColorStop(0.95, "#e6d8b9");
  lg.addColorStop(1, "#cdbda0");
  g.fillStyle = lg;
  g.fill();

  // Right cream page
  roundRectPath(g, gx, py, pw, ph, [2, 14, 14, 2]);
  const rg = g.createLinearGradient(gx, 0, gx + pw, 0);
  rg.addColorStop(0, "#cdbda0");
  rg.addColorStop(0.05, "#e6d8b9");
  rg.addColorStop(0.16, "#f7f0de");
  rg.addColorStop(0.88, "#faf4e5");
  rg.addColorStop(1, "#f0e6ce");
  g.fillStyle = rg;
  g.fill();

  // Fine center gutter line
  g.strokeStyle = "rgba(80, 62, 40, 0.34)";
  g.lineWidth = 1.5;
  g.beginPath();
  g.moveTo(gx, py);
  g.lineTo(gx, py + ph);
  g.stroke();

  if (withRibbon) {
    const rw = 12;
    const rx = gx - rw / 2;
    const rTop = py - 2;
    const rBot = by + bh + 44;
    g.save();
    g.shadowColor = "rgba(25, 16, 10, 0.34)";
    g.shadowBlur = 5;
    g.shadowOffsetY = 2;
    g.beginPath();
    g.moveTo(rx, rTop);
    g.lineTo(rx + rw, rTop);
    g.lineTo(rx + rw, rBot);
    g.lineTo(rx + rw * 0.5, rBot - 9);
    g.lineTo(rx, rBot);
    g.closePath();
    const rib = g.createLinearGradient(rx, 0, rx + rw, 0);
    rib.addColorStop(0, "#7a1b16");
    rib.addColorStop(0.5, "#b32a22");
    rib.addColorStop(1, "#721813");
    g.fillStyle = rib;
    g.fill();
    g.restore();
  }

  return c.toDataURL("image/png");
}

function drawFlatCover(pal) {
  const W = 900, H = 600;
  const c = document.createElement("canvas");
  c.width = W; c.height = H;
  const g = c.getContext("2d");
  const cx = 0.493 * W, cy = 0.08 * H, cw = 0.377 * W, ch = 0.84 * H;
  g.save();
  g.shadowColor = "rgba(8, 10, 16, 0.44)";
  g.shadowBlur = 24;
  g.shadowOffsetX = 6;
  g.shadowOffsetY = 12;
  drawCoverSurface(g, cx, cy, cw, ch, pal, { withBand: true, withRibbon: true, thickness: 0 });
  g.restore();
  return c.toDataURL("image/png");
}

function buildLiftFrame(pal, u) {
  const S = 500;
  const c = document.createElement("canvas");
  c.width = S; c.height = S;
  const g = c.getContext("2d");

  const eased = easeInOutCubic(u);
  const angle = lerp(-0.13, 0, eased);
  const scaleX = lerp(0.95, 1, eased);
  const scaleY = lerp(0.91, 1, eased);
  const thickness = lerp(12, 0, eased);
  const cx = 0.5 * S;
  const cy = lerp(0.49, 0.49, eased) * S;

  const ch = 0.78 * S;
  const cw = ch * ((0.377 * 900) / (0.84 * 600)); // exact aspect match with flat cover

  g.save();
  g.translate(cx, cy);
  g.rotate(angle);
  g.scale(scaleX, scaleY);
  g.shadowColor = `rgba(6, 8, 14, ${lerp(0.42, 0.24, eased).toFixed(2)})`;
  g.shadowBlur = lerp(24, 16, eased);
  g.shadowOffsetX = lerp(10, 4, eased);
  g.shadowOffsetY = lerp(18, 10, eased);
  drawCoverSurface(g, -cw / 2, -ch / 2, cw, ch, pal, { withBand: true, withRibbon: true, thickness });
  g.restore();

  // Exact matching normalized stamp quad for the cover title
  const halfSw = cw * 0.34;
  const topSy = -ch * 0.19;
  const botSy = -ch * 0.08;
  const corners = [
    [-halfSw, topSy],
    [halfSw, topSy],
    [halfSw, botSy],
    [-halfSw, botSy],
  ];
  const cos = Math.cos(angle), sin = Math.sin(angle);
  const stampQuad = corners.map(([px, py]) => {
    const sx = px * scaleX, sy = py * scaleY;
    return [
      (cx + sx * cos - sy * sin) / S,
      (cy + sx * sin + sy * cos) / S,
    ];
  });

  return {
    src: c.toDataURL("image/png"),
    meta: {
      unit: (0.84 / 1.5) / 0.78,
      cx: 0.5,
      cy: 0.49,
      stamp: stampQuad,
    },
  };
}

async function buildProceduralArt(color) {
  const pal = COVER_PALETTE[color] || COVER_PALETTE.black;
  const openUrl = drawOpenSpread(pal, { withRibbon: true });
  const plainUrl = drawOpenSpread(pal, { withRibbon: false });
  const coverUrl = drawFlatCover(pal);
  const liftBuilt = Array.from({ length: FRAMES }, (_, i) => buildLiftFrame(pal, i / (FRAMES - 1)));
  const frames = await Promise.all(liftBuilt.map((item) => image(item.src)));

  const meta = {
    open: {
      book: { x: 0.13, y: 0.08, w: 0.74, h: 0.84 },
      leftPage: { x: 0.148, y: 0.102, w: 0.352, h: 0.796 },
      rightPage: { x: 0.5, y: 0.102, w: 0.352, h: 0.796 },
    },
    cover: {
      closed: { x: 0.493, y: 0.08, w: 0.377, h: 0.84 },
      cx: 0.493 + 0.377 / 2,
      cy: 0.5,
      stamp: [
        [0.553, 0.34],
        [0.81, 0.34],
        [0.81, 0.41],
        [0.553, 0.41],
      ],
    },
    lift: liftBuilt.map((item) => item.meta),
  };

  return { meta, openUrl, coverUrl, plainUrl, frames };
}

function applyLoadedArt(color, { meta, openUrl, coverUrl, plainUrl, frames }) {
  book.meta = meta; book.color = color; book.frames = frames;
  el.lift.replaceChildren(...frames, el.stamp);
  el.stamp.className = el.stampFlat.className = "stamp " + color;
  stamp();
  shown = -1;
  const cssUrl = (f) => (f.startsWith("data:") ? `url("${f}")` : `url("${new URL(f, document.baseURI).href}")`);
  el.desk.style.setProperty("--open", cssUrl(openUrl));
  el.desk.style.setProperty("--cover", cssUrl(coverUrl));
  el.desk.style.setProperty("--plain", cssUrl(plainUrl));
  const O = meta.open, C = meta.cover, pc = (v) => (v * 100).toFixed(3) + "%";
  el.desk.style.setProperty("--gx", pc(O.leftPage.x + O.leftPage.w));
  el.desk.style.setProperty("--gx-r", pc(1 - (O.leftPage.x + O.leftPage.w)));
  el.desk.style.setProperty("--bb", pc(O.book.y + O.book.h));
  el.desk.style.setProperty("--bb-r", pc(1 - (O.book.y + O.book.h)));
  el.desk.style.setProperty("--pb", pc(O.leftPage.y + O.leftPage.h));          // where the pages end, just inside the cover
  el.desk.style.setProperty("--pb-r", pc(1 - (O.leftPage.y + O.leftPage.h)));
  el.desk.style.setProperty("--cb", pc(C.closed.y + C.closed.h));
  el.desk.style.setProperty("--cb-r", pc(1 - (C.closed.y + C.closed.h)));
  const c = document.createElement("canvas");
  c.width = c.height = 125;
  const g = c.getContext("2d", { willReadFrequently: true });
  g.drawImage(frames[0], 0, 0, 125, 125);
  book.alpha = g.getImageData(0, 0, 125, 125).data;
  draw();
}

// decode() can hang while the window is hidden (it is during install), so never wait on it alone.
async function image(src) {
  const im = new Image();
  im.draggable = false;
  await new Promise((ok, bad) => { im.onload = ok; im.onerror = () => bad(new Error("missing " + src)); im.src = src; });
  await Promise.race([im.decode().catch(() => {}), new Promise((r) => setTimeout(r, 400))]);
  return im;
}

export async function loadArt(color) {
  const base = `art/out/${color}`;
  try {
    const metaRes = await fetch(`${base}.json`, { cache: "no-store" });
    if (!metaRes.ok || !(metaRes.headers.get("content-type") || "").includes("json")) {
      throw new Error("missing " + `${base}.json`);
    }
    const meta = await metaRes.json();
    const jobs = [image(`${base}-open.webp`), image(`${base}-cover.webp`), image(`${base}-open-plain.webp`)];
    for (let i = 0; i < FRAMES; i++) jobs.push(image(`${base}-lift-${String(i).padStart(2, "0")}.webp`));
    const [, , , ...frames] = await Promise.all(jobs);      // everything decoded before anything is swapped
    applyLoadedArt(color, {
      meta,
      openUrl: `${base}-open.webp`,
      coverUrl: `${base}-cover.webp`,
      plainUrl: `${base}-open-plain.webp`,
      frames,
    });
  } catch {
    const fallback = await buildProceduralArt(color);
    applyLoadedArt(color, fallback);
  }
}

// Everything that depends on the stage size.
export function geometry() {
  const w = innerWidth, h = innerHeight, O = book.meta.open, C = book.meta.cover;
  const mid = (b) => b.x + b.w / 2;
  let H = Math.min(h * 1.05, (w * 0.94) / 0.74 / 1.5), W = 1.5 * H, oL = (w - W) / 2;
  if (phone()) {                                               // one page fills the width; the book slides under the window
    W = Math.min((w * 0.93) / O.rightPage.w, (1.5 * h) / 0.84); H = W / 1.5;
    oL = w / 2 - lerp(mid(O.leftPage), mid(O.rightPage), book.pan) * W;
  }
  const oT = (h - H) / 2;
  const gx = O.leftPage.x + O.leftPage.w;
  const dx = (gx - 0.007 - C.closed.x) * W;                    // shut-cover image, its spine on the gutter (over the ribbon)
  const slide0 = w / 2 - (oL + dx + mid(C.closed) * W);        // ...then slid so the shut book is centred
  const px = (b) => ({ x: oL + b.x * W, y: oT + b.y * H, w: b.w * W, h: b.h * H });
  return { W, H, oL, oT, dx, slide0, book: px(O.book), left: px(O.leftPage), right: px(O.rightPage) };
}

export function pose(t) {
  const g = geometry(), L = book.meta.lift, C = book.meta.cover;
  const p = t >= 1 ? 1 : easeInOutCubic(clamp(t / 0.52));
  const f = t >= 1 ? 1 : sineInOut(clamp((t - 0.42) / 0.58));
  const i = Math.round(Math.min(1, p / 0.9) * (FRAMES - 1));
  const k = book.hoverStart * (1 - clamp(p / 0.3));             // leave the hovered pose smoothly
  const s0 = L[0].unit * book.size * (1 + 0.035 * k);
  const s1 = L[FRAMES - 1].unit * g.W;                          // same camera and field of view as the flat cover
  const c0 = { x: book.rest.x + L[0].cx * book.size, y: book.rest.y + L[0].cy * book.size - 4 * k };
  const c1 = { x: g.oL + g.dx + C.cx * g.W + g.slide0, y: g.oT + C.cy * g.H };
  const arc = Math.sin(Math.PI * p) * 0.04 * g.H;
  const S = s0 * Math.pow(s1 / s0, p);
  const size = S / L[i].unit;
  const cx = lerp(c0.x, c1.x, p) - g.slide0 * f, cy = lerp(c0.y, c1.y, p) - arc;
  return { g, p, f, i, k, arc, size, left: cx - L[i].cx * size, top: cy - L[i].cy * size,
           flat: p >= 1 ? 1 : clamp((p - 0.9) / 0.1) };       // exactly 1 at the end, or a second book lingers
}

export function draw() {
  if (!book.meta) return;
  const q = pose(book.t), g = q.g;
  if (q.i !== shown) {
    if (shown >= 0) book.frames[shown].style.visibility = "hidden";
    book.frames[q.i].style.visibility = "visible";
    shown = q.i;
  }
  const s = el.book.style;
  s.left = q.left + "px"; s.top = q.top + "px"; s.width = s.height = q.size + "px";
  s.display = q.flat >= 1 ? "none" : "";                        // the flat book lies exactly over frame 19 by then
  el.lift.style.rotate = q.k ? `${-q.k}deg` : "";
  const L = book.meta.lift[q.i].stamp, C = book.meta.cover.stamp;
  if (L) el.stamp.style.transform = quad(L.map(([x, y]) => [x * q.size, y * q.size]));
  if (C) el.stampFlat.style.transform = quad(C.map(([x, y]) => [x * g.W, y * g.H]));
  const fs = el.flat.style;
  fs.left = g.oL + "px"; fs.top = g.oT + "px"; fs.width = g.W + "px"; fs.height = g.H + "px";
  fs.transform = `translate(${g.slide0 * (1 - q.f)}px, ${-q.arc}px)`;
  fs.opacity = q.flat; fs.visibility = q.flat > 0 ? "visible" : "hidden";
  fs.setProperty("--dx", g.dx + "px");
  fs.setProperty("--u", g.W / 100 + "px");                      // everything on the pages is sized in these
  el.leaf.style.transform = `rotateY(${-180 * q.f}deg)`;
  el.leaf.style.setProperty("--shade", (1 - Math.sin(Math.PI * q.f) * 0.3).toFixed(3));
  el.tailShut.style.opacity = 1 - clamp(q.f / 0.22);
  el.flat.style.setProperty("--tail", clamp((q.f - 0.5) / 0.4));
  el.dim.style.opacity = 0.5 * q.p;
  document.body.classList.toggle("is-open", book.state === "open");
  document.body.classList.toggle("is-shut", book.state === "shut");
}

async function run(to, ms) {
  const from = book.t;
  book.state = "moving";
  el.book.classList.add("busy");
  await tween(ms, (k) => { book.t = lerp(from, to, k); draw(); });
  book.t = to;
}

export async function open({ hovered = false, ms = 1000 } = {}) {
  if (book.state !== "shut") return false;
  book.hoverStart = hovered ? 1 : 0;
  await run(1, ms);
  book.state = "open"; book.hoverStart = 0;
  draw();
  return true;
}

export async function close({ ms = 850 } = {}) {
  if (book.state !== "open") return false;
  book.hoverStart = 0;                                          // always land on the resting rect
  await run(0, ms);
  book.state = "shut";
  el.book.classList.remove("busy");
  draw();
  return true;
}

// Is this page point on the shut book itself (not its shadow)?
export function onBook(x, y) {
  if (!book.alpha) return false;
  const r = { left: parseFloat(el.book.style.left), top: parseFloat(el.book.style.top), size: parseFloat(el.book.style.width) };
  const u = Math.floor(((x - r.left) / r.size) * 125), v = Math.floor(((y - r.top) / r.size) * 125);
  return u >= 0 && v >= 0 && u < 125 && v < 125 && book.alpha[(v * 125 + u) * 4 + 3] > 150;
}

export function flash(cls) {
  el.book.classList.remove("shake", "bump", "squash");
  void el.book.offsetWidth;
  el.book.classList.add(cls);
  setTimeout(() => el.book.classList.remove(cls), 600);
}
