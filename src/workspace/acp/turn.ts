// One user turn on an ACP session: the message goes out, updates come in as the workspace's events, and it ends with the
// agent's answer, with Stop, or with the process.
import fs from 'node:fs';
import type { RunInput, RunResult } from '../adapters/types.ts';
import type { AcpClient } from './client.ts';
import { cleanLine, type AcpError } from './errors.ts';
import { TurnMapper } from './events.ts';
import type { AcpPermissionOutcome, AcpPermissionRequest } from './types.ts';

type Status = RunResult['status'];

export interface AcpTurnOptions {
  client: AcpClient;
  sessionId: string;
  input: RunInput;
  permission: (req: AcpPermissionRequest, map: TurnMapper) => Promise<AcpPermissionOutcome>;
  /** A form the agent wants filled in (elicitation/create). Without it, the agent isn't told that there are forms. */
  form?: (params: Record<string, any>) => Promise<unknown>;
  /** Session updates that this provider means more with than ACP says. */
  update?: (u: Record<string, any>) => void;
  /** The model and level the session is set to, for the reply. */
  using?: () => { model?: string; effort?: string };
  /** What the turn cost, as far as the agent said. */
  cost?: () => number | undefined;
  /** Tools that are shown in another way (a question card), by name. */
  hidden?: readonly string[];
  /** What to tell the user when the agent ends its turn because they declined something. Without it, that is a stopped turn. */
  declinedNote?: string;
  /** Tells the user what went wrong. */
  failed: (e: AcpError) => Status;
  /** The turn was stopped but hasn't ended in time: end the process. */
  stuck: () => void;
}

export class AcpTurn {
  private readonly o: AcpTurnOptions;
  private readonly map: TurnMapper;
  private finish!: (s: Status) => void;
  private readonly done: Promise<Status>;
  /** Prompts that have no answer yet. Steering by a second prompt adds one. */
  private open = 0;
  private stopped = false;
  private context: { used: number; size?: number } | undefined;

  constructor(o: AcpTurnOptions) {
    this.o = o;
    this.map = new TurnMapper(o.input.emit, o.input.cwd, o.hidden);
    this.done = new Promise((r) => (this.finish = r));
  }

  get running(): boolean {
    return this.open > 0;
  }

  /** A prompt during a turn, for agents that take that as steering. */
  add(text: string): void {
    this.send([{ type: 'text', text }]);
  }

  async run(): Promise<Status> {
    const { client, sessionId, input } = this.o;
    const { signal } = input;
    const detach = client.attach(sessionId, {
      update: (u) => {
        this.map.handle(u);
        // The context after the turn: only in this update, and not from every agent.
        if (u.sessionUpdate === 'usage_update' && Number(u.used) > 0) this.context = { used: Number(u.used), size: Number(u.size) > 0 ? Number(u.size) : undefined };
        this.o.update?.(u);
      },
      permission: (req) => this.o.permission(req, this.map),
      form: this.o.form,
    });
    let giveUp: NodeJS.Timeout | undefined;
    const onAbort = () => {
      void client.cancel(sessionId);
      // It must really stop: if the turn doesn't end soon, the program is ended (once no other conversation uses it).
      giveUp = setTimeout(() => {
        this.o.stuck();
        this.finish('interrupted');
      }, client.timeouts.cancel);
    };
    try {
      const images = input.images.map((i) => ({ type: 'image', mimeType: i.mime, data: fs.readFileSync(i.path).toString('base64') }));
      this.send([{ type: 'text', text: input.text }, ...images]);
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
      return await this.done;
    } finally {
      clearTimeout(giveUp);
      signal.removeEventListener('abort', onAbort);
      this.map.finish();
      detach();
    }
  }

  private send(blocks: Record<string, unknown>[]): void {
    const { client, sessionId, input, failed, using, cost, declinedNote } = this.o;
    const { emit, signal } = input;
    this.open++;
    client.prompt(sessionId, blocks).then(
      (r) => {
        this.open--;
        const costUsd = cost?.();
        if (r.usage) emit({ type: 'usage.updated', usage: { ...r.usage, ...(this.context ? { context: this.context } : {}), ...(costUsd !== undefined ? { costUsd, costSource: 'provider' as const } : {}) }, ...using?.() });
        if (r.stopReason === 'cancelled') this.stopped = true;
        if (this.open > 0) return; // a steered turn ends with its last prompt
        if (this.stopped && !signal.aborted && declinedNote && this.map.declined.size) {
          emit({ type: 'notice', text: declinedNote });
          this.stopped = false;
        }
        if (r.stopReason === 'refusal') emit({ type: 'notice', text: 'The model declined to answer this.' });
        else if (r.stopReason === 'max_tokens' || r.stopReason === 'max_turn_requests') emit({ type: 'notice', text: 'The reply stopped at a length limit. Send “continue” to go on.' });
        this.finish(this.stopped ? 'interrupted' : 'completed');
      },
      (e: AcpError) => {
        this.open--;
        if (signal.aborted) return this.finish('interrupted');
        if (this.open > 0 && e.code !== 'runtime_exited') {
          emit({ type: 'notice', text: `The added input was not accepted: ${cleanLine(e.message)}` });
          return;
        }
        this.finish(failed(e));
      },
    );
  }
}
