// Proves the ESP32 code (firmware/veriburn_dashboard_feed/edge_ai.h) gives the SAME answers as the gateway (engine.js + ai.js).
//   g++ -std=c++11 -O2 -Ifirmware/veriburn_dashboard_feed firmware/test/edge_host.cpp -o edge_host
//   node ai/edge_check.js ./edge_host
// Streams many simulated cycles (physics simulator, all scenarios incl. stuck/unplugged sensor) through both and compares every cycle.
const { spawnSync } = require('child_process');
const { Engine, CFG } = require('../engine'), ai = require('../ai'), physim = require('./physim');
const exe = process.argv[2] || './edge_host', SEEDS = Number(process.argv[3]) || 12;
let seed = 12345; const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;

const stream = [];                                   // [t|null, smoke, co]
for (const sc of Object.keys(physim.SCEN)) for (let k = 1; k <= SEEDS; k++) {
  const { out } = physim.samples(sc, k), dirty = rnd() < 0.3;   // 30% of cycles get a smoke/CO rise so REVIEW and 'unclean' paths run
  out.forEach((t, i) => stream.push([t, dirty && i > 25 ? 35 + Math.floor(rnd() * 40) : Math.floor(rnd() * 20), Math.floor(rnd() * 25)]));
  for (let i = 0; i < 12; i++) stream.push([27, 0, 0]);       // idle gap between runs
}
// gateway
const gw = []; const eng = new Engine(c => gw.push(c));
stream.forEach(([t, s, c]) => eng.sample(t, s, c));
// ESP32 code
const cmd = [`C,${CFG.lo},${CFG.hi},${CFG.start},${CFG.end},${CFG.req},${CFG.gap},${CFG.maxValid}`]
  .concat(stream.map(([t, s, c]) => `X,${t === null ? 'nan' : t.toPrecision(17)},${s},${c}`)).join('\n') + '\n';
const r = spawnSync(exe, [], { input: cmd, encoding: 'utf8', maxBuffer: 1e8 });
const edge = r.stdout.split('\n').filter(l => l.startsWith('AI,')).map(l => l.split(','));

let bad = 0; const fail = m => { bad++; if (bad <= 8) console.log('MISMATCH', m); };
if (edge.length !== gw.length) fail(`cycle count gateway ${gw.length} vs ESP32 ${edge.length}`);
const names = ai.MODEL.classes, tally = {}, verdicts = {};
gw.forEach((c, i) => {
  const e = edge[i]; if (!e) return;
  const [, id, ver, cls, conf, , dur, inB, mg, intr, peak, sPk, cPk, , ...f] = e;
  verdicts[c.verdict] = (verdicts[c.verdict] || 0) + 1;
  if (ver !== c.verdict) fail(`#${i + 1} verdict ${c.verdict} vs ${ver}`);
  if (+dur !== c.dur || +inB !== c.inBand || +mg !== c.maxGap || +intr !== c.intr || +sPk !== c.sPk || +cPk !== c.cPk || Math.abs(+peak - c.peak) > 0.006) fail(`#${i + 1} counters`);
  if (c.verdict === 'FAULT') { if (+cls !== -1) fail(`#${i + 1} fault should not be classified`); return; }
  const a = ai.analyze(c, CFG, []), x = ai.features(c.tr, Math.max(c.sPk, c.cPk), CFG);
  tally[a.cls] = (tally[a.cls] || 0) + 1;
  if (names[+cls] !== a.cls) fail(`#${i + 1} class ${a.cls} vs ${names[+cls]}`);
  if (Math.abs(+conf - a.conf) > 0.0051) fail(`#${i + 1} conf ${a.conf} vs ${conf}`);
  x.forEach((v, k) => { if (Math.abs(v - +f[k]) > 1e-8 * (1 + Math.abs(v))) fail(`#${i + 1} feature ${k}: ${v} vs ${f[k]}`); });
});
console.log(`samples streamed: ${stream.length} | cycles gateway ${gw.length} / ESP32 ${edge.length}`);
console.log('verdicts:', JSON.stringify(verdicts), '\nburn types (gateway):', JSON.stringify(tally));
console.log(bad ? `FAILED: ${bad} mismatches` : 'PASS: every cycle identical (verdict, counters, 11 features, burn type, confidence)');
process.exit(bad ? 1 : 0);
