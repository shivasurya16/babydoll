// Device-local 4-digit PIN authentication & management UI for Babydoll diary.
// Uses Web Crypto API (PBKDF2-SHA256 >= 600,000 iterations + AES-256-GCM DEK wrapping)
// and IndexedDB strictly inside this browser profile. Zero backend calls, zero plaintext storage.

import { ui } from "./util.js";
import { localCrypto, PIN_LEN } from "./local-crypto.js";

const AUTO_LOCK_MS = 30 * 60 * 1000;
const SVG_NS = "http://www.w3.org/2000/svg";

function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

function makeLockIcon(open = false) {
  const svg = svgEl("svg", {
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": "1.75",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": "true",
  });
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
  const svg = svgEl("svg", {
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": "1.6",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": "true",
  });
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
let keypadEl = null;
let confirmWrapEl = null;
let footEl = null;
let linksEl = null;
let resetBtn = null;
let skipBtn = null;
let cancelBtn = null;
let keyButtons = [];

let state = "LOCKED";       // LOCKED | VERIFYING | UNLOCKED | ERROR | SESSION_EXPIRED
let mode = "unlock";        // unlock | setup | change | remove
let step = "enter";         // enter | choose | confirm | current | new | new-confirm | remove-confirm
let fromSettings = false;   // true when opened from "Aa" while diary is already unlocked
let digits = "";
let tempFirst = "";         // Brief in-memory value for choose -> confirm step only
let tempCurrent = "";       // Brief in-memory verified current PIN for change/remove flow only
let busy = false;
let locking = false;
let modalHeld = false;
let lockedUntil = 0;
let countdownTimer = 0;
let autoLockTimer = 0;
let keyListenerBound = false;

let callbacks = {
  onUnlock: null,
  onLock: null,
  migrateEncryptAll: null,
  migrateDecryptAll: null,
  clearMemoryCache: null,
  onPasswordStateChange: null,
};

function wipeTempSecrets() {
  digits = "";
  tempFirst = "";
  tempCurrent = "";
}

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

  keypadEl = document.createElement("div");
  keypadEl.className = "pa-keypad";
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
    keypadEl.append(btn);
  }

  confirmWrapEl = document.createElement("div");
  confirmWrapEl.className = "pa-confirm-wrap";
  confirmWrapEl.hidden = true;

  footEl = document.createElement("p");
  footEl.className = "pa-foot";

  linksEl = document.createElement("div");
  linksEl.className = "pa-links";

  resetBtn = document.createElement("button");
  resetBtn.type = "button";
  resetBtn.className = "pa-reset-link";
  resetBtn.textContent = "start over";
  resetBtn.hidden = true;
  resetBtn.addEventListener("click", () => {
    digits = "";
    tempFirst = "";
    if (mode === "setup") step = "choose";
    else if (mode === "change") step = tempCurrent ? "new" : "current";
    setState(fromSettings ? "UNLOCKED" : "LOCKED");
    setMessage("", "calm");
    updateView();
  });

  skipBtn = document.createElement("button");
  skipBtn.type = "button";
  skipBtn.className = "pa-reset-link";
  skipBtn.textContent = "continue without a PIN";
  skipBtn.hidden = true;
  skipBtn.addEventListener("click", async () => {
    if (busy) return;
    busy = true;
    try {
      wipeTempSecrets();
      await localCrypto.disableOnFirstRun();
      callbacks.onPasswordStateChange?.(false);
      setState("UNLOCKED");
      await fadeOutOverlayOnly();
      try {
        await callbacks.onUnlock?.();
      } finally {
        finishUnlockAccess();
      }
    } finally {
      busy = false;
    }
  });

  cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "pa-reset-link";
  cancelBtn.textContent = "cancel";
  cancelBtn.hidden = true;
  cancelBtn.addEventListener("click", () => {
    if (!busy && fromSettings) closeSettingsModal();
  });

  linksEl.append(resetBtn, skipBtn, cancelBtn);
  cardEl.append(ribbon, lockMarkEl, title, subtitle, divider, promptEl, dotsEl, msgEl, keypadEl, confirmWrapEl, footEl, linksEl);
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

function triggerShake() {
  if (!cardEl) return;
  cardEl.classList.remove("pa-shake");
  void cardEl.offsetWidth;
  cardEl.classList.add("pa-shake");
}

function updateDots() {
  if (!dotsEl) return;
  const nodes = dotsEl.children;
  for (let i = 0; i < nodes.length; i++) {
    nodes[i].classList.toggle("is-filled", i < digits.length);
    nodes[i].classList.toggle("is-active", i === digits.length && !busy && !isRateLimited() && !(mode === "unlock" && state === "UNLOCKED"));
  }
  dotsEl.setAttribute("aria-label", `${digits.length} of ${PIN_LEN} digits entered`);
}

function updateView() {
  if (!root) return;
  const isRemoveConfirm = mode === "remove" && step === "remove-confirm";
  dotsEl.hidden = isRemoveConfirm;
  keypadEl.hidden = isRemoveConfirm;
  confirmWrapEl.hidden = !isRemoveConfirm;

  const disabled = busy || isRateLimited() || (mode === "unlock" && state === "UNLOCKED");
  for (const b of keyButtons) b.disabled = disabled;

  resetBtn.hidden = true;
  skipBtn.hidden = true;
  cancelBtn.hidden = true;

  if (mode === "setup") {
    if (step === "choose") {
      promptEl.textContent = "Create a 4-digit PIN for your diary";
      footEl.textContent = "Stored only in this browser profile. Separate profiles each keep their own PIN.";
      if (!fromSettings) skipBtn.hidden = false;
    } else {
      promptEl.textContent = "Confirm your 4-digit PIN";
      footEl.textContent = "enter the same 4 digits again";
      resetBtn.hidden = false;
    }
    if (fromSettings) cancelBtn.hidden = false;
  } else if (mode === "change") {
    if (step === "current") {
      promptEl.textContent = "Enter your current PIN";
      footEl.textContent = "verify locally before choosing a new PIN";
    } else if (step === "new") {
      promptEl.textContent = "Choose a new 4-digit PIN";
      footEl.textContent = "a fresh salt will be generated · entries stay intact";
    } else {
      promptEl.textContent = "Confirm your new 4-digit PIN";
      footEl.textContent = "enter the same 4 digits again";
      resetBtn.hidden = false;
    }
    cancelBtn.hidden = false;
  } else if (mode === "remove") {
    if (step === "current") {
      promptEl.textContent = "Enter your current PIN";
      footEl.textContent = "verify your PIN before turning protection off";
      cancelBtn.hidden = false;
    } else {
      promptEl.textContent = "Remove PIN protection?";
      footEl.textContent = "You can set a new local PIN anytime under \u201cAa\u201d settings.";
    }
  } else {
    promptEl.textContent = state === "SESSION_EXPIRED"
      ? "Session paused · enter your PIN"
      : "Enter your 4-digit PIN";
    footEl.textContent = "4 digits · verified locally on this device · never sent to any server";
  }

  updateDots();
}

function renderRemoveConfirm() {
  step = "remove-confirm";
  confirmWrapEl.replaceChildren();

  const box = document.createElement("div");
  box.className = "pa-confirm-box";
  box.textContent = "PIN protection will be turned off on this browser profile. All existing diary entries, photos, and settings will stay intact and be decrypted locally.";

  const actions = document.createElement("div");
  actions.className = "pa-actions";

  const removeBtn = document.createElement("button");
  removeBtn.type = "button";
  removeBtn.className = "pa-btn pa-btn-danger";
  removeBtn.textContent = "remove PIN";
  removeBtn.addEventListener("click", async () => {
    if (busy || !tempCurrent) return;
    const pin = tempCurrent;
    wipeTempSecrets();
    busy = true;
    removeBtn.disabled = true;
    setMessage("Decrypting entries safely\u2026", "calm");
    try {
      const res = await localCrypto.removePin(pin, callbacks.migrateDecryptAll);
      if (!res.ok) {
        setMessage(res.error || "Could not remove PIN.", "error");
        triggerShake();
        removeBtn.disabled = false;
        return;
      }
      clearAutoLockTimer();
      callbacks.onPasswordStateChange?.(false);
      setMessage("PIN removed. Your diary entries are preserved.", "ok");
      await new Promise((r) => setTimeout(r, 600));
      await closeSettingsModal();
    } catch {
      setMessage("Could not finish decrypting entries. PIN was kept active.", "error");
      removeBtn.disabled = false;
    } finally {
      busy = false;
    }
  });

  const keepBtn = document.createElement("button");
  keepBtn.type = "button";
  keepBtn.className = "pa-btn pa-btn-ghost";
  keepBtn.textContent = "keep PIN";
  keepBtn.addEventListener("click", () => {
    if (!busy) closeSettingsModal();
  });

  actions.append(removeBtn, keepBtn);
  confirmWrapEl.append(box, actions);
  updateView();
  removeBtn.focus({ preventScroll: true });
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
      if (state === "ERROR") setState(localCrypto.isUnlocked() ? "UNLOCKED" : "LOCKED");
      setMessage("", "calm");
      updateView();
      return;
    }
    setMessage(`Too many attempts. Try again in ${left}s.`, "error");
    updateView();
  };
  tick();
  countdownTimer = setInterval(tick, 400);
}

function resetAutoLockTimer() {
  clearTimeout(autoLockTimer);
  autoLockTimer = 0;
  if (!localCrypto.isConfigured() || !localCrypto.isUnlocked()) return;
  autoLockTimer = setTimeout(() => {
    if (localCrypto.isConfigured() && localCrypto.isUnlocked() && !busy && !locking) {
      pinAuth.lock("SESSION_EXPIRED");
    }
  }, AUTO_LOCK_MS);
}

function clearAutoLockTimer() {
  clearTimeout(autoLockTimer);
  autoLockTimer = 0;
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

function showOverlay({ keepDiaryVisible = false } = {}) {
  buildDom();
  holdModal();
  if (!keepDiaryVisible) concealDiary(true);
  root.classList.remove("pa-unlocking");
  root.hidden = false;
  requestAnimationFrame(() => {
    root.classList.add("pa-open");
    cardEl?.focus({ preventScroll: true });
  });
  updateView();
}

function fadeOutOverlayOnly() {
  wipeTempSecrets();
  if (!root || root.hidden) return Promise.resolve();
  return new Promise((resolve) => {
    root.classList.remove("pa-open");
    root.classList.add("pa-unlocking");
    setTimeout(() => {
      root.hidden = true;
      root.classList.remove("pa-unlocking");
      resolve();
    }, 340);
  });
}

function finishUnlockAccess() {
  concealDiary(false);
  releaseModal();
}

async function closeSettingsModal() {
  await fadeOutOverlayOnly();
  fromSettings = false;
  if (localCrypto.isUnlocked()) setState("UNLOCKED");
  releaseModal();
}

function pushDigit(d) {
  if (!root || root.hidden || busy || isRateLimited()) return;
  if (mode === "unlock" && state === "UNLOCKED") return;
  if (mode === "remove" && step === "remove-confirm") return;
  if (!/^\d$/.test(d) || digits.length >= PIN_LEN) return;
  if (state === "ERROR") {
    setState(fromSettings ? "UNLOCKED" : "LOCKED");
    setMessage("", "calm");
  }
  digits += d;
  updateView();
  if (digits.length === PIN_LEN) {
    const entered = digits;
    submitPin(entered);
  }
}

function popDigit() {
  if (!root || root.hidden || busy || isRateLimited()) return;
  if (!digits.length) return;
  digits = digits.slice(0, -1);
  updateView();
}

function clearDigits() {
  if (!root || root.hidden || busy || isRateLimited()) return;
  digits = "";
  if (state === "ERROR") {
    setState(fromSettings ? "UNLOCKED" : "LOCKED");
    setMessage("", "calm");
  }
  updateView();
}

async function submitPin(pin) {
  if (mode === "setup") {
    if (step === "choose") {
      tempFirst = pin;
      digits = "";
      step = "confirm";
      setMessage("", "calm");
      updateView();
      return;
    }
    if (pin !== tempFirst) {
      setState("ERROR");
      setMessage("PINs did not match. Let\u2019s try again.", "error");
      triggerShake();
      tempFirst = "";
      step = "choose";
      setTimeout(() => { digits = ""; updateView(); }, 240);
      return;
    }
    await runSetupPin(pin);
    return;
  }

  if (mode === "change") {
    if (step === "current") {
      busy = true;
      setState("VERIFYING");
      setMessage("Checking current PIN\u2026", "calm");
      updateView();
      try {
        const res = await localCrypto.verifyCurrentPassword(pin, { extractable: false });
        if (!res.ok) {
          digits = "";
          setState("ERROR");
          triggerShake();
          if (res.lockedUntil && res.lockedUntil > Date.now()) startCountdown(res.lockedUntil);
          else {
            const extra = typeof res.remainingAttempts === "number" && res.remainingAttempts > 0 && res.remainingAttempts <= 2
              ? ` (${res.remainingAttempts} left)` : "";
            setMessage((res.error || "Current PIN is incorrect.") + extra, "error");
            updateView();
          }
          return;
        }
        tempCurrent = pin;
        digits = "";
        step = "new";
        setState("UNLOCKED");
        setMessage("", "calm");
        updateView();
      } finally {
        busy = false;
      }
      return;
    }
    if (step === "new") {
      if (pin === tempCurrent) {
        setState("ERROR");
        setMessage("Please choose a different PIN.", "error");
        triggerShake();
        setTimeout(() => { digits = ""; setState("UNLOCKED"); updateView(); }, 260);
        return;
      }
      tempFirst = pin;
      digits = "";
      step = "new-confirm";
      setMessage("", "calm");
      updateView();
      return;
    }
    if (pin !== tempFirst) {
      setState("ERROR");
      setMessage("New PINs did not match. Let\u2019s try again.", "error");
      triggerShake();
      tempFirst = "";
      step = "new";
      setTimeout(() => { digits = ""; setState("UNLOCKED"); updateView(); }, 240);
      return;
    }
    await runChangePin(tempCurrent, pin);
    return;
  }

  if (mode === "remove") {
    busy = true;
    setState("VERIFYING");
    setMessage("Checking current PIN\u2026", "calm");
    updateView();
    try {
      const res = await localCrypto.verifyCurrentPassword(pin, { extractable: false });
      if (!res.ok) {
        digits = "";
        setState("ERROR");
        triggerShake();
        if (res.lockedUntil && res.lockedUntil > Date.now()) startCountdown(res.lockedUntil);
        else {
          const extra = typeof res.remainingAttempts === "number" && res.remainingAttempts > 0 && res.remainingAttempts <= 2
            ? ` (${res.remainingAttempts} left)` : "";
          setMessage((res.error || "Current PIN is incorrect.") + extra, "error");
          updateView();
        }
        return;
      }
      tempCurrent = pin;
      digits = "";
      setState("UNLOCKED");
      setMessage("", "calm");
      renderRemoveConfirm();
    } finally {
      busy = false;
    }
    return;
  }

  await runUnlockPin(pin);
}

async function runSetupPin(pin) {
  busy = true;
  setState("VERIFYING");
  setMessage("Saving your PIN locally\u2026", "calm");
  updateView();

  try {
    const res = await localCrypto.setupPin(pin);
    wipeTempSecrets();
    if (!res.ok) {
      setState("ERROR");
      setMessage(res.error || "Could not save PIN.", "error");
      triggerShake();
      step = "choose";
      updateView();
      return;
    }

    await callbacks.migrateEncryptAll?.();
    callbacks.onPasswordStateChange?.(true);
    setState("UNLOCKED");
    setMessage(fromSettings ? "PIN enabled & diary encrypted." : "PIN saved locally.", "ok");
    resetAutoLockTimer();
    updateView();

    await new Promise((r) => setTimeout(r, 320));
    if (fromSettings) {
      await closeSettingsModal();
    } else {
      try {
        await Promise.all([
          fadeOutOverlayOnly(),
          Promise.resolve().then(() => callbacks.onUnlock?.()),
        ]);
      } finally {
        finishUnlockAccess();
      }
    }
  } catch {
    wipeTempSecrets();
    setState("ERROR");
    setMessage("Could not save your local PIN.", "error");
    triggerShake();
    step = "choose";
    updateView();
  } finally {
    busy = false;
  }
}

async function runChangePin(currentPin, newPin) {
  busy = true;
  setState("VERIFYING");
  setMessage("Updating your PIN\u2026", "calm");
  updateView();

  try {
    const res = await localCrypto.changePin(currentPin, newPin);
    wipeTempSecrets();
    if (!res.ok) {
      setState("ERROR");
      setMessage(res.error || "Could not update PIN.", "error");
      triggerShake();
      step = "current";
      updateView();
      return;
    }
    resetAutoLockTimer();
    setState("UNLOCKED");
    setMessage("PIN updated. Your diary entries are preserved.", "ok");
    updateView();
    await new Promise((r) => setTimeout(r, 560));
    await closeSettingsModal();
  } catch {
    wipeTempSecrets();
    setState("ERROR");
    setMessage("Could not update PIN on this device.", "error");
    triggerShake();
    step = "current";
    updateView();
  } finally {
    busy = false;
  }
}

async function runUnlockPin(pin) {
  busy = true;
  setState("VERIFYING");
  setMessage("Checking\u2026", "calm");
  updateView();

  try {
    const res = await localCrypto.verifyAndUnlock(pin);
    digits = "";
    if (res.ok) {
      lockedUntil = 0;
      clearInterval(countdownTimer);
      setState("UNLOCKED");
      setMessage("Welcome back.", "ok");
      resetAutoLockTimer();
      updateView();
      await new Promise((r) => setTimeout(r, 220));
      try {
        await Promise.all([
          fadeOutOverlayOnly(),
          Promise.resolve().then(() => callbacks.onUnlock?.()),
        ]);
      } finally {
        finishUnlockAccess();
      }
      return;
    }

    setState("ERROR");
    triggerShake();
    if (res.lockedUntil && res.lockedUntil > Date.now()) {
      startCountdown(res.lockedUntil);
    } else {
      const extra = typeof res.remainingAttempts === "number" && res.remainingAttempts > 0 && res.remainingAttempts <= 2
        ? ` (${res.remainingAttempts} left)` : "";
      setMessage((res.error || "Incorrect PIN. Please try again.") + extra, "error");
      updateView();
    }
  } catch {
    digits = "";
    setState("ERROR");
    setMessage("Could not verify PIN on this device.", "error");
    triggerShake();
    updateView();
  } finally {
    busy = false;
  }
}

function bindGlobalKeys() {
  if (keyListenerBound) return;
  keyListenerBound = true;

  addEventListener("keydown", (e) => {
    // Manual lock shortcut: Ctrl+Shift+L or Cmd+Shift+L (when protected and unlocked)
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === "L" || e.key === "l")) {
      if (localCrypto.isConfigured() && localCrypto.isUnlocked() && !busy && !locking && (!root || root.hidden)) {
        e.preventDefault();
        e.stopPropagation();
        pinAuth.lock("manual");
      }
      return;
    }

    if (!root || root.hidden) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;

    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (fromSettings && !busy) closeSettingsModal();
      else clearDigits();
      return;
    }

    if (mode === "remove" && step === "remove-confirm") return;

    if (/^\d$/.test(e.key)) {
      e.preventDefault();
      e.stopPropagation();
      pushDigit(e.key);
    } else if (e.key === "Backspace") {
      e.preventDefault();
      e.stopPropagation();
      popDigit();
    } else if (e.key === "Delete") {
      e.preventDefault();
      e.stopPropagation();
      clearDigits();
    }
  }, true);

  addEventListener("paste", (e) => {
    if (!root || root.hidden || busy || isRateLimited()) return;
    if (mode === "remove" && step === "remove-confirm") return;
    if (mode === "unlock" && state === "UNLOCKED") return;
    const raw = (e.clipboardData?.getData("text/plain") || "").replace(/\D/g, "");
    if (!raw) return;
    e.preventDefault();
    e.stopPropagation();
    const take = raw.slice(0, PIN_LEN - digits.length);
    for (const ch of take) pushDigit(ch);
  }, true);

  // Refresh idle auto-lock timer on user activity while unlocked
  for (const evt of ["pointerdown", "keydown"]) {
    addEventListener(evt, () => {
      if (localCrypto.isConfigured() && localCrypto.isUnlocked()) {
        resetAutoLockTimer();
      }
    }, { passive: true });
  }
}

export const pinAuth = {
  init(cbs = {}) {
    callbacks = {
      onUnlock: cbs.onUnlock || null,
      onLock: cbs.onLock || null,
      migrateEncryptAll: cbs.migrateEncryptAll || null,
      migrateDecryptAll: cbs.migrateDecryptAll || null,
      clearMemoryCache: cbs.clearMemoryCache || null,
      onPasswordStateChange: cbs.onPasswordStateChange || null,
    };
    buildDom();
    bindGlobalKeys();
  },

  async checkSession() {
    buildDom();
    const st = await localCrypto.getStatus();
    if (st.lockedUntil > Date.now()) {
      lockedUntil = st.lockedUntil;
    }
    if (st.protectionDisabled) {
      localCrypto.unlockUnprotected();
      setState("UNLOCKED");
      concealDiary(false);
      return true;
    }
    setState("LOCKED");
    concealDiary(true);
    return false;
  },

  isProtected() {
    return localCrypto.isConfigured();
  },

  needsSetup() {
    return !localCrypto.isConfigured() && !localCrypto.isDisabled();
  },

  requireUnlock(opts = {}) {
    buildDom();
    wipeTempSecrets();
    fromSettings = false;
    busy = false;
    if (!localCrypto.isConfigured() && !localCrypto.isDisabled()) {
      mode = "setup";
      step = "choose";
      setState("LOCKED");
      setMessage("Create a private 4-digit PIN to keep your diary safe.", "calm");
    } else {
      mode = "unlock";
      step = "enter";
      if (opts.reason === "SESSION_EXPIRED") {
        setState("SESSION_EXPIRED");
        setMessage("Your session paused. Please enter your PIN.", "calm");
      } else if (isRateLimited()) {
        setState("ERROR");
        startCountdown(lockedUntil);
      } else {
        setState("LOCKED");
        setMessage("", "calm");
      }
    }
    showOverlay({ keepDiaryVisible: false });
  },

  openSetupFromSettings() {
    if (busy || locking || (root && !root.hidden)) return;
    wipeTempSecrets();
    fromSettings = true;
    mode = "setup";
    step = "choose";
    setState("UNLOCKED");
    setMessage("", "calm");
    showOverlay({ keepDiaryVisible: true });
  },

  openChangePassword() {
    if (busy || locking || !localCrypto.isConfigured() || (root && !root.hidden)) return;
    wipeTempSecrets();
    fromSettings = true;
    mode = "change";
    step = "current";
    setState("UNLOCKED");
    setMessage("", "calm");
    if (lockedUntil > Date.now()) startCountdown(lockedUntil);
    showOverlay({ keepDiaryVisible: true });
  },

  openRemovePassword() {
    if (busy || locking || !localCrypto.isConfigured() || (root && !root.hidden)) return;
    wipeTempSecrets();
    fromSettings = true;
    mode = "remove";
    step = "current";
    setState("UNLOCKED");
    setMessage("", "calm");
    if (lockedUntil > Date.now()) startCountdown(lockedUntil);
    showOverlay({ keepDiaryVisible: true });
  },

  async lock(reason = "manual") {
    if (locking) return;
    locking = true;
    try {
      clearAutoLockTimer();
      wipeTempSecrets();
      busy = false;
      fromSettings = false;

      if (localCrypto.isConfigured()) {
        localCrypto.lock();
        callbacks.clearMemoryCache?.();
        setState(reason === "SESSION_EXPIRED" ? "SESSION_EXPIRED" : "LOCKED");
        concealDiary(true);
      }

      holdModal();
      // First dismiss the PIN screen (if visible) before triggering the closing animation.
      await fadeOutOverlayOnly();
      setMessage("", "calm");

      await Promise.resolve().then(() => callbacks.onLock?.(reason));

      // Keep the closed book completely clean with no overlay visible.
      if (root) {
        root.hidden = true;
        root.classList.remove("pa-open", "pa-unlocking");
      }
      releaseModal();
    } finally {
      locking = false;
    }
  },

  isTransitioning() {
    return locking || busy;
  },

  isUnlocked() {
    if (!localCrypto.isConfigured() && localCrypto.isDisabled()) return true;
    return localCrypto.isUnlocked();
  },

  getState() {
    return state;
  },
};
