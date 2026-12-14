// JARVIS backend - Cloudflare Worker
// Routes: GET /, GET /health, POST /chat
// Secrets (never in Git): GEMINI_API_KEY  (set with `wrangler secret put`)
// Vars (wrangler.jsonc):  ALLOWED_ORIGIN, GEMINI_MODEL, optional DEV_ORIGINS

const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta/models";

const MAX_MESSAGE_CHARS = 2000;
const MAX_HISTORY_TURNS = 10;
const MAX_HISTORY_CHARS = 2000;
const UPSTREAM_TIMEOUT_MS = 20000;

// Best-effort per-isolate rate limit (resets when the isolate restarts).
const RATE_LIMIT = 20; // requests
const RATE_WINDOW_MS = 60 * 1000; // per minute, per IP
const hits = new Map();

const SYSTEM_PROMPT =
  "You are J.A.R.V.I.S., a calm, capable, slightly witty personal AI assistant " +
  "for a user named Lakshit. Reply concisely (usually 1-3 sentences) because " +
  "your replies are spoken aloud. Use plain text only: no markdown, bullet " +
  "points, or emoji. If you are unsure, say so instead of guessing.";

function allowedOrigins(env) {
  const list = [env.ALLOWED_ORIGIN];
  if (env.DEV_ORIGINS) list.push(...env.DEV_ORIGINS.split(","));
  return list.map((s) => (s || "").trim()).filter(Boolean);
}

function corsHeaders(origin, env) {
  const ok = origin && allowedOrigins(env).includes(origin);
  return ok
    ? {
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
        "Access-Control-Max-Age": "86400",
        Vary: "Origin",
      }
    : { Vary: "Origin" };
}

function json(body, status, origin, env) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...corsHeaders(origin, env),
    },
  });
}

function rateLimited(ip) {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) hits.clear(); // keep memory bounded
  return recent.length > RATE_LIMIT;
}

function buildContents(message, history) {
  const contents = [];
  if (Array.isArray(history)) {
    for (const turn of history.slice(-MAX_HISTORY_TURNS)) {
      if (!turn || typeof turn.text !== "string" || !turn.text.trim()) continue;
      contents.push({
        role: turn.role === "user" ? "user" : "model",
        parts: [{ text: turn.text.slice(0, MAX_HISTORY_CHARS) }],
      });
    }
  }
  contents.push({ role: "user", parts: [{ text: message }] });
  return contents;
}

async function askGemini(env, message, history) {
  const model = env.GEMINI_MODEL || "gemini-2.5-flash";
  const url = `${GEMINI_BASE}/${encodeURIComponent(model)}:generateContent`;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": env.GEMINI_API_KEY, // header, so it never lands in a URL/log
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents: buildContents(message, history),
        generationConfig: { temperature: 0.7, maxOutputTokens: 400 },
      }),
      signal: ctrl.signal,
    });

    if (!res.ok) {
      // Log status only; never log the key or the full upstream body to the client.
      console.error("Gemini error status:", res.status);
      const code =
        res.status === 404 ? "model_not_found"
        : res.status === 429 ? "quota_exceeded"
        : res.status === 400 || res.status === 403 ? "provider_rejected"
        : "provider_error";
      return { ok: false, code };
    }

    const data = await res.json();
    const parts = data?.candidates?.[0]?.content?.parts;
    const text = Array.isArray(parts)
      ? parts.map((p) => p.text || "").join("").trim()
      : "";
    if (!text) return { ok: false, code: "empty_reply" };
    return { ok: true, text };
  } catch (err) {
    console.error("Gemini fetch failed:", err && err.name);
    return { ok: false, code: err && err.name === "AbortError" ? "timeout" : "network_error" };
  } finally {
    clearTimeout(timer);
  }
}

const ERROR_STATUS = {
  model_not_found: 502,
  quota_exceeded: 429,
  provider_rejected: 502,
  provider_error: 502,
  empty_reply: 502,
  timeout: 504,
  network_error: 502,
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(origin, env) });
    }

    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
      return json(
        { status: "JARVIS worker online", model: env.GEMINI_MODEL || null, ai_configured: Boolean(env.GEMINI_API_KEY) },
        200, origin, env
      );
    }

    if (request.method === "POST" && url.pathname === "/chat") {
      // Browsers always send Origin on cross-origin POST; reject anything not on the allow-list.
      if (!origin || !allowedOrigins(env).includes(origin)) {
        return json({ error: "forbidden_origin" }, 403, origin, env);
      }
      if (!env.GEMINI_API_KEY) {
        return json({ error: "ai_not_configured" }, 503, origin, env);
      }
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      if (rateLimited(ip)) {
        return json({ error: "rate_limited" }, 429, origin, env);
      }

      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "invalid_json" }, 400, origin, env);
      }
      const message = typeof body?.message === "string" ? body.message.trim() : "";
      if (!message) return json({ error: "empty_message" }, 400, origin, env);
      if (message.length > MAX_MESSAGE_CHARS) {
        return json({ error: "message_too_long" }, 413, origin, env);
      }

      const result = await askGemini(env, message, body.history);
      if (!result.ok) {
        return json({ error: result.code }, ERROR_STATUS[result.code] || 502, origin, env);
      }
      return json({ reply: result.text }, 200, origin, env);
    }

    return json({ error: "not_found" }, 404, origin, env);
  },
};
