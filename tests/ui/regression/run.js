const { chromium } = require('playwright');
const http = require('http'), fs = require('fs'), path = require('path');
const ROOT = require('path').join(__dirname, '..', '..', '..');
const OUT = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'jarvis-shots-'));
const srv = http.createServer((q, s) => {
  const f = path.join(ROOT, q.url.split('?')[0] === '/' ? 'index-holo.html' : q.url.split('?')[0]);
  if (!fs.existsSync(f)) { s.writeHead(404); return s.end(); }
  s.writeHead(200, { 'Content-Type': 'text/html' }); s.end(fs.readFileSync(f));
});
function wav() { const n = 8000 * 0.4, b = Buffer.alloc(44 + n * 2); b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(8000, 24); b.writeUInt32LE(16000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40); for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin(i / 8) * 6000), 44 + i * 2); return b; }
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS' };
const results = []; const ok = (n, c, d) => { results.push([c ? 'PASS' : 'FAIL', n, d || '']); };

async function mockBackend(page, opts) {
  const calls = [];
  await page.route('https://jarvis.test/**', async route => {
    const u = new URL(route.request().url()); const m = route.request().method();
    if (m === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
    calls.push(m + ' ' + u.pathname);
    const j = (status, body) => route.fulfill({ status, headers: { ...CORS, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (u.pathname === '/health') return j(200, opts.health);
    if (u.pathname === '/chat') return opts.chat ? opts.chat(j, route) : j(200, { display: 'Sare Lakshit, reminder pedatha.', speech: 'సరే లక్షిత్, రిమైండర్ పెడతా.', lang: 'tanglish' });
    if (u.pathname === '/voice') return opts.voice ? opts.voice(j) : j(200, { transcript: 'repu 9 ki alarm pettu', user_lang: 'tanglish', display: 'Sare, 9 ki alarm pettesa.', speech: 'సరే, 9 కి అలారం పెట్టేశా.', lang: 'tanglish' });
    if (u.pathname === '/tts') return opts.tts ? opts.tts(j) : route.fulfill({ status: 200, headers: { ...CORS, 'Content-Type': 'audio/mpeg' }, body: wav() });
    return j(404, { error: 'not_found' });
  });
  return calls;
}

(async () => {
  await new Promise(r => srv.listen(8123, r));
  const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
  const BASE = 'http://localhost:8123/';

  // ---------- 1. demo mode, desktop + mobile, all states ----------
  for (const [name, vp, mobile] of [['desktop', { width: 1366, height: 800 }, false], ['mobile', { width: 412, height: 915 }, true]]) {
    const ctx = await browser.newContext({ viewport: vp, isMobile: mobile, hasTouch: mobile, deviceScaleFactor: mobile ? 2 : 1, locale: 'en-IN' });
    const page = await ctx.newPage(); const errs = []; page.on('pageerror', e => errs.push(e.message)); page.on('console', m => { if (m.type() === 'error' && !/fonts\.g|ERR_|Failed to load resource/.test(m.text())) errs.push(m.text()); });
    await page.goto(BASE); await page.waitForTimeout(600);
    for (const st of ['idle', 'listening', 'thinking', 'speaking']) {
      await page.evaluate(s => setState(s), st); await page.waitForTimeout(500);
      await page.screenshot({ path: `${OUT}/${name}-${st}.png` });
    }
    const ov = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: innerWidth, sh: document.documentElement.scrollHeight, ih: innerHeight }));
    ok(`${name}: no horizontal overflow`, ov.sw <= ov.iw, JSON.stringify(ov));
    const pill = await page.textContent('#ptext'); ok(`${name}: demo pill`, pill === 'DEMO MODE', pill);
    // language flows in demo mode
    await page.evaluate(() => setState('idle'));
    for (const [txt, tag] of [['repu morning meeting ki ready avvali', 'Tanglish'], ['నాకు సహాయం చెయ్యి', 'తెలుగు'], ['मौसम कैसा रहेगा', 'हिन्दी'], ['mujhe kal ka schedule batao', 'Hinglish'], ['what is on my schedule', 'English']]) {
      await page.fill('#userInput', txt); await page.press('#userInput', 'Enter'); await page.waitForTimeout(1100);
      const tags = await page.$$eval('.msg.me .tag', e => e.map(x => x.textContent)); ok(`${name}: tag for "${txt}"`, tags[tags.length - 1].endsWith(tag), tags[tags.length - 1]);
    }
    const speechLines = await page.$$eval('.speechline', e => e.map(x => x.textContent)); ok(`${name}: speech lines shown for Tanglish/Hinglish`, speechLines.length === 2 && /సరే లక్షిత్/.test(speechLines[0]), JSON.stringify(speechLines));
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${OUT}/${name}-chat.png`, fullPage: true });
    const sys = await page.$$eval('.msg.sys', e => e.map(x => x.textContent)); console.log(name, 'sys msgs:', JSON.stringify(sys), 'hint:', await page.textContent('#stateHint'));
    // settings sheet
    await page.click('#btnSettings'); await page.waitForTimeout(250); await page.screenshot({ path: `${OUT}/${name}-settings.png` });
    const sheetOv = await page.evaluate(() => { const s = document.querySelector('.sheet'); return s.scrollWidth <= s.clientWidth + 1; }); ok(`${name}: settings sheet no h-overflow`, sheetOv);
    await page.keyboard.press('Escape'); ok(`${name}: Escape closes sheet`, await page.evaluate(() => document.getElementById('sheetWrap').hidden));
    ok(`${name}: no JS errors`, errs.length === 0, errs.join(' | '));
    await ctx.close();
  }

  // ---------- 2. mocked full backend ----------
  {
    const ctx = await browser.newContext({ viewport: { width: 1366, height: 800 }, permissions: ['microphone'] });
    const page = await ctx.newPage(); const errs = []; page.on('pageerror', e => errs.push(e.message));
    const calls = await mockBackend(page, { health: { status: 'ok', model: 'test-model', ai_configured: true, features: { voice: true, tts: true } } });
    await page.goto(BASE + '?api=https://jarvis.test'); await page.waitForTimeout(900);
    ok('backend: pill online', (await page.textContent('#ptext')) === 'ONLINE · GEMINI', await page.textContent('#ptext'));
    ok('backend: voice in = Gemini audio, out = ElevenLabs', (await page.textContent('#vVin')) === 'Gemini audio' && (await page.textContent('#vVout')) === 'ElevenLabs', (await page.textContent('#vVin')) + ' / ' + (await page.textContent('#vVout')));
    ok('backend: ?api= stored', (await page.evaluate(() => localStorage.getItem('jarvis.api'))) === '"https://jarvis.test"');
    await page.fill('#userInput', 'repu meeting ki ready avvali'); await page.press('#userInput', 'Enter');
    await page.waitForFunction(() => document.querySelectorAll('.msg.ai').length >= 2, null, { timeout: 5000 });
    const states = []; for (let i = 0; i < 6; i++) { states.push(await page.evaluate(() => state)); await page.waitForTimeout(100); }
    ok('backend: ElevenLabs path used (/tts called, state reached speaking)', calls.includes('POST /tts') && states.includes('speaking'), calls.join(',') + ' states=' + states);
    const sl = await page.textContent('.msg.ai:last-child .speechline'); ok('backend: speech text is Telugu script, display is Tanglish', /సరే లక్షిత్/.test(sl) && /Sare Lakshit/.test(await page.textContent('.msg.ai:last-child')), sl);
    const body = await page.evaluate(() => 0);
    // Gemini audio input
    await page.waitForTimeout(800); await page.screenshot({ path: `${OUT}/backend-speaking.png` });
    await page.click('#mic'); await page.waitForTimeout(1500);
    ok('voice: recording started (state listening)', (await page.evaluate(() => state)) === 'listening');
    await page.screenshot({ path: `${OUT}/backend-listening.png` });
    await page.click('#mic'); await page.waitForTimeout(1500);
    ok('voice: /voice called after stop', calls.includes('POST /voice'), calls.join(','));
    const meTags = await page.$$eval('.msg.me', e => e.map(x => x.textContent)); ok('voice: transcript shown with Tanglish tag', /alarm pettu/.test(meTags[meTags.length - 1]) && /Tanglish/.test(meTags[meTags.length - 1]), meTags[meTags.length - 1]);
    // error mapping
    await page.unroute('https://jarvis.test/**');
    await mockBackend(page, { health: { status: 'ok', ai_configured: true, features: { voice: true, tts: true } }, chat: j => j(502, { error: 'model_not_found' }) });
    await page.fill('#userInput', 'hello there'); await page.press('#userInput', 'Enter'); await page.waitForTimeout(800);
    const sys = await page.$$eval('.msg.sys', e => e.map(x => x.textContent)); ok('error: model_not_found shows friendly text', sys.some(s => /Gemini model ID/.test(s)), JSON.stringify(sys));
    ok('error: state returns to idle', (await page.evaluate(() => state)) === 'idle');
    ok('backend: no JS errors', errs.length === 0, errs.join(' | '));
    await ctx.close();
  }

  // ---------- 3. current Worker (no features in /health): must fall back cleanly ----------
  {
    const ctx = await browser.newContext({ viewport: { width: 412, height: 915 }, isMobile: true });
    const page = await ctx.newPage(); const errs = []; page.on('pageerror', e => errs.push(e.message));
    const calls = await mockBackend(page, { health: { status: 'JARVIS worker online', model: 'gemini-3.8-flash', ai_configured: true }, chat: j => j(200, { reply: 'Good evening, Lakshit.' }) });
    await page.goto(BASE + '?api=https://jarvis.test'); await page.waitForTimeout(800);
    ok('old worker: voice in = browser, out = browser', /^Browser/.test(await page.textContent('#vVin')) && /^Browser/.test(await page.textContent('#vVout')), (await page.textContent('#vVin')) + ' / ' + (await page.textContent('#vVout')));
    await page.fill('#userInput', 'hello'); await page.press('#userInput', 'Enter'); await page.waitForTimeout(900);
    ok('old worker: {reply} still works', /Good evening, Lakshit/.test(await page.textContent('.msg.ai:last-child')));
    ok('old worker: /tts and /voice never called', !calls.includes('POST /tts') && !calls.includes('POST /voice'), calls.join(','));
    ok('old worker: no JS errors', errs.length === 0, errs.join(' | '));
    await ctx.close();
  }

  // ---------- 4. unreachable backend ----------
  {
    const ctx = await browser.newContext({ viewport: { width: 1366, height: 800 } }); const page = await ctx.newPage();
    await page.route('https://jarvis.test/**', r => r.abort());
    await page.goto(BASE + '?api=https://jarvis.test'); await page.waitForTimeout(900);
    ok('unreachable: red pill', (await page.textContent('#ptext')) === 'BACKEND UNREACHABLE', await page.textContent('#ptext'));
    await ctx.close();
  }
  // ---------- 5. XSS safety ----------
  {
    const ctx = await browser.newContext(); const page = await ctx.newPage(); let dialog = false; page.on('dialog', d => { dialog = true; d.dismiss(); });
    await mockBackend(page, { health: { status: 'ok', ai_configured: true }, chat: j => j(200, { display: '<img src=x onerror=alert(1)><b>bold</b>', lang: 'en' }) });
    await page.goto(BASE + '?api=https://jarvis.test'); await page.waitForTimeout(600);
    await page.fill('#userInput', 'xss'); await page.press('#userInput', 'Enter'); await page.waitForTimeout(900);
    ok('xss: reply rendered as text, no script', !dialog && (await page.$$('.msg.ai img')).length === 0);
    await ctx.close();
  }

  await browser.close(); srv.close();
  for (const r of results) console.log(r.join(' | '));
  console.log('\n' + results.filter(r => r[0] === 'PASS').length + '/' + results.length + ' passed');
})().catch(e => { console.error(e); process.exit(1); });
