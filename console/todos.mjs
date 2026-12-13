// The owner's task board: things only the owner can do (open an account, log in, pay, sign, decide) that a seat would otherwise only mention in a
// reply that scrolls away. A seat adds one through SEAT_TODO_CLI; the page lists every open one; ticking it (or sending a comment) posts
// a message back into the conversation that asked for it (server.mjs /api/todo).
// One append-only JSONL file for all conversations (<data>/todos.jsonl, env SEAT_TODOS; the asking conversation = env SEAT_CONV).
//   CLI (the seats):  node todos.mjs add "<what the user has to do, where, why>" [--due <ISO time | +30m | +2h | +1d>] [--agent]   -> prints the id
//   handoff <target> "<request>": an approval card; on the user's Approve the server delivers the request into the target conversation (resolveHandoff, server.mjs todoAct)
//   project "<name>" --brief "<text>" | --brief-file <path> [--dir <abs path>]: a seat starts a multi-sided project in the console (the user 2026-12-13);
//     the server creates it (projectReqTick, server.mjs), its planner writes the plan, the user still approves the plan before any task runs. The CLI waits for the outcome.
//   project ... --adopt sent|<conv>[,<conv>] / adopt <project id> sent|<conv>[,<conv>]: conversations this one already handed work to become tasks of the project (multi.mjs adopt)
//   --agent (kind 'agent'): a step the seat does itself later; at its due time the server sends it into the asking conversation and closes it (server.mjs todoAgentTick), no Telegram
//   Library (server): readTodos(file), addTodo(file, conv, what, due), markTodo(file, id, 'done' | 'comment' | 'dismiss' | 'reopen', text), parseDue(s, now)
// No --due = due one hour after it was added (DEFAULT_DUE_MS); the server nags on Telegram once an hour after that (server.mjs todoTick).
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';

const ID_RE = /^[0-9a-f]{6}$/;
export const DEFAULT_DUE_MS = 3600000;
// '+30m' / '+2h' / '+1d' relative to now, or anything Date.parse reads (a time without a zone = this machine's local time). Bad input throws.
export function parseDue(s, now = Date.now()) {
  const r = /^\+(\d+)\s*([mhd])$/i.exec(String(s).trim());
  const ms = r ? now + +r[1] * { m: 60000, h: 3600000, d: 86400000 }[r[2].toLowerCase()] : Date.parse(s);
  if (!Number.isFinite(ms)) throw new Error(`--due: cannot read "${s}" (use +30m, +2h, +1d or 2026-11-24T10:00)`);
  return new Date(ms).toISOString();
}
// Folds the log into tasks, newest first. A torn line (a write cut off by a crash) is skipped, the lines after it still count.
export function readTodos(file) {
  let raw = ''; try { raw = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const map = new Map();
  for (const l of raw.split('\n')) {
    if (!l.trim()) continue; let e; try { e = JSON.parse(l); } catch { continue; }
    if (!ID_RE.test(e?.id)) continue;
    if (e.t === 'add') map.set(e.id, { id: e.id, conv: e.conv || null, what: e.what || '', at: e.at, due: e.due || new Date(Date.parse(e.at) + DEFAULT_DUE_MS).toISOString(), ...(typeof e.check === 'string' && e.check ? { check: e.check } : {}), ...(e.kind === 'approval' || e.kind === 'agent' ? { kind: e.kind } : {}), ...(typeof e.pid === 'string' && e.pid ? { pid: e.pid } : {}), ...(e.handoff && typeof e.handoff === 'object' ? { handoff: e.handoff } : {}), ...(typeof e.file === 'string' && e.file ? { file: e.file } : {}), ...(typeof e.link === 'string' && e.link ? { link: e.link } : {}), comments: [] });
    const x = map.get(e.id); if (!x || e.t === 'add') continue;
    if (['comment', 'done', 'dismiss', 'approve', 'reject'].includes(e.t)) { if (e.text) x.comments.push({ text: e.text, at: e.at, ...(e.src === 'telegram' ? { src: 'telegram' } : {}) }); }   // src: written from a Telegram reply (the page tags it)
    if (e.t === 'done') { x.doneAt = e.at; if (e.auto) x.auto = true; }
    if (e.t === 'approve' || e.t === 'reject') { x.doneAt = e.at; x.outcome = e.t === 'approve' ? 'approved' : 'rejected'; }   // closed like done (nags, lists), labelled by outcome
    if (e.t === 'checkbroken') x.checkBroken = true;
    if (e.t === 'dismiss') x.dismissedAt = e.at;   // closed like done, but "not relevant anymore": never nagged, listed on its own
    if (e.t === 'reopen') { delete x.doneAt; delete x.dismissedAt; delete x.auto; delete x.outcome; }
  }
  return [...map.values()].reverse();
}
// Project requests ride on the same log as {t:'project'} / {t:'adopt'} lines (readTodos skips them: they are no task). Oldest first.
export function readProjectReqs(file) {
  let raw = ''; try { raw = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const out = [];
  for (const l of raw.split('\n')) { if (!l.trim()) continue; let e; try { e = JSON.parse(l); } catch { continue; } if ((e?.t === 'project' || e?.t === 'adopt') && ID_RE.test(e.id)) out.push(e); }
  return out;
}
function append(file, entry) {
  let lead = ''; try { const s = fs.statSync(file); if (s.size) { const fd = fs.openSync(file, 'r'), b = Buffer.alloc(1); try { fs.readSync(fd, b, 0, 1, s.size - 1); } finally { fs.closeSync(fd); } if (b[0] !== 10) lead = '\n'; } } catch {}
  fs.appendFileSync(file, lead + JSON.stringify({ ...entry, at: new Date().toISOString() }) + '\n');
}
export function addTodo(file, conv, what, due = null, check = null, kind = null, pid = null, handoff = null, att = {}) {   // att: { file: absolute path (copied next to the board), link: http(s) url }: the full content the user opens on the phone   // pid: the multi project it belongs to (its planner may close it); handoff: {from, to, text} delivered on Approve
  what = String(what || '').trim(); if (!what) throw new Error('add needs a description of what the user has to do');
  const taken = new Set(readTodos(file).map((x) => x.id));
  let id; do id = crypto.randomBytes(3).toString('hex'); while (taken.has(id));
  append(file, { t: 'add', id, ...(conv ? { conv } : {}), what: what.slice(0, 600), ...(due ? { due } : {}), ...(check ? { check: String(check).slice(0, 1000) } : {}), ...(kind === 'approval' || kind === 'agent' ? { kind } : {}), ...(pid ? { pid: String(pid) } : {}), ...(handoff ? { handoff } : {}), ...(att.file ? { file: keepFile(file, id, att.file) } : {}), ...(att.link ? { link: att.link } : {}) });
  return id;
}
// The card can go out hours later (lead time, night): the agent's /tmp file may be gone by then, so the board keeps its own copy.
export const WHAT_MAX = 600, FILE_MAX = 50 * 1024 * 1024;   // FILE_MAX = the Bot API upload limit
function keepFile(board, id, src) {
  const st = fs.statSync(src); if (!st.isFile()) throw new Error(`--file: ${src} is not a file`); if (st.size > FILE_MAX) throw new Error(`--file: ${src} is over 50 MB (Telegram's limit)`);
  const dir = path.join(path.dirname(board), 'todo-files'); fs.mkdirSync(dir, { recursive: true });
  const dst = path.join(dir, `${id}-${path.basename(src).replace(/[^\w.-]/g, '_')}`); fs.copyFileSync(src, dst); return dst;
}
// 'done' / 'dismiss' close an open task (an optional comment / reason rides along); 'comment' needs text and leaves the task open;
// 'reopen' puts a done or dismissed task back on the open list. 'approve' / 'reject' close any task with that outcome (the user's yes/no, also on regular tasks);
// an approval task is never 'done' (the user's yes/no is the only way it closes, or 'dismiss').
export function markTodo(file, id, kind, text = '', opts = {}) {
  text = String(text || '').trim().slice(0, 2000);
  if (!['done', 'comment', 'dismiss', 'reopen', 'approve', 'reject'].includes(kind)) throw new Error('kind must be done, comment, dismiss, reopen, approve or reject');
  const x = readTodos(file).find((k) => k.id === id);
  if (!x) throw new Error(`no task ${id}`);
  if (kind === 'done' && x.kind === 'approval') throw new Error('an approval task closes with approve or reject');
  if ((kind === 'done' || kind === 'dismiss' || kind === 'approve' || kind === 'reject') && (x.doneAt || x.dismissedAt)) throw new Error(x.doneAt ? (x.outcome ? 'already ' + x.outcome : 'already done') : 'already dismissed');
  if (kind === 'reopen' && !x.doneAt && !x.dismissedAt) throw new Error('already open');
  if (kind === 'comment' && !text) throw new Error('empty comment');
  append(file, { t: kind, id, ...(text ? { text } : {}), ...(opts.auto && kind === 'done' ? { auto: true } : {}), ...(opts.src === 'telegram' && kind === 'comment' ? { src: 'telegram' } : {}) });
  const now = new Date().toISOString();
  return { ...x, ...(kind === 'approve' || kind === 'reject' ? { doneAt: now, outcome: kind === 'approve' ? 'approved' : 'rejected' } : kind === 'done' ? { doneAt: now, ...(opts.auto ? { auto: true } : {}) } : kind === 'dismiss' ? { dismissedAt: now } : kind === 'reopen' ? { doneAt: undefined, dismissedAt: undefined, outcome: undefined } : {}) };
}

// Does task x belong to multi project pid? Its pid; older ones: the adding conversation is one of the project's (st = the console's
// state.json), or a console-added one (no conv) whose text starts with the project's name as the engine writes it.
export function ofProject(x, pid, st) {
  if (!pid) return false;
  if (x.pid) return x.pid === pid;
  if (x.conv) return st?.conversations?.[x.conv]?.multi?.pid === pid;
  const name = st?.multi?.[pid]?.name;
  return !!name && String(x.what || '').replace(/^🧩 /, '').startsWith(`Project ${name}:`);
}

// A change that belongs to ANOTHER conversation goes there itself (after the user's Approve) instead of being copy-pasted.
// target: 'console' (conversations whose cwd is this repo's folder) | 'project:<name or id prefix>' | 'dir:<absolute path>' | a conversation id.
// A project = its plan conversation, else the newest live conversation in its folder. Throws with everything it tried; never the sender itself.
export function resolveHandoff(target, st, { from, consoleDir }) {
  const convs = st?.conversations || {}, projects = Object.values(st?.multi || {}), tried = [];
  const inDir = (dir) => Object.values(convs).filter((c) => !c.archived && c.cwd && path.resolve(c.cwd) === path.resolve(dir))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
  const ofProj = (p) => { if (p.planConv && convs[p.planConv]) return convs[p.planConv]; tried.push(`project ${p.id} (${p.name}) has no plan conversation`); const c = inDir(p.dir); if (!c) tried.push(`no live conversation in ${p.dir}`); return c; };
  const t = String(target || '').trim(); let c;
  if (t === 'console') { c = inDir(consoleDir); if (!c) tried.push(`no live conversation in ${consoleDir}`); }
  else if (t.startsWith('project:')) {
    const q = t.slice(8).trim().toLowerCase(), live = (p) => !['cancelled', 'done'].includes(p.status);
    const byName = projects.filter((p) => String(p.name || '').toLowerCase() === q).sort((a, b) => live(b) - live(a) || (b.createdAt || 0) - (a.createdAt || 0));   // re-runs share a name: the live, newest one
    const byId = q ? projects.filter((p) => p.id.startsWith(q)) : [];
    if (byName.length) c = ofProj(byName[0]);
    else if (byId.length === 1) c = ofProj(byId[0]);
    else tried.push(byId.length ? `"${q}" matches ${byId.length} project ids: ${byId.map((p) => p.id).join(', ')}` : `no project named or with an id starting "${q}" (projects: ${projects.map((p) => `${p.id} ${p.name}`).join('; ') || 'none'})`);
  } else if (t.startsWith('dir:')) {
    const d = t.slice(4).trim();
    if (!path.isAbsolute(d)) tried.push(`dir: needs an absolute path, got "${d}"`);
    else { const p = projects.find((x) => path.resolve(x.dir) === path.resolve(d) && x.status === 'running' && x.planConv && convs[x.planConv]); c = p ? convs[p.planConv] : inDir(d); if (!c) tried.push(`no running project with a plan conversation in ${d}`, `no live conversation in ${d}`); }
  } else if (t) { c = convs[t]; if (!c) tried.push(`no conversation with id "${t}"`); }
  else tried.push('no target given');
  if (!c) throw new Error(`handoff: cannot resolve "${t}": ${tried.join('; ')}. Targets: console | project:<name or id prefix> | dir:<absolute path> | <conversation id>`);
  if (c.id === from) throw new Error(`handoff: "${t}" resolves to this conversation itself`);
  return c;
}

// ---- machine check (--check "<shell command>"): exit 0 = the step is done, the task closes by itself ----
// /bin/sh -c (cmd.exe /c on Windows). The command comes only from the seat CLI (stored in the add line), never from the page. A check that cannot run (timeout, 127 = command not
// found, spawn error) counts as an error; CHECK_MAX_ERRORS in a row and the check is marked broken and no longer run. A plain non-zero exit
// = "not done yet" and resets the count. state = { last: {id: ms}, errs: {id: n} } lives in the server's memory.
export const CHECK_EVERY_MS = 600000, CHECK_MAX_ERRORS = 5, CHECK_TIMEOUT_MS = 20000;
export function runCheck(cmd, timeoutMs = CHECK_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const [sh, args] = process.platform === 'win32' ? [process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${cmd}"`]] : ['/bin/sh', ['-c', cmd]];   // /s: cmd strips exactly these outer quotes (as node's shell: true does)
    execFile(sh, args, { timeout: timeoutMs, maxBuffer: 16384, killSignal: 'SIGKILL', windowsVerbatimArguments: true }, (err) => {
      if (!err) return resolve({ code: 0 });
      if (err.killed || err.signal) return resolve({ code: null, error: 'timeout' });   // output capped = killed too: counts as an error
      resolve(typeof err.code === 'number' ? { code: err.code, error: err.code === 127 || err.code === 9009 ? 'not found' : null } : { code: null, error: String(err.code || 'spawn') });
    });
  });
}
// Runs the checks that are due (never a done / dismissed / broken task, nor one whose conversation lives on a remote: skip(x) = true).
// Returns the ids it closed; the server tells each conversation. minAgeMs 0 = "right now" (before a Telegram nag).
export async function checkTodos(file, state, { now = Date.now(), minAgeMs = CHECK_EVERY_MS, skip = () => false, run = runCheck } = {}) {
  const closed = [];
  for (const x of readTodos(file)) {
    if (!x.check || x.doneAt || x.dismissedAt || x.checkBroken || skip(x)) continue;
    if (state.last[x.id] && now - state.last[x.id] < minAgeMs) continue;
    state.last[x.id] = now;
    const r = await run(x.check);
    if (r.code === 0) { markTodo(file, x.id, 'done', '', { auto: true }); closed.push(x.id); delete state.errs[x.id]; }
    else if (r.error) { state.errs[x.id] = (state.errs[x.id] || 0) + 1; if (state.errs[x.id] >= CHECK_MAX_ERRORS) append(file, { t: 'checkbroken', id: x.id }); }
    else delete state.errs[x.id];
  }
  return closed;
}

// ---- CLI ----
if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  const [cmd, ...rest] = process.argv.slice(2), file = process.env.SEAT_TODOS;
  const die = (m) => { process.stderr.write('todos: ' + m + '\n'); process.exit(1); };
  if (!file) die('SEAT_TODOS is not set (only a seat started by the Seat Console has a task board)');
  // --adopt / adopt: 'sent' = the conversations this one handed work to (its approved handoffs), else conversation ids or unique prefixes
  const adoptSpec = (s) => { if (s === 'sent') { if (!process.env.SEAT_CONV) die('adopt sent needs the sending conversation (SEAT_CONV)'); return 'sent'; } const l = String(s || '').split(',').map((x) => x.trim()).filter(Boolean); if (!l.length) die('adopt needs sent or conversation ids (comma-separated)'); return l; };
  const adoptOut = (list) => list.map((a) => a.error ? `${a.conv} refused: ${a.error}` : `${a.conv} adopted as task ${a.task}`).join('\n') + '\n';
  try {
    if (cmd === 'add') {
      const flag = (n) => { const i = rest.indexOf(n); if (i < 0) return null; const v = rest[i + 1]; rest.splice(i, 2); return v ?? ''; };
      const approve = rest.includes('--approve'); if (approve) rest.splice(rest.indexOf('--approve'), 1);   // the user's yes/no before an outward step
      const agent = rest.includes('--agent'); if (agent) rest.splice(rest.indexOf('--agent'), 1);   // a reminder for the seat itself: at --due the console sends it into this conversation, the user is not notified
      const dueRaw = flag('--due'), check = flag('--check'), due = dueRaw === null ? null : parseDue(dueRaw), att = { file: flag('--file'), link: flag('--link') };
      if (check === '') die('--check needs a command');
      if (approve && check) die('--approve and --check do not mix: only the user closes an approval');
      if (agent && (approve || check)) die('--agent is a reminder for this conversation: no --approve or --check');
      if (agent && !process.env.SEAT_CONV) die('--agent needs the conversation to remind (SEAT_CONV)');
      if (att.file === '' || att.link === '') die('--file needs a path, --link a url');
      if (att.link && !/^https?:\/\/\S+$/.test(att.link)) die('--link must be an http(s) url');
      if (att.file) { att.file = path.resolve(att.file); if (!fs.existsSync(att.file)) die(`--file: ${att.file} does not exist`); }
      if (agent && (att.file || att.link)) die('--file / --link are for the user: not with --agent');
      // approvals used to reach the user cut mid-sentence. Never truncate: the card is a short summary, the full list goes in --file / --link.
      const len = rest.join(' ').trim().length;
      if (len > WHAT_MAX) die(`the text is ${len} characters, the card holds ${WHAT_MAX}. Put the full content in a file and pass --file <path> (or --link <url>), and keep the card text a short summary of what they approve`);
      process.stdout.write(addTodo(file, process.env.SEAT_CONV || null, rest.join(' '), due, check, approve ? 'approval' : agent ? 'agent' : null, process.env.SEAT_MULTI || null, null, att) + '\n');
    } else if (cmd === 'handoff') {   // the card the user sees names both ends; the full text rides on the add line and is delivered only after their Approve
      const [target, ...words] = rest, text = words.join(' ').trim(), from = process.env.SEAT_CONV;
      if (!from) die('handoff needs the sending conversation (SEAT_CONV)');
      if (!text) die('usage: handoff <console | project:<name> | dir:<path> | <conversation id>> "<the change request, self-contained>"');
      const st = JSON.parse(fs.readFileSync(process.env.SEAT_STATE || path.join(path.dirname(file), 'state.json'), 'utf8'));   // read-only, like the planner rule below
      const to = resolveHandoff(target, st, { from, consoleDir: path.dirname(path.dirname(fileURLToPath(import.meta.url))) }), src = st.conversations?.[from];
      const label = (c) => `${c?.seat || '?'} «${String(c?.title || '').slice(0, 60)}»`;
      const id = addTodo(file, from, `${label(src)} → ${label(to)}: ${text.slice(0, 300)}${text.length > 300 ? '…' : ''}`, null, null, 'approval', process.env.SEAT_MULTI || null, { from, to: to.id, text: text.slice(0, 20000) });
      process.stdout.write(`${id} -> ${to.id} ${label(to)} (waits for the user's Approve)\n`);
    } else if (cmd === 'project') {   // "if I ask an agent to start a project, it can really start it in the console"
      const flag = (n) => { const i = rest.indexOf(n); if (i < 0) return null; const v = rest[i + 1]; rest.splice(i, 2); return v ?? ''; };
      const briefFile = flag('--brief-file'), dir = flag('--dir'), adoptRaw = flag('--adopt'); let brief = flag('--brief');
      if (rest.some((w) => w.startsWith('--'))) die(`unknown option ${rest.find((w) => w.startsWith('--'))}`);
      const name = rest.join(' ').trim();
      if (briefFile) { try { brief = fs.readFileSync(path.resolve(briefFile), 'utf8'); } catch (e) { die(`--brief-file: ${e.message}`); } }
      if (!name || !String(brief || '').trim()) die('usage: project "<name>" --brief "<what the project must deliver>" | --brief-file <path> [--dir <absolute folder>] [--adopt sent | <conversation ids>]');
      if (dir !== null && !path.isAbsolute(dir)) die('--dir must be an absolute path');
      const adopt = adoptRaw === null ? null : adoptSpec(adoptRaw);
      const taken = new Set([...readTodos(file).map((x) => x.id), ...readProjectReqs(file).map((x) => x.id)]);
      let id; do id = crypto.randomBytes(3).toString('hex'); while (taken.has(id));
      append(file, { t: 'project', id, ...(process.env.SEAT_CONV ? { conv: process.env.SEAT_CONV } : {}), name: name.slice(0, 120), brief: String(brief).trim().slice(0, 20000), ...(dir ? { dir } : {}), ...(adopt ? { adopt } : {}) });
      // The server sees the line within ~2 s (watchFile) and records the outcome in state.json projectReqs[id]: wait for it so the seat gets a real answer.
      const stFile = process.env.SEAT_STATE || path.join(path.dirname(file), 'state.json');
      for (let i = 0; i < 40; i++) {
        let r = null; try { r = JSON.parse(fs.readFileSync(stFile, 'utf8')).projectReqs?.[id]; } catch {}
        if (r?.error) die(`project not created: ${r.error}`);
        if (r?.pid) { process.stdout.write(`project ${r.pid} "${name}" created in ${r.dir}: its planner is writing the plan now; the user approves the plan (Projects view / Telegram) before any task runs\n` + (r.adopted ? adoptOut(r.adopted) : '')); process.exit(0); }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
      }
      die(`request ${id} written, but the console did not answer within 20 s (is it running?); it is created as soon as the console reads the board`);
    } else if (cmd === 'adopt') {   // the conversations this one already sent work to join an EXISTING project (server.mjs projectReqTick), same request/wait as project
      const [pid, spec, ...more] = rest;
      if (!pid || !spec || more.length) die('usage: adopt <project id or unique prefix> sent | <conversation id>[,<conversation id>...]');
      const adopt = adoptSpec(spec);
      const taken = new Set([...readTodos(file).map((x) => x.id), ...readProjectReqs(file).map((x) => x.id)]);
      let id; do id = crypto.randomBytes(3).toString('hex'); while (taken.has(id));
      append(file, { t: 'adopt', id, ...(process.env.SEAT_CONV ? { conv: process.env.SEAT_CONV } : {}), pid: pid.slice(0, 40), adopt });
      const stFile = process.env.SEAT_STATE || path.join(path.dirname(file), 'state.json');
      for (let i = 0; i < 40; i++) {
        let r = null; try { r = JSON.parse(fs.readFileSync(stFile, 'utf8')).projectReqs?.[id]; } catch {}
        if (r?.error) die(`nothing adopted: ${r.error}`);
        if (r?.adopted) { process.stdout.write(`project ${r.pid}:\n` + adoptOut(r.adopted)); process.exit(r.adopted.some((a) => a.task) ? 0 : 1); }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
      }
      die(`request ${id} written, but the console did not answer within 20 s (is it running?); it is handled as soon as the console reads the board`);
    } else if (cmd === 'done' || cmd === 'dismiss') {   // a seat closes its own task; a project's planner also those of its project
      const [id, ...why] = rest, x = readTodos(file).find((k) => k.id === id);
      if (!x) die(`no task ${id}`);
      if (!x.conv || x.conv !== process.env.SEAT_CONV) {
        // read-only; missing or mid-write = only the pid rule counts. The state sits next to the board when SEAT_STATE is absent:
        // a planner process started before this has no SEAT_MULTI_PLAN/SEAT_STATE, so its own state record (multi.task 'plan') names its project.
        let st = null; try { st = JSON.parse(fs.readFileSync(process.env.SEAT_STATE || path.join(path.dirname(file), 'state.json'), 'utf8')); } catch {}
        const own = st?.conversations?.[process.env.SEAT_CONV]?.multi, plan = process.env.SEAT_MULTI_PLAN || (own?.task === 'plan' ? own.pid : null);
        if (!plan) die('that task was not added by this conversation');
        if (x.kind === 'approval') die('an approval task is answered only by the user (Approve / Reject on their board)');
        if (!ofProject(x, plan, st)) die(`that task was not added by this conversation and does not belong to project ${plan}`);
      }
      markTodo(file, id, cmd, why.join(' '), {});
      process.stdout.write('ok\n');
    } else die('usage: project "<name>" --brief "<text>" | --brief-file <path> [--dir <abs path>] [--adopt sent | <conversation ids>] | adopt <project id> sent | <conversation ids> | add "<what the user has to do, where, why>" [--due +2h | 2026-11-24T10:00] [--check "<command that exits 0 when done>"] [--approve = a yes/no for the user, closes only with their Approve/Reject] [--agent = a reminder for this conversation itself at --due, not for the user] [--file <path> | --link <url> = the full content (list, drafts) the user opens on the phone; the text itself max 600 chars] | handoff <console | project:<name> | dir:<path> | <conversation id>> "<request>" | done <id> "<how verified>" | dismiss <id> "<why>"');
  } catch (e) { die(e.message); }
}
