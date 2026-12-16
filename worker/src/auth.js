// Access-token authentication for the JARVIS Worker.
//
// The token is a Worker secret (JARVIS_ACCESS_TOKEN, set with `wrangler secret put`).
// It is never logged, never echoed in a response, and compared in constant time.
// Fail closed: if no (or a too-short) token is configured, protected routes refuse to work.

const MIN_TOKEN_LENGTH = 16;
const enc = new TextEncoder();

async function sha256(text) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(text)));
}

// Compare SHA-256 digests so the comparison time does not depend on where strings differ.
export async function tokensMatch(a, b) {
  const [x, y] = await Promise.all([sha256(a), sha256(b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

export function bearerFrom(request) {
  const header = request.headers.get("Authorization") || "";
  const m = /^Bearer\s+(.+)$/i.exec(header.trim());
  return m ? m[1].trim() : "";
}

export function configuredToken(env) {
  const t = env && env.JARVIS_ACCESS_TOKEN;
  return typeof t === "string" && t.length >= MIN_TOKEN_LENGTH ? t : "";
}

// Returns { ok: true } or { ok: false, code, status }.
export async function checkAuth(request, env) {
  const configured = configuredToken(env);
  if (!configured) return { ok: false, code: "auth_not_configured", status: 503 };
  const given = bearerFrom(request);
  if (!given) return { ok: false, code: "auth_required", status: 401 };
  return (await tokensMatch(given, configured))
    ? { ok: true }
    : { ok: false, code: "invalid_token", status: 401 };
}
