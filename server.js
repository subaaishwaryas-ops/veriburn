// VeriBurn backend. Run: npm install && npm start  ->  http://localhost:3000
// Auto-connects to the ESP32's USB serial port (CP210x / CH340 / FTDI), reconnects if replugged.
const express = require('express');
const { Engine, CFG } = require('./engine');
const chain = require('./chain');
const ai = require('./ai');
const twin = require('./twin'), physim = require('./ai/physim');

const PORT = process.env.PORT || 3000;
const app = express(); app.use(express.json()); app.use(express.static(__dirname + '/public'));
const clients = new Set();
const send = (ev, data) => { const m = `event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`; clients.forEach(r => r.write(m)); };

let SP = null; try { SP = require('serialport'); } catch (e) { /* optional */ }
let port = null, portPath = '', serialErr = '', manualOff = false;

// rolling window of live readings (about 2 minutes at 1 sample / 2 s)
const LIVE_N = 60, liveT = [], liveC = [];
let lastRaw = null, lastMs = 0, lastSrc = null;

// LED/buzzer feedback to the ESP32 over serial: S,<G|A|B|R> = live state, V,<PASS|REVIEW|FAIL|FAULT> = cycle verdict
function devWrite(s) {
  if (port && port.writable) { try { port.write(s + '\n'); } catch (e) { /* ignore */ } }
  else send('dev', { line: s });                     // browser Web Serial bridge: the page forwards it to the ESP32
}
const stateCode = sn => sn.state === 'FAULT' ? 'R' : (sn.state === 'RUNNING' ? (sn.inBand ? 'G' : 'A') : 'B');
let lastCode = '', lastCodeMs = 0;
function pushState() {
  const sn = snap(); send('state', sn);
  const code = stateCode(sn);
  if (code !== lastCode || Date.now() - lastCodeMs > 1500) { devWrite('S,' + code); lastCode = code; lastCodeMs = Date.now(); }
}
// ---------- EDGE AI: the ESP32 runs the same recorder + features + decision tree on the chip ----------
// It prints  E,...  heartbeats and  AI,...  at the end of each cycle. We attach that result to the cycle and check it against our own.
const edgeInfo = { alive: 0, modelBytes: 0, cycles: 0, agreeAll: 0, lastUs: 0, maxUs: 0 };
const edgeQ = [], waiting = [];                      // edgeQ: AI lines not yet used; waiting: cycles waiting for their AI line
const edgeAlive = () => Date.now() - edgeInfo.alive < 5000;
const CLS = ai.MODEL.classes, FEAT = ai.MODEL.features;
function parseAI(f) {                                // AI,id,verdict,cls,conf,us,dur,inBand,maxGap,intr,peak,sPk,cPk,modelBytes,f0..f10
  if (f.length < 14) return null;
  const n = i => Number(f[i]);
  return { verdict: f[2], clsIdx: n(3), cls: n(3) >= 0 ? CLS[n(3)] : 'sensor_fault', conf: n(4), us: n(5), dur: n(6), inBand: n(7), maxGap: n(8), intr: n(9),
    peak: n(10), sPk: n(11), cPk: n(12), modelBytes: n(13), feat: f.slice(14).map(Number), ts: Date.now() };
}
function onEdgeLine(ln) {                            // returns true if the line was an edge line
  const f = ln.split(',');
  if (f[0] === 'E') { edgeInfo.alive = Date.now(); if (f[2]) edgeInfo.modelBytes = Number(f[2]); return true; }
  if (f[0] === 'AI') {
    const a = parseAI(f); if (!a) return true;
    edgeInfo.alive = Date.now(); edgeInfo.modelBytes = a.modelBytes;
    while (edgeQ.length && Date.now() - edgeQ[0].ts > 5000) edgeQ.shift();
    edgeQ.push(a); drain(); return true;
  }
  return false;
}
function compare(c, e) {
  const a = c.ai, agree = { verdict: e.verdict === c.verdict, cls: a ? e.cls === a.cls : false, features: false };
  if (a && a.features && e.feat.length >= FEAT.length) agree.features = FEAT.every((k, i) => Math.abs((a.features[k] || 0) - e.feat[i]) <= 0.0015 + 1e-6 * Math.abs(e.feat[i]));
  else if (c.verdict === 'FAULT') agree.features = true;
  return agree;
}
function attach(c, e) {
  const info = e ? { present: true, verdict: e.verdict, cls: e.cls, conf: e.conf, us: e.us, modelBytes: e.modelBytes, dur: e.dur, inBand: e.inBand, agree: compare(c, e) }
                 : { present: false };
  if (!c.ai) c.ai = { model: 'edge-only', cls: 'sensor_fault', title: 'Not analysable: sensor fault', conf: 1, second: null, anomaly: { state: 'learning', n: 0, need: 4, reasons: [] }, features: {}, twin: { state: 'not-scored', reasons: [] } };
  c.ai.edge = info;
  if (e) { edgeInfo.cycles++; edgeInfo.lastUs = e.us; edgeInfo.maxUs = Math.max(edgeInfo.maxUs, e.us); if (info.agree.verdict && info.agree.cls && info.agree.features) edgeInfo.agreeAll++; }
}
function commit(c) { chain.append(c); twin.setUnit(chain.all(), CFG); send('cycle', { verdict: c.verdict }); devWrite('V,' + c.verdict); }
function drain() { while (waiting.length && edgeQ.length) { const w = waiting.shift(); clearTimeout(w.timer); attach(w.c, edgeQ.shift()); commit(w.c); } }
function finalize(c) {
  if (!edgeAlive()) { commit(c); return; }           // no ESP32 edge firmware: gateway-only (as before)
  if (edgeQ.length) { attach(c, edgeQ.shift()); commit(c); return; }
  const w = { c, timer: setTimeout(() => { const i = waiting.indexOf(w); if (i >= 0) waiting.splice(i, 1); attach(c, null); commit(c); }, 700) };
  waiting.push(w);                                   // simulator replay: the chip answers a few ms after the cycle ends
}
function sendCfg() {                                 // the chip applies the dashboard's burn rules between cycles
  if (edgeAlive()) devWrite(['C', CFG.lo, CFG.hi, CFG.start, CFG.end, CFG.req, CFG.gap, CFG.maxValid].join(','));
}
setInterval(sendCfg, 10000);

const engine = new Engine(c => {
  try { c.ai = ai.analyze(c, CFG, chain.all()); }          // AI annotation (advisory); the verdict itself stays rule-based
  catch (e) { console.error('[ai]', e.message); c.ai = null; }
  finalize(c);
});
twin.setUnit(chain.all(), CFG);
const snap = () => Object.assign(engine.snapshot(), {
  twin: engine.run && !engine.fault ? twin.live(engine.run.tr, CFG, engine.run.amb != null ? engine.run.amb : (Number(process.env.AMBIENT) || 28)) : null,
  live: { t: liveT, co: liveC }, coRaw: lastRaw, age: lastMs ? Math.round((Date.now() - lastMs) / 1000) : null, src: lastSrc,
  serial: { available: !!SP, connected: !!port, path: portPath, error: serialErr },
});
function push(t, s, c, raw, src) {
  liveT.push(t); liveC.push(c);
  while (liveT.length > LIVE_N) { liveT.shift(); liveC.shift(); }
  lastRaw = raw == null ? null : raw; lastMs = Date.now(); lastSrc = src;
  if (src === 'sim' && edgeAlive()) devWrite('X,' + (t === null ? 'nan' : t.toFixed(2)) + ',' + s + ',' + c);   // replay through the real chip
  engine.sample(t, s, c); pushState();
}
setInterval(pushState, 1000);   // keeps "data age" fresh on the page

// ---------- simulator (1 sample / 150 ms stands in for 2 s) ----------
const MID = (CFG.lo + CFG.hi) / 2, LOW = CFG.lo + (CFG.hi - CFG.lo) * 0.28, DIP = CFG.lo - 3;
const ramp = (a, b, n) => Array.from({ length: n }, (_, i) => a + (b - a) * (i + 1) / n);
const hold = (v, n) => Array.from({ length: n }, () => v + (Math.random() - .5) * 1.6);
const A0 = CFG.start - 3;
const phys = sc => () => physim.samples(sc, Math.floor(Math.random() * 1e6)).out;   // physics-based thermostat-heater cycle (ai/physim.js)
const SC = {
  normal: phys('normal'), degraded: phys('mild'), loss: phys('loss'),
  incomplete: () => [...ramp(A0, LOW, 3), ...hold(LOW, Math.max(2, Math.floor(CFG.req / CFG.dt * 0.35))), ...ramp(LOW, A0, 4)],   // short burn: well under the required dwell
  gap: () => [...ramp(A0, MID, 6), ...hold(MID, 12), ...hold(DIP, 8), ...hold(MID, 12), ...ramp(MID, A0, 8)],
  smoke: phys('normal'),
  fault: () => [...ramp(A0, MID, 6), ...hold(MID, 6), null, null, null, null, null, null],
};
let simTimer = null;
function play(name) {
  if (simTimer || !SC[name]) return { started: false, reason: 'Simulator already running.' };
  liveT.length = 0; liveC.length = 0; sendCfg();
  const T = SC[name](), n = T.length; let i = 0;
  simTimer = setInterval(() => {
    if (i >= n + 6) {
      clearInterval(simTimer); simTimer = null;
      if (name === 'fault') { engine.bad = 0; engine.fault = false; engine.prevRaw = null; engine.lastT = A0; send('state', snap()); }
      return;
    }
    const t = i < n ? T[i] : A0 - (i - n) * .1;
    let s = 3 + Math.random() * 4, c = 2 + Math.random() * 4;
    if (name === 'smoke' && i > 8 && i < n - 8) { s = 55 + Math.random() * 20; c = 48 + Math.random() * 15; }
    push(t === null ? null : Math.round(t * 10) / 10, Math.round(s), Math.round(c), null, 'sim'); i++;
  }, 80);
  return { started: true };
}

// ---------- ESP32 over USB serial ----------
function onLine(ln) {                    // sketch CSV: uptime_s,temp_C,smoke_idx,co_idx,running[,co_raw]
  ln = ln.trim(); send('raw', { line: ln.slice(0, 90) });
  if (onEdgeLine(ln)) return;            // E,... and AI,... lines from the on-chip AI
  if (simTimer) return;                  // simulator running: ignore real readings so the demo stays clean
  const f = ln.split(',').map(Number);
  if (f.length >= 4 && f.every(x => !isNaN(x))) push(f[1] < -90 ? null : f[1], f[2], f[3], f.length >= 6 ? f[5] : null, 'serial');
}
function openSerial(path) {
  if (!SP) return { ok: false, error: 'serialport is not installed (run: npm install serialport)' };
  if (port) return { ok: true, already: true, path: portPath };
  try {
    const sp = new SP.SerialPort({ path, baudRate: 115200 });
    port = sp; portPath = path; serialErr = ''; manualOff = false;
    sp.pipe(new SP.ReadlineParser({ delimiter: '\n' })).on('data', onLine);
    sp.on('open', () => { console.log('[serial] opened ' + path); setTimeout(sendCfg, 2500); send('raw', { line: 'port opened, waiting for data...' }); send('state', snap()); });
    sp.on('error', e => { console.error('[serial]', e.message); serialErr = e.message; send('raw', { line: 'SERIAL ERROR: ' + e.message }); if (port === sp) port = null; send('state', snap()); });
    sp.on('close', () => { if (port === sp) port = null; send('state', snap()); });
    return { ok: true, path };
  } catch (e) { port = null; serialErr = e.message; return { ok: false, error: e.message }; }
}
const KNOWN = ['10C4', '1A86', '0403'];      // Silicon Labs CP210x, CH340, FTDI
async function listPorts() { if (!SP) return []; try { return (await SP.SerialPort.list()).map(p => ({ path: p.path, name: p.manufacturer || p.friendlyName || '', vendorId: (p.vendorId || '').toUpperCase() })); } catch (e) { return []; } }
setInterval(async () => {                 // auto-connect and auto-reconnect
  if (!SP || port || manualOff || process.env.NO_AUTO) return;
  try {
    const L = await listPorts();
    const c = process.env.SERIAL_PORT ? L.find(p => p.path === process.env.SERIAL_PORT) : L.find(p => KNOWN.includes(p.vendorId));
    if (c) openSerial(c.path);
  } catch (e) { /* ignore */ }
}, 3000);

// ---------- API ----------
app.get('/api/stream', (q, r) => {
  r.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' }); r.flushHeaders();
  clients.add(r); r.write(`event: state\ndata: ${JSON.stringify(snap())}\n\n`);
  q.on('close', () => clients.delete(r));
});
app.get('/api/ports', async (q, r) => r.json(await listPorts()));
app.post('/api/serial', (q, r) => r.json(openSerial(q.body.path)));
app.post('/api/serial/disconnect', (q, r) => { manualOff = true; if (port) { try { port.close(); } catch (e) { /* ignore */ } port = null; } send('state', snap()); r.json({ ok: true }); });
app.post('/api/sample', (q, r) => {       // optional WiFi input from the ESP32
  const b = q.body || {};
  if (simTimer) return r.json({ ok: true, ignored: 'simulator running' });
  push(b.t === null || b.t === undefined ? null : Number(b.t), Number(b.smoke) || 0, Number(b.co) || 0, b.raw == null ? null : Number(b.raw), b.src === 'browser' ? 'browser' : 'wifi'); r.json({ ok: true });
});
app.post('/api/edge', (q, r) => {         // browser Web Serial bridge: the page forwards E,... / AI,... lines here
  const ln = String((q.body || {}).line || '').trim(); send('raw', { line: ln.slice(0, 90) });
  r.json({ ok: true, edge: onEdgeLine(ln) }); setTimeout(sendCfg, 0);
});
app.get('/api/ai/info', (q, r) => r.json(Object.assign(ai.info(), { edge: Object.assign({}, edgeInfo, { alive: edgeAlive() }) })));
app.get('/api/cycles', (q, r) => r.json(chain.all()));
app.post('/api/sim/:name', (q, r) => r.json(play(q.params.name)));
app.get('/api/verify', (q, r) => r.json(chain.verify()));
app.post('/api/tamper', (q, r) => { chain.tamper(q.query.m); send('cycle', {}); r.json({ ok: true }); });
app.post('/api/reset', (q, r) => { chain.reset(); engine.last = null; engine.why = ''; send('cycle', {}); send('state', snap()); r.json({ ok: true }); });

app.listen(PORT, () => console.log(`VeriBurn running at http://localhost:${PORT}  (profile: ${process.env.PROFILE || 'demo'})`));
