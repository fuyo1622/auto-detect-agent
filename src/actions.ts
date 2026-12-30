import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { SERVER_ARGS } from './agents/claude-server.ts';
import { AGENTS, launchCommand } from './agents/defs.ts';
import { EFFORT_RE, joinLevel, levelsOf } from './agents/efforts.ts';
import type { Agents } from './agents/registry.ts';
import type { Config } from './config.ts';
import { describeLaunch, isAlive, killTree, launchInTerminal, launchPackagedApp } from './launch.ts';
import type { Logger } from './log.ts';
import type { Monitor } from './monitor.ts';
import type { Store } from './store.ts';
import { AGENT_IDS, type ActionLogEntry, type AgentAction, type AgentId, type AgentStatus, type AppAction, type AppId, type LaunchRequest, type ResumeSpec, type SessionAction, type SessionFacts } from './types.ts';
import { baseName, normPath, sleep } from './util.ts';

export interface ActionRequest {
  /** The user confirmed a warning (e.g. "it's still working"). */
  force?: boolean;
  dryRun?: boolean;
  /** Who asked: a device name, "PC", "auto-reconnect". */
  by: string;
  /** Asked from this PC's dashboard (which may start agents in any folder), not from a phone. */
  admin?: boolean;
  /** Asked from a phone that may update programs. */
  updates?: boolean;
  /** Where to turn Claude Code's always-on remote control on. */
  folder?: string;
}

export interface ActionResult {
  ok: boolean;
  message: string;
  /** Not done: the phone should ask "are you sure?" and retry with force. */
  needsConfirm?: boolean;
  /** Steps the action takes (always filled for dry runs). */
  plan?: string[];
  /** Where to continue (a new session's remote app, or opencode's one-time link). */
  link?: { url: string; label: string };
}

/** Model names are passed to the agent as one argument; keep them to what model names look like (never a flag). */
const MODEL_RE = /^[\w.:/@[\]][\w.:/@[\]-]{0,99}$/;

type Step = { describe: string; run: () => Promise<void> };

/** How sessions and the app are opened (tests replace this so no windows open). */
export interface Launcher {
  inTerminal: (spec: ResumeSpec, log: Logger) => Promise<void>;
  packagedApp: (aumid: string) => Promise<void>;
}

const REAL_LAUNCHER: Launcher = { inTerminal: launchInTerminal, packagedApp: launchPackagedApp };

export class Actions extends EventEmitter {
  history: ActionLogEntry[] = [];
  private readonly inFlight = new Set<string>();
  private readonly cfg: Config;
  private readonly monitor: Monitor;
  private readonly store: Store;
  private readonly log: Logger;
  private readonly launch: Launcher;
  private readonly agents: Agents | undefined;

  constructor(cfg: Config, monitor: Monitor, store: Store, log: Logger, launch: Launcher = REAL_LAUNCHER, agents?: Agents) {
    super();
    this.cfg = cfg;
    this.monitor = monitor;
    this.store = store;
    this.log = log;
    this.launch = launch;
    this.agents = agents;
  }

  /** Starts a new session of any agent in a Windows Terminal tab, with its remote control on when asked. */
  async start(input: LaunchRequest, req: ActionRequest): Promise<ActionResult> {
    const agents = this.agents;
    if (!agents) return { ok: false, message: 'Starting sessions is not available.' };
    if (!AGENT_IDS.includes(input.agent)) return { ok: false, message: 'Unknown agent.' };
    const def = AGENTS[input.agent];
    const exe = agents.exe(input.agent);
    if (!exe) return { ok: false, message: `${def.name} is not installed on this PC.` };
    const status = agents.get(input.agent);

    const picked = this.pickFolder(agents, input.cwd, req);
    if (picked.refused) return picked.refused;

    const model = input.model?.trim() || undefined;
    if (model && (!def.launchModels || !MODEL_RE.test(model))) return { ok: false, message: 'That model name is not valid.' };
    if (model && !req.admin && status?.models.length && !status.models.some((m) => m.id === model)) {
      return { ok: false, message: 'Pick a model from the list.' };
    }
    const effort = input.effort?.trim() || undefined;
    if (effort) {
      if (!def.launchModels || !EFFORT_RE.test(effort) || !levelsOf(status?.models ?? [], model).includes(effort)) {
        return { ok: false, message: 'Pick a thinking level from the list.' };
      }
    }
    // Antigravity knows a model and its level by one id.
    const modelId = model && input.agent === 'antigravity' ? joinLevel(status?.models ?? [], model, effort) : model;

    const folder = picked.folder;
    const name = baseName(folder) ?? folder;
    const remote = status?.remote;
    // Codex sessions are reachable only by joining its remote-control daemon, so only when that is on.
    const wantsRemote = input.agent === 'codex' ? !!input.remote && remote?.state === 'on' : !!input.remote;
    const spec: ResumeSpec = { cwd: folder, title: `${def.name} · ${name}`, command: launchCommand(exe, { agent: input.agent, model: modelId, effort, remote: wantsRemote }) };
    const steps: Step[] = [{ describe: `Open Windows Terminal. ${describeLaunch(spec)}`, run: () => this.launch.inTerminal(spec, this.log) }];

    let hint = '';
    let link: ActionResult['link'];
    const app = def.remoteApp;
    if (input.agent === 'claude' || input.agent === 'antigravity') {
      if (input.remote && app) {
        hint = ` It shows up in ${app.name} in a few seconds.`;
        link = { url: app.url, label: `Open ${app.name}` };
      }
    } else if (input.agent === 'codex') {
      if (wantsRemote && app) {
        hint = ' Continue it in the ChatGPT app (Codex).';
        link = { url: app.url, label: 'Open ChatGPT' };
      } else if (input.remote) {
        hint = remote?.state === 'standby' ? ' It runs on the PC only: the ChatGPT app has Codex’s connection to the phone.' : ' Codex remote control is off, so it runs on the PC only.';
      }
    } else if (input.agent === 'opencode' && remote?.state === 'on') {
      hint = ' Open it on the phone from the Agents tab.';
    }
    const result = await this.execute(`launch:${input.agent}:${normPath(folder)}`, `start · ${def.name} · ${name}`, steps, `Started ${def.name} in ${name}.${hint}`, req);
    if (result.ok && !(req.dryRun || this.cfg.dryRun)) agents.rememberFolder(folder);
    return link && result.ok ? { ...result, link } : result;
  }

  /** The folder that was asked for, when it exists and may be used from there. */
  private pickFolder(agents: Agents, input: unknown, req: ActionRequest): { folder: string; refused?: undefined } | { refused: ActionResult } {
    const refused = (message: string) => ({ refused: { ok: false, message } });
    const cwd = typeof input === 'string' ? input.trim().replace(/^"|"$/g, '') : '';
    if (!cwd || !path.isAbsolute(cwd)) return refused('Choose a folder.');
    let isDir = false;
    try {
      isDir = fs.statSync(cwd).isDirectory();
    } catch {
      /* reported below */
    }
    if (!isDir) return refused(`The folder ${cwd} does not exist on the PC.`);
    // A phone can only pick folders an agent already knows (or that were started from here before).
    const known = agents.folders().find((f) => normPath(f.path) === normPath(cwd));
    if (!req.admin && !known) return refused('From the phone, pick one of the listed folders. Other folders can be added from the PC.');
    return { folder: known?.path ?? cwd };
  }

  /** Agent-level actions: always-on remote control, opencode's phone link, checking again. */
  async agent(id: AgentId, action: AgentAction, req: ActionRequest): Promise<ActionResult> {
    const agents = this.agents;
    if (!agents || !AGENT_IDS.includes(id)) return { ok: false, message: 'Unknown agent.' };
    const def = AGENTS[id];
    const status = agents.withSessions(this.monitor.sessions).find((a) => a.id === id);
    if (!status?.installed) return { ok: false, message: `${def.name} is not installed on this PC.` };
    if (!status.actions.includes(action)) return { ok: false, message: `"${action}" is not available for ${def.name} right now.` };

    if (action === 'refresh') {
      await agents.refresh(true);
      return { ok: true, message: `Checked ${def.name} again.` };
    }
    if (action === 'phone-link') {
      if (req.dryRun || this.cfg.dryRun) return { ok: true, message: 'Dry run, nothing was changed.', plan: [`Run ${def.image} pair --url <phone address>`] };
      try {
        const url = await agents.phoneLink(id);
        return { ok: true, message: 'Link ready. It works once, for 5 minutes.', link: { url, label: `Open ${def.name}` } };
      } catch (e) {
        return { ok: false, message: (e as Error).message };
      }
    }
    if (action === 'update') return this.updateAgent(id, status, agents, req);
    const on = action === 'remote-on';
    if (id === 'claude') return this.claudeAlways(on, status, agents, req);
    if (!on && status.remote.state === 'on' && !req.force) {
      return confirm(`Turn off ${def.name} remote control? ${status.remote.app ? `You won't reach ${def.name} from ${status.remote.app} until it is on again.` : ''}`.trim());
    }
    const what =
      id === 'opencode'
        ? on
          ? `Publish opencode on the tailnet at port ${this.cfg.opencodePhonePort} (tailscale serve)`
          : `Remove opencode's tailnet address (port ${this.cfg.opencodePhonePort})`
        : `Run ${def.image.replace('.exe', '')} remote-control ${on ? 'start' : 'stop'}`;
    let standby = '';
    const run = async () => {
      const message = await agents.setRemote(id, on);
      if (agents.get(id)?.remote.state === 'standby') standby = message;
    };
    const steps: Step[] = [{ describe: what, run }];
    const done = on ? `${def.name} remote control is on.` : `${def.name} remote control is off.`;
    const result = await this.execute(`agent:${id}`, `${action} · ${def.name}`, steps, req.dryRun || this.cfg.dryRun ? done : () => standby || done, req);
    if (result.ok && on && def.remoteApp) return { ...result, link: { url: def.remoteApp.url, label: `Open ${def.remoteApp.name}` } };
    return result;
  }

  /** Claude Code's always-on remote control: its own program, kept running in one folder. */
  private async claudeAlways(on: boolean, status: AgentStatus, agents: Agents, req: ActionRequest): Promise<ActionResult> {
    const { name } = status;
    if (!on) {
      const busy = this.monitor.sessions.filter((s) => s.viaServer && s.busy).length;
      if (!req.force) {
        return confirm(`Turn off ${name} remote control?${busy ? ` Still working: ${busy}.` : ''}`);
      }
      const steps: Step[] = [{ describe: 'Close claude remote-control and the conversations it runs', run: async () => void (await agents.setRemote('claude', false)) }];
      return this.execute('agent:claude', `remote-off · ${name}`, steps, `${name} remote control is off.`, req);
    }

    const picked = this.pickFolder(agents, req.folder, req);
    if (picked.refused) return picked.refused;
    const { folder } = picked;
    const first = agents.asksFirst(folder);
    if (first && !req.admin) {
      return {
        ok: false,
        message:
          first === 'consent'
            ? 'The first time, Claude Code asks on the PC whether to turn on Remote Control. Turn it on from the PC once, then it also works from the phone.'
            : 'Claude Code doesn’t trust this folder yet. Open Claude Code in it once on the PC.',
      };
    }
    if (first) {
      // Its question can only be answered in a terminal. That one stays the running copy until it is closed.
      const spec: ResumeSpec = { cwd: folder, title: `${name} · Remote Control`, command: [agents.exe('claude')!, ...SERVER_ARGS] };
      const steps: Step[] = [{ describe: `Open Windows Terminal. ${describeLaunch(spec)}`, run: () => this.launch.inTerminal(spec, this.log) }];
      return this.execute('agent:claude', `remote-on · ${name}`, steps, 'Claude Code asks something first: answer y in the terminal window that just opened. Remote control stays on while that window is open.', req);
    }
    const steps: Step[] = [{ describe: `Run claude ${SERVER_ARGS.join(' ')} in ${folder}`, run: async () => void (await agents.setRemote('claude', true, folder)) }];
    const result = await this.execute('agent:claude', `remote-on · ${name}`, steps, `${name} remote control is on in ${baseName(folder) ?? folder}. Start new conversations there in the Claude app.`, req);
    if (!result.ok || req.dryRun || this.cfg.dryRun) return result;
    const url = agents.withSessions(this.monitor.sessions).find((a) => a.id === 'claude')?.remote.url;
    return url ? { ...result, link: { url, label: 'Open Claude' } } : result;
  }

  /** Updates the agent's program with the vendor's own updater. It goes on in the background: the agent's status says how it went. */
  private async updateAgent(id: AgentId, status: AgentStatus, agents: Agents, req: ActionRequest): Promise<ActionResult> {
    // Installing software on the PC is decided at the PC: there, or by a phone that was allowed to there.
    if (!req.admin && !req.updates) return { ok: false, message: `${status.name} can only be updated on the PC, or from a phone that is allowed to.` };
    const command = agents.updateCommand(id);
    if (!req.force && !req.dryRun) {
      const { version, update, vendor, name } = status;
      const open = agents.openSessions(id);
      return confirm(
        [
          update?.available ? `Update ${name} from ${version} to ${update.latest}?` : `Check for a newer ${name} and install it?`,
          `This runs ${vendor === name ? 'its' : `${vendor}’s`} own updater (${command}), which downloads and installs it.`,
          open ? `${open} open session${open === 1 ? ' keeps' : 's keep'} the old version until restarted.` : '',
        ]
          .filter(Boolean)
          .join(' '),
      );
    }
    let done = '';
    const steps: Step[] = [{ describe: `Run ${command}`, run: async () => void (done = await agents.update(id)) }];
    if (this.inFlight.has(`agent:${id}`)) return { ok: false, message: 'Already on it. Give it a few seconds.' };
    const work = this.execute(`agent:${id}`, `update · ${status.name}`, steps, () => done, req);
    if (req.dryRun || this.cfg.dryRun) return work;
    return { ok: true, message: `Updating ${status.name}. This can take a few minutes.` };
  }

  async session(key: string, action: SessionAction, req: ActionRequest): Promise<ActionResult> {
    const f = this.monitor.facts(key);
    const v = this.monitor.view(key);
    if (!f || !v) return { ok: false, message: 'That session is no longer listed.' };
    if (!v.actions.includes(action)) return { ok: false, message: `"${action}" is not available for this session right now.` };

    switch (action) {
      case 'dismiss':
        this.store.data.dismissed[key] = Date.now();
        this.store.save();
        this.monitor.refreshSoon(0);
        return { ok: true, message: 'Hidden from the list.' };
      case 'restart-app':
        return this.app('claude-desktop', 'restart', req);
      case 'start-app':
        return this.app('claude-desktop', 'start', req);
    }

    const resume = f.resume;
    if (!resume) return { ok: false, message: "I don't know which folder this session ran in, so I can't reopen it." };
    // Check before closing anything: a reconnect that cannot reopen would just end the session.
    if (!fs.existsSync(resume.cwd)) return { ok: false, message: `Can't reopen it: the folder ${resume.cwd} is not reachable. Nothing was closed.` };
    const steps: Step[] = [];
    if (action === 'reconnect') {
      if (f.alive && f.phase === 'busy' && !req.force) {
        return confirm('It is still working. Reconnecting stops the current step (the conversation is kept). Continue?');
      }
      if (f.alive) steps.push(this.killStep(f));
    } else if (f.alive) {
      return { ok: false, message: 'It is still running. Use Reconnect instead.' };
    }
    steps.push({ describe: `Open Windows Terminal. ${describeLaunch(resume)}`, run: () => this.launch.inTerminal(resume, this.log) });
    const done = 'Reopened in Windows Terminal with Remote Control on. It appears here in a few seconds.';
    return this.execute(key, `${action} · ${v.title}`, steps, done, req);
  }

  async app(id: AppId, action: AppAction, req: ActionRequest): Promise<ActionResult> {
    const aumid = this.monitor.appId;
    const proc = this.monitor.appProcess();
    const steps: Step[] = [];
    if (!aumid) return { ok: false, message: 'The Claude app is not installed.' };
    if (action === 'start' && proc) return { ok: false, message: 'The Claude app is already running.' };

    if (action === 'restart' && proc) {
      const busy = this.monitor.sessions.filter((s) => s.host === 'desktop' && s.busy).length;
      if (busy > 0 && !req.force) {
        return confirm(`${busy} Claude app session${busy > 1 ? 's are' : ' is'} still working. Restart the app anyway?`);
      }
      steps.push({
        describe: `Close the Claude app (process ${proc.pid} and its children)`,
        run: async () => {
          // Its sessions close on purpose: show them as "Stopped", not as crashes, until they run again.
          for (const s of this.monitor.sessions) if (s.host === 'desktop' && s.alive) this.monitor.markStopped(s.key);
          if (!(await killTree(proc.pid, 20000))) throw new Error('The Claude app did not close.');
          await sleep(1500);
        },
      });
    }
    steps.push({ describe: `Start the Claude app (${aumid})`, run: () => this.launch.packagedApp(aumid) });
    const done = action === 'start' ? 'Started the Claude app.' : 'Restarted the Claude app.';
    return this.execute(id, `${action} · ${id}`, steps, done, req);
  }

  private killStep(f: SessionFacts): Step {
    const pid = f.pid!;
    return {
      describe: `Close process ${pid} and anything it started`,
      run: async () => {
        this.monitor.markStopped(f.key); // closed on purpose: show "Stopped", not a crash
        if (!isAlive(pid)) return;
        if (!(await killTree(pid))) throw new Error(`Process ${pid} did not close.`);
      },
    };
  }

  private async execute(key: string, label: string, steps: Step[], done: string | (() => string), req: ActionRequest): Promise<ActionResult> {
    const plan = steps.map((s) => s.describe);
    if (req.dryRun || this.cfg.dryRun) return { ok: true, message: `Dry run, nothing was changed. ${typeof done === 'string' ? done : ''}`.trim(), plan };
    if (this.inFlight.has(key)) return { ok: false, message: 'Already on it. Give it a few seconds.' };
    this.inFlight.add(key);
    let result: ActionResult;
    try {
      for (const s of steps) {
        this.log.info(`[${req.by}] ${label}: ${s.describe}`);
        await s.run();
      }
      result = { ok: true, message: typeof done === 'string' ? done : done(), plan };
    } catch (e) {
      result = { ok: false, message: (e as Error).message, plan };
      this.log.warn(`[${req.by}] ${label} failed:`, (e as Error).message);
    } finally {
      this.inFlight.delete(key);
    }
    this.history.unshift({ at: Date.now(), target: key, action: label, ok: result.ok, message: result.message, by: req.by });
    this.history.length = Math.min(this.history.length, 30);
    this.emit('done', result);
    this.monitor.refreshSoon(1500);
    return result;
  }
}

function confirm(message: string): ActionResult {
  return { ok: false, needsConfirm: true, message };
}
