// Multi-sided projects: one brief -> a planner turn on the owner seat writes PLAN.md + .multi/plan.json -> the user approves -> each task runs
// as its own conversation on the seat FIXED for its discipline (disciplines.json) -> dependent tasks start when their inputs are done ->
// the owner seat runs a final integration turn. Shared state: <project>/.multi/tasks.json (written by the console only) and
// <project>/.multi/out/<task>.md (written by each seat when its task is done).
// Verify loop (2026-12-03): an out file makes the task 'verifying', not done: its plan "check" command runs (step A), then a reviewer in a
// NEW conversation on the 'review' discipline's seat writes .multi/review/<task>.<key>.json (step B). Only PASS = 'done' (dependents and the
// integration wait for done). FAIL -> the reasons go into the task's own conversation (MAX_FIXES rounds), then 'needs-you' + a message to the planner (isBg).
// HARD RULE (each seat is its own account with its own usage limit): the seat of a task is disciplines[task.discipline], nothing else. A seat at its usage limit makes its tasks WAIT
// for the reset; there is no code path that picks another seat. test-multi.mjs proves it.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { withUnknown } from './journal.mjs';

export const MARGIN_MS = 2 * 60e3;   // start this long after the reset (as quotawait.mjs)
const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

export function loadDisciplines(file, seats) {
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  const map = j.disciplines || {};
  for (const [d, s] of Object.entries(map)) if (!Object.hasOwn(seats, s)) throw new Error(`disciplines.json: ${d} -> unknown seat ${s}`);
  if (!Object.hasOwn(seats, j.owner)) throw new Error('disciplines.json: unknown owner seat ' + j.owner);
  return { map, owner: j.owner };
}

// The ONLY way a task gets a seat.
export function seatFor(map, discipline) {
  if (!Object.hasOwn(map, discipline)) throw new Error('unknown discipline: ' + discipline);
  return map[discipline];
}

// Epoch ms until which the seat is at a usage limit (a window at >= 99 % that has not reset yet), else 0.
// Up to `max` project files (relative) modified after `since` (ms); VCS, dependencies, build/test output and the console's own .multi are not the work.
const SKIP_DIRS = new Set(['.git', 'node_modules', '.multi', '.venv', 'venv', '__pycache__', 'dist', 'build', '.next', 'target', 'coverage', 'test-results', 'playwright-report', '.cache']);
export function newerFiles(dir, since, max = 5) {
  const out = [], stack = ['']; let seen = 0;
  while (stack.length && out.length < max && seen < 20000) {
    const rel = stack.pop(); let ents; try { ents = fs.readdirSync(path.join(dir, rel), { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      if (++seen > 20000 || out.length >= max) break;
      const r = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) stack.push(r); }
      else if (e.isFile()) { try { if (fs.statSync(path.join(dir, r)).mtimeMs > since) out.push(r); } catch { /* gone meanwhile */ } }
    }
  }
  return out;
}

export function blockedUntil(windows, now = Date.now()) {
  const full = Object.values(windows || {}).filter((w) => typeof w?.resetsAt === 'number' && w.resetsAt * 1000 > now && (w.utilization ?? 0) >= 0.99);
  return full.length ? Math.max(...full.map((w) => w.resetsAt * 1000)) + MARGIN_MS : 0;
}

// plan.json -> tasks. Any "seat" the planner wrote is ignored: the seat comes from the discipline map.
// models: { seat: [{ id, name }] } -- a task's "model" is kept only when its own seat offers it (else the seat's default).
export function validatePlan(raw, map, models = {}) {
  const list = Array.isArray(raw) ? raw : raw?.tasks;
  if (!Array.isArray(list) || !list.length) throw new Error('plan has no tasks');
  const ids = new Set();
  const tasks = list.map((t, i) => {
    const id = String(t?.id || ''); if (!ID_RE.test(id)) throw new Error(`task ${i + 1}: bad id "${id}" (a-z, 0-9, -)`);
    if (ids.has(id)) throw new Error('duplicate task id ' + id); ids.add(id);
    const discipline = String(t.discipline || '').toLowerCase();
    if (!Object.hasOwn(map, discipline)) throw new Error(`task ${id}: unknown discipline "${t.discipline}" (allowed: ${Object.keys(map).join(', ')})`);
    if (typeof t.brief !== 'string' || !t.brief.trim()) throw new Error(`task ${id}: empty brief`);
    return { id, title: String(t.title || id).slice(0, 120), discipline, seat: seatFor(map, discipline), deps: Array.isArray(t.deps) ? t.deps.map(String) : [], brief: t.brief.trim(), model: (models[seatFor(map, discipline)] || []).some((m) => m.id === t.model) ? t.model : null, check: typeof t.check === 'string' && t.check.trim() ? t.check.trim().slice(0, 2000) : null, status: 'pending', conv: null };
  });
  for (const t of tasks) for (const d of t.deps) if (!ids.has(d)) throw new Error(`task ${t.id}: unknown dependency ${d}`);
  const seen = new Set(), walk = (t, stack) => {   // cycle check
    if (stack.has(t.id)) throw new Error('dependency cycle at ' + t.id);
    if (seen.has(t.id)) return; stack.add(t.id);
    for (const d of t.deps) walk(tasks.find((x) => x.id === d), stack);
    stack.delete(t.id); seen.add(t.id);
  };
  for (const t of tasks) walk(t, new Set());
  return tasks;
}

export const planPrompt = (p, map, models = {}) => `You are the PLANNER of a multi-sided project. Do NOT build anything in this turn.

Project: ${p.name}
Project folder: ${p.dir}

Brief from the user:
${p.brief}

Split the work into tasks. Every task gets exactly one discipline from this list (each discipline runs on its own fixed seat, in parallel):
${Object.entries(map).map(([d, s]) => `- ${d} (seat ${s})`).join('\n')}

Models each seat can run (pick per task, field "model", the id before the colon):
${[...new Set(Object.values(map))].map((s) => `- ${s}: ${(models[s] || []).map((m) => `${m.id}: ${m.name}`).join(' | ') || 'its default only'}`).join('\n')}
Choose the MOST SUITABLE model for each task, not always the biggest: the strongest model for hard design, architecture, tricky logic or long integration; a mid model for routine building; the fast/cheap one for simple copy, renames or checks. Leave "model" out to use the seat's default.

Write two files:
1. ${path.join(p.dir, 'PLAN.md')}: the plan for the user, short: goal, the tasks (id, discipline, what it produces, depends on), how the parts fit together, how the end result is verified.
2. ${path.join(p.dir, '.multi', 'plan.json')}: {"tasks":[{"id":"kebab-id","title":"...","discipline":"<one of the list>","deps":["ids this task needs finished first"],"model":"<optional: a model id of that seat>","check":"<optional: shell command>","brief":"..."}]}
   Each "brief" must be SELF-CONTAINED: the seat that runs it sees only that brief and the files in the project folder. Name exact files/folders it owns, the interfaces it must match, and what "done" means.
   "check": a shell command run in the project folder that exits 0 only when this task's output is right (its tests, a build, a file that must exist, a grep). Give one wherever the result is machine-checkable; it runs before an independent reviewer, and a non-zero exit sends the task back to its seat.
   Keep tasks few and big (one per discipline is often enough); add a dependency only when a task really needs another's output.
${p.adopted?.length ? `   ALREADY RUNNING (conversations adopted into this project, the console did not start them): ${p.adopted.map((t) => `${t.id} (${t.title}, ${t.discipline})`).join('; ')}. Keep these ids in plan.json with that discipline, do not plan their work again; plan the rest around them.\n` : ''}
Then end your reply with a 3-line summary of the plan. The user approves it before anything runs.`;

export const planFixPrompt = (err) => `The console could not use .multi/plan.json: ${err}\nFix .multi/plan.json (and PLAN.md if needed) and reply with a short summary. Do not build anything yet.`;

// Tasks closed with skip() (superseded by a decision, or blocked forever by an outside system): whoever comes after them must not expect their output.
const skippedNote = (list) => list.length ? `\nSkipped tasks (closed as no longer needed; they produce NO output, do not wait for it or look for it):\n${list.map((x) => `- ${x.id} (${x.title}): ${x.skipWhy || 'no reason given'}`).join('\n')}\n` : '';

export const taskPrompt = (p, t) => `You are one seat in the multi-sided project "${p.name}". Other seats work on the other tasks in parallel.

Project folder: ${p.dir}
Project brief (context only):
${p.brief}

YOUR TASK: ${t.id}: ${t.title} (discipline: ${t.discipline})
${t.brief}
${((ins) => ins.length ? `\nInputs: these tasks are done, read their notes first: ${ins.map((d) => path.join('.multi', 'out', d + '.md')).join(', ')}\n` : '')(t.deps.filter((d) => p.tasks.find((x) => x.id === d)?.status !== 'skipped'))}${skippedNote(p.tasks.filter((x) => x.status === 'skipped' && t.deps.includes(x.id)))}${t.fresh ? `\nThis task already ran in an earlier conversation that grew too long and was closed to save quota. Do NOT start over: read ${path.join('.multi', 'out', t.id + '.progress.md')} and what is already on disk, then continue from there.\n` : ''}
Token budget (the usage limit is shared, keep this conversation SHORT):
- Hand heavy reading, searching and long command output to subagents and take back only their short conclusion; never paste big files or logs into this conversation.
- Work in few, large steps; no exploratory chatter, no re-reading files you already know.
- After each milestone, overwrite ${path.join(p.dir, '.multi', 'out', t.id + '.progress.md')} with 5-10 lines: done so far, next step, open questions. The console may move this task to a fresh conversation when this one grows; that file is how it continues.
Rules:
- Do only this task. Do not change files another task owns (see PLAN.md).
- Do not edit .multi/tasks.json (the console owns it).
- When the task is DONE, write ${path.join(p.dir, '.multi', 'out', t.id + '.md')}: what you made (paths), how to check it, anything the other seats or the integration must know. That file does NOT make the task done: the console then runs ${t.check ? `the check \`${t.check}\` in the project folder and ` : ''}an independent reviewer; only a PASS marks it done. A FAIL comes back into this conversation with the reasons.
- If you need a decision from the user, ask and stop; do not write the out file yet.`;

export const retryPrompt = (t) => `Continue task ${t.id} (${t.title}) from where it stopped: check what is already on disk, finish it, and write .multi/out/${t.id}.md when it is done.`;

const GATES = new Set(['review', 'testing']);   // disciplines whose FAIL is about the work of the tasks they depend on
const PRE = new Set(['planning', 'plan-error', 'plan-ready']);   // not approved yet: p.tasks is (at most) the plan, adopted tasks wait on p.adopted
export const PLANNER_RETRIES = 2;   // planner restarts of one needs-you task before it must go to the user
export const MAX_FIXES = 2;   // fix rounds after a failed verification; the next FAIL goes to the user (needs-you)
const MAX_REVIEW_TRIES = 2;   // reviewers that could not run (API error, quota, a question) before the task goes to the user; not a fix round
// One verdict file per reviewer (key drawn at its dispatch): a replaced reviewer that writes late cannot decide for the new one.
export const reviewFile = (dir, id, key) => path.join(dir, '.multi', 'review', key ? `${id}.${key}.json` : id + '.json');

// The reviewer runs in a NEW conversation every time (clean context, it never saw the author's reasoning). The bar is the task's own definition.
export const reviewPrompt = (p, t) => `If a skill named cold-eye is installed, invoke it first.

You are the INDEPENDENT REVIEWER of one task of the multi-sided project "${p.name}". You did not do this task and you change NO project files.

Project folder: ${p.dir}
Task: ${t.id}: ${t.title} (discipline: ${t.discipline})
The bar (external and measurable) is the task's definition below and its entry in PLAN.md, NOT the author's note:
${t.brief}
${t.check ? `\nThe console's mechanical check \`${t.check}\` already exited 0. That proves only what the command tests.\n` : ''}
How to judge:
- ${path.join('.multi', 'out', t.id + '.md')} is the author's note. Do not trust its claims: re-run the commands and inspect the actual files yourself.
- Check every point of the definition against what is really on disk; a point you could not verify is a FAIL reason, not a PASS.
- Before you conclude, write out the strongest case for FAIL, then decide.
- Judge the work, not the author: no benefit of the doubt, no softening. A FAIL that is true helps more than a PASS that is kind.

Your ONLY write: ${reviewFile(p.dir, t.id, t.reviewKey)} containing exactly
{"verdict":"PASS" or "FAIL","reasons":["what is wrong or missing, one per item, concrete enough to fix"],"evidence":["command + result or file:line you checked"]}
No verdict file when your turn ends counts as FAIL. End your reply with the verdict.`;

export const fixPrompt = (t) => `Task ${t.id} (${t.title}) did NOT pass verification (fix round ${t.attempts} of ${MAX_FIXES}; after that it goes to the user).
${t.fix}

Fix exactly these points on disk, re-check them yourself, then write .multi/out/${t.id}.md again (the previous one was moved aside to ${t.id}.fail-${t.attempts}.md). The check and a fresh independent review run again after that.`;

// A gate task (review/testing) failed: its findings go to the tasks it checks, each fixes only what is its own (2026-12-06, CV project: the
// review's fix rounds went into its own conversation, which cannot fix the frontend's or the PDF's files, so it dead-ended at the user).
export const ownerFixPrompt = (p, g, d, report) => `The ${g.discipline} task ${g.id} (${g.title}) of the multi-sided project "${p.name}" checked the work and it did NOT pass. Its findings cover several tasks; some may not be yours:
${g.fix}

Its full report: ${report} and the files it names. The user's decisions in docs/DECISIONS.md (if it exists) win over anything else.

Fix on disk every point that belongs to YOUR task ${d.id} (${d.title}) and leave the other tasks' files alone. Re-check your fixes yourself. When finished, end your turn with one line: which points you fixed, or "nothing of mine".`;

export const integratePrompt = (p) => `All tasks of the multi-sided project "${p.name}" are done. You are the owner: run the final INTEGRATION and VERIFICATION.
${skippedNote(p.tasks.filter((x) => x.status === 'skipped'))}
Project folder: ${p.dir}
Read PLAN.md and every note in .multi/out/. Fit the parts together, fix the seams, then verify the result the way PLAN.md says (run it, test it, look at it). Do not redo a task's work unless it is broken.
Write .multi/out/_integration.md: what you changed, how it was verified (commands + results), what is still open. End your reply with STATUS / CHANGED / VERIFIED-BY / NOTES.`;

// A task's check command in the project folder -> { code (null = timed out / could not start), out: last ~3000 chars of stdout+stderr }.
// Own process group so a timeout kills what the shell started too (a test runner's children).
const CHECK_MS = 10 * 60e3, CHECK_TAIL = 3000;
// The shell's exit decides: a background child (`server &`) keeps the pipes open, so waiting for 'close' would hang until the timeout.
// pidFile (.multi/check-<id>.pid) holds the group of a running check, so the next console instance kills a check left over from before a restart.
const GROUP = process.platform !== 'win32', CLOSE_GRACE_MS = 2000;
const killGroup = (pid) => { try { process.kill(-pid, 'SIGKILL'); } catch { /* group already gone */ } };
// Start time of a pid (field 22 of /proc/<pid>/stat): the pid file stores it so a leftover file never kills an unrelated group that reused the pid.
const startTime = (pid) => { try { return fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').pop().split(' ')[19] || ''; } catch { return ''; } };
function runCheck(cmd, cwd, env, pidFile) {
  return new Promise((resolve) => {
    let out = '', done = false, ch;
    const add = (b) => { out = (out + b).slice(-CHECK_TAIL); };
    const end = (code, timedOut = false) => { if (done) return; done = true; clearTimeout(timer); try { if (ch?.pid && fs.readFileSync(pidFile, 'utf8').split(' ')[0] === String(ch.pid)) fs.rmSync(pidFile); } catch { /* gone or a newer check's */ } resolve({ code, out: out.trim(), timedOut }); };
    const timer = setTimeout(() => { try { process.kill(-ch.pid, 'SIGKILL'); } catch { try { ch.kill('SIGKILL'); } catch { /* already gone */ } } end(null, true); }, CHECK_MS);
    if (GROUP) { let old = []; try { old = fs.readFileSync(pidFile, 'utf8').split(' '); } catch { /* no leftover */ } if (Number(old[0]) > 1 && old[1] && startTime(old[0]) === old[1]) killGroup(Number(old[0])); }
    try { ch = spawn(cmd, { cwd, env, shell: true, detached: GROUP, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { add(String(e.message)); return end(null); }
    if (ch.pid) try { fs.writeFileSync(pidFile, ch.pid + ' ' + startTime(ch.pid)); } catch { /* best effort */ }
    ch.stdout.on('data', add); ch.stderr.on('data', add);
    ch.on('error', (e) => { add('\n' + e.message); end(null); });
    ch.on('exit', (code, sig) => {
      const res = code ?? 'signal ' + sig;
      if (GROUP) killGroup(ch.pid);   // what the check left running in the background dies with it
      const grace = setTimeout(() => end(res), CLOSE_GRACE_MS);   // close normally follows at once; the grace covers a pipe held open anyway
      ch.on('close', () => { clearTimeout(grace); end(res); });
    });
  });
}

// A project's task/reviewer/integration conversation (everything but its plan conversation) runs in the BACKGROUND: hidden from the seat lists,
// no per-conversation alerts; the engine's events go to the planner. Only once the project has a plan conversation: without one the old
// alerts stay (nobody else would hear them).
export const isBg = (c, projects) => !!c?.multi && c.multi.task !== 'plan' && !!projects?.[c.multi.pid]?.planConv;
// Planner updates: a blocking event (the user or the planner must act) waits BLOCK_MS to merge a burst; routine ones (PASS, a fix round)
// wait up to ROUTINE_MS or ride along with the next blocking one. COST: every flush is one planner turn; batching is why routine events wait.
export const BLOCK_MS = 60e3, ROUTINE_MS = 15 * 60e3;
const RETRY_MS = 5 * 60e3;   // the plan conversation could not take the message (phone offline, a send error): try again after this

// deps: { send({seat, conversationId, cwd, text, title}) -> conversation, windows(seat), map, owner, seats, root, notify(project, kind), todo(what, pid) (the user's board), board(pid) (its open board tasks), log, now(),
//         ctxPct(convId) -> % of its context window or null, freshAtPct() -> threshold (0 = never), todo(what) (the user's board), working(convId) -> a turn is running, checkEnv() (the clean env the seats get) }
export function createMulti({ state, save, broadcast, deps }) {
  state.multi ||= {};
  const now = () => (deps.now ? deps.now() : Date.now());
  const outFile = (p, id) => path.join(p.dir, '.multi', 'out', id + '.md');

  function persist(p) {
    p.updatedAt = now();
    try {
      fs.mkdirSync(path.join(p.dir, '.multi', 'out'), { recursive: true });
      const view = { project: p.name, status: p.status, owner: p.owner, updatedAt: new Date(p.updatedAt).toISOString(),
        tasks: p.tasks.map(({ id, title, discipline, seat, deps: d, status, conv }) => ({ id, title, discipline, seat, deps: d, status, conv })) };
      fs.writeFileSync(path.join(p.dir, '.multi', 'tasks.json'), JSON.stringify(view, null, 2) + '\n');
    } catch (e) { deps.log?.(`[multi] ${p.id} tasks.json: ${e.message}`); }
    save(); broadcast();
  }

  function create({ name, brief, dir, owner }) {
    name = String(name || '').trim(); brief = String(brief || '').trim();
    if (!name || !brief) throw new Error('name and brief are required');
    owner = owner || deps.owner;
    if (!Object.hasOwn(deps.seats, owner)) throw new Error('unknown owner seat ' + owner);
    dir = String(dir || '').trim() || path.join(deps.root, name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'project');
    if (!path.isAbsolute(dir)) throw new Error('project folder must be an absolute path');
    dir = path.resolve(dir);
    if (!fs.existsSync(dir)) {
      if (!(dir + path.sep).startsWith(path.resolve(deps.root) + path.sep)) throw new Error('folder does not exist (only folders under ' + deps.root + ' are created)');
      fs.mkdirSync(dir, { recursive: true });
    }
    if (Object.values(state.multi).some((x) => x.dir === dir && !['done', 'cancelled'].includes(x.status))) throw new Error('a multi-sided project already runs in ' + dir);
    const old = path.join(dir, '.multi'); if (fs.existsSync(old)) fs.renameSync(old, `${old}.old-${now()}-${crypto.randomUUID().slice(0, 4)}`);   // a previous run's plan/out files must not count for this one
    let id; do id = crypto.randomUUID().slice(0, 8); while (state.multi[id]);
    const p = state.multi[id] = { id, name, brief, dir, owner, status: 'planning', tasks: [], planConv: null, planSent: false, integrateConv: null, createdAt: now() };
    persist(p); tick();
    return p;
  }

  async function dispatch(p, key, seat, text, conversationId, title, onDone, model) {
    const until = blockedUntil(deps.windows(seat), now());
    const t = key === 'plan' || key === 'integrate' ? p : p.tasks.find((x) => x.id === key.replace(/^review:/, ''));   // review:<id> = that task's reviewer
    if (until) { if (t.waitUntil !== until) { t.waitUntil = until; persist(p); } return; }   // seat at its limit: WAIT. Never another seat.
    try {
      const c = await deps.send(conversationId ? { conversationId, text } : { seat, cwd: p.dir, text, title, multi: { pid: p.id, task: key }, ...(model ? { model } : {}) });   // multi: set before its first spawn (server.mjs: SEAT_MULTI env)
      c.multi = { pid: p.id, task: key };
      t.waitUntil = 0; t.sendError = undefined; onDone(c); persist(p);
    } catch (e) {
      t.sendError = String(e.message || e);
      if (conversationId && /unknown conversation/.test(t.sendError)) {   // its conversation was deleted: shown as an error, Retry starts a new one on the SAME seat
        if (t === p) { if (key === 'plan') { p.planConv = null; p.status = 'plan-error'; } else { p.integrateConv = null; p.status = 'integrate-error'; } p.error = t.sendError; }
        else { t.conv = null; t.status = 'error'; t.error = t.sendError; }
      } deps.log?.(`[multi] ${p.id}/${key} send failed: ${t.sendError}`); persist(p); }
  }

  // One pass at a time (a pass awaits sends; a second one could start the same task twice); a call during a pass runs one more pass after it.
  let running = null, again = false;
  function tick() {
    if (running) { again = true; return running; }
    return running = pass().catch((e) => deps.log?.('[multi] tick: ' + e.message)).finally(() => { running = null; if (again) { again = false; tick(); } });
  }
  async function pass() {
    for (const p of Object.values(state.multi)) {
      flushEvents(p).catch((e) => deps.log?.(`[multi] ${p.id} events: ${e.message}`));   // not awaited: a pass must not wait on the planner
      if (p.status === 'cancelled') continue;
      if (p.status === 'planning' && !p.planSent) {
        await dispatch(p, 'plan', p.owner, p.planConv ? planFixPrompt(p.error) : planPrompt(p, deps.map, deps.models?.() || {}), p.planConv, `[${p.name}] plan`, (c) => { p.planConv = c.id; p.planSent = true; });
      } else if (p.status === 'running') {
        const done = new Set(p.tasks.filter((t) => t.status === 'done' || t.status === 'skipped').map((t) => t.id));   // a skipped task counts as finished for its dependents and the integration
        if (done.size === p.tasks.length) { p.status = 'integrating'; p.integrateSent = false; persist(p); alert(p, false, 'every task passed, the integration starts', { notify: 'integrating' }); }
        for (const t of p.tasks) {
          if (t.status === 'verifying') {   // no check: straight to the reviewer in this same pass (a tick() from inside pass() would start a second pass)
            if (t.check) { startCheck(p, t); continue; }
            t.status = 'review'; t.reviewConv = null; persist(p);
          }
          if (t.status === 'review' && !t.reviewConv) {
            // HARD RULE: the reviewer's seat comes from the discipline map ('review'), else the owner seat. Never a reused conversation.
            const rseat = Object.hasOwn(deps.map, 'review') ? seatFor(deps.map, 'review') : p.owner;
            t.reviewKey = crypto.randomUUID().slice(0, 8);   // this reviewer's own verdict file (reviewFile)
            try { fs.mkdirSync(path.dirname(reviewFile(p.dir, t.id)), { recursive: true }); } catch (e) { deps.log?.(`[multi] ${p.id}/${t.id} review dir: ${e.message}`); }
            await dispatch(p, 'review:' + t.id, rseat, reviewPrompt(p, t), null, `[${p.name}] review ${t.title}`, (c) => { t.reviewConv = c.id; });
            continue;
          }
          if (t.status !== 'pending' || !t.deps.every((d) => done.has(d))) continue;
          let seat; try { seat = seatFor(deps.map, t.discipline); } catch (e) { t.status = 'error'; t.error = e.message; persist(p); continue; }   // disciplines.json lost it: this task stops, the others go on
          // The map may have moved this discipline to another seat since the plan was approved: show the seat it really runs on, drop a model
          // that seat does not have, and start a FRESH conversation there (the old seat's conversation cannot continue on another seat).
          if (t.seat !== seat) { if (t.seat && t.conv) { (t.prevConvs ||= []).push(t.conv); t.conv = null; }
            t.seat = seat; if (t.model && !(deps.models?.()?.[seat] || []).some((m) => m.id === t.model)) t.model = null; }
          // Open intents of the action journal (journal.mjs) ride along: the task's own conversation's and, for a fresh one, its predecessors'.
          // A failed verification (t.fix) goes back into the task's own conversation with the reasons; a fresh one gets the full task first.
          const text = (t.conv ? (t.fix ? fixPrompt(t) : retryPrompt(t)) : taskPrompt(p, t) + (t.fix ? '\n\n' + fixPrompt(t) : '')) + (t.extra?.length ? '\n\nThe user added later (via the planner):\n' + t.extra.map((x) => '- ' + x).join('\n') : '');
          await dispatch(p, t.id, seat, withUnknown(text, deps.unknown?.(t.conv, t.prevConvs || []) || []), t.conv, `[${p.name}] ${t.title}`, (c) => { t.conv = c.id; if (t.status === 'skipped') return; t.status = 'running'; t.fix = undefined; t.extra = undefined; }, t.model);   // skipped while this send was in flight: it stays skipped   // the model the planner chose for this task (from its own seat's list)
        }
      }
      if (p.status === 'integrating' && !p.integrateSent) {
        await dispatch(p, 'integrate', p.owner, p.integrateConv ? 'Continue the integration and verification from where it stopped.' : integratePrompt(p), p.integrateConv, `[${p.name}] integration`, (c) => { p.integrateConv = c.id; p.integrateSent = true; });
      }
    }
  }

  // A conversation of a project settled (its turn and its background work are over) or ended on an error.
  function settled(c, { error = null, needsAnswer = false, turnAt = 0, text = '', adopt = false } = {}) {   // adopt: an idle conversation just adopted (adopt())
    const p = c.multi && state.multi[c.multi.pid]; if (!p) return;
    const key = c.multi.task;
    if (key === 'plan') {
      if (p.status !== 'planning' && p.status !== 'plan-error') { routeFromPlanner(p); flushEvents(p).catch((e) => deps.log?.(`[multi] ${p.id} events: ${e.message}`)); return; }   // the user wrote in the plan conversation of an approved project; queued updates go out once the planner's turn is over
      if (error) { p.status = 'plan-error'; p.error = error; return persist(p); }
      try {
        p.tasks = validatePlan(JSON.parse(fs.readFileSync(path.join(p.dir, '.multi', 'plan.json'), 'utf8')), deps.map, deps.models?.() || {});
        p.status = 'plan-ready'; p.error = undefined; persist(p); deps.notify?.(p, 'plan-ready');
      } catch (e) { p.status = 'plan-error'; p.error = needsAnswer ? 'the planner asked a question: answer it in the plan conversation' : String(e.message || e); persist(p); }
      return;
    }
    if (key === 'integrate') {
      if (p.status !== 'integrating' && p.status !== 'integrate-error') return;
      const ok = !error && fs.existsSync(outFile(p, '_integration'));
      p.status = ok ? 'done' : 'integrate-error'; p.error = ok ? undefined : error || (needsAnswer ? 'the owner asked a question: answer it in the integration conversation' : 'no .multi/out/_integration.md');
      persist(p); alert(p, true, ok ? 'project DONE: the integration wrote .multi/out/_integration.md' : 'the integration FAILED: ' + p.error, { notify: p.status });
      return;
    }
    if (key.startsWith('review:')) {   // a reviewer finished: its verdict file decides; none (or unreadable) = FAIL
      const t = p.tasks.find((x) => x.id === key.slice(7));
      if (!t || t.status !== 'review' || t.reviewConv !== c.id) return;   // an old reviewer's late settle does not count
      let v = null; try { v = JSON.parse(fs.readFileSync(reviewFile(p.dir, t.id, t.reviewKey), 'utf8')); } catch { /* no or broken verdict file: FAIL below */ }
      if (String(v?.verdict ?? '').trim().toUpperCase() === 'PASS') { t.status = 'done'; t.doneAt = Date.now(); t.error = undefined; t.reviewTries = 0; persist(p); alert(p, false, `${t.id} (${t.title}) PASSED its review: done`); tick(); return; }
      // The reviewer could not run (API error, 529, quota give-up) or asked a question: no judgement on the work, so no fix round and nothing
      // to the author. A new reviewer runs next pass; after MAX_REVIEW_TRIES such reviewers the task goes to the user. A clean turn without a verdict = FAIL below.
      if (!v && (error || needsAnswer)) {
        const why = error ? String(error) : 'the reviewer asked a question instead of judging';
        t.reviewConv = null;
        if ((t.reviewTries || 0) >= MAX_REVIEW_TRIES) {
          t.status = 'needs-you'; t.error = ('reviewer could not run: ' + why).slice(0, 1500); persist(p);
          deps.log?.(`[multi] ${p.id}/${t.id} reviewer could not run ${MAX_REVIEW_TRIES + 1} times -> needs-you`);
          alert(p, true, `${t.id} (${t.title}) is STOPPED (needs-you): its reviewer could not run ${MAX_REVIEW_TRIES + 1} times. Why: ${why.replace(/\s+/g, ' ').slice(0, 300)}. Task note: ${path.join(p.dir, '.multi', 'out', t.id + '.md')}. Restart it yourself: a route.json entry {task, text} saying what must change (max ${PLANNER_RETRIES} times per task).`,
            { task: t.id, todo: `🧩 Project ${p.name}: task ${t.id} (${t.title}) stopped, its reviewer could not run ${MAX_REVIEW_TRIES + 1} times. Why: ${why.replace(/\s+/g, ' ').slice(0, 300)}. Where to look: ${path.join(p.dir, '.multi', 'out', t.id + '.md')}` });   // the fallback todo keeps beriTodo so Retry can close it
          return;
        }
        t.reviewTries = (t.reviewTries || 0) + 1; t.error = `reviewer could not run (${t.reviewTries}/${MAX_REVIEW_TRIES}), a new one starts: ${why.slice(0, 200)}`;
        persist(p); tick(); return;
      }
      const reasons = Array.isArray(v?.reasons) && v.reasons.length ? v.reasons.map(String) : [v ? 'reviewer verdict: ' + String(v.verdict) + ' without reasons' : 'reviewer gave no verdict'];
      return failed(p, t, 'The independent reviewer (' + reviewFile(p.dir, t.id, t.reviewKey) + ') found:\n' + reasons.map((r) => '- ' + r).join('\n'));
    }
    const t = (PRE.has(p.status) ? p.adopted || [] : p.tasks).find((x) => x.id === key);   // before approval an adopted conversation's task waits on p.adopted (p.tasks = the plan)
    if (t && t.fixFor && t.status === 'done' && c.id === t.conv) return ownerAnswered(p, t);   // an owner's turn on a gate's findings is over (an error or question too: the gate re-checks)
    if (t && t.routed && c.id === t.conv) { t.routed = undefined; if (t.status === 'done') { t.doneAt = Date.now(); persist(p); return; } }   // the user's own request via the planner: no changed-after-PASS warning
    if (t && t.status === 'done' && c.id === t.conv && !error) return changedAfterDone(p, t, turnAt);   // a finished task was asked for more
    if (!t || ['done', 'verifying', 'review', 'needs-you', 'skipped'].includes(t.status)) return;   // verification owns the task now; a skipped task's late turn changes nothing
    t.status = error ? 'error' : fs.existsSync(outFile(p, t.id)) ? 'verifying' : needsAnswer ? 'needs-answer' : 'stuck';
    t.error = error || undefined;
    // Token economy: a task that stopped unfinished in a conversation already past the threshold continues in a FRESH conversation on the
    // same seat (the long one would re-read its whole history from the cache on every turn). Not for errors or questions to the user; capped.
    if (t.status === 'stuck' && !adopt && freshIfLong(t) && (t.freshCount || 0) <= FRESH_MAX) t.status = 'pending';   // adopting must not start a fresh conversation by itself
    persist(p); if (t.status === 'verifying' || t.status === 'pending') tick();
    // its own Telegram message is gone (a background conversation): the planner hears it, with the end of the reply (the question itself)
    if (['error', 'needs-answer', 'stuck'].includes(t.status)) alert(p, true, `${t.id} (${t.title}) is ${t.status.toUpperCase()}: ${t.status === 'error' ? t.error : t.status === 'needs-answer' ? 'it asks a question' : 'its turn ended without the out file and without a question'}. Its last reply ends: "${String(text || '').replace(/\s+/g, ' ').slice(-1200)}". A route.json text entry for it answers it and lets it continue.`);
  }

  // The planner's answer to the user in the plan conversation of an approved project: .multi/route.json = [{ task, text }] goes into each task's
  // own conversation (a task not started yet gets it with its brief). Processed files are kept as route-<time>.json.
  function routeFromPlanner(p) {
    const f = path.join(p.dir, '.multi', 'route.json'); if (['plan-ready', 'cancelled'].includes(p.status) || !fs.existsSync(f)) return;
    let list; try { list = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) {
      list = null; deps.log?.(`[multi] ${p.id} route.json: ${e.message}`);
      deps.send({ conversationId: p.planConv, text: `[Console: ${f} could not be read (${e.message}), nothing was delivered. Write it again as valid JSON.]` }).catch(() => {});   // the planner already told the user it routed
    }
    try { fs.renameSync(f, path.join(p.dir, '.multi', `route-${now()}.json`)); } catch (e) { deps.log?.(`[multi] ${p.id} route.json move: ${e.message}`); return; }   // never delivered twice
    const errs = [];   // one message back to the planner for every entry that did nothing, so it does not tell the user it was done
    for (const r of Array.isArray(list) ? list : []) {
      // {"action":"add","task":{...}} = a new task (as the Add task form); {"action":"redo","task":id,"text"?} = Run again on a done task,
      // the text rides along with its fresh prompt (t.extra is read by the dispatch that retry's tick starts, so it goes in first).
      if (r?.action === 'add' || r?.action === 'redo' || r?.action === 'skip') {
        try {
          if (r.action === 'add') addTask(p.id, r.task && typeof r.task === 'object' ? r.task : {});
          else if (r.action === 'skip') skip(p.id, String(r.task), r.why);   // {"action":"skip","task":id,"why"} = a task that is obsolete or can never pass
          else {
            const t = p.tasks.find((x) => x.id === r.task); if (!t) throw new Error('unknown task'); if (t.status !== 'done' && t.status !== 'skipped') throw new Error('task is ' + t.status + ', only a done task is redone');
            const text = String(r.text || '').trim(), had = t.extra; if (text) (t.extra ||= []).push(text);
            try { retry(p.id, t.id); } catch (e) { t.extra = had; throw e; }
          }
        } catch (e) { errs.push(`${r.action} ${JSON.stringify(r.task).slice(0, 80)}: ${e.message}`); }
        continue;
      }
      const t = p.tasks.find((x) => x.id === r?.task), text = String(r?.text || '').trim();
      if (!t || !text) { deps.log?.(`[multi] ${p.id} route: skipped ${JSON.stringify(r).slice(0, 120)} (unknown task or no text)`); errs.push(`${JSON.stringify(r).slice(0, 80)}: unknown task or no text`); continue; }
      // Straight into the conversation only when it is finished or simply working; otherwise (not started, waiting for a dispatch, a fix,
      // its owners, or the user) it rides along with the next prompt the console sends that task anyway.
      // A task that stopped on a question, an error or unfinished: the planner's answer is what it waited for, so it runs again with it (as Retry).
      // needs-you too (planners kept asking the user to press Retry): the planner restarts it with what must change, at most
      // PLANNER_RETRIES times per task, so a task that keeps failing still ends with the user instead of looping on tokens.
      if (t.status === 'skipped') { errs.push(`${t.id}: it is skipped; a {"action":"redo"} entry reopens it`); continue; }   // queued text on a closed task would never be read
      if (t.status === 'needs-you' && (t.plannerRetries || 0) >= PLANNER_RETRIES) { errs.push(`${t.id}: you already restarted it ${PLANNER_RETRIES} times; now ask the user`); continue; }
      if (t.status === 'needs-you') {   // the failed note goes aside, so the task's OWN conversation does the fix (not a re-review of the same note)
        t.plannerRetries = (t.plannerRetries || 0) + 1;
        try { if (fs.existsSync(outFile(p, t.id))) fs.renameSync(outFile(p, t.id), outFile(p, `${t.id}.fail-planner-${t.plannerRetries}`)); } catch (e) { deps.log?.(`[multi] ${p.id}/${t.id} move out file: ${e.message}`); }
      }
      if (['needs-answer', 'stuck', 'error', 'needs-you'].includes(t.status)) { const had = t.extra; (t.extra ||= []).push(text); try { retry(p.id, t.id); } catch (e) { t.extra = had; errs.push(`${t.id}: ${e.message}`); } continue; }
      if (!t.conv || !(t.status === 'done' || (t.status === 'running' && !t.waitFix))) { (t.extra ||= []).push(text); continue; }
      t.routed = true;
      deps.send({ conversationId: t.conv, text: `The user, via the planner of "${p.name}", for your task ${t.id} (${t.title}):\n${text}` })
        .then((c) => { c.multi = { pid: p.id, task: t.id }; })
        .catch((e) => { t.routed = undefined; deps.log?.(`[multi] ${p.id}/${t.id} route send failed: ${e.message}`); });
    }
    persist(p);
    if (errs.length) { deps.log?.(`[multi] ${p.id} route: ${errs.join(' | ')}`); deps.send({ conversationId: p.planConv, text: `[Console: these entries of ${f} were NOT carried out:\n${errs.map((x) => '- ' + x).join('\n')}\nFix them in a new route.json, or tell the user.]` }).catch(() => {}); }
  }
  // The note the console adds to the user's message in the plan conversation of an approved project (server.mjs send): how to route it.
  function routeNote(c) {
    const p = c.multi?.task === 'plan' && state.multi[c.multi.pid];
    if (!p || ['planning', 'plan-error', 'plan-ready', 'cancelled'].includes(p.status)) return '';
    return `\n\n[Console note, not written by the user: project "${p.name}" is ${p.status}. Tasks: ${p.tasks.map((t) => `${t.id} (${t.title}) -> ${t.seat}, ${t.status}`).join('; ')}.
If this message asks for changes to the work, do NOT build anything yourself: write ${path.join(p.dir, '.multi', 'route.json')} = [{"task":"<task id>","text":"<a self-contained instruction for that task's seat>"}], one entry per task that must act (the user's decisions also go into docs/DECISIONS.md). When your turn ends the console delivers each entry into that task's own conversation.
New work no task covers: an entry {"action":"add","task":{"title":"...","discipline":"<${Object.keys(deps.map).join('|')}>","brief":"<self-contained, as in plan.json>","deps":["<task ids>"],"check":"<optional shell command>"}}. A done task that must be redone from scratch: {"action":"redo","task":"<task id>","text":"<optional extra instructions>"}. Either reopens a finished project and its integration runs again.
A task that is obsolete or impossible (superseded by a decision, blocked forever by an outside system): close it with {"action":"skip","task":"<task id>","why":"<short reason>"}, never leave it for the user; its dependents and the integration go on without it (redo reopens it).
Board tasks of this project that are no longer needed (already handled, superseded): close them yourself with node "$SEAT_TODO_CLI" done|dismiss <id> "<why>"; never ask the user to tick them.
A change that belongs OUTSIDE this project (the Seat Console itself, another project): node "$SEAT_TODO_CLI" handoff console|project:<name> "<self-contained request>" (the user approves, the console delivers it), never ask the user to forward it.
Then tell the user in one short line which task got what. A question only: just answer.]`;
  }

  // An engine event the user used to get themselves (Telegram, a board task) goes to the planner instead. fb = the old path, used when there is no
  // plan conversation (or it was deleted): { notify: kind } (Telegram), { todo, task } (board task, kept on the task so Retry closes it).
  function alert(p, block, text, fb = {}) {
    if (!p.planConv) return fallback(p, fb);
    (p.events ||= []).push({ at: now(), block, text, ...fb }); persist(p);   // sent by flushEvents on a later tick
  }
  function fallback(p, { notify, todo, task } = {}) {
    if (notify) deps.notify?.(p, notify);
    if (todo) { const id = deps.todo?.(todo, p.id), t = task && p.tasks.find((x) => x.id === task); if (t) { t.beriTodo = id; persist(p); } }
  }
  // ONE message into the plan conversation for everything queued; never into a running planner turn (it goes out after its settle).
  async function flushEvents(p) {
    const q = p.events; if (!q?.length) return;
    if (!p.planConv) { p.events = []; for (const e of q) fallback(p, e); return persist(p); }
    const t = now(), b = q.find((e) => e.block);
    if (b ? t - b.at < BLOCK_MS : t - q[0].at < ROUTINE_MS) return;
    if (t < (p.eventsRetryAt || 0) || deps.working?.(p.planConv)) return;
    p.events = []; p.eventsRetryAt = 0; persist(p);
    try {
      await deps.send({ conversationId: p.planConv, text: eventsPrompt(p, q) });
      deps.log?.(`[multi] ${p.id} ${q.length} event(s) sent to the planner`);
    } catch (e) {
      const msg = String(e.message || e); deps.log?.(`[multi] ${p.id} events to the planner failed: ${msg}`);
      if (/unknown conversation/.test(msg)) { p.planConv = null; for (const x of q) fallback(p, x); }   // the plan conversation is gone: the user gets them the old way
      else { p.events = [...q, ...(p.events || [])]; p.eventsRetryAt = t + RETRY_MS; }
      persist(p);
    }
  }
  const eventsPrompt = (p, q) => `[Console: background update for project "${p.name}" (${p.status}). Its task conversations run in the background and the user does not see them; you are their only contact for this project.
${q.map((e) => `- ${new Date(e.at).toISOString().slice(11, 16)} UTC ${e.block ? '(needs action) ' : ''}${e.text}`).join('\n')}
${((b) => b.length ? `The user's open board tasks of this project: ${b.map((x) => `${x.id} "${x.what.replace(/\s+/g, ' ').slice(0, 80)}"`).join('; ')}\n` : '')(deps.board?.(p.id) || [])}
Handle what you can yourself through .multi/route.json (see the note below): answer a task's question, give an errored or stuck task its next step, redo or add work, close a task that is obsolete or impossible with a skip entry (never leave it for the user). Ask the user in your reply ONLY what needs the user themselves: a decision, a login, money, a fact only they know (never ask them to press Retry: a {task, text} entry restarts a stopped task). Keep the reply short: one line per item, then their questions; nothing for them = one line.]` + routeNote({ multi: { pid: p.id, task: 'plan' } });

  // An owner task finished its turn on a gate's findings: its changes were asked for (no changed-after-PASS warning); when the last owner
  // has answered, the gate re-checks in its own conversation with the same findings.
  function ownerAnswered(p, d) {
    const g = p.tasks.find((x) => x.id === d.fixFor); d.fixFor = undefined; d.routed = undefined; d.doneAt = Date.now(); persist(p);
    if (!g || g.status !== 'running' || !g.waitFix) return;
    g.waitFix = g.waitFix.filter((x) => x !== d.id); if (g.waitFix.length) return persist(p);
    g.waitFix = undefined; g.status = 'pending';
    g.fix += `\n\nThese findings went to the tasks that own the work (${g.deps.join(', ')}) and they have answered. Do not fix their files yourself: re-check everything on disk against the user's decisions (docs/DECISIONS.md) and report.`;
    persist(p); tick();
  }

  // A done task's own conversation took another turn (e.g. a finished frontend asked for a restyle broke the tests a later task
  // had already written) and it changed project files: the tasks already started from its old output, and a sent integration, stand on a
  // version that no longer exists, and the change itself was never verified. You get one board task per such turn; nothing restarts by itself.
  // Only files modified during THIS turn (turnAt = its start; unknown after a restart = Infinity = no warning): a running dependent writes in the
  // same folder all the time, so the window keeps its files out unless they land during this very turn (the todo lists the files).
  function changedAfterDone(p, t, turnAt) {
    let since = t.doneAt; if (!since) try { since = fs.statSync(reviewFile(p.dir, t.id, t.reviewKey)).mtimeMs; } catch { return; }
    if (t.staleWarnedAt >= since) return;   // one warning per PASS: a task that keeps working after it (follow-up turns) does not fill the board
    since = Math.max(since, turnAt || 0);
    const changed = newerFiles(p.dir, since); if (!changed.length) return;
    t.staleWarnedAt = Date.now(); persist(p);
    const hit = new Set([t.id]); for (let grew = true; grew;) { grew = false; for (const x of p.tasks) if (!hit.has(x.id) && x.deps.some((d) => hit.has(d))) { hit.add(x.id); grew = true; } }
    const started = p.tasks.filter((x) => x.id !== t.id && hit.has(x.id) && x.status !== 'pending').map((x) => x.id);
    if (p.integrateSent) started.push('integration');
    if (!started.length) return;   // nothing built on it yet: the dependents will start from the new version
    deps.log?.(`[multi] ${p.id}/${t.id} changed after its PASS (${changed.join(', ')}); already started on the old version: ${started.join(', ')}`);
    alert(p, true, `${t.id} (${t.title}) CHANGED after its PASS (${changed.join(', ')}) and the change was not verified; already started on the old version: ${started.join(', ')}. Redo them via route.json if they need the new version.`, { todo: `🧩 Project ${p.name}: task ${t.id} (${t.title}) changed after it passed verification (${changed.join(', ')}), and the change itself was not verified. Tasks ${started.join(', ')} already started or were verified on the previous version and may break. To re-check them: Retry each one on the project page (it runs again in a fresh conversation).` });
  }

  // Step A of the verify loop: the task's "check" command. Not awaited by pass() (it may take 10 min); the in-memory set keeps one run per
  // task. After a restart the set is empty and a task still 'verifying' simply runs its check again.
  const checking = new Set();
  function startCheck(p, t) {
    const k = p.id + '/' + t.id; if (checking.has(k)) return;
    checking.add(k);
    runCheck(t.check, p.dir, deps.checkEnv?.(), path.join(p.dir, '.multi', `check-${t.id}.pid`)).then(({ code, out, timedOut }) => {
      checking.delete(k);
      if (t.status !== 'verifying' || p.status !== 'running') return;   // the user retried/cancelled meanwhile
      if (code === 0) { t.status = 'review'; t.reviewConv = null; persist(p); tick(); return; }
      failed(p, t, `The check \`${t.check}\` failed (${timedOut ? 'timed out after 10 min' : code === null ? 'could not start' : 'exit ' + code}). Last output:\n${out || '(none)'}`);
    }).catch((e) => { checking.delete(k); deps.log?.(`[multi] ${p.id}/${t.id} check handling failed: ${e.message}`); });   // the next tick re-runs the check
  }

  // FAIL: back to the task's own seat/conversation with the reasons (MAX_FIXES rounds), then the user.
  function failed(p, t, why) {
    t.reviewTries = 0;   // reviewer infra failures count per verification round, not across fix rounds
    deps.log?.(`[multi] ${p.id}/${t.id} verification FAIL (${(t.attempts || 0) >= MAX_FIXES ? 'no fix rounds left -> needs-you' : `starting fix round ${(t.attempts || 0) + 1}/${MAX_FIXES}`})`);
    if ((t.attempts || 0) >= MAX_FIXES) {
      t.status = 'needs-you'; t.error = why.slice(0, 1500); persist(p);
      alert(p, true, `${t.id} (${t.title}) is STOPPED (needs-you): it failed verification ${MAX_FIXES + 1} times. Why: ${why.replace(/\s+/g, ' ').slice(0, 300)}. Files: ${reviewFile(p.dir, t.id, t.reviewKey)} and ${path.join(p.dir, '.multi', 'out')}. Restart it yourself: a route.json entry {task, text} saying what must change (max ${PLANNER_RETRIES} times per task).`,
        { task: t.id, todo: `🧩 Project ${p.name}: task ${t.id} (${t.title}) failed verification ${MAX_FIXES + 1} times and stopped. Why: ${why.replace(/\s+/g, ' ').slice(0, 300)}. Where to look: ${reviewFile(p.dir, t.id, t.reviewKey)} and ${path.join(p.dir, '.multi', 'out')}` });   // the fallback todo keeps beriTodo so Retry can close it
      return;
    }
    t.attempts = (t.attempts || 0) + 1;
    alert(p, false, `${t.id} (${t.title}) failed verification, fix round ${t.attempts}/${MAX_FIXES} started: ${why.replace(/\s+/g, ' ').slice(0, 200)}`);
    // The out file is the "task finished" trigger: move it aside so only a NEW one starts the next verification.
    try { if (fs.existsSync(outFile(p, t.id))) fs.renameSync(outFile(p, t.id), outFile(p, `${t.id}.fail-${t.attempts}`)); } catch (e) { deps.log?.(`[multi] ${p.id}/${t.id} move out file: ${e.message}`); }
    const owners = GATES.has(t.discipline) ? t.deps.map((id) => p.tasks.find((x) => x.id === id)).filter((d) => d && d.status === 'done' && d.conv && !d.fixFor) : [];   // an owner busy with another gate's findings is left out
    if (owners.length) {   // a gate: the owners fix, then the gate re-checks in its own conversation (still one fix round)
      t.fix = why.slice(0, 4000); t.status = 'running'; t.reviewConv = null; t.waitFix = owners.map((d) => d.id);
      t.error = `fix ${t.attempts}/${MAX_FIXES}: findings sent to ${t.waitFix.join(', ')}`; persist(p);
      deps.log?.(`[multi] ${p.id}/${t.id} gate FAIL -> findings to ${t.waitFix.join(', ')}`);
      for (const d of owners) {
        d.fixFor = t.id;
        deps.send({ conversationId: d.conv, text: ownerFixPrompt(p, t, d, outFile(p, `${t.id}.fail-${t.attempts}`)) })
          .then((c) => { c.multi = { pid: p.id, task: d.id }; })
          .catch((e) => { deps.log?.(`[multi] ${p.id}/${d.id} owner fix send failed: ${e.message}`); ownerAnswered(p, d); });
      }
      return;
    }
    t.fix = why.slice(0, 4000); t.error = `fix ${t.attempts}/${MAX_FIXES}: ${why.slice(0, 300)}`; t.status = 'pending'; t.reviewConv = null;
    persist(p); tick();
  }

  // The task's conversation is past deps.freshAtPct() % of its context window: drop it (kept in prevConvs) so the next dispatch starts a new one.
  const FRESH_MAX = 5;
  function freshIfLong(t) {
    const pct = t.conv && deps.ctxPct?.(t.conv), at = deps.freshAtPct?.() ?? 40;
    if (pct == null || !(at > 0) || pct < at) return false;
    (t.prevConvs ||= []).push(t.conv); t.conv = null; t.fresh = true; t.freshCount = (t.freshCount || 0) + 1;
    deps.log?.(`[multi] task ${t.id}: conversation at ${Math.round(pct)}% of its context, continues in a fresh one (#${t.freshCount})`);
    return true;
  }

  function approve(id) {
    const p = state.multi[id]; if (!p) throw new Error('unknown project');
    if (p.status !== 'plan-ready') throw new Error('nothing to approve (status ' + p.status + ')');
    p.tasks = validatePlan(JSON.parse(fs.readFileSync(path.join(p.dir, '.multi', 'plan.json'), 'utf8')), deps.map, deps.models?.() || {});   // the plan as it is NOW (the user may have changed it with the planner)
    // Adopted conversations (adopt()) keep their conversation and state instead of a fresh dispatch; one the planner left out of plan.json is still followed.
    for (const a of p.adopted || []) { const { id: aid, title: _t, discipline: _d, deps: _p, brief: _b, model: _m, check: _c, ...run } = a, t = p.tasks.find((x) => x.id === aid); if (t) Object.assign(t, run); else p.tasks.push(a); }
    p.adopted = undefined;
    p.status = 'running'; persist(p); tick();
    return p;
  }

  // A new task on an approved (or ready) plan (more work on a finished project without a new run). validatePlan over the
  // whole list = the same id/discipline/brief/deps/cycle rules and task shape as plan.json; a finished project runs again, integration included.
  function addTask(id, raw = {}, attach = null) {   // attach: { conv, seat, status, adopted } of an adopted conversation (adopt()): set before tick(), so it is never dispatched
    const p = state.multi[id]; if (!p) throw new Error('unknown project');
    if (!['running', 'done', 'integrating', 'integrate-error', 'plan-ready'].includes(p.status)) throw new Error('tasks cannot be added now (' + p.status + ')');
    let tid = String(raw.id || '').trim();
    if (!tid) {   // derived from the title; a title with no latin letters gives "task"; -2, -3... only for a derived id (a given duplicate is an error)
      const base = String(raw.title || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 34).replace(/-+$/, '') || 'task';
      tid = base; for (let i = 2; p.tasks.some((x) => x.id === tid); i++) tid = `${base}-${i}`;
    }
    const entry = { id: tid, title: raw.title, discipline: raw.discipline, brief: raw.brief, deps: Array.isArray(raw.deps) ? raw.deps : [], ...(raw.check ? { check: raw.check } : {}) };
    const t = validatePlan([...p.tasks, entry], deps.map, deps.models?.() || {}).at(-1);
    // plan.json is what approve() reads (plan-ready) and the record of the plan; elsewhere a write failure only costs the record
    const pf = path.join(p.dir, '.multi', 'plan.json');
    try { const j = JSON.parse(fs.readFileSync(pf, 'utf8')); (Array.isArray(j) ? j : j.tasks).push(entry); fs.writeFileSync(pf, JSON.stringify(j, null, 2) + '\n'); }
    catch (e) { if (p.status === 'plan-ready') throw new Error('plan.json: ' + e.message); deps.log?.(`[multi] ${p.id} add ${tid}: plan.json not updated: ${e.message}`); }
    if (attach) Object.assign(t, attach);
    p.tasks.push(t);
    if (['done', 'integrating', 'integrate-error'].includes(p.status)) { p.status = 'running'; p.integrateSent = false; p.integrateConv = null; }   // as retry() reopening a done task: the integration is redone after it
    deps.log?.(`[multi] ${p.id} task added: ${tid} (${t.discipline})`);
    persist(p); tick();
    return p;
  }

  // "if someone already started work and did not do it in a project, he can put the conversations he sent to work into the project".
  // list = [{ c: a conversation (state.conversations entry), text: the handoff request that sent it the work, or '' }] -> [{ conv, task } | { conv, error }].
  // Adopting starts nothing: the task keeps its conversation. A working one settles like any task when its turn ends; an idle one goes through
  // settled() now, exactly as a task whose turn just ended (an out file -> verification, else stuck/needs-answer -> the planner hears it).
  // Before approval the tasks wait on p.adopted (approve() rebuilds p.tasks from plan.json, then puts them back with their conversations) and
  // the planner is told to keep their ids. c.multi is set here; SEAT_MULTI reaches the conversation's process only at its next spawn (server.mjs).
  function adopt(id, list) {
    const p = state.multi[id]; if (!p) throw new Error('unknown project');
    if (p.status === 'done' || p.status === 'cancelled') throw new Error('the project is ' + p.status);
    const pre = PRE.has(p.status), res = [], added = [];
    for (const { c, text } of list) {
      try {
        if (c.id === p.planConv || c.id === p.integrateConv) throw new Error('it is this project\'s own planner or integration');
        if (c.multi) throw new Error('it is already in project ' + c.multi.pid);
        // The discipline whose seat it already runs on (a work discipline before a gate). None: one of the owner seat's, else the first in the map;
        // the task keeps its real seat, and only a fresh start (Retry, a long conversation) would move it to that discipline's seat.
        const ds = Object.keys(deps.map), discipline = ds.find((d) => deps.map[d] === c.seat && !GATES.has(d)) || ds.find((d) => deps.map[d] === c.seat) || ds.find((d) => deps.map[d] === p.owner && !GATES.has(d)) || ds[0];
        const title = String(c.title || '').replace(/\s+/g, ' ').trim().slice(0, 120) || 'conversation ' + c.id.slice(0, 8);
        const taken = (x) => x === 'plan' || x === 'integrate' || p.tasks.some((t) => t.id === x) || (p.adopted || []).some((t) => t.id === x);   // plan/integrate are settled()'s own keys
        const base = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 34).replace(/-+$/, '') || 'conv-' + c.id.slice(0, 8).toLowerCase();   // a Hebrew title: its conversation id
        let tid = base; for (let i = 2; taken(tid); i++) tid = `${base}-${i}`;
        const entry = { id: tid, title, discipline, deps: [], brief: `Adopted ${new Date(now()).toISOString().slice(0, 10)}: conversation ${c.id} was already doing this work before it joined the project.${text ? '\nThe request it was sent:\n' + String(text).slice(0, 3000) : ''}` };
        const attach = { conv: c.id, seat: c.seat, status: 'running', adopted: true };
        const t = pre ? Object.assign(validatePlan([entry], deps.map, deps.models?.() || {})[0], attach) : addTask(p.id, entry, attach).tasks.find((x) => x.id === tid);
        if (pre) (p.adopted ||= []).push(t);
        c.multi = { pid: p.id, task: tid }; added.push(t); res.push({ conv: c.id, task: tid });
        if (!deps.working?.(c.id)) settled(c, { adopt: true });   // idle: as if its turn had just ended
      } catch (e) { res.push({ conv: c.id, error: String(e.message || e) }); }
    }
    if (!added.length) return res;
    deps.log?.(`[multi] ${p.id} adopted: ${added.map((t) => `${t.id}=${t.conv}`).join(', ')}`);
    const text = `Conversations were ADOPTED into this project as tasks (they were already working before it; the console started nothing): ${added.map((t) => `${t.id} (${t.title}) -> ${t.seat}, conversation ${t.conv}, ${t.status}`).join('; ')}. ` + (pre ? `Keep these task ids in ${path.join(p.dir, '.multi', 'plan.json')} with the same discipline, do not plan their work again, plan the rest around them; on approval they keep their conversations.` : 'Their brief is only the request they were sent; give one a fuller instruction through route.json if it needs one.');
    if (pre && !p.planConv) (p.events ||= []).push({ at: now(), block: true, text });   // project --adopt: the planner's first send may still be in flight; flushEvents sends this once planConv is set (planPrompt names them if it was not sent yet)
    else alert(p, pre, text);
    persist(p);
    return res;
  }

  // Retry: an errored/stuck task goes back to pending (its own conversation, its own seat); a failed plan or integration is asked again.
  function retry(id, taskId) {
    const p = state.multi[id]; if (!p) throw new Error('unknown project');
    if (!taskId || taskId === 'plan') { if (p.status !== 'plan-error') throw new Error('the plan has not failed'); p.status = 'planning'; p.planSent = false; }
    else if (taskId === 'integrate') { if (p.status !== 'integrate-error') throw new Error('the integration has not failed'); p.status = 'integrating'; p.integrateSent = false; }
    else {
      const t = p.tasks.find((x) => x.id === taskId); if (!t) throw new Error('unknown task');
      if (p.status !== 'running' && !((t.status === 'done' || t.status === 'skipped') && ['done', 'integrating', 'integrate-error'].includes(p.status))) throw new Error('the project is not running (' + p.status + ')');
      // Reopen a finished task (Run again): its out file is kept as <id>.prev-<time>.md and the task goes back to its own seat in a fresh conversation.
      if (t.status === 'done' || t.status === 'skipped') {   // a skipped task reopens the same way (Run again)
        t.skipWhy = undefined; t.skippedAt = undefined;
        if (fs.existsSync(outFile(p, t.id))) fs.renameSync(outFile(p, t.id), outFile(p, `${t.id}.prev-${now()}`));
        if (t.conv) (t.prevConvs ||= []).push(t.conv);
        t.conv = null; t.status = 'pending'; t.error = undefined; t.fixFor = undefined; t.routed = undefined; t.attempts = 0; t.reviewTries = 0; t.fix = undefined; t.reviewConv = null;
        if (p.status === 'done' || p.status === 'integrating' || p.status === 'integrate-error') { p.status = 'running'; p.integrateSent = false; p.integrateConv = null; }
        persist(p); tick(); return p;
      }
      // A reviewer that never settles (its host was lost, its conversation deleted or not reattached) would hold 'review' forever:
      // Retry sends a fresh reviewer. Not a fix round. 'verifying' with no check running (lost by a crash) just runs its check again.
      // ...but only when that reviewer is gone or stopped: Retry while it still works would start duplicate reviewers.
      if (t.status === 'review' && t.reviewConv && deps.working?.(t.reviewConv)) throw new Error('task is in review (its reviewer is still working)');
      if (t.status === 'review') { t.reviewConv = null; t.error = undefined; persist(p); tick(); return p; }
      if (t.status === 'verifying') { if (checking.has(p.id + '/' + t.id)) throw new Error('task is verifying (its check is running)'); persist(p); tick(); return p; }
      if (!['error', 'stuck', 'needs-answer', 'needs-you'].includes(t.status) && !(t.status === 'running' && t.conv && deps.idle?.(t.conv))) throw new Error('task is ' + t.status);
      if (t.status === 'needs-you') {   // the user looked at it: a new verification with fresh fix rounds
        t.attempts = 0; t.reviewTries = 0; t.fix = undefined; t.reviewConv = null;
        // the board task that stopped it is answered: it must not keep reminding
        if (t.beriTodo) { deps.todoClose?.(t.beriTodo, `Retry: ${t.id} runs again`); t.beriTodo = undefined; }
        if (fs.existsSync(outFile(p, t.id))) { t.status = 'verifying'; t.error = undefined; persist(p); tick(); return p; }   // its out file is still on disk: verify it again, no new turn on its seat
      }
      for (const d of p.tasks) if (d.fixFor === t.id) d.fixFor = undefined;   // a retried gate no longer waits for its owners
      t.status = 'pending'; t.error = undefined; t.waitFix = undefined; freshIfLong(t);   // Retry/Continue into a long conversation starts a fresh one instead
    }
    persist(p); tick();
    return p;
  }

  // Close ONE task that is no longer relevant without cancelling the project (e.g. a design made redundant by the chosen
  // direction, a DNS task that can never pass). Its conversation and reviewer are no longer followed (settled() ignores a skipped task).
  function skip(id, taskId, why = '') {
    const p = state.multi[id]; if (!p) throw new Error('unknown project');
    const t = p.tasks.find((x) => x.id === taskId); if (!t) throw new Error('unknown task');
    if (t.status === 'done' || t.status === 'skipped') throw new Error('task is ' + t.status);
    if (p.status !== 'running') throw new Error('the project is not running (' + p.status + ')');   // plan-ready: approve() rebuilds the tasks from plan.json
    if (t.beriTodo) { deps.todoClose?.(t.beriTodo, `Skipped: ${t.id} is no longer needed`); t.beriTodo = undefined; }
    if (p.events?.length) p.events = p.events.filter((e) => e.task !== t.id);   // its queued "STOPPED" message to the planner is moot
    t.status = 'skipped'; t.skipWhy = String(why || '').trim().slice(0, 500); t.skippedAt = now();
    t.error = undefined; t.waitFix = undefined; t.fixFor = undefined; t.fix = undefined; t.reviewConv = null; t.extra = undefined; t.routed = undefined; t.waitUntil = 0;
    deps.log?.(`[multi] ${p.id}/${t.id} skipped: ${t.skipWhy || '(no reason)'}`);
    persist(p); tick();
    return p;
  }

  function cancel(id) {
    const p = state.multi[id]; if (!p) throw new Error('unknown project');
    if (p.status === 'done') throw new Error('the project is done');
    p.status = 'cancelled'; persist(p);   // nothing new starts; conversations already running are left to the user (Stop in the console)
    return p;
  }

  const view = () => Object.values(state.multi).sort((a, b) => b.createdAt - a.createdAt).map(({ brief, ...p }) => ({ ...p, tasks: p.tasks.map(({ brief: _, fix: _f, ...t }) => ({ ...t, unknownActions: deps.unknownCount?.([t.conv, ...(t.prevConvs || [])]) || 0 })) }));
  return { create, approve, addTask, adopt, retry, skip, cancel, settled, tick, view, routeNote, find: (short) => Object.values(state.multi).find((p) => p.id.startsWith(short)) };
}
