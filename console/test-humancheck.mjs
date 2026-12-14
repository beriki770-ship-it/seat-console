// Run: node console/test-humancheck.mjs. human-check (humancheck.mjs) end to end without touching any existing browser or the real board:
// a throwaway HEADLESS Chrome on a free port shows a page from a local http server that sets a cookie and a localStorage item; humancheck
// runs with HC_DISPLAY = a private Xvfb (no window on the owner's real desktop), HC_PROFILES = a temp folder, SEAT_TODOS = a temp board.
// Checks: new headful Chrome on the Xvfb display with the same URL, cookie and localStorage; the original headless one alive and unchanged;
// a todo line written; the new browser then counts as visible (bring-to-front path); no display -> exit 3 + todo; bad port -> exit 2.
// Everything this test started is killed and its temp folders deleted at the end (the tool itself never deletes its profiles).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
if (process.platform !== 'linux') { console.log('SKIP | test-humancheck | Linux only (xrdp display, /proc, ss, Xvfb)'); process.exit(0); }

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TOOL = path.join(HERE, 'humancheck.mjs'), TODO_CLI = path.join(HERE, 'todos.mjs');
const rows = [];
async function t(name, fn) { try { const d = await fn(); rows.push(['PASS', name, d || '']); } catch (e) { rows.push(['FAIL', name, String(e.message || e)]); } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((ok) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
const getJSON = async (p, route) => (await fetch(`http://127.0.0.1:${p}${route}`, { signal: AbortSignal.timeout(5000) })).json();
const pidOn = (p) => { const m = execFileSync('ss', ['-ltnpH', `sport = :${p}`], { encoding: 'utf8' }).match(/pid=(\d+)/); return m ? +m[1] : null; };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function evalIn(p, expression) {   // one Runtime.evaluate on the first page of the browser on port p
  const tab = (await getJSON(p, '/json')).find((x) => x.type === 'page'), ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((ok) => { ws.onopen = ok; });
  const r = await new Promise((ok) => { ws.onmessage = (e) => ok(JSON.parse(e.data)); ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true } })); });
  ws.close(); return r.result.result.value;
}
async function cookiesIn(p) {
  const tab = (await getJSON(p, '/json')).find((x) => x.type === 'page'), ws = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((ok) => { ws.onopen = ok; });
  const r = await new Promise((ok) => { ws.onmessage = (e) => ok(JSON.parse(e.data)); ws.send(JSON.stringify({ id: 1, method: 'Network.getAllCookies' })); });
  ws.close(); return r.result.cookies;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-test-'));
const board = path.join(tmp, 'todos.jsonl'), profiles = path.join(tmp, 'profiles'), origProfile = path.join(tmp, 'orig');
const killGroups = [];   // pids (group leaders) this test started
// async on purpose: a spawnSync would block this process's event loop, and with it the http server the browsers load the page from
const run = (argv, env) => new Promise((ok) => {
  const c = spawn(process.execPath, [TOOL, ...argv], { env: { ...process.env, SEAT_TODOS: board, SEAT_TODO_CLI: TODO_CLI, SEAT_CONV: '', HC_PROFILES: profiles, ...env } });
  let stdout = '', stderr = ''; c.stdout.on('data', (d) => { stdout += d; }); c.stderr.on('data', (d) => { stderr += d; });
  const timer = setTimeout(() => c.kill(), 90000); c.on('close', (status) => { clearTimeout(timer); ok({ status, stdout, stderr }); });
});
const boardLines = () => fs.existsSync(board) ? fs.readFileSync(board, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];

// local page: a cookie from the server, a localStorage item from the page itself
const srv = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html', 'Set-Cookie': 'hc_session=abc123; Path=/; Max-Age=3600' }); res.end('<title>check</title><script>localStorage.setItem("hc_ls","kept")</script>Verify you are human'); });
await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
const pageUrl = `http://127.0.0.1:${srv.address().port}/challenge?x=1`;

const origPort = await freePort();
const orig = spawn('google-chrome', ['--headless=new', `--user-data-dir=${origProfile}`, `--remote-debugging-port=${origPort}`, '--no-first-run', '--no-default-browser-check', pageUrl], { detached: true, stdio: 'ignore' });
killGroups.push(orig.pid);
let origReady = false;
for (let i = 0; i < 40 && !origReady; i++) { await sleep(500); try { origReady = (await getJSON(origPort, '/json')).some((x) => x.type === 'page' && x.url === pageUrl); } catch {} }
await sleep(500);   // the page script has run (localStorage) once the URL shows; a short grace for the load to finish

// a private X server so no window opens on the owner's real desktop
let xvfb = null, disp = null;
if (spawnSync('which', ['Xvfb']).status === 0) {
  for (let n = 90; n < 140 && !disp; n++) if (!fs.existsSync(`/tmp/.X11-unix/X${n}`) && !fs.existsSync(`/tmp/.X${n}-lock`)) disp = ':' + n;
  xvfb = spawn('Xvfb', [disp, '-nolisten', 'tcp', '-screen', '0', '1280x800x24'], { detached: true, stdio: 'ignore' });
  killGroups.push(xvfb.pid);
  for (let i = 0; i < 40 && !fs.existsSync(`/tmp/.X11-unix/X${disp.slice(1)}`); i++) await sleep(100);
}

let newPort = null;
await t('setup: headless original up with the page', async () => { assert.ok(origReady, 'headless Chrome did not show the page'); return `port ${origPort}`; });
const origPid = pidOn(origPort);
const origBefore = origReady ? { cookies: (await cookiesIn(origPort)).length, url: (await getJSON(origPort, '/json')).find((x) => x.type === 'page').url } : null;

if (!disp) rows.push(['SKIP', 'handover to a display', 'no Xvfb on this machine']);
else {
  let r;
  await t('headless -> new headful Chrome on the display, exit 0', async () => {
    r = await run(['--cdp', String(origPort), 'solve the Cloudflare check on 127.0.0.1'], { HC_DISPLAY: disp });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const m = r.stdout.match(/opened on the desktop: CDP port (\d+), profile (\S+)/); assert.ok(m, r.stdout);
    newPort = +m[1]; const pid = pidOn(newPort); assert.ok(pid, 'nothing listens on ' + newPort); killGroups.push(pid);
    assert.ok(m[2].startsWith(profiles), 'profile outside HC_PROFILES: ' + m[2]);
    assert.ok(fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').includes('DISPLAY=' + disp), 'not on ' + disp);
    assert.ok(!fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('--headless'), 'new browser is headless');
    return `port ${newPort} pid ${pid} on ${disp}`;
  });
  await t('same URL in the new browser', async () => { const u = (await getJSON(newPort, '/json')).find((x) => x.type === 'page').url; assert.equal(u, pageUrl); return u; });
  await t('cookie copied', async () => { const c = (await cookiesIn(newPort)).find((x) => x.name === 'hc_session'); assert.equal(c?.value, 'abc123'); return 'hc_session=abc123'; });
  await t('localStorage restored', async () => { assert.equal(await evalIn(newPort, 'localStorage.getItem("hc_ls")'), 'kept'); return 'hc_ls=kept'; });
  await t('todo line written', async () => { const a = boardLines().filter((e) => e.t === 'add'); assert.equal(a.length, 1); assert.match(a[0].what, /^🧩 Human check: solve the Cloudflare check/); assert.ok(r.stdout.includes(`todo ${a[0].id} added`), r.stdout); return a[0].what.slice(0, 80); });
  await t('original headless browser alive and untouched', async () => {
    assert.ok(origPid && alive(origPid), 'original pid gone'); assert.equal(pidOn(origPort), origPid);
    const now = { cookies: (await cookiesIn(origPort)).length, url: (await getJSON(origPort, '/json')).find((x) => x.type === 'page').url };
    assert.deepEqual(now, origBefore); return `pid ${origPid}, ${now.cookies} cookie(s), ${now.url}`;
  });
  await t('the new browser counts as visible -> bring to front', async () => {
    const v = await run(['--cdp', String(newPort), 'still the same check'], { HC_DISPLAY: disp });
    assert.equal(v.status, 0, v.stderr); assert.match(v.stdout, new RegExp(`visible: port ${newPort}, tab brought to front`));
    assert.equal(fs.readdirSync(profiles).length, 1, 'a second browser was opened'); return v.stdout.split('\n')[0];
  });
}

await t('no RDP session -> exit 3, todo still written, nothing opened', async () => {
  const before = boardLines().length, profs = fs.existsSync(profiles) ? fs.readdirSync(profiles).length : 0;
  const r = await run(['--cdp', String(origPort), 'solve the captcha'], { HC_DISPLAY: '' });
  assert.equal(r.status, 3, r.stderr + r.stdout); assert.match(r.stderr, /remote desktop/);
  assert.equal(boardLines().length, before + 1); assert.equal(fs.existsSync(profiles) ? fs.readdirSync(profiles).length : 0, profs);
  return r.stderr.trim().slice(0, 90);
});
await t('bad port -> exit 2', async () => { const r = await run(['--cdp', String(await freePort()), 'x'], { HC_DISPLAY: disp || ':0' }); assert.equal(r.status, 2, r.stderr); return r.stderr.trim(); });
await t('bad usage -> exit 2', async () => { const r = await run(['--cdp', 'abc'], {}); assert.equal(r.status, 2); return r.stderr.trim().slice(0, 60); });

// ---- cleanup: only what this test started
// a browser the tool opened but a failed assertion never recorded: find it by its profile under this test's temp folder
try { for (const pid of execFileSync('pgrep', ['-f', '--', `--user-data-dir=${profiles}/`], { encoding: 'utf8' }).split('\n').filter(Boolean)) killGroups.push(+pid); } catch {}
for (const pid of killGroups) { try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch {} } }
srv.close();
await sleep(1000);
fs.rmSync(tmp, { recursive: true, force: true });
rows.push([fs.existsSync(tmp) || killGroups.some(alive) ? 'FAIL' : 'PASS', 'cleanup: browsers + Xvfb killed, temp folders deleted', tmp]);

for (const [s, n, d] of rows) console.log(`${s.padEnd(4)}  ${n}${d ? '  — ' + d : ''}`);
const fails = rows.filter((r) => r[0] === 'FAIL').length;
console.log(`${rows.filter((r) => r[0] === 'PASS').length} passed, ${fails} failed, ${rows.filter((r) => r[0] === 'SKIP').length} skipped`);
process.exit(fails ? 1 : 0);
