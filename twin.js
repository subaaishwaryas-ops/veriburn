// VeriBurn Edge Twin: physics-informed, self-calibrating anomaly detection. Plain JavaScript, no libraries.
// The verdict (PASS/FAIL/REVIEW/FAULT) stays rule-based in engine.js. This module ADDS:
//  1. System identification of the unit: first-order thermal model  T[k+1]-Ta = a (T[k]-Ta) + p[k]
//       a  = heat retention per sample (cool-down time constant tau = -dt/ln a, identified while the heater is off)
//       p  = implied heating drive (deg C per sample), identified on the rise using that a. No heater-state sensor needed.
//  2. Per-unit adaptation: factory prior (physics simulator) shrunk toward this unit's own healthy cycles (empirical Bayes).
//  3. Calibrated alarm: Mahalanobis distance of the identified parameters, threshold set by a conformal quantile.
//  4. Live forecast: rolls the fitted model forward to predict the plateau temperature and time to reach the band.
// Honest limits: the prior comes from a SIMULATOR (ai/physim.js). Not validated on a real incinerator. It flags a change from
// the unit's own learned behaviour; it does not prove a mechanical cause.
const fs = require('fs'), path = require('path');
let PRIOR = null; try { PRIOR = JSON.parse(fs.readFileSync(path.join(__dirname, 'ai', 'twin_prior.json'), 'utf8')); } catch (e) { /* run: node ai/calibrate.js */ }
const AMB = Number(process.env.AMBIENT) || 28, N0 = 6;           // N0 = pseudo-count of the prior (shrinkage strength)
const mean = a => a.reduce((s, x) => s + x, 0) / a.length;
const NAMES = ['cool-down time constant', 'heating drive', 'temperature roughness in band'];

function lsq(xs, ys) { const mx = mean(xs), my = mean(ys); let sxx = 0, sxy = 0; xs.forEach((x, i) => { sxx += (x - mx) ** 2; sxy += (x - mx) * (ys[i] - my); }); return sxx ? sxy / sxx : 0; }
function inv(M) {                                                  // Gauss-Jordan, matrices are at most 3x3
  const n = M.length, A = M.map((r, i) => [...r, ...Array.from({ length: n }, (_, j) => +(i === j))]);
  for (let i = 0; i < n; i++) {
    let p = i; for (let r = i + 1; r < n; r++) if (Math.abs(A[r][i]) > Math.abs(A[p][i])) p = r;
    [A[i], A[p]] = [A[p], A[i]]; const d = A[i][i]; if (Math.abs(d) < 1e-12) return null;
    for (let j = 0; j < 2 * n; j++) A[i][j] /= d;
    for (let r = 0; r < n; r++) if (r !== i) { const f = A[r][i]; for (let j = 0; j < 2 * n; j++) A[r][j] -= f * A[i][j]; }
  }
  return A.map(r => r.slice(n));
}
// squared Mahalanobis distance on the dimensions that were identified in this cycle (marginal Gaussian)
function d2(x, mu, S) {
  const idx = x.map((v, i) => v === null ? -1 : i).filter(i => i >= 0); if (!idx.length) return null;
  const Si = inv(idx.map(i => idx.map(j => S[i][j]))); if (!Si) return null;
  const d = idx.map(i => x[i] - mu[i]); let s = 0; d.forEach((a, i) => d.forEach((b, j) => { s += a * Si[i][j] * b; })); return s;
}

// ---- 1. identify (a, tau, drive, roughness) from one recorded cycle ----
function identify(tr, cfg, Ta) {
  const dt = cfg.dt, n = tr.length; if (n < 8) return null;
  const pk = Math.max(...tr); let s = 0; for (let i = n - 1; i >= 0; i--) if (tr[i] >= pk - 2.5) { s = i; break; }
  const xs = [], ys = []; for (let i = s; i < n; i++) { const v = tr[i] - Ta; if (v > 4) { xs.push(i - s); ys.push(Math.log(v)); } }
  let a = null; if (xs.length >= 5) { const m = lsq(xs, ys); if (m < -0.003) a = Math.exp(m); }       // cool-down: heater off
  let ir = 0; while (ir < n && tr[ir] < Ta + 0.9 * (pk - Ta)) ir++;
  let drive = null; if (a !== null && ir >= 3) { const p = []; for (let i = 0; i < ir; i++) p.push((tr[i + 1] - Ta) - a * (tr[i] - Ta)); drive = mean(p) / dt; }
  const band = tr.filter(t => t >= cfg.lo && t <= cfg.hi); let rough = null;
  if (band.length >= 6) { let q = 0; for (let i = 1; i < band.length; i++) q += (band[i] - band[i - 1]) ** 2; rough = Math.sqrt(q / (band.length - 1)); }
  const tau = a !== null ? -dt / Math.log(a) : null;
  return { a, tau, drive, rough, Ta, x: [tau !== null ? Math.log(tau) : null, drive, rough] };
}

// ---- 2. per-unit baseline: prior shrunk toward this unit's healthy (PASS) history ----
function baseline(history, cfg) {
  if (!PRIOR) return null;
  const F = (history || []).filter(r => r.rec.split('|')[10] === 'PASS' && r.tr && r.tr.length)
    .map(r => identify(r.tr, cfg, (r.ai && r.ai.twin && r.ai.twin.Ta) || AMB)).filter(f => f && f.x.every(v => v !== null)).map(f => f.x);
  const n = F.length; if (n < N0) return { mu: PRIOR.mu, S: PRIOR.cov, thr: PRIOR.thr, n, source: 'factory prior (simulated), unit history ' + n + ' / ' + N0 };
  const m = [0, 1, 2].map(j => mean(F.map(x => x[j]))), S = [0, 1, 2].map(i => [0, 1, 2].map(j => F.reduce((s, x) => s + (x[i] - m[i]) * (x[j] - m[j]), 0) / (n - 1)));
  const w = n / (n + N0), mu = m.map((v, j) => w * v + (1 - w) * PRIOR.mu[j]), C = S.map((r, i) => r.map((v, j) => w * v + (1 - w) * PRIOR.cov[i][j]));
  let thr = PRIOR.thr;
  if (n >= 19) {                                                    // conformal on leave-one-out scores (alpha = 0.05)
    const sc = F.map((x, k) => { const R = F.filter((_, i) => i !== k), mm = [0, 1, 2].map(j => mean(R.map(y => y[j]))),
      SS = [0, 1, 2].map(i => [0, 1, 2].map(j => R.reduce((s, y) => s + (y[i] - mm[i]) * (y[j] - mm[j]), 0) / (R.length - 1)));
      return d2(x, mm, SS); }).filter(v => v !== null).sort((p, q) => p - q);
    thr = sc[Math.min(sc.length - 1, Math.ceil((sc.length + 1) * 0.95) - 1)];
  }
  return { mu, S: C, thr, n, source: 'this unit: ' + n + ' healthy cycles + factory prior' };
}

const fmt = [(v) => Math.exp(v).toFixed(0) + ' s', v => v.toFixed(2) + ' C/s', v => v.toFixed(2) + ' C'];
function analyze(c, cfg, history) {
  const Ta = c.amb != null ? c.amb : AMB, f = identify(c.tr, cfg, Ta), B = baseline(history, cfg);
  if (!B) return { state: 'no-prior', reasons: [], note: 'Run: node ai/calibrate.js' };
  if (!f || f.x.every(v => v === null)) return { state: 'insufficient', reasons: [], Ta, note: 'Cycle too short to identify the unit.' };
  const D = d2(f.x, B.mu, B.S), reasons = [];
  if (D === null) return { state: 'insufficient', reasons: [], Ta };
  const unusual = D > B.thr;
  if (unusual) f.x.forEach((v, i) => {
    if (v === null) return; const z = (v - B.mu[i]) / Math.sqrt(B.S[i][i]);
    if (Math.abs(z) > 2.5) reasons.push({ name: NAMES[i], now: fmt[i](v), usual: fmt[i](B.mu[i]), z: +z.toFixed(1) });
  });
  reasons.sort((p, q) => Math.abs(q.z) - Math.abs(p.z));
  return { state: unusual ? 'unusual' : 'normal', d2: +D.toFixed(2), thr: +B.thr.toFixed(2), source: B.source, n: B.n, Ta: +Ta.toFixed(1),
    params: { tau: f.tau, drive: f.drive, rough: f.rough }, identified: f.x.filter(v => v !== null).length, reasons };
}

// ---- 3. live forecast while a cycle is running (called every sample) ----
let UNIT_A = null;
function setUnit(history, cfg) { const B = baseline(history, cfg); UNIT_A = B ? Math.exp(-cfg.dt / Math.exp(B.mu[0])) : null; }
function live(tr, cfg, Ta) {
  const n = tr.length, a = UNIT_A; if (a === null || n < 7) return null;
  const k = Math.min(5, n - 1), p = []; for (let i = n - 1 - k; i < n - 1; i++) p.push((tr[i + 1] - Ta) - a * (tr[i] - Ta));
  const P = Math.max(0, mean(p)), Tinf = Ta + P / (1 - a), T = tr[n - 1];
  let eta = null; if (T < cfg.lo && Tinf > cfg.lo) { const m = Math.log((cfg.lo - Ta - (Tinf - Ta)) / (T - Ta - (Tinf - Ta))) / Math.log(a); if (isFinite(m) && m >= 0) eta = Math.round(m * cfg.dt); }
  const stalled = n >= 12 && T < cfg.lo && Tinf < cfg.lo;
  return { plateau: +Tinf.toFixed(1), eta, willMiss: stalled, text: stalled ? 'Model forecast: temperature levelling near ' + Tinf.toFixed(0) + ' C, below the ' + cfg.lo + ' C band floor.'
    : eta !== null ? 'Model forecast: reaches the band in about ' + eta + ' s.' : T >= cfg.lo ? 'In band; plateau forecast ' + Tinf.toFixed(0) + ' C.' : 'Collecting data...' };
}
module.exports = { analyze, identify, baseline, live, setUnit, d2, inv, mean, PRIOR: () => PRIOR };
