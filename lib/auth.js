export function legacyAuthGone(_req, res) {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  return res.status(410).json({
    ok: false,
    error: "LOCAL_AUTH_ONLY",
    code: "LOCAL_AUTH_ONLY",
  });
}

export function unauthorizedDiary(_req, res) {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  return res.status(401).json({
    ok: false,
    error: "UNAUTHORIZED",
    code: "UNAUTHORIZED",
  });
}
