import {
  isPinConfigured,
  verifyPin,
  checkRateLimit,
  recordFailedAttempt,
  clearFailedAttempts,
  createSession,
  verifyRequestOrigin,
  setNoStore,
} from "../../lib/pin-core.js";

async function readJsonBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (c) => { raw += c; if (raw.length > 8192) req.destroy(); });
    req.on("end", () => { try { resolve(JSON.parse(raw || "{}")); } catch { resolve({}); } });
    req.on("error", () => resolve({}));
  });
}

export default async function handler(req, res) {
  setNoStore(res);
  if (req.method !== "POST") return res.status(405).json({ ok: false, error: "Method not allowed" });
  if (!verifyRequestOrigin(req)) return res.status(403).json({ ok: false, error: "Forbidden request origin" });

  if (!isPinConfigured()) {
    return res.status(409).json({ ok: false, configured: false, state: "LOCKED", error: "Please create your 4-digit PIN first." });
  }

  const rl = checkRateLimit(req);
  if (!rl.allowed) {
    return res.status(429).json({
      ok: false,
      state: "ERROR",
      error: "Too many incorrect attempts. Please wait a moment.",
      retryAfter: rl.retryAfter,
      lockedUntil: rl.lockedUntil,
      remainingAttempts: 0,
    });
  }

  const body = await readJsonBody(req);
  const pin = typeof body?.pin === "string" ? body.pin.trim() : "";
  const valid = await verifyPin(pin);

  if (!valid) {
    const info = recordFailedAttempt(req);
    return res.status(info.lockedUntil ? 429 : 401).json({
      ok: false,
      state: "ERROR",
      error: info.lockedUntil
        ? "Too many incorrect attempts. Please wait a moment."
        : "Incorrect PIN. Please try again.",
      remainingAttempts: info.remainingAttempts,
      lockedUntil: info.lockedUntil,
      retryAfter: info.retryAfter,
    });
  }

  clearFailedAttempts(req);
  const sess = createSession(req, res);
  return res.status(200).json({ ok: true, state: "UNLOCKED", expiresAt: sess.expiresAt });
}
