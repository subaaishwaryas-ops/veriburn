// End-to-end test WITHOUT hardware: a PC build of the ESP32 code (edge_host) plays the role of the chip.
//   terminal 1: NO_AUTO=1 PORT=3112 node server.js        terminal 2: node ai/edge_e2e.js ./edge_host 3112
const { spawn } = require('child_process');
const exe = process.argv[2] || './edge_host', port = process.argv[3] || 3000, base = `http://localhost:${port}`;
const post = (u, b) => fetch(base + u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b || {}) }).then(r => r.json());
const sleep = ms => new Promise(r => setTimeout(r, ms));
(async () => {
  const chip = spawn(exe); let buf = '';
  chip.stdout.on('data', d => { buf += d; let k; while ((k = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, k).trim(); buf = buf.slice(k + 1); if (l) post('/api/edge', { line: l }); } });
  setInterval(() => post('/api/edge', { line: 'E,hb,943,0' }), 2000);          // heartbeat like the sketch
  const ac = new AbortController(), res = await fetch(base + '/api/stream', { signal: ac.signal }); let sb = '', ev = '';
  (async () => { const dec = new TextDecoder(); for await (const ch of res.body) { sb += dec.decode(ch); let k;
    while ((k = sb.indexOf('\n\n')) >= 0) { const blk = sb.slice(0, k); sb = sb.slice(k + 2); const m = /event: (\w+)\ndata: (.*)/s.exec(blk);
      if (m && m[1] === 'dev') { const l = JSON.parse(m[2]).line; if (/^[CX],/.test(l)) chip.stdin.write(l + '\n'); } } } })().catch(() => {});
  await sleep(2500);
  await post('/api/reset');
  const scen = (process.argv[4] || 'normal,degraded,loss,incomplete,gap,smoke,fault').split(',');
  for (const n of scen) { let r = await post('/api/sim/' + n); while (!r.started) { await sleep(500); r = await post('/api/sim/' + n); } while (true) { await sleep(500); const s = await (await fetch(base + '/api/cycles')).json(); if (s.length >= scen.indexOf(n) + 1) { await sleep(1000); break; } } }
  await sleep(1500);
  const cy = await (await fetch(base + '/api/cycles')).json(), info = await (await fetch(base + '/api/ai/info')).json(), v = await (await fetch(base + '/api/verify')).json();
  let bad = 0;
  cy.forEach((c, i) => { const g = c.ai && c.ai.edge, ok = g && g.present && g.agree.verdict && g.agree.cls && g.agree.features; if (!ok) bad++;
    console.log(`#${i + 1} ${scen[i].padEnd(10)} gateway: ${c.rec.split('|')[10]} / ${c.ai.cls}  |  chip: ${g && g.present ? g.verdict + ' / ' + g.cls + ' ' + g.us + 'us' : 'NO RESULT'}  | agree ${ok ? 'YES' : 'NO ' + JSON.stringify(g && g.agree)}`); });
  console.log('edge info:', JSON.stringify(info.edge)); console.log('hash chain:', v.ok === undefined ? JSON.stringify(v) : v.ok ? 'INTACT' : 'BROKEN');
  console.log(bad ? `FAILED: ${bad} cycle(s) without full agreement` : 'PASS: chip result equals gateway result on every cycle'); ac.abort(); chip.kill(); process.exit(bad ? 1 : 0);
})();
