import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker from "../src/index.js";
import { PROVIDERS, getProvider } from "../src/providers/index.js";
import { _resetForTests } from "../src/providers/gemini.js";
import { env, FAKE_KEY, post, mockFetch, geminiText, captureGemini } from "./helpers.js";

const ok = JSON.stringify({ display: "ok", speech: "ok", lang: "en" });

test("Gemini is the only registered provider, and the default", () => {
  assert.deepEqual(Object.keys(PROVIDERS), ["gemini"]);
  assert.equal(getProvider({}).name, "gemini");
  assert.equal(getProvider({ PROVIDER: "GEMINI" }).name, "gemini");
  assert.equal(getProvider({ PROVIDER: "made-up" }), null);
});

test("an unknown PROVIDER fails safely with 503 provider_unknown", async () => {
  const res = await worker.fetch(post("/chat", { message: "hi" }), { ...env, PROVIDER: "made-up" });
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error, "provider_unknown");
});

test("a second provider can be swapped in without touching routes or the UI contract", async () => {
  let received;
  PROVIDERS.fake = {
    name: "fake",
    isConfigured: () => true,
    modelOf: () => "fake-model",
    async generate(_env, args) {
      received = args;
      return { ok: true, text: JSON.stringify({ display: "from fake", speech: "from fake", lang: "en" }) };
    },
  };
  try {
    const e = { ...env, PROVIDER: "fake", GEMINI_API_KEY: undefined };
    const res = await worker.fetch(post("/chat", { message: "hello", mode: "study" }), e);
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.display, "from fake");
    assert.equal(json.reply, "from fake");
    assert.match(received.system, /STUDY MODE/);
    assert.equal(received.contents.at(-1).parts[0].text, "hello");
    assert.ok(received.schema && received.schema.required.includes("display"));
    const health = await (await worker.fetch(new Request("https://w.example/health"), e)).json();
    assert.equal(health.model, "fake-model");
    assert.equal(health.ai_configured, true);
  } finally { delete PROVIDERS.fake; }
});

test("a provider error code flows through the same safe error mapping", async () => {
  PROVIDERS.broken = { name: "broken", isConfigured: () => true, modelOf: () => "b", generate: async () => ({ ok: false, code: "quota_exceeded" }) };
  try {
    const res = await worker.fetch(post("/chat", { message: "hi" }), { ...env, PROVIDER: "broken" });
    assert.equal(res.status, 429);
    assert.equal((await res.json()).error, "quota_exceeded");
  } finally { delete PROVIDERS.broken; }
});

test("no hard-coded fallback model: missing GEMINI_MODEL is an explicit error", async () => {
  const res = await worker.fetch(post("/chat", { message: "hi" }), { ...env, GEMINI_MODEL: undefined });
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error, "model_not_configured");
  const src = readFileSync(new URL("../src/providers/gemini.js", import.meta.url), "utf8")
    + readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
  assert.ok(!/gemini-2\.5-flash/.test(src), "the unverified 2.5 fallback must be gone");
});

test("structured-output request uses the documented responseFormat shape and the key header only", async () => {
  _resetForTests();
  const { calls, restore } = captureGemini(ok);
  try {
    await worker.fetch(post("/chat", { message: "hi" }), env);
    const body = calls[0].body;
    const rf = body.generationConfig.responseFormat;
    assert.equal(rf.text.mimeType, "APPLICATION_JSON");
    assert.deepEqual(rf.text.schema.required, ["display", "speech", "lang"]);
    assert.equal(calls[0].init.headers["x-goog-api-key"], FAKE_KEY);
    assert.ok(!calls[0].url.includes(FAKE_KEY));
  } finally { restore(); }
});

test("if the provider rejects structured output (400) we retry once with prompt-only JSON and remember it", async () => {
  _resetForTests();
  const seen = [];
  const restore = mockFetch(async (url, init) => {
    const body = JSON.parse(init.body);
    seen.push(body);
    if (body.generationConfig.responseFormat) return new Response("bad", { status: 400 });
    return geminiText(ok);
  });
  try {
    const res = await worker.fetch(post("/chat", { message: "hi" }), env);
    assert.equal(res.status, 200);
    assert.equal(seen.length, 2);
    assert.ok(seen[0].generationConfig.responseFormat);
    assert.ok(!seen[1].generationConfig.responseFormat);
    assert.match(seen[1].systemInstruction.parts[0].text, /OUTPUT FORMAT/);
    // Next request goes straight to the prompt-only form.
    const res2 = await worker.fetch(post("/chat", { message: "again" }), env);
    assert.equal(res2.status, 200);
    assert.equal(seen.length, 3);
    assert.ok(!seen[2].generationConfig.responseFormat);
  } finally { restore(); _resetForTests(); }
});

test("a 400 on both attempts surfaces as provider_rejected", async () => {
  _resetForTests();
  const restore = mockFetch(async () => new Response("nope " + FAKE_KEY, { status: 400 }));
  try {
    const res = await worker.fetch(post("/chat", { message: "hi" }), env);
    const text = await res.text();
    assert.equal(res.status, 502);
    assert.equal(JSON.parse(text).error, "provider_rejected");
    assert.ok(!text.includes(FAKE_KEY));
  } finally { restore(); _resetForTests(); }
});

test("timeouts map to 504", async () => {
  _resetForTests();
  const restore = mockFetch(async () => { const e = new Error("aborted"); e.name = "AbortError"; throw e; });
  try {
    const res = await worker.fetch(post("/chat", { message: "hi" }), env);
    assert.equal(res.status, 504);
    assert.equal((await res.json()).error, "timeout");
  } finally { restore(); }
});
