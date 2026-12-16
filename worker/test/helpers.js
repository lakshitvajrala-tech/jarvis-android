// Shared helpers for Worker tests. All keys and tokens here are fake test values.
export const ORIGIN = "https://lakshitvajrala-tech.github.io";
export const TOKEN = "test-token-0123456789-abcdefghij"; // 32 chars, fake
export const FAKE_KEY = "FAKE_KEY_FOR_TESTS";

export const env = {
  ALLOWED_ORIGIN: ORIGIN,
  GEMINI_MODEL: "test-model",
  GEMINI_API_KEY: FAKE_KEY,
  JARVIS_ACCESS_TOKEN: TOKEN,
};

let ipCounter = 0;
export function freshIp() {
  ipCounter += 1;
  return `10.${(ipCounter >> 8) & 255}.${ipCounter & 255}.1`;
}

// Build a POST request. Pass token=null to omit the Authorization header.
export function post(path, body, { token = TOKEN, headers = {}, raw = false, ip } = {}) {
  const h = {
    "Content-Type": "application/json",
    Origin: ORIGIN,
    "CF-Connecting-IP": ip || freshIp(),
    ...headers,
  };
  if (token !== null) h.Authorization = `Bearer ${token}`;
  return new Request("https://w.example" + path, {
    method: "POST",
    headers: h,
    body: raw ? body : JSON.stringify(body),
  });
}

export function get(path, { token = TOKEN, headers = {}, ip } = {}) {
  const h = { Origin: ORIGIN, "CF-Connecting-IP": ip || freshIp(), ...headers };
  if (token !== null) h.Authorization = `Bearer ${token}`;
  return new Request("https://w.example" + path, { headers: h });
}

export function mockFetch(handler) {
  const real = globalThis.fetch;
  globalThis.fetch = handler;
  return () => (globalThis.fetch = real);
}

// A Gemini-shaped response whose model text is `text`.
export function geminiText(text, status = 200) {
  return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }), { status });
}

// Mock Gemini returning `text`, and capture every request that reached it.
export function captureGemini(text) {
  const calls = [];
  const restore = mockFetch(async (url, init) => {
    calls.push({ url: String(url), init, body: JSON.parse(init.body) });
    return geminiText(typeof text === "function" ? text(calls.length) : text);
  });
  return { calls, restore };
}
