// Isolated 4-digit PIN authentication module for Babydoll diary.
// Never stores the PIN or session token in localStorage / sessionStorage.

import { ui } from "./util.js";

const PIN_LEN = 4;
const HEARTBEAT_MS = 60 * 1000;
const API_HEADERS = {
  "Content-Type": "application/json",
  "X-Requested-With": "BabydollDiary",
};

const SVG_NS = "http://www.w3.org/2000/svg";

function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

function makeLockIcon(open = false) {
  const svg = svgEl("svg", { viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "1.75", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" });
  svg.append(svgEl("rect", { x: "5", y: "11", width: "14", height: "10", rx: "2.2" }));
  svg.append(svgEl("path", { d: open ? "M8 11V7a4 4 0 0 1 7.6-1.7" : "M8 11V7a4 4 0 0 1 8 0v4" }));
  svg.append(svgEl("circle", { cx: "12", cy: "16", r: "1.1", fill: "currentColor", stroke: "none" }));
  return svg;
}

function makeRibbonMark() {
  const svg = svgEl("svg", { viewBox: "0 0 24 18", "aria-hidden": "true" });
  svg.append(svgEl("path", { d: "M0 0h24v18l-12-5.5L0 18z", fill: "#9c2f28" }));
  return svg;
}

function makeBackspaceIcon() {
  const svg = svgEl("svg", { viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "1.6", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" });
  svg.append(svgEl("path", { d: "M21 5H9l-6 7 6 7h12a1 1 0 0 0 1-1V6a1 1 0 0 0-1-1z" }));
  svg.append(svgEl("path", { d: "m17 9-6 6M11 9l6 6" }));
  return svg;
}

let root = null;
let cardEl = null;
let lockMarkEl = null;
let promptEl = null;
let dotsEl = null;
let msgEl = null;
let footEl = null;
let resetBtn = null;
let keyButtons = [];

let state = "LOCKED"; // LOCKED | VERIFYING | UNLOCKED | ERROR | SESSION_EXPIRED
let configured = true;
let setupStage = "choose"; // choose | confirm
let setupFirst = "";
let digits = "";
let busy = false;
let locking = false;
let modalHeld = false;
let lockedUntil = 0;
let countdownTimer = 0;
let expiryTimer = 0;
let heartbeatTimer = 0;
let callbacks = { onUnlock: null, onLock: null };
let keyListenerBound = false;

function buildDom() {
  root = document.getElementById("pinAuth");
  if (!root || root.dataset.paReady === "1") return;
  root.dataset.paReady = "1";
  root.setAttribute("role", "dialog");
  root.setAttribute("aria-modal", "true");
  root.setAttribute("aria-label", "Diary PIN lock");
  root.dataset.state = state;

  const backdrop = document.createElement("div");
  backdrop.className = "pa-backdrop";

  cardEl = document.createElement("div");
  cardEl.className = "pa-card";
  cardEl.tabIndex = -1;

  const ribbon = document.createElement("div");
  ribbon.className = "pa-ribbon";
  ribbon.append(makeRibbonMark());

  lockMarkEl = document.createElement("div");
  lockMarkEl.className = "pa-lock-mark";
  lockMarkEl.append(makeLockIcon(false));

  const title = document.createElement("h1");
  title.className = "pa-title";
  title.textContent = "Babydoll";

  const subtitle = document.createElement("p");
  subtitle.className = "pa-subtitle";
  subtitle.textContent = "A little world of my own.";

  const divider = document.createElement("div");
  divider.className = "pa-divider";
  divider.append(document.createElement("span"));

  promptEl = document.createElement("p");
  promptEl.className = "pa-prompt";
  promptEl.textContent = "Enter your 4-digit PIN";

  dotsEl = document.createElement("div");
  dotsEl.className = "pa-dots";
  dotsEl.setAttribute("aria-label", "PIN progress");
  for (let i = 0; i < PIN_LEN; i++) {
    const d = document.createElement("span");
    d.className = "pa-dot";
    dotsEl.append(d);
  }

  msgEl = document.createElement("p");
  msgEl.className = "pa-message";
  msgEl.setAttribute("role", "status");
  msgEl.setAttribute("aria-live", "polite");

  const keypad = document.createElement("div");
  keypad.className = "pa-keypad";
  keyButtons = [];

  const keys = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "clear", "0", "back"];
  for (const k of keys) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "pa-key";
    if (k === "clear") {
      btn.classList.add("pa-key-action");
      btn.textContent = "clear";
      btn.setAttribute("aria-label", "Clear PIN");
      btn.addEventListener("click", () => clearDigits());
    } else if (k === "back") {
      btn.classList.add("pa-key-action");
      btn.setAttribute("aria-label", "Backspace");
      btn.append(makeBackspaceIcon());
      btn.addEventListener("click", () => popDigit());
    } else {
      btn.textContent = k;
      btn.setAttribute("aria-label", k);
      btn.addEventListener("click", () => pushDigit(k));
    }
    keyButtons.push(btn);
    keypad.append(btn);
  }

  footEl = document.createElement("p");
  footEl.className = "pa-foot";
  footEl.textContent = "4 digits · type or tap";

  resetBtn = document.createElement("button");
  resetBtn.type = "button";
  resetBtn.className = "pa-reset-link";
  resetBtn.textContent = "start over";
  resetBtn.hidden = true;
  resetBtn.addEventListener("click", () => {
    setupStage = "choose";
    setupFirst = "";
    digits = "";
    setMessage("", "calm");
    updateView();
  });

  cardEl.append(ribbon, lockMarkEl, title, subtitle, divider, promptEl, dotsEl, msgEl, keypad, footEl, resetBtn);
  root.append(backdrop, cardEl);
}

function setState(next) {
  state = next;
  if (root) root.dataset.state = next;
  if (lockMarkEl) {
    lockMarkEl.replaceChildren(makeLockIcon(next === "UNLOCKED"));
  }
}

function setMessage(text, tone = "error") {
  if (!msgEl) return;
  msgEl.textContent = text;
  msgEl.classList.toggle("is-calm", tone === "calm");
  msgEl.classList.toggle("is-ok", tone === "ok");
}

function isRateLimited() {
  return lockedUntil > Date.now();
}

function updateDots() {
  if (!dotsEl) return;
  const nodes = dotsEl.children;
  for (let i = 0; i < nodes.length; i++) {
    nodes[i].classList.toggle("is-filled", i < digits.length);
    nodes[i].classList.toggle("is-active", i === digits.length && !busy && !isRateLimited() && state !== "UNLOCKED");
  }
  dotsEl.setAttribute("aria-label", `${digits.length} of ${PIN_LEN} digits entered`);
}

function updateView() {
  if (!root) return;
  const disabled = busy || isRateLimited() || state === "UNLOCKED";
  for (const b of keyButtons) b.disabled = disabled;

  if (!configured) {
    promptEl.textContent = setupStage === "choose"
      ? "Choose a 4-digit PIN for your diary"
      : "Confirm your 4-digit PIN";
    footEl.textContent = setupStage === "choose"
      ? "stored securely as a salted hash on this server"
      : "enter the same 4 digits again";
    resetBtn.hidden = setupStage !== "confirm";
  } else if (state === "SESSION_EXPIRED") {
    promptEl.textContent = "Your session ended · enter your PIN";
    footEl.textContent = "4 digits · type or tap";
    resetBtn.hidden = true;
  } else {
    promptEl.textContent = "Enter your 4-digit PIN";
    footEl.textContent = "4 digits · type or tap";
    resetBtn.hidden = true;
  }
  updateDots();
}

function triggerShake() {
  if (!cardEl) return;
  cardEl.classList.remove("pa-shake");
  void cardEl.offsetWidth;
  cardEl.classList.add("pa-shake");
}

function startCountdown(untilTs) {
  clearInterval(countdownTimer);
  lockedUntil = Number(untilTs) || 0;
  if (!lockedUntil || lockedUntil <= Date.now()) {
    lockedUntil = 0;
    updateView();
    return;
  }
  const tick = () => {
    const left = Math.ceil((lockedUntil - Date.now()) / 1000);
    if (left <= 0) {
      clearInterval(countdownTimer);
      lockedUntil = 0;
      if (state === "ERROR") setState("LOCKED");
      setMessage("", "calm");
      updateView();
      return;
    }
    setMessage(`Too many attempts. Try again in ${left}s.`, "error");
    updateView();
  };
  tick();
  countdownTimer = setInterval(tick, 500);
}

function scheduleSessionTimers(expiresAt) {
  clearTimeout(expiryTimer);
  clearInterval(heartbeatTimer);
  if (typeof expiresAt === "number" && expiresAt > Date.now()) {
    const delay = Math.min(expiresAt - Date.now() + 250, 2 ** 31 - 1);
    expiryTimer = setTimeout(() => {
      if (state === "UNLOCKED") {
        handleExpired();
      }
    }, delay);
  }
  heartbeatTimer = setInterval(() => {
    if (state === "UNLOCKED") verifySessionHeartbeat();
  }, HEARTBEAT_MS);
}

function clearSessionTimers() {
  clearTimeout(expiryTimer);
  clearInterval(heartbeatTimer);
  expiryTimer = 0;
  heartbeatTimer = 0;
}

function holdModal() {
  if (!modalHeld) {
    modalHeld = true;
    ui.modal++;
  }
}

function releaseModal() {
  if (modalHeld) {
    modalHeld = false;
    ui.modal = Math.max(0, ui.modal - 1);
  }
}

function concealDiary(on) {
  document.body.classList.toggle("pa-locked", Boolean(on));
}

function showOverlay() {
  buildDom();
  holdModal();
  concealDiary(true);
  root.classList.remove("pa-unlocking");
  root.hidden = false;
  requestAnimationFrame(() => {
    root.classList.add("pa-open");
    cardEl?.focus({ preventScroll: true });
  });
  updateView();
}

function fadeOutOverlayOnly() {
  if (!root || root.hidden) return Promise.resolve();
  return new Promise((resolve) => {
    root.classList.remove("pa-open");
    root.classList.add("pa-unlocking");
    setTimeout(() => {
      root.hidden = true;
      root.classList.remove("pa-unlocking");
      resolve();
    }, 380);
  });
}

function finishUnlockAccess() {
  concealDiary(false);
  releaseModal();
}

function pushDigit(d) {
  if (!root || root.hidden || busy || isRateLimited() || state === "UNLOCKED") return;
  if (!/^\d$/.test(d) || digits.length >= PIN_LEN) return;
  if (state === "ERROR") {
    setState("LOCKED");
    setMessage("", "calm");
  }
  digits += d;
  updateView();
  if (digits.length === PIN_LEN) {
    submitPin(digits);
  }
}

function popDigit() {
  if (!root || root.hidden || busy || isRateLimited() || state === "UNLOCKED") return;
  if (!digits.length) return;
  digits = digits.slice(0, -1);
  updateView();
}

function clearDigits() {
  if (!root || root.hidden || busy || isRateLimited() || state === "UNLOCKED") return;
  digits = "";
  if (state === "ERROR") {
    setState("LOCKED");
    setMessage("", "calm");
  }
  updateView();
}

async function submitPin(pin) {
  if (!configured) {
    if (setupStage === "choose") {
      setupFirst = pin;
      setupStage = "confirm";
      digits = "";
      setMessage("", "calm");
      updateView();
      return;
    }
    if (pin !== setupFirst) {
      setState("ERROR");
      setMessage("PINs did not match. Let\u2019s try again.", "error");
      triggerShake();
      setupStage = "choose";
      setupFirst = "";
      setTimeout(() => {
        digits = "";
        updateView();
      }, 260);
      return;
    }
    await callAuthEndpoint("/api/auth/setup", pin, true);
    return;
  }
  await callAuthEndpoint("/api/auth/verify", pin, false);
}

async function callAuthEndpoint(url, pin, isSetup) {
  busy = true;
  setState("VERIFYING");
  setMessage(isSetup ? "Saving your PIN\u2026" : "Checking\u2026", "calm");
  updateView();

  try {
    const res = await fetch(url, {
      method: "POST",
      credentials: "same-origin",
      headers: API_HEADERS,
      body: JSON.stringify({ pin }),
    });
    const data = await res.json().catch(() => ({}));

    if (res.ok && data.ok) {
      configured = true;
      setupStage = "choose";
      setupFirst = "";
      lockedUntil = 0;
      clearInterval(countdownTimer);
      setState("UNLOCKED");
      setMessage("Welcome back.", "ok");
      scheduleSessionTimers(data.expiresAt);
      updateView();
      await new Promise((r) => setTimeout(r, 260));
      await fadeOutOverlayOnly();
      // Keep diary concealed and modal held until the physical opening animation finishes.
      try {
        await callbacks.onUnlock?.();
      } finally {
        finishUnlockAccess();
        busy = false;
      }
      return;
    }

    busy = false;
    digits = "";

    if (res.status === 409 && data.configured === false) {
      configured = false;
      setupStage = "choose";
      setupFirst = "";
      setState("LOCKED");
      setMessage("Please choose a 4-digit PIN first.", "calm");
      updateView();
      return;
    }

    if (res.status === 429 && data.lockedUntil) {
      setState("ERROR");
      triggerShake();
      startCountdown(data.lockedUntil);
      return;
    }

    setState("ERROR");
    const extra = typeof data.remainingAttempts === "number" && data.remainingAttempts > 0 && data.remainingAttempts <= 2
      ? ` (${data.remainingAttempts} left)`
      : "";
    setMessage((data.error || "Incorrect PIN. Please try again.") + extra, "error");
    triggerShake();
    updateView();
  } catch {
    busy = false;
    digits = "";
    setState("ERROR");
    setMessage("Unable to reach the server. Please try again.", "error");
    triggerShake();
    updateView();
  }
}

async function verifySessionHeartbeat() {
  try {
    const res = await fetch("/api/diary/check", {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "X-Requested-With": "BabydollDiary" },
    });
    if (res.ok) {
      const data = await res.json().catch(() => ({}));
      if (data.expiresAt) scheduleSessionTimers(data.expiresAt);
      return true;
    }
    if (res.status === 401) {
      handleExpired();
      return false;
    }
    return false;
  } catch {
    return false;
  }
}

async function handleExpired() {
  await pinAuth.lock("SESSION_EXPIRED");
}

function bindGlobalKeys() {
  if (keyListenerBound) return;
  keyListenerBound = true;

  addEventListener("keydown", (e) => {
    // Manual lock shortcut: Ctrl+Shift+L or Cmd+Shift+L
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === "L" || e.key === "l")) {
      if (state === "UNLOCKED" && !busy && !locking) {
        e.preventDefault();
        e.stopPropagation();
        pinAuth.lock("manual");
      }
      return;
    }

    if (!root || root.hidden) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;

    if (/^\d$/.test(e.key)) {
      e.preventDefault();
      e.stopPropagation();
      pushDigit(e.key);
    } else if (e.key === "Backspace") {
      e.preventDefault();
      e.stopPropagation();
      popDigit();
    } else if (e.key === "Delete" || e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      clearDigits();
    }
  }, true);

  addEventListener("paste", (e) => {
    if (!root || root.hidden || busy || isRateLimited() || state === "UNLOCKED") return;
    const raw = (e.clipboardData?.getData("text/plain") || "").replace(/\D/g, "");
    if (!raw) return;
    e.preventDefault();
    e.stopPropagation();
    const take = raw.slice(0, PIN_LEN - digits.length);
    for (const ch of take) pushDigit(ch);
  }, true);

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && state === "UNLOCKED") {
      verifySessionHeartbeat();
    }
  });
}

export const pinAuth = {
  init(cbs = {}) {
    callbacks = { onUnlock: cbs.onUnlock || null, onLock: cbs.onLock || null };
    buildDom();
    bindGlobalKeys();
  },

  async checkSession() {
    buildDom();
    try {
      const res = await fetch("/api/auth/session", {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "X-Requested-With": "BabydollDiary" },
      });
      const data = await res.json().catch(() => ({}));
      configured = data.configured !== false;
      if (data.lockedUntil && data.lockedUntil > Date.now()) {
        startCountdown(data.lockedUntil);
      }
      if (data.authenticated) {
        setState("UNLOCKED");
        concealDiary(false);
        scheduleSessionTimers(data.expiresAt);
        return true;
      }
      setState(data.expired ? "SESSION_EXPIRED" : "LOCKED");
      concealDiary(true);
      return false;
    } catch {
      setState("LOCKED");
      concealDiary(true);
      return false;
    }
  },

  requireUnlock(opts = {}) {
    buildDom();
    digits = "";
    busy = false;
    setupStage = "choose";
    setupFirst = "";
    if (opts.reason === "SESSION_EXPIRED" || state === "SESSION_EXPIRED") {
      setState("SESSION_EXPIRED");
      setMessage("Your session expired. Please unlock again.", "calm");
    } else if (isRateLimited()) {
      setState("ERROR");
    } else {
      setState("LOCKED");
      setMessage(configured ? "" : "Create a private 4-digit PIN to keep your diary safe.", "calm");
    }
    showOverlay();
  },

  async lock(reason = "manual") {
    if (locking) return;
    locking = true;
    try {
      clearSessionTimers();
      digits = "";
      busy = false;
      setupStage = "choose";
      setupFirst = "";
      const nextState = reason === "SESSION_EXPIRED" ? "SESSION_EXPIRED" : "LOCKED";
      setState(nextState);
      holdModal();
      concealDiary(true);

      const logoutPromise = reason === "SESSION_EXPIRED"
        ? Promise.resolve()
        : fetch("/api/auth/logout", {
            method: "POST",
            credentials: "same-origin",
            headers: API_HEADERS,
          }).catch(() => {});

      // Wait for the existing diary closing animation to finish completely before showing the PIN screen.
      await Promise.all([
        logoutPromise,
        Promise.resolve().then(() => callbacks.onLock?.(reason)),
      ]);

      setMessage(
        reason === "SESSION_EXPIRED" ? "Your session expired. Please unlock again." : "",
        "calm"
      );
      showOverlay();
    } finally {
      locking = false;
    }
  },

  isTransitioning() {
    return locking || busy;
  },

  isUnlocked() {
    return state === "UNLOCKED";
  },

  getState() {
    return state;
  },
};
