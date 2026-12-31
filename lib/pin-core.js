import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HASH_STORE_PATH = path.resolve(__dirname, "..", ".diary-pin-hash.json");
const COOKIE_NAME = "babydoll_session";
const PIN_RE = /^\d{4}$/;

const MAX_ATTEMPTS = 5;
const WINDOW_MS = 60 * 1000;
const LOCKOUT_MS = 60 * 1000;

// Ephemeral fallback signing key when SESSION_SECRET is not provided in env
const runtimeSessionSecret = process.env.SESSION_SECRET || crypto.randomBytes(32).toString("hex");
const envSalt = crypto.randomBytes(16).toString("hex");
let cachedEnvPin = null;
let cachedEnvHash = null;

// In-memory rate-limit & revocation maps (works across Express & warm serverless instances)
const attempts = new Map(); // ip -> { count, firstAt, lockedUntil }
const revokedJtis = new Map(); // jti -> expiresAt

export function getSessionTtlMs() {
  const mins = Number(process.env.SESSION_TTL_MINUTES);
  if (Number.isFinite(mins) && mins >= 1 && mins <= 24 * 60) {
    return Math.round(mins * 60 * 1000);
  }
  return 30 * 60 * 1000;
}

function scryptHash(pin, salt) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(pin, salt, 64, { N: 16384, r: 8, p: 1 }, (err, derived) => {
      if (err) reject(err);
      else resolve(derived);
    });
  });
}

// Supports DIARY_PIN_HASH ("<salt>:<hex>") or DIARY_PIN (4 digits, hashed in memory at runtime)
function getEnvCredential() {
  const rawHash = (process.env.DIARY_PIN_HASH || "").trim();
  if (rawHash && rawHash.includes(":")) {
    const [salt, hex] = rawHash.split(":", 2);
    if (salt && /^[0-9a-fA-F]{128}$/.test(hex)) {
      return { salt, hash: Buffer.from(hex, "hex") };
    }
  }
  const rawPin = (process.env.DIARY_PIN || "").trim();
  if (PIN_RE.test(rawPin)) {
    if (cachedEnvPin !== rawPin) {
      cachedEnvPin = rawPin;
      cachedEnvHash = crypto.scryptSync(rawPin, envSalt, 64, { N: 16384, r: 8, p: 1 });
    }
    return { salt: envSalt, hash: cachedEnvHash };
  }
  return null;
}

function readStoredHash() {
  try {
    if (!fs.existsSync(HASH_STORE_PATH)) return null;
    const data = JSON.parse(fs.readFileSync(HASH_STORE_PATH, "utf8"));
    if (typeof data?.salt === "string" && typeof data?.hash === "string") {
      return { salt: data.salt, hash: Buffer.from(data.hash, "hex") };
    }
    return null;
  } catch {
    return null;
  }
}

function writeStoredHash(salt, hashBuf) {
  const payload = JSON.stringify({ salt, hash: hashBuf.toString("hex"), createdAt: new Date().toISOString() });
  const fd = fs.openSync(HASH_STORE_PATH, "wx", 0o600);
  try {
    fs.writeFileSync(fd, payload, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

export function isPinConfigured() {
  return Boolean(getEnvCredential() || readStoredHash());
}

export function getActiveCredential() {
  return getEnvCredential() || readStoredHash();
}

export async function claimInitialPin(pin) {
  if (isPinConfigured()) return { ok: false, reason: "already_configured" };
  if (typeof pin !== "string" || !PIN_RE.test(pin)) return { ok: false, reason: "invalid_format" };
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = await scryptHash(pin, salt);
  if (isPinConfigured()) return { ok: false, reason: "already_configured" };
  try {
    writeStoredHash(salt, hash);
  } catch (err) {
    if (err?.code === "EEXIST") return { ok: false, reason: "already_configured" };
    throw err;
  }
  return { ok: true };
}

export async function verifyPin(pin) {
  const cred = getActiveCredential();
  if (!cred) return false;
  if (typeof pin !== "string" || !PIN_RE.test(pin)) {
    await scryptHash("0000", cred.salt);
    return false;
  }
  const candidate = await scryptHash(pin, cred.salt);
  if (candidate.length !== cred.hash.length) return false;
  return crypto.timingSafeEqual(candidate, cred.hash);
}

// ---------- Rate Limiting ----------
function getHeader(req, name) {
  if (typeof req.get === "function") return req.get(name) || "";
  const key = name.toLowerCase();
  const val = req.headers?.[key];
  return Array.isArray(val) ? val[0] : (val || "");
}

export function getClientIp(req) {
  const fwd = getHeader(req, "x-forwarded-for");
  if (fwd) return fwd.split(",")[0].trim();
  return req.ip || req.socket?.remoteAddress || "unknown";
}

function pruneAttempt(ip, now) {
  const rec = attempts.get(ip);
  if (!rec) return null;
  if (rec.lockedUntil && now >= rec.lockedUntil) {
    attempts.delete(ip);
    return null;
  }
  if (!rec.lockedUntil && now - rec.firstAt > WINDOW_MS) {
    attempts.delete(ip);
    return null;
  }
  return rec;
}

export function checkRateLimit(req) {
  const now = Date.now();
  const ip = getClientIp(req);
  const rec = pruneAttempt(ip, now);
  if (!rec) return { allowed: true, remainingAttempts: MAX_ATTEMPTS, lockedUntil: null, retryAfter: null };
  if (rec.lockedUntil && now < rec.lockedUntil) {
    return {
      allowed: false,
      remainingAttempts: 0,
      lockedUntil: rec.lockedUntil,
      retryAfter: Math.ceil((rec.lockedUntil - now) / 1000),
    };
  }
  return {
    allowed: true,
    remainingAttempts: Math.max(0, MAX_ATTEMPTS - rec.count),
    lockedUntil: null,
    retryAfter: null,
  };
}

export function recordFailedAttempt(req) {
  const now = Date.now();
  const ip = getClientIp(req);
  const rec = pruneAttempt(ip, now) || { count: 0, firstAt: now, lockedUntil: null };
  rec.count += 1;
  if (rec.count >= MAX_ATTEMPTS) rec.lockedUntil = now + LOCKOUT_MS;
  attempts.set(ip, rec);
  return {
    remainingAttempts: Math.max(0, MAX_ATTEMPTS - rec.count),
    lockedUntil: rec.lockedUntil,
    retryAfter: rec.lockedUntil ? Math.ceil((rec.lockedUntil - now) / 1000) : null,
  };
}

export function clearFailedAttempts(req) {
  attempts.delete(getClientIp(req));
}

// ---------- Stateless HMAC-signed Session Tokens ----------
function signPayload(payloadB64) {
  return crypto.createHmac("sha256", runtimeSessionSecret).update(payloadB64).digest("base64url");
}

function issueToken() {
  const now = Date.now();
  const ttl = getSessionTtlMs();
  const expiresAt = now + ttl;
  const payload = { iat: now, exp: expiresAt, jti: crypto.randomBytes(16).toString("base64url") };
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = signPayload(payloadB64);
  return { token: `${payloadB64}.${sig}`, expiresAt, ttl };
}

function verifyToken(token) {
  if (typeof token !== "string") return { valid: false, expired: false };
  const dot = token.indexOf(".");
  if (dot <= 0) return { valid: false, expired: false };
  const payloadB64 = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = signPayload(payloadB64);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { valid: false, expired: false };
  }
  try {
    const payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
    if (!payload?.jti || !payload?.exp) return { valid: false, expired: false };
    if (revokedJtis.has(payload.jti)) return { valid: false, expired: false };
    if (Date.now() >= payload.exp) return { valid: false, expired: true };
    return { valid: true, expired: false, jti: payload.jti, expiresAt: payload.exp };
  } catch {
    return { valid: false, expired: false };
  }
}

function parseCookies(cookieHeader) {
  const out = Object.create(null);
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    try { out[k] = decodeURIComponent(v); } catch { out[k] = v; }
  }
  return out;
}

function isHttps(req) {
  if (req.secure) return true;
  const proto = getHeader(req, "x-forwarded-proto").split(",")[0].trim().toLowerCase();
  return proto === "https";
}

function extractToken(req) {
  const cookies = parseCookies(getHeader(req, "cookie"));
  return cookies[COOKIE_NAME] || null;
}

function buildCookieString(req, value, maxAgeSec) {
  const parts = [`${COOKIE_NAME}=${value}`, "Path=/", "HttpOnly", `Max-Age=${maxAgeSec}`];
  if (isHttps(req)) {
    parts.push("Secure", "SameSite=None", "Partitioned");
  } else {
    parts.push("SameSite=Lax");
  }
  return parts.join("; ");
}

export function createSession(req, res) {
  const { token, expiresAt, ttl } = issueToken();
  res.setHeader("Set-Cookie", buildCookieString(req, encodeURIComponent(token), Math.floor(ttl / 1000)));
  return { expiresAt };
}

export function inspectSession(req) {
  const token = extractToken(req);
  if (!token) return { authenticated: false, expired: false, expiresAt: null, jti: null };
  const result = verifyToken(token);
  return {
    authenticated: result.valid,
    expired: result.expired,
    expiresAt: result.valid ? result.expiresAt : null,
    jti: result.valid ? result.jti : null,
  };
}

export function destroySession(req, res) {
  const sess = inspectSession(req);
  if (sess.jti && sess.expiresAt) {
    revokedJtis.set(sess.jti, sess.expiresAt);
  }
  res.setHeader("Set-Cookie", buildCookieString(req, "", 0));
}

export function verifyRequestOrigin(req) {
  const origin = getHeader(req, "origin");
  const host = (getHeader(req, "x-forwarded-host") || getHeader(req, "host")).split(",")[0].trim();
  const xrw = getHeader(req, "x-requested-with");

  if (origin && origin !== "null" && host) {
    try {
      return new URL(origin).host === host;
    } catch {
      return false;
    }
  }
  return xrw === "BabydollDiary";
}

export function setNoStore(res) {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
}

// Cleanup expired revocations periodically
setInterval(() => {
  const now = Date.now();
  for (const [jti, exp] of revokedJtis) if (now >= exp) revokedJtis.delete(jti);
}, 5 * 60 * 1000).unref?.();
