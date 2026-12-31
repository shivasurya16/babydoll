// Tracker lock screen with device-local four-digit PIN authentication.
// Preserves the app's parchment notebook design language and strict book open/close sequencing:
//   Open: CLOSED -> OPENING -> PIN SCREEN -> AUTHENTICATED
//   Lock: AUTHENTICATED -> CLOSING -> CLOSED
// Zero backend calls, zero plaintext PIN storage, zero innerHTML.

import { ui } from "./util.js";
import { trackerAuth } from "./auth.js";

const MIN_PIN_LEN = 4;
const MAX_PIN_LEN = 4;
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
let headingEl = null;
let promptEl = null;
let dotsEl = null;
let countEl = null;
let msgEl = null;
let spinnerEl = null;
let keypadEl = null;
let submitBtn = null;
let confirmWrapEl = null;
let footEl = null;
let linksEl = null;
let resetBtn = null;
let cancelBtn = null;
let keyButtons = [];

let state = "LOCKED";        // LOCKED | VERIFYING | UNLOCKED | ERROR | SESSION_EXPIRED
let mode = "unlock";         // unlock | setup | change | remove | migrate | unrecoverable
let step = "enter";          // enter | choose | confirm | current | new | new-confirm | remove-confirm | legacy-pin
let fromSettings = false;
let digits = "";
let tempFirst = "";
let tempCurrent = "";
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
  beforeLock: null,
  prepareSecurityStorage: null,
  clearMemoryCache: null,
  onProtectionStateChange: null,
};

function wipeTempSecrets() {
  digits = "";
  tempFirst = "";
  tempCurrent = "";
}

function buildDom() {
  root = document.getElementById("trackerLock");
  if (!root || root.dataset.tlReady === "1") return;
  root.dataset.tlReady = "1";
  root.setAttribute("role", "dialog");
  root.setAttribute("aria-modal", "true");
  root.setAttribute("aria-label", "Tracker PIN lock");
  root.dataset.state = state;

  const backdrop = document.createElement("div");
  backdrop.className = "tl-backdrop";

  cardEl = document.createElement("div");
  cardEl.className = "tl-card";
  cardEl.tabIndex = -1;

  const ribbon = document.createElement("div");
  ribbon.className = "tl-ribbon";
  ribbon.append(makeRibbonMark());

  lockMarkEl = document.createElement("div");
  lockMarkEl.className = "tl-lock-mark";
  lockMarkEl.append(makeLockIcon(false));

  const title = document.createElement("h1");
  title.className = "tl-title";
  title.textContent = "Tracker";

  const subtitle = document.createElement("p");
  subtitle.className = "tl-subtitle";
  subtitle.textContent = "Private & stored only on this device.";

  const divider = document.createElement("div");
  divider.className = "tl-divider";
  divider.append(document.createElement("span"));

  headingEl = document.createElement("h2");
  headingEl.className = "tl-heading";
  headingEl.hidden = true;

  promptEl = document.createElement("p");
  promptEl.className = "tl-prompt";
  promptEl.textContent = `Enter your ${MIN_PIN_LEN}\u2013${MAX_PIN_LEN} digit PIN`;

  dotsEl = document.createElement("div");
  dotsEl.className = "tl-dots";
  dotsEl.setAttribute("aria-label", "PIN progress");
  for (let i = 0; i < MAX_PIN_LEN; i++) {
    const slot = document.createElement("span");
    slot.className = i < MIN_PIN_LEN ? "tl-dot tl-dot-req" : "tl-dot tl-dot-opt";
    dotsEl.append(slot);
  }

  countEl = document.createElement("p");
  countEl.className = "tl-count";

  const statusRow = document.createElement("div");
  statusRow.className = "tl-status-row";
  spinnerEl = document.createElement("span");
  spinnerEl.className = "tl-spinner";
  spinnerEl.hidden = true;
  msgEl = document.createElement("p");
  msgEl.className = "tl-message";
  msgEl.setAttribute("role", "status");
  msgEl.setAttribute("aria-live", "polite");
  statusRow.append(spinnerEl, msgEl);

  keypadEl = document.createElement("div");
  keypadEl.className = "tl-keypad";
  keyButtons = [];

  const keys = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "clear", "0", "back"];
  for (const k of keys) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "tl-key";
    if (k === "clear") {
      btn.classList.add("tl-key-action");
      btn.textContent = "clear";
      btn.setAttribute("aria-label", "Clear PIN");
      btn.addEventListener("click", () => clearDigits());
    } else if (k === "back") {
      btn.classList.add("tl-key-action");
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

  submitBtn = document.createElement("button");
  submitBtn.type = "button";
  submitBtn.className = "tl-submit";
  submitBtn.textContent = "Unlock Tracker";
  submitBtn.disabled = true;
  submitBtn.addEventListener("click", () => handleSubmit());

  confirmWrapEl = document.createElement("div");
  confirmWrapEl.className = "tl-confirm-wrap";
  confirmWrapEl.hidden = true;

  footEl = document.createElement("p");
  footEl.className = "tl-foot";

  linksEl = document.createElement("div");
  linksEl.className = "tl-links";

  resetBtn = document.createElement("button");
  resetBtn.type = "button";
  resetBtn.className = "tl-link";
  resetBtn.textContent = "start over";
  resetBtn.hidden = true;
  resetBtn.addEventListener("click", () => {
    digits = "";
    tempFirst = "";
    if (mode === "setup") step = "choose";
    else if (mode === "change") step = tempCurrent ? "new" : "current";
    else if (mode === "migrate") step = tempCurrent ? "new" : "legacy-pin";
    setState(fromSettings ? "UNLOCKED" : "LOCKED");
    setMessage("", "calm");
    updateView();
  });

  cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "tl-link";
  cancelBtn.textContent = "cancel";
  cancelBtn.hidden = true;
  cancelBtn.addEventListener("click", () => {
    if (!busy && fromSettings) closeSettingsModal();
  });

  linksEl.append(resetBtn, cancelBtn);
  cardEl.append(
    ribbon,
    lockMarkEl,
    title,
    subtitle,
    divider,
    headingEl,
    promptEl,
    dotsEl,
    countEl,
    statusRow,
    keypadEl,
    submitBtn,
    confirmWrapEl,
    footEl,
    linksEl
  );
  root.append(backdrop, cardEl);
}

function setState(next) {
  state = next;
  if (root) root.dataset.state = next;
  if (lockMarkEl) lockMarkEl.replaceChildren(makeLockIcon(next === "UNLOCKED"));
  if (spinnerEl) spinnerEl.hidden = next !== "VERIFYING";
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
  cardEl.classList.remove("tl-shake");
  void cardEl.offsetWidth;
  cardEl.classList.add("tl-shake");
}

function isLegacyPinStep() {
  return mode === "migrate" && step === "legacy-pin";
}

function requiredMinLen() {
  return isLegacyPinStep() ? 4 : MIN_PIN_LEN;
}

function allowedMaxLen() {
  return isLegacyPinStep() ? 8 : MAX_PIN_LEN;
}

function updateDots() {
  if (!dotsEl) return;
  const max = allowedMaxLen();
  const min = requiredMinLen();
  const nodes = dotsEl.children;
  for (let i = 0; i < nodes.length; i++) {
    nodes[i].hidden = i >= max;
    nodes[i].classList.toggle("tl-dot-req", i < min);
    nodes[i].classList.toggle("tl-dot-opt", i >= min);
    nodes[i].classList.toggle("is-filled", i < digits.length);
    nodes[i].classList.toggle(
      "is-active",
      i === digits.length && !busy && !isRateLimited() && !(mode === "unlock" && state === "UNLOCKED")
    );
  }
  dotsEl.setAttribute("aria-label", `${digits.length} of ${max} digits entered`);

  if (countEl) {
    if (digits.length === 0) {
      countEl.textContent = isLegacyPinStep()
        ? "Enter your previous PIN"
        : `${MIN_PIN_LEN}\u2013${MAX_PIN_LEN} numeric digits`;
    } else if (digits.length < min) {
      countEl.textContent = `${digits.length} digit${digits.length === 1 ? "" : "s"} \u00b7 ${min - digits.length} more needed`;
    } else {
      countEl.textContent = `${digits.length} of ${max} digits \u00b7 ready`;
    }
  }
}

function submitLabel() {
  if (busy) return "Working\u2026";
  if (mode === "setup") return step === "choose" ? "Continue" : "Create PIN";
  if (mode === "change") {
    if (step === "current") return "Verify Current PIN";
    return step === "new" ? "Continue" : "Save New PIN";
  }
  if (mode === "remove") return "Verify Current PIN";
  if (mode === "migrate") {
    if (step === "legacy-pin") return "Continue";
    return step === "new" ? "Continue" : "Migrate & Lock";
  }
  return "Unlock Tracker";
}

function updateView() {
  if (!root) return;
  const hideKeypad =
    mode === "unrecoverable" || (mode === "remove" && step === "remove-confirm");

  dotsEl.hidden = hideKeypad;
  countEl.hidden = hideKeypad;
  keypadEl.hidden = hideKeypad;
  submitBtn.hidden = hideKeypad;
  confirmWrapEl.hidden = !hideKeypad;

  const disabled = busy || isRateLimited() || (mode === "unlock" && state === "UNLOCKED");
  for (const b of keyButtons) b.disabled = disabled;

  const canSubmit = !disabled && digits.length >= requiredMinLen() && digits.length <= allowedMaxLen();
  submitBtn.disabled = !canSubmit;
  submitBtn.textContent = submitLabel();

  headingEl.hidden = true;
  resetBtn.hidden = true;
  cancelBtn.hidden = true;

  if (mode === "setup") {
    headingEl.hidden = false;
    headingEl.textContent = "CREATE YOUR TRACKER PIN";
    if (step === "choose") {
      promptEl.textContent = `Choose a new ${MIN_PIN_LEN}\u2013${MAX_PIN_LEN} digit numeric PIN`;
      footEl.textContent = "Protected locally with AES-256-GCM encryption. Never sent to any server.";
    } else {
      promptEl.textContent = "Confirm your new PIN";
      footEl.textContent = "Enter the exact same numeric PIN again to finish setup.";
      resetBtn.hidden = false;
    }
    if (fromSettings) cancelBtn.hidden = false;
  } else if (mode === "change") {
    headingEl.hidden = false;
    headingEl.textContent = "CHANGE TRACKER PIN";
    if (step === "current") {
      promptEl.textContent = "Enter your current PIN";
      footEl.textContent = "Your Tracker records are safely re-encrypted with a fresh data key.";
    } else if (step === "new") {
      promptEl.textContent = `Choose a new ${MIN_PIN_LEN}\u2013${MAX_PIN_LEN} digit PIN`;
      footEl.textContent = "Your encrypted Tracker records stay completely intact.";
    } else {
      promptEl.textContent = "Confirm your new PIN";
      footEl.textContent = "Re-enter the new PIN to save it.";
      resetBtn.hidden = false;
    }
    cancelBtn.hidden = false;
  } else if (mode === "remove") {
    headingEl.hidden = false;
    headingEl.textContent = "REMOVE TRACKER PIN";
    if (step === "current") {
      promptEl.textContent = "Enter your current PIN";
      footEl.textContent = "All encrypted records will be safely decrypted before protection turns off.";
      cancelBtn.hidden = false;
    } else {
      promptEl.textContent = "Confirm turning off PIN protection";
      footEl.textContent = "You can set a fresh local PIN anytime under \u201cAa\u201d settings.";
    }
  } else if (mode === "migrate") {
    headingEl.hidden = false;
    headingEl.textContent = "UPGRADE TRACKER SECURITY";
    if (step === "legacy-pin") {
      promptEl.textContent = "Enter your previous PIN once to preserve encrypted records";
      footEl.textContent = "Existing encrypted records were kept safe and will be migrated to the new key system.";
    } else if (step === "new") {
      promptEl.textContent = `Create a new ${MIN_PIN_LEN}\u2013${MAX_PIN_LEN} digit Tracker PIN`;
      footEl.textContent = "A fresh device-bound key and AES-256-GCM encryption key will be created.";
    } else {
      promptEl.textContent = "Confirm your new Tracker PIN";
      footEl.textContent = "After verification, all records are re-encrypted and old credentials are removed.";
      resetBtn.hidden = false;
    }
  } else if (mode === "unrecoverable") {
    headingEl.hidden = false;
    headingEl.textContent = "ENCRYPTED RECORDS DETECTED";
    promptEl.textContent = "Previous credential key is missing";
    footEl.textContent = "No records were deleted automatically.";
  } else {
    promptEl.textContent = state === "SESSION_EXPIRED"
      ? "Session paused \u00b7 enter your PIN"
      : `Enter your ${MIN_PIN_LEN}\u2013${MAX_PIN_LEN} digit PIN`;
    footEl.textContent = "Verified locally \u00b7 no PIN is sent to any server";
  }

  updateDots();
}

function renderRemoveConfirm() {
  step = "remove-confirm";
  confirmWrapEl.replaceChildren();

  const box = document.createElement("div");
  box.className = "tl-confirm-box";
  box.textContent = "PIN protection will be turned off for this browser profile. Every existing Tracker record and photo will be decrypted locally first and kept intact.";

  const actions = document.createElement("div");
  actions.className = "tl-actions";

  const removeBtn = document.createElement("button");
  removeBtn.type = "button";
  removeBtn.className = "tl-btn tl-btn-danger";
  removeBtn.textContent = "Remove PIN";
  removeBtn.addEventListener("click", async () => {
    if (busy || !tempCurrent) return;
    const pin = tempCurrent;
    wipeTempSecrets();
    busy = true;
    removeBtn.disabled = true;
    setState("VERIFYING");
    setMessage("Decrypting records safely\u2026", "calm");
    try {
      const res = await trackerAuth.removePin(pin);
      if (!res.ok) {
        setState("ERROR");
        setMessage(res.error || "Could not remove PIN.", "error");
        triggerShake();
        removeBtn.disabled = false;
        return;
      }
      clearAutoLockTimer();
      callbacks.onProtectionStateChange?.(false);
      setState("UNLOCKED");
      setMessage("PIN removed. Your Tracker records are preserved.", "ok");
      await new Promise((r) => setTimeout(r, 600));
      await closeSettingsModal();
    } catch (error) {
      setState("ERROR");
      setMessage(`Could not finish removing the PIN: ${error.message || error}. PIN protection remains active.`, "error");
      removeBtn.disabled = false;
    } finally {
      busy = false;
    }
  });

  const keepBtn = document.createElement("button");
  keepBtn.type = "button";
  keepBtn.className = "tl-btn tl-btn-ghost";
  keepBtn.textContent = "Keep PIN";
  keepBtn.addEventListener("click", () => {
    if (!busy) closeSettingsModal();
  });

  actions.append(removeBtn, keepBtn);
  confirmWrapEl.append(box, actions);
  updateView();
  removeBtn.focus({ preventScroll: true });
}

function renderUnrecoverableNotice(count) {
  confirmWrapEl.replaceChildren();
  const box = document.createElement("div");
  box.className = "tl-confirm-box";
  box.textContent = `Found ${count} previously encrypted record${count === 1 ? "" : "s"}, but no compatible key is available in this browser profile. Without that key, those encrypted records cannot be decrypted. They have been preserved untouched rather than deleted.`;
  confirmWrapEl.append(box);
  updateView();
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
      if (state === "ERROR") setState(trackerAuth.isUnlocked() ? "UNLOCKED" : "LOCKED");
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
  if (!trackerAuth.isConfigured() || !trackerAuth.isUnlocked()) return;
  autoLockTimer = setTimeout(() => {
    if (trackerAuth.isConfigured() && trackerAuth.isUnlocked() && !busy && !locking) {
      trackerLock.lock("SESSION_EXPIRED");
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

function concealContent(on) {
  document.body.classList.toggle("tl-locked", Boolean(on));
}

function showOverlay({ keepVisible = false } = {}) {
  buildDom();
  holdModal();
  if (!keepVisible) concealContent(true);
  root.classList.remove("tl-unlocking");
  root.hidden = false;
  requestAnimationFrame(() => {
    root.classList.add("tl-open");
    cardEl?.focus({ preventScroll: true });
  });
  updateView();
}

function fadeOutOverlayOnly() {
  wipeTempSecrets();
  if (!root || root.hidden) return Promise.resolve();
  return new Promise((resolve) => {
    root.classList.remove("tl-open");
    root.classList.add("tl-unlocking");
    setTimeout(() => {
      root.hidden = true;
      root.classList.remove("tl-unlocking");
      resolve();
    }, 340);
  });
}

function finishUnlockAccess() {
  concealContent(false);
  releaseModal();
}

async function closeSettingsModal() {
  await fadeOutOverlayOnly();
  fromSettings = false;
  if (trackerAuth.isUnlocked()) setState("UNLOCKED");
  releaseModal();
}

function pushDigit(d) {
  if (!root || root.hidden || busy || isRateLimited()) return;
  if (mode === "unlock" && state === "UNLOCKED") return;
  if (mode === "unrecoverable" || (mode === "remove" && step === "remove-confirm")) return;
  if (!/^\d$/.test(d) || digits.length >= allowedMaxLen()) return;
  if (state === "ERROR") {
    setState(fromSettings ? "UNLOCKED" : "LOCKED");
    setMessage("", "calm");
  }
  digits += d;
  updateView();
  if (digits.length === MAX_PIN_LEN && !isLegacyPinStep()) handleSubmit();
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

function handleSubmit() {
  if (!root || root.hidden || busy || isRateLimited()) return;
  if (mode === "unrecoverable" || (mode === "remove" && step === "remove-confirm")) return;
  const min = requiredMinLen();
  if (digits.length < min || digits.length > allowedMaxLen()) {
    setState("ERROR");
    setMessage(`Enter between ${MIN_PIN_LEN} and ${MAX_PIN_LEN} digits.`, "error");
    triggerShake();
    updateView();
    return;
  }
  const entered = digits;
  digits = "";
  submitPin(entered);
}

async function submitPin(pin) {
  try {
  if (mode === "setup") {
    if (step === "choose") {
      tempFirst = pin;
      step = "confirm";
      setMessage("Enter the same PIN once more to confirm.", "calm");
      updateView();
      return;
    }
    if (pin !== tempFirst) {
      setState("ERROR");
      setMessage("PINs did not match. Please try again.", "error");
      triggerShake();
      tempFirst = "";
      step = "choose";
      updateView();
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
        const res = await trackerAuth.verifyCurrentPin(pin, { extractable: false });
        if (!res.ok) {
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
        step = "new";
        setState("UNLOCKED");
        setMessage("Verified. Choose a new PIN.", "calm");
        updateView();
      } finally {
        busy = false;
        updateView();
      }
      return;
    }
    if (step === "new") {
      if (pin === tempCurrent) {
        setState("ERROR");
        setMessage("Please choose a different PIN.", "error");
        triggerShake();
        updateView();
        return;
      }
      tempFirst = pin;
      step = "new-confirm";
      setMessage("Confirm your new PIN.", "calm");
      updateView();
      return;
    }
    if (pin !== tempFirst) {
      setState("ERROR");
      setMessage("New PINs did not match. Please try again.", "error");
      triggerShake();
      tempFirst = "";
      step = "new";
      updateView();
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
      const res = await trackerAuth.verifyCurrentPin(pin, { extractable: false });
      if (!res.ok) {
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
      setState("UNLOCKED");
      setMessage("", "calm");
      renderRemoveConfirm();
    } finally {
      busy = false;
    }
    return;
  }

  if (mode === "migrate") {
    if (step === "legacy-pin") {
      tempCurrent = pin;
      step = "new";
      setMessage(`Now choose a new ${MIN_PIN_LEN}\u2013${MAX_PIN_LEN} digit Tracker PIN.`, "calm");
      updateView();
      return;
    }
    if (step === "new") {
      tempFirst = pin;
      step = "new-confirm";
      setMessage("Confirm your new Tracker PIN.", "calm");
      updateView();
      return;
    }
    if (pin !== tempFirst) {
      setState("ERROR");
      setMessage("New PINs did not match. Please try again.", "error");
      triggerShake();
      tempFirst = "";
      step = "new";
      updateView();
      return;
    }
    await runLegacyMigration(tempCurrent, pin);
    return;
  }

  await runUnlockPin(pin);
  } finally {
    pin = "";
  }
}

async function runSetupPin(pin) {
  busy = true;
  setState("VERIFYING");
  setMessage("Creating a fresh encryption key and securing Tracker\u2026", "calm");
  updateView();

  try {
    await callbacks.prepareSecurityStorage?.();
    const res = await trackerAuth.setupPin(pin);
    wipeTempSecrets();
    if (!res.ok) {
      setState("ERROR");
      setMessage(res.error || "Could not save Tracker PIN.", "error");
      triggerShake();
      step = "choose";
      return;
    }

    await callbacks.onProtectionStateChange?.(true);
    setState("UNLOCKED");
    const cleanupNotice = res.cleanupWarning ? ` ${res.cleanupWarning}` : "";
    setMessage(`${fromSettings ? "Tracker PIN enabled & data encrypted." : "Tracker PIN created. Unlocking\u2026"}${cleanupNotice}`, res.cleanupWarning ? "error" : "ok");
    resetAutoLockTimer();
    updateView();

    await new Promise((r) => setTimeout(r, 420));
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
  } catch (error) {
    wipeTempSecrets();
    setState("ERROR");
    setMessage(`Could not finish setting up your local PIN: ${error.message || error}`, "error");
    triggerShake();
    step = "choose";
  } finally {
    pin = "";
    busy = false;
    updateView();
  }
}

async function runChangePin(currentPin, newPin) {
  busy = true;
  setState("VERIFYING");
  setMessage("Re-encrypting Tracker records\u2026", "calm");
  updateView();

  try {
    const res = await trackerAuth.changePin(currentPin, newPin);
    wipeTempSecrets();
    if (!res.ok) {
      setState("ERROR");
      setMessage(res.error || "Could not change PIN.", "error");
      triggerShake();
      if (res.lockedUntil && res.lockedUntil > Date.now()) startCountdown(res.lockedUntil);
      step = "current";
      return;
    }
    resetAutoLockTimer();
    setState("UNLOCKED");
    setMessage("Tracker PIN updated. Encrypted records preserved.", "ok");
    updateView();
    await new Promise((r) => setTimeout(r, 560));
    await closeSettingsModal();
  } catch (error) {
    wipeTempSecrets();
    setState("ERROR");
    setMessage(`Could not update PIN: ${error.message || error}`, "error");
    triggerShake();
    step = "current";
  } finally {
    currentPin = "";
    newPin = "";
    busy = false;
    updateView();
  }
}

async function runLegacyMigration(legacyPin, newPin) {
  busy = true;
  setState("VERIFYING");
  setMessage("Migrating encrypted records safely\u2026", "calm");
  updateView();

  try {
    await callbacks.prepareSecurityStorage?.();
    const res = await trackerAuth.verifyLegacyPinAndMigrate(legacyPin, newPin);
    wipeTempSecrets();
    if (!res.ok) {
      setState("ERROR");
      triggerShake();
      if (res.lockedUntil && res.lockedUntil > Date.now()) {
        startCountdown(res.lockedUntil);
      } else {
        setMessage(res.error || "Migration failed. Existing records were preserved.", "error");
      }
      step = "legacy-pin";
      return;
    }

    await callbacks.onProtectionStateChange?.(true);
    setState("UNLOCKED");
    setMessage(res.cleanupWarning ? `Security upgraded & records preserved. ${res.cleanupWarning}` : "Security upgraded & records preserved.", res.cleanupWarning ? "error" : "ok");
    resetAutoLockTimer();
    updateView();
    await new Promise((r) => setTimeout(r, 520));
    try {
      await Promise.all([
        fadeOutOverlayOnly(),
        Promise.resolve().then(() => callbacks.onUnlock?.()),
      ]);
    } finally {
      finishUnlockAccess();
    }
  } catch (error) {
    wipeTempSecrets();
    setState("ERROR");
    setMessage(`Migration stopped safely: ${error.message || error}. Previous records remain intact.`, "error");
    triggerShake();
    step = "legacy-pin";
  } finally {
    legacyPin = "";
    newPin = "";
    busy = false;
    updateView();
  }
}

async function runUnlockPin(pin) {
  busy = true;
  setState("VERIFYING");
  setMessage("Verifying & unlocking key\u2026", "calm");
  updateView();

  try {
    const res = await trackerAuth.verifyAndUnlock(pin);
    if (res.ok) {
      lockedUntil = 0;
      clearInterval(countdownTimer);
      setState("UNLOCKED");
      setMessage("Unlocked.", "ok");
      resetAutoLockTimer();
      updateView();
      await new Promise((r) => setTimeout(r, 240));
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
    }
  } catch (error) {
    setState("ERROR");
    setMessage(`Could not verify the PIN: ${error.message || error}`, "error");
    triggerShake();
  } finally {
    pin = "";
    busy = false;
    updateView();
  }
}

function bindGlobalKeys() {
  if (keyListenerBound) return;
  keyListenerBound = true;

  addEventListener("keydown", (e) => {
    // Manual lock shortcut: Ctrl+Shift+L / Cmd+Shift+L
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === "L" || e.key === "l")) {
      if (trackerAuth.isConfigured() && trackerAuth.isUnlocked() && !busy && !locking && (!root || root.hidden)) {
        e.preventDefault();
        e.stopPropagation();
        trackerLock.lock("manual");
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

    if (mode === "unrecoverable" || (mode === "remove" && step === "remove-confirm")) return;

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
    } else if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      handleSubmit();
    }
  }, true);

  addEventListener("paste", (e) => {
    if (!root || root.hidden || busy || isRateLimited()) return;
    if (mode === "unrecoverable" || (mode === "remove" && step === "remove-confirm")) return;
    if (mode === "unlock" && state === "UNLOCKED") return;
    const raw = (e.clipboardData?.getData("text/plain") || "").replace(/\D/g, "");
    if (!raw) return;
    e.preventDefault();
    e.stopPropagation();
    const take = raw.slice(0, allowedMaxLen() - digits.length);
    for (const ch of take) pushDigit(ch);
  }, true);

  for (const evt of ["pointerdown", "keydown"]) {
    addEventListener(evt, () => {
      if (trackerAuth.isConfigured() && trackerAuth.isUnlocked()) {
        resetAutoLockTimer();
      }
    }, { passive: true });
  }
}

export const trackerLock = {
  init(cbs = {}) {
    callbacks = {
      onUnlock: cbs.onUnlock || null,
      onLock: cbs.onLock || null,
      beforeLock: cbs.beforeLock || null,
      prepareSecurityStorage: cbs.prepareSecurityStorage || null,
      clearMemoryCache: cbs.clearMemoryCache || null,
      onProtectionStateChange: cbs.onProtectionStateChange || null,
    };
    buildDom();
    bindGlobalKeys();
  },

  async checkSession() {
    buildDom();
    const st = await trackerAuth.initialize();
    if (st.lockedUntil > Date.now()) lockedUntil = st.lockedUntil;
    if (st.disabled) {
      trackerAuth.unlockUnprotected();
      setState("UNLOCKED");
      concealContent(false);
      return true;
    }
    setState("LOCKED");
    concealContent(true);
    return false;
  },

  isProtected() {
    return trackerAuth.isConfigured();
  },

  needsMigration() {
    return trackerAuth.needsMigration();
  },

  isUnrecoverableLegacy() {
    return trackerAuth.isUnrecoverableLegacy();
  },

  requireUnlock(opts = {}) {
    buildDom();
    wipeTempSecrets();
    fromSettings = false;
    busy = false;
    if (trackerAuth.isUnrecoverableLegacy()) {
      mode = "unrecoverable";
      step = "notice";
      setState("ERROR");
      setMessage("Previous encryption key is missing.", "error");
      showOverlay({ keepVisible: false });
      trackerAuth.getStatus().then((st) => renderUnrecoverableNotice(st.legacyEncryptedCount));
      return;
    }
    if (trackerAuth.needsMigration()) {
      mode = "migrate";
      step = "legacy-pin";
      setState("LOCKED");
      setMessage("Verify your previous PIN once to migrate encrypted data safely.", "calm");
    } else if (!trackerAuth.isConfigured() && !trackerAuth.isDisabled()) {
      mode = "setup";
      step = "choose";
      setState("LOCKED");
      setMessage("Set up a fresh local PIN for Tracker.", "calm");
    } else {
      mode = "unlock";
      step = "enter";
      if (opts.reason === "SESSION_EXPIRED") {
        setState("SESSION_EXPIRED");
        setMessage("Your session paused. Enter your PIN to unlock.", "calm");
      } else if (isRateLimited()) {
        setState("ERROR");
        startCountdown(lockedUntil);
      } else {
        setState("LOCKED");
        setMessage("", "calm");
      }
    }
    showOverlay({ keepVisible: false });
  },

  openSetupFromSettings() {
    if (busy || locking || (root && !root.hidden)) return;
    wipeTempSecrets();
    fromSettings = true;
    mode = "setup";
    step = "choose";
    setState("UNLOCKED");
    setMessage("", "calm");
    showOverlay({ keepVisible: true });
  },

  openChangePin() {
    if (busy || locking || !trackerAuth.isConfigured() || (root && !root.hidden)) return;
    wipeTempSecrets();
    fromSettings = true;
    mode = "change";
    step = "current";
    setState("UNLOCKED");
    setMessage("", "calm");
    if (lockedUntil > Date.now()) startCountdown(lockedUntil);
    showOverlay({ keepVisible: true });
  },

  openRemovePin() {
    if (busy || locking || !trackerAuth.isConfigured() || (root && !root.hidden)) return;
    wipeTempSecrets();
    fromSettings = true;
    mode = "remove";
    step = "current";
    setState("UNLOCKED");
    setMessage("", "calm");
    if (lockedUntil > Date.now()) startCountdown(lockedUntil);
    showOverlay({ keepVisible: true });
  },

  async lock(reason = "manual") {
    if (locking) return;
    locking = true;
    try {
      clearAutoLockTimer();
      wipeTempSecrets();
      busy = false;
      fromSettings = false;

      if (trackerAuth.isConfigured()) {
        try {
          await callbacks.beforeLock?.();
        } catch (error) {
          setState("UNLOCKED");
          setMessage(`Could not secure the current draft; Tracker remains unlocked: ${error.message || error}`, "error");
          return;
        }
        trackerAuth.lock();
        callbacks.clearMemoryCache?.();
        setState(reason === "SESSION_EXPIRED" ? "SESSION_EXPIRED" : "LOCKED");
        concealContent(true);
      }

      holdModal();
      // Dismiss PIN screen before triggering closing animation so CLOSED/CLOSING stay clean.
      await fadeOutOverlayOnly();
      setMessage("", "calm");

      await Promise.resolve().then(() => callbacks.onLock?.(reason));

      if (root) {
        root.hidden = true;
        root.classList.remove("tl-open", "tl-unlocking");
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
    if (!trackerAuth.isConfigured() && trackerAuth.isDisabled()) return true;
    return trackerAuth.isUnlocked();
  },

  getState() {
    return state;
  },
};
