// Ends what a test's isolated console left running. Conversation hosts (host.mjs) are detached and outlive the server
// by design (they survive console restarts), and each keeps its fake claude alive; a test that only kills its server
// leaks both. A host is found by its config file under the test's dir (cmdline), or by a cwd under it; its claude by ppid.
// Linux only (/proc); elsewhere a no-op.
import fs from 'node:fs';

export function reap(dir) {
  let pids; try { pids = fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d) && +d !== process.pid); } catch { return 0; }
  const info = new Map();
  for (const p of pids) {
    try {
      const ppid = +fs.readFileSync(`/proc/${p}/stat`, 'utf8').split(') ').pop().split(' ')[1];
      let cwd = ''; try { cwd = fs.readlinkSync(`/proc/${p}/cwd`); } catch {}
      info.set(+p, { ppid, hit: fs.readFileSync(`/proc/${p}/cmdline`, 'utf8').includes(dir) || cwd.startsWith(dir) });
    } catch {}
  }
  const kill = new Set([...info].filter(([, v]) => v.hit).map(([p]) => p));
  for (let grew = true; grew;) { grew = false; for (const [p, v] of info) if (!kill.has(p) && kill.has(v.ppid)) { kill.add(p); grew = true; } }
  for (const p of kill) { try { process.kill(p, 'SIGKILL'); } catch {} }
  return kill.size;
}
