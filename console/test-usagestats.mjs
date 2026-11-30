// Usage page scanner + aggregation (usagestats.mjs), offline on fixture transcripts in a temp dir.
//   node console/test-usagestats.mjs        (exit 0 = pass)
import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os'; import assert from 'node:assert/strict';
import { scan, aggregate, loadIndex, costOf, modelKey } from './usagestats.mjs';

const TZ = 'Europe/Vienna', NOW = Date.parse('2026-11-30T12:00:00Z'), H = 3600e3, D = 86400e3;
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-usagestats-')), P = path.join(WORK, 'projects'), FILE = path.join(WORK, 'usage-index.json');
fs.mkdirSync(path.join(P, '-proj', 'S1', 'subagents'), { recursive: true });
const seats = { S1: 'alpha', S2: 'beta' };
const line = (id, { sid = 'S1', ts = NOW - H, model = 'claude-opus-5-5', in: i = 10, out = 20, cw5 = 0, cw1h = 0, cr = 0, req = 'r' + id } = {}) => JSON.stringify({
  type: 'assistant', sessionId: sid, timestamp: new Date(ts).toISOString(), requestId: req, isSidechain: false,
  message: { id, model, usage: { input_tokens: i, output_tokens: out, cache_read_input_tokens: cr, cache_creation_input_tokens: cw5 + cw1h, cache_creation: { ephemeral_5m_input_tokens: cw5, ephemeral_1h_input_tokens: cw1h } } } }) + '\n';
const run = (now = NOW) => scan({ projects: P, file: FILE, seats, tz: TZ, now });
const agg = (r, now = NOW) => aggregate(r, loadIndex(FILE), now, TZ);
const seat = (a, s) => a.seats.find((x) => x.seat === s);
let failed = false;
try {
  // ---- prices ----
  assert.equal(modelKey('claude-opus-5-5-20261001'), 'claude-opus-5-5');
  assert.equal(modelKey('claude-opus-5-5[1m]'), 'claude-opus-5-5');
  assert.equal(modelKey('claude-opus-5-20260101'), 'claude-opus-5');
  assert.equal(modelKey('<synthetic>'), '<synthetic>');
  // opus 5.5: 1M of each -> in 4 + out 20 + 5m write 5 + 1h write 8 + cache read 0.20
  assert.equal(costOf('claude-opus-5-5', { in: 1e6, out: 1e6, cw5: 1e6, cw1h: 1e6, cr: 1e6 }).toFixed(6), (4 + 20 + 5 + 8 + 0.2).toFixed(6));
  assert.equal(costOf('claude-opus-5', { in: 0, out: 0, cw5: 0, cw1h: 0, cr: 1e6 }).toFixed(6), '0.500000');   // default cache read 0.1 x input
  assert.equal(costOf('<synthetic>', { in: 1, out: 1, cw5: 0, cw1h: 0, cr: 0 }), null);
  assert.equal(modelKey('claude-haiku-5-5', 100000), 'claude-haiku-5-5');
  assert.equal(modelKey('claude-haiku-5-5', 100001), 'claude-haiku-5-5>100k');

  // ---- scan: dedupe of the same message written once per content block, seats incl. 'other', subagent file ----
  const f1 = path.join(P, '-proj', 'S1.jsonl');
  fs.writeFileSync(f1, line('m1', { cw5: 1000, cw1h: 2000, cr: 5000 }) + line('m1', { cw5: 1000, cw1h: 2000, cr: 5000 }) + line('m1', { cw5: 1000, cw1h: 2000, cr: 5000 })
    + JSON.stringify({ type: 'user', sessionId: 'S1', timestamp: new Date(NOW).toISOString(), message: { content: 'hi' } }) + '\n'
    + line('m2', { sid: 'NOPE' }) + line('m3', { sid: 'S2', model: 'claude-future-9' }) + line('m6', { sid: 'S2', model: '<synthetic>' }));   // m6: a <synthetic> placeholder is not a model call, never counted
  fs.writeFileSync(path.join(P, '-proj', 'S1', 'subagents', 'agent-a.jsonl'), line('m4', { model: 'claude-haiku-5-5', in: 50000, cr: 60000 }) + line('m5', { model: 'claude-haiku-5-5', in: 1000 }));

  let st = run();
  assert.equal(st.requests, 5, 'm1 (3 lines) + m2 + m3 + m4 + m5; the <synthetic> m6 skipped');
  assert.equal(st.dup, 2);
  let a = agg('24h');
  assert.equal(seat(a, 'alpha').req, 3, 'm1 + subagent m4 + m5 (parent sessionId)');
  assert.equal(seat(a, 'other').req, 1);
  assert.equal(seat(a, 'beta').req, 1);
  assert.equal(seat(a, 'beta').cost, null, 'unknown model: tokens counted, no price');
  assert.equal(seat(a, 'beta').in, 10);
  const opus = a.models.find((m) => m.model === 'claude-opus-5-5');
  assert.equal(opus.req, 2);
  assert.equal(opus.cost.toFixed(8), ((20 * 4 + 40 * 20 + 1000 * 5 + 2000 * 8 + 5000 * 0.2) / 1e6).toFixed(8));
  assert.equal(seat(a, 'alpha').cacheHit.toFixed(6), (65000 / (65000 + 10 + 50000 + 1000 + 1000 + 2000)).toFixed(6), 'cr / (cr + in + cw5 + cw1h)');
  assert.equal(a.models.find((m) => m.model === 'claude-haiku-5-5>100k').cost.toFixed(8), ((50000 * 0.5 + 20 * 2.5 + 60000 * 0.05) / 1e6).toFixed(8));
  assert.equal(a.models.find((m) => m.model === 'claude-haiku-5-5').cost.toFixed(8), ((1000 * 0.1 + 20 * 0.5) / 1e6).toFixed(8));
  assert.equal(a.total.req, 5); assert.equal(a.total.unpriced, 1);

  // ---- incremental: an appended line is the only one read; a half-written line waits; a rerun counts nothing new ----
  const off = fs.statSync(f1).size;
  fs.appendFileSync(f1, line('m6') + line('m7').slice(0, 40));
  st = run(); assert.equal(st.requests, 1); assert.equal(st.read, 1); assert.ok(st.bytes < off, 'read from the saved offset, not the top');
  fs.appendFileSync(f1, line('m7').slice(40));
  st = run(); assert.equal(st.requests, 1, 'the completed line is counted now');
  st = run(); assert.equal(st.requests, 0); assert.equal(st.read, 0);
  assert.equal(agg('24h').total.req, 7);
  // truncated / replaced file: read from the top again, the dedupe keeps the old requests counted once
  fs.writeFileSync(f1, line('m1', { cw5: 1000, cw1h: 2000, cr: 5000 }) + line('m8'));
  st = run(); assert.equal(st.requests, 1); assert.equal(st.dup, 1);
  assert.equal(agg('24h').total.req, 8);
  // a copy of a session file in another project folder (a moved conversation) adds nothing
  fs.mkdirSync(path.join(P, '-moved')); fs.copyFileSync(f1, path.join(P, '-moved', 'S1.jsonl'));
  st = run(); assert.equal(st.requests, 0); assert.equal(st.dup, 2);

  // ---- ranges and pruning ----
  const f2 = path.join(P, '-proj', 'S2.jsonl');
  fs.writeFileSync(f2, line('d3', { sid: 'S2', ts: NOW - 3 * D }) + line('d20', { sid: 'S2', ts: NOW - 20 * D }) + line('d80', { sid: 'S2', ts: NOW - 80 * D }) + line('d100', { sid: 'S2', ts: NOW - 100 * D }));
  st = run(); assert.equal(st.requests, 3); assert.equal(st.old, 1, 'older than 92 days: not counted');
  assert.equal(agg('24h').total.req, 8); assert.equal(agg('7d').total.req, 9); assert.equal(agg('30d').total.req, 10); assert.equal(agg('90d').total.req, 11);
  // 85 days on, the scan drops what left the 92-day window (day buckets, hourly buckets, dedupe ids): d20 and d80 go, d3 (88 days) and m1..m8 (85 days) stay
  const later = NOW + 85 * D; run(later);
  const idx = loadIndex(FILE);
  assert.equal(aggregate('90d', idx, later, TZ).total.req, 9);
  assert.equal(aggregate('7d', idx, later, TZ).total.req, 0);
  assert.ok(Object.keys(idx.days).length && Object.keys(idx.days).every((k) => k.slice(0, 10) >= '2026-11-24'), 'day buckets older than 92 days pruned');
  assert.equal(Object.keys(idx.hours).length, 0, 'hourly buckets older than 49 h pruned');
  assert.ok(Object.keys(idx.seen).every((d) => d >= '2026-11-24'), 'dedupe ids pruned with the days');
} catch (e) { failed = true; console.error(e); }
fs.rmSync(WORK, { recursive: true, force: true });
if (failed) { console.error('test-usagestats: FAIL'); process.exit(1); }
console.log('test-usagestats: OK (prices, dedupe, seats, incremental, truncate, copies, ranges, pruning)');
