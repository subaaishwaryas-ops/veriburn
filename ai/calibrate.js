// Builds ai/twin_prior.json: factory prior of the twin from simulated NORMAL cycles.
// 40 cycles -> mean/covariance; 80 other cycles -> conformal threshold (maximum held-out score). Run: node ai/calibrate.js
const fs = require('fs'), path = require('path');
const { CFG } = require('../engine'), twin = require('../twin'), sim = require('./physim');
const fit = s => { const X = []; for (let i = 0; i < 40; i++) { const c = sim.run('normal', s + i); if (!c) continue; const f = twin.identify(c.tr, CFG, c.amb != null ? c.amb : 28); if (f && f.x.every(v => v !== null)) X.push(f.x); } return X; };
const X = fit(10000), n = X.length, mu = [0, 1, 2].map(j => twin.mean(X.map(x => x[j])));
const cov = [0, 1, 2].map(i => [0, 1, 2].map(j => X.reduce((s, x) => s + (x[i] - mu[i]) * (x[j] - mu[j]), 0) / (n - 1) + (i === j ? 1e-9 : 0)));
let thr = 0, m = 0; for (let i = 0; i < 80; i++) { const c = sim.run('normal', 20000 + i); if (!c) continue; const f = twin.identify(c.tr, CFG, c.amb != null ? c.amb : 28);
  if (!f || f.x.some(v => v === null)) continue; thr = Math.max(thr, twin.d2(f.x, mu, cov)); m++; }
fs.writeFileSync(path.join(__dirname, 'twin_prior.json'), JSON.stringify({ version: 1, note: 'Factory prior from SIMULATED normal cycles (ai/physim.js). Not validated on a real incinerator.',
  features: ['ln tau (s)', 'heating drive (C/s)', 'roughness in band (C)'], mu, cov, thr, fit_cycles: n, calib_cycles: m }, null, 1));
console.log('prior written: fit', n, 'calib', m, 'thr', thr.toFixed(2), 'mu', mu.map(v => +v.toFixed(3)));
