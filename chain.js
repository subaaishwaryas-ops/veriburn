// Tamper-evident log: every record includes the SHA-256 of the previous one.
// The chain head + count are anchored in a SEPARATE file so deleting the last record is also detected.
// Limits: cannot prove probe placement; someone who rewrites BOTH files and recomputes all hashes is not caught
// (note the head hash at inspection to anchor it externally).
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const DIR = path.join(__dirname, 'data'), LOG = path.join(DIR, 'cycles.jsonl'), ANC = path.join(DIR, 'anchor.json');
const GEN = '0'.repeat(64);
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const trHash = tr => sha(tr.join(',')).slice(0, 8);
fs.mkdirSync(DIR, { recursive: true });

const all = () => fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
const anchor = () => fs.existsSync(ANC) ? JSON.parse(fs.readFileSync(ANC, 'utf8')) : { n: 0, head: GEN };
const save = L => fs.writeFileSync(LOG, L.map(x => JSON.stringify(x)).join('\n') + (L.length ? '\n' : ''));

function append(c) {
  const L = all(), A = anchor();
  const rec = [L.length + 1, c.startS, c.dur, Math.round(c.peak * 10), c.inBand, c.intr, c.maxGap, c.sPk, c.cPk, trHash(c.tr), c.verdict, A.head,
    c.ai ? c.ai.cls : '-', c.ai ? c.ai.score : '-', c.ai ? (c.ai.anomaly.state === 'unusual' ? 1 : 0) : '-'].join('|');
  const hash = sha(rec);
  fs.appendFileSync(LOG, JSON.stringify({ rec, hash, tr: c.tr, why: c.why, ai: c.ai || null }) + '\n');
  fs.writeFileSync(ANC, JSON.stringify({ n: L.length + 1, head: hash }));
  return { rec, hash };
}
function verify() {
  const L = all(), A = anchor(); let prev = GEN, bad = 0;
  for (let i = 0; i < L.length; i++) {
    const f = L[i].rec.split('|');
    if (sha(L[i].rec) !== L[i].hash || f[11] !== prev || trHash(L[i].tr) !== f[9]) { bad = i + 1; break; }
    prev = L[i].hash;
  }
  const status = bad ? 'BROKEN' : (L.length !== A.n || (L.length && prev !== A.head) ? 'TRUNCATED' : 'INTACT');
  return { status, records: L.length, expected: A.n, badAt: bad, head: anchor().head };
}
function tamper(mode) {
  const L = all(); if (!L.length) return;
  if (mode === 'cut') L.pop(); else { const f = L[0].rec.split('|'); f[3] = String(+f[3] + 100); L[0].rec = f.join('|'); }
  save(L);
}
function reset() { fs.rmSync(LOG, { force: true }); fs.rmSync(ANC, { force: true }); }
module.exports = { all, append, verify, tamper, reset };
