// Run: node console/test-multi.mjs. Multi-sided projects (multi.mjs): plan validation, fixed discipline -> seat routing, dependencies,
// done detection by .multi/out/<task>.md, integration, and the HARD RULE: a seat at its usage limit makes its tasks wait, no failover.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { PLANNER_RETRIES, createMulti, validatePlan, planPrompt, seatFor, blockedUntil, loadDisciplines, MARGIN_MS, reviewFile, isBg, BLOCK_MS, ROUTINE_MS } from './multi.mjs';
import { shq } from './journal.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// The shipped example loads against the example seats.
const ex = loadDisciplines(path.join(HERE, 'disciplines.example.json'), JSON.parse(fs.readFileSync(path.join(HERE, '..', 'seats.example.json'), 'utf8')).seats);
assert.equal(ex.owner, 'dev'); assert.equal(ex.map.frontend, 'studio'); assert.equal(ex.map.deploy, 'ops');
// A five-seat mapping for the flow below, written to a temp file (loadDisciplines rejects an unknown seat).
const SEATS = { studio: {}, dev: {}, render: {}, info: {}, ops: {}, max: {} };
const DISC = { owner: 'dev', disciplines: { design: 'studio', frontend: 'studio', backend: 'dev', logic: 'dev', video: 'render', animation: 'render', copy: 'info', marketing: 'info', deploy: 'ops', automations: 'ops' } };
const discFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'multi-disc-')), 'disciplines.json'); fs.writeFileSync(discFile, JSON.stringify(DISC));
const { map, owner } = loadDisciplines(discFile, SEATS);
assert.deepEqual(map, DISC.disciplines);
assert.equal(owner, 'dev');
assert.throws(() => loadDisciplines(discFile, { dev: {} }), /unknown seat/);
assert.throws(() => seatFor(map, 'sales'), /unknown discipline/);

// ---- plan validation ----
const plan = { tasks: [
  { id: 'site', title: 'Landing page', discipline: 'frontend', deps: [], brief: 'build it', seat: 'dev' },   // a planner-written seat is ignored
  { id: 'api', title: 'API', discipline: 'backend', deps: [], brief: 'api' },
  { id: 'promo', title: 'Promo clip', discipline: 'video', deps: ['site'], brief: 'clip of the site' },
] };
const v = validatePlan(plan, map);
assert.deepEqual(v.map((t) => t.seat), ['studio', 'dev', 'render']);
assert.throws(() => validatePlan({ tasks: [{ id: 'a', discipline: 'sales', brief: 'x' }] }, map), /unknown discipline/);
assert.throws(() => validatePlan({ tasks: [{ id: 'a', discipline: 'copy', brief: 'x', deps: ['b'] }, { id: 'b', discipline: 'copy', brief: 'x', deps: ['a'] }] }, map), /cycle/);
assert.throws(() => validatePlan({ tasks: [{ id: 'a', discipline: 'copy', brief: 'x', deps: ['zz'] }] }, map), /unknown dependency/);
assert.throws(() => validatePlan({ tasks: [{ id: 'A B', discipline: 'copy', brief: 'x' }] }, map), /bad id/);
assert.throws(() => validatePlan({ tasks: [] }, map), /no tasks/);
// a task's model is kept only when its own seat offers it; without a list, or a model of another seat, it falls back to the seat's default (null)
const MODELS = { studio: [{ id: 'claude-opus-5-5', name: 'Opus' }, { id: 'claude-haiku-5-5', name: 'Haiku' }], dev: [{ id: 'gpt-x', name: 'GPT X' }] };
const mp = { tasks: [{ id: 'a', discipline: 'design', brief: 'x', model: 'claude-haiku-5-5' }, { id: 'b', discipline: 'backend', brief: 'x', model: 'claude-opus-5-5' }, { id: 'c', discipline: 'video', brief: 'x', model: 'gpt-x' }] };
assert.deepEqual(validatePlan(mp, map, MODELS).map((t) => t.model), ['claude-haiku-5-5', null, null]);
assert.deepEqual(validatePlan(mp, map).map((t) => t.model), [null, null, null]);
const pp = planPrompt({ name: 'P', dir: 'x', brief: 'b' }, map, MODELS);
assert.ok(pp.includes('- studio: claude-opus-5-5: Opus | claude-haiku-5-5: Haiku') && pp.includes('- dev: gpt-x: GPT X') && pp.includes('- render: its default only') && pp.includes('"model"'));

// ---- blockedUntil ----
const T0 = Date.UTC(2026, 10, 18, 12), sec = (ms) => ms / 1000;
assert.equal(blockedUntil({ five_hour: { utilization: 0.5, resetsAt: sec(T0 + 3600e3) } }, T0), 0);
assert.equal(blockedUntil({ five_hour: { utilization: 1, resetsAt: sec(T0 + 3600e3) } }, T0), T0 + 3600e3 + MARGIN_MS);
assert.equal(blockedUntil({ five_hour: { utilization: 1, resetsAt: sec(T0 - 1000) } }, T0), 0);   // already reset
assert.equal(blockedUntil({ seven_day: { utilization: 1, resetsAt: sec(T0 + 86400e3) } }, T0), T0 + 86400e3 + MARGIN_MS);

// ---- the whole flow with a fake send and fake usage ----
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'multi-'));
let now = T0; const usage = {}; const idle = new Set(); const sends = []; let n = 0; const convs = {};
const state = {}; let saves = 0;
const m = createMulti({ state, save: () => saves++, broadcast: () => {}, deps: {
  map, owner, seats: SEATS, root, now: () => now, idle: (id) => idle.has(id), windows: (s) => usage[s]?.windows, notify: () => {}, log: () => {},
  send: async (b) => { if (b.conversationId && !convs[b.conversationId]) throw new Error('unknown conversation'); const c = b.conversationId ? convs[b.conversationId] : (convs['c' + ++n] = { id: 'c' + n, seat: b.seat, cwd: b.cwd }); sends.push({ ...b, seat: c.seat }); return c; },
} });
const flush = () => m.tick();
const settle = (id, o) => m.settled(convs[id], o);
// verify loop: a task with its out file sits in 'review' until its reviewer's verdict file says PASS
const passReview = async (pp, t) => {
  await flush(); assert.equal(t.status, 'review'); assert.equal(convs[t.reviewConv].seat, map.review ?? owner, 'reviewer on the review seat (no review discipline: the owner)');
  fs.writeFileSync(reviewFile(pp.dir, t.id, t.reviewKey), JSON.stringify({ verdict: 'PASS', reasons: [], evidence: ['test'] }));
  settle(t.reviewConv, {}); assert.equal(t.status, 'done'); await flush();
};

const p = m.create({ name: 'Demo Shop', brief: 'A shop with a promo clip' });
assert.equal(p.dir, path.join(root, 'demo-shop')); assert.ok(fs.existsSync(p.dir));
await flush();
assert.equal(sends.length, 1); assert.equal(sends[0].seat, 'dev'); assert.match(sends[0].text, /PLANNER/); assert.equal(sends[0].cwd, p.dir);
assert.throws(() => m.create({ name: 'x', brief: 'y', dir: p.dir }), /already runs/);
assert.throws(() => m.create({ name: 'x', brief: 'y', dir: '/etc/nope-multi' }), /does not exist/);

// planner wrote nothing -> plan-error; retry sends the fix into the SAME conversation
settle(p.planConv, {}); assert.equal(p.status, 'plan-error'); assert.match(p.error, /ENOENT|no such file/);
m.retry(p.id); await flush();
assert.equal(sends.length, 2); assert.equal(sends[1].conversationId, p.planConv); assert.match(sends[1].text, /could not use/);
fs.writeFileSync(path.join(p.dir, '.multi', 'plan.json'), JSON.stringify(plan));
settle(p.planConv, {}); assert.equal(p.status, 'plan-ready'); assert.equal(p.tasks.length, 3);
await flush(); assert.equal(sends.length, 2, 'nothing runs before the user approves');
fs.writeFileSync(path.join(p.dir, '.multi', 'plan.json'), JSON.stringify({ tasks: [...plan.tasks, { id: 'late', discipline: 'copy', brief: 'x' }] }));
assert.throws(() => m.retry(p.id, 'site'), /not running/);

// HARD RULE: studio (frontend) is at its limit; every other seat is free. The site task must WAIT, never go elsewhere.
usage.studio = { windows: { five_hour: { utilization: 1, resetsAt: sec(T0 + 2 * 3600e3) } } };
m.approve(p.id); await flush();
assert.equal(p.tasks.length, 4, 'approve took the plan as it is now'); const late = p.tasks.find((t) => t.id === 'late'); assert.equal(convs[late.conv].seat, 'info');
fs.writeFileSync(path.join(p.dir, '.multi', 'out', 'late.md'), 'done'); settle(late.conv, {}); assert.ok(['verifying', 'review'].includes(late.status), 'an out file alone is not done');
await passReview(p, late);
const site = p.tasks.find((t) => t.id === 'site'), api = p.tasks.find((t) => t.id === 'api'), promo = p.tasks.find((t) => t.id === 'promo');
assert.equal(api.status, 'running'); assert.equal(convs[api.conv].seat, 'dev');
assert.equal(site.status, 'pending'); assert.equal(site.waitUntil, T0 + 2 * 3600e3 + MARGIN_MS);
assert.equal(promo.status, 'pending'); assert.equal(sends.length, 5, 'only the api + late tasks started (+ late\'s reviewer)');
for (let i = 0; i < 5; i++) { now += 60e3; await flush(); }   // ticks while the limit holds
assert.equal(sends.length, 5, 'no failover: the blocked task was not sent to any seat');
assert.ok(!sends.some((s) => /Landing page/.test(s.title || '')), 'site task never dispatched while studio is blocked');
// every task conversation ever started sits on the seat of its discipline
const seatOk = () => { for (const t of p.tasks) if (t.conv) assert.equal(convs[t.conv].seat, map[t.discipline]); };
seatOk();

// the reset passes -> the site task starts on studio (its own seat)
now = T0 + 2 * 3600e3 + MARGIN_MS + 1; await flush();
assert.equal(site.status, 'running'); assert.equal(convs[site.conv].seat, 'studio'); assert.equal(site.waitUntil, 0);
assert.equal(promo.status, 'pending', 'promo waits for its dependency');

// done only with the out file; without it the task is "stuck"
settle(site.conv, {}); assert.equal(site.status, 'stuck');
m.retry(p.id, 'site'); await flush();
assert.equal(sends.at(-1).conversationId, site.conv); assert.equal(sends.at(-1).seat, 'studio'); assert.equal(site.status, 'running');
fs.writeFileSync(path.join(p.dir, '.multi', 'out', 'site.md'), 'done');
settle(site.conv, {}); assert.ok(['verifying', 'review'].includes(site.status)); await flush();
assert.equal(promo.status, 'pending', 'the dependent waits for the PASS, not for the out file');
await passReview(p, site);
assert.equal(promo.status, 'running'); assert.equal(convs[promo.conv].seat, 'render'); assert.match(sends.at(-1).text, /\.multi[\\/]out[\\/]site\.md/);

// a running task whose process died (no settle): Continue only when its conversation is idle, on the same conversation
assert.throws(() => m.retry(p.id, 'api'), /task is running/);
idle.add(api.conv); m.retry(p.id, 'api'); await flush(); assert.equal(sends.at(-1).conversationId, api.conv); assert.equal(api.status, 'running');
// an error marks the task, a needs-answer is shown as such
settle(api.conv, { error: 'boom' }); assert.equal(api.status, 'error');
m.retry(p.id, 'api'); await flush(); assert.equal(api.status, 'running'); assert.equal(convs[api.conv].seat, 'dev');
settle(api.conv, { needsAnswer: true }); assert.equal(api.status, 'needs-answer');
fs.writeFileSync(path.join(p.dir, '.multi', 'out', 'api.md'), 'done'); settle(api.conv, {}); assert.ok(['verifying', 'review'].includes(api.status), 'an out file starts verification, it is not done');
await passReview(p, api);
fs.writeFileSync(path.join(p.dir, '.multi', 'out', 'promo.md'), 'done'); settle(promo.conv, {});
await passReview(p, promo);
seatOk();

// all done -> integration on the owner seat; owner at its limit -> the integration waits too
assert.equal(p.status, 'integrating');
assert.equal(sends.filter((s) => /INTEGRATION/.test(s.text)).length, 1); assert.equal(convs[p.integrateConv].seat, 'dev');
settle(p.integrateConv, {}); assert.equal(p.status, 'integrate-error', 'no _integration.md = not done');
m.retry(p.id, 'integrate'); await flush(); assert.equal(sends.at(-1).conversationId, p.integrateConv);
fs.writeFileSync(path.join(p.dir, '.multi', 'out', '_integration.md'), 'ok'); settle(p.integrateConv, {}); assert.equal(p.status, 'done');
const tj = JSON.parse(fs.readFileSync(path.join(p.dir, '.multi', 'tasks.json'), 'utf8'));
assert.equal(tj.status, 'done'); assert.deepEqual(tj.tasks.map((t) => [t.id, t.seat, t.status]), [['site', 'studio', 'done'], ['api', 'dev', 'done'], ['promo', 'render', 'done'], ['late', 'info', 'done']]);

// the same folder again: the old .multi is moved aside, its out files do not count
const again = m.create({ name: 'Again', brief: 'b', dir: p.dir });
assert.ok(!fs.existsSync(path.join(p.dir, '.multi', 'out', 'site.md'))); assert.ok(fs.readdirSync(p.dir).some((f) => f.startsWith('.multi.old-')));
await flush(); m.cancel(again.id); assert.equal(again.status, 'cancelled');
const n0 = sends.length; await flush(); assert.equal(sends.length, n0, 'a cancelled project starts nothing');
// a deleted task conversation: error, Retry starts a new one on the same seat
const third = m.create({ name: 'Third', brief: 'b', dir: p.dir }); await flush();
fs.writeFileSync(path.join(p.dir, '.multi', 'plan.json'), JSON.stringify({ tasks: [{ id: 'one', discipline: 'design', brief: 'x' }] }));
settle(third.planConv, {}); m.approve(third.id); await flush();
const one = third.tasks[0]; settle(one.conv, { error: 'x' }); delete convs[one.conv];
m.retry(third.id, 'one'); await flush(); assert.equal(one.status, 'error'); assert.equal(one.conv, null);
m.retry(third.id, 'one'); await flush(); assert.equal(one.status, 'running'); assert.equal(convs[one.conv].seat, 'studio');
m.cancel(third.id);

// owner blocked: the planner itself waits
usage.dev = { windows: { seven_day: { utilization: 1, resetsAt: sec(now + 86400e3) } } };
const before = sends.length, q = m.create({ name: 'Second', brief: 'b' }); await flush();
assert.equal(sends.length, before); assert.equal(q.status, 'planning'); assert.ok(q.waitUntil > now);
assert.ok(!m.view()[0].brief && !m.view()[0].tasks.some((t) => t.brief), 'view stays small');

// ---- token economy: a task that stops unfinished in a long conversation continues in a FRESH one on the same seat ----
{
  const ctx = {}; const st2 = {}; const sends2 = []; const convs2 = {}; let k = 0; const open = {};   // open: conv -> open intents of its action journal (journal.mjs)
  const m2 = createMulti({ state: st2, save: () => {}, broadcast: () => {}, deps: {
    map, owner, seats: SEATS, root, now: () => T0, windows: () => undefined, notify: () => {}, log: () => {}, ctxPct: (id) => ctx[id] ?? null, freshAtPct: () => 40,
    unknown: (conv, prev) => [...(open[conv] || []), ...prev.flatMap((id) => (open[id] || []).map((x) => ({ ...x, file: `/j/${id}.jsonl` })))], unknownCount: (ids) => ids.reduce((n, id) => n + (open[id]?.length || 0), 0),
    send: async (b) => { const c = b.conversationId ? convs2[b.conversationId] : (convs2['f' + ++k] = { id: 'f' + k, seat: b.seat }); sends2.push({ ...b, seat: c.seat }); return c; } } });
  const q2 = m2.create({ name: 'Fresh', brief: 'b' }); await m2.tick();
  fs.writeFileSync(path.join(q2.dir, '.multi', 'plan.json'), JSON.stringify({ tasks: [{ id: 'big', discipline: 'backend', brief: 'x' }] }));
  m2.settled(convs2[q2.planConv], {}); m2.approve(q2.id); await m2.tick();
  const big = q2.tasks[0], first = big.conv;
  assert.match(sends2.at(-1).text, /Token budget/); assert.match(sends2.at(-1).text, /big\.progress\.md/);
  assert.doesNotMatch(sends2.at(-1).text, /UNKNOWN OUTCOME/, 'no open intents: no note');
  open[first] = [{ id: 'aa11bb', what: 'send the launch mail', check: 'Sent folder' }];
  assert.equal(m2.view().find((x) => x.id === q2.id).tasks[0].unknownActions, 1, 'the task card counts its open intents');
  ctx[first] = 20; m2.settled(convs2[first], {}); assert.equal(big.status, 'stuck', 'short conversation: stays, the user decides');
  ctx[first] = 55; m2.retry(q2.id, 'big'); await m2.tick();
  assert.notEqual(big.conv, first, 'retry into a long conversation starts a fresh one'); assert.equal(convs2[big.conv].seat, 'dev', 'same seat');
  assert.match(sends2.at(-1).text, /earlier conversation that grew too long/); assert.ok(!sends2.at(-1).conversationId);
  assert.match(sends2.at(-1).text, /UNKNOWN OUTCOME[\s\S]*\[aa11bb\] send the launch mail \(check: Sent folder\)/, 'the fresh conversation carries the earlier one\'s open intent');
  assert.ok(sends2.at(-1).text.includes(`--journal ${shq(`/j/${first}.jsonl`)} done aa11bb`), '...with the journal it sits in');
  open[big.conv] = [{ id: 'cc22dd', what: 'post the tweet' }]; big.status = 'stuck'; m2.retry(q2.id, 'big'); await m2.tick();
  assert.equal(sends2.at(-1).conversationId, big.conv, 'short conversation: Continue goes into the same one'); assert.match(sends2.at(-1).text, /Continue task big/);
  assert.match(sends2.at(-1).text, /\[cc22dd\] post the tweet -> record: node/); assert.match(sends2.at(-1).text, /\[aa11bb\]/);
  delete open[first]; delete open[big.conv]; big.status = 'stuck'; m2.retry(q2.id, 'big'); await m2.tick();
  assert.doesNotMatch(sends2.at(-1).text, /UNKNOWN OUTCOME/, 'all settled: no note');
  const second = big.conv; ctx[second] = 70; m2.settled(convs2[second], {}); await m2.tick();
  assert.notEqual(big.conv, second, 'stopped unfinished past the threshold: continues by itself in a fresh conversation'); assert.equal(big.status, 'running');
  assert.deepEqual(big.prevConvs, [first, second]);
  ctx[big.conv] = 90; m2.settled(convs2[big.conv], { needsAnswer: true }); assert.equal(big.status, 'needs-answer', 'a question to the user never moves on by itself');
  m2.cancel(q2.id);
}

// ---- verify loop: check (real shell commands) -> independent reviewer in a NEW conversation -> done only on PASS; FAIL -> fix rounds -> needs-you ----
{
  const until = async (cond, what, ms = 15000) => { const t0 = Date.now(); while (!cond()) { if (Date.now() - t0 > ms) throw new Error('timed out waiting for ' + what); await new Promise((r) => setTimeout(r, 20)); } };
  const js = (code) => `"${process.execPath}" -e "${code}"`;   // portable check commands (no sh-only builtins)
  const todos = [], closed = [], convs3 = {};
  const asked = (q) => (q.events || []).filter((e) => e.todo);   // what used to be a board task now waits for the planner (fallback text kept on the event)
  const mk = (st, mp, prefix) => { const io = { sends: [], k: 0, logs: [] }; io.m = createMulti({ state: st, save: () => {}, broadcast: () => {}, deps: {
    map: mp, owner, seats: SEATS, root, now: () => T0, windows: () => undefined, notify: () => {}, log: (l) => io.logs.push(l), todo: (w) => { todos.push(w); return 'td' + todos.length; }, todoClose: (id) => closed.push(id),
    working: (id) => !!io.busy?.has(id), checkEnv: () => ({ ...process.env, MULTI_CHECK_ENV: 'clean' }),   // the check gets the env the console hands it (server: cleanEnv)
    send: async (b) => { if (io.hold) await io.hold(b); const c = b.conversationId ? convs3[b.conversationId] : (convs3[prefix + ++io.k] = { id: prefix + io.k, seat: b.seat }); io.sends.push({ ...b, seat: c.seat }); return c; } } }); return io; };
  const vmap = { copy: 'info', backend: 'dev', review: 'ops' };   // the reviewer seat differs from the owner (dev) and every task seat
  const st3 = {}, A = mk(st3, vmap, 'v');
  const q3 = A.m.create({ name: 'Verify', brief: 'b' }); await A.m.tick();
  assert.match(A.sends[0].text, /"check"/, 'the planner is told about check');
  const out = (pp, id) => fs.writeFileSync(path.join(pp.dir, '.multi', 'out', id + '.md'), 'done');
  const verdict = (pp, t, v) => fs.writeFileSync(reviewFile(pp.dir, t.id, t.reviewKey), JSON.stringify(v));   // into the CURRENT reviewer's own file
  fs.writeFileSync(path.join(q3.dir, '.multi', 'plan.json'), JSON.stringify({ tasks: [
    { id: 'text', discipline: 'copy', brief: 'write text.txt', check: js(`process.exit(require('fs').existsSync('text.txt')&&process.env.MULTI_CHECK_ENV==='clean'?0:1)`) },   // also proves deps.checkEnv reaches the check
    { id: 'api', discipline: 'backend', brief: 'serve /health', deps: ['text'] },
    { id: 'flaky', discipline: 'backend', brief: 'flaky', check: js(`console.log('nope-output'); process.exit(3)`) },
  ] }));
  A.m.settled(convs3[q3.planConv], {}); A.m.approve(q3.id); await A.m.tick();
  const [text, api3, flaky] = q3.tasks;
  assert.ok(text.check && !api3.check, 'plan.json check kept'); assert.equal(text.status, 'running'); assert.equal(api3.status, 'pending');
  assert.match(A.sends.find((s) => s.text.includes('YOUR TASK: text')).text, /runs the check/, 'the task is told a check + review decides');

  // check passes -> reviewer on disciplines.review (ops), NEW conversation, prompt carries the cold-eye principles -> PASS -> done; the dependent waits for the PASS
  fs.writeFileSync(path.join(q3.dir, 'text.txt'), 'hi'); out(q3, 'text'); A.m.settled(convs3[text.conv], {});
  assert.equal(text.status, 'verifying', 'an out file alone is not done');
  await until(() => text.reviewConv, 'text reviewer');
  const r1 = A.sends.at(-1);
  assert.equal(text.status, 'review'); assert.equal(convs3[text.reviewConv].seat, 'ops', 'reviewer seat = disciplines.review'); assert.notEqual(text.reviewConv, text.conv);
  assert.ok(!r1.conversationId, 'reviewer = a new conversation'); assert.match(r1.text, /^If a skill named cold-eye is installed, invoke it first\./); assert.match(r1.text, /no benefit of the doubt/);
  assert.match(r1.text, /write text\.txt/); assert.match(r1.text, /strongest case for FAIL/); assert.match(r1.text, /Do not trust/);
  await A.m.tick(); assert.equal(api3.status, 'pending', 'dependent waits while its input is in review');
  assert.match(r1.text, new RegExp(`text\\.${text.reviewKey}\\.json`), 'the reviewer is told its own verdict file');
  verdict(q3, text, { verdict: 'pass', reasons: [], evidence: ['text.txt exists'] }); A.m.settled(convs3[text.reviewConv], {});
  assert.equal(text.status, 'done', 'verdict compare is case-insensitive'); await A.m.tick(); assert.equal(api3.status, 'running', 'PASS releases the dependent');

  // the map moves a discipline to another seat while its task runs: Retry starts a FRESH conversation on the new seat with the full task,
  // never resends into the old seat's conversation
  { const mmap = { copy: 'max' }, B = mk({}, mmap, 'm');
    const qm = B.m.create({ name: 'Move', brief: 'b' }); await B.m.tick();
    fs.writeFileSync(path.join(qm.dir, '.multi', 'plan.json'), JSON.stringify({ tasks: [{ id: 'res', discipline: 'copy', brief: 'research' }] }));
    B.m.settled(convs3[qm.planConv], {}); B.m.approve(qm.id); await B.m.tick();
    const [res] = qm.tasks, old = res.conv; assert.equal(convs3[old].seat, 'max');
    mmap.copy = 'info'; B.m.settled(convs3[old], {}); B.m.retry(qm.id, 'res'); await B.m.tick();
    assert.notEqual(res.conv, old, 'fresh conversation on the new seat'); assert.equal(convs3[res.conv].seat, 'info'); assert.ok(res.prevConvs.includes(old));
    assert.ok(!B.sends.at(-1).conversationId && /YOUR TASK: res/.test(B.sends.at(-1).text), 'the full task goes to the new seat'); B.m.cancel(qm.id); }

  // check fails -> its output goes into the task's OWN conversation, out file moved aside; 2 fix rounds, the 3rd FAIL -> needs-you + one board task
  const fconv = flaky.conv;
  for (const round of [1, 2]) {
    out(q3, 'flaky'); A.m.settled(convs3[fconv], {});
    await until(() => flaky.attempts === round && flaky.status === 'running', 'fix round ' + round);
    const f = A.sends.at(-1);
    assert.equal(f.conversationId, fconv, 'fix goes into the task\'s own conversation'); assert.equal(f.seat, 'dev');
    assert.match(f.text, /exit 3/); assert.match(f.text, /nope-output/); assert.match(f.text, new RegExp(`fix round ${round} of 2`));
    assert.ok(!fs.existsSync(path.join(q3.dir, '.multi', 'out', 'flaky.md')) && fs.existsSync(path.join(q3.dir, '.multi', 'out', `flaky.fail-${round}.md`)));
    assert.ok(A.logs.some((l) => l.includes(`flaky verification FAIL (starting fix round ${round}/2)`)), 'the log names the round that starts');
  }
  assert.ok(!A.sends.some((s) => /review flaky/.test(s.title || '')), 'a failed check skips the reviewer');
  const nB = A.sends.length; out(q3, 'flaky'); A.m.settled(convs3[fconv], {});
  await until(() => flaky.status === 'needs-you', 'needs-you');
  assert.equal(todos.length, 0, 'no board task: the planner hears it'); assert.equal(asked(q3).length, 1); assert.match(asked(q3)[0].todo, /Project Verify/); assert.match(asked(q3)[0].text, /flaky .*STOPPED \(needs-you\)/); assert.ok(asked(q3)[0].block);
  assert.ok(A.logs.some((l) => l.includes('flaky verification FAIL (no fix rounds left -> needs-you)')));
  await A.m.tick(); assert.equal(A.sends.length, nB, 'needs-you stops: nothing sent'); assert.equal(q3.status, 'running', 'no integration without every PASS');

  // reviewer: no verdict file = FAIL; an old reviewer's late settle does not count; every review is a NEW conversation
  out(q3, 'api'); A.m.settled(convs3[api3.conv], {}); await until(() => api3.reviewConv, 'api reviewer 1');
  const rv1 = api3.reviewConv; A.m.settled(convs3[rv1], {});
  await until(() => api3.attempts === 1 && api3.status === 'running', 'api fix 1');
  assert.match(A.sends.at(-1).text, /reviewer gave no verdict/); assert.equal(A.sends.at(-1).conversationId, api3.conv);
  out(q3, 'api'); A.m.settled(convs3[api3.conv], {}); await until(() => api3.reviewConv, 'api reviewer 2');
  assert.notEqual(api3.reviewConv, rv1, 'a new reviewer conversation every time'); assert.ok(!A.sends.at(-1).conversationId);
  verdict(q3, api3, { verdict: 'FAIL', reasons: ['the /health route is missing'], evidence: [] });
  A.m.settled(convs3[rv1], {}); assert.equal(api3.status, 'review', 'an old reviewer settling again does not count');
  A.m.settled(convs3[api3.reviewConv], {}); await until(() => api3.attempts === 2 && api3.status === 'running', 'api fix 2');
  assert.match(A.sends.at(-1).text, /the \/health route is missing/);
  // the user's Retry on needs-you: fresh fix rounds, verification again (the out file is still there)
  assert.equal(flaky.beriTodo, undefined, 'no board task to keep');
  A.m.retry(q3.id, 'flaky'); assert.equal(flaky.attempts, 0); assert.equal(flaky.status, 'verifying');
  assert.deepEqual(closed, [], 'nothing to close');
  A.m.cancel(q3.id);

  // restart mid-verify: a new console instance on the saved state re-runs the running check, then reviews; a running reviewer is reattached, not redone
  const q4 = A.m.create({ name: 'Restart', brief: 'b' }); await A.m.tick();
  fs.writeFileSync(path.join(q4.dir, '.multi', 'plan.json'), JSON.stringify({ tasks: [{ id: 'slow', discipline: 'copy', brief: 'slow', check: js(`setTimeout(()=>process.exit(require('fs').existsSync('slow.txt')?0:1),300)`) }] }));
  A.m.settled(convs3[q4.planConv], {}); A.m.approve(q4.id); await A.m.tick();
  fs.writeFileSync(path.join(q4.dir, 'slow.txt'), 'x'); out(q4, 'slow'); A.m.settled(convs3[q4.tasks[0].conv], {}); await A.m.tick();
  assert.equal(q4.tasks[0].status, 'verifying');
  const st4 = JSON.parse(JSON.stringify({ multi: { [q4.id]: st3.multi[q4.id] } }));   // what state.json holds at the "crash"
  A.m.cancel(q4.id);   // the old instance is gone
  const B = mk(st4, vmap, 'w'), slow = st4.multi[q4.id].tasks[0];
  await B.m.tick(); await until(() => slow.reviewConv, 'review after restart');
  assert.equal(slow.status, 'review'); assert.equal(convs3[slow.reviewConv].seat, 'ops'); assert.match(B.sends.at(-1).text, /cold-eye/);
  const nR = B.sends.length, stC = JSON.parse(JSON.stringify(st4)), C = mk(stC, vmap, 'x');
  await C.m.tick(); assert.equal(C.sends.length, 0, 'a reviewer already running is not started again'); assert.equal(stC.multi[q4.id].tasks[0].status, 'review');
  verdict(q4, slow, { verdict: 'PASS', reasons: [], evidence: [] }); B.m.settled(convs3[slow.reviewConv], {});
  assert.equal(slow.status, 'done'); await B.m.tick(); assert.equal(st4.multi[q4.id].status, 'integrating'); assert.equal(B.sends.length, nR + 1);
  B.m.cancel(q4.id); C.m.cancel(q4.id);

  // no 'review' discipline in the map: the owner seat reviews, still in a new conversation
  const D = mk({}, { copy: 'info' }, 'y');
  const q5 = D.m.create({ name: 'Owner Review', brief: 'b' }); await D.m.tick();
  fs.writeFileSync(path.join(q5.dir, '.multi', 'plan.json'), JSON.stringify({ tasks: [{ id: 'one', discipline: 'copy', brief: 'x' }] }));
  D.m.settled(convs3[q5.planConv], {}); D.m.approve(q5.id); await D.m.tick();
  out(q5, 'one'); D.m.settled(convs3[q5.tasks[0].conv], {}); await until(() => q5.tasks[0].reviewConv, 'owner reviewer');
  assert.equal(convs3[q5.tasks[0].reviewConv].seat, owner); assert.notEqual(q5.tasks[0].reviewConv, q5.tasks[0].conv);
  D.m.cancel(q5.id);

  // a done task's conversation takes another turn and changes files : one board
  // task naming the dependents already started on the old version; a turn without file changes, or a second settle, adds none
  { const S = mk({}, vmap, 's');
    const qs = S.m.create({ name: 'Stale', brief: 'b' }); await S.m.tick();
    fs.writeFileSync(path.join(qs.dir, '.multi', 'plan.json'), JSON.stringify({ tasks: [{ id: 'ui', discipline: 'copy', brief: 'x' }, { id: 'qa', discipline: 'backend', brief: 'y', deps: ['ui'] }] }));
    S.m.settled(convs3[qs.planConv], {}); S.m.approve(qs.id); await S.m.tick();
    const [ui, qa] = qs.tasks;
    out(qs, 'ui'); S.m.settled(convs3[ui.conv], {}); await until(() => ui.reviewConv, 'ui reviewer');
    verdict(qs, ui, { verdict: 'PASS', reasons: [] }); S.m.settled(convs3[ui.reviewConv], {}); await until(() => qa.status === 'running', 'qa started');
    const n0 = asked(qs).length;
    S.m.settled(convs3[ui.conv], {}); assert.equal(asked(qs).length, n0, 'a turn that changed nothing: no warning');
    const f = path.join(qs.dir, 'app.js'); fs.writeFileSync(f, 'v2'); const t1 = new Date(ui.doneAt + 1); fs.utimesSync(f, t1, t1);   // after the PASS, before the warning
    fs.mkdirSync(path.join(qs.dir, 'node_modules'), { recursive: true }); fs.writeFileSync(path.join(qs.dir, 'node_modules', 'x.js'), '');
    S.m.settled(convs3[ui.conv], { turnAt: ui.doneAt + 2 }); assert.equal(asked(qs).length, n0, 'a file written before this turn began (a running dependent) is not this turn\'s change');
    S.m.settled(convs3[ui.conv], { turnAt: ui.doneAt }); assert.equal(asked(qs).length, n0 + 1); assert.match(asked(qs).at(-1).todo, /ui .*app\.js.*qa /s); assert.doesNotMatch(asked(qs).at(-1).todo, /node_modules/); assert.match(asked(qs).at(-1).text, /CHANGED after its PASS/);
    assert.equal(ui.status, 'done'); assert.equal(qa.status, 'running', 'nothing restarts by itself');
    S.m.settled(convs3[ui.conv], { turnAt: ui.doneAt }); assert.equal(asked(qs).length, n0 + 1, 'the same change warns once');
    const f2 = path.join(qs.dir, 'app2.js'); fs.writeFileSync(f2, 'v3'); const t2 = new Date(ui.staleWarnedAt + 1); fs.utimesSync(f2, t2, t2);
    S.m.settled(convs3[ui.conv], { turnAt: ui.staleWarnedAt }); assert.equal(asked(qs).length, n0 + 1, 'one warning per PASS: follow-up turns add none');
    S.m.cancel(qs.id); }

  // a gate (review/testing) FAILs: its findings go to the tasks it depends on (their own conversations), each fixes its own part; when all
  // have answered the gate re-checks in its own conversation; the owners' changes raise no changed-after-PASS warning
  { const G = mk({}, vmap, 'g');
    const qg = G.m.create({ name: 'Gate', brief: 'b' }); await G.m.tick();
    fs.writeFileSync(path.join(qg.dir, '.multi', 'plan.json'), JSON.stringify({ tasks: [{ id: 'fe', discipline: 'copy', brief: 'x' }, { id: 'be', discipline: 'backend', brief: 'y' }, { id: 'qa', discipline: 'review', brief: 'z', deps: ['fe', 'be'] }] }));
    G.m.settled(convs3[qg.planConv], {}); G.m.approve(qg.id); await G.m.tick();
    const [fe, be, qa] = qg.tasks;
    for (const k of [fe, be]) { out(qg, k.id); G.m.settled(convs3[k.conv], {}); await until(() => k.reviewConv, k.id + ' reviewer'); verdict(qg, k, { verdict: 'PASS', reasons: [] }); G.m.settled(convs3[k.reviewConv], {}); }
    await until(() => qa.status === 'running' && qa.conv, 'gate started');
    out(qg, 'qa'); G.m.settled(convs3[qa.conv], {}); await until(() => qa.reviewConv, 'gate reviewer');
    const n0 = asked(qg).length, s0 = G.sends.length;
    verdict(qg, qa, { verdict: 'FAIL', reasons: ['legal name in index.html (frontend)'] }); G.m.settled(convs3[qa.reviewConv], {});
    assert.equal(qa.status, 'running'); assert.deepEqual(qa.waitFix, ['fe', 'be']); assert.equal(qa.attempts, 1);
    await until(() => G.sends.length === s0 + 2, 'findings sent to both owners');
    const toFe = G.sends.find((x, i) => i >= s0 && x.conversationId === fe.conv);
    assert.ok(toFe && /legal name/.test(toFe.text) && /nothing of mine/.test(toFe.text) && /qa\.fail-1\.md/.test(toFe.text), 'owner gets the findings in its own conversation');
    assert.equal(fe.status, 'done', 'an owner stays done while it fixes');
    const f = path.join(qg.dir, 'index.html'); fs.writeFileSync(f, 'fixed'); const t1 = new Date(fe.doneAt + 1); fs.utimesSync(f, t1, t1);
    G.m.settled(convs3[fe.conv], { turnAt: fe.doneAt }); assert.equal(qa.status, 'running', 'waits for the last owner'); assert.deepEqual(qa.waitFix, ['be']);
    G.m.settled(convs3[be.conv], { error: 'boom' }); await until(() => G.sends.at(-1).conversationId === qa.conv, 'gate re-checks');
    assert.match(G.sends.at(-1).text, /have answered/); assert.equal(qa.status, 'running'); assert.equal(asked(qg).length, n0, 'requested fixes raise no warning');
    G.m.cancel(qg.id); }

  // The user writes in the plan conversation of a running project: the console adds a routing note; the planner's .multi/route.json goes into
  // each task's own conversation, a task not started yet gets it with its brief, an unknown task is skipped, the file is never re-delivered
  { const P = mk({}, vmap, 'p');
    const qp = P.m.create({ name: 'Route', brief: 'b' }); await P.m.tick();
    fs.writeFileSync(path.join(qp.dir, '.multi', 'plan.json'), JSON.stringify({ tasks: [{ id: 'a', discipline: 'copy', brief: 'x' }, { id: 'b', discipline: 'backend', brief: 'y', deps: ['a'] }] }));
    P.m.settled(convs3[qp.planConv], {});
    const planC = convs3[qp.planConv]; planC.multi = { pid: qp.id, task: 'plan' };
    assert.equal(P.m.routeNote(planC), '', 'no note before the plan is approved');
    P.m.approve(qp.id); await P.m.tick();
    const [a, b] = qp.tasks; assert.match(P.m.routeNote(planC), /route\.json/); assert.match(P.m.routeNote(planC), /a \(.*-> info, running/);
    const rf = path.join(qp.dir, '.multi', 'route.json'), s0 = P.sends.length;
    fs.writeFileSync(rf, JSON.stringify([{ task: 'a', text: 'make it blue' }, { task: 'b', text: 'use red' }, { task: 'zz', text: 'x' }]));
    P.m.settled(planC, {}); await until(() => P.sends.length === s0 + 2, 'routed to a');
    assert.equal(P.sends.at(-2).conversationId, a.conv); assert.match(P.sends.at(-2).text, /make it blue/);
    assert.equal(P.sends.at(-1).conversationId, qp.planConv); assert.match(P.sends.at(-1).text, /NOT carried out[\s\S]*zz/, 'the planner hears what was not delivered');
    assert.deepEqual(b.extra, ['use red']); assert.ok(!fs.existsSync(rf), 'route.json is moved aside');
    assert.ok(P.logs.some((l) => /skipped .*zz/.test(l)), 'unknown task logged');
    P.m.settled(planC, {}); assert.equal(P.sends.length, s0 + 2, 'not delivered twice');
    out(qp, 'a'); P.m.settled(convs3[a.conv], {}); await until(() => a.reviewConv, 'a reviewer'); verdict(qp, a, { verdict: 'PASS', reasons: [] }); P.m.settled(convs3[a.reviewConv], {});
    await until(() => b.conv, 'b starts'); assert.match(P.sends.at(-1).text, /The user added later[\s\S]*use red/); assert.ok(!b.extra);
    a.status = 'needs-you'; const s1 = P.sends.length; fs.writeFileSync(rf, JSON.stringify([{ task: 'a', text: 'later' }])); P.m.settled(planC, {});
    assert.equal(P.sends.length, s1 + 1, 'a stopped task restarts with the planner\'s text (no Retry for the user)'); assert.match(P.sends.at(-1).text, /later/); assert.equal(a.plannerRetries, 1);
    P.m.cancel(qp.id); fs.writeFileSync(rf, JSON.stringify([{ task: 'b', text: 'x' }])); P.m.settled(planC, {}); assert.ok(fs.existsSync(rf), 'a cancelled project routes nothing'); }

  // a task added to a ready/running/done project (done -> running, the integration runs again), Run again on a done task
  // (retry's reopen branch), and the planner doing both by itself in route.json ({action:'add'} / {action:'redo', text}); bad entries go back to it
  { const N = mk({}, vmap, 'n'), pass = async (q, t) => { out(q, t.id); N.m.settled(convs3[t.conv], {}); await until(() => t.reviewConv, t.id + ' reviewer'); verdict(q, t, { verdict: 'PASS', reasons: [] }); N.m.settled(convs3[t.reviewConv], {}); await until(() => t.status === 'done', t.id + ' done'); };
    const finish = async (q) => { await until(() => q.status === 'integrating' && q.integrateConv && q.integrateSent, 'integration sent'); fs.writeFileSync(path.join(q.dir, '.multi', 'out', '_integration.md'), 'ok'); N.m.settled(convs3[q.integrateConv], {}); assert.equal(q.status, 'done'); };
    const qn = N.m.create({ name: 'Add More', brief: 'b' }); await N.m.tick();
    assert.throws(() => N.m.addTask(qn.id, { title: 'x', discipline: 'copy', brief: 'x' }), /cannot be added now \(planning\)/);
    const pf = path.join(qn.dir, '.multi', 'plan.json'); fs.writeFileSync(pf, JSON.stringify({ tasks: [{ id: 'a', discipline: 'copy', brief: 'x' }] }));
    N.m.settled(convs3[qn.planConv], {}); assert.equal(qn.status, 'plan-ready');
    N.m.addTask(qn.id, { title: 'Second Part!', discipline: 'backend', brief: 'y', deps: ['a'] });   // plan-ready: into plan.json, so approve keeps it
    assert.deepEqual(JSON.parse(fs.readFileSync(pf, 'utf8')).tasks.map((t) => t.id), ['a', 'second-part']);
    N.m.approve(qn.id); await N.m.tick(); assert.deepEqual(qn.tasks.map((t) => t.id), ['a', 'second-part'], 'approve kept the added task');
    const [a, b] = qn.tasks; assert.equal(b.seat, 'dev'); assert.equal(b.status, 'pending'); assert.ok(!b.conv, 'waits for its dep');
    assert.throws(() => N.m.addTask(qn.id, { title: 'x', discipline: 'sales', brief: 'x' }), /unknown discipline/);
    assert.throws(() => N.m.addTask(qn.id, { id: 'a', title: 'x', discipline: 'copy', brief: 'x' }), /duplicate task id a/);
    assert.throws(() => N.m.addTask(qn.id, { title: 'x', discipline: 'copy', brief: 'x', deps: ['nope'] }), /unknown dependency nope/);
    assert.throws(() => N.m.addTask(qn.id, { title: 'x', discipline: 'copy', brief: ' ' }), /empty brief/);
    assert.equal(qn.tasks.length, 2, 'a rejected task is not added');
    const c = N.m.addTask(qn.id, { title: 'Second Part', discipline: 'copy', brief: 'z', check: 'true' }).tasks.at(-1);   // running: starts at once, derived id made unique
    assert.equal(c.id, 'second-part-2'); assert.equal(c.check, 'true'); await until(() => c.conv, 'added task starts'); assert.equal(c.status, 'running'); assert.equal(convs3[c.conv].seat, 'info');
    await pass(qn, a); await until(() => b.conv, 'b starts'); await pass(qn, b); await pass(qn, c); await finish(qn);
    const integ = () => N.sends.filter((x) => /INTEGRATION/.test(x.text)).length, i0 = integ(), ic0 = qn.integrateConv;
    // done project + add: running again, the integration is redone in a new conversation after the new task passes
    const d = N.m.addTask(qn.id, { title: 'Extra', discipline: 'backend', brief: 'more' }).tasks.at(-1);
    assert.equal(qn.status, 'running'); assert.equal(qn.integrateSent, false); assert.equal(qn.integrateConv, null);
    await until(() => d.conv, 'extra starts'); await pass(qn, d); await finish(qn);
    assert.equal(integ(), i0 + 1, 'integration ran again'); assert.notEqual(qn.integrateConv, ic0);
    // Run again (the UI button = retry on a done task): out file kept aside, fresh conversation on the same seat, project and integration reopen
    const a1 = a.conv; N.m.retry(qn.id, 'a'); assert.equal(qn.status, 'running'); assert.equal(qn.integrateConv, null);
    await until(() => a.conv && a.conv !== a1, 'a in a fresh conversation'); assert.equal(a.status, 'running'); assert.ok(a.prevConvs.includes(a1));
    assert.ok(fs.readdirSync(path.join(qn.dir, '.multi', 'out')).some((x) => /^a\.prev-\d+\.md$/.test(x)), 'old note kept aside'); assert.match(N.sends.at(-1).text, /YOUR TASK: a:/);
    await pass(qn, a); await finish(qn);
    // the planner does it: routeNote is given for a DONE project and names both actions; add + redo with text + plain text; bad entries reported
    const planC = convs3[qn.planConv]; planC.multi = { pid: qn.id, task: 'plan' };
    assert.match(N.m.routeNote(planC), /is done/); assert.match(N.m.routeNote(planC), /"action":"add"/); assert.match(N.m.routeNote(planC), /"action":"redo"/);
    const s0 = N.sends.length, b1 = b.conv;
    fs.writeFileSync(path.join(qn.dir, '.multi', 'route.json'), JSON.stringify([
      { action: 'add', task: { title: 'Route Added', discipline: 'copy', brief: 'r', deps: ['a'] } }, { action: 'redo', task: 'second-part', text: 'make it louder' },
      { action: 'redo', task: 'zz' }, { action: 'add', task: { title: 'bad', discipline: 'sales', brief: 'x' } }, { task: 'a', text: 'hello a' }]));
    N.m.settled(planC, {}); assert.equal(qn.status, 'running');
    const ra = qn.tasks.find((t) => t.id === 'route-added'); assert.ok(ra, 'route add created the task'); assert.deepEqual(ra.deps, ['a']);
    await until(() => ra.conv && b.conv && b.conv !== b1, 'added + redone tasks start');
    const toB = N.sends.slice(s0).find((x) => x.text.includes('YOUR TASK: second-part:')); assert.ok(toB && !toB.conversationId, 'redo = fresh conversation');
    assert.match(toB.text, /The user added later[\s\S]*make it louder/, 'redo text rides along'); assert.ok(!b.extra);
    assert.ok(N.sends.slice(s0).some((x) => x.conversationId === a.conv && /hello a/.test(x.text)), 'plain {task,text} still delivered');
    const back = N.sends.slice(s0).find((x) => x.conversationId === qn.planConv); assert.ok(back, 'errors go back to the planner');
    assert.match(back.text, /redo "zz": unknown task/); assert.match(back.text, /unknown discipline "sales"/); assert.ok(!qn.tasks.some((t) => t.id === 'bad'));
    fs.writeFileSync(path.join(qn.dir, '.multi', 'route.json'), JSON.stringify([{ action: 'redo', task: 'route-added' }])); const s1 = N.sends.length; N.m.settled(planC, {});
    assert.match(N.sends.at(-1).text, /task is running, only a done task is redone/); assert.equal(N.sends.length, s1 + 1);
    N.m.cancel(qn.id); }

  // a reviewer that never settles (host lost): Retry on 'review' sends a fresh reviewer, no fix round; the replaced reviewer's late verdict does not count
  const E = mk({}, vmap, 'z');
  const q6 = E.m.create({ name: 'Lost Reviewer', brief: 'b' }); await E.m.tick();
  fs.writeFileSync(path.join(q6.dir, '.multi', 'plan.json'), JSON.stringify({ tasks: [{ id: 'lost', discipline: 'copy', brief: 'x' }, { id: 'busy', discipline: 'backend', brief: 'y' }] }));
  E.m.settled(convs3[q6.planConv], {}); E.m.approve(q6.id); await E.m.tick();
  const [lost, busy] = q6.tasks;
  out(q6, 'lost'); E.m.settled(convs3[lost.conv], {}); await until(() => lost.reviewConv, 'lost reviewer');
  const lr1 = lost.reviewConv, lk1 = lost.reviewKey, nL = E.sends.length;
  E.busy = new Set([lr1]); assert.throws(() => E.m.retry(q6.id, 'lost'), /reviewer is still working/, 'Retry while the reviewer works starts no second one');
  assert.equal(lost.reviewConv, lr1); assert.equal(E.sends.length, nL); E.busy.clear();
  E.m.retry(q6.id, 'lost'); await until(() => lost.reviewConv && lost.reviewConv !== lr1, 'fresh reviewer after Retry');
  assert.equal(lost.status, 'review'); assert.ok(!lost.attempts, 'Retry on review is not a fix round');
  assert.equal(E.sends.length, nL + 1); assert.ok(!E.sends.at(-1).conversationId, 'a NEW reviewer conversation');
  assert.notEqual(lost.reviewKey, lk1); assert.match(E.sends.at(-1).text, new RegExp(`lost\\.${lost.reviewKey}\\.json`));
  fs.writeFileSync(reviewFile(q6.dir, 'lost', lk1), JSON.stringify({ verdict: 'PASS' }));   // the replaced reviewer writes late, into its own file
  E.m.settled(convs3[lr1], {}); assert.equal(lost.status, 'review', 'the replaced reviewer\'s settle does not count');
  E.m.settled(convs3[lost.reviewConv], {}); await until(() => lost.attempts === 1 && lost.status === 'running', 'stale verdict ignored');
  assert.match(E.sends.at(-1).text, /reviewer gave no verdict/, 'a clean reviewer turn without its own verdict is still a FAIL');

  // a reviewer that could not run (API error / a question): new reviewer, no fix round, nothing to the author; the 3rd such -> needs-you + board task
  out(q6, 'busy'); E.m.settled(convs3[busy.conv], {}); await until(() => busy.reviewConv, 'busy reviewer 1');
  const authorSends = () => E.sends.filter((s) => s.conversationId === busy.conv).length, a0 = authorSends();
  for (const [i, o] of [[1, { error: 'API Error: 529 overloaded' }], [2, { needsAnswer: true }]]) {
    const rv = busy.reviewConv; E.m.settled(convs3[rv], o);
    await until(() => busy.reviewConv && busy.reviewConv !== rv, 'new reviewer ' + i);
    assert.equal(busy.status, 'review'); assert.equal(busy.reviewTries, i); assert.ok(!busy.attempts, 'a reviewer that could not run is not a fix round');
  }
  assert.equal(authorSends(), a0, 'the author gets no pointless fix');
  const tn0 = asked(q6).length; E.m.settled(convs3[busy.reviewConv], { error: 'quota: gave up' });
  assert.equal(busy.status, 'needs-you'); assert.match(busy.error, /reviewer could not run/); assert.ok(!busy.attempts);
  assert.equal(asked(q6).length, tn0 + 1); assert.match(asked(q6).at(-1).todo, /reviewer could not run/); assert.match(asked(q6).at(-1).text, /busy .*reviewer could not run/); assert.equal(todos.length, 0, 'never a board task while there is a planner');
  E.m.cancel(q6.id);

  // ONE task that is no longer relevant is SKIPPED (not the project): dependents start, the integration runs with all the
  // others done and is told why; a late settle of its conversation or reviewer changes nothing; its board task closes; Run again / redo reopen it
  { const K = mk({}, vmap, 'k');
    const qk = K.m.create({ name: 'Skip One', brief: 'b' }); await K.m.tick();
    fs.writeFileSync(path.join(qk.dir, '.multi', 'plan.json'), JSON.stringify({ tasks: [{ id: 'a', discipline: 'copy', brief: 'x' }, { id: 'dns', discipline: 'backend', brief: 'y' }, { id: 'after', discipline: 'copy', brief: 'z', deps: ['dns'] }, { id: 'rev', discipline: 'copy', brief: 'r' }, { id: 'stop', discipline: 'backend', brief: 's' }] }));
    K.m.settled(convs3[qk.planConv], {}); K.m.approve(qk.id); await K.m.tick();
    const [a, dns, after, rev, stop] = qk.tasks;
    assert.equal(dns.status, 'running'); assert.ok(!after.conv, 'after waits for dns');
    assert.throws(() => K.m.skip(qk.id, 'zz'), /unknown task/);
    K.m.skip(qk.id, 'dns', 'the chosen design made it redundant'); assert.equal(dns.status, 'skipped'); assert.equal(dns.skipWhy, 'the chosen design made it redundant'); assert.ok(dns.skippedAt);
    await until(() => after.conv, 'a skipped dep counts as finished');
    const toAfter = K.sends.find((x) => /YOUR TASK: after:/.test(x.text)).text;
    assert.match(toAfter, /Skipped tasks[\s\S]*dns \(dns\): the chosen design made it redundant/); assert.ok(!/out\/dns\.md/.test(toAfter), 'no input expected from a skipped task');
    out(qk, 'dns'); K.m.settled(convs3[dns.conv], {}); K.m.settled(convs3[dns.conv], { error: 'boom' }); assert.equal(dns.status, 'skipped', 'its late turn changes nothing');
    assert.throws(() => K.m.skip(qk.id, 'dns'), /task is skipped/);
    // skipped while its reviewer works: the reviewer's late PASS does not make it done
    out(qk, 'rev'); K.m.settled(convs3[rev.conv], {}); await until(() => rev.reviewConv, 'rev reviewer');
    const rr = rev.reviewConv; verdict(qk, rev, { verdict: 'PASS' }); K.m.skip(qk.id, 'rev', ''); assert.equal(rev.reviewConv, null);
    K.m.settled(convs3[rr], {}); assert.equal(rev.status, 'skipped', 'a late reviewer settle changes nothing'); assert.equal(rev.skipWhy, '');
    // needs-you with a board task (no planner -> the old board path): skipping it closes the board task
    const pc = qk.planConv; qk.planConv = null;
    out(qk, 'stop'); K.m.settled(convs3[stop.conv], {}); await until(() => stop.reviewConv, 'stop reviewer');
    for (let i = 0; i <= 2; i++) { const rv = stop.reviewConv; K.m.settled(convs3[rv], { error: 'overloaded' }); if (i < 2) await until(() => stop.reviewConv && stop.reviewConv !== rv, 'stop reviewer ' + i); }
    assert.equal(stop.status, 'needs-you'); const sid = stop.beriTodo; assert.ok(sid);
    K.m.skip(qk.id, 'stop', 'DNS can never pass'); assert.ok(closed.includes(sid), 'its board task closed'); assert.equal(stop.beriTodo, undefined);
    qk.planConv = pc;
    for (const t of [a, after]) { out(qk, t.id); K.m.settled(convs3[t.conv], {}); await until(() => t.reviewConv, t.id + ' reviewer'); verdict(qk, t, { verdict: 'PASS' }); K.m.settled(convs3[t.reviewConv], {}); }
    await until(() => qk.status === 'integrating' && qk.integrateSent, 'all others done + skipped -> integration');
    const integ = K.sends.findLast((x) => /INTEGRATION/.test(x.text)).text; assert.match(integ, /dns \(dns\): the chosen design[\s\S]*stop \(stop\): DNS can never pass/, 'the integration knows what was skipped and why');
    fs.writeFileSync(path.join(qk.dir, '.multi', 'out', '_integration.md'), 'ok'); K.m.settled(convs3[qk.integrateConv], {}); assert.equal(qk.status, 'done');
    // Run again on a skipped task: reopened like a done one, fresh conversation, the project runs again
    const d1 = dns.conv; K.m.retry(qk.id, 'dns'); assert.equal(qk.status, 'running'); assert.equal(dns.skipWhy, undefined);
    await until(() => dns.conv && dns.conv !== d1 && dns.status === 'running', 'skipped task reopens in a fresh conversation');
    // the planner: {"action":"skip"} closes a task; a done / unknown task and text for a skipped task go back to it
    const planC = convs3[qk.planConv]; planC.multi = { pid: qk.id, task: 'plan' };
    assert.match(K.m.routeNote(planC), /"action":"skip"/);
    const s0 = K.sends.length;
    fs.writeFileSync(path.join(qk.dir, '.multi', 'route.json'), JSON.stringify([{ action: 'skip', task: 'dns', why: 'superseded again' }, { action: 'skip', task: 'a' }, { action: 'skip', task: 'zz' }, { task: 'rev', text: 'hi' }]));
    K.m.settled(planC, {}); assert.equal(dns.status, 'skipped'); assert.equal(dns.skipWhy, 'superseded again');
    const back = K.sends.slice(s0).find((x) => x.conversationId === qk.planConv); assert.ok(back, 'errors go back to the planner');
    assert.match(back.text, /skip "a": task is done/); assert.match(back.text, /skip "zz": unknown task/); assert.match(back.text, /rev: it is skipped/);
    await until(() => qk.status === 'integrating', 'skip via route.json lets the project integrate again');
    fs.writeFileSync(path.join(qk.dir, '.multi', 'route.json'), JSON.stringify([{ action: 'redo', task: 'rev' }])); K.m.settled(planC, {});
    assert.equal(qk.status, 'running'); assert.notEqual(rev.status, 'skipped', 'redo reopens a skipped task');
    K.m.cancel(qk.id); }
  // skipped while its dispatch send is still in flight: the send's late callback must not set it back to running (gap of 8a38925)
  { const H = mk({}, vmap, 'h'); let release, inFlight = false; const gate = new Promise((r) => (release = r));
    const qh = H.m.create({ name: 'Skip In Flight', brief: 'b' }); await H.m.tick();
    fs.writeFileSync(path.join(qh.dir, '.multi', 'plan.json'), JSON.stringify({ tasks: [{ id: 'slow', discipline: 'copy', brief: 'x' }, { id: 'b', discipline: 'backend', brief: 'y' }] }));
    H.m.settled(convs3[qh.planConv], {});
    H.hold = (b) => { if (b.multi?.task === 'slow') { inFlight = true; return gate; } };
    H.m.approve(qh.id); await until(() => inFlight, 'the send of slow is in flight');
    const slow = qh.tasks[0]; H.m.skip(qh.id, 'slow', 'not needed'); release(); await H.m.tick();
    assert.equal(slow.status, 'skipped', 'a late send callback keeps a skipped task skipped'); assert.ok(slow.conv, 'its conversation is still recorded (Run again continues there)');
    H.m.cancel(qh.id); }

  if (process.platform !== 'win32') {
    // the check's exit decides even when it leaves a child behind (`sleep 30 &` keeps the pipes open); that child is killed with its group.
    // A check left running by an earlier console instance (its pid file) is killed before the check starts again.
    const F = mk({}, vmap, 'u'), alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    const q7 = F.m.create({ name: 'Background Check', brief: 'b' }); await F.m.tick();
    fs.writeFileSync(path.join(q7.dir, '.multi', 'plan.json'), JSON.stringify({ tasks: [{ id: 'bg', discipline: 'copy', brief: 'x', check: 'sleep 30 & echo $! > bg.pid' }, { id: 'old', discipline: 'backend', brief: 'y', check: js('process.exit(0)') }, { id: 'stale', discipline: 'backend', brief: 'z', check: js('process.exit(0)') }] }));
    F.m.settled(convs3[q7.planConv], {}); F.m.approve(q7.id); await F.m.tick();
    const [bg, old, stale] = q7.tasks, t1 = Date.now();
    out(q7, 'bg'); F.m.settled(convs3[bg.conv], {}); await until(() => bg.reviewConv, 'bg check passes', 5000);
    assert.ok(Date.now() - t1 < 5000, 'a background child does not hold the check');
    const bgPid = Number(fs.readFileSync(path.join(q7.dir, 'bg.pid'), 'utf8')); await until(() => !alive(bgPid), 'background sleep killed', 3000);
    assert.ok(!fs.existsSync(path.join(q7.dir, '.multi', 'check-bg.pid')), 'pid file removed when the check is done');
    if (fs.existsSync('/proc/self/stat')) {   // the pid file's start time comes from /proc (Linux); macOS has none, so a leftover is never matched there
    const left = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' }), leftExit = new Promise((r) => left.on('exit', (c, s) => r(s)));
    const st = (pid) => fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').pop().split(' ')[19];
    // A pid file whose start time does not match (the pid was reused after a crash) must NOT kill that group.
    const other = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
    fs.writeFileSync(path.join(q7.dir, '.multi', 'check-stale.pid'), other.pid + ' 1');
    out(q7, 'stale'); F.m.settled(convs3[stale.conv], {}); await until(() => stale.reviewConv, 'stale check');
    assert.ok(alive(other.pid), 'a reused pid with another start time is left alone'); other.kill('SIGKILL');
    // A real leftover (pid + matching start time) is killed before the check starts.
    fs.writeFileSync(path.join(q7.dir, '.multi', 'check-old.pid'), left.pid + ' ' + st(left.pid));
    out(q7, 'old'); F.m.settled(convs3[old.conv], {}); await until(() => old.reviewConv, 'old check');
    assert.equal(await leftExit, 'SIGKILL', 'the leftover check group was killed first');
    }
    F.m.cancel(q7.id);
  }
}
// ---- task/reviewer/integration conversations run in the background; the engine's events go to the PLANNER as one message ----
{
  let clock = T0; const cv = {}, sent = [], todos = [], tpids = [], closed = [], busy = new Set(); let k = 0;
  const B = createMulti({ state: {}, save: () => {}, broadcast: () => {}, deps: {
    map: { copy: 'info', backend: 'dev', review: 'ops' }, owner, seats: SEATS, root, now: () => clock, windows: () => undefined, log: () => {}, working: (id) => busy.has(id),
    todo: (w, pid) => { todos.push(w); tpids.push(pid); return 'td' + todos.length; }, todoClose: (id) => closed.push(id), notify: () => {},
    board: (pid) => pid === q?.id ? [{ id: 'e624ae', what: 'Stale review  of task a\n' + 'x'.repeat(200) }] : [],
    send: async (b) => { if (b.conversationId && !cv[b.conversationId]) throw new Error('unknown conversation'); const c = b.conversationId ? cv[b.conversationId] : (cv['b' + ++k] = { id: 'b' + k, seat: b.seat }); sent.push(b); return c; } } });
  let q; q = B.create({ name: 'Bg', brief: 'b' }); await B.tick();
  assert.deepEqual(sent[0].multi, { pid: q.id, task: 'plan' }, 'a new conversation knows its project before its first spawn (SEAT_MULTI env)');
  fs.writeFileSync(path.join(q.dir, '.multi', 'plan.json'), JSON.stringify({ tasks: [{ id: 'a', discipline: 'copy', brief: 'x' }, { id: 'b', discipline: 'backend', brief: 'y' }] }));
  B.settled(cv[q.planConv], {}); B.approve(q.id); await B.tick();
  const [ta, tb] = q.tasks, toPlanner = () => sent.filter((x) => x.conversationId === q.planConv);
  // which conversations are background: every one the engine made, except the plan conversation; none while the project has no planner
  const projects = { [q.id]: q };
  assert.ok(isBg(cv[ta.conv], projects), 'task conversation = background'); assert.ok(!isBg(cv[q.planConv], projects), 'the plan conversation is the user\'s');
  assert.ok(isBg({ multi: { pid: q.id, task: 'review:a' } }, projects) && isBg({ multi: { pid: q.id, task: 'integrate' } }, projects), 'reviewer + integration = background');
  assert.ok(!isBg({ multi: { pid: q.id, task: 'a' } }, { [q.id]: { ...q, planConv: null } }), 'no planner: the old alerts stay'); assert.ok(!isBg({ id: 'x' }, projects));
  // a task asks a question: a blocking event, debounced BLOCK_MS, then ONE message into the plan conversation; never a board task
  B.settled(cv[ta.conv], { needsAnswer: true, text: 'Which colour should the logo be?' }); assert.equal(ta.status, 'needs-answer');
  await B.tick(); assert.equal(toPlanner().length, 0, 'debounced');
  clock += BLOCK_MS; await B.tick(); await new Promise((r) => setImmediate(r));
  assert.equal(toPlanner().length, 1); assert.equal(todos.length, 0, 'the planner, not the board');
  const msg = toPlanner()[0].text; assert.match(msg, /a \(a\) is NEEDS-ANSWER[\s\S]*Which colour should the logo be\?/); assert.match(msg, /ONLY what needs the user/); assert.match(msg, /route\.json/);
  assert.match(msg, /open board tasks of this project: e624ae "Stale review of task a x{57}"\n/, 'the planner gets the ids it may close'); assert.match(msg, /close them yourself with node "\$SEAT_TODO_CLI" done\|dismiss <id>/); assert.match(B.routeNote(cv[q.planConv]), /never ask the user to tick them/);
  assert.equal(q.events.length, 0); await B.tick(); assert.equal(toPlanner().length, 1, 'sent once');
  // the planner answers through route.json: the waiting task runs again in its own conversation with the answer
  const ac = ta.conv; fs.writeFileSync(path.join(q.dir, '.multi', 'route.json'), JSON.stringify([{ task: 'a', text: 'blue' }]));
  B.settled(cv[q.planConv], {}); await B.tick();
  assert.equal(ta.status, 'running'); assert.equal(sent.at(-1).conversationId, ac); assert.match(sent.at(-1).text, /The user added later[\s\S]*blue/);
  // routine events (a PASS, a fix round) wait up to ROUTINE_MS ...
  fs.writeFileSync(path.join(q.dir, '.multi', 'out', 'a.md'), 'done'); B.settled(cv[ta.conv], {}); await B.tick();
  fs.writeFileSync(reviewFile(q.dir, 'a', ta.reviewKey), JSON.stringify({ verdict: 'PASS' })); B.settled(cv[ta.reviewConv], {}); assert.equal(ta.status, 'done');
  clock += BLOCK_MS; await B.tick(); assert.equal(toPlanner().length, 1, 'a routine event alone does not wake the planner');
  clock += ROUTINE_MS; await B.tick(); await new Promise((r) => setImmediate(r)); assert.equal(toPlanner().length, 2); assert.match(toPlanner()[1].text, /a \(a\) PASSED/);
  // ... or ride along with the next blocking flush; while the planner works nothing is sent, it goes out on its settle
  B.settled(cv[tb.conv], { error: 'API Error: 500' }); assert.equal(tb.status, 'error');
  busy.add(q.planConv); clock += BLOCK_MS; await B.tick(); assert.equal(toPlanner().length, 2, 'queued while the planner works');
  busy.delete(q.planConv); B.settled(cv[q.planConv], {}); await new Promise((r) => setImmediate(r));
  assert.equal(toPlanner().length, 3, 'sent on the planner\'s settle'); assert.match(toPlanner()[2].text, /b \(b\) is ERROR: API Error: 500/);
  // a STOPPED (needs-you) task: the planner restarts it itself (the user never presses Retry), at most PLANNER_RETRIES times
  const routeB = async (text) => { tb.status = 'needs-you'; fs.writeFileSync(path.join(q.dir, '.multi', 'route.json'), JSON.stringify([{ task: 'b', text }])); B.settled(cv[q.planConv], {}); await B.tick(); };
  for (let i = 1; i <= PLANNER_RETRIES; i++) { await routeB('fix ' + i); assert.notEqual(tb.status, 'needs-you', 'planner restart ' + i); assert.equal(tb.plannerRetries, i); }
  const np = toPlanner().length; await routeB('fix again'); assert.equal(tb.status, 'needs-you', 'over the cap: stays for the user');
  assert.match(toPlanner().at(-1)?.text || '', /now ask the user/); assert.ok(toPlanner().length > np);
  // the plan conversation was deleted: the old path (board task kept on the task, Retry closes it) for what was queued and what comes later
  const tbConv = tb.conv; B.retry(q.id, 'b'); await B.tick(); fs.writeFileSync(path.join(q.dir, '.multi', 'out', 'b.md'), 'done'); B.settled(cv[tbConv], {}); await B.tick();
  for (let i = 0; i < 3; i++) { const rv = tb.reviewConv; B.settled(cv[rv], { error: 'overloaded' }); await B.tick(); }
  assert.equal(tb.status, 'needs-you'); assert.equal(todos.length, 0);
  delete cv[q.planConv]; clock += BLOCK_MS; await B.tick(); await new Promise((r) => setImmediate(r));
  assert.equal(q.planConv, null); assert.equal(todos.length, 1); assert.match(todos[0], /reviewer could not run/); assert.equal(tb.beriTodo, 'td1'); assert.deepEqual(tpids, [q.id], 'a console-added board task carries the project id');
  B.retry(q.id, 'b'); assert.deepEqual(closed, ['td1'], 'Retry still closes the fallback board task');
  B.cancel(q.id);
}
// ---- conversations a seat already sent work to are ADOPTED into a project: tasks carrying their conversation, nothing dispatched ----
{
  const cv = {}, sent = [], busy = new Set(); let k = 0;
  const A = createMulti({ state: {}, save: () => {}, broadcast: () => {}, deps: {
    map: { copy: 'info', backend: 'dev', review: 'ops' }, owner: 'ops', seats: SEATS, root, now: () => T0, windows: () => undefined, log: () => {}, working: (id) => busy.has(id), notify: () => {},
    send: async (b) => { const c = b.conversationId ? cv[b.conversationId] : (cv['a' + ++k] = { id: 'a' + k, seat: b.seat }); sent.push(b); return c; } } });
  const ext = (id, seat, title) => (cv[id] = { id, seat, title });   // a conversation outside any project
  const soon = async (cond) => { for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 10)); assert.ok(cond(), String(cond)); };
  assert.match(planPrompt({ name: 'P', dir: root, brief: 'b', adopted: [{ id: 'x', title: 'X', discipline: 'copy' }] }, { copy: 'info' }), /ALREADY RUNNING[^\n]*x \(X, copy\)[^\n]*Keep these ids/, 'a planner not sent yet is told in its prompt');
  // running project: tasks with their conversations, no dispatch; working stays running, idle settles at once (no out file -> stuck, the planner hears it)
  const q = A.create({ name: 'Adopt', brief: 'b' }); await A.tick();
  fs.writeFileSync(path.join(q.dir, '.multi', 'plan.json'), JSON.stringify({ tasks: [{ id: 'a', discipline: 'copy', brief: 'x' }] }));
  A.settled(cv[q.planConv], {}); A.approve(q.id); await A.tick();
  ext('w1', 'dev', 'Build the API  now'); ext('i1', 'info', 'בניית אתר'); ext('s1', 'studio', 'Odd seat'); busy.add('w1');
  const n0 = sent.length, r = A.adopt(q.id, [{ c: cv.w1, text: 'build /health' }, { c: cv.i1, text: '' }, { c: cv.s1, text: '' }]); await A.tick();
  assert.deepEqual(r, [{ conv: 'w1', task: 'build-the-api-now' }, { conv: 'i1', task: 'conv-i1' }, { conv: 's1', task: 'odd-seat' }]);
  const [w, i, s] = r.map((x) => q.tasks.find((t) => t.id === x.task));
  assert.equal(sent.length, n0, 'adopting dispatched nothing');
  assert.deepEqual([w.conv, w.status, w.seat, w.discipline], ['w1', 'running', 'dev', 'backend']); assert.match(w.brief, /^Adopted [\s\S]*build \/health/); assert.equal(w.title, 'Build the API now');
  assert.deepEqual(cv.w1.multi, { pid: q.id, task: 'build-the-api-now' });
  assert.deepEqual([i.conv, i.status, i.discipline], ['i1', 'stuck', 'copy'], 'idle = its turn just ended');
  assert.deepEqual([s.seat, s.discipline], ['studio', 'copy'], 'no discipline on its seat: the first non-gate one, its seat kept');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(q.dir, '.multi', 'plan.json'), 'utf8')).tasks.map((t) => t.id), ['a', 'build-the-api-now', 'conv-i1', 'odd-seat']);
  assert.ok(q.events.some((e) => /ADOPTED[^\n]*build-the-api-now/.test(e.text)), 'the planner is told');
  busy.delete('w1'); A.settled(cv.w1, {}); assert.equal(w.status, 'stuck', 'its turn ends like any task\'s');
  // an idle one whose out file exists goes the normal verify path: a reviewer in a new conversation
  ext('o1', 'info', 'Done work'); fs.writeFileSync(path.join(q.dir, '.multi', 'out', 'done-work.md'), 'done');
  const n1 = sent.length; A.adopt(q.id, [{ c: cv.o1, text: '' }]); const o = q.tasks.find((t) => t.id === 'done-work');
  await soon(() => o.reviewConv); assert.equal(sent.length, n1 + 1); assert.ok(!sent.at(-1).conversationId && /review Done work/.test(sent.at(-1).title));
  // refusals: already in a project, the project's own planner, an unknown or finished project
  assert.match(A.adopt(q.id, [{ c: cv.w1, text: '' }])[0].error, /already in project/);
  assert.match(A.adopt(q.id, [{ c: cv[q.planConv], text: '' }])[0].error, /own planner/);
  assert.throws(() => A.adopt('nope', []), /unknown project/);
  A.cancel(q.id); ext('c1', 'dev', 'Late'); assert.throws(() => A.adopt(q.id, [{ c: cv.c1, text: '' }]), /project is cancelled/); assert.ok(!cv.c1.multi);
  // before approval: kept on p.adopted, an early settle does not crash, approve keeps their conversations (one the planner dropped is still followed)
  const q2 = A.create({ name: 'Adopt Early', brief: 'b' }); await A.tick();
  ext('e1', 'dev', 'Early API'); ext('e2', 'info', 'Early copy'); busy.add('e1');
  A.adopt(q2.id, [{ c: cv.e1, text: 'api' }, { c: cv.e2, text: '' }]);
  assert.equal(q2.tasks.length, 0); assert.deepEqual(q2.adopted.map((t) => [t.id, t.conv, t.status]), [['early-api', 'e1', 'running'], ['early-copy', 'e2', 'stuck']]);
  assert.ok(q2.events.some((e) => /ADOPTED[^\n]*Keep these task ids/.test(e.text) && e.block), 'the planner must keep their ids');
  busy.delete('e1'); A.settled(cv.e1, {}); assert.equal(q2.adopted[0].status, 'stuck');
  fs.writeFileSync(path.join(q2.dir, '.multi', 'plan.json'), JSON.stringify({ tasks: [{ id: 'early-api', discipline: 'backend', brief: 'the API' }, { id: 'ui', discipline: 'copy', brief: 'y', deps: ['early-api'] }] }));
  A.settled(cv[q2.planConv], {}); assert.equal(q2.status, 'plan-ready');
  const n2 = sent.length; A.approve(q2.id); await A.tick();
  const ea = q2.tasks.find((t) => t.id === 'early-api'), ec = q2.tasks.find((t) => t.id === 'early-copy'), ui = q2.tasks.find((t) => t.id === 'ui');
  assert.deepEqual([ea.conv, ea.status, ea.brief], ['e1', 'stuck', 'the API'], 'approve kept its conversation and state, the plan\'s brief');
  assert.ok(ec && ec.conv === 'e2' && ec.status === 'stuck', 'left out of plan.json, still followed'); assert.equal(ui.status, 'pending');
  assert.equal(sent.length, n2, 'approve dispatched nothing for adopted tasks'); assert.equal(q2.adopted, undefined);
  A.cancel(q2.id);
}
fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(path.dirname(discFile), { recursive: true, force: true });
console.log('test-multi: all passed');
