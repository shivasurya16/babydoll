import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sessionHandler from "./api/auth/session.js";
import setupHandler from "./api/auth/setup.js";
import verifyHandler from "./api/auth/verify.js";
import logoutHandler from "./api/auth/logout.js";
import diaryCheckHandler from "./api/diary/check.js";
import { inspectSession, setNoStore } from "./lib/pin-core.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = "0.0.0.0";

app.set("trust proxy", 1);
app.disable("x-powered-by");

// Baseline security headers
app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "same-origin");
  next();
});

app.use(express.json({ limit: "8kb" }));

// Auth & session routes (shared handlers with Vercel /api/)
app.all("/api/auth/session", (req, res) => sessionHandler(req, res));
app.all("/api/auth/setup", (req, res) => setupHandler(req, res));
app.all("/api/auth/verify", (req, res) => verifyHandler(req, res));
app.all("/api/auth/logout", (req, res) => logoutHandler(req, res));

// Protected diary API gate
app.all("/api/diary/check", (req, res) => diaryCheckHandler(req, res));
app.use("/api/diary", (req, res) => {
  setNoStore(res);
  const sess = inspectSession(req);
  if (!sess.authenticated) {
    return res.status(401).json({
      ok: false,
      state: sess.expired ? "SESSION_EXPIRED" : "LOCKED",
      error: sess.expired ? "Session expired." : "Diary is locked.",
    });
  }
  return res.status(404).json({ ok: false, error: "Not found" });
});

// Unknown API paths return JSON 404
app.use("/api", (_req, res) => {
  setNoStore(res);
  return res.status(404).json({ ok: false, error: "Not found" });
});

const staticOpts = { dotfiles: "ignore", fallthrough: true };

// Static shell assets required so the opening animation plays cleanly on load
app.use("/art", express.static(path.join(__dirname, "art"), staticOpts));
app.use("/css", express.static(path.join(__dirname, "css"), staticOpts));
app.use("/js", express.static(path.join(__dirname, "js"), staticOpts));

app.get(["/", "/index.html"], (_req, res) => {
  setNoStore(res);
  res.sendFile(path.join(__dirname, "index.html"));
});

// Route direct navigation paths (e.g. /diary) back to shell so auth gate runs
app.get(/^\/(?!art\/|css\/|js\/|api\/)[^.]*$/, (_req, res) => {
  setNoStore(res);
  res.sendFile(path.join(__dirname, "index.html"));
});

app.use((err, _req, res, next) => {
  if (err?.type === "entity.parse.failed" || err?.status === 400) {
    setNoStore(res);
    return res.status(400).json({ ok: false, error: "Invalid request body." });
  }
  return next(err);
});

app.listen(PORT, HOST, () => {
  console.log(`Babydoll diary server listening on http://${HOST}:${PORT}`);
});
