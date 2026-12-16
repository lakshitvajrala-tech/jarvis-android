import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { ORIGIN, env, FAKE_KEY, TOKEN, post, get, mockFetch, geminiText, freshIp } from "./helpers.js";

test("health works, is public, and never leaks the key or token", async () => {
  const res = await worker.fetch(new Request("https://w.example/health", { headers: { Origin: ORIGIN } }), env);
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.ok(!text.includes(FAKE_KEY));
  assert.ok(!text.includes(TOKEN));
  const body = JSON.parse(text);
  assert.equal(body.ai_configured, true);
  assert.equal(body.auth, "token");
  assert.equal(body.features.chat, true);
  assert.equal(body.features.structured, true);
  assert.equal(body.features.voice, false);
  assert.equal(body.features.tts, false);
  assert.deepEqual(body.features.modes, ["chat", "study", "coding", "assignment", "exam"]);
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), ORIGIN);
});

test("preflight allowed for GitHub Pages (with Authorization), no CORS headers for others", async () => {
  const ok = await worker.fetch(new Request("https://w.example/chat", { method: "OPTIONS", headers: { Origin: ORIGIN } }), env);
  assert.equal(ok.status, 204);
  assert.equal(ok.headers.get("Access-Control-Allow-Origin"), ORIGIN);
  assert.match(ok.headers.get("Access-Control-Allow-Headers"), /Authorization/);
  const bad = await worker.fetch(new Request("https://w.example/chat", { method: "OPTIONS", headers: { Origin: "https://evil.example" } }), env);
  assert.equal(bad.headers.get("Access-Control-Allow-Origin"), null);
});

test("POST /chat rejects foreign or missing origin even with a valid token", async () => {
  const r1 = await worker.fetch(post("/chat", { message: "hi" }, { headers: { Origin: "https://evil.example" } }), env);
  assert.equal(r1.status, 403);
  const req = new Request("https://w.example/chat", {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ message: "hi" }),
  });
  const r2 = await worker.fetch(req, env);
  assert.equal(r2.status, 403);
});

test("503 when the AI key is not configured", async () => {
  const res = await worker.fetch(post("/chat", { message: "hi" }), { ...env, GEMINI_API_KEY: undefined });
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error, "ai_not_configured");
});

test("validation: bad json, empty, too long", async () => {
  assert.equal((await worker.fetch(post("/chat", "{nope", { raw: true }), env)).status, 400);
  assert.equal((await worker.fetch(post("/chat", { message: "   " }), env)).status, 400);
  assert.equal((await worker.fetch(post("/chat", { message: "x".repeat(2001) }), env)).status, 413);
});

test("happy path (plain-text model output): key in header, {reply} fallback, history roles mapped", async () => {
  let seen;
  const restore = mockFetch(async (url, init) => {
    seen = { url: String(url), init };
    return geminiText("Good evening, Lakshit.");
  });
  try {
    const res = await worker.fetch(
      post("/chat", { message: "hello", history: [{ role: "user", text: "a" }, { role: "jarvis", text: "b" }] }),
      env
    );
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { reply: "Good evening, Lakshit." });
    assert.ok(seen.url.includes("/models/test-model:generateContent"));
    assert.ok(!seen.url.includes(FAKE_KEY), "key must not be in URL");
    assert.equal(seen.init.headers["x-goog-api-key"], FAKE_KEY);
    const sent = JSON.parse(seen.init.body);
    assert.equal(sent.contents.length, 3);
    assert.equal(sent.contents[1].role, "model");
    assert.equal(sent.contents[2].parts[0].text, "hello");
    assert.ok(!seen.init.body.includes(FAKE_KEY), "key must not be in the request body");
    assert.ok(!seen.init.body.includes(TOKEN), "access token must never be forwarded to the provider");
  } finally { restore(); }
});

test("upstream errors map to safe codes without leaking details", async () => {
  const cases = [[404, "model_not_found", 502], [429, "quota_exceeded", 429], [403, "provider_rejected", 502], [500, "provider_error", 502]];
  for (const [status, code, out] of cases) {
    const restore = mockFetch(async () => new Response(`secret upstream body ${FAKE_KEY}`, { status }));
    try {
      const res = await worker.fetch(post("/chat", { message: "hi" }), env);
      const text = await res.text();
      assert.equal(res.status, out);
      assert.equal(JSON.parse(text).error, code);
      assert.ok(!text.includes("FAKE_KEY") && !text.includes("secret upstream"));
    } finally { restore(); }
  }
});

test("empty candidate and network failure", async () => {
  let restore = mockFetch(async () => new Response(JSON.stringify({ candidates: [] }), { status: 200 }));
  try { assert.equal((await (await worker.fetch(post("/chat", { message: "hi" }), env)).json()).error, "empty_reply"); } finally { restore(); }
  restore = mockFetch(async () => { throw new TypeError("boom"); });
  try { assert.equal((await (await worker.fetch(post("/chat", { message: "hi" }), env)).json()).error, "network_error"); } finally { restore(); }
});

test("rate limit kicks in after 20 requests/minute per IP", async () => {
  const restore = mockFetch(async () => geminiText("ok"));
  try {
    const ip = freshIp();
    let last;
    for (let i = 0; i < 21; i++) last = await worker.fetch(post("/chat", { message: "hi" }, { ip }), env);
    assert.equal(last.status, 429);
    assert.equal((await last.json()).error, "rate_limited");
  } finally { restore(); }
});

test("unknown route 404", async () => {
  const res = await worker.fetch(get("/nope"), env);
  assert.equal(res.status, 404);
});
