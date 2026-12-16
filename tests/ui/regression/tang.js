const { chromium } = require('playwright');
const http = require('http'), fs = require('fs');
const srv = http.createServer((q, s) => { s.writeHead(200, { 'Content-Type': 'text/html' }); s.end(fs.readFileSync(require('path').join(__dirname, '..', '..', '..', 'index-holo.html'))); });
const res = []; const ok = (n, c, d) => res.push([c ? 'PASS' : 'FAIL', n, d || '']);
const FAKE = () => {
  window.__langs = [];
  class FakeSR { start() { window.__langs.push(this.lang); this.onstart && this.onstart(); setTimeout(() => { const r = [{ transcript: window.__say }]; r.isFinal = true; this.onresult && this.onresult({ results: [r] }); this.onend && this.onend(); }, 40); } stop() {} abort() {} }
  window.SpeechRecognition = window.webkitSpeechRecognition = FakeSR;
};
(async () => {
  await new Promise(r => srv.listen(8125, r));
  const br = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
  const ctx = await br.newContext({ viewport: { width: 412, height: 915 }, permissions: ['microphone'] });
  const p = await ctx.newPage(); const errs = []; p.on('pageerror', e => errs.push(e.message));
  await p.addInitScript(FAKE); await p.goto('http://localhost:8125/'); await p.waitForTimeout(400);

  // ---- A. converter unit cases ----
  const cases = [
    // Telugu-only
    ['నాకు ఒక సందేహం ఉంది', 'Naaku oka sandeham undi'],
    ['రేపు ఉదయం తొమ్మిది గంటలకు రిమైండర్ పెట్టు', 'Repu udayam tommidi gantalaku reminder pettu'],
    ['మీరు ఎలా ఉన్నారు', 'Meeru ela unnaaru'],
    ['నాకు ఏమి తెలియదు.', 'Naaku emi teliyadu.'],
    ['౯ గంటలకు', '9 gantalaku'],
    ['లక్షిత్', 'Lakshit'],
    // Telugu + English mixed (Latin words preserved)
    ['నాకు ఒక doubt ఉంది', 'Naaku oka doubt undi'],
    ['రేపు నాకు meeting ఉంది', 'Repu naaku meeting undi'],
    ['నాకు ఈ assignment submit చేయాలి', 'Naaku ee assignment submit cheyaali'],
    ['నా iPhone లో WhatsApp ఓపెన్ చెయ్యి', 'Naa iPhone lo WhatsApp open cheyyi'],
    // Telugu-script English loanwords
    ['నాకు డౌట్ ఉంది', 'Naaku doubt undi'],
    ['రేపు మీటింగ్‌కి వెళ్ళాలి', 'Repu meeting ki vellaali'],
    // English-only: untouched
    ['what is my schedule today', 'what is my schedule today'],
    ['Set an alarm for 7 AM', 'Set an alarm for 7 AM'],
    ['iPhone battery 20%', 'iPhone battery 20%'],
  ];
  for (const [inp, exp] of cases) {
    const got = await p.evaluate(t => teToTanglish(t), inp);
    ok(`convert: ${inp}`, got === exp, `got "${got}" expected "${exp}"`);
  }

  // ---- B. end-to-end with fake te-IN recogniser ----
  const say = async (txt) => { await p.evaluate(t => { window.__say = t; }, txt); await p.click('#mic'); await p.waitForTimeout(1400); };
  const lastUser = async () => p.$$eval('.msg.me', e => { const m = e[e.length - 1]; return { tag: m.querySelector('.tag').textContent, body: m.children[1].textContent, heard: m.querySelector('[data-heard]') ? m.querySelector('[data-heard]').textContent : null }; });

  // Telugu-only speech
  await say('నాకు ఒక సందేహం ఉంది'); let m = await lastUser();
  ok('e2e Telugu-only: shown as Tanglish', m.body === 'Naaku oka sandeham undi', m.body);
  ok('e2e Telugu-only: tag says Tanglish · converted', /Tanglish · converted/.test(m.tag), m.tag);
  ok('e2e Telugu-only: original recognised text shown as HEARD · browser te-IN', m.heard && /HEARD · browser te-IN/.test(m.heard) && /నాకు ఒక సందేహం ఉంది/.test(m.heard), m.heard);
  // Mixed
  await say('నాకు ఒక doubt ఉంది'); m = await lastUser();
  ok('e2e mixed: "Naaku oka doubt undi"', m.body === 'Naaku oka doubt undi', m.body);
  ok('e2e mixed: HEARD keeps original', m.heard && /doubt ఉంది/.test(m.heard), m.heard);
  // English-only
  await say('what is on my schedule'); m = await lastUser();
  ok('e2e English-only: unchanged, no conversion badge, no HEARD line', m.body === 'what is on my schedule' && !/converted/.test(m.tag) && m.heard === null, JSON.stringify(m));
  ok('e2e English-only: tagged English', /English/.test(m.tag), m.tag);
  // demo reply for converted speech is Tanglish with Telugu-script speech text
  const rep = await p.$$eval('.msg.ai', e => e.map(x => x.textContent));
  ok('e2e: reply to Telugu speech is Tanglish with VOICE line in Telugu script', rep.some(r => /Sare Lakshit/.test(r) && /VOICE.*సరే లక్షిత్/.test(r)), rep.slice(-4).join(' || '));

  // Recognition language stays te-IN, never en-IN
  const langs = await p.evaluate(() => window.__langs);
  ok('recognition language is te-IN for every start (never en-IN)', langs.length >= 3 && langs.every(l => l === 'te-IN'), JSON.stringify(langs));
  ok('default mlang setting is te-IN', (await p.evaluate(() => cfg.mlang)) === 'te-IN');

  // ---- C. setting: Telugu script transcript ----
  await p.click('#btnSettings'); await p.selectOption('#setTstyle', 'script'); await p.click('#btnClose'); await p.waitForTimeout(200);
  ok('setting persisted', (await p.evaluate(() => localStorage.getItem('jarvis.tstyle'))) === '"script"');
  await say('నాకు ఒక doubt ఉంది'); m = await lastUser();
  ok('script mode: Telugu script shown as recognised, no HEARD line', m.body === 'నాకు ఒక doubt ఉంది' && m.heard === null && !/converted/.test(m.tag), JSON.stringify(m));
  ok('script mode: tagged తెలుగు', /తెలుగు/.test(m.tag), m.tag);
  await p.click('#btnSettings'); await p.selectOption('#setTstyle', 'tanglish'); await p.click('#btnClose');
  // typed Telugu is never converted (only recognised speech)
  await p.fill('#userInput', 'నాకు సహాయం చెయ్యి'); await p.press('#userInput', 'Enter'); await p.waitForTimeout(1000); m = await lastUser();
  ok('typed Telugu is not converted', m.body === 'నాకు సహాయం చెయ్యి' && m.heard === null, JSON.stringify(m));
  // settings note distinguishes transliteration from recognition
  ok('settings note says transliteration, not recognition', /transliteration, not recognition/.test(await p.textContent('#sheetWrap')));
  await p.screenshot({ path: require('path').join(require('os').tmpdir(), 'tang-chat.png') });
  ok('no JS errors', errs.length === 0, errs.join('|'));
  await br.close(); srv.close();
  for (const r of res) console.log(r.join(' | ')); console.log(res.filter(r => r[0] === 'PASS').length + '/' + res.length + ' passed');
})().catch(e => { console.error(e); process.exit(1); });
