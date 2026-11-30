// Usage page (GET /api/usagestats, app.js "Usage page"): tokens, API-equivalent cost and cache-hit rate per seat over 24h / 7d / 30d / 90d.
// Source: every Claude Code transcript under ~/.claude/projects (each seat's projects dir is a symlink to it), subagent files included.
// Two halves:
//   scan()      runs in a CHILD process (`node usagestats.mjs --scan ...`, spawned by server.mjs every 10 min): the first pass reads every transcript (gigabytes on a busy machine),
//               which must never block the server's event loop. It reads each file from where it stopped last time (byte offset + size + inode),
//               counts each API request once, and saves offsets + buckets atomically in <data>/usage-index.json.
//   aggregate() is pure: the server calls it on the saved index for one range.
// Seat = the console conversation whose sessionId the line carries (subagent lines carry the parent's); anything else is 'other'.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { wallAsUtc } from './cron.mjs';

export const KEEP_DAYS = 92, KEEP_HOURS = 49;   // 90d range + today/timezone slack; the 24h range reads hourly buckets
const H = 3600e3, D = 86400e3;

// ---- prices ----
// USD per million tokens. Source: Anthropic claude-api reference, models table (cached 2026-11-03).
// Cache writes: 5-minute = 1.25 x input, 1-hour = 2 x input. Cache reads: 0.1 x input unless `cr` is given (absolute $/MTok).
// Haiku 5.5 bills a request whose prompt (input + cache tokens) is over 100K at its higher rate: those requests are bucketed as 'claude-haiku-5-5>100k'.
export const PRICES = {
  'claude-fable-5-2': { in: 8, out: 40, cr: 0.20 },
  'claude-fable-5-1': { in: 10, out: 50, cr: 0.25 },
  'claude-fable-5': { in: 10, out: 50, cr: 1.00 },
  'claude-opus-5-5': { in: 4, out: 20, cr: 0.20 },
  'claude-opus-5': { in: 5, out: 25 },
  'claude-opus-4-8': { in: 5, out: 25 },
  'claude-opus-4-7': { in: 5, out: 25 },
  'claude-opus-4-6': { in: 5, out: 25 },
  'claude-sonnet-5-5': { in: 2, out: 10, cr: 0.10 },
  'claude-sonnet-5': { in: 2, out: 10 },
  'claude-sonnet-4-6': { in: 3, out: 15 },
  'claude-haiku-5-5': { in: 0.10, out: 0.50 },
  'claude-haiku-5-5>100k': { in: 0.50, out: 2.50 },
  'claude-haiku-4-5': { in: 1, out: 5 },
};
const FAMILIES = Object.keys(PRICES).filter((k) => !k.includes('>')).sort((a, b) => b.length - a.length);   // longest first: opus-5-5 before opus-5
// The bucket name of a logged model: its price family (date suffix and "[1m]" dropped), the Haiku 5.5 long-prompt tier, or the raw id when unknown.
export function modelKey(model, promptTokens) {
  const m = String(model || '?').replace(/\[[^\]]*\]$/, '');
  const fam = FAMILIES.find((k) => m === k || m.startsWith(k + '-'));
  if (!fam) return m;
  return fam === 'claude-haiku-5-5' && promptTokens > 100000 ? 'claude-haiku-5-5>100k' : fam;
}
// u = { in, out, cw5, cw1h, cr } token counts -> USD, or null for a model with no published price (never guessed)
export function costOf(key, u) {
  const p = PRICES[key]; if (!p) return null;
  return (u.in * p.in + u.out * p.out + u.cw5 * p.in * 1.25 + u.cw1h * p.in * 2 + u.cr * (p.cr ?? p.in * 0.1)) / 1e6;
}

// ---- time ----
const dayCache = new Map();
// The console's calendar day (tz) of the hour that holds ms. Offsets are whole hours, so one lookup per UTC hour is exact.
export function dayOf(ms, tz) {
  const h = Math.floor(ms / H) * H; let d = dayCache.get(tz + h);
  if (!d) { d = new Date(wallAsUtc(h, tz)).toISOString().slice(0, 10); dayCache.set(tz + h, d); }
  return d;
}
const ymdMinus = (ymd, n) => new Date(Date.parse(ymd + 'T00:00:00Z') - n * D).toISOString().slice(0, 10);

// ---- the index ----
// { v, files: { path: { off, size, ino } }, days: { 'ymd|seat|model': [req, in, out, cw5, cw1h, cr] }, hours: { 'hourMs|seat|model': [...] },
//   seen: { ymd: 'id,id,...' }, scannedAt, stats }
// seen holds a short hash of message.id + requestId per day, for the whole 92-day window: Claude Code writes one line per content block of a
// message, AND whole session files get copied to another project folder when a conversation moves, so the same request can turn up months later.
export const emptyIndex = () => ({ v: 1, files: {}, days: {}, hours: {}, seen: {}, scannedAt: 0, stats: {} });
export function loadIndex(file) {
  try { const x = JSON.parse(fs.readFileSync(file, 'utf8')); if (x.v === 1) return x; } catch {}
  return emptyIndex();
}
function saveIndex(file, idx) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(idx)); fs.renameSync(tmp, file);
}
const add = (map, k, v) => { const a = map[k] ??= [0, 0, 0, 0, 0, 0]; for (let i = 0; i < 6; i++) a[i] += v[i]; };
function prune(idx, now, tz) {
  const minDay = ymdMinus(dayOf(now, tz), KEEP_DAYS - 1), minHour = now - KEEP_HOURS * H;
  for (const k of Object.keys(idx.days)) if (k.slice(0, 10) < minDay) delete idx.days[k];
  for (const k of Object.keys(idx.hours)) if (+k.slice(0, k.indexOf('|')) < minHour) delete idx.hours[k];
  for (const d of Object.keys(idx.seen)) if (d < minDay) delete idx.seen[d];
}

// ---- the scanner ----
const listJsonl = (dir, out = []) => {
  let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) { const p = path.join(dir, e.name); if (e.isDirectory()) listJsonl(p, out); else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(p); }
  return out;
};
const USAGE = Buffer.from('"usage"'), NL = 0x0a, CHUNK = 4 << 20;
// Reads every *.jsonl under `projects` from its saved offset. seats = { sessionId: seat }. Saves to `file` (checkpoints every 30 s,
// so a first pass cut short by the timeout keeps what it did). Returns the counts of this pass.
export function scan({ projects, file, seats, tz, now = Date.now(), log = () => {} }) {
  const idx = loadIndex(file), minDay = ymdMinus(dayOf(now, tz), KEEP_DAYS - 1), minHour = now - KEEP_HOURS * H;
  const seen = new Map(Object.entries(idx.seen).map(([d, s]) => [d, new Set(s ? s.split(',') : [])]));
  const st = { files: 0, read: 0, bytes: 0, lines: 0, requests: 0, dup: 0, old: 0, bad: 0 };
  const put = () => { idx.seen = Object.fromEntries([...seen].map(([d, s]) => [d, [...s].join(',')])); };
  const list = listJsonl(projects), alive = new Set(list);
  for (const p of Object.keys(idx.files)) if (!alive.has(p)) delete idx.files[p];   // deleted transcripts: their counted requests stay counted
  let lastSave = Date.now();
  const line = (buf) => {
    st.lines++;
    if (buf.indexOf(USAGE) < 0) return;
    let o; try { o = JSON.parse(buf.toString('utf8')); } catch { st.bad++; return; }
    const u = o?.type === 'assistant' && o.message?.usage; if (!u || o.message.model === '<synthetic>') return;   // <synthetic> = a placeholder Claude Code writes itself (API error, interrupt), not a model call
    const ts = Date.parse(o.timestamp); if (!(ts > 0)) return;
    const day = dayOf(ts, tz); if (day < minDay) { st.old++; return; }
    const id = crypto.createHash('sha1').update(`${o.message.id}|${o.requestId}`).digest('base64').slice(0, 12);
    let s = seen.get(day); if (!s) seen.set(day, s = new Set());
    if (s.has(id)) { st.dup++; return; }
    s.add(id); st.requests++;
    const cw1h = u.cache_creation?.ephemeral_1h_input_tokens || 0;
    const cw5 = u.cache_creation ? u.cache_creation.ephemeral_5m_input_tokens || 0 : Math.max(0, (u.cache_creation_input_tokens || 0) - cw1h);   // older lines: no split = all 5-minute
    const v = [1, u.input_tokens || 0, u.output_tokens || 0, cw5, cw1h, u.cache_read_input_tokens || 0];
    const seat = seats[o.sessionId] || 'other', model = modelKey(o.message.model, v[1] + v[3] + v[4] + v[5]);
    add(idx.days, `${day}|${seat}|${model}`, v);
    const hr = Math.floor(ts / H) * H; if (hr >= minHour) add(idx.hours, `${hr}|${seat}|${model}`, v);
  };
  const buf = Buffer.allocUnsafe(CHUNK);
  for (const p of list) {
    st.files++;
    let fst; try { fst = fs.statSync(p); } catch { continue; }
    let e = idx.files[p];
    if (!e || e.ino !== fst.ino || fst.size < e.off) e = { off: 0, size: 0, ino: fst.ino };   // new, replaced or shrunk: from the top (dedupe stops a recount)
    if (fst.size === e.off) { idx.files[p] = { ...e, size: fst.size }; continue; }
    let fd; try { fd = fs.openSync(p, 'r'); } catch { continue; }
    st.read++;
    try {
      let pos = e.off, carry = [], carryLen = 0;
      for (;;) {
        const n = fs.readSync(fd, buf, 0, CHUNK, pos); if (n <= 0) break;
        st.bytes += n; let start = 0;
        for (let i = buf.indexOf(NL, 0); i >= 0 && i < n; i = buf.indexOf(NL, i + 1)) {
          const piece = buf.subarray(start, i);
          line(carryLen ? Buffer.concat([...carry, piece]) : piece); carry = []; carryLen = 0;
          start = i + 1; e.off = pos + start;
        }
        if (start < n) { carry.push(Buffer.from(buf.subarray(start, n))); carryLen += n - start; }   // a line longer than the chunk, or still being written
        pos += n;
      }
    } finally { fs.closeSync(fd); }
    idx.files[p] = { off: e.off, size: fst.size, ino: fst.ino };   // a trailing half line is read again next time
    if (Date.now() - lastSave > 30000) { put(); idx.stats = st; saveIndex(file, idx); lastSave = Date.now(); log(`checkpoint ${st.files}/${list.length} files`); }
  }
  put(); prune(idx, now, tz);
  idx.scannedAt = now; idx.stats = st; saveIndex(file, idx);
  return st;
}

// ---- the page's numbers ----
const ROW = () => ({ req: 0, in: 0, out: 0, cw5: 0, cw1h: 0, cr: 0, cost: 0, unpriced: 0 });
function addRow(r, model, v) {
  const u = { in: v[1], out: v[2], cw5: v[3], cw1h: v[4], cr: v[5] }, c = costOf(model, u);
  r.req += v[0]; r.in += u.in; r.out += u.out; r.cw5 += u.cw5; r.cw1h += u.cw1h; r.cr += u.cr;
  if (c === null) r.unpriced += v[0]; else r.cost += c;
}
const finish = (r) => ({ ...r, cacheHit: r.cr + r.in + r.cw5 + r.cw1h ? r.cr / (r.cr + r.in + r.cw5 + r.cw1h) : null, cost: r.unpriced === r.req && r.req ? null : r.cost });
// range: '24h' = the hourly buckets of the last 24 hours (whole hours: up to 59 min more), '7d' | '30d' | '90d' = that many calendar days in tz, today included.
// -> { range, seats: [{ seat, ...row }], models: [{ model, ...row }], total }; row.cost = USD of the priced models, row.unpriced = requests with no price (cost null if all).
export const RANGES = { '24h': 0, '7d': 7, '30d': 30, '90d': 90 };
export function aggregate(range, idx, now, tz) {
  const seats = {}, models = {}, total = ROW();
  const take = (seat, model, v) => { addRow(seats[seat] ??= ROW(), model, v); addRow(models[model] ??= ROW(), model, v); addRow(total, model, v); };
  if (range === '24h') {
    const from = Math.floor((now - 24 * H) / H) * H;
    for (const [k, v] of Object.entries(idx.hours || {})) { const [h, seat, model] = k.split('|'); if (+h >= from && +h <= now) take(seat, model, v); }
  } else {
    const from = ymdMinus(dayOf(now, tz), (RANGES[range] || 7) - 1);
    for (const [k, v] of Object.entries(idx.days || {})) { const [d, seat, model] = k.split('|'); if (d >= from) take(seat, model, v); }
  }
  const sorted = (o, name) => Object.entries(o).map(([k, r]) => ({ [name]: k, ...finish(r) })).sort((a, b) => (b.cost ?? -1) - (a.cost ?? -1) || b.req - a.req);
  return { range, seats: sorted(seats, 'seat'), models: sorted(models, 'model'), total: finish(total) };
}

// ---- child process entry: node usagestats.mjs --scan --data <dir> --seats <file.json> --projects <dir> --tz <zone> ----
// One scan at a time: <data>/usage-scan.lock holds the pid; a lock whose pid is gone is taken over.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) && process.argv.includes('--scan')) {
  const arg = (n) => { const i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : null; };
  const data = path.resolve(arg('data') || '.'), lock = path.join(data, 'usage-scan.lock');
  try { fs.writeFileSync(lock, String(process.pid), { flag: 'wx' }); }
  catch {
    // stale = no readable pid (the child died between create and write; pid 0 would signal our own group and look alive), a dead pid, or a
    // lock older than the server's 15-min kill timeout (the pid may have been reused by another process)
    let pid = 0, age = Infinity; try { pid = +fs.readFileSync(lock, 'utf8') || 0; age = Date.now() - fs.statSync(lock).mtimeMs; } catch {}
    let alive = false; if (pid > 0 && age < 20 * 60e3) { try { process.kill(pid, 0); alive = true; } catch (e) { alive = e.code === 'EPERM'; } }
    if (alive) { console.log(`[usagestats] another scan runs (pid ${pid})`); process.exit(0); }
    fs.writeFileSync(lock, String(process.pid));
  }
  try {
    let seats = {}; try { seats = JSON.parse(fs.readFileSync(arg('seats'), 'utf8')); } catch {}
    const t0 = Date.now(), st = scan({ projects: arg('projects'), file: path.join(data, 'usage-index.json'), seats, tz: arg('tz') || 'UTC', log: (m) => console.log('[usagestats] ' + m) });
    console.log(`[usagestats] ${JSON.stringify(st)} in ${Date.now() - t0} ms, rss ${Math.round(process.resourceUsage().maxRSS / 1024)} MB`);
  } finally { try { fs.unlinkSync(lock); } catch {} }
}
