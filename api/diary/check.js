import { inspectSession, setNoStore } from "../../lib/pin-core.js";

export default function handler(req, res) {
  setNoStore(res);
  if (req.method !== "GET") return res.status(405).json({ ok: false, error: "Method not allowed" });
  const sess = inspectSession(req);
  if (!sess.authenticated) {
    return res.status(401).json({
      ok: false,
      state: sess.expired ? "SESSION_EXPIRED" : "LOCKED",
      error: sess.expired ? "Session expired." : "Diary is locked.",
    });
  }
  return res.status(200).json({ ok: true, state: "UNLOCKED", expiresAt: sess.expiresAt });
}
