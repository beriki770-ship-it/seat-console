#!/usr/bin/env node
// human-check --cdp <port> [--target <targetId | URL substring>] "<what the owner must do>"
// Why (the owner 2026-12-14): agents that hit a CAPTCHA / "verify you are human" page used to kill their (usually headless) Chrome and delete
// its profile, losing the login and form state. This hands the page to the owner on his RDP desktop instead (the xrdp display, also shown in the
// console's Desktop page) and puts a card on his task board:
//   - the browser on <port> is already a window on the RDP display -> bring that tab to the front, nothing else;
//   - headless / on another display -> copy its URL, cookies and localStorage into a NEW headful Chrome on the RDP display (persistent
//     profile under ~/.config/human-check/, kept while its Chrome runs and 3 days after (retention.mjs): the owner solves the check there and the agent continues in it). The original
//     browser is only read, never closed or changed;
//   - nobody logged in over RDP -> open nothing, still tell the owner, exit 3.
// Exit: 0 handed over, 2 bad usage / CDP unreachable, 3 no RDP session.
// HC_DISPLAY (empty = no RDP session) / HC_PROFILES override the display and profile root for test-humancheck.mjs only.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { findDisplay } from './desktop.mjs';

const die = (code, msg) => { process.stderr.write('human-check: ' + msg + '\n'); process.exit(code); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const USAGE = 'usage: human-check --cdp <port> [--target <targetId | URL substring>] "<what the owner must do, one line>"';

// ---- arguments
const args = process.argv.slice(2);
const flag = (n) => { const i = args.indexOf(n); if (i < 0) return null; const v = args[i + 1]; args.splice(i, 2); return v ?? ''; };
const port = flag('--cdp'), want = flag('--target'), what = args.join(' ').replace(/\s+/g, ' ').trim();
if (!/^\d{2,5}$/.test(port || '') || !what || want === '') die(2, USAGE);

const getJSON = async (p, route) => { const r = await fetch(`http://127.0.0.1:${p}${route}`, { signal: AbortSignal.timeout(5000) }); if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); };

// One CDP websocket with request/response matching by id (no npm deps: Node 22's global WebSocket)
async function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl), pending = new Map(); let next = 1;
  await new Promise((ok, bad) => { ws.onopen = ok; ws.onerror = () => bad(new Error('websocket to ' + wsUrl + ' failed')); });
  ws.onmessage = (ev) => { const m = JSON.parse(ev.data); const p = pending.get(m.id); if (!p) return; pending.delete(m.id); m.error ? p.bad(new Error(m.error.message)) : p.ok(m.result); };
  ws.onclose = () => { for (const p of pending.values()) p.bad(new Error('websocket closed')); pending.clear(); };
  const send = (method, params = {}) => new Promise((ok, bad) => {
    const id = next++; pending.set(id, { ok, bad }); ws.send(JSON.stringify({ id, method, params }));
    setTimeout(() => { if (pending.delete(id)) bad(new Error(method + ' timed out')); }, 15000);
  });
  return { send, close: () => ws.close() };
}

// The pid listening on a TCP port (same lookup as kleinanzeigen-chrome's our_pid); null when ss cannot see it (another user's process)
function listenerPid(p) {
  try { const out = execFileSync('ss', ['-ltnpH', `sport = :${p}`], { encoding: 'utf8' }); const m = out.match(/pid=(\d+)/); return m ? m[1] : null; } catch { return null; }
}
// A window the owner can see = a Chrome that is not headless and whose DISPLAY is the RDP display
function visibleOn(pid, display) {
  if (!pid || !display) return false;
  try {
    const argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
    const env = fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
    return !argv.some((a) => a.startsWith('--headless')) && env.includes('DISPLAY=' + display);
  } catch { return false; }
}
const freePort = () => new Promise((ok, bad) => { const s = net.createServer(); s.on('error', bad); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });

// Step 3: the owner learns about it on the task board when the agent runs inside the Seat Console, otherwise through the agent's reply
function tellOwner(card) {
  const cli = process.env.SEAT_TODO_CLI;
  if (!cli || !process.env.SEAT_TODOS) { console.log('No Seat Console task board here: tell the owner in your reply exactly what to do and where (remote desktop), then wait for him. Do not close the browser meanwhile.'); return; }
  try {
    const id = execFileSync(process.execPath, [cli, 'add', card, '--due', '+30m'], { encoding: 'utf8' }).trim();
    console.log(`todo ${id} added for the owner. When the owner ticks it you get a message in this conversation: continue then. Do not close the browser meanwhile.`);
  } catch (e) { console.log('could not add the todo (' + String(e.stderr || e.message).trim() + '): tell the owner in your reply. Do not close the browser meanwhile.'); }
}
// The card holds 600 characters (todos.mjs WHAT_MAX): shorten the owner's instruction, never the part telling him where to look
const card = (tail) => { const head = '🧩 Human check: '; const room = 600 - head.length - tail.length; return head + (what.length > room ? what.slice(0, room - 1) + '…' : what) + tail; };

// ---- step 1: the page target
let targets;
try { targets = await getJSON(port, '/json'); } catch (e) { die(2, `no Chrome DevTools on 127.0.0.1:${port} (${e.message})`); }
const pages = targets.filter((t) => t.type === 'page');
const page = want ? pages.find((t) => t.id === want) || pages.find((t) => t.url.includes(want))
  : pages.find((t) => t.url && t.url !== 'about:blank' && !t.url.startsWith('devtools://'));
if (!page) die(2, want ? `no page target matches "${want}" on port ${port}` : `no page with a real URL on port ${port}`);

// ---- step 2: visible, headless, or no desktop at all
const display = 'HC_DISPLAY' in process.env ? process.env.HC_DISPLAY || null : findDisplay();
if (!display) {
  tellOwner(card(' — nothing is open yet: connect to the remote desktop (console → Desktop), then tick this so the agent opens it there'));
  die(3, `nobody is logged in to the remote desktop, so there is nowhere to show the page (${page.url}). The owner must connect to the remote desktop first (console → Desktop); then run human-check again. Do not close the browser meanwhile.`);
}

if (visibleOn(listenerPid(port), display)) {
  try {
    const tab = await cdp(page.webSocketDebuggerUrl); await tab.send('Page.bringToFront'); tab.close();
    const browser = await cdp((await getJSON(port, '/json/version')).webSocketDebuggerUrl); await browser.send('Target.activateTarget', { targetId: page.id }); browser.close();
  } catch (e) { die(2, `could not bring the tab to the front on port ${port}: ${e.message}`); }
  console.log(`visible: port ${port}, tab brought to front`);
  tellOwner(card(' — open Desktop in the console, then tick this'));
  process.exit(0);
}

// Headless (or on another display): read only. Cookies of the whole browser so logins on other domains (SSO) come along.
let cookies = [], storage = null, origin = null;
try {
  const tab = await cdp(page.webSocketDebuggerUrl);
  cookies = (await tab.send('Network.getAllCookies')).cookies || [];
  // localStorage throws on opaque origins (data:, file:): then there is simply nothing to copy
  try { const r = await tab.send('Runtime.evaluate', { expression: 'JSON.stringify([location.origin, localStorage])', returnByValue: true }); if (r.result?.value) [origin, storage] = JSON.parse(r.result.value); } catch {}
  tab.close();
} catch (e) { die(2, `could not read the page on port ${port}: ${e.message}`); }

const root = process.env.HC_PROFILES || path.join(os.homedir(), '.config', 'human-check');
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
const profile = path.join(root, `${stamp}-${Math.random().toString(36).slice(2, 6)}`);
fs.mkdirSync(profile, { recursive: true });
const newPort = await freePort();
// detached + unref: the browser must outlive this tool (and the agent's shell) until the owner is done
const child = spawn('google-chrome', [`--user-data-dir=${profile}`, `--remote-debugging-port=${newPort}`, '--remote-debugging-address=127.0.0.1',
  '--no-first-run', '--no-default-browser-check', 'about:blank'], { env: { ...process.env, DISPLAY: display }, detached: true, stdio: 'ignore' });
child.on('error', (e) => die(2, 'could not start google-chrome: ' + e.message));
child.unref();

let blank = null;
for (let i = 0; i < 60 && !blank; i++) { await sleep(500); try { blank = (await getJSON(newPort, '/json')).find((t) => t.type === 'page'); } catch {} }
if (!blank) die(2, `the new Chrome did not open CDP ${newPort} (profile ${profile})`);

try {
  const tab = await cdp(blank.webSocketDebuggerUrl);
  // CookieParam takes a subset of Cookie: copy the fields it knows; session cookies (expires -1) must not get an expiry
  const params = cookies.map((c) => ({ name: c.name, value: c.value, domain: c.domain, path: c.path, secure: c.secure, httpOnly: c.httpOnly,
    ...(c.sameSite ? { sameSite: c.sameSite } : {}), ...(!c.session && c.expires > 0 ? { expires: c.expires } : {}), ...(c.priority ? { priority: c.priority } : {}),
    ...(c.sourceScheme ? { sourceScheme: c.sourceScheme } : {}), ...(c.sourcePort ? { sourcePort: c.sourcePort } : {}), ...(c.partitionKey ? { partitionKey: c.partitionKey } : {}) }));
  if (params.length) await tab.send('Network.setCookies', { cookies: params });
  await tab.send('Page.enable');
  const loaded = async () => { for (let i = 0; i < 60; i++) { await sleep(500); try { const r = await tab.send('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true }); if (r.result.value === 'complete') return; } catch {} } };
  await tab.send('Page.navigate', { url: page.url }); await loaded();
  // restore only into the same origin (a redirect to another site must not receive this site's storage)
  if (storage && Object.keys(storage).length) {
    const r = await tab.send('Runtime.evaluate', { expression: `location.origin === ${JSON.stringify(origin)} && (Object.entries(${JSON.stringify(storage)}).forEach(([k, v]) => localStorage.setItem(k, v)), true)`, returnByValue: true });
    if (r.result.value === true) { await tab.send('Page.reload'); await loaded(); }
  }
  tab.close();
} catch (e) { die(2, `opened Chrome on CDP ${newPort} (profile ${profile}) but could not copy the page into it: ${e.message}`); }

console.log(`opened on the desktop: CDP port ${newPort}, profile ${profile} — continue in THIS browser after the owner is done (cookies were copied; the old headless one is untouched)`);
tellOwner(card(' — open Desktop in the console, then tick this'));
process.exit(0);
