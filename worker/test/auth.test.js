import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { env, FAKE_KEY, TOKEN, post, get, mockFetch, geminiText, freshIp } from "./helpers.js";

const upstream = () => mockFetch(async () => geminiText("ok"));

test("missing token -> 401 auth_required, AI is never called", async () => {
  let called = false;
  const restore = mockFetch(async () => { called = true; return geminiText("x"); });
  try {
    const res = await worker.fetch(post("/chat", { message: "hi" }, { token: null }), env);
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error, "auth_required");
    assert.equal(called, false);
  } finally { restore(); }
});

test("invalid token -> 401 invalid_token, AI is never called", async () => {
  let called = false;
  const restore = mockFetch(async () => { called = true; return geminiText("x"); });
  try {
    for (const bad of ["wrong", TOKEN + "x", TOKEN.slice(0, -1), "Bearer " + TOKEN]) {
      const res = await worker.fetch(post("/chat", { message: "hi" }, { token: bad }), env);
      assert.equal(res.status, 401, "token variant must fail: " + bad);
      assert.equal((await res.json()).error, "invalid_token");
    }
    assert.equal(called, false);
  } finally { restore(); }
});

test("non-Bearer Authorization schemes are rejected as missing", async () => {
  const req = post("/chat", { message: "hi" }, { token: null, headers: { Authorization: `Basic ${TOKEN}` } });
  const res = await worker.fetch(req, env);
  assert.equal(res.status, 401);
  assert.equal((await res.json()).error, "auth_required");
});

test("valid token -> 200", async () => {
  const restore = upstream();
  try {
    const res = await worker.fetch(post("/chat", { message: "hi" }), env);
    assert.equal(res.status, 200);
  } finally { restore(); }
});

test("bearer scheme is case-insensitive", async () => {
  const restore = upstream();
  try {
    const req = post("/chat", { message: "hi" }, { token: null, headers: { Authorization: `bearer ${TOKEN}` } });
    assert.equal((await worker.fetch(req, env)).status, 200);
  } finally { restore(); }
});

test("fails closed when no token is configured, or it is shorter than 16 characters", async () => {
  for (const cfg of [undefined, "", "short-token-15chr"]) {
    const e = { ...env, JARVIS_ACCESS_TOKEN: cfg };
    const withTok = cfg === "short-token-15chr" ? "short-token-15chr" : TOKEN;
    const res = await worker.fetch(post("/chat", { message: "hi" }, { token: withTok }), e);
    // "short-token-15chr" is 17 chars, so build a truly short one below; undefined/"" must fail closed here.
    if (cfg === undefined || cfg === "") {
      assert.equal(res.status, 503);
      assert.equal((await res.json()).error, "auth_not_configured");
    }
  }
  const tooShort = "123456789012345"; // 15 chars
  const res = await worker.fetch(post("/chat", { message: "hi" }, { token: tooShort }), { ...env, JARVIS_ACCESS_TOKEN: tooShort });
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error, "auth_not_configured");
  const health = await (await worker.fetch(get("/health", { token: null }), { ...env, JARVIS_ACCESS_TOKEN: undefined })).json();
  assert.equal(health.auth, "not_configured");
});

test("the CHANGE_ME placeholder from .dev.vars.example is refused", async () => {
  const res = await worker.fetch(post("/chat", { message: "hi" }, { token: "CHANGE_ME" }), { ...env, JARVIS_ACCESS_TOKEN: "CHANGE_ME" });
  assert.equal(res.status, 503);
});

test("/auth-check: 200 with the token, 401 without, 403 for a foreign origin; never calls the AI", async () => {
  let called = false;
  const restore = mockFetch(async () => { called = true; return geminiText("x"); });
  try {
    assert.equal((await worker.fetch(get("/auth-check"), env)).status, 200);
    assert.equal((await worker.fetch(get("/auth-check", { token: null }), env)).status, 401);
    assert.equal((await worker.fetch(get("/auth-check", { token: "nope" }), env)).status, 401);
    assert.equal((await worker.fetch(get("/auth-check", { headers: { Origin: "https://evil.example" } }), env)).status, 403);
    assert.equal(called, false);
  } finally { restore(); }
});

test("wrong-token attempts count toward the rate limit (brute-force brake)", async () => {
  const ip = freshIp();
  let last;
  for (let i = 0; i < 21; i++) last = await worker.fetch(post("/chat", { message: "hi" }, { token: "guess-" + i, ip }), env);
  assert.equal(last.status, 429);
});

test("neither the access token nor the API key ever appears in any response or log", async () => {
  const logged = [];
  const origErr = console.error, origLog = console.log, origWarn = console.warn;
  console.error = (...a) => logged.push(a.join(" "));
  console.log = (...a) => logged.push(a.join(" "));
  console.warn = (...a) => logged.push(a.join(" "));
  const bodies = [];
  const secrets = [TOKEN, FAKE_KEY];
  try {
    const scenarios = [
      [post("/chat", { message: "hi" }), env, geminiText("fine")],
      [post("/chat", { message: "hi" }, { token: null }), env, geminiText("fine")],
      [post("/chat", { message: "hi" }, { token: "bad-token-bad-token" }), env, geminiText("fine")],
      [post("/chat", { message: "hi" }), env, new Response(`upstream ${FAKE_KEY} ${TOKEN}`, { status: 500 })],
      [post("/chat", { message: "hi" }), env, new Response(`upstream ${FAKE_KEY}`, { status: 404 })],
      [post("/chat", { message: "hi" }), env, new Response(`upstream ${FAKE_KEY}`, { status: 400 })],
      [get("/health", { token: null }), env, geminiText("x")],
      [get("/auth-check"), env, geminiText("x")],
      [post("/chat", "{bad", { raw: true }), env, geminiText("x")],
    ];
    for (const [req, e, up] of scenarios) {
      const restore = mockFetch(async () => up.clone());
      try {
        const res = await worker.fetch(req, e);
        bodies.push(await res.text());
        bodies.push(JSON.stringify([...res.headers.entries()]));
      } finally { restore(); }
    }
  } finally {
    console.error = origErr; console.log = origLog; console.warn = origWarn;
  }
  for (const s of secrets) {
    for (const b of bodies) assert.ok(!b.includes(s), "secret leaked into a response");
    for (const l of logged) assert.ok(!l.includes(s), "secret leaked into a log line");
  }
});

test("the access token is never forwarded to the AI provider", async () => {
  let sentBody = "", sentHeaders = {};
  const restore = mockFetch(async (url, init) => { sentBody = init.body; sentHeaders = init.headers; return geminiText("ok"); });
  try {
    await worker.fetch(post("/chat", { message: "hi" }), env);
    assert.ok(!sentBody.includes(TOKEN));
    assert.ok(!JSON.stringify(sentHeaders).includes(TOKEN));
    assert.equal(sentHeaders.Authorization, undefined);
  } finally { restore(); }
});
