const { chromium } = require('playwright');
const http = require('http'), fs = require('fs');
const srv = http.createServer((q, s) => { s.writeHead(200, { 'Content-Type': 'text/html' }); s.end(fs.readFileSync(require('path').join(__dirname, '..', '..', '..', 'index-holo.html'))); });
const res = []; const ok = (n, c, d) => res.push([c ? 'PASS' : 'FAIL', n, d || '']);
(async () => {
  await new Promise(r => srv.listen(8124, r));
  const br = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
  const BASE = 'http://localhost:8124/';
  const mk = async (init) => { const c = await br.newContext({ viewport: { width: 412, height: 915 }, permissions: ['microphone'] }); const p = await c.newPage(); p.errs = []; p.on('pageerror', e => p.errs.push(e.message)); if (init) await p.addInitScript(init); await p.goto(BASE); await p.waitForTimeout(500); return [c, p]; };

  // 1. Test microphone button (fake device = continuous tone)
  let [c, p] = await mk();
  await p.click('#btnSettings'); await p.click('#btnMicTest'); await p.waitForTimeout(1000);
  ok('test mic: shows allowed + device', /Microphone allowed/.test(await p.textContent('#micOut')), await p.textContent('#micOut'));
  const w = await p.evaluate(() => parseFloat(document.getElementById('meterFill').style.width) || 0); ok('test mic: meter moves', w > 0, 'width=' + w);
  await p.waitForTimeout(4000); ok('test mic: final result', /Microphone works/.test(await p.textContent('#micOut')), await p.textContent('#micOut'));
  ok('test mic: no JS errors', p.errs.length === 0, p.errs.join('|')); await c.close();

  // 2. permission denied
  [c, p] = await mk(() => { navigator.mediaDevices.getUserMedia = () => Promise.reject(Object.assign(new Error('x'), { name: 'NotAllowedError' })); });
  await p.click('#mic'); await p.waitForTimeout(600);
  let sys = await p.$$eval('.msg.sys', e => e.map(x => x.textContent));
  ok('denied (browser SR path): clear instructions, state idle', sys.some(s => /Microphone is blocked.*Allow/.test(s)) && (await p.evaluate(() => state)) === 'idle', JSON.stringify(sys));
  await p.click('#btnSettings'); await p.click('#btnMicTest'); await p.waitForTimeout(400);
  ok('denied (test button): clear instructions', /Microphone is blocked/.test(await p.textContent('#micOut')), await p.textContent('#micOut')); await c.close();

  // 3. SR present but fails with network (typical headless / offline)
  [c, p] = await mk();
  await p.click('#mic'); await p.waitForTimeout(2500);
  sys = await p.$$eval('.msg.sys', e => e.map(x => x.textContent));
  const st = await p.evaluate(() => state); console.log('SR path result: state=' + st + ' sys=' + JSON.stringify(sys) + ' hint=' + await p.textContent('#stateHint'));
  ok('SR path: permission prompt passes and no JS error', p.errs.length === 0, p.errs.join('|')); await c.close();

  // 4. No SpeechRecognition at all -> record-demo with playback
  [c, p] = await mk(() => { delete window.SpeechRecognition; delete window.webkitSpeechRecognition; });
  await p.click('#btnSettings'); ok('record-demo: system panel label', (await p.evaluate(() => document.getElementById('vVin').textContent)) === 'Mic test (play back)'); await p.keyboard.press('Escape');
  await p.click('#mic'); await p.waitForTimeout(1500);
  ok('record-demo: listening', (await p.evaluate(() => state)) === 'listening');
  await p.click('#mic'); await p.waitForTimeout(1200);
  sys = await p.$$eval('.msg.sys', e => e.map(x => x.textContent));
  ok('record-demo: playback message + speaking/idle state', sys.some(s => /Microphone works\. Playing back/.test(s)), JSON.stringify(sys) + ' state=' + await p.evaluate(() => state));
  await p.screenshot({ path: require('path').join(require('os').tmpdir(), 'mic-demo.png') });
  ok('record-demo: no JS errors', p.errs.length === 0, p.errs.join('|')); await c.close();

  // 4b. insecure origin message (simulate)
  [c, p] = await mk(() => { Object.defineProperty(window, 'isSecureContext', { value: false }); });
  await p.click('#mic'); await p.waitForTimeout(400);
  sys = await p.$$eval('.msg.sys', e => e.map(x => x.textContent)); ok('insecure: explains https/localhost', sys.some(s => /secure page/.test(s)), JSON.stringify(sys)); await c.close();

  await br.close(); srv.close(); for (const r of res) console.log(r.join(' | ')); console.log(res.filter(r => r[0] === 'PASS').length + '/' + res.length + ' passed');
})().catch(e => { console.error(e); process.exit(1); });
