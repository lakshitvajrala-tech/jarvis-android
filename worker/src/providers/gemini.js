// Gemini provider adapter. The only provider registered so far.
// Provider contract (see providers/index.js):
//   isConfigured(env) -> boolean
//   modelOf(env) -> string | null
//   generate(env, { system, contents, maxTokens, schema })
//       -> { ok: true, text } | { ok: false, code }
// `contents` uses Gemini's format: [{ role: "user"|"model", parts: [{ text }] }].

const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta/models";
const UPSTREAM_TIMEOUT_MS = 25000;

export const name = "gemini";

// Models for which the structured-output request was rejected (HTTP 400). The prompt
// already asks for JSON, so we simply fall back to prompt-only JSON for those.
const structuredRejected = new Set();

export function isConfigured(env) {
  return Boolean(env.GEMINI_API_KEY);
}

export function modelOf(env) {
  return env.GEMINI_MODEL || null;
}

function mapStatus(status) {
  return status === 404 ? "model_not_found"
    : status === 429 ? "quota_exceeded"
    : status === 400 || status === 403 ? "provider_rejected"
    : "provider_error";
}

async function call(env, model, body) {
  const url = `${GEMINI_BASE}/${encodeURIComponent(model)}:generateContent`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    return await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": env.GEMINI_API_KEY, // header, so it never lands in a URL or log
      },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

export async function generate(env, { system, contents, maxTokens, schema }) {
  const model = modelOf(env);
  if (!model) return { ok: false, code: "model_not_configured" };

  const base = {
    systemInstruction: { parts: [{ text: system }] },
    contents,
    generationConfig: { temperature: 0.7, maxOutputTokens: maxTokens || 1024 },
  };

  try {
    let res;
    if (schema && !structuredRejected.has(model)) {
      // Request format per Google's structured-output documentation.
      const structured = {
        ...base,
        generationConfig: {
          ...base.generationConfig,
          responseFormat: { text: { mimeType: "APPLICATION_JSON", schema } },
        },
      };
      res = await call(env, model, structured);
      if (res.status === 400) {
        structuredRejected.add(model);
        console.error("Gemini structured output rejected (400); retrying with prompt-only JSON");
        res = await call(env, model, base);
      }
    } else {
      res = await call(env, model, base);
    }

    if (!res.ok) {
      // Log the status only; never the key or the upstream body.
      console.error("Gemini error status:", res.status);
      return { ok: false, code: mapStatus(res.status) };
    }

    const data = await res.json();
    const parts = data?.candidates?.[0]?.content?.parts;
    const text = Array.isArray(parts) ? parts.map((p) => p.text || "").join("").trim() : "";
    if (!text) return { ok: false, code: "empty_reply" };
    return { ok: true, text };
  } catch (err) {
    console.error("Gemini fetch failed:", err && err.name);
    return { ok: false, code: err && err.name === "AbortError" ? "timeout" : "network_error" };
  }
}

// Test helper: forget remembered structured-output rejections.
export function _resetForTests() {
  structuredRejected.clear();
}
