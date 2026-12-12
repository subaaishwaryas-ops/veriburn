// Benchmark on SIMULATED cycles (ai/physim.js through the real Engine). 40 cycles per scenario, unseen seeds.
// Compares: Rules (engine verdict), Decision tree (ai.js, trained by ai/train.py), Edge Twin (twin.js, day-one factory prior).
// Run: node ai/bench.js        Output is a table you can paste into slides. Numbers are measured, never assumed.
const { CFG } = require('../engine'), ai = require('../ai'), twin = require('../twin'), sim = require('./physim');
const N = 40, pc = x => Math.round(100 * x / N) + '%'; const rows = [];
for (const sc of Object.keys(sim.SCEN)) {
  let pass = 0, fail = 0, flt = 0, tree = 0, tw = 0, twScored = 0, miss = 0;
  for (let s = 0; s < N; s++) {
    const c = sim.run(sc, 50000 + s); if (!c) { miss++; continue; }
    if (c.verdict === 'PASS') pass++; else if (c.verdict === 'FAULT') flt++; else fail++;
    const a = ai.analyze(c, CFG, []);
    if (a.cls !== 'normal' && a.cls !== 'sensor_fault') tree++;
    if (a.twin && a.twin.state !== 'insufficient' && c.verdict !== 'FAULT') { twScored++; if (a.twin.state === 'unusual') tw++; }
  }
  rows.push(`| ${sim.SCEN[sc]}${sc === 'normal' ? ' (false-alarm check)' : ''} | ${pc(pass)} / ${pc(fail)} / ${pc(flt)} | ${pc(tree)} | ${twScored ? Math.round(100 * tw / twScored) + '%' : 'not scored (FAULT)'} |${miss ? ' ' + miss + ' cycles not recorded' : ''}`);
}
console.log('| Scenario | Rules PASS / FAIL / FAULT | Decision tree flags | Edge Twin flags |\n|---|---|---|---|\n' + rows.join('\n'));
