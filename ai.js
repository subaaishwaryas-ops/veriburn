// VeriBurn AI layer (edge inference). Plain JavaScript, no libraries.
// The VERDICT (PASS/FAIL/REVIEW/FAULT) stays rule-based in engine.js. This layer ADDS:
//   1. burn type + likely cause + fix   (small decision tree, trained offline by ai/train.py)
//   2. burn-quality score 0-100         (probability-weighted, weights set by the team)
//   3. per-unit anomaly check           (compares this burn with this unit's own healthy history)
// Honest limits: the tree is trained on SIMULATED burn curves only (see ai/model.json "note").
const fs = require('fs'), path = require('path'), twin = require('./twin');
const MODEL = JSON.parse(fs.readFileSync(path.join(__dirname, 'ai', 'model.json'), 'utf8'));
const TREE = MODEL.tree;

// ---- 1. features: MUST match features() in ai/train.py ----
function features(tr, gas, cfg) {
  const lo = cfg.lo, hi = cfg.hi, dt = cfg.dt, req = cfg.req, w = hi - lo, dur = tr.length * dt;
  let inBand = 0, ever = false, gapOpen = false, gapS = 0, maxGap = 0, intr = 0, first = null; const ins = [];
  tr.forEach((t, i) => {
    if (t >= lo && t <= hi) {
      inBand += dt; ins.push(t); if (first === null) first = i;
      if (gapOpen) { intr++; maxGap = Math.max(maxGap, gapS); gapOpen = false; gapS = 0; }
      ever = true;
    } else if (ever) { gapOpen = true; gapS += dt; }
  });
  const peak = Math.max(...tr);
  let ramp = 0; for (let i = 1; i < tr.length; i++) ramp = Math.max(ramp, (tr[i] - tr[i - 1]) / dt);
  let std = 0;
  if (ins.length > 1) { const m = ins.reduce((a, b) => a + b, 0) / ins.length; std = Math.sqrt(ins.reduce((a, b) => a + (b - m) * (b - m), 0) / ins.length); }
  return [(peak - lo) / w, first !== null ? first * dt : dur, inBand / dur, inBand / req, maxGap, intr,
    ramp / w, std / w, ever ? gas : 0, Math.max(0, peak - hi) / w, dur];
}

// readable names so the model can explain itself
const NAMES = [
  ['peak temperature', (v, c) => (c.lo + v * (c.hi - c.lo)).toFixed(1) + ' C'],
  ['time to reach band', v => Math.round(v) + ' s'],
  ['share of cycle in band', v => Math.round(v * 100) + ' %'],
  ['time in band', (v, c) => Math.round(v * c.req) + ' s'],
  ['longest drop out of band', v => Math.round(v) + ' s'],
  ['interruptions', v => v.toFixed(1)],
  ['fastest heating rate', (v, c) => (v * (c.hi - c.lo)).toFixed(2) + ' C/s'],
  ['temperature spread in band', (v, c) => (v * (c.hi - c.lo)).toFixed(1) + ' C'],
  ['peak gas index', v => Math.round(v)],
  ['overshoot above band', (v, c) => (v * (c.hi - c.lo)).toFixed(1) + ' C'],
  ['cycle length', v => Math.round(v) + ' s'],
];

// ---- 2. walk the tree (fixed numbers, a few comparisons: runs in microseconds) ----
function walk(x) {
  let n = 0; const steps = [];
  while (TREE.left[n] !== -1) {
    const f = TREE.feature[n], thr = TREE.threshold[n], left = Math.fround(x[f]) <= thr;   // sklearn compares in float32
    steps.push({ f, thr, left }); n = left ? TREE.left[n] : TREE.right[n];
  }
  return { proba: TREE.proba[n], steps };
}

// ---- what each burn type means, and what to do ----
const INFO = {
  normal:             { title: 'Healthy burn', cause: 'Heated to the band and held it.', fix: 'No action. Keep logging every cycle.', w: 1.0 },
  unclean_burn:       { title: 'Temperature OK, gas rising', cause: 'Incomplete combustion or poor airflow: CO/smoke climbed while temperature looked fine.', fix: 'Clean chimney and air inlet, inspect the unit; consider an upgrade or compliant replacement.', w: 0.45 },
  unstable:           { title: 'Unstable temperature (hunting)', cause: 'Thermostat hunting, or the probe has a loose contact.', fix: 'Check thermostat and thermocouple contact; recalibrate and re-test.', w: 0.45 },
  short_dwell:        { title: 'Reached the band, held too briefly', cause: 'Overloaded or wet load soaking up heat, or poor insulation.', fix: 'Reduce the load, keep pads dry, change loading practice.', w: 0.30 },
  interrupted:        { title: 'Heating interrupted mid-burn', cause: 'Power dip, door opened, or thermostat cut-out during the burn.', fix: 'Check supply and door seal; do not open the unit mid-cycle.', w: 0.15 },
  overheat:           { title: 'Over-temperature', cause: 'Thermostat stuck on or setpoint too high.', fix: 'Service the thermostat and confirm the hard limit works.', w: 0.15 },
  never_reached_band: { title: 'Never reached the target band', cause: 'Heater or thermostat fault, or probe not in the hot zone.', fix: 'Repair the unit; check probe placement.', w: 0.0 },
};

// ---- 3. per-unit anomaly check: this burn vs this unit's own healthy (PASS) history ----
const MON = [  // [feature index, label, minimum spread so tiny natural variation never raises an alarm, formatter]
  [0, 'peak temperature', 0.05], [1, 'time to reach band', 8], [2, 'share of cycle in band', 0.08], [10, 'cycle length', 14],
];
function anomaly(x, history, cfg) {
  const base = (history || []).filter(r => r.rec.split('|')[10] === 'PASS' && r.tr && r.tr.length)
    .map(r => { const f = r.rec.split('|'); return features(r.tr, Math.max(+f[7], +f[8]), cfg); });
  if (base.length < 4) return { state: 'learning', n: base.length, need: 4, reasons: [] };
  const reasons = [];
  MON.forEach(([i, name, floor]) => {
    const vals = base.map(b => b[i]), m = vals.reduce((a, b) => a + b, 0) / vals.length;
    const sd = Math.sqrt(vals.reduce((a, b) => a + (b - m) * (b - m), 0) / vals.length), z = (x[i] - m) / Math.max(sd, floor);
    if (Math.abs(z) > 3) reasons.push({ name, now: NAMES[i][1](x[i], cfg), usual: NAMES[i][1](m, cfg), z: +z.toFixed(1) });
  });
  return { state: reasons.length ? 'unusual' : 'normal', n: base.length, reasons };
}

function analyze(c, cfg, history) {
  if (c.verdict === 'FAULT')   // readings untrustworthy: never score a burn we cannot verify
    return { model: 'decision-tree v' + MODEL.version, cls: 'sensor_fault', title: 'Not analysable: sensor fault', conf: 1, second: null,
      score: null, quality: 'N/A', cause: 'The readings cannot be trusted, so the burn is not scored.',
      fix: 'Check thermocouple wiring and connections, then repeat the cycle.', why: [],
      anomaly: { state: 'learning', n: 0, need: 4, reasons: [] }, features: {}, twin: { state: 'not-scored', reasons: [] } };
  const gas = Math.max(c.sPk || 0, c.cPk || 0), x = features(c.tr, gas, cfg), { proba, steps } = walk(x);
  const order = MODEL.classes.map((k, i) => ({ cls: k, p: proba[i] })).sort((a, b) => b.p - a.p), top = order[0];
  const score = Math.round(100 * order.reduce((s, o) => s + o.p * INFO[o.cls].w, 0));
  const quality = score >= 75 ? 'Good' : score >= 40 ? 'Marginal' : 'Poor';
  const why = steps.map(s => { const [nm, fm] = NAMES[s.f]; return `${nm} ${fm(x[s.f], cfg)} ${s.left ? '<=' : '>'} ${fm(s.thr, cfg)}`; });
  return {
    model: 'decision-tree v' + MODEL.version, cls: top.cls, title: INFO[top.cls].title, conf: +top.p.toFixed(2),
    second: order[1].p > 0.05 ? { cls: order[1].cls, title: INFO[order[1].cls].title, p: +order[1].p.toFixed(2) } : null,
    score, quality, cause: INFO[top.cls].cause, fix: INFO[top.cls].fix, why,
    anomaly: anomaly(x, history, cfg), twin: twin.analyze(c, cfg, history),
    features: Object.fromEntries(MODEL.features.map((k, i) => [k, +x[i].toFixed(3)])),
  };
}
const info = () => ({ twin: twin.PRIOR() ? { note: twin.PRIOR().note, fit_cycles: twin.PRIOR().fit_cycles, calib_cycles: twin.PRIOR().calib_cycles } : null, model: 'decision-tree v' + MODEL.version, note: MODEL.note, classes: MODEL.classes, trained_on: MODEL.trained_on,
  profile: MODEL.profile, titles: Object.fromEntries(Object.entries(INFO).map(([k, v]) => [k, v.title])) });
module.exports = { analyze, features, info, MODEL };
