"""
VeriBurn - train the burn-quality model (runs on a laptop, ONCE).

What this does, in plain words:
 1. Simulate thousands of burn cycles (temperature curve + gas peak) for 7 kinds of burn.
 2. Turn each curve into 11 numbers ("features") - the same way ai.js does it on the device.
 3. Let a small decision tree learn which features separate the 7 kinds.
 4. Save the tree as ai/model.json. The dashboard backend (ai.js) just walks that tree.

Nothing here is trained on a real incinerator. It is simulation-trained and must be validated
on real runs. Re-run this script after you collect real labelled cycles.

Run:  python3 ai/train.py
"""
import json, sys
import numpy as np
from sklearn.tree import DecisionTreeClassifier
from sklearn.model_selection import train_test_split, cross_val_score
from sklearn.metrics import confusion_matrix

# ---- same numbers as engine.js "demo" profile ----
CFG = dict(lo=45.0, hi=70.0, start=40.0, end=38.0, req=30, gap=10, endN=5, dt=2)
FEATURES = ["peakRel", "tBand", "inBandFrac", "dwellRatio", "maxGap", "intr",
            "rampRel", "stdIn", "gas", "overRel", "dur"]
CLASSES = ["normal", "never_reached_band", "short_dwell", "interrupted",
           "unstable", "overheat", "unclean_burn"]


# ------------------------------------------------------------------ features
def features(tr, gas, cfg=CFG):
    """Identical logic to features() in ai.js. tr = temperature every dt seconds."""
    lo, hi, dt, req = cfg["lo"], cfg["hi"], cfg["dt"], cfg["req"]
    w = hi - lo
    dur = len(tr) * dt
    in_band = 0; ever = False; gap_open = False; gap_s = 0; max_gap = 0; intr = 0
    first = None; ins = []
    for i, t in enumerate(tr):
        if lo <= t <= hi:
            in_band += dt; ins.append(t)
            if first is None: first = i
            if gap_open:
                intr += 1; max_gap = max(max_gap, gap_s); gap_open = False; gap_s = 0
            ever = True
        elif ever:
            gap_open = True; gap_s += dt
    peak = max(tr)
    ramp = max([0.0] + [(tr[i] - tr[i - 1]) / dt for i in range(1, len(tr))]) / w
    std_in = float(np.std(ins)) / w if len(ins) > 1 else 0.0
    return [
        (peak - lo) / w,
        (first * dt) if first is not None else dur,
        in_band / dur,
        in_band / req,
        max_gap,
        intr,
        ramp,
        std_in,
        gas if ever else 0,
        max(0.0, peak - hi) / w,
        dur,
    ]


def engine_record(path, cfg=CFG):
    """Crop a long path the way engine.js records a cycle (start at >= start, stop after endN samples < end)."""
    tr = []; end_n = 0
    for t in path:
        if not tr and t < cfg["start"]:
            continue
        tr.append(round(float(t), 1))
        end_n = end_n + 1 if t < cfg["end"] else 0
        if end_n >= cfg["endN"] or len(tr) * cfg["dt"] >= 600:
            break
    return tr


# ------------------------------------------------------------------ simulators
def ramp(a, b, n): return [a + (b - a) * (i + 1) / n for i in range(n)]
def hold(v, n): return [v] * n

def finish(r, segs, ambient):
    x = [s for seg in segs for s in seg] + hold(ambient, 9)
    if r.random() < 0.5:                      # rounded corners (thermal lag), like a real heater
        a = r.uniform(0.25, 0.7); y = ambient; z = []
        for v in x:
            y += a * (v - y); z.append(y)
        x = z
    noise = r.uniform(0.2, 0.9)
    return [v + r.normal(0, noise) for v in x]

def gas_normal(r): return float(r.uniform(0, 45))
def gas_high(r): return float(r.uniform(30, 95))

def sim(cls, r):
    lo, hi, st = CFG["lo"], CFG["hi"], CFG["start"]
    A = r.uniform(27, 36.5)
    up = int(r.integers(3, 16)); dn = int(r.integers(4, 26))
    gas = gas_normal(r)
    if cls == "normal":
        P = r.uniform(lo + 4, hi - 3); h = int(r.integers(20, 55))
        segs = [ramp(A, P, up), hold(P, h), ramp(P, A, dn)]
    elif cls == "unclean_burn":
        P = r.uniform(lo + 4, hi - 3); h = int(r.integers(20, 55)); gas = gas_high(r)
        segs = [ramp(A, P, up), hold(P, h), ramp(P, A, dn)]
    elif cls == "never_reached_band":
        P = r.uniform(st + 1, lo + 0.5); up = int(r.integers(5, 60)); h = int(r.integers(3, 40))
        segs = [ramp(A, P, up), hold(P, h), ramp(P, A, dn)]
    elif cls == "short_dwell":
        P = r.uniform(lo + 0.8, hi - 3); up = int(r.integers(4, 30)); h = int(r.integers(1, 17))
        segs = [ramp(A, P, up), hold(P, h), ramp(P, A, dn)]
    elif cls == "interrupted":
        P = r.uniform(lo + 5, hi - 3); D = r.uniform(lo - 14, lo - 1)
        h1 = int(r.integers(8, 24)); dg = int(r.integers(4, 28)); h2 = int(r.integers(8, 28))
        segs = [ramp(A, P, up), hold(P, h1), ramp(P, D, 2), hold(D, dg), ramp(D, P, 2), hold(P, h2), ramp(P, A, dn)]
    elif cls == "unstable":
        C = r.uniform(lo + 6, hi - 6); L = int(r.integers(22, 55)); p = r.uniform(3, 10)
        amp = r.uniform((hi - lo) / 2 - 1.5, (hi - lo) / 2 + 9); ph = r.uniform(0, 6.28)
        osc = [C + amp * np.sin(2 * np.pi * k / p + ph) for k in range(L)]
        segs = [ramp(A, C, up), osc, ramp(C, A, dn)]
    elif cls == "overheat":
        P = r.uniform(hi + 1.5, hi + 16); h = int(r.integers(6, 32))
        segs = [ramp(A, P, up), hold(P, h), ramp(P, A, dn)]
    return engine_record(finish(r, segs, A)), gas

def observable(cls, f):
    """Keep a simulated cycle only if the intended behaviour is visible in its data."""
    peakRel, tBand, frac, dwell, maxGap, intr, ramp_, stdIn, gas, over, dur = f
    if cls == "normal":             return dwell >= 1 and maxGap <= CFG["gap"]
    if cls == "unclean_burn":       return dwell >= 1
    if cls == "never_reached_band": return dwell == 0
    if cls == "short_dwell":        return 0 < dwell < 1
    if cls == "interrupted":        return intr >= 1
    if cls == "unstable":           return intr >= 2
    if cls == "overheat":           return over > 0.02
    return True


def build(n_per_class, seed):
    r = np.random.default_rng(seed)
    X, y, raw = [], [], []
    for ci, cls in enumerate(CLASSES):
        got = 0; tries = 0
        while got < n_per_class and tries < n_per_class * 60:
            tries += 1
            tr, gas = sim(cls, r)
            if len(tr) < 6: continue
            f = features(tr, gas)
            if not observable(cls, f): continue
            X.append(f); y.append(ci); got += 1
            if len(raw) < 24 and got % 20 == 0: raw.append((tr, gas, f))
        if got < n_per_class: print("WARNING: only", got, "samples for", cls)
    return np.array(X, float), np.array(y), raw


if __name__ == "__main__":
    N = 700
    X, y, raw = build(N, seed=7)
    X = X[:, :10]; FEAT_M = FEATURES[:10]          # drop "dur" (last column) from the model
    Xtr, Xte, ytr, yte = train_test_split(X, y, test_size=0.25, stratify=y, random_state=1)
    clf = DecisionTreeClassifier(max_depth=6, min_samples_leaf=8, random_state=0)
    clf.fit(Xtr, ytr)
    acc = clf.score(Xte, yte)
    cv = cross_val_score(DecisionTreeClassifier(max_depth=6, min_samples_leaf=8, random_state=0), X, y, cv=5)
    cm = confusion_matrix(yte, clf.predict(Xte))
    print(f"samples {len(y)} | hold-out accuracy {acc:.3f} | 5-fold CV {cv.mean():.3f} +/- {cv.std():.3f}")
    print("tree depth", clf.get_depth(), "leaves", clf.get_n_leaves())
    print("classes:", CLASSES); print(cm)
    imp = sorted(zip(FEAT_M, clf.feature_importances_), key=lambda a: -a[1])
    print("feature importance:", [(n, round(float(v), 3)) for n, v in imp if v > 0])
    clf.fit(X, y)                                   # final model uses all simulated data
    t = clf.tree_
    probs = t.value[:, 0, :]; probs = probs / probs.sum(axis=1, keepdims=True)
    model = {
        "version": 1, "type": "decision_tree",
        "note": "Trained on SIMULATED burn curves only. Not validated on a real incinerator.",
        "profile": CFG, "features": FEAT_M, "classes": CLASSES,
        "trained_on": {"samples": int(len(y)), "per_class": N, "holdout_accuracy": round(float(acc), 3),
                       "cv_accuracy": round(float(cv.mean()), 3), "depth": int(clf.get_depth()),
                       "leaves": int(clf.get_n_leaves())},
        "tree": {"left": t.children_left.tolist(), "right": t.children_right.tolist(),
                 "feature": t.feature.tolist(), "threshold": [round(float(v), 6) for v in t.threshold],
                 "proba": [[round(float(v), 4) for v in row] for row in probs]},
    }
    json.dump(model, open("ai/model.json", "w"))
    vec = [{"tr": tr, "gas": g, "feat": [float(v) for v in f],
            "proba": [round(float(v), 4) for v in clf.predict_proba([f[:10]])[0]]} for tr, g, f in raw]
    json.dump(vec, open("ai/testvec.json", "w"))
    print("wrote ai/model.json and ai/testvec.json (", len(vec), "cross-check vectors )")
