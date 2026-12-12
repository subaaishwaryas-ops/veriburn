/*
  VeriBurn EDGE AI - runs ON the ESP32 (pure C++, no Arduino calls, so it is also unit-tested on a PC).

  Port of engine.js (cycle recorder + rule verdict) and ai.js (features + decision tree).
    - cycle recorder : starts when temperature reaches START, ends after END_N samples below END (or 600 s)
    - rule verdict   : PASS / REVIEW / FAIL / FAULT, same rules as the dashboard
    - 11 features    : peak, time-to-band, in-band share, dwell, longest drop, interruptions,
                       heating rate, in-band spread, gas peak, overshoot, cycle length
    - decision tree  : model_tree.h (generated from ai/model.json by `node ai/export_c.js`)
  The verdict is rule-based. The tree only labels the burn type; it never changes PASS/FAIL/FAULT.
  Memory: model ~1 KB flash, trace buffer 2.4 KB RAM, no heap.
  Honest limit: the tree is trained on SIMULATED curves, not validated on a real incinerator.
*/
#pragma once
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "model_tree.h"

namespace edge {

enum Verdict { PASS = 0, REVIEW = 1, FAIL = 2, FAULT = 3 };
static const char* const VERDICT_NAME[4] = { "PASS", "REVIEW", "FAIL", "FAULT" };

struct Cfg {                       // same names as CFG in engine.js
  double lo = 45, hi = 70, start = 40, end = 38, req = 30, gap = 10, maxValid = 85;
  int dt = 2, endN = 5, stuck = 45, sRev = 40, cRev = 40;
};

struct Result {                    // one finished cycle
  uint32_t id = 0;
  int verdict = FAULT;
  int cls = -1;                    // -1 = not analysed (sensor fault)
  double conf = 0;
  int second = -1; double secondP = 0;
  int dur = 0, inBand = 0, maxGap = 0, intr = 0, sPk = 0, cPk = 0;
  double peak = 0;
  double feat[EDGE_NF + 1];
};

static const int MAXN = 300;       // 600 s at dt = 2 s

// ---- decision tree: walk from the root to a leaf (a handful of comparisons) ----
inline void infer(const double* x, Result& r) {
  int n = 0;
  while (EDGE_LEFT[n] != -1) {
    int f = EDGE_FEAT[n];
    n = ((double)(float)x[f] <= EDGE_THR[n]) ? EDGE_LEFT[n] : EDGE_RIGHT[n];   // sklearn compares in float32
  }
  int best = 0;
  for (int i = 1; i < EDGE_CLASSES; i++) if (EDGE_PROBA[n][i] > EDGE_PROBA[n][best]) best = i;
  int sec = -1;
  for (int i = 0; i < EDGE_CLASSES; i++) if (i != best && (sec < 0 || EDGE_PROBA[n][i] > EDGE_PROBA[n][sec])) sec = i;
  r.cls = best; r.conf = EDGE_PROBA[n][best];
  r.second = (sec >= 0 && EDGE_PROBA[n][sec] > 0.05f) ? sec : -1; r.secondP = (sec >= 0) ? EDGE_PROBA[n][sec] : 0;
}

class Recorder {
 public:
  Cfg cfg;
  Recorder() { clearAll(); }

  bool isRunning() const { return running; }
  void setCfg(const Cfg& c) { pend = c; hasPend = true; if (!running) applyPend(); }   // never change rules mid-burn

  // One sample every cfg.dt seconds. t = NAN when the sensor failed. Returns true when a cycle just finished.
  bool sample(double t, int smoke, int co, Result& out) {
    bool inval = isnan(t) || t < -10 || t > cfg.maxValid;
    if (inval) { if (++bad >= 3) fault = true; }
    else {
      bad = 0; fault = false; lastT = t; haveLast = true;
      same = (havePrev && t == prevRaw) ? same + 1 : 0; prevRaw = t; havePrev = true;
      if (running && same >= cfg.stuck) fault = true;                 // flat signal mid-cycle
    }
    if (fault) { if (running) { finish(true, out); return true; } return false; }
    if (!haveLast) return false;
    if (!running) { if (lastT >= cfg.start) begin(); else return false; }

    bool inB = lastT >= cfg.lo && lastT <= cfg.hi;
    if (n < MAXN) tr[n++] = lastT;
    dur += cfg.dt; if (lastT > peak) peak = lastT;
    if (inB) {
      inBand += cfg.dt;
      if (gapOpen) { intr++; if (gapS > maxGap) maxGap = gapS; gapOpen = false; gapS = 0; }
      ever = true; if (smoke > sPk) sPk = smoke; if (co > cPk) cPk = co;
    } else if (ever) { gapOpen = true; gapS += cfg.dt; }               // final cool-down is never an interruption
    endCnt = (lastT < cfg.end) ? endCnt + 1 : 0;
    if (endCnt >= cfg.endN || dur >= 600) { finish(false, out); return true; }
    return false;
  }

 private:
  Cfg pend; bool hasPend = false;
  bool running = false, fault = false, haveLast = false, havePrev = false, ever = false, gapOpen = false;
  int bad = 0, same = 0, n = 0, dur = 0, inBand = 0, gapS = 0, maxGap = 0, intr = 0, sPk = 0, cPk = 0, endCnt = 0;
  double lastT = 0, prevRaw = 0, peak = 0;
  double tr[MAXN];
  uint32_t count = 0;

  void clearAll() { running = fault = haveLast = havePrev = false; bad = same = 0; n = 0; }
  void applyPend() { if (hasPend) { cfg = pend; hasPend = false; } }
  void begin() {
    running = true; n = 0; dur = inBand = gapS = maxGap = intr = sPk = cPk = endCnt = 0;
    ever = gapOpen = false; peak = -100;
  }

  void features(double* f) const {    // same maths and order as features() in ai.js
    double lo = cfg.lo, hi = cfg.hi, dt = cfg.dt, req = cfg.req, w = hi - lo, durv = n * dt;
    double inB = 0, gs = 0, mg = 0, sum = 0, pk = -1e9; int intrC = 0, first = -1, cnt = 0; bool ev = false, go = false;
    for (int i = 0; i < n; i++) {
      double t = tr[i]; if (t > pk) pk = t;
      if (t >= lo && t <= hi) {
        inB += dt; sum += t; cnt++; if (first < 0) first = i;
        if (go) { intrC++; if (gs > mg) mg = gs; go = false; gs = 0; }
        ev = true;
      } else if (ev) { go = true; gs += dt; }
    }
    double ramp = 0;
    for (int i = 1; i < n; i++) { double d = (tr[i] - tr[i - 1]) / dt; if (d > ramp) ramp = d; }
    double sd = 0;
    if (cnt > 1) {
      double m = sum / cnt, acc = 0;
      for (int i = 0; i < n; i++) if (tr[i] >= lo && tr[i] <= hi) acc += (tr[i] - m) * (tr[i] - m);
      sd = sqrt(acc / cnt);
    }
    double gas = sPk > cPk ? sPk : cPk;
    f[0] = (pk - lo) / w;  f[1] = first >= 0 ? first * dt : durv;  f[2] = inB / durv;  f[3] = inB / req;
    f[4] = mg;  f[5] = intrC;  f[6] = ramp / w;  f[7] = sd / w;  f[8] = ev ? gas : 0;
    f[9] = (pk - hi > 0 ? pk - hi : 0) / w;  f[10] = durv;
  }

  void finish(bool faulted, Result& out) {
    out = Result();
    out.id = ++count; out.dur = dur; out.inBand = inBand; out.maxGap = maxGap; out.intr = intr;
    out.sPk = sPk; out.cPk = cPk; out.peak = peak;
    if (faulted) { out.verdict = FAULT; out.cls = -1; }
    else {
      if (inBand < cfg.req) out.verdict = FAIL;
      else if (maxGap > cfg.gap) out.verdict = FAIL;
      else if (sPk >= cfg.sRev || cPk >= cfg.cRev) out.verdict = REVIEW;
      else out.verdict = PASS;
      features(out.feat);
      infer(out.feat, out);
    }
    running = false; n = 0; applyPend();
  }
};

// ---- serial protocol shared by the sketch and the PC test ----
//   C,lo,hi,start,end,req,gap,maxValid     rules from the dashboard (applied between cycles)
//   X,temp|nan,smoke,co                    one injected sample (simulator replay through the real chip)
inline char parseCommand(const char* line, Cfg* cfg, double* t, int* s, int* c) {
  if (line[0] == 'C' && line[1] == ',') {
    double v[7]; const char* p = line + 2; int k = 0;
    while (k < 7 && *p) { char* e; v[k++] = strtod(p, &e); if (e == p) return 0; p = (*e == ',') ? e + 1 : e; }
    if (k < 7) return 0;
    cfg->lo = v[0]; cfg->hi = v[1]; cfg->start = v[2]; cfg->end = v[3]; cfg->req = v[4]; cfg->gap = v[5]; cfg->maxValid = v[6];
    return 'C';
  }
  if (line[0] == 'X' && line[1] == ',') {
    const char* p = line + 2; char* e;
    if (strncmp(p, "nan", 3) == 0) { *t = NAN; e = (char*)p + 3; } else { *t = strtod(p, &e); if (e == p) return 0; }
    if (*e != ',') return 0;
    *s = (int)strtol(e + 1, &e, 10);
    if (*e != ',') return 0;
    *c = (int)strtol(e + 1, &e, 10);
    return 'X';
  }
  return 0;
}

// AI,id,verdict,cls,conf,us,dur,inBand,maxGap,intr,peak,sPk,cPk,modelBytes,f0..f10
inline int formatAI(const Result& r, uint32_t us, char* buf, size_t cap) {
  int k = snprintf(buf, cap, "AI,%lu,%s,%d,%.4f,%lu,%d,%d,%d,%d,%.2f,%d,%d,%u", (unsigned long)r.id, VERDICT_NAME[r.verdict], r.cls, r.conf,
                   (unsigned long)us, r.dur, r.inBand, r.maxGap, r.intr, r.peak, r.sPk, r.cPk, (unsigned)EDGE_MODEL_BYTES);
  for (int i = 0; i <= EDGE_NF && k > 0 && (size_t)k < cap; i++) k += snprintf(buf + k, cap - k, ",%.10g", r.cls < 0 ? 0.0 : r.feat[i]);
  return k;
}

}  // namespace edge
