// A seat at its usage limit refuses NEW automatic conversations (POST /api/send with auto: true, no conversationId) with a 429 + until,
// so cron jobs do not pile up and all start at the reset. Isolated instance (own data dir, throwaway HOME, fake claude, free port).
//   node console/test-autolimit.mjs        (Linux/macOS; exit 0 = pass; skipped on Windows)
import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os'; import http from 'node:http'; import assert from 'node:assert/strict';
import { spawn } from 'node:child_process'; import { fileURLToPath } from 'node:url';

if (process.platform === 'win32') { console.log('SKIP | test-autolimit | Linux/macOS only'); process.exit(0); }
const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = await new Promise((r) => { const s = http.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-autolimit-')), DATA = path.join(WORK, 'data');
fs.mkdirSync(path.join(WORK, 'home'), { recursive: true }); fs.mkdirSync(DATA, { recursive: true });
const ROOT_SEATS = path.join(HERE, '..', 'seats.json'), OWN_SEATS = !fs.existsSync(ROOT_SEATS);   // a fresh clone (CI) gets a throwaway seats.json with two seats, removed at the end
if (OWN_SEATS) fs.writeFileSync(ROOT_SEATS, JSON.stringify({ projectsDir: WORK, seats: { one: { email: 'one@example.com', role: 'test seat' }, two: { email: 'two@example.com', role: 'test seat' } } }));
const SEATS = Object.entries(JSON.parse(fs.readFileSync(ROOT_SEATS, 'utf8').replace(/^\uFEFF/, '')).seats).filter(([, v]) => !v.agent).map(([k]) => k);
if (SEATS.length < 2) { console.log('SKIP | test-autolimit | needs two seats in seats.json'); process.exit(0); }
fs.writeFileSync(path.join(DATA, 'settings.json'), JSON.stringify({ language: 'en', guideOffered: 'done' }));
const [FULL, FREE] = SEATS; const sec = (ms) => Math.round(ms / 1000);
fs.writeFileSync(path.join(DATA, 'state.json'), JSON.stringify({ usage: {
  [FULL]: { windows: { five_hour: { utilization: 0.2, resetsAt: sec(Date.now() + 3600e3) }, seven_day: { utilization: 1, resetsAt: sec(Date.now() + 86400e3), status: 'rejected' } }, at: Date.now() },
  [FREE]: { windows: { seven_day: { utilization: 1, resetsAt: sec(Date.now() - 60e3) } }, at: Date.now() } } }));   // a reset already passed = free
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^CLAUDE/i.test(k))); env.HOME = path.join(WORK, 'home');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let TOKEN = null;
const api = (method, p, body) => new Promise((ok, no) => {
  const data = body ? Buffer.from(JSON.stringify(body)) : null;
  const req = http.request({ host: '127.0.0.1', port: PORT, method, path: p, timeout: 15000, headers: { ...(TOKEN ? { 'X-Seat-Token': TOKEN } : {}), ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}) } }, (res) => {
    let t = ''; res.setEncoding('utf8'); res.on('data', (d) => (t += d)); res.on('end', () => { let j = null; try { j = JSON.parse(t); } catch {} ok({ status: res.statusCode, json: j, text: t }); });
  });
  req.on('error', no); req.on('timeout', () => req.destroy(new Error('timeout'))); if (data) req.write(data); req.end();
});
const log = () => { try { return fs.readFileSync(path.join(DATA, 'server.log'), 'utf8'); } catch { return ''; } };
const fd = fs.openSync(path.join(DATA, 'server.log'), 'a');
const srv = spawn(process.execPath, [path.join(HERE, 'server.mjs'), '--port', String(PORT), '--data', DATA, '--claude', path.join(HERE, 'fixtures', 'fake-claude.mjs')], { stdio: ['ignore', fd, fd], env, cwd: HERE });
fs.closeSync(fd);
let failed = false;
try {
  for (let t0 = Date.now(); (await api('GET', '/health').catch(() => ({}))).status !== 200; await sleep(250)) if (Date.now() - t0 > 60000) throw new Error('timeout: /health');
  TOKEN = fs.readFileSync(path.join(DATA, 'token.txt'), 'utf8').trim();
  const cwd = WORK;
  const r1 = await api('POST', '/api/send', { seat: FULL, text: 'cron job', cwd, auto: true });
  assert.equal(r1.status, 429, r1.text); assert.equal(r1.json.seat, FULL); assert.ok(r1.json.until > Date.now() + 86000e3, 'until = the weekly reset');
  assert.match(log(), new RegExp(`\\[quota\\] auto conversation on ${FULL} refused`));
  console.log(`ok  auto new conversation on ${FULL} (weekly full) -> 429 until the reset`);
  const r2 = await api('POST', '/api/send', { seat: FREE, text: 'cron job', cwd, auto: true });
  assert.equal(r2.status, 200, r2.text); console.log(`ok  auto on ${FREE} (its full window already reset) -> 200`);
  const r3 = await api('POST', '/api/send', { seat: FULL, text: 'typed by hand', cwd });
  assert.equal(r3.status, 200, r3.text); console.log(`ok  a hand-typed send on ${FULL} is not blocked`);
  const r4 = await api('POST', '/api/send', { conversationId: r3.json.conversationId, text: 'follow-up', auto: true });
  assert.notEqual(r4.status, 429, 'auto into an EXISTING conversation is not refused (it waits for the reset itself)'); console.log('ok  auto into an existing conversation is not refused');
} catch (e) { failed = true; console.log('FAIL', e.message, '\n--- server.log tail ---\n' + log().split('\n').slice(-20).join('\n')); }
finally {
  srv.kill('SIGTERM'); await sleep(1500); if (srv.exitCode === null) srv.kill('SIGKILL');
  // the server's conversation hosts outlive it by design (they survive console restarts): end the ones running in this test's dir (Linux /proc)
  try { for (const p of fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d))) { try { if (fs.readlinkSync(`/proc/${p}/cwd`).startsWith(WORK)) process.kill(+p, 'SIGKILL'); } catch {} } } catch {}
  fs.rmSync(WORK, { recursive: true, force: true }); if (OWN_SEATS) fs.rmSync(ROOT_SEATS, { force: true }); }
console.log(failed ? 'test-autolimit FAIL' : 'test-autolimit PASS'); process.exit(failed ? 1 : 0);
