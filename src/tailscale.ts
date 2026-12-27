import fs from 'node:fs';
import path from 'node:path';
import { openProgram, runCli } from './launch.ts';
import type { Logger } from './log.ts';
import { sleep } from './util.ts';

export interface TailscaleStatus {
  installed: boolean;
  /** Logged in and connected. */
  running: boolean;
  state?: string;
  /** What is missing when it is installed but not connected. Signing in and approving happen in Tailscale itself. */
  needs?: 'start' | 'login' | 'approval';
  dnsName?: string;
  /** `tailscale serve` forwards HTTPS to the phone port. */
  serving: boolean;
  url?: string;
  /** HTTPS port on the tailnet -> local address it forwards to, for every `tailscale serve` entry. */
  proxies?: Record<string, string>;
  checkedAt: number;
}

export interface TailscaleOptions {
  /** Folder of Tailscale's programs. Empty: where its installer puts them, or PATH. */
  dir?: string;
  /** Opens a program the way a double click does. */
  open?: (file: string) => Promise<void>;
  pollMs?: number;
  /** How long "sign in" or "approve" must last while it starts before it is believed. */
  settleMs?: number;
  timeoutMs?: number;
}

/** Finds Tailscale and whether `tailscale serve` already publishes the phone port to the tailnet; starts it when asked. */
export class Tailscale {
  status: TailscaleStatus = { installed: false, running: false, serving: false, checkedAt: 0 };
  private exe: string | undefined;
  private checking: Promise<TailscaleStatus> | undefined;
  private startingNow: Promise<{ ok: boolean; message: string }> | undefined;
  private byHand = false;
  private readonly port: number;
  private readonly log: Logger;
  private readonly o: Required<TailscaleOptions>;

  constructor(port: number, log: Logger, options: TailscaleOptions = {}) {
    this.port = port;
    this.log = log;
    this.o = { dir: '', open: openProgram, pollMs: 1000, settleMs: 5000, timeoutMs: 45000, ...options };
  }

  async refresh(force = false): Promise<TailscaleStatus> {
    const fresh = () => !force && Date.now() - this.status.checkedAt < 60000;
    if (fresh()) return this.status;
    // A check that is already under way may have missed what this caller just changed.
    if (this.checking) await this.checking;
    if (fresh()) return this.status;
    this.checking ??= this.check()
      .then((s) => (this.status = s))
      .finally(() => (this.checking = undefined));
    return this.checking;
  }

  /** It is being started from here right now. */
  get starting(): boolean {
    return !!this.startingNow;
  }

  /**
   * Opens Tailscale's own app, which starts its service (no administrator needed), and waits until this PC is
   * connected. Signing in stays with Tailscale: this only says when it is needed. By itself (`auto`) it doesn't undo
   * a "Disconnect" that was chosen in Tailscale; a click does, also while an automatic start is still under way.
   */
  start(auto = false): Promise<{ ok: boolean; message: string }> {
    if (!auto) this.byHand = true;
    this.startingNow ??= this.connect().finally(() => {
      this.startingNow = undefined;
      this.byHand = false;
    });
    return this.startingNow;
  }

  private async connect(): Promise<{ ok: boolean; message: string }> {
    const exe = this.findExe();
    if (!exe) return { ok: false, message: 'Tailscale is not installed on this PC.' };
    const connected = () => ({ ok: true, message: this.status.url ? `Tailscale is connected. Phone address: ${this.status.url}` : 'Tailscale is connected.' });
    if ((await this.refresh(true)).running) return connected();
    const app = path.join(path.dirname(exe), 'tailscale-ipn.exe');
    if (!fs.existsSync(app)) return { ok: false, message: 'Tailscale’s app was not found next to its command line program.' };
    this.log.info('starting Tailscale:', app, `(it was: ${this.status.state})`);
    // Also when only the service runs: without its app (or "run unattended") Tailscale disconnects this PC.
    await this.o.open(app);

    const opened = Date.now();
    let turnedOn = false;
    let since = opened;
    let last = this.status.state;
    while (Date.now() - opened < this.o.timeoutMs) {
      await sleep(this.o.pollMs);
      const s = await this.refresh(true);
      if (s.running) {
        this.log.info('tailscale: connected', s.url ?? '');
        return connected();
      }
      if (s.state !== last) [last, since] = [s.state, Date.now()];
      // "Disconnect" was chosen in Tailscale earlier. Without flags, `up` only connects: it changes no setting.
      if (s.state === 'Stopped' && !turnedOn && this.byHand) {
        turnedOn = true;
        const r = await runCli(exe, ['up'], 20000);
        this.log.info('tailscale up:', r.code === 0 ? 'ok' : r.stderr.trim().split('\n')[0] || r.error);
        continue;
      }
      // While it starts it can say this for a moment even when it is signed in.
      if (Date.now() - since < this.o.settleMs) continue;
      if (s.state === 'Stopped' && !this.byHand) return { ok: false, message: 'Tailscale is open, but it was disconnected there.' };
      if (s.needs === 'login') return { ok: false, message: 'Tailscale is open, but you need to sign in: use its icon next to the clock.' };
      if (s.needs === 'approval') return { ok: false, message: 'Tailscale is open, but this PC still has to be approved in the Tailscale admin console.' };
    }
    this.log.warn('tailscale did not connect in time:', last);
    return { ok: false, message: 'Tailscale was opened but is not connected yet. Look at its icon next to the clock.' };
  }

  /** Publishes the phone port as https://<pc>.<tailnet>.ts.net (tailnet only, not the internet). */
  async enableServe(): Promise<{ ok: boolean; message: string }> {
    const exe = this.findExe();
    if (!exe) return { ok: false, message: 'Tailscale is not installed on this PC.' };
    const r = await runCli(exe, ['serve', '--bg', '--https=443', `http://127.0.0.1:${this.port}`], 60000);
    const out = (r.stdout + '\n' + r.stderr).trim();
    this.log.info('tailscale serve:', out);
    await this.refresh(true);
    if (this.status.serving) return { ok: true, message: `Phone address: ${this.status.url}` };
    return { ok: false, message: out || r.error || 'tailscale serve failed' };
  }

  /**
   * Publishes another local server on the tailnet at https://<pc>.<tailnet>.ts.net:<httpsPort> (tailnet only), or
   * removes that entry when `target` is undefined.
   */
  async serveOther(httpsPort: number, target: string | undefined): Promise<{ ok: boolean; message: string }> {
    if (httpsPort === 443) return { ok: false, message: 'Port 443 is the phone address of Agent Monitor itself.' };
    const exe = this.findExe();
    if (!exe) return { ok: false, message: 'Tailscale is not installed on this PC.' };
    const args = target ? ['serve', '--bg', `--https=${httpsPort}`, target] : ['serve', `--https=${httpsPort}`, 'off'];
    const r = await runCli(exe, args, 60000);
    const out = (r.stdout + '\n' + r.stderr).trim();
    this.log.info(`tailscale ${args.join(' ')}:`, out);
    await this.refresh(true);
    const now = this.status.proxies?.[String(httpsPort)];
    if (target ? now === target : now === undefined) return { ok: true, message: out.split('\n')[0] || 'Done.' };
    return { ok: false, message: out || r.error || 'tailscale serve failed' };
  }

  private findExe(): string | undefined {
    if (this.exe && fs.existsSync(this.exe)) return this.exe;
    const candidates = [
      ...(this.o.dir ? [path.join(this.o.dir, 'tailscale.exe')] : []),
      path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Tailscale', 'tailscale.exe'),
      path.join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Tailscale', 'tailscale.exe'),
      ...(process.env.PATH ?? '').split(';').filter(Boolean).map((d) => path.join(d, 'tailscale.exe')),
    ];
    this.exe = candidates.find((c) => fs.existsSync(c));
    return this.exe;
  }

  private async check(): Promise<TailscaleStatus> {
    const now = Date.now();
    const exe = this.findExe();
    if (!exe) return { installed: false, running: false, serving: false, checkedAt: now };
    const st = await runCli(exe, ['status', '--json'], 15000);
    let state: string | undefined;
    let dnsName: string | undefined;
    try {
      const j = JSON.parse(st.stdout);
      state = j.BackendState;
      dnsName = typeof j.Self?.DNSName === 'string' ? j.Self.DNSName.replace(/\.$/, '') : undefined;
    } catch {
      // e.g. "failed to connect to local tailscaled" when the Tailscale service is not running.
      state = st.stdout.trim().split('\n')[0] || st.stderr.trim().split('\n')[0] || st.error;
    }
    const running = state === 'Running';
    let serving = false;
    let proxies: Record<string, string> | undefined;
    if (running) {
      const sv = await runCli(exe, ['serve', 'status', '--json'], 15000);
      proxies = parseServeProxies(sv.stdout);
      // The phone port must be what https://<pc> (port 443) forwards to.
      const main = proxies['443'];
      serving = main !== undefined ? isLocalPort(main, this.port) : sv.stdout.replace(/\s/g, '').includes(`127.0.0.1:${this.port}`);
    }
    return {
      installed: true,
      running,
      state,
      needs: running ? undefined : state === 'NeedsLogin' ? 'login' : state === 'NeedsMachineAuth' ? 'approval' : 'start',
      dnsName,
      serving,
      url: serving && dnsName ? `https://${dnsName}` : undefined,
      proxies,
      checkedAt: now,
    };
  }
}

/** `tailscale serve status --json`: Web["host:port"].Handlers["/"].Proxy for each HTTPS port. */
export function parseServeProxies(json: string): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    const web = JSON.parse(json)?.Web ?? {};
    for (const [hostPort, cfg] of Object.entries<any>(web)) {
      const port = /:(\d+)$/.exec(hostPort)?.[1];
      const proxy = cfg?.Handlers?.['/']?.Proxy;
      if (port && typeof proxy === 'string') out[port] = proxy;
    }
  } catch {
    /* no serve entries, or older output */
  }
  return out;
}

export function isLocalPort(target: string, port: number): boolean {
  return new RegExp(`^(https?://)?(127\\.0\\.0\\.1|localhost):${port}/?$`, 'i').test(target);
}
