// PC test harness for edge_ai.h: reads the same serial commands the ESP32 receives (C,... and X,...)
// and prints the same AI,... lines. Build: g++ -std=c++11 -O2 -I../veriburn_dashboard_feed edge_host.cpp -o edge_host
#include <stdio.h>
#include <string.h>
#include "edge_ai.h"
int main() {
  edge::Recorder rec; edge::Cfg tmp; char line[256], buf[512];
  setvbuf(stdout, NULL, _IOLBF, 0);
  printf("E,ready,%u\n", (unsigned)EDGE_MODEL_BYTES);
  while (fgets(line, sizeof line, stdin)) {
    size_t n = strlen(line); while (n && (line[n - 1] == '\n' || line[n - 1] == '\r')) line[--n] = 0;
    double t; int s, c; char k = edge::parseCommand(line, &tmp, &t, &s, &c);
    if (k == 'C') rec.setCfg(tmp);
    else if (k == 'X') { edge::Result r; if (rec.sample(t, s, c, r)) { edge::formatAI(r, 0, buf, sizeof buf); puts(buf); } }
  }
  return 0;
}
