import {
  claimInitialPin,
  checkRateLimit,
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

  const rl = checkRateLimit(req);
  if (!rl.allowed) {
    return res.status(429).json({
      ok: false,
      state: "ERROR",
      error: "Too many attempts. Please wait a moment.",
      retryAfter: rl.retryAfter,
      lockedUntil: rl.lockedUntil,
    });
  }

  const body = await readJsonBody(req);
  const pin = typeof body?.pin === "string" ? body.pin.trim() : "";
  const result = await claimInitialPin(pin);
  if (!result.ok) {
    if (result.reason === "already_configured") {
      return res.status(409).json({ ok: false, error: "PIN is already configured." });
    }
    return res.status(400).json({ ok: false, error: "Please enter a 4-digit PIN." });
  }

  clearFailedAttempts(req);
  const sess = createSession(req, res);
  return res.status(200).json({ ok: true, state: "UNLOCKED", expiresAt: sess.expiresAt });
}
