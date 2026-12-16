import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { parseModelReply, buildSystemPrompt, RESPONSE_SCHEMA, VALID_LANGS } from "../src/prompt.js";
import { env, post, captureGemini } from "./helpers.js";

const j = (o) => JSON.stringify(o);

test("system prompt carries the language-mirroring rules for all four languages", () => {
  const p = buildSystemPrompt({ mode: "chat" });
  assert.match(p, /LANGUAGE MIRRORING/);
  assert.match(p, /English in: natural English out/);
  assert.match(p, /Tanglish in/);
  assert.match(p, /Telugu script in/);
  assert.match(p, /not formal, bookish or textbook Telugu/);
  assert.match(p, /Hindi in Devanagari/);
  assert.match(p, /Hinglish/);
  assert.match(p, /Mixed input/);
  assert.match(p, /Never use Telugu script in that reply's display text/);
  // Output contract
  assert.match(p, /"display"/);
  assert.match(p, /"speech"/);
  assert.match(p, /"lang"/);
  assert.match(p, /speech.*Telugu script/s);
});

test("plain chat mode sends no college context at all", () => {
  const p = buildSystemPrompt({ mode: "chat", extra: "PHY101 Mon 9am" });
  assert.ok(!/IIT Ropar/.test(p));
  assert.ok(!/PHY101/.test(p));
});

test("language hint is included only when valid", () => {
  assert.match(buildSystemPrompt({ langHint: "tanglish" }), /detected the user's latest message as 'tanglish'/);
  assert.ok(!/detected the user's latest message/.test(buildSystemPrompt({ langHint: "klingon" })));
  assert.ok(!/detected the user's latest message/.test(buildSystemPrompt({ langHint: "'; drop" })));
});

test("response schema is the documented shape with exactly the allowed languages", () => {
  assert.deepEqual(RESPONSE_SCHEMA.required, ["display", "speech", "lang"]);
  assert.deepEqual(RESPONSE_SCHEMA.properties.lang.enum, VALID_LANGS);
  assert.deepEqual(Object.keys(RESPONSE_SCHEMA.properties), ["display", "speech", "lang"]);
});

test("parse: well-formed structured reply", () => {
  const r = parseModelReply(j({ display: "Nenu bagunna.", speech: "నేను బాగున్నా.", lang: "tanglish" }));
  assert.deepEqual(r, { structured: true, display: "Nenu bagunna.", speech: "నేను బాగున్నా.", lang: "tanglish" });
});

test("parse: code fences, missing speech, invalid lang", () => {
  const r = parseModelReply("```json\n" + j({ display: "Hello", lang: "xx" }) + "\n```");
  assert.deepEqual(r, { structured: true, display: "Hello", speech: "Hello" });
});

test("parse: plain text falls back to reply", () => {
  assert.deepEqual(parseModelReply("Just a sentence."), { structured: false, reply: "Just a sentence." });
});

test("parse: truncated JSON salvages the display text, never shows raw JSON", () => {
  const cut = '{"display": "Half an answer", "speech": "Half an ans';
  const r = parseModelReply(cut);
  assert.equal(r.structured, true);
  assert.equal(r.display, "Half an answer");
  const garbage = parseModelReply('{"foo": 1, "bar"');
  assert.equal(garbage.structured, false);
  assert.equal(garbage.reply, "");
  assert.equal(garbage.broken, true);
});

test("parse: oversized fields are clamped", () => {
  const r = parseModelReply(j({ display: "x".repeat(10000), speech: "y".repeat(10000), lang: "en" }));
  assert.equal(r.display.length, 6000);
  assert.equal(r.speech.length, 6000);
});

async function chat(modelText, body) {
  const { calls, restore } = captureGemini(modelText);
  try {
    const res = await worker.fetch(post("/chat", body), env);
    return { res, json: await res.json(), calls };
  } finally { restore(); }
}

test("English in -> structured English out (reply mirrors display for old clients)", async () => {
  const { res, json, calls } = await chat(j({ display: "Newton's third law says every action has an equal and opposite reaction.", speech: "Newton's third law says every action has an equal and opposite reaction.", lang: "en" }),
    { message: "explain Newton's third law", lang: "en" });
  assert.equal(res.status, 200);
  assert.equal(json.lang, "en");
  assert.equal(json.reply, json.display);
  assert.equal(json.speech, json.display);
  assert.ok(!/[ఀ-౿]/.test(json.display));
  assert.match(calls[0].body.systemInstruction.parts[0].text, /'en'/);
});

test("Tanglish in -> Roman display + Telugu-script speech is passed through unchanged", async () => {
  const { json, calls } = await chat(j({ display: "Nenu bagunna Lakshit! Nuvvu cheppu, em kavali?", speech: "నేను బాగున్నా లక్షిత్! నువ్వు చెప్పు, ఏం కావాలి?", lang: "tanglish" }),
    { message: "nuvvu ela unnav?", lang: "tanglish" });
  assert.equal(json.lang, "tanglish");
  assert.ok(!/[ఀ-౿]/.test(json.display), "display must be Roman for Tanglish");
  assert.ok(/[ఀ-౿]/.test(json.speech), "speech must be Telugu script for Tanglish");
  assert.match(calls[0].body.systemInstruction.parts[0].text, /'tanglish'/);
});

test("Telugu script in -> Telugu script out", async () => {
  const { json } = await chat(j({ display: "చెప్పు, ఏంటి డౌట్?", speech: "చెప్పు, ఏంటి డౌట్?", lang: "te" }), { message: "నాకు ఒక డౌట్ ఉంది", lang: "te" });
  assert.equal(json.lang, "te");
  assert.ok(/[ఀ-౿]/.test(json.display));
});

test("Hindi in -> Devanagari out", async () => {
  const { json } = await chat(j({ display: "बिल्कुल, बताइए क्या चाहिए?", speech: "बिल्कुल, बताइए क्या चाहिए?", lang: "hi" }), { message: "मुझे मदद चाहिए", lang: "hi" });
  assert.equal(json.lang, "hi");
  assert.ok(/[ऀ-ॿ]/.test(json.display));
});

test("mixed input is passed to the model with the mirroring rules and the hint", async () => {
  const { json, calls } = await chat(j({ display: "Sure, explain chesta: ee concept simple ga untundi.", speech: "Sure, explain చేస్తా: ఈ concept simple గా ఉంటుంది.", lang: "tanglish" }),
    { message: "assignment lo ee doubt explain cheyyi please", lang: "tanglish" });
  assert.equal(json.lang, "tanglish");
  assert.match(calls[0].body.systemInstruction.parts[0].text, /Mixed input: mix the languages/);
});

test("plain-text model output still works: only {reply} is returned", async () => {
  const { res, json } = await chat("Plain answer, no JSON.", { message: "hi" });
  assert.equal(res.status, 200);
  assert.deepEqual(json, { reply: "Plain answer, no JSON." });
});

test("unusable broken JSON from the model becomes a clean error, not raw JSON on screen", async () => {
  const { res, json } = await chat('{"foo": 1, "bar"', { message: "hi" });
  assert.equal(res.status, 502);
  assert.equal(json.error, "bad_model_output");
});

test("an invalid lang value from the client is ignored, not forwarded", async () => {
  const { calls } = await chat(j({ display: "ok", speech: "ok", lang: "en" }), { message: "hi", lang: "<script>alert(1)</script>" });
  assert.ok(!calls[0].body.systemInstruction.parts[0].text.includes("<script>"));
  assert.ok(!/detected the user's latest message/.test(calls[0].body.systemInstruction.parts[0].text));
});
