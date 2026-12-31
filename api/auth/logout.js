import { destroySession, verifyRequestOrigin, setNoStore } from "../../lib/pin-core.js";

export default function handler(req, res) {
  setNoStore(res);
  if (req.method !== "POST") return res.status(405).json({ ok: false, error: "Method not allowed" });
  if (!verifyRequestOrigin(req)) return res.status(403).json({ ok: false, error: "Forbidden request origin" });
  destroySession(req, res);
  return res.status(200).json({ ok: true, state: "LOCKED" });
}
