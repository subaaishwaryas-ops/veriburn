// Physics simulator for a thermostat-controlled heater: T[k+1] = Ta + a (T[k]-Ta) + b u[k] + noise (dt = 2 s).
// Cycles are pushed through the REAL Engine (engine.js), so verdicts and recorded traces match the live app.
// SIMULATED data: used to pre-train the twin prior and to benchmark. Never present it as real-incinerator validation.
const { Engine } = require('../engine');
function rng(seed) { let s = seed >>> 0; const r = () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296;
  return { r, g: () => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(6.2832 * r()) }; }
const SCEN = { normal: 'Normal', mild: 'Mild heater degradation', weak: 'Weak heater', loss: 'High heat loss', lowset: 'Thermostat set too low',
  hunt: 'Thermostat hunting', door: 'Door opened mid-burn', loose: 'Loose probe (noisy)', stuck: 'Stuck sensor', unplug: 'Unplugged sensor' };
function samples(sc, seed) {
  const { r, g } = rng(seed * 7919 + 13), dt = 2, Ta = 27 + 9 * r(), noise0 = .4;
  let tau = 40 + 3 * g(), b = 2.5 * (1 + .04 * g()), P = 55 + 10 * r(), H = Math.round(35 + 20 * r()), hy = 1.5, noise = noise0;
  if (sc === 'mild') b *= .8; if (sc === 'weak') b *= .4; if (sc === 'loss') tau *= .5; if (sc === 'lowset') P = 41 + 3 * r();
  if (sc === 'hunt') hy = 9; if (sc === 'loose') noise = 2.2;
  const a = Math.exp(-dt / tau), out = [], door = Math.round(20 + 15 * r());
  for (let i = 0; i < 8; i++) out.push(Ta + noise0 * g());
  let T = Ta, u = 1, hold = 0, heating = true, k = 0, last = null;
  while (k < 400) {
    k++;
    if (heating) { if (T >= P + hy) u = 0; else if (T <= P - hy) u = 1; if (T >= P - hy) hold++; if (hold > H) { heating = false; u = 0; } } else u = 0;
    T = Ta + a * (T - Ta) + b * u + .15 * g(); if (sc === 'door' && hold > door && hold <= door + 3) T -= 5;
    let y = T + noise * g();
    if (sc === 'stuck' && k > 25) { if (last === null) last = y; y = last; }
    if (sc === 'unplug' && k > 25) y = null;
    out.push(y);
    if (!heating && T < Ta + 5) break;
  }
  if (sc === 'stuck') for (let i = 0; i < 20; i++) out.push(last);
  for (let i = 0; i < 8; i++) out.push(Ta + noise0 * g());
  return { out, Ta };
}
function run(sc, seed) {                       // -> the cycle record exactly as engine.js produces it (or null)
  let got = null; const e = new Engine(c => { got = c; }), { out } = samples(sc, seed);
  for (const t of out) { e.sample(t, 3, 3); if (got) break; }
  return got;
}
module.exports = { run, samples, SCEN };
