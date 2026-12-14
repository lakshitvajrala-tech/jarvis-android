import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";

const ORIGIN = "https://lakshitvajrala-tech.github.io";
const env = { ALLOWED_ORIGIN: ORIGIN, GEMINI_MODEL: "test-model", GEMINI_API_KEY: "FAKE_KEY_FOR_TESTS" };

function post(path, body, headers = {}, raw = false) {
  return new Request("https://w.example" + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN, "CF-Connecting-IP": "1.1.1.1", ...headers },
    body: raw ? body : JSON.stringify(body),
  });
}

function mockGemini(handler) {
  const real = globalThis.fetch;
  globalThis.fetch = handler;
  return () => (globalThis.fetch = real);
}

test("health works and never leaks the key", async () => {
  const res = await worker.fetch(new Request("https://w.example/health", { headers: { Origin: ORIGIN } }), env);
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.ok(!text.includes("FAKE_KEY_FOR_TESTS"));
  assert.equal(JSON.parse(text).ai_configured, true);
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), ORIGIN);
});

test("preflight allowed for GitHub Pages, no CORS headers for others", async () => {
  const ok = await worker.fetch(new Request("https://w.example/chat", { method: "OPTIONS", headers: { Origin: ORIGIN } }), env);
  assert.equal(ok.status, 204);
  assert.equal(ok.headers.get("Access-Control-Allow-Origin"), ORIGIN);
  const bad = await worker.fetch(new Request("https://w.example/chat", { method: "OPTIONS", headers: { Origin: "https://evil.example" } }), env);
  assert.equal(bad.headers.get("Access-Control-Allow-Origin"), null);
});

test("POST /chat rejects foreign or missing origin", async () => {
  const r1 = await worker.fetch(post("/chat", { message: "hi" }, { Origin: "https://evil.example" }), env);
  assert.equal(r1.status, 403);
  const req = new Request("https://w.example/chat", { method: "POST", body: JSON.stringify({ message: "hi" }) });
  const r2 = await worker.fetch(req, env);
  assert.equal(r2.status, 403);
});

test("503 when key is not configured", async () => {
  const res = await worker.fetch(post("/chat", { message: "hi" }), { ...env, GEMINI_API_KEY: undefined });
  assert.equal(res.status, 503);
});

test("validation: bad json, empty, too long", async () => {
  assert.equal((await worker.fetch(post("/chat", "{nope", {}, true), env)).status, 400);
  assert.equal((await worker.fetch(post("/chat", { message: "   " }), env)).status, 400);
  assert.equal((await worker.fetch(post("/chat", { message: "x".repeat(2001) }), env)).status, 413);
});

test("happy path: calls Gemini with key in header, returns reply", async () => {
  let seen;
  const restore = mockGemini(async (url, init) => {
    seen = { url: String(url), init };
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "Good evening, Lakshit." }] } }] }), { status: 200 });
  });
  try {
    const res = await worker.fetch(post("/chat", { message: "hello", history: [{ role: "user", text: "a" }, { role: "jarvis", text: "b" }] }), env);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { reply: "Good evening, Lakshit." });
    assert.ok(seen.url.includes("/models/test-model:generateContent"));
    assert.ok(!seen.url.includes("FAKE_KEY"), "key must not be in URL");
    assert.equal(seen.init.headers["x-goog-api-key"], "FAKE_KEY_FOR_TESTS");
    const sent = JSON.parse(seen.init.body);
    assert.equal(sent.contents.length, 3);
    assert.equal(sent.contents[1].role, "model");
    assert.equal(sent.contents[2].parts[0].text, "hello");
  } finally { restore(); }
});

test("upstream errors map to safe codes without leaking details", async () => {
  const cases = [[404, "model_not_found", 502], [429, "quota_exceeded", 429], [403, "provider_rejected", 502], [500, "provider_error", 502]];
  for (const [status, code, out] of cases) {
    const restore = mockGemini(async () => new Response("secret upstream body FAKE_KEY_FOR_TESTS", { status }));
    try {
      const res = await worker.fetch(post("/chat", { message: "hi" }, { "CF-Connecting-IP": "9.9." + status }), env);
      const text = await res.text();
      assert.equal(res.status, out);
      assert.equal(JSON.parse(text).error, code);
      assert.ok(!text.includes("FAKE_KEY") && !text.includes("secret upstream"));
    } finally { restore(); }
  }
});

test("empty candidate and network failure", async () => {
  let restore = mockGemini(async () => new Response(JSON.stringify({ candidates: [] }), { status: 200 }));
  try { assert.equal((await (await worker.fetch(post("/chat", { message: "hi" }, { "CF-Connecting-IP": "2.2.2.2" }), env)).json()).error, "empty_reply"); } finally { restore(); }
  restore = mockGemini(async () => { throw new TypeError("boom"); });
  try { assert.equal((await (await worker.fetch(post("/chat", { message: "hi" }, { "CF-Connecting-IP": "3.3.3.3" }), env)).json()).error, "network_error"); } finally { restore(); }
});

test("rate limit kicks in after 20 requests/minute per IP", async () => {
  const restore = mockGemini(async () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }), { status: 200 }));
  try {
    let last;
    for (let i = 0; i < 21; i++) last = await worker.fetch(post("/chat", { message: "hi" }, { "CF-Connecting-IP": "7.7.7.7" }), env);
    assert.equal(last.status, 429);
    assert.equal((await last.json()).error, "rate_limited");
  } finally { restore(); }
});

test("unknown route 404", async () => {
  const res = await worker.fetch(new Request("https://w.example/nope", { headers: { Origin: ORIGIN } }), env);
  assert.equal(res.status, 404);
});
