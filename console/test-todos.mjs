// todos.mjs: add via the CLI (env SEAT_TODOS + SEAT_CONV), fold, comment keeps it open, done closes it once, torn line skipped.
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process'; import { fileURLToPath } from 'node:url';
import { readTodos, addTodo, markTodo, parseDue, DEFAULT_DUE_MS, resolveHandoff } from './todos.mjs';
import { reap } from './fixtures/reap.mjs';   // detached conversation hosts outlive the test server: end them
const HERE = path.dirname(fileURLToPath(import.meta.url)), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'todos-')), f = path.join(dir, 'todos.jsonl');
try {
  const id = execFileSync(process.execPath, [path.join(HERE, 'todos.mjs'), 'add', 'Open an account at example.com'], { env: { ...process.env, SEAT_TODOS: f, SEAT_CONV: 'conv-1' } }).toString().trim();
  assert.match(id, /^[0-9a-f]{6}$/);
  let [x] = readTodos(f); assert.equal(x.conv, 'conv-1'); assert.equal(x.what, 'Open an account at example.com'); assert.ok(!x.doneAt);
  fs.appendFileSync(f, '{"t":"add","id":"abc'); // torn
  const id2 = addTodo(f, null, 'second'); assert.equal(readTodos(f)[0].id, id2);   // newest first, torn line skipped
  assert.throws(() => markTodo(f, id, 'comment', ''), /empty comment/);
  markTodo(f, id, 'comment', 'which email?'); x = readTodos(f).find((k) => k.id === id); assert.ok(!x.doneAt); assert.equal(x.comments[0].text, 'which email?');
  markTodo(f, id, 'done', 'opened with info@'); x = readTodos(f).find((k) => k.id === id); assert.ok(x.doneAt); assert.equal(x.comments.length, 2);
  assert.throws(() => markTodo(f, id, 'done'), /already done/);
  assert.throws(() => markTodo(f, 'ffffff', 'done'), /no task/);
  assert.throws(() => execFileSync(process.execPath, [path.join(HERE, 'todos.mjs'), 'add', 'x'], { env: { ...process.env, SEAT_TODOS: '' }, stdio: 'pipe' }));
  const now = Date.parse('2026-11-23T10:00:00Z');
  assert.equal(parseDue('+2h', now), '2026-11-23T12:00:00.000Z'); assert.equal(parseDue('+30m', now), '2026-11-23T10:30:00.000Z');
  assert.throws(() => parseDue('tomorrow-ish', now), /cannot read/);
  const id3 = execFileSync(process.execPath, [path.join(HERE, 'todos.mjs'), 'add', 'Sign the form', '--due', '2026-11-24T09:00:00Z'], { env: { ...process.env, SEAT_TODOS: f, SEAT_CONV: 'c' } }).toString().trim();
  x = readTodos(f).find((k) => k.id === id3); assert.equal(x.what, 'Sign the form'); assert.equal(x.due, '2026-11-24T09:00:00.000Z');
  x = readTodos(f).find((k) => k.id === id2); assert.equal(Date.parse(x.due) - Date.parse(x.at), DEFAULT_DUE_MS);   // no --due: one hour
  // dismiss: closed (not done), reason kept, reopen puts it back, errors on repeats
  const id4 = addTodo(f, 'c', 'Cancel the old plan');
  markTodo(f, id4, 'dismiss', 'bought elsewhere'); x = readTodos(f).find((k) => k.id === id4);
  assert.ok(x.dismissedAt); assert.ok(!x.doneAt); assert.equal(x.comments[0].text, 'bought elsewhere');
  assert.throws(() => markTodo(f, id4, 'dismiss'), /already dismissed/); assert.throws(() => markTodo(f, id4, 'done'), /already dismissed/);
  markTodo(f, id4, 'reopen'); x = readTodos(f).find((k) => k.id === id4); assert.ok(!x.dismissedAt && !x.doneAt);
  assert.throws(() => markTodo(f, id4, 'reopen'), /already open/);
  // machine check: exit 0 closes (auto), non-zero stays, timeout/127 = error, 5 errors = broken, the page path cannot set a check
  const { checkTodos, runCheck } = await import('./todos.mjs'), SLOW = `"${process.execPath}" -e "setTimeout(() => {}, 5000)"`, WIN = process.platform === 'win32';   // cmd.exe exits 1 for an unknown command: no 'not found' there   // sh and cmd.exe alike
  const st = { last: {}, errs: {} }, ok = addTodo(f, 'c', 'ok one', null, 'exit 0'), no = addTodo(f, 'c', 'no one', null, 'exit 1'), nf = addTodo(f, 'c', 'bad cmd', null, 'no-such-cmd-xyz'), sl = addTodo(f, 'c', 'slow', null, SLOW);
  assert.equal((await runCheck('exit 3')).code, 3); if (!WIN) assert.equal((await runCheck('no-such-cmd-xyz')).error, 'not found'); assert.equal((await runCheck(SLOW, 200)).error, 'timeout');
  const run = (c) => runCheck(c, 300);
  assert.deepEqual(await checkTodos(f, st, { minAgeMs: 0, run }), [ok]);
  x = readTodos(f).find((k) => k.id === ok); assert.ok(x.doneAt && x.auto); assert.ok(!readTodos(f).find((k) => k.id === no).doneAt);
  assert.equal(st.errs[no], undefined); assert.equal(st.errs[sl], 1); if (!WIN) assert.equal(st.errs[nf], 1);   // plain non-zero is not an error
  const before = st.errs[sl]; assert.deepEqual(await checkTodos(f, st, { run }), []); assert.equal(st.errs[sl], before);   // not due again within 10 min
  for (let i = 0; i < 4; i++) await checkTodos(f, st, { minAgeMs: 0, run });
  assert.ok(readTodos(f).find((k) => k.id === sl).checkBroken); const n = st.errs[sl];
  await checkTodos(f, st, { minAgeMs: 0, run }); assert.equal(st.errs[sl], n);   // broken: no longer run
  // the page's POST can only name done / comment / dismiss / reopen: no check is written by markTodo
  markTodo(f, no, 'comment', 'hi', { check: 'touch /tmp/pwn' }); assert.equal(readTodos(f).find((k) => k.id === no).check, 'exit 1');
  // seat CLI: done / dismiss only from the asking conversation
  const cli = (env, ...a) => execFileSync(process.execPath, [path.join(HERE, 'todos.mjs'), ...a], { env: { ...process.env, SEAT_TODOS: f, ...env }, stdio: 'pipe' }).toString().trim();
  const id5 = cli({ SEAT_CONV: 'cc' }, 'add', 'two words', '--check', 'test -f /nope', '--due', '+1h'); x = readTodos(f).find((k) => k.id === id5); assert.equal(x.check, 'test -f /nope'); assert.equal(x.what, 'two words');
  assert.throws(() => cli({ SEAT_CONV: 'other' }, 'done', id5, 'x')); assert.ok(!readTodos(f).find((k) => k.id === id5).doneAt);
  cli({ SEAT_CONV: 'cc' }, 'done', id5, 'file exists now'); x = readTodos(f).find((k) => k.id === id5); assert.ok(x.doneAt); assert.equal(x.comments[0].text, 'file exists now');
  // a project's planner closes the board tasks of ITS project (pid on the add line; older ones via state.json), nobody else's
  const sf = path.join(dir, 'state.json'); fs.writeFileSync(sf, JSON.stringify({ conversations: { t1: { multi: { pid: 'p1', task: 'a' } }, pl: { multi: { pid: 'p1', task: 'plan' } }, t2: { multi: { pid: 'p2', task: 'a' } } }, multi: { p1: { name: 'Alpha' }, p2: { name: 'Beta' } } }));
  const planner = { SEAT_CONV: 'pl', SEAT_MULTI: 'p1', SEAT_MULTI_PLAN: 'p1', SEAT_STATE: sf }, refused = (re) => (e) => re.test(String(e.stderr));
  const pv = cli({ SEAT_CONV: 't1', SEAT_MULTI: 'p1' }, 'add', 'Log in at X'); assert.equal(readTodos(f).find((k) => k.id === pv).pid, 'p1');
  cli({ ...planner, SEAT_STATE: path.join(dir, 'missing.json') }, 'done', pv, 'handled by task a'); assert.ok(readTodos(f).find((k) => k.id === pv).doneAt, 'via pid, state not needed');
  const lg = addTodo(f, 't1', 'legacy one, no pid'); cli(planner, 'dismiss', lg, 'superseded'); assert.ok(readTodos(f).find((k) => k.id === lg).dismissedAt, 'via the adding conversation in state.json');
  const cn = addTodo(f, null, '🧩 Project Alpha: the reviewer of task a could not run'), cx = addTodo(f, null, '🧩 Project Alphabet: other one');
  cli(planner, 'done', cn, 'retried'); assert.ok(readTodos(f).find((k) => k.id === cn).doneAt, 'console-added, by project name');
  assert.throws(() => cli(planner, 'done', cx, 'x'), refused(/does not belong to project p1/));
  const o1 = addTodo(f, 't2', 'project Beta task'), o2 = addTodo(f, null, 'p2 one', null, null, null, 'p2'), mine = addTodo(f, 't1', 'Alpha task');
  assert.throws(() => cli(planner, 'dismiss', o1, 'x'), refused(/does not belong to project p1/)); assert.throws(() => cli(planner, 'dismiss', o2, 'x'), refused(/does not belong/));
  assert.throws(() => cli({ ...planner, SEAT_CONV: 'pl2', SEAT_MULTI: 'p2', SEAT_MULTI_PLAN: 'p2' }, 'done', mine, 'x'), refused(/does not belong to project p2/), 'another project\'s planner');
  assert.throws(() => cli({ SEAT_CONV: 't2', SEAT_MULTI: 'p1', SEAT_STATE: sf }, 'done', mine, 'x'), refused(/not added by this conversation$/m), 'a task conversation (not the planner)');
  const apx = addTodo(f, 't1', 'Approve the send', null, null, 'approval', 'p1');
  assert.throws(() => cli(planner, 'dismiss', apx, 'x'), refused(/answered only by the user/)); assert.throws(() => cli(planner, 'done', apx, 'x'), refused(/answered only by the user/));
  assert.ok([o1, o2, mine, apx, cx].every((id) => { const k = readTodos(f).find((y) => y.id === id); return !k.doneAt && !k.dismissedAt; }), 'refused = unchanged');
  // approval task: approve / reject close it with an outcome, done is refused, seat CLI --approve
  const ap = addTodo(f, 'c', 'Send the mail to X', null, null, 'approval'), ap2 = addTodo(f, 'c', 'Publish Y', null, null, 'approval');
  x = readTodos(f).find((k) => k.id === ap); assert.equal(x.kind, 'approval');
  assert.throws(() => markTodo(f, ap, 'done'), /approve or reject/); assert.ok(!readTodos(f).find((k) => k.id === ap).doneAt);
  const rp = addTodo(f, 'c', 'regular one'), rq = addTodo(f, 'c', 'regular two');   // approve / reject also close a regular task
  markTodo(f, rp, 'approve', 'fine'); x = readTodos(f).find((k) => k.id === rp); assert.ok(x.doneAt); assert.equal(x.outcome, 'approved'); assert.equal(x.kind, undefined);
  markTodo(f, rq, 'reject', 'no'); assert.equal(readTodos(f).find((k) => k.id === rq).outcome, 'rejected');
  markTodo(f, ap, 'approve', 'ok, go'); x = readTodos(f).find((k) => k.id === ap); assert.ok(x.doneAt); assert.equal(x.outcome, 'approved'); assert.equal(x.comments[0].text, 'ok, go');
  assert.throws(() => markTodo(f, ap, 'reject'), /already approved/);
  markTodo(f, ap2, 'reject', 'not yet'); x = readTodos(f).find((k) => k.id === ap2); assert.ok(x.doneAt); assert.equal(x.outcome, 'rejected'); assert.equal(x.comments[0].text, 'not yet');
  markTodo(f, ap2, 'reopen'); x = readTodos(f).find((k) => k.id === ap2); assert.ok(!x.doneAt && !x.outcome && x.kind === 'approval');
  const id6 = cli({ SEAT_CONV: 'cc' }, 'add', 'Approve the', 'invoice', '--approve', '--due', '+1h'); x = readTodos(f).find((k) => k.id === id6); assert.equal(x.kind, 'approval'); assert.equal(x.what, 'Approve the invoice');
  assert.throws(() => cli({ SEAT_CONV: 'cc' }, 'done', id6, 'x')); assert.throws(() => cli({ SEAT_CONV: 'cc' }, 'add', 'x', '--approve', '--check', 'true'));
  // never cut a card mid-sentence. Over 600 chars is refused; the full content rides as --file (copied next to the board) or --link
  const long = 'x'.repeat(601), att = path.join(dir, 'changes list.md'); fs.writeFileSync(att, '# all 40 changes\n');
  assert.throws(() => cli({ SEAT_CONV: 'cc' }, 'add', long, '--approve'), /601 characters/);
  assert.throws(() => cli({ SEAT_CONV: 'cc' }, 'add', long, '--approve', '--file', att), /601 characters/);
  assert.throws(() => cli({ SEAT_CONV: 'cc' }, 'add', 'x', '--file', path.join(dir, 'nope.md')), /does not exist/);
  assert.throws(() => cli({ SEAT_CONV: 'cc' }, 'add', 'x', '--link', 'javascript:alert(1)'), /http/);
  assert.throws(() => cli({ SEAT_CONV: 'cc' }, 'add', 'x', '--agent', '--file', att), /not with --agent/);
  const id7 = cli({ SEAT_CONV: 'cc' }, 'add', 'Approve the 40 GBP changes', '--approve', '--file', att, '--link', 'https://example.com/list'); x = readTodos(f).find((k) => k.id === id7);
  assert.equal(x.what, 'Approve the 40 GBP changes'); assert.equal(x.link, 'https://example.com/list'); assert.equal(x.file, path.join(dir, 'todo-files', id7 + '-changes_list.md'));
  fs.rmSync(att); assert.equal(fs.readFileSync(x.file, 'utf8'), '# all 40 changes\n');   // the agent's own file is gone, the board's copy stays
  // a comment written from a Telegram reply carries src (the page tags it); the page's path (no opts) never does, nor any other kind
  const tgc = addTodo(f, 'c', 'telegram one'); markTodo(f, tgc, 'comment', 'from the phone', { src: 'telegram' }); markTodo(f, tgc, 'comment', 'from the page'); markTodo(f, tgc, 'done', 'x', { src: 'telegram' });
  assert.deepEqual(readTodos(f).find((k) => k.id === tgc).comments.map((c) => c.src || null), ['telegram', null, null]);
  // handoff = a change for ANOTHER conversation, resolved at add time, an approval card carrying the full text
  const CD = '/repo/seats', PD = '/p/cas', hs = { conversations: {
    c1: { id: 'c1', seat: 'ops', cwd: CD, title: 'console work', updatedAt: 5 }, c2: { id: 'c2', seat: 'dev', cwd: CD, title: 'newer one', updatedAt: 9 }, old: { id: 'old', seat: 'ops', cwd: CD, archived: true, updatedAt: 99 },
    pl: { id: 'pl', seat: 'ops', cwd: PD, title: '[CAS] plan', updatedAt: 1 }, cas: { id: 'cas', seat: 'studio', cwd: PD, title: 'cas chat', updatedAt: 7 }, lone: { id: 'lone', seat: 'info', cwd: '/p/lone', title: 'lone', updatedAt: 3 } },
    multi: { aa11: { id: 'aa11', name: 'ClickAndSay', dir: PD, status: 'done', planConv: 'gone', createdAt: 1 }, bb22: { id: 'bb22', name: 'ClickAndSay', dir: PD, status: 'running', planConv: 'pl', createdAt: 2 }, aa12: { id: 'aa12', name: 'Other', dir: '/p/o', status: 'running', planConv: null, createdAt: 3 } } };
  const rh = (tg, from = 'x') => resolveHandoff(tg, hs, { from, consoleDir: CD }).id;
  assert.equal(rh('console'), 'c2', 'console: the newest live (not archived) conversation whose cwd is the repo');
  assert.equal(rh('project:clickandsay'), 'pl', 'by name: the running, newest project\'s planner'); assert.equal(rh('project:bb'), 'pl', 'by id prefix');
  assert.throws(() => rh('project:aa'), /matches 2 project ids/); assert.throws(() => rh('project:nope'), /no project named[\s\S]*ClickAndSay/);
  assert.throws(() => rh('project:Other'), /has no plan conversation; no live conversation in \/p\/o/);
  assert.equal(rh(`dir:${PD}`), 'pl'); assert.equal(rh('dir:/p/lone'), 'lone', 'no project: newest conversation with that cwd');
  assert.throws(() => rh('dir:p/rel'), /absolute path/); assert.throws(() => rh('dir:/p/none'), /no live conversation in \/p\/none/);
  assert.equal(rh('cas'), 'cas'); assert.throws(() => rh('zzz'), /no conversation with id "zzz"/); assert.throws(() => rh(''), /no target given/);
  assert.throws(() => rh('console', 'c2'), /this conversation itself/); assert.throws(() => rh('pl', 'pl'), /itself/);
  const hsf = path.join(dir, 'hs.json'); fs.writeFileSync(hsf, JSON.stringify(hs));
  const hid = cli({ SEAT_CONV: 'cas', SEAT_STATE: hsf }, 'handoff', 'project:ClickAndSay', 'Add', 'a', 'pricing', 'page'.repeat(100));
  assert.match(hid, /^[0-9a-f]{6} -> pl ops «\[CAS\] plan»/); x = readTodos(f).find((k) => k.id === hid.slice(0, 6));
  assert.equal(x.kind, 'approval'); assert.equal(x.conv, 'cas'); assert.deepEqual(x.handoff, { from: 'cas', to: 'pl', text: 'Add a pricing ' + 'page'.repeat(100) });
  assert.ok(x.what.startsWith('studio «cas chat» → ops «[CAS] plan»: Add a pricing page') && x.what.endsWith('…') && x.what.length < 360, x.what);
  assert.throws(() => cli({ SEAT_CONV: 'pl', SEAT_STATE: hsf }, 'handoff', 'project:ClickAndSay', 'x'), refused(/itself/));
  assert.throws(() => cli({ SEAT_CONV: 'cas', SEAT_STATE: hsf }, 'handoff', 'nowhere', 'x'), refused(/cannot resolve "nowhere"/));
  assert.throws(() => cli({ SEAT_CONV: 'cas', SEAT_STATE: hsf }, 'handoff', 'console'), refused(/usage: handoff/));
  if (process.platform !== 'win32' && execFileSync('/bin/sh', ['-c', 'command -v ffmpeg || true']).toString().trim()) await telegramE2E(); else console.log('test-todos: SKIPPED the Telegram end-to-end part: Windows, or ffmpeg is not installed (the voice worker decodes with it)');
  console.log('test-todos: all passed');
} finally { fs.rmSync(dir, { recursive: true, force: true }); }

// Telegram -> task, end to end on an isolated instance (own port + data, fake claude, fake Bot API, stub Whisper worker): 💬 vm:<id> gets a ForceReply
// prompt; a voice note sent as a reply to it is transcribed by the (stub) Whisper, noted on the task with src telegram, and reaches the asking
// conversation with the audio attached; the bot answers "✅ … <seat>"; a reply after the task is closed gets one error line and changes nothing.
async function telegramE2E() {
  const http = await import('node:http'), { spawn } = await import('node:child_process');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'todos-tg-')), DATA = path.join(WORK, 'data'); fs.mkdirSync(DATA); fs.mkdirSync(path.join(WORK, 'home'));
  const ROOT_SEATS = path.join(HERE, '..', 'seats.json'), OWN_SEATS = !fs.existsSync(ROOT_SEATS);   // seat init (seat.sh) reads the repo's seats.json: a fresh clone (CI) gets a throwaway one, removed at the end
  if (OWN_SEATS) fs.writeFileSync(ROOT_SEATS, JSON.stringify({ projectsDir: WORK, seats: { demo: { email: 'demo@example.com', role: 'test seat' } } }));
  const SEAT = Object.entries(JSON.parse(fs.readFileSync(ROOT_SEATS, 'utf8').replace(/^﻿/, '')).seats).filter(([, v]) => !v.agent).pop()[0];
  const STUB = path.join(WORK, 'fake-whisper.cjs');   // speaks worker.py's line protocol: {ready} then {id, text} per clip
  fs.writeFileSync(STUB, "#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({ ready: true }) + '\\n');\nrequire('readline').createInterface({ input: process.stdin }).on('line', (l) => { const m = JSON.parse(l); process.stdout.write(JSON.stringify({ id: m.id, text: 'stub transcript ' + (m.mode || 'plain'), lang: 'he' }) + '\\n'); });\n");
  fs.chmodSync(STUB, 0o755);
  const calls = []; let updates = [], nextMsg = 500;
  const api = http.createServer((req, res) => {
    if (req.url.includes('/file/bot')) { req.resume(); return void res.end(fs.readFileSync(path.join(HERE, 'fixtures', 'voice-he.wav'))); }
    let b = ''; req.on('data', (x) => (b += x)); req.on('end', () => {
      const method = req.url.split('/').pop(); let body = {}; try { body = b ? JSON.parse(b) : {}; } catch { body = { multipart: b }; } calls.push({ method, body });   // sendDocument comes as multipart
      if (method === 'getUpdates') { const u = updates; updates = []; return void setTimeout(() => res.end(JSON.stringify({ ok: true, result: u })), u.length ? 0 : 150); }
      res.end(JSON.stringify({ ok: true, result: method === 'sendMessage' ? { message_id: ++nextMsg } : method === 'getFile' ? { file_path: 'voice/v.oga' } : true }));
    });
  }).listen(0, '127.0.0.1');
  await new Promise((r) => api.once('listening', r));
  fs.writeFileSync(path.join(DATA, 'telegram-off.json'), JSON.stringify({ botToken: '1:TESTTOKEN', chatId: '555' }));
  // a background conversation of a multi-sided project (a task's, the project has a plan conversation): its automatic alerts stay quiet,
  // a board task it adds itself still reaches Beri (Beri 2026-12-07)
  const BG = (await import('node:crypto')).randomUUID();
  fs.writeFileSync(path.join(DATA, 'state.json'), JSON.stringify({ multi: { bgp00001: { id: 'bgp00001', name: 'Bg Proj', brief: 'b', dir: WORK, owner: 'ops', status: 'cancelled', tasks: [], planConv: 'plan-of-bgp', createdAt: Date.now() } },
    conversations: { [BG]: { id: BG, seat: 'ops', sessionId: BG, cwd: WORK, mode: 'auto', model: null, effort: null, title: 'Bg task', cost: 0, baseCost: 0, started: false, working: false, updatedAt: Date.now(), multi: { pid: 'bgp00001', task: 't1' } } } }));
  const PORT = await new Promise((r) => { const x = http.createServer().listen(0, '127.0.0.1', () => { const p = x.address().port; x.close(() => r(p)); }); });
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^CLAUDE/i.test(k))), HOME: path.join(WORK, 'home'), VOICE_PY: STUB, SEAT_TG_API: `http://127.0.0.1:${api.address().port}` };
  const fd = fs.openSync(path.join(DATA, 'server.log'), 'a');
  const srv = spawn(process.execPath, [path.join(HERE, 'server.mjs'), '--port', String(PORT), '--data', DATA, '--claude', path.join(HERE, 'fixtures', 'fake-claude.mjs')], { stdio: ['ignore', fd, fd], env, cwd: HERE }); fs.closeSync(fd);
  const req = (method, p, body, token) => new Promise((ok) => { const r = http.request({ host: '127.0.0.1', port: PORT, method, path: p, headers: { 'Content-Type': 'application/json', ...(token ? { 'X-Seat-Token': token } : {}) } }, (rs) => { let d = ''; rs.on('data', (x) => (d += x)); rs.on('end', () => ok({ code: rs.statusCode, body: d })); }); r.on('error', (e) => ok({ code: 'err ' + e.message })); r.end(body ? JSON.stringify(body) : undefined); });
  const wait = async (fn, ms = 30000) => { const t0 = Date.now(); while (!(await fn())) { if (Date.now() - t0 > ms) throw new Error('timeout: ' + fn); await sleep(100); } };
  try {
    let TOKEN = ''; await wait(async () => { try { TOKEN = fs.readFileSync(path.join(DATA, 'token.txt'), 'utf8').trim(); } catch {} return TOKEN && (await req('GET', '/health')).code === 200; });
    const sent = await req('POST', '/api/send', { seat: SEAT, text: 'hello', mode: 'auto', cwd: WORK }, TOKEN); assert.equal(sent.code, 200, sent.body);
    const conv = JSON.parse(sent.body).conversationId, TF = path.join(DATA, 'todos.jsonl'), log = path.join(DATA, 'logs', SEAT, conv + '.jsonl');
    await wait(() => fs.existsSync(log) && /echo: hello/.test(fs.readFileSync(log, 'utf8')));
    { // a seat starts a console project itself; the CLI waits for the server's answer (created / refused)
      const PD = path.join(WORK, 'proj'); fs.mkdirSync(PD); const BF = path.join(WORK, 'brief.md'); fs.writeFileSync(BF, 'Build the thing.\nTwo lines of brief.');
      const pcli = (...a) => execFileSync(process.execPath, [path.join(HERE, 'todos.mjs'), 'project', ...a], { env: { ...process.env, SEAT_TODOS: TF, SEAT_CONV: conv, SEAT_STATE: path.join(DATA, 'state.json') }, stdio: 'pipe' }).toString();
      const out = pcli('Demo project', '--brief-file', BF, '--dir', PD);
      const pid = /^project ([0-9a-f]{8}) "Demo project" created in /.exec(out)?.[1]; assert.ok(pid, out);
      const st = JSON.parse(fs.readFileSync(path.join(DATA, 'state.json'), 'utf8')); assert.equal(st.multi[pid].brief, 'Build the thing.\nTwo lines of brief.'); assert.equal(st.multi[pid].dir, PD);
      assert.equal(readTodos(TF).length, 0, 'a project request must not show up as a task');
      assert.throws(() => pcli('Again', '--brief', 'x', '--dir', PD), (e) => /project not created: a multi-sided project already runs in/.test(String(e.stderr)));
      assert.throws(() => pcli('No brief'), (e) => /usage: project/.test(String(e.stderr)));
      assert.equal((await req('POST', '/api/multi', { action: 'cancel', id: pid }, TOKEN)).code, 200);
      console.log('test-todos: project via CLI -> created (planning), duplicate dir refused, no task on the board OK');
    }
    const tid = addTodo(TF, conv, 'Upload the screenshot of Pages');
    // a task due in a week is not announced now (only from 2 h before its due time); the one due in an hour is
    addTodo(TF, conv, 'Far away task', new Date(Date.now() + 7 * 864e5).toISOString());
    await wait(() => calls.some((c) => c.method === 'sendMessage' && /Upload the screenshot of Pages/.test(c.body.text || '') && !c.body.reply_markup?.force_reply));
    assert.ok(!calls.some((c) => /Far away task/.test(c.body?.text || '')), 'a task due in a week was announced at once');
    // --agent: a reminder for the conversation itself; at its due time it goes into that conversation, closes, and never reaches Telegram
    const ag = addTodo(TF, conv, 'Check the store review again', new Date(Date.now() - 1000).toISOString(), null, 'agent');
    await wait(() => /Reminder you scheduled for yourself[^\n]*Check the store review again/.test(fs.readFileSync(log, 'utf8')));
    await wait(() => readTodos(TF).find((k) => k.id === ag)?.doneAt);
    assert.ok(!calls.some((c) => /Check the store review again/.test(c.body?.text || '')), 'an agent reminder reached Telegram');
    updates = [{ update_id: 1, callback_query: { id: 'q1', data: 'vm:' + tid, message: { message_id: 7, chat: { id: 555 }, text: 'card' } } }];
    await wait(() => calls.some((c) => c.method === 'sendMessage' && c.body.reply_markup?.force_reply));
    const prompt = calls.find((c) => c.method === 'sendMessage' && c.body.reply_markup?.force_reply), promptId = 500 + calls.filter((c) => c.method === 'sendMessage').indexOf(prompt) + 1;
    assert.ok(prompt.body.text.includes('Upload the screenshot of Pages'), prompt.body.text);
    updates = [{ update_id: 2, message: { message_id: 90, chat: { id: 555, type: 'private' }, voice: { file_id: 'vn1', file_size: 5000 }, reply_to_message: { message_id: promptId } } }];
    await wait(() => calls.some((c) => c.method === 'sendMessage' && c.body.reply_to_message_id === 90));
    const ack = calls.find((c) => c.method === 'sendMessage' && c.body.reply_to_message_id === 90).body.text;
    assert.ok(ack.startsWith('✅') && ack.includes(`<b>${SEAT}</b>`) && ack.includes('stub transcript segments'), ack);
    const x = readTodos(TF).find((k) => k.id === tid); assert.ok(!x.doneAt); assert.equal(x.comments.length, 1); assert.equal(x.comments[0].src, 'telegram'); assert.match(x.comments[0].text, /^🎙 stub transcript segments$/);
    await wait(() => /The user commented on the task \\"Upload the screenshot of Pages\\"[^"]*Their comment: 🎙 stub transcript segments/.test(fs.readFileSync(log, 'utf8')));
    assert.ok(fs.readdirSync(path.join(DATA, 'uploads', conv)).length >= 1, 'the voice note is attached to the conversation');
    assert.match(fs.readFileSync(log, 'utf8'), /"type":"console_user","text":"💬 The user commented[^\n]*"files":\[\{"name"/);   // the voice note rides with the comment
    // closed task: one error line, no comment, nothing new in the chat
    await wait(() => /echo: 💬 The user commented/.test(fs.readFileSync(log, 'utf8'))); await sleep(500);   // the seat's answer to the comment is in: the log is quiet now
    markTodo(TF, tid, 'done'); const before = fs.readFileSync(log, 'utf8').length;
    updates = [{ update_id: 3, message: { message_id: 91, chat: { id: 555, type: 'private' }, text: 'and now?', reply_to_message: { message_id: promptId } } }];
    await wait(() => calls.some((c) => c.method === 'sendMessage' && c.body.reply_to_message_id === 91));
    const er = calls.find((c) => c.method === 'sendMessage' && c.body.reply_to_message_id === 91).body.text; assert.ok(er.startsWith('❌') && /closed/i.test(er), er);
    assert.equal(readTodos(TF).find((k) => k.id === tid).comments.length, 1); await sleep(500); assert.equal(fs.readFileSync(log, 'utf8').length, before);
    console.log('test-todos: telegram reply -> task comment (voice, stub Whisper) end to end OK');
    // background conversation: its finished turn sends nothing (a normal one's does), its own board task still goes out
    await wait(() => calls.some((c) => c.method === 'sendMessage' && /echo: hello/.test(c.body.text || '')));   // control: the normal conversation's done message
    assert.equal((await req('POST', '/api/send', { conversationId: BG, text: 'bgwork' }, TOKEN)).code, 200);
    await wait(() => new RegExp(`conv=${BG.slice(0, 8)} notify=quiet \\(background project`).test(fs.readFileSync(path.join(DATA, 'server.log'), 'utf8')));
    assert.ok(!calls.some((c) => /echo: bgwork/.test(c.body?.text || '')), 'a background conversation sent its done message');
    addTodo(TF, BG, 'Pay the domain invoice for the project');
    await wait(() => calls.some((c) => c.method === 'sendMessage' && /Pay the domain invoice for the project/.test(c.body.text || '')));
    console.log('test-todos: background conversation quiet, its own board task still sent OK');
    // --file: the card names the file and the file itself goes as a document replying to that card
    const af = path.join(WORK, 'full-list.md'); fs.writeFileSync(af, 'CHANGE 1 of 40'); const aid = addTodo(TF, conv, 'Approve the GBP list', null, null, 'approval', null, null, { file: af, link: 'https://example.com/l' });
    await wait(() => calls.some((c) => c.method === 'sendDocument'));
    const acard = calls.find((c) => c.method === 'sendMessage' && /Approve the GBP list/.test(c.body.text || '')), doc = calls.find((c) => c.method === 'sendDocument').body.multipart;
    assert.ok(/📎 full-list\.md/.test(acard.body.text) && /🔗 https:\/\/example\.com\/l/.test(acard.body.text), acard.body.text);
    assert.ok(doc.includes('CHANGE 1 of 40') && doc.includes('full-list.md'), 'document body');
    assert.match(doc, new RegExp(`name="reply_to_message_id"\r\n\r\n${500 + calls.filter((c) => c.method === 'sendMessage').indexOf(acard) + 1}\r\n`));
    console.log('test-todos: --file card + document under it OK (' + aid + ')');
    // handoff: Approve delivers the full text into the target ONCE with the prefix, the sender hears APPROVED + where it went; Reject delivers nothing
    const tg2 = await req('POST', '/api/send', { seat: SEAT, text: 'target here', mode: 'auto', cwd: WORK }, TOKEN), TGT = JSON.parse(tg2.body).conversationId, tlog = path.join(DATA, 'logs', SEAT, TGT + '.jsonl');
    await wait(() => fs.existsSync(tlog) && /echo: target here/.test(fs.readFileSync(tlog, 'utf8')));
    const hx = addTodo(TF, conv, 'a → b: build the thing', null, null, 'approval', null, { from: conv, to: TGT, text: 'HANDOFF-BODY build the thing fully' });
    assert.equal((await req('POST', '/api/todo', { id: hx, action: 'approve' }, TOKEN)).code, 200);
    await wait(() => /\[Handoff from [^\]]*, approved by the user \d{4}-\d\d-\d\d \d\d:\d\d UTC\]\\nHANDOFF-BODY build the thing fully/.test(fs.readFileSync(tlog, 'utf8')));
    await wait(() => new RegExp(`The user APPROVED: \\\\"a → b: build the thing\\\\"\\\\nDelivered to [^(]*\\(${TGT}\\)`).test(fs.readFileSync(log, 'utf8')));
    assert.equal((await req('POST', '/api/todo', { id: hx, action: 'approve' }, TOKEN)).code, 400, 'a second Approve is refused');
    markTodo(TF, hx, 'reopen'); assert.equal((await req('POST', '/api/todo', { id: hx, action: 'approve' }, TOKEN)).code, 200);
    await wait(() => /Already delivered at/.test(fs.readFileSync(log, 'utf8'))); await sleep(500);
    assert.equal(fs.readFileSync(tlog, 'utf8').split('\n').filter((l) => /"type":"console_user"[^\n]*HANDOFF-BODY/.test(l)).length, 1, 'delivered exactly once');
    const hr = addTodo(TF, conv, 'a → b: rejected one', null, null, 'approval', null, { from: conv, to: TGT, text: 'REJECTED-BODY' });
    assert.equal((await req('POST', '/api/todo', { id: hr, action: 'reject' }, TOKEN)).code, 200);
    await wait(() => /The user REJECTED: \\"a → b: rejected one\\"/.test(fs.readFileSync(log, 'utf8'))); await sleep(500);
    assert.ok(!/REJECTED-BODY/.test(fs.readFileSync(tlog, 'utf8')), 'a rejected handoff is not delivered');
    const hf = addTodo(TF, conv, 'a → gone: x', null, null, 'approval', null, { from: conv, to: 'no-such-conv', text: 'LOST-BODY' });
    assert.equal((await req('POST', '/api/todo', { id: hf, action: 'approve' }, TOKEN)).code, 200);
    await wait(() => /DELIVERY FAILED to [^:]*: unknown conversation no-such-conv/.test(fs.readFileSync(log, 'utf8')));
    assert.match(fs.readFileSync(path.join(DATA, 'server.log'), 'utf8'), /\[todos\] handoff [0-9a-f]{6} -> no-such- FAILED/);
    console.log('test-todos: handoff approve -> delivered once, reject -> nothing, failure -> told OK');
    { // project --adopt sent: the conversations this one handed work to (approved handoffs above) become the project's tasks
      const PD2 = path.join(WORK, 'proj-adopt'); fs.mkdirSync(PD2);
      const acli = (...a) => execFileSync(process.execPath, [path.join(HERE, 'todos.mjs'), ...a], { env: { ...process.env, SEAT_TODOS: TF, SEAT_CONV: conv, SEAT_STATE: path.join(DATA, 'state.json') }, stdio: 'pipe' }).toString();
      const out = acli('project', 'Adopt demo', '--brief', 'Finish what was handed off.', '--dir', PD2, '--adopt', 'sent');
      const pid = /^project ([0-9a-f]{8}) "Adopt demo" created in /.exec(out)?.[1]; assert.ok(pid, out);
      const task = new RegExp(`^${TGT} adopted as task ([a-z0-9-]+)$`, 'm').exec(out)?.[1]; assert.ok(task, out);
      assert.match(out, /^no-such-conv refused: unknown conversation$/m, 'the approved handoff to a missing conversation is refused, not dropped');
      const st = JSON.parse(fs.readFileSync(path.join(DATA, 'state.json'), 'utf8')), a = st.multi[pid].adopted?.find((t) => t.id === task);
      assert.deepEqual(st.conversations[TGT].multi, { pid, task });
      assert.ok(a && a.conv === TGT && a.seat === SEAT && /HANDOFF-BODY build the thing fully/.test(a.brief), JSON.stringify(st.multi[pid]));
      assert.throws(() => acli('adopt', pid.slice(0, 6), conv.slice(0, 8)), (e) => /refused: that is the requesting conversation itself/.test(String(e.stdout)));
      assert.equal((await req('POST', '/api/multi', { action: 'cancel', id: pid }, TOKEN)).code, 200);
      console.log('test-todos: project --adopt sent -> the handed-off conversation is a task with its conversation, self refused OK');
    }
    // approval explanation: the stubbed claude -p haiku call explains the request -> console_perm_why in the log, on GET /api/perms,
    // and the already-sent Telegram card is edited to carry the line with its Allow/Deny buttons kept; /api/permission drops it from the list
    const pw = await req('POST', '/api/send', { seat: 'ops', text: 'perm-why check', mode: 'auto', cwd: WORK }, TOKEN), PC = JSON.parse(pw.body).conversationId, plog = path.join(DATA, 'logs', 'ops', PC + '.jsonl');
    await wait(() => fs.existsSync(plog) && /"type":"console_perm_why"[^\n]*FAKE-WHY: the agent wants to Bash for the test\./.test(fs.readFileSync(plog, 'utf8')));
    assert.match(fs.readFileSync(plog, 'utf8'), /"type":"console_perm"[^\n]*"explaining":true/);
    const open = JSON.parse((await req('GET', '/api/perms')).body).perms.filter((p) => p.convId === PC);
    assert.equal(open.length, 1); assert.equal(open[0].tool, 'Bash'); assert.equal(open[0].preview, 'echo fake'); assert.equal(open[0].seat, 'ops'); assert.match(open[0].why, /^FAKE-WHY/);
    await wait(() => calls.some((c) => c.method === 'editMessageText' && /FAKE-WHY/.test(c.body.text || '')));
    const card = calls.find((c) => c.method === 'sendMessage' && /echo fake/.test(c.body.text || '')), ed = calls.find((c) => c.method === 'editMessageText' && /FAKE-WHY/.test(c.body.text || '')).body;
    assert.equal(ed.message_id, 500 + calls.filter((c) => c.method === 'sendMessage').indexOf(card) + 1, 'the perm card itself is edited');
    assert.deepEqual(ed.reply_markup, card.body.reply_markup, 'buttons kept'); assert.ok(/💡 <i>FAKE-WHY/.test(ed.text) && /<pre>echo fake<\/pre>/.test(ed.text), ed.text);
    assert.equal((await req('POST', '/api/permission', { conversationId: PC, requestId: open[0].requestId, allow: true }, TOKEN)).code, 200);
    assert.equal(JSON.parse((await req('GET', '/api/perms')).body).perms.filter((p) => p.convId === PC).length, 0, 'answered = off the list');
    await wait(() => /allowed: echo: perm-why check/.test(fs.readFileSync(plog, 'utf8')));
    console.log('test-todos: approval explanation -> log + GET /api/perms + Telegram edit, answered -> dropped OK');
  } catch (e) { try { console.log(fs.readFileSync(path.join(DATA, 'server.log'), 'utf8').slice(-3000)); console.log('getUpdates', calls.filter((c) => c.method === 'getUpdates').length, JSON.stringify(calls.filter((c) => c.method === 'getUpdates').slice(-2).map((c) => c.body))); console.log(JSON.stringify(calls.filter((c) => c.method !== 'getUpdates').map((c) => [c.method, c.body.text]).slice(-8))); } catch {} throw e; }
  finally { srv.kill(); api.close(); await sleep(300); reap(WORK); fs.rmSync(WORK, { recursive: true, force: true }); if (OWN_SEATS) fs.rmSync(ROOT_SEATS, { force: true }); }
}
