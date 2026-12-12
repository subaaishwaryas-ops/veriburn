# VeriBurn app (backend + dashboard + firmware)

## Run (Windows PowerShell, Node.js 18+)
```
cd veriburn-app
npm install
$env:PROFILE="room"; $env:AMBIENT=27; $env:REQ=20; npm start
```
Open http://localhost:3000 in Chrome or Edge. Port busy? add `$env:PORT=4000;` and open :4000.
Profiles: `demo` (DHT22 scaled 45-70 C), `room` (relative to AMBIENT, for fingers/warm water), `bench` (100-200 C, heat gun/hot plate).

## ESP32
1. Arduino IDE: open `firmware/veriburn_dashboard_feed/veriburn_dashboard_feed.ino` (folder name = file name), ESP32 Dev Module, upload.
   It prints `uptime_s,temp_C,smoke_idx,co_idx,running,co_raw` every 2 s (MAX6675 on 18/5/19, MQ-7 on GPIO34, RGB 25/26/27, buzzer 14).
2. Close Serial Monitor, plug in USB, start the server. The dashboard auto-connects to the CP210x/CH340/FTDI port and reconnects if you replug.
   Set `$env:SERIAL_PORT="COM4"` to force a port, `$env:NO_AUTO=1` to disable auto-connect.
3. Keep the MQ-7 in clean air for the first 30 s (it calibrates then). CO shows as a relative 0-100 index, not ppm.

`firmware/veriburn_demo/` is the larger standalone sketch (own WiFi page, hash chain on the device, thermocouple options).

## Dashboard
Live temperature + CO tiles, rolling 2-minute trend, thermal fingerprint of each cycle, cycle passports with hash chain, verify/tamper demo. Cycle log is stored in `data/`.

## Honest limits
Room/bench thresholds are assumptions, not the standard for a real unit. CO/smoke are trend indexes. The probe measures temperature where it sits. The log is tamper-evident, not tamper-proof. Readiness record, not a compliance certificate.

## LED + buzzer follow the dashboard (demo video)
The feed sketch listens for commands from the dashboard, so simulator runs also drive the hardware:
- live state: green = in band, amber = out of band, blue = idle, red + continuous buzzer = sensor fault
- cycle verdict (colour held 6 s): PASS green + 1 beep, REVIEW amber + 2 beeps, FAIL red + 1 long beep, FAULT red + 3 beeps
Works with "Connect (browser)" and with the server's own serial auto-connect. While a simulator scenario runs, real ESP32 readings are ignored so the demo is repeatable.

## AI layer (new)
Rules (`engine.js`) still decide PASS / FAIL / REVIEW / FAULT. `ai.js` adds, after every cycle:
1. **Burn type + likely cause + fix** - a small decision tree (`ai/model.json`) reads 10 features of the temperature curve and gas peak.
2. **Burn-quality score 0-100** - probability-weighted; the severity weights are set by the team (see `INFO` in `ai.js`).
3. **Per-unit anomaly check** - compares each burn with that unit's own healthy (PASS) history; needs 4 healthy cycles first.
The result is stored inside the hash-chained record, so editing it breaks the chain. Sensor-FAULT cycles are never scored.

Retrain (laptop, needs `pip install numpy scikit-learn`): `python ai/train.py`  -> rewrites `ai/model.json`.
Training data is SIMULATED burn curves (`ai/train.py`); the model is not validated on a real incinerator. Retrain on real labelled cycles after the pilot.
Runs on the laptop/gateway that hosts the dashboard (not on the ESP32 yet; a 13-leaf tree can be ported to C).

## Edge Twin (physics-informed AI, v3)
`twin.js` adds an advanced layer next to the decision tree. Rules still decide PASS / FAIL / REVIEW / FAULT.
1. **System identification**: each cycle is fitted with a first-order thermal model `T[k+1]-Ta = a(T[k]-Ta) + p[k]`. Cool-down gives the unit's time constant tau (heater off), the rise gives the implied heating drive. No heater-state sensor needed.
2. **Per-unit adaptation**: factory prior (`ai/twin_prior.json`, from the physics simulator) shrunk toward this unit's own healthy cycles (empirical Bayes). Works on cycle 1, sharpens as the unit logs PASS cycles.
3. **Calibrated alarm**: Mahalanobis distance of (ln tau, drive, roughness) with a conformal threshold (maximum over held-out normal cycles; leave-one-out conformal once the unit has 19+ healthy cycles).
4. **Live forecast**: the fitted model is rolled forward while a burn runs: plateau temperature and time to reach the band, "will miss band" warning.
5. **Explainable**: names the parameter that moved with its value, the usual value and the z-score. It never names a mechanical cause.
Sensor FAULT cycles are never scored. Ambient is tracked from idle readings (lower envelope), or set `AMBIENT`.

Files: `twin.js`, `ai/physim.js` (thermostat-heater simulator through the real Engine), `ai/calibrate.js` (writes the prior), `ai/bench.js` (benchmark table).
Re-run after changing the profile or sensors: `node ai/calibrate.js` then `node ai/bench.js`.
**Honest limits**: the prior and the benchmark use SIMULATED cycles. The tree in `ai/model.json` was trained on a different simulator, so on this benchmark it is out-of-distribution. Collect real bench cycles, rerun `node ai/calibrate.js` on them, and report only measured numbers. The anomaly check and the physics twin still run on the laptop; only the cycle recorder, rules, features and decision tree run on the chip (see below). The 0-100 burn-quality score uses team-set weights: treat it as a convenience, not evidence.


## Edge AI: the decision tree runs ON the ESP32

What runs on the chip (`firmware/veriburn_dashboard_feed/edge_ai.h` + `model_tree.h`): the cycle recorder, the PASS/REVIEW/FAIL/FAULT rules, the 11 features and the 23-node decision tree (about 943 bytes of model, 2.4 KB of RAM, no heap). It works with no laptop: the LED and buzzer show the on-chip verdict.

What still runs on the laptop: the per-unit anomaly check, the physics twin, the hash chain, the dashboard. The tree was trained on SIMULATED curves. Do not call it validated on a real incinerator.

**Flash:** open `firmware/veriburn_dashboard_feed/veriburn_dashboard_feed.ino` in Arduino IDE (keep `edge_ai.h` and `model_tree.h` in the same folder), board ESP32 Dev Module, upload. Set `EDGE_LO/HI/START/END/REQ` at the top to match your test (defaults = room profile at 27 C). The dashboard also sends its own rules (`C,` line) every 10 s, applied between cycles.

**Serial protocol (115200):** chip to PC: `E,hb,modelBytes,running` each 2 s and `AI,id,verdict,cls,conf,us,dur,inBand,maxGap,intr,peak,sPk,cPk,modelBytes,f0..f10` at the end of each cycle, before the CSV line. PC to chip: `S,` `V,` (LED/buzzer), `C,lo,hi,start,end,req,gap,maxValid` (rules), `X,temp|nan,smoke,co` (replay one simulated sample through the real chip).

**What the dashboard shows:** an "Edge AI (computed on the ESP32)" block per cycle with the chip's verdict and burn type, three agreement ticks (verdict, burn type, 11 features, all compared with the laptop's own result), the inference time in microseconds and the model size. Simulator buttons replay through the chip when it is connected (hardware-in-the-loop).

**Retrain, then re-export:** `python ai/train.py` then `node ai/export_c.js` (rewrites `model_tree.h`), then re-flash.

**Tests (no hardware needed):**
```
g++ -std=c++11 -O2 -Ifirmware/veriburn_dashboard_feed firmware/test/edge_host.cpp -o edge_host
node ai/edge_check.js ./edge_host          # 465 simulated cycles, chip code vs engine.js + ai.js, every field compared
NO_AUTO=1 PORT=3112 node server.js         # then, in a second terminal:
node ai/edge_e2e.js ./edge_host 3112       # simulator scenarios through the server with the PC build acting as the chip
```
On a PC build the microsecond timer reads 0; on the ESP32 it is the real time.
