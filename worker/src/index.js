// JARVIS backend - Cloudflare Worker
// Routes: GET /, GET /health (public), GET /auth-check, POST /chat (token required)
// Secrets (never in Git), set with `wrangler secret put`:
//   GEMINI_API_KEY        the AI provider key
//   JARVIS_ACCESS_TOKEN   shared access token, at least 16 characters
// Vars (wrangler.jsonc): ALLOWED_ORIGIN, GEMINI_MODEL, optional DEV_ORIGINS, optional PROVIDER

import { checkAuth, configuredToken } from "./auth.js";
import {
  MODES,
  RESPONSE_SCHEMA,
  buildSystemPrompt,
  isValidLang,
  isValidMode,
  maxTokensFor,
  parseModelReply,
} from "./prompt.js";
import { getProvider } from "./providers/index.js";

const MAX_MESSAGE_CHARS = 2000;
const MAX_HISTORY_TURNS = 10;
const MAX_HISTORY_CHARS = 2000;

// Best-effort per-isolate rate limit (resets when the isolate restarts).
// It counts every protected request, including ones with a wrong token.
const RATE_LIMIT = 20; // requests
const RATE_WINDOW_MS = 60 * 1000; // per minute, per IP
const hits = new Map();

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
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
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

const ERROR_STATUS = {
  model_not_found: 502,
  model_not_configured: 503,
  quota_exceeded: 429,
  provider_rejected: 502,
  provider_error: 502,
  provider_unknown: 503,
  empty_reply: 502,
  bad_model_output: 502,
  timeout: 504,
  network_error: 502,
};

// Common gate for protected routes: origin, rate limit, token. Returns a Response or null.
async function guard(request, origin, env) {
  if (!origin || !allowedOrigins(env).includes(origin)) {
    return json({ error: "forbidden_origin" }, 403, origin, env);
  }
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (rateLimited(ip)) return json({ error: "rate_limited" }, 429, origin, env);
  const auth = await checkAuth(request, env);
  if (!auth.ok) return json({ error: auth.code }, auth.status, origin, env);
  return null;
}

async function handleChat(request, origin, env) {
  const denied = await guard(request, origin, env);
  if (denied) return denied;

  const provider = getProvider(env);
  if (!provider) return json({ error: "provider_unknown" }, 503, origin, env);
  if (!provider.isConfigured(env)) return json({ error: "ai_not_configured" }, 503, origin, env);

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "invalid_json" }, 400, origin, env);
  }
  const message = typeof body?.message === "string" ? body.message.trim() : "";
  if (!message) return json({ error: "empty_message" }, 400, origin, env);
  if (message.length > MAX_MESSAGE_CHARS) return json({ error: "message_too_long" }, 413, origin, env);

  const mode = body.mode === undefined || body.mode === null ? "chat" : body.mode;
  if (!isValidMode(mode)) return json({ error: "invalid_mode" }, 400, origin, env);
  const langHint = isValidLang(body.lang) ? body.lang : "";
  const extra = body.profile && typeof body.profile === "object" ? body.profile.extra : "";

  const system = buildSystemPrompt({ mode, extra, langHint });
  const result = await provider.generate(env, {
    system,
    contents: buildContents(message, body.history),
    maxTokens: maxTokensFor(mode),
    schema: RESPONSE_SCHEMA,
  });
  if (!result.ok) {
    return json({ error: result.code }, ERROR_STATUS[result.code] || 502, origin, env);
  }

  const parsed = parseModelReply(result.text);
  if (parsed.structured) {
    const out = { display: parsed.display, speech: parsed.speech, reply: parsed.display };
    if (parsed.lang) out.lang = parsed.lang;
    return json(out, 200, origin, env);
  }
  if (!parsed.reply) return json({ error: "bad_model_output" }, 502, origin, env);
  return json({ reply: parsed.reply }, 200, origin, env);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(origin, env) });
    }

    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
      const provider = getProvider(env);
      return json(
        {
          status: "JARVIS worker online",
          model: provider ? provider.modelOf(env) : null,
          ai_configured: provider ? provider.isConfigured(env) : false,
          auth: configuredToken(env) ? "token" : "not_configured",
          features: { chat: true, structured: true, modes: MODES, voice: false, tts: false },
        },
        200, origin, env
      );
    }

    // Lets the Settings "Test" button verify the token without calling the AI.
    if (request.method === "GET" && url.pathname === "/auth-check") {
      const denied = await guard(request, origin, env);
      return denied || json({ ok: true }, 200, origin, env);
    }

    if (request.method === "POST" && url.pathname === "/chat") {
      return handleChat(request, origin, env);
    }

    return json({ error: "not_found" }, 404, origin, env);
  },
};
