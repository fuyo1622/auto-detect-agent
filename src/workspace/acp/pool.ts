// The ACP agent processes of one provider: started on first use, shared by the conversations of a profile, closed after
// a while without turns. A process that has to go (the program was updated) finishes its turns first.
import type { AcpClient } from './client.ts';

export interface AcpRuntime {
  client: AcpClient;
  /** Turns running on it. */
  active: number;
  lastUsed: number;
}

export class RuntimePool<R extends AcpRuntime> {
  private readonly running = new Map<string, R>();
  /** Finishing a turn with an older program or older settings; closed when the turn ends. */
  private readonly retired = new Set<R>();
  private readonly sweeper: NodeJS.Timeout;

  constructor(idleMs = 10 * 60_000) {
    this.sweeper = setInterval(() => {
      for (const [key, rt] of [...this.running]) if (rt.active === 0 && Date.now() - rt.lastUsed > idleMs) this.retire(key, rt);
    }, 30_000);
    this.sweeper.unref();
  }

  /** The process for this key. `start` gets a function to call when the process has ended. */
  get(key: string, start: (ended: () => void) => Omit<R, 'active' | 'lastUsed'>): R {
    const existing = this.running.get(key);
    if (existing && !existing.client.exited) {
      existing.lastUsed = Date.now();
      return existing;
    }
    const rt: R = { ...start(() => this.forget(rt)), active: 0, lastUsed: Date.now() } as R;
    this.running.set(key, rt);
    return rt;
  }

  /** Runs a turn on it: it isn't closed meanwhile. */
  async use<T>(rt: R, turn: () => Promise<T>): Promise<T> {
    rt.active++;
    try {
      return await turn();
    } finally {
      rt.active--;
      rt.lastUsed = Date.now();
      if (rt.active === 0 && this.retired.delete(rt)) void rt.client.close();
    }
  }

  /** The next turn starts a new process; this one ends when its turns have. */
  retire(key: string, rt: R): void {
    if (this.running.get(key) === rt) this.running.delete(key);
    if (rt.active > 0) this.retired.add(rt);
    else void rt.client.close();
  }

  retireAll(): void {
    for (const [key, rt] of [...this.running]) this.retire(key, rt);
  }

  /** It didn't end a stopped turn: end it, unless another conversation still uses it. The next turn gets a new one. */
  giveUp(rt: R): void {
    const key = this.keyOf(rt);
    if (key && rt.active > 1) this.retire(key, rt);
    else {
      this.forget(rt); // the next turn must not pick a process that is being ended
      void rt.client.close(true);
    }
  }

  /** Closes the processes whose key starts with this. */
  async close(prefix: string): Promise<void> {
    const own = [...this.running].filter(([k]) => k.startsWith(prefix));
    for (const [k] of own) this.running.delete(k);
    await Promise.all(own.map(([, rt]) => rt.client.close()));
  }

  dispose(): void {
    clearInterval(this.sweeper);
    for (const rt of [...this.running.values(), ...this.retired]) void rt.client.close();
    this.running.clear();
    this.retired.clear();
  }

  private keyOf(rt: R): string | undefined {
    return [...this.running].find(([, x]) => x === rt)?.[0];
  }

  private forget(rt: R): void {
    const key = this.keyOf(rt);
    if (key) this.running.delete(key);
  }
}
