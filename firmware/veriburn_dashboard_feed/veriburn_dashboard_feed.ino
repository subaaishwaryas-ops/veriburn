/* ==========================================
          VERIBURN - ESP32 SYSTEM
   MAX6675 + MQ-7 + RGB LED + BUZZER
   + CSV feed to the dashboard
   + LED/buzzer follow the dashboard (live state and cycle verdict)
   ==========================================
   OUT (every 2 s):  uptime_s,temp_C,smoke_idx,co_idx,running,co_raw
   EDGE AI (runs ON THIS CHIP, see edge_ai.h + model_tree.h):
       - records every burn cycle, applies the PASS/REVIEW/FAIL/FAULT rules, computes 11 features and
         walks the 23-node decision tree (burn type + confidence)
       - at the end of a cycle it prints   AI,id,verdict,cls,conf,us,dur,inBand,maxGap,intr,peak,sPk,cPk,modelBytes,f0..f10
         (before the CSV line) and  E,hb,modelBytes,running  every 2 s as a heartbeat
       - works with NO dashboard: the LED + buzzer show the on-chip verdict
   IN  (from dashboard, one per line):
       S,G | S,A | S,B | S,R      live state: green (in band) / amber (out of band) / blue (idle) / red (fault)
       V,PASS | V,REVIEW | V,FAIL | V,FAULT   cycle verdict: colour held 6 s + buzzer pattern
       C,lo,hi,start,end,req,gap,maxValid     burn rules (applied between cycles)
       X,temp|nan,smoke,co                    replay one simulated sample through the real chip (dashboard simulator)
   If the dashboard is not sending commands, the LED/buzzer use the local rules below.
   Close Serial Monitor before using the dashboard (one program per port).
*/

#include "edge_ai.h"

#define MAX_SCK 18
#define MAX_CS  5
#define MAX_SO  19
#define MQ7_PIN 34              // AO through a 10k/20k divider, never straight from 5 V
#define RED_PIN   26   // your RED LED
#define GREEN_PIN 25   // your GREEN LED
#define BLUE_PIN  27   // your AMBER LED (shows 'idle' here)
#define BUZZER_PIN 23

// Local rules (used only when the dashboard is not driving the LED). Match the dashboard "room" profile at 27 C.
#define TEMP_LOW  30.0
#define TEMP_HIGH 72.0
// Burn rules used by the ON-CHIP recorder until the dashboard sends its own (C,...). Room profile at 27 C (lo=A+5, hi=A+35, start=A+3, end=A+2).
#define EDGE_LO 32.0
#define EDGE_HI 62.0
#define EDGE_START 30.0
#define EDGE_END 29.0
#define EDGE_REQ 20.0           // seconds in band needed for PASS
#define EDGE_GAP 10.0
#define EDGE_MAXVALID 1023.0    // MAX6675 range limit
#define GAS_THRESHOLD 1800      // raw ADC, only after the warm-up/calibration
#define CO_WARMUP_S 120         // MQ-7 warm-up before the 'clean air = 0' baseline is taken (use 300 for best results)
#define CO_SPAN     800         // ADC counts above baseline that show as index 100 (lower = more sensitive)
#define VERBOSE 0
#define CSV_PERIOD_MS 2000      // the dashboard counts each line as 2 s

unsigned long bootMs = 0, lastCsv = 0, lastRead = 0, lastCmdMs = 0, verdictUntil = 0;
float coBase = 0, gasSm = 0;
bool coCal = false;
float temperature = 0;
int gasValue = 0;
bool tempFault = false, highTemperature = false, gasWarning = false;
char cmdState = 'B', verdictCol = 'G';
String inBuf;
edge::Recorder rec;                       // the on-chip burn recorder + AI
unsigned long lastInject = 0;             // last simulated sample (X,...) from the dashboard
bool edgeDone = false; edge::Result edgeRes;   // last cycle finished on the chip

// ---------- MAX6675 ----------
float readTemperature() {
  uint16_t data = 0;
  digitalWrite(MAX_CS, LOW);
  delayMicroseconds(2);
  for (int i = 15; i >= 0; i--) {
    digitalWrite(MAX_SCK, HIGH);
    delayMicroseconds(2);
    if (digitalRead(MAX_SO)) data |= (1 << i);
    digitalWrite(MAX_SCK, LOW);
    delayMicroseconds(2);
  }
  digitalWrite(MAX_CS, HIGH);
  if (data & 0x04) return -999;          // thermocouple open
  return (data >> 3) * 0.25;
}

// ---------- LED (common cathode) + buzzer ----------
void setRGB(bool r, bool g, bool b) { digitalWrite(RED_PIN, r); digitalWrite(GREEN_PIN, g); digitalWrite(BLUE_PIN, b); }
void showCol(char c) {
  if (c == 'G') setRGB(0, 1, 0);
  else if (c == 'A') setRGB(1, 1, 0);
  else if (c == 'R') setRGB(1, 0, 0);
  else setRGB(0, 0, 1);
}
#if ESP_ARDUINO_VERSION_MAJOR >= 3
  #define BUZZ_ATTACH() ledcAttach(BUZZER_PIN, 2000, 8)
  #define BUZZ_TONE(f)  ledcWriteTone(BUZZER_PIN, f)
#else
  #define BUZZ_ATTACH() do { ledcSetup(0, 2000, 8); ledcAttachPin(BUZZER_PIN, 0); } while (0)
  #define BUZZ_TONE(f)  ledcWriteTone(0, f)
#endif
void buzzerOn()  { BUZZ_TONE(2000); }
void buzzerOff() { BUZZ_TONE(0); }
void beep(int ms) { buzzerOn(); delay(ms); buzzerOff(); }

// ---------- CO trend index (relative, uncalibrated, NOT ppm) ----------
// median of 15 quick reads removes single-sample noise spikes
int readMedian(int pin) {
  int a[15];
  for (int i = 0; i < 15; i++) { a[i] = analogRead(pin); delayMicroseconds(300); }
  for (int i = 1; i < 15; i++) { int k = a[i], j = i - 1; while (j >= 0 && a[j] > k) { a[j + 1] = a[j]; j--; } a[j + 1] = k; }
  return a[7];
}
// filtered MQ-7 value + self-adjusting baseline
int updateGas() {
  int raw = readMedian(MQ7_PIN);
  gasSm = (gasSm == 0) ? raw : gasSm * 0.7f + raw * 0.3f;               // smoothing
  if (!coCal) {
    if (millis() - bootMs >= CO_WARMUP_S * 1000UL) { coBase = gasSm; coCal = true; }   // baseline AFTER warm-up
  } else {
    if (gasSm < coBase) coBase = gasSm;                                  // follow the sensor down at once
    else coBase += (gasSm - coBase) * 0.002f;                            // creep up slowly: absorbs drift, not real events
  }
  return (int)gasSm;
}
int coIndex(int raw) {
  if (!coCal) return 0;                                                  // 0 during warm-up
  long v = (long)((raw - coBase) * 100.0f / CO_SPAN);
  if (v < 0) v = 0;
  if (v > 100) v = 100;
  return (int)v;
}

// ---------- commands from the dashboard ----------
void verdictFeedback(const String& v) {
  verdictUntil = millis() + 6000;
  if (v == "PASS")        { verdictCol = 'G'; showCol('G'); beep(150); }
  else if (v == "REVIEW") { verdictCol = 'A'; showCol('A'); beep(150); delay(120); beep(150); }
  else if (v == "FAIL")   { verdictCol = 'R'; showCol('R'); beep(800); }
  else                    { verdictCol = 'R'; showCol('R'); for (int i = 0; i < 3; i++) { beep(150); delay(120); } }   // FAULT
}
// ---------- edge AI: run one sample through the on-chip recorder and report a finished cycle ----------
void edgeFeed(double t, int smoke, int co, bool injected) {
  edge::Result r;
  uint32_t t0 = micros();
  bool fin = rec.sample(t, smoke, co, r);
  uint32_t us = micros() - t0;                     // time for the whole step incl. features + tree on a finished cycle
  if (!fin) return;
  char buf[320];
  edge::formatAI(r, us, buf, sizeof buf);
  Serial.println(buf);                             // dashboard attaches this to the cycle and compares it with its own result
  if (!injected) { edgeRes = r; edgeDone = true; } // real cycle: drive the LED/buzzer from the chip's own verdict
}
void readCommands() {
  while (Serial.available()) {
    char ch = Serial.read();
    if (ch == '\n') {
      inBuf.trim();
      if (inBuf.startsWith("S,") && inBuf.length() > 2) { cmdState = inBuf[2]; lastCmdMs = millis(); }
      else if (inBuf.startsWith("V,")) verdictFeedback(inBuf.substring(2));
      else if (inBuf.startsWith("C,") || inBuf.startsWith("X,")) {
        edge::Cfg c = rec.cfg; double t = 0; int sm = 0, co = 0;
        char k = edge::parseCommand(inBuf.c_str(), &c, &t, &sm, &co);
        if (k == 'C') rec.setCfg(c);
        else if (k == 'X') { lastInject = millis(); edgeFeed(t, sm, co, true); }
      }
      inBuf = "";
    } else if (ch != '\r' && inBuf.length() < 60) inBuf += ch;
  }
}

// ---------- outputs ----------
void updateOutputs() {
  unsigned long now = millis();
  if (edgeDone) {                                                                      // the chip finished a real cycle: show its own verdict
    edgeDone = false;
    if (!(lastCmdMs > 0 && now - lastCmdMs < 5000)) {                                  // (if the dashboard is connected it sends V, itself)
      verdictFeedback(edge::VERDICT_NAME[edgeRes.verdict]);
    }
  }
  if (now < verdictUntil) { showCol(verdictCol); buzzerOff(); return; }               // cycle verdict colour
  if (lastCmdMs > 0 && now - lastCmdMs < 5000) {                                       // dashboard drives the state
    showCol(cmdState);
    if (cmdState == 'R') buzzerOn(); else buzzerOff();
    return;
  }
  if (tempFault || highTemperature || gasWarning) { setRGB(1, 0, 0); buzzerOn(); }     // local rules
  else {
    buzzerOff();
    if (temperature < TEMP_LOW) setRGB(0, 0, 1); else setRGB(0, 1, 0);
  }
}

void setup() {
  Serial.begin(115200);
  pinMode(MAX_SCK, OUTPUT);
  pinMode(MAX_CS, OUTPUT);
  pinMode(MAX_SO, INPUT);
  digitalWrite(MAX_CS, HIGH);
  digitalWrite(MAX_SCK, LOW);
  pinMode(MQ7_PIN, INPUT);
  analogReadResolution(12);
  pinMode(RED_PIN, OUTPUT);
  pinMode(GREEN_PIN, OUTPUT);
  pinMode(BLUE_PIN, OUTPUT);
  BUZZ_ATTACH();
  buzzerOff();
  setRGB(0, 0, 1);
  Serial.println();
  Serial.println("VERIBURN SYSTEM");
  Serial.println("uptime_s,temp_C,smoke_idx,co_idx,running,co_raw");   // header; the dashboard ignores it
  edge::Cfg c;
  c.lo = EDGE_LO; c.hi = EDGE_HI; c.start = EDGE_START; c.end = EDGE_END; c.req = EDGE_REQ; c.gap = EDGE_GAP; c.maxValid = EDGE_MAXVALID;
  rec.setCfg(c);
  Serial.print("E,boot,"); Serial.println((unsigned)EDGE_MODEL_BYTES);   // edge AI present
  bootMs = millis();
  delay(1500);
}

void loop() {
  readCommands();

  if (millis() - lastRead >= 1000) {                            // MAX6675 needs >220 ms between reads
    lastRead = millis();
    temperature = readTemperature();
    gasValue = updateGas();
    tempFault = (temperature == -999);
    highTemperature = !tempFault && temperature > TEMP_HIGH;
    gasWarning = coCal && gasValue > GAS_THRESHOLD;
  }

  if (millis() - lastCsv >= CSV_PERIOD_MS) {
    lastCsv = millis();
    int coIdx = coIndex(gasValue);
    double tRep = tempFault ? -99.0 : (double)((long)(temperature * 100 + (temperature >= 0 ? 0.5 : -0.5))) / 100.0;   // 2 decimals: the chip and the dashboard see identical numbers
    if (millis() - lastInject > 3000)                 // not while the dashboard is replaying a simulated burn
      edgeFeed(tempFault ? NAN : tRep, 0, coIdx, false);
    Serial.print("E,hb,"); Serial.print((unsigned)EDGE_MODEL_BYTES); Serial.print(","); Serial.println(rec.isRunning() ? 1 : 0);
    Serial.print(millis() / 1000);                    Serial.print(",");
    Serial.print(tRep, 2);                            Serial.print(",");
    Serial.print(0);                                  Serial.print(",");   // no MQ-2: smoke index 0
    Serial.print(coIdx);                              Serial.print(",");
    Serial.print(rec.isRunning() ? 1 : 0);            Serial.print(",");
    Serial.println(gasValue);
#if VERBOSE
    Serial.println(tempFault ? "TEMPERATURE SENSOR ERROR" : "ok");
#endif
  }

  updateOutputs();
  delay(20);
}
