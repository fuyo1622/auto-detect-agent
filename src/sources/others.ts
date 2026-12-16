// Terminal sessions of the agents other than Claude Code (Codex, Antigravity, opencode), found by their processes.
// Unlike Claude, they keep no list of running sessions that can be read, so all that is known is that the process
// runs, in which folder, and whether it was started with remote control.
import { AGENTS, hasFlag, isSessionProcess } from '../agents/defs.ts';
import type { ProcInfo, Snapshot } from '../proc/helper.ts';
import type { AgentId, SessionFacts } from '../types.ts';
import { baseName } from '../util.ts';

export const OTHER_AGENTS: readonly AgentId[] = ['codex', 'antigravity', 'opencode'];

export class OtherAgentsSource {
  /** Whether the agent's always-on remote control (Codex daemon) is on; sessions started under it are reachable. */
  remoteOn: (id: AgentId) => boolean = () => false;
  private readonly ids: readonly AgentId[];

  constructor(ids: readonly AgentId[] = OTHER_AGENTS) {
    this.ids = ids;
  }

  images(): string[] {
    return this.ids.map((id) => AGENTS[id].image);
  }

  collect(snap: Snapshot): SessionFacts[] {
    const out: SessionFacts[] = [];
    for (const id of this.ids) {
      const def = AGENTS[id];
      const procs = snap.procs.filter((p) => isSessionProcess(def, p));
      const pids = new Set(procs.map((p) => p.pid));
      for (const p of procs) {
        // A launcher that starts the real program (or a worker it spawns) is one session, not two.
        if (pids.has(p.ppid)) continue;
        out.push(this.facts(id, p));
      }
    }
    return out;
  }

  private facts(id: AgentId, p: ProcInfo): SessionFacts {
    const def = AGENTS[id];
    const rcExpected = id === 'codex' ? this.remoteOn('codex') && !hasFlag(p.cmd, '--no-daemon') : id === 'antigravity' ? hasFlag(p.cmd, '--remote-control') : false;
    return {
      key: `${id}:${p.pid}:${p.startFt ?? p.startMs ?? 0}`,
      agent: id,
      host: 'cli',
      title: baseName(p.cwd) ?? def.name,
      cwd: p.cwd,
      pid: p.pid,
      procStartMs: p.startMs,
      alive: true,
      phase: 'unknown',
      startedAt: p.startMs,
      registered: true,
      staleRecord: false,
      lastKnownBusy: false,
      rcExpected,
      rcState: rcExpected ? 'unknown' : 'n/a',
      rcUrl: rcExpected ? def.remoteApp?.url : undefined,
    };
  }
}
