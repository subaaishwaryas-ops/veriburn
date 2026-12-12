// Verification engine: same rules as the ESP32 sketch. All values are scaled-demo ASSUMPTIONS.
const BASE = { lo: 45, hi: 70, start: 40, end: 38, hard: 75, maxValid: 85, req: 30, gap: 10, endN: 5, stuck: 45, sRev: 40, cRev: 40, dt: 2 };
// PROFILE=bench for a K-type thermocouple on a heat gun / hot plate / oven (BENCH values, ASSUMPTIONS; match the sketch).
const A = Number(process.env.AMBIENT) || 28;   // room-test profile is relative to the current room temperature (C)
const PROFILES = { demo: {}, bench: { lo: 100, hi: 200, start: 60, end: 55, hard: 250, maxValid: 1300 },
  room: { lo: A + 5, hi: A + 35, start: A + 3, end: A + 2, hard: A + 45, maxValid: 1300 } };   // fingers / warm water test, NOT an incinerator
const CFG = Object.assign({}, BASE, PROFILES[process.env.PROFILE || 'demo']);
if (process.env.REQ) CFG.req = Number(process.env.REQ);   // required seconds in band
CFG.yMin = 20; CFG.yMax = CFG.hard + 10;

class Engine {
  constructor(onCycle) {
    this.onCycle = onCycle; this.run = null; this.fault = false; this.bad = 0; this.lastT = null;
    this.prevRaw = null; this.same = 0; this.smoke = 0; this.co = 0; this.last = null; this.why = ''; this.amb = null;
  }
  sample(t, s, c) {
    this.smoke = s; this.co = c;
    if (t === null || isNaN(t) || t < -10 || t > CFG.maxValid) { if (++this.bad >= 3) this.fault = true; }
    else {
      this.bad = 0; this.fault = false; this.lastT = t;
      this.same = t === this.prevRaw ? this.same + 1 : 0; this.prevRaw = t;
      if (this.run && this.same >= CFG.stuck) this.fault = true;   // flat signal mid-cycle
    }
    if (this.fault) { if (this.run) this._finish(true); return; }
    if (this.lastT === null) return;
    if (!this.run && this.lastT < CFG.start) this.amb = this.amb === null ? this.lastT : (this.lastT < this.amb ? 0.7 * this.amb + 0.3 * this.lastT : this.amb + 0.01 * (this.lastT - this.amb));   // lower-envelope ambient estimate
    if (!this.run) {
      if (this.lastT >= CFG.start) this.run = { amb: this.amb, startS: Math.round(Date.now() / 1000), dur: 0, inBand: 0, gapS: 0, maxGap: 0, intr: 0, ever: false, gapOpen: false, sPk: 0, cPk: 0, peak: -100, endN: 0, tr: [] };
      else return;
    }
    const r = this.run, inB = this.lastT >= CFG.lo && this.lastT <= CFG.hi;
    r.tr.push(this.lastT); r.dur += CFG.dt; r.peak = Math.max(r.peak, this.lastT);
    if (inB) {
      r.inBand += CFG.dt;
      if (r.gapOpen) { r.intr++; r.maxGap = Math.max(r.maxGap, r.gapS); r.gapOpen = false; r.gapS = 0; }
      r.ever = true; r.sPk = Math.max(r.sPk, s); r.cPk = Math.max(r.cPk, c);
    } else if (r.ever) { r.gapOpen = true; r.gapS += CFG.dt; }   // final cool-down is never an interruption
    r.endN = this.lastT < CFG.end ? r.endN + 1 : 0;
    if (r.endN >= CFG.endN || r.dur >= 600) this._finish(false);
  }
  _finish(faulted) {
    const r = this.run; let v, why;
    if (faulted) { v = 'FAULT'; why = 'sensor fault/stuck during cycle - not verifiable'; }
    else if (r.inBand < CFG.req) { v = 'FAIL'; why = `time in band ${r.inBand} s < required ${CFG.req} s`; }
    else if (r.maxGap > CFG.gap) { v = 'FAIL'; why = `dropped out of band for ${r.maxGap} s (max ${CFG.gap} s)`; }
    else if (r.sPk >= CFG.sRev || r.cPk >= CFG.cRev) { v = 'REVIEW'; why = 'band met, but smoke/CO trend high in band'; }
    else { v = 'PASS'; why = 'required dwell met, sensor valid'; }
    r.verdict = v; r.why = why; this.last = v; this.why = why; this.run = null;
    this.onCycle(r);
  }
  snapshot() {
    return { state: this.fault ? 'FAULT' : this.run ? 'RUNNING' : 'IDLE', t: this.fault ? null : this.lastT,
      smoke: this.smoke, co: this.co, dwell: this.run ? this.run.inBand : 0, trace: this.run ? this.run.tr : [],
      inBand: !!(this.run && !this.fault && this.lastT >= CFG.lo && this.lastT <= CFG.hi),
      last: this.last, why: this.why, cfg: CFG };
  }
}
module.exports = { Engine, CFG };
