import {
  isPinConfigured,
  inspectSession,
  checkRateLimit,
  setNoStore,
} from "../../lib/pin-core.js";

export default function handler(req, res) {
  setNoStore(res);
  if (req.method !== "GET") {
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }
  const sess = inspectSession(req);
  const rl = checkRateLimit(req);
  const state = sess.authenticated ? "UNLOCKED" : (sess.expired ? "SESSION_EXPIRED" : "LOCKED");
  return res.status(200).json({
    configured: isPinConfigured(),
    authenticated: sess.authenticated,
    expired: sess.expired,
    state,
    expiresAt: sess.expiresAt,
    remainingAttempts: rl.remainingAttempts,
    lockedUntil: rl.lockedUntil,
  });
}
