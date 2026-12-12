/*
  VeriBurn demo v2  -  per-cycle verification + CO/smoke trend + tamper-evident log
  Board : ESP32 (Arduino core 2.x or 3.x)
  Libs  : "DHT sensor library" (Adafruit) + "Adafruit Unified Sensor"
  FS    : LittleFS (built in). WiFi AP "VeriBurn" / "veriburn123"  ->  http://192.168.4.1

  HONEST SCOPE (say this on the slides):
   - DHT22 works only to ~80 C, so the demo uses a SCALED band (45-70 C), not CPCB 800+/-50 C.
   - MQ-2 = smoke/combustible-gas TREND. MQ-7 = CO TREND (relative index, uncalibrated, no heater cycling).
     Neither is an emission measurement. No ppm values are shown or claimed.
   - Verdict comes from rules (time in band, interruptions, sensor integrity), NOT a weighted score.
   - Log is tamper-EVIDENT (hash chain + anchored head). It cannot prove probe placement.
   - Output is a readiness record, not a compliance certificate.
*/
#include <WiFi.h>
#include <WebServer.h>
#include <LittleFS.h>
#include <Preferences.h>
#include <DHT.h>

// ======== SENSOR + NETWORK OPTIONS (edit these) ========
#define USE_MAX31856 1        // 1 = K-type thermocouple on MAX31856 (software SPI pins below). Needs lib "Adafruit MAX31856"
#define ROOM_TEST     1       // 1 = room-temperature test (fingers / warm water) with thresholds relative to AMBIENT_C
#define AMBIENT_C     27      // room temperature in C. MUST match AMBIENT on the server
#define USE_MAX6675   0       // 1 = MAX6675 module instead (lib "MAX6675 library" by Adafruit). Same pins, no SDI
#define HAS_SMOKE     0       // 0 = no MQ-2 connected (smoke channel forced to 0)
#define MAX_CS   5
#define MAX_MOSI 21           // MAX31856 SDI
#define MAX_MISO 19           // MAX31856 SDO
#define MAX_CLK  18           // MAX31856 SCK   (GPIO23 stays free for the buzzer)
#define WIFI_POST 0           // 1 = also POST every sample to the laptop server over WiFi (USB serial still prints)
#define STA_SSID  "YOUR_HOTSPOT_NAME"
#define STA_PASS  "YOUR_HOTSPOT_PASSWORD"
#define SERVER_URL "http://192.168.137.1:3000/api/sample"   // laptop IP from ipconfig; 192.168.137.1 = Windows Mobile Hotspot
#if USE_MAX31856
#include <Adafruit_MAX31856.h>
Adafruit_MAX31856 maxthermo(MAX_CS, MAX_MOSI, MAX_MISO, MAX_CLK);
#endif
#if USE_MAX6675
#include <max6675.h>
MAX6675 thermo6675(MAX_CLK, MAX_CS, MAX_MISO);
#endif
#if WIFI_POST
#include <HTTPClient.h>
#endif
#include "mbedtls/sha256.h"

// ================= PIN CONFIG =================
#define DHT_PIN     4
#define SMOKE_PIN   34      // MQ-2 AO via 10k/20k divider
#define CO_PIN      35      // MQ-7 AO via 10k/20k divider (optional)
#define PIN_R       25
#define PIN_G       26
#define PIN_B       27
#define BUZZER_PIN  23      // buzzer + pin (change if yours differs)
#define BUZZER_MODE 1       // 0 = muted, 1 = ACTIVE buzzer (beeps by itself on DC), 2 = PASSIVE buzzer (needs a tone)
#define BUZZER_HZ   2300
#define BUZZER_ALARM_REPEAT 1   // 0 = hard-limit alarm beeps once per event instead of repeating
#define LED_COMMON_ANODE 0  // set 1 if your RGB LED is common-anode
#define HAS_CO      1       // set 0 if no MQ-7 is wired
#define DEMO_TOOLS  1       // tamper/reset buttons. Set 0 for anything real.

// ================= VERIFICATION RULES (scaled demo values; all ASSUMPTIONS) =================
#if ROOM_TEST && (USE_MAX31856 || USE_MAX6675)
// ROOM TEST values (relative to ambient). NOT an incinerator. ASSUMPTIONS.
const float    BAND_LO = AMBIENT_C + 5, BAND_HI = AMBIENT_C + 35;
const float    CYCLE_START = AMBIENT_C + 3, CYCLE_END = AMBIENT_C + 2;
const float    HARD_LIMIT = AMBIENT_C + 45;
const float    MAX_VALID = 1300.0;
#elif USE_MAX31856 || USE_MAX6675
// BENCH values for a heat gun / hot plate / oven test. Replace with values from the standard for the real unit. ASSUMPTIONS.
const float    BAND_LO = 100.0, BAND_HI = 200.0;
const float    CYCLE_START = 60.0, CYCLE_END = 55.0;
const float    HARD_LIMIT = 250.0;
const float    MAX_VALID = 1300.0;               // K-type upper range
#else
const float    BAND_LO = 45.0, BAND_HI = 70.0;   // target band (scaled DHT22 demo)
const float    CYCLE_START = 40.0, CYCLE_END = 38.0;
const float    HARD_LIMIT = 75.0;                // protects the DHT22
const float    MAX_VALID = 85.0;
#endif
const uint16_t REQ_DWELL_S = 30;                 // required seconds in band
const uint16_t MAX_GAP_S   = 10;                 // longest allowed drop out of band
const uint8_t  END_DEBOUNCE = 5;                 // samples below CYCLE_END to end cycle
const uint8_t  STUCK_SAMPLES = 45;               // identical readings => suspicious sensor
const uint16_t MAX_CYCLE_S = 600;
const uint8_t  SMOKE_REVIEW = 40, CO_REVIEW = 40;  // relative index 0-100, in-band peak
const int      GAS_SPAN = 1200;                  // ADC counts above baseline = 100
const uint32_t WARMUP_MS = 30000;

#define SAMPLE_S   2         // DHT22 max rate is 0.5 Hz
#define TRACE_MAX  300
#define RING       8
#define LOGFILE    "/cycles.log"
#define GENESIS    "0000000000000000000000000000000000000000000000000000000000000000"

DHT dht(DHT_PIN, DHT22);
WebServer server(80);
Preferences prefs;

enum { V_PASS, V_REVIEW, V_FAIL, V_FAULT };
const char* VN[] = {"PASS", "REVIEW", "FAIL", "FAULT"};

struct Cycle {
  uint32_t id, startS; uint16_t durS, inBandS, maxGapS, n; int16_t peakT10;
  uint8_t interruptions, smokePk, coPk, verdict; int16_t trace[TRACE_MAX]; bool used;
};
Cycle ring[RING];

// ---- state ----
bool alarmBeeped = false;
bool calibrated = false, sensorFault = false, running = false, hardAlarm = false, inBandNow = false;
bool hasLast = false, coOk = HAS_CO; uint8_t lastVerdict = 0;
float lastT = NAN; float lastRawT = -999; uint8_t badReads = 0, stuckCnt = 0;
int smokeBase = 0, coBase = 0; uint8_t smokePct = 0, coPct = 0;
uint32_t tSample = 0, tGas = 0, bootMs = 0;
String lastWhy = "-", head = GENESIS; uint32_t logCount = 0;

// ---- current cycle ----
uint32_t cStartS; uint16_t cDur, cInBand, cMaxGap, cGapS, cN; float cPeak;
uint8_t cIntr, cSmokePk, cCoPk, endCnt; bool cEver, cGapOpen;
int16_t cTrace[TRACE_MAX];

// ================= helpers =================
void sha256hex(const char* s, char* out) {
  uint8_t h[32];
#if ESP_ARDUINO_VERSION_MAJOR >= 3
  mbedtls_sha256((const unsigned char*)s, strlen(s), h, 0);
#else
  mbedtls_sha256_ret((const unsigned char*)s, strlen(s), h, 0);
#endif
  for (int i = 0; i < 32; i++) sprintf(out + 2 * i, "%02x", h[i]);
}
uint32_t fnv(const int16_t* a, uint16_t n) {
  uint32_t h = 2166136261u;
  for (uint16_t i = 0; i < n; i++) { h ^= (uint8_t)(a[i] & 255); h *= 16777619u; h ^= (uint8_t)(a[i] >> 8); h *= 16777619u; }
  return h;
}
void setRGB(bool r, bool g, bool b) {
#if LED_COMMON_ANODE
  r = !r; g = !g; b = !b;
#endif
  digitalWrite(PIN_R, r); digitalWrite(PIN_G, g); digitalWrite(PIN_B, b);
}
void bzSet(bool on) {
#if BUZZER_MODE == 1
  digitalWrite(BUZZER_PIN, on);
#elif BUZZER_MODE == 2
#if ESP_ARDUINO_VERSION_MAJOR >= 3
  ledcWriteTone(BUZZER_PIN, on ? BUZZER_HZ : 0);
#else
  ledcWriteTone(7, on ? BUZZER_HZ : 0);
#endif
#endif
}
uint16_t bzPat[8]; uint8_t bzN = 0, bzI = 0; uint32_t bzT = 0; bool bzOn = false;
void buzz(const uint16_t* p, uint8_t n) {
  memcpy(bzPat, p, n * 2); bzN = n; bzI = 0; bzT = millis(); bzOn = true; bzSet(true);
}
void buzzUpdate() {
  if (!bzN) return;
  if (millis() - bzT >= bzPat[bzI]) {
    bzI++; bzT = millis();
    if (bzI >= bzN) { bzN = 0; bzOn = false; bzSet(false); return; }
    bzOn = !bzOn; bzSet(bzOn);
  }
}
int readAvg(int pin) { long s = 0; for (int i = 0; i < 8; i++) { s += analogRead(pin); delay(2); } return s / 8; }
uint8_t toPct(int raw, int base) { long v = (long)(raw - base) * 100 / GAS_SPAN; return v < 0 ? 0 : (v > 100 ? 100 : v); }

void calibrate() {
  long s = 0, c = 0;
  for (int i = 0; i < 20; i++) { s += analogRead(SMOKE_PIN); c += analogRead(CO_PIN); delay(50); }
  smokeBase = s / 20; coBase = c / 20;
  coOk = HAS_CO && coBase > 100 && coBase < 4000;   // floating/absent pin => CO channel off
  calibrated = true;
}

// ================= tamper-evident log =================
void appendLog(const Cycle& c) {
  char rec[200], hx[65];
  snprintf(rec, sizeof(rec), "%lu|%lu|%u|%d|%u|%u|%u|%u|%u|%08lx|%s|%s",
           (unsigned long)c.id, (unsigned long)c.startS, c.durS, c.peakT10, c.inBandS, c.interruptions,
           c.maxGapS, c.smokePk, c.coPk, (unsigned long)fnv(c.trace, c.n), VN[c.verdict], head.c_str());
  sha256hex(rec, hx);
  File f = LittleFS.open(LOGFILE, FILE_APPEND);
  if (f) { f.printf("%s|%s\n", rec, hx); f.close(); }
  head = String(hx); logCount++;
  prefs.putUInt("n", logCount); prefs.putString("h", head);   // anchor outside the log file
}
String verifyLog() {
  File f = LittleFS.open(LOGFILE, "r");
  String prev = GENESIS, last = GENESIS; uint32_t n = 0, bad = 0;
  if (f) {
    while (f.available()) {
      String ln = f.readStringUntil('\n'); ln.trim(); if (!ln.length()) continue;
      n++;
      int p = ln.lastIndexOf('|'); if (p < 0) { bad = n; break; }
      String rec = ln.substring(0, p), h = ln.substring(p + 1);
      String pv = rec.substring(rec.lastIndexOf('|') + 1);
      char hx[65]; sha256hex(rec.c_str(), hx);
      if (h != String(hx) || pv != prev) { bad = n; break; }
      prev = h; last = h;
    }
    f.close();
  }
  String st = "INTACT";
  if (bad) st = "BROKEN";
  else if (n != logCount || last != head) st = "TRUNCATED_OR_REPLACED";
  return "{\"status\":\"" + st + "\",\"records\":" + n + ",\"expected\":" + logCount + ",\"bad_at\":" + bad + ",\"head\":\"" + last + "\"}";
}

// ================= cycle logic =================
void startCycle() {
  running = true; cStartS = millis() / 1000; cDur = cInBand = cMaxGap = cGapS = cN = 0; cPeak = -100;
  cIntr = cSmokePk = cCoPk = endCnt = 0; cEver = cGapOpen = false; lastWhy = "cycle running";
}
void finishCycle(bool faulted) {
  running = false; hardAlarm = false;
  uint8_t v; String why;
  if (faulted)                             { v = V_FAULT;  why = "sensor fault/stuck during cycle - not verifiable"; }
  else if (cInBand < REQ_DWELL_S)          { v = V_FAIL;   why = "time in band " + String(cInBand) + "s < required " + String(REQ_DWELL_S) + "s"; }
  else if (cMaxGap > MAX_GAP_S)            { v = V_FAIL;   why = "dropped out of band for " + String(cMaxGap) + "s (max " + String(MAX_GAP_S) + "s)"; }
  else if (cSmokePk >= SMOKE_REVIEW || (coOk && cCoPk >= CO_REVIEW)) { v = V_REVIEW; why = "band met, but smoke/CO trend high in band"; }
  else                                     { v = V_PASS;   why = "required dwell met, sensor valid"; }
  Cycle& c = ring[(logCount + 1) % RING];
  c.id = logCount + 1; c.startS = cStartS; c.durS = cDur; c.inBandS = cInBand; c.maxGapS = cMaxGap; c.n = cN;
  c.peakT10 = (int16_t)(cPeak * 10); c.interruptions = cIntr; c.smokePk = cSmokePk; c.coPk = cCoPk; c.verdict = v; c.used = true;
  memcpy(c.trace, cTrace, sizeof(cTrace));
  appendLog(c);
  lastVerdict = v; hasLast = true; lastWhy = why;
  static const uint16_t pPass[] = {150}, pRev[] = {150, 100, 150}, pFail[] = {800}, pFault[] = {150, 100, 150, 100, 150};
  if (v == V_PASS) buzz(pPass, 1); else if (v == V_REVIEW) buzz(pRev, 3); else if (v == V_FAIL) buzz(pFail, 1); else buzz(pFault, 5);
}
float readTemp() {
#if USE_MAX31856
  if (maxthermo.readFault()) return NAN;          // open circuit / short / out of range => fault path
  return maxthermo.readThermocoupleTemperature();
#elif USE_MAX6675
  return thermo6675.readCelsius();                // NAN when the thermocouple is open
#else
  return dht.readTemperature();
#endif
}
void postSample(float t) {
#if WIFI_POST
  if (WiFi.status() != WL_CONNECTED) return;
  HTTPClient h; h.begin(SERVER_URL); h.setTimeout(800); h.addHeader("Content-Type", "application/json");
  char b[96]; snprintf(b, sizeof(b), "{\"t\":%s,\"smoke\":%u,\"co\":%u}", isnan(t) ? "null" : String(t, 1).c_str(), smokePct, coPct);
  h.POST((uint8_t*)b, strlen(b)); h.end();
#endif
}
void onTempSample() {
  float t = readTemp();
  if (isnan(t) || t < -10 || t > MAX_VALID) { if (++badReads >= 3) sensorFault = true; }
  else {
    badReads = 0; lastT = t;
    if (t == lastRawT) stuckCnt = stuckCnt < 255 ? stuckCnt + 1 : 255; else stuckCnt = 0;
    lastRawT = t;
    sensorFault = running && stuckCnt >= STUCK_SAMPLES;       // flat signal mid-cycle = suspicious
    if (!running) sensorFault = false;
  }
  Serial.printf("%lu,%.1f,%u,%u,%d\n", millis() / 1000, isnan(t) ? -99.0 : t, smokePct, coPct, running);
  postSample(isnan(t) ? NAN : t);
  if (!calibrated) return;
  if (sensorFault) { if (running) finishCycle(true); return; }
  if (isnan(lastT)) return;
  hardAlarm = lastT >= HARD_LIMIT; if (!hardAlarm) alarmBeeped = false;
  if (!running) { if (lastT >= CYCLE_START) startCycle(); else { inBandNow = false; return; } }
  if (cN < TRACE_MAX) cTrace[cN++] = (int16_t)(lastT * 10);
  cDur += SAMPLE_S; if (lastT > cPeak) cPeak = lastT;
  inBandNow = lastT >= BAND_LO && lastT <= BAND_HI;
  if (inBandNow) {
    cInBand += SAMPLE_S;
    if (cGapOpen) { cIntr++; if (cGapS > cMaxGap) cMaxGap = cGapS; cGapOpen = false; cGapS = 0; }
    cEver = true;
    if (smokePct > cSmokePk) cSmokePk = smokePct;
    if (coOk && coPct > cCoPk) cCoPk = coPct;
  } else if (cEver) { cGapOpen = true; cGapS += SAMPLE_S; }  // final cool-down is never counted as interruption
  endCnt = (lastT < CYCLE_END) ? endCnt + 1 : 0;
  if (endCnt >= END_DEBOUNCE || cDur >= MAX_CYCLE_S) finishCycle(false);
}

// ================= LED =================
void updateLed() {
  uint32_t ms = millis(); bool b5 = (ms / 500) % 2, b1 = (ms / 1000) % 2;
  if (!calibrated)  { setRGB(0, 0, b5); return; }
  if (sensorFault)  { setRGB(b5, 0, 0); return; }
  if (hardAlarm)    { setRGB((ms / 150) % 2, 0, 0); return; }
  if (running)      { if (inBandNow) setRGB(0, 1, 0); else setRGB(1, 1, 0); return; }
  if (hasLast) {
    if (!b1) { setRGB(0, 0, 0); return; }
    if (lastVerdict == V_PASS) setRGB(0, 1, 0); else if (lastVerdict == V_REVIEW) setRGB(1, 1, 0); else setRGB(1, 0, 0);
  } else setRGB(0, 0, 1);
}

// ================= web =================
const char PAGE[] PROGMEM = R"rawliteral(<!doctype html><html><head><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1">
<title>VeriBurn</title><style>
:root{--bg:#14100e;--c:#201915;--t:#f2e9e1;--m:#a39485;--o:#ff9a3c;--g:#3ccf7a;--a:#f2c14e;--r:#ff5a4f}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--t);font:15px system-ui,sans-serif;padding:12px;max-width:760px;margin:auto}
h1{margin:4px 0;font-size:22px;color:var(--o)}.sub{color:var(--m);font-size:12px;margin-bottom:8px}
.card{background:var(--c);border-radius:12px;padding:12px;margin:10px 0}.row{display:flex;gap:10px;flex-wrap:wrap}.k{flex:1;min-width:120px}
.big{font-size:28px;font-weight:700}.lbl{color:var(--m);font-size:12px}.bar{height:8px;background:#000;border-radius:5px;overflow:hidden;margin-top:4px}.bar i{display:block;height:100%;background:var(--o)}
.b{display:inline-block;padding:2px 10px;border-radius:20px;font-weight:700;font-size:13px;color:#111}.PASS,.INTACT{background:var(--g)}.REVIEW,.WARMUP{background:var(--a)}.FAIL,.FAULT,.BROKEN,.TRUNCATED_OR_REPLACED{background:var(--r)}.IDLE,.RUNNING{background:#7fb3ff}
canvas{width:100%;height:150px;background:#0c0908;border-radius:8px}button{background:var(--o);border:0;border-radius:8px;padding:8px 12px;font-weight:700;margin:3px 3px 0 0}
button.d{background:#4a3b33;color:var(--t)}.mono{font-family:monospace;font-size:11px;color:var(--m);word-break:break-all}.warn{font-size:12px;color:var(--a)}
</style></head><body>
<h1>VeriBurn</h1><div class=sub>Per-cycle burn verification &middot; offline &middot; <span id=conn>...</span></div>
<div class=warn>Scaled demo (DHT22 + MQ sensors). Real unit: K-type thermocouple + calibrated CO sensor. Readiness record, not a compliance certificate.</div>
<div class=card><div class=row>
<div class=k><div class=lbl>State</div><span id=st class="b IDLE">-</span></div>
<div class=k><div class=lbl>Temperature</div><div class=big id=t>-</div></div>
<div class=k><div class=lbl>Time in band</div><div class=big id=dw>-</div><div class=bar><i id=dwb style="width:0"></i></div></div></div>
<div class=row style="margin-top:8px"><div class=k><div class=lbl>Smoke trend (MQ-2, relative)</div><div class=bar><i id=sm style="width:0"></i></div></div>
<div class=k><div class=lbl>CO trend (MQ-7, relative, uncalibrated)</div><div class=bar><i id=co style="width:0"></i></div></div></div>
<div class=lbl style="margin-top:8px" id=why></div></div>
<div class=card><div class=lbl id=gtitle>Temperature per cycle (shaded = target band, dashed = hard limit)</div><canvas id=cv width=720 height=300></canvas></div>
<div class=card><button id=ver>Verify log integrity</button><button class=d id=rc>Recalibrate clean air</button>
<span id=vr class=b style="display:none"></span><div class=mono id=vd></div>
<div id=demo style="display:none"><div class=lbl style="margin-top:8px">DEMO ONLY</div>
<button class=d onclick="act('/api/tamper?m=edit')">Simulate edit</button><button class=d onclick="act('/api/tamper?m=cut')">Simulate delete last</button><button class=d onclick="if(confirm('Wipe log?'))act('/api/reset')">Reset log</button></div></div>
<div class=lbl>Cycle passports (newest first)</div><div id=list></div>
<script>
const $=i=>document.getElementById(i);let lo=45,hi=70,hard=75,ymax=85,req=30,lastN=-1;
function draw(cv,a,note){const c=cv.getContext('2d'),W=cv.width,H=cv.height;c.clearRect(0,0,W,H);const y0=20,y1=ymax,Y=v=>H-8-(v-y0)/(y1-y0)*(H-16);
c.fillStyle='rgba(60,207,122,.16)';c.fillRect(0,Y(hi),W,Y(lo)-Y(hi));c.strokeStyle='#ff5a4f';c.setLineDash([6,6]);c.beginPath();c.moveTo(0,Y(hard));c.lineTo(W,Y(hard));c.stroke();c.setLineDash([]);
c.fillStyle='#a39485';c.font='20px sans-serif';
if(!a.length){c.fillText(note||'no trace',12,H/2);return}
const n=Math.max(a.length,60);c.strokeStyle='#ff9a3c';c.lineWidth=3;c.beginPath();a.forEach((v,i)=>{const x=i/(n-1)*W;i?c.lineTo(x,Y(v)):c.moveTo(x,Y(v))});c.stroke();c.fillText(lo+'-'+hi+' C band',8,Y(hi)-6);c.fillText((a.length*2)+' s',W-70,H-12)}
async function act(u){await fetch(u);lastN=-1;poll()}
async function poll(){try{const d=await(await fetch('/api/live')).json();$('conn').textContent='connected';lo=d.lo;hi=d.hi;hard=d.hard;ymax=d.ymax;req=d.req;
$('st').textContent=d.st;$('st').className='b '+d.st;$('t').textContent=d.t==null?'FAULT':d.t.toFixed(1)+' C';
$('dw').textContent=d.dwell+' / '+req+' s';$('dwb').style.width=Math.min(100,d.dwell*100/req)+'%';
$('sm').style.width=d.smoke+'%';$('co').style.width=d.coOk?d.co+'%':'0';
$('why').textContent=(d.lastV?'Last cycle: '+d.lastV+' - ':'')+d.why+(d.coOk?'':' (CO channel not detected)');
if(d.demo)$('demo').style.display='block';
if(d.tr.length){draw($('cv'),d.tr);$('gtitle').textContent='Live cycle'}
if(d.count!==lastN){lastN=d.count;load()}}catch(e){$('conn').textContent='offline'}}
async function load(){const tx=await(await fetch('/api/log')).text();const L=tx.trim().split('\n').filter(x=>x).reverse().slice(0,10);$('list').innerHTML='';
for(const ln of L){const f=ln.split('|');const id=f[0],v=f[10];const e=document.createElement('div');e.className='card';
e.innerHTML='<b>Cycle #'+id+'</b> <span class="b '+v+'">'+v+'</span><div class=lbl>peak '+(f[3]/10).toFixed(1)+' C &middot; in band '+f[4]+'/'+req+' s &middot; interruptions '+f[5]+' (longest '+f[6]+' s) &middot; duration '+f[2]+' s &middot; smoke idx '+f[7]+' &middot; CO idx '+f[8]+'</div><canvas width=720 height=200></canvas><div class=mono>hash '+f[12]+'<br>prev '+f[11]+'</div>';
$('list').appendChild(e);const cv=e.querySelector('canvas');
fetch('/api/trace?id='+id).then(r=>r.text()).then(s=>{const a=s.trim()?s.trim().split(',').map(x=>x/10):[];draw(cv,a,'trace not kept after reboot (record is)');if(ln===L[0]&&a.length){draw($('cv'),a);$('gtitle').textContent='Cycle #'+id+' temperature'}})}}
$('ver').onclick=async()=>{const r=await(await fetch('/api/verify')).json();const s=$('vr');s.style.display='inline-block';s.textContent=r.status;s.className='b '+r.status;$('vd').textContent='records '+r.records+' / expected '+r.expected+(r.bad_at?' - first bad record #'+r.bad_at:'')+' - head '+r.head.slice(0,16)+'...'};
$('rc').onclick=()=>act('/api/recal');poll();setInterval(poll,2000);
</script></body></html>)rawliteral";

void handleLive() {
  String s = "{\"st\":\"";
  s += !calibrated ? "WARMUP" : (sensorFault ? "FAULT" : (running ? "RUNNING" : "IDLE"));
  s += "\",\"t\":"; s += (sensorFault || isnan(lastT)) ? String("null") : String(lastT, 1);
  s += ",\"smoke\":" + String(smokePct) + ",\"co\":" + String(coPct) + ",\"coOk\":" + (coOk ? "true" : "false");
  s += ",\"dwell\":" + String(running ? cInBand : 0) + ",\"req\":" + String(REQ_DWELL_S);
  s += ",\"count\":" + String(logCount) + ",\"lo\":" + String(BAND_LO, 0) + ",\"hi\":" + String(BAND_HI, 0) + ",\"hard\":" + String(HARD_LIMIT, 0) + ",\"ymax\":" + String(HARD_LIMIT + 10, 0);
  s += ",\"lastV\":" + (hasLast ? String("\"") + VN[lastVerdict] + "\"" : String("null"));
  s += ",\"why\":\"" + lastWhy + "\",\"demo\":" + String(DEMO_TOOLS) + ",\"tr\":[";
  if (running) for (uint16_t i = 0; i < cN; i++) { if (i) s += ","; s += String(cTrace[i] / 10.0, 1); }
  s += "]}";
  server.send(200, "application/json", s);
}
void handleLog() {
  File f = LittleFS.open(LOGFILE, "r");
  if (!f) { server.send(200, "text/plain", ""); return; }
  server.streamFile(f, "text/plain"); f.close();
}
void handleTrace() {
  uint32_t id = server.arg("id").toInt(); String s;
  Cycle& c = ring[id % RING];
  if (c.used && c.id == id) for (uint16_t i = 0; i < c.n; i++) { if (i) s += ","; s += String(c.trace[i]); }
  server.send(200, "text/plain", s);
}
#if DEMO_TOOLS
void handleTamper() {
  File f = LittleFS.open(LOGFILE, "r"); if (!f) { server.send(200, "text/plain", "no log"); return; }
  String all = f.readString(); f.close();
  if (server.arg("m") == "cut") {                       // delete the last record
    all.trim(); int p = all.lastIndexOf('\n'); all = (p < 0) ? "" : all.substring(0, p + 1);
  } else if (all.length()) all.setCharAt(0, all[0] == '9' ? '8' : '9');   // edit first record
  File w = LittleFS.open(LOGFILE, "w"); w.print(all); w.close();
  server.send(200, "text/plain", "ok");
}
void handleReset() {
  LittleFS.remove(LOGFILE); logCount = 0; head = GENESIS; prefs.putUInt("n", 0); prefs.putString("h", head);
  for (auto& c : ring) c.used = false; hasLast = false; lastWhy = "-"; server.send(200, "text/plain", "ok");
}
#endif

void setup() {
  Serial.begin(115200);
  pinMode(PIN_R, OUTPUT); pinMode(PIN_G, OUTPUT); pinMode(PIN_B, OUTPUT); pinMode(BUZZER_PIN, OUTPUT);
#if BUZZER_MODE == 2
#if ESP_ARDUINO_VERSION_MAJOR >= 3
  ledcAttach(BUZZER_PIN, BUZZER_HZ, 8);
#else
  ledcSetup(7, BUZZER_HZ, 8); ledcAttachPin(BUZZER_PIN, 7);
#endif
#endif
  analogReadResolution(12); dht.begin();
#if USE_MAX31856
  maxthermo.begin(); maxthermo.setThermocoupleType(MAX31856_TCTYPE_K);
#endif
  LittleFS.begin(true);
  prefs.begin("vb", false); logCount = prefs.getUInt("n", 0); head = prefs.getString("h", GENESIS);
  for (auto& c : ring) c.used = false;
  WiFi.mode(WIFI_AP_STA); WiFi.softAP("VeriBurn", "veriburn123");
#if WIFI_POST
  WiFi.begin(STA_SSID, STA_PASS);
#endif
  server.on("/", []() { server.send_P(200, "text/html", PAGE); });
  server.on("/api/live", handleLive);
  server.on("/api/log", handleLog);
  server.on("/api/trace", handleTrace);
  server.on("/api/verify", []() { server.send(200, "application/json", verifyLog()); });
  server.on("/api/recal", []() { if (!running) calibrate(); server.send(200, "text/plain", "ok"); });
#if DEMO_TOOLS
  server.on("/api/tamper", handleTamper);
  server.on("/api/reset", handleReset);
#endif
  server.begin(); bootMs = millis();
  Serial.println("uptime_s,temp_C,smoke_idx,co_idx,running");
}

void loop() {
  server.handleClient();
  uint32_t now = millis();
  if (!calibrated && now - bootMs >= WARMUP_MS) calibrate();
  if (now - tGas >= 500) {
    tGas = now;
    if (calibrated) { smokePct = HAS_SMOKE ? toPct(readAvg(SMOKE_PIN), smokeBase) : 0; coPct = coOk ? toPct(readAvg(CO_PIN), coBase) : 0; }
  }
  if (now - tSample >= SAMPLE_S * 1000UL) { tSample = now; onTempSample(); }
  if (hardAlarm && !bzN && (BUZZER_ALARM_REPEAT || !alarmBeeped)) { alarmBeeped = true; static const uint16_t pa[] = {300, 300}; buzz(pa, 2); }
  buzzUpdate(); updateLed();
}
