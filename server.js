import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { legacyAuthGone, unauthorizedDiary } from "./lib/auth.js";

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

function setNoStore(res) {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
}

// All authentication and diary data encryption are strictly local to the user's browser.
// This server never accepts, checks, stores, or synchronizes passwords or diary entries.
app.all("/api/auth/verify", legacyAuthGone);
app.all("/api/auth/setup", legacyAuthGone);
app.all("/api/diary", unauthorizedDiary);
app.use("/api", (_req, res) => {
  setNoStore(res);
  return res.status(404).json({ ok: false, error: "Not found" });
});

const staticOpts = { dotfiles: "ignore", fallthrough: true };

app.use("/art", express.static(path.join(__dirname, "art"), staticOpts));
app.use("/css", express.static(path.join(__dirname, "css"), staticOpts));
app.use("/js", express.static(path.join(__dirname, "js"), staticOpts));

app.get(["/", "/index.html"], (_req, res) => {
  setNoStore(res);
  res.sendFile(path.join(__dirname, "index.html"));
});

// Route direct navigation paths back to the app shell
app.get(/^\/(?!art\/|css\/|js\/|api\/)[^.]*$/, (_req, res) => {
  setNoStore(res);
  res.sendFile(path.join(__dirname, "index.html"));
});

app.listen(PORT, HOST, () => {
  console.log(`Babydoll diary server listening on http://${HOST}:${PORT}`);
});
