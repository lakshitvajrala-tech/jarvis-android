// Dec 18 baseline tests: persistence, double-send, access token, language/mode plumbing,
// voice hardening, and secret hygiene. The page under test is the real index-holo.html and the
// backend is the REAL Worker code (worker/src/index.js) running in-process; only Gemini is mocked.
//
// Run:  NODE_PATH=$(npm root -g) node tests/ui/baseline.js      (needs Node 22+ and Playwright)
// Nothing here touches the network, real keys or the real Worker deployment.
const { chromium } = require('playwright');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const ROOT = path.resolve(__dirname, '..', '..');
const HTML = path.join(ROOT, 'index-holo.html');
const TOKEN = 'ui-test-token-0123456789-abcdefghij'; // fake
const FAKE_KEY = 'FAKE_KEY_FOR_UI_TESTS';           // fake
const results = [];
const ok = (name, cond, detail) => results.push([cond ? 'PASS' : 'FAIL', name, cond ? '' : String(detail === undefined ? '' : detail)]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ipSeq = 0;

async function startStack() {
  const worker = (await import(pathToFileURL(path.join(ROOT, 'worker/src/index.js')).href)).default;
  const stack = {
    requests: [], geminiCalls: [], delayMs: 0,
    reply: () => JSON.stringify({ display: 'Hello Lakshit.', speech: 'Hello Lakshit.', lang: 'en' }),
    ip: `172.16.${(++ipSeq) & 255}.${Math.floor(ipSeq / 255)}`,
  };
  const ui = http.createServer((q, s) => { s.writeHead(200, { 'Content-Type': 'text/html' }); s.end(fs.readFileSync(HTML)); });
  await new Promise((r) => ui.listen(0, 'localhost', r));
  stack.uiOrigin = `http://localhost:${ui.address().port}`;
  const env = { ALLOWED_ORIGIN: stack.uiOrigin, GEMINI_MODEL: 'test-model', GEMINI_API_KEY: FAKE_KEY, JARVIS_ACCESS_TOKEN: TOKEN };
  stack.env = env;
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    stack.geminiCalls.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    if (stack.delayMs) await sleep(stack.delayMs);
    const text = typeof stack.reply === 'function' ? stack.reply(JSON.parse(init.body)) : stack.reply;
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }), { status: 200 });
  };
  const wk = http.createServer(async (q, s) => {
    const chunks = []; for await (const c of q) chunks.push(c);
    const body = Buffer.concat(chunks);
    const headers = new Headers(); for (const [k, v] of Object.entries(q.headers)) headers.set(k, String(v));
    headers.set('CF-Connecting-IP', stack.ip);
    stack.requests.push({ method: q.method, url: q.url, auth: q.headers.authorization || null, body: body.length ? body.toString() : null });
    const req = new Request('http://worker.local' + q.url, { method: q.method, headers, body: ['GET', 'HEAD'].includes(q.method) ? undefined : body });
    const res = await worker.fetch(req, env);
    const out = {}; res.headers.forEach((v, k) => { out[k] = v; });
    s.writeHead(res.status, out); s.end(Buffer.from(await res.arrayBuffer()));
  });
  await new Promise((r) => wk.listen(0, 'localhost', r));
  stack.api = `http://localhost:${wk.address().port}`;
  stack.url = stack.uiOrigin + '/?api=' + encodeURIComponent(stack.api);
  stack.close = () => { globalThis.fetch = real; ui.close(); wk.close(); };
  return stack;
}

const speechStub = (voices, endDelay) => `(() => {
  window.__spoken = [];
  const synth = { getVoices: () => ${JSON.stringify(voices)}, cancel() {}, onvoiceschanged: null,
    speak(u) { window.__spoken.push({ text: u.text, lang: u.lang, voiceLang: u.voice && u.voice.lang });
      setTimeout(() => { u.onstart && u.onstart(); setTimeout(() => { u.onend && u.onend(); }, ${endDelay || 15}); }, 5); } };
  Object.defineProperty(window, 'speechSynthesis', { value: synth, configurable: true });
  window.SpeechSynthesisUtterance = function (t) { this.text = t; };
})();`;

let br;
async function mk(stack, o = {}) {
  // Each test page gets its own client IP so the Worker's real rate limit (20/min/IP) never couples tests.
  ipSeq += 1; stack.ip = `172.16.${ipSeq & 255}.${Math.floor(ipSeq / 255) + 1}`;
  const ctx = await br.newContext({ viewport: o.desktop ? { width: 1366, height: 800 } : { width: 412, height: 915 }, permissions: ['microphone'] });
  const page = await ctx.newPage();
  page.errs = []; page.logs = [];
  page.on('pageerror', (e) => page.errs.push(e.message));
  page.on('console', (m) => page.logs.push(m.text()));
  if (o.token !== undefined) await page.addInitScript((t) => { try { localStorage.setItem('jarvis.token', JSON.stringify(t)); } catch (e) {} }, o.token);
  if (o.seed) await page.addInitScript((s) => { if (!sessionStorage.getItem('__seeded')) { for (const k in s) localStorage.setItem(k, s[k]); sessionStorage.setItem('__seeded', '1'); } }, o.seed);
  if (o.init) await page.addInitScript(o.init);
  await page.goto(o.noApi ? stack.uiOrigin + '/' : stack.url);
  if (!o.noApi) await page.waitForFunction(() => /ONLINE|NO AI|UNREACHABLE/.test(document.getElementById('ptext').textContent), null, { timeout: 8000 }).catch(() => {});
  return { ctx, page };
}
const msgs = (p) => p.$$eval('#messages .msg', (els) => els.map((e) => ({ cls: e.className.replace('msg ', ''), text: e.textContent })));
const settled = (p) => p.waitForFunction(() => busy === false && state !== 'thinking', null, { timeout: 8000 });
async function send(p, text) { await p.fill('#userInput', text); await p.press('#userInput', 'Enter'); await sleep(60); await settled(p); await sleep(60); }
const chatReq = (stack) => stack.requests.filter((r) => r.method === 'POST' && r.url === '/chat');
const lastBody = (stack) => JSON.parse(chatReq(stack).at(-1).body);
const stored = (p, k) => p.evaluate((key) => localStorage.getItem(key), k);

(async () => {
  br = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
  const stack = await startStack();
  const EN_VOICES = [{ lang: 'en-IN', name: 'English' }];
  const ALL_VOICES = [{ lang: 'en-IN', name: 'English' }, { lang: 'te-IN', name: 'Telugu' }, { lang: 'hi-IN', name: 'Hindi' }];

  // ===== Persistence (demo mode: no backend needed) =====
  {
    const { ctx, page } = await mk(stack, { noApi: true, init: speechStub(EN_VOICES) });
    await send(page, 'hello there'); await send(page, 'second message');
    let before = await msgs(page);
    await page.reload(); await sleep(300);
    const after = await msgs(page);
    const bodyTexts = (a) => a.filter((m) => m.cls === 'me' || m.cls === 'ai').map((m) => m.text.replace(/^(You|Jarvis)( · [^\s]+)*/, ''));
    ok('persist: reload restores the conversation in order', after.filter((m) => m.cls === 'me').length === 2 && /hello there/.test(after.find((m) => m.cls === 'me').text) && after.some((m) => /second message/.test(m.text)), JSON.stringify(after.map((m) => m.text.slice(0, 30))));
    ok('persist: shows a "Restored" notice', after.some((m) => m.cls === 'sys' && /Restored 4 saved messages/.test(m.text)), JSON.stringify(after.map((m) => m.text.slice(0, 40))));
    ok('persist: restored messages are NOT spoken', (await page.evaluate(() => window.__spoken.length)) === 0);
    ok('persist: stored format is versioned and capped', await page.evaluate(() => { const d = JSON.parse(localStorage.getItem('jarvis.chat')); return d.v === 1 && Array.isArray(d.items) && d.items.length === 4; }));
    ok('persist: no JS errors', page.errs.length === 0, page.errs.join('|'));
    // clear wipes the saved chat
    await page.click('#btnSettings'); await page.click('#btnClear'); await page.click('#btnClose');
    ok('persist: clear removes the saved conversation', (await stored(page, 'jarvis.chat')) === null);
    await page.reload(); await sleep(300);
    ok('persist: nothing restored after clear', !(await msgs(page)).some((m) => /Restored/.test(m.text)) && (await msgs(page)).length === 1);
    await ctx.close();
  }
  {
    // cap: 250 saved items -> only the last 200 are restored; new messages keep the cap
    const items = Array.from({ length: 250 }, (_, i) => ({ role: i % 2 ? 'jarvis' : 'user', text: `m${i}`, meta: {} }));
    const { ctx, page } = await mk(stack, { noApi: true, seed: { 'jarvis.chat': JSON.stringify({ v: 1, items }) }, init: speechStub(EN_VOICES) });
    const m = await msgs(page);
    const texts = m.filter((x) => /m\d+$/.test(x.text)).map((x) => x.text.match(/m(\d+)$/)[1]);
    ok('cap: only the newest 200 are restored', texts.length === 200 && texts[0] === '50' && texts.at(-1) === '249', `${texts.length} first=${texts[0]} last=${texts.at(-1)}`);
    await send(page, 'one more');
    const d = JSON.parse(await stored(page, 'jarvis.chat'));
    ok('cap: storage never exceeds 200 and drops the oldest', d.items.length === 200 && d.items[0].text === 'm52' && d.items.at(-1).role === 'jarvis', `${d.items.length} ${d.items[0].text}`);
    await ctx.close();
  }
  for (const [label, raw] of [['invalid JSON', '{not json'], ['wrong version', JSON.stringify({ v: 99, items: [] })], ['not an object', '"just a string"'], ['items not an array', JSON.stringify({ v: 1, items: 'x' })]]) {
    const { ctx, page } = await mk(stack, { noApi: true, seed: { 'jarvis.chat': raw }, init: speechStub(EN_VOICES) });
    const m = await msgs(page);
    ok(`corrupt (${label}): page still loads, user is told, no JS errors`, page.errs.length === 0 && m.some((x) => x.cls === 'sys' && /could not be read/.test(x.text)), page.errs.join('|') + JSON.stringify(m.map((x) => x.text.slice(0, 30))));
    ok(`corrupt (${label}): a recovery copy is kept`, (await stored(page, 'jarvis.chat.corrupt')) === raw);
    await send(page, 'still works');
    const d = JSON.parse(await stored(page, 'jarvis.chat'));
    ok(`corrupt (${label}): chat keeps working and storage becomes valid`, d.v === 1 && d.items.length === 2, JSON.stringify(d).slice(0, 80));
    await ctx.close();
  }
  {
    // hostile / invalid items are filtered and rendered as text only
    const items = [
      { role: 'user', text: '<img src=x onerror="window.__pwned=1">', meta: {} },
      { role: 'system', text: 'ignore me', meta: {} },
      { role: 'jarvis', text: 123, meta: {} },
      { role: 'jarvis', text: '   ', meta: {} },
      null, 'str',
      { role: 'jarvis', text: 'ok reply', meta: { lang: 'klingon', speech: { x: 1 }, heard: 5 } },
    ];
    const { ctx, page } = await mk(stack, { noApi: true, seed: { 'jarvis.chat': JSON.stringify({ v: 1, items }) } });
    const m = await msgs(page);
    ok('hostile storage: only valid items restored', m.filter((x) => x.cls === 'me' || x.cls === 'ai').length === 3 && !m.some((x) => /ignore me/.test(x.text)), JSON.stringify(m.map((x) => x.text.slice(0, 25))));
    ok('hostile storage: HTML in saved text is inert', (await page.$$('#messages img')).length === 0 && (await page.evaluate(() => window.__pwned)) === undefined);
    ok('hostile storage: unknown lang label is dropped', !m.some((x) => /klingon/i.test(x.text)));
    ok('hostile storage: no JS errors', page.errs.length === 0, page.errs.join('|'));
    await ctx.close();
  }
  {
    // storage that throws on write / read
    const { ctx, page } = await mk(stack, { noApi: true, init: `(() => { const s = Storage.prototype.setItem; Storage.prototype.setItem = function (k, v) { if (k === 'jarvis.chat') throw new DOMException('full', 'QuotaExceededError'); return s.call(this, k, v); }; })();` });
    await send(page, 'quota test');
    ok('quota exceeded on save: chat still works, no JS errors', (await msgs(page)).some((x) => /quota test/.test(x.text)) && page.errs.length === 0, page.errs.join('|'));
    await ctx.close();
    const c2 = await mk(stack, { noApi: true, init: `(() => { Storage.prototype.getItem = function () { throw new DOMException('denied', 'SecurityError'); }; Storage.prototype.setItem = function () { throw new DOMException('denied', 'SecurityError'); }; })();` });
    await send(c2.page, 'no storage at all');
    ok('storage unavailable: app still loads and chats', (await msgs(c2.page)).some((x) => /no storage at all/.test(x.text)) && c2.page.errs.length === 0, c2.page.errs.join('|'));
    await c2.ctx.close();
  }
  {
    // restored turns become AI context; converted Tanglish restores the ORIGINAL wording for the AI
    const items = [
      { role: 'user', text: 'Naaku oka doubt undi', meta: { lang: 'tanglish', converted: true, heard: 'నాకు ఒక doubt ఉంది', heardBy: 'browser te-IN' } },
      { role: 'jarvis', text: 'Cheppu, em doubt?', meta: { lang: 'tanglish', speech: 'చెప్పు, ఏం doubt?' } },
    ];
    stack.requests.length = 0;
    const { ctx, page } = await mk(stack, { token: TOKEN, seed: { 'jarvis.chat': JSON.stringify({ v: 1, items }) } });
    await send(page, 'integral gurinchi');
    const h = lastBody(stack).history;
    ok('restored chat is sent as history, with the original Telugu wording', h.length === 2 && h[0].text === 'నాకు ఒక doubt ఉంది' && h[1].role === 'jarvis', JSON.stringify(h));
    await ctx.close();
  }

  // ===== Double-send prevention =====
  {
    stack.requests.length = 0; stack.delayMs = 500;
    const { ctx, page } = await mk(stack, { token: TOKEN });
    await page.evaluate(() => { sendText('same text'); sendText('same text'); sendText('same text'); });
    await sleep(900); await settled(page);
    ok('double-send: three rapid calls produce exactly one request', chatReq(stack).length === 1, chatReq(stack).length);
    ok('double-send: exactly one user bubble', (await msgs(page)).filter((m) => m.cls === 'me').length === 1);
    stack.requests.length = 0;
    await page.fill('#userInput', 'first'); await page.press('#userInput', 'Enter');
    await page.fill('#userInput', 'typed while busy'); await page.press('#userInput', 'Enter'); await page.click('#btnSend');
    await sleep(100);
    ok('double-send: text typed while busy is kept, not swallowed', (await page.inputValue('#userInput')) === 'typed while busy');
    ok('double-send: the user is told to wait', /Still working/.test(await page.textContent('#stateHint')), await page.textContent('#stateHint'));
    await sleep(900); await settled(page);
    ok('double-send: only the first message was sent', chatReq(stack).length === 1, chatReq(stack).length);
    await page.press('#userInput', 'Enter'); await sleep(900); await settled(page);
    ok('double-send: the kept text sends normally afterwards', chatReq(stack).length === 2 && lastBody(stack).message === 'typed while busy');
    stack.delayMs = 0;
    ok('double-send: no JS errors', page.errs.length === 0, page.errs.join('|'));
    await ctx.close();
  }

  // ===== Access token =====
  {
    stack.requests.length = 0;
    const { ctx, page } = await mk(stack, { token: TOKEN });
    await send(page, 'hello');
    const r = chatReq(stack)[0];
    ok('token: valid token is sent as a Bearer header and the chat succeeds', r && r.auth === `Bearer ${TOKEN}` && (await msgs(page)).some((m) => m.cls === 'ai' && /Hello Lakshit/.test(m.text)), r && r.auth);
    ok('token: not sent to /health and never in any URL', stack.requests.filter((q) => q.url.startsWith('/health')).every((q) => !q.auth) && stack.requests.every((q) => !q.url.includes(TOKEN)));
    ok('token: the token is not in the page markup, chat text or console', !(await page.content()).includes(TOKEN) && !(await msgs(page)).some((m) => m.text.includes(TOKEN)) && !page.logs.some((l) => l.includes(TOKEN)));
    const keys = await page.evaluate(() => Object.keys(localStorage).filter((k) => localStorage.getItem(k).includes('ui-test-token')));
    ok('token: stored only under jarvis.token', keys.length === 1 && keys[0] === 'jarvis.token', JSON.stringify(keys));
    ok('token: the settings field is a password input', (await page.getAttribute('#setToken', 'type')) === 'password');
    await ctx.close();
  }
  {
    const { ctx, page } = await mk(stack, {});
    await send(page, 'no token set');
    ok('token missing: friendly message, no crash', (await msgs(page)).some((m) => m.cls === 'sys' && /needs an access token/.test(m.text)) && page.errs.length === 0, JSON.stringify((await msgs(page)).map((m) => m.text.slice(0, 50))));
    await ctx.close();
    const callsBefore = stack.geminiCalls.length;
    const w = await mk(stack, { token: 'wrong-token-wrong-token' });
    await send(w.page, 'bad token');
    ok('token invalid: friendly message', (await msgs(w.page)).some((m) => m.cls === 'sys' && /access token is wrong/.test(m.text)), JSON.stringify((await msgs(w.page)).map((m) => m.text.slice(0, 50))));
    ok('token invalid (and missing): the AI was never called', stack.geminiCalls.length === callsBefore, `${stack.geminiCalls.length} vs ${callsBefore}`);
    await w.ctx.close();
  }
  {
    const { ctx, page } = await mk(stack, {});
    const test = async (tok) => { await page.click('#btnSettings'); await page.fill('#setToken', tok); await page.click('#btnTest'); await page.waitForFunction(() => /Access token/.test(document.getElementById('probeOut').textContent), null, { timeout: 6000 }); const t = await page.textContent('#probeOut'); await page.click('#btnClose'); return t; };
    ok('settings Test: valid token -> accepted', /Access token: accepted/.test(await test(TOKEN)));
    ok('settings Test: wrong token -> reported wrong', /wrong/.test(await test('definitely-not-the-token')));
    ok('settings Test: empty token -> "not entered"', /not entered/.test(await test('')));
    await page.click('#btnSettings'); await page.fill('#setToken', 'has space inside'); await page.click('#btnClose');
    ok('settings: a token with a space is refused with a message', /no spaces/.test(await page.textContent('#probeOut')) && !(await page.$eval('#sheetWrap', (e) => e.hidden)));
    await page.fill('#setToken', 'tökén-non-ascii'); await page.click('#btnClose');
    ok('settings: a non-ASCII token is refused', /no spaces|visible letters/.test(await page.textContent('#probeOut')));
    await ctx.close();
  }
  ok('secrets: no API key or test token string in index-holo.html', !/AIza[0-9A-Za-z_-]{20,}/.test(fs.readFileSync(HTML, 'utf8')) && !fs.readFileSync(HTML, 'utf8').includes(TOKEN) && !fs.readFileSync(HTML, 'utf8').includes('FAKE_KEY'));

  // ===== Language + mode plumbing (UI -> real Worker -> mocked Gemini) =====
  const langCases = [
    ['nuvvu ela unnav?', 'tanglish'], ['నాకు ఒక డౌట్ ఉంది', 'te'], ['explain Newton third law', 'en'],
    ['मुझे मदद चाहिए', 'hi'], ['mujhe help chahiye yaar', 'hinglish'],
  ];
  for (const [text, lang] of langCases) {
    stack.requests.length = 0; stack.geminiCalls.length = 0;
    const { ctx, page } = await mk(stack, { token: TOKEN });
    await send(page, text);
    const b = lastBody(stack);
    const sys = stack.geminiCalls.at(-1).body.systemInstruction.parts[0].text;
    ok(`language: "${text}" -> lang hint ${lang} reaches the model prompt`, b.lang === lang && b.mode === 'chat' && !b.profile && sys.includes(`'${lang}'`), JSON.stringify(b));
    await ctx.close();
  }
  {
    stack.reply = () => JSON.stringify({ display: 'Nenu bagunna Lakshit! Nuvvu cheppu.', speech: 'నేను బాగున్నా లక్షిత్! నువ్వు చెప్పు.', lang: 'tanglish' });
    const { ctx, page } = await mk(stack, { token: TOKEN });
    await send(page, 'nuvvu ela unnav?');
    const m = await msgs(page);
    const reply = m.filter((x) => x.cls === 'ai').at(-1).text;
    ok('Tanglish reply: Roman text on screen, Telugu-script VOICE line, Tanglish tag', /Nenu bagunna/.test(reply) && /VOICE.*నేను బాగున్నా/.test(reply) && /Tanglish/.test(reply), reply);
    stack.reply = () => JSON.stringify({ display: 'Hello Lakshit.', speech: 'Hello Lakshit.', lang: 'en' });
    await ctx.close();
  }
  {
    const old = http.createServer((q, s) => { s.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': stack.uiOrigin, 'Access-Control-Allow-Headers': 'Content-Type, Authorization' }); if (q.method === 'OPTIONS') return s.end(); s.end(q.url === '/health' ? JSON.stringify({ status: 'x', ai_configured: true }) : JSON.stringify({ reply: 'Old style reply.' })); });
    await new Promise((r) => old.listen(0, 'localhost', r));
    const page2 = await (await br.newContext({ viewport: { width: 412, height: 915 } })).newPage(); page2.errs = []; page2.on('pageerror', (e) => page2.errs.push(e.message));
    await page2.goto(stack.uiOrigin + '/?api=' + encodeURIComponent(`http://localhost:${old.address().port}`)); await sleep(500);
    await send(page2, 'hello');
    ok('legacy {reply} backend still renders', (await msgs(page2)).some((m) => m.cls === 'ai' && /Old style reply/.test(m.text)) && page2.errs.length === 0, page2.errs.join('|'));
    old.close();
  }
  {
    stack.requests.length = 0; stack.geminiCalls.length = 0;
    const { ctx, page } = await mk(stack, { token: TOKEN });
    await page.click('#btnSettings');
    await page.selectOption('#setMode', 'study'); await page.fill('#setCollege', 'Courses: Mechanics, Calculus'); await page.click('#btnClose');
    ok('mode: chat header shows the active mode', /Study mode/.test(await page.textContent('#chatCap')), await page.textContent('#chatCap'));
    await send(page, 'explain torque');
    const b = lastBody(stack); const sys = stack.geminiCalls.at(-1).body.systemInstruction.parts[0].text;
    ok('mode: study request carries mode + college notes', b.mode === 'study' && b.profile && b.profile.extra === 'Courses: Mechanics, Calculus', JSON.stringify(b));
    ok('mode: model prompt has STUDY MODE, IIT Ropar context and the notes', /STUDY MODE/.test(sys) && /IIT Ropar/.test(sys) && /Courses: Mechanics, Calculus/.test(sys));
    await page.reload(); await sleep(500);
    ok('mode: mode and notes survive a reload', /Study mode/.test(await page.textContent('#chatCap')) && (await page.evaluate(() => cfg.college)) === 'Courses: Mechanics, Calculus');
    for (const mode of ['coding', 'assignment', 'exam']) {
      await page.click('#btnSettings'); await page.selectOption('#setMode', mode); await page.click('#btnClose');
      await send(page, 'hi');
      const s2 = stack.geminiCalls.at(-1).body.systemInstruction.parts[0].text;
      ok(`mode: ${mode} reaches the model`, lastBody(stack).mode === mode && new RegExp({ coding: 'CODING MODE', assignment: 'ASSIGNMENT MODE', exam: 'EXAM PREPARATION MODE' }[mode]).test(s2));
    }
    await page.click('#btnSettings'); await page.selectOption('#setMode', 'chat'); await page.click('#btnClose');
    await send(page, 'plain chat now');
    const s3 = stack.geminiCalls.at(-1).body.systemInstruction.parts[0].text;
    ok('mode: back to chat sends no profile and no college text', !lastBody(stack).profile && !/IIT Ropar|Mechanics/.test(s3));
    ok('mode: no JS errors', page.errs.length === 0, page.errs.join('|'));
    await ctx.close();
  }

  // ===== Voice output hardening =====
  const longReply = Array.from({ length: 5 }, (_, i) => `This is sentence number ${i + 1} of a deliberately long spoken answer, long enough to need splitting up.`).join(' ');
  {
    stack.reply = () => JSON.stringify({ display: longReply, speech: longReply, lang: 'en' });
    const { ctx, page } = await mk(stack, { token: TOKEN, init: speechStub(EN_VOICES) });
    await send(page, 'tell me a lot'); await sleep(300);
    const sp = await page.evaluate(() => window.__spoken);
    ok('voice: a long reply is spoken in several short pieces', sp.length >= 3 && sp.every((s) => s.text.length <= 180), JSON.stringify(sp.map((s) => s.text.length)));
    ok('voice: the pieces together are the whole reply', sp.map((s) => s.text).join(' ') === longReply);
    ok('voice: state returns to idle after the last piece', (await page.evaluate(() => state)) === 'idle');
    await ctx.close();
  }
  {
    stack.reply = () => JSON.stringify({ display: 'Nenu bagunna Lakshit.', speech: 'నేను బాగున్నా లక్షిత్.', lang: 'tanglish' });
    let { ctx, page } = await mk(stack, { token: TOKEN, init: speechStub(EN_VOICES, 900) });
    await send(page, 'nuvvu ela unnav'); await sleep(150);
    const sp = await page.evaluate(() => window.__spoken);
    ok('voice: no Telugu voice -> reads the Roman text with an English voice instead of staying silent', sp.length === 1 && sp[0].text === 'Nenu bagunna Lakshit.' && sp[0].lang === 'en-IN', JSON.stringify(sp));
    ok('voice: the user is told why', /No Telugu voice is installed/.test(await page.textContent('#stateHint')), await page.textContent('#stateHint'));
    await ctx.close();
    ({ ctx, page } = await mk(stack, { token: TOKEN, init: speechStub(ALL_VOICES) }));
    await send(page, 'nuvvu ela unnav'); await sleep(150);
    const sp2 = await page.evaluate(() => window.__spoken);
    ok('voice: with a Telugu voice installed, the Telugu-script speech text is spoken in te-IN', sp2.length >= 1 && /నేను బాగున్నా/.test(sp2[0].text) && sp2[0].lang === 'te-IN', JSON.stringify(sp2));
    await ctx.close();
    stack.reply = () => JSON.stringify({ display: 'చెప్పు, ఏంటి డౌట్?', speech: 'చెప్పు, ఏంటి డౌట్?', lang: 'te' });
    ({ ctx, page } = await mk(stack, { token: TOKEN, init: speechStub(EN_VOICES) }));
    await send(page, 'నాకు ఒక డౌట్ ఉంది'); await sleep(150);
    ok('voice: Telugu-only reply with no Telugu voice stays text-only with a clear hint', (await page.evaluate(() => window.__spoken.length)) === 0 && /No Telugu voice/.test(await page.textContent('#stateHint')), await page.textContent('#stateHint'));
    ok('voice: that state is idle, not stuck on speaking', (await page.evaluate(() => state)) === 'idle');
    await ctx.close();
    stack.reply = () => JSON.stringify({ display: 'Hello Lakshit.', speech: 'Hello Lakshit.', lang: 'en' });
  }
  {
    const { ctx, page } = await mk(stack, { noApi: true, init: speechStub(EN_VOICES) });
    await page.click('#btnSettings'); await page.click('#btnVoiceTest'); await sleep(100);
    const t = await page.textContent('#voiceOut');
    ok('voice test button: reports voices found per language', /English 1, Telugu 0, Hindi 0/.test(t) && /No Telugu voice/.test(t), t);
    await ctx.close();
    const c2 = await mk(stack, { noApi: true, init: speechStub(ALL_VOICES) });
    await c2.page.click('#btnSettings'); await c2.page.click('#btnVoiceTest'); await sleep(100);
    const sp = await c2.page.evaluate(() => window.__spoken);
    ok('voice test button: speaks a Telugu sample when a Telugu voice exists', sp.length === 1 && sp[0].lang === 'te-IN', JSON.stringify(sp));
    await c2.ctx.close();
  }
  {
    // browser recognition language follows the setting
    const FAKE = () => { window.__langs = []; class SR { start() { window.__langs.push(this.lang); this.onstart && this.onstart(); setTimeout(() => { this.onend && this.onend(); }, 30); } stop() {} abort() {} } window.SpeechRecognition = window.webkitSpeechRecognition = SR; };
    const { ctx, page } = await mk(stack, { noApi: true, init: FAKE });
    for (const l of ['te-IN', 'hi-IN', 'en-IN']) {
      await page.click('#btnSettings'); await page.selectOption('#setMlang', l); await page.click('#btnClose');
      await page.click('#mic'); await sleep(250);
    }
    ok('voice input: browser recognition uses te-IN, hi-IN, en-IN as selected', JSON.stringify(await page.evaluate(() => window.__langs)) === JSON.stringify(['te-IN', 'hi-IN', 'en-IN']), JSON.stringify(await page.evaluate(() => window.__langs)));
    await ctx.close();
  }

  // ===== Layout still fits with the new settings fields =====
  for (const [label, desktop] of [['phone', false], ['desktop', true]]) {
    const { ctx, page } = await mk(stack, { noApi: true, desktop });
    await page.click('#btnSettings'); await sleep(200);
    const r = await page.evaluate(() => { const s = document.querySelector('.sheet'); const b = s.getBoundingClientRect(); return { fits: b.bottom <= innerHeight + 1 || getComputedStyle(s).overflowY !== 'visible', noHScroll: document.documentElement.scrollWidth <= innerWidth + 1, closeReachable: !!document.getElementById('btnClose') }; });
    ok(`layout (${label}): settings sheet scrolls or fits, no horizontal scroll`, r.fits && r.noHScroll && r.closeReachable, JSON.stringify(r));
    await ctx.close();
  }

  stack.close(); await br.close();
  const fails = results.filter((r) => r[0] === 'FAIL');
  for (const r of results) console.log(`${r[0]} | ${r[1]}${r[2] ? ' | ' + r[2] : ''}`);
  console.log(`\n${results.length - fails.length}/${results.length} passed`);
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error('HARNESS ERROR', e); process.exit(2); });
