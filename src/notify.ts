import type http from 'node:http';
import os from 'node:os';
import webpush, { type PushSubscription } from 'web-push';
import type { Config } from './config.ts';
import { minutes } from './health.ts';
import { say, type Text } from './i18n.ts';
import type { Logger } from './log.ts';
import type { Device, Store } from './store.ts';
import { PROBLEM_HEALTHS, type NotifyPrefs, type SessionView } from './types.ts';

export interface PushPayload {
  title: Text;
  body: Text;
  tag?: string;
  url?: string;
}

export const DEFAULT_PREFS: NotifyPrefs = { problems: true, system: true, workspace: true, hosts: true };

const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX = 30;
/** Without a limit, a connection that hangs would lose the push without a word in the log. */
const SEND_TIMEOUT_MS = 30_000;

/** For the Android app: how much is kept for a phone that is out of reach, and how often its connection is tested. */
const KEEP_MAX = 20;
const KEEP_MS = 6 * 3600_000;
const PING_MS = 2 * 60_000;

/** The Android app's connection and what was sent to it lately, so that nothing is lost when it connects again. */
interface AppLine {
  res?: http.ServerResponse;
  kept: { id: number; at: number; data: string }[];
}

const PROBLEM_LABEL: Record<string, string> = {
  dead: 'Stopped unexpectedly.',
  'rc-lost': 'Remote Control lost.',
};

export class Notifier {
  private initialized = false;
  /** Session key -> the problem we already notified about ("health:since"). */
  private readonly alerted = new Map<string, string>();
  private sentAt: number[] = [];
  private readonly lines = new Map<string, AppLine>();
  private lastId = 0;
  private readonly cfg: Config;
  private readonly store: Store;
  private readonly log: Logger;

  constructor(cfg: Config, store: Store, log: Logger) {
    this.cfg = cfg;
    this.store = store;
    this.log = log;
  }

  init(): void {
    if (!this.store.data.vapid) {
      this.store.data.vapid = webpush.generateVAPIDKeys();
      this.store.saveNow();
    }
    const { publicKey, privateKey } = this.store.data.vapid;
    webpush.setVapidDetails(this.cfg.vapidSubject, publicKey, privateKey);
  }

  get publicKey(): string {
    return this.store.data.vapid!.publicKey;
  }

  /** Without a subscription: the Android app, which listens on `listen`. */
  subscribe(device: Device, subscription: PushSubscription | undefined, prefs?: Partial<NotifyPrefs>): void {
    device.push = { subscription, prefs: { ...DEFAULT_PREFS, ...(device.push?.prefs ?? {}), ...(prefs ?? {}) }, updatedAt: Date.now() };
    this.store.saveNow();
  }

  unsubscribe(device: Device): void {
    delete device.push;
    this.drop(device.id);
    this.store.saveNow();
  }

  /** The Android app connects. `after`: the last message it got; what came later is sent again. */
  listen(device: Device, res: http.ServerResponse, after: number): void {
    const line = this.line(device.id);
    line.res?.end();
    line.res = res;
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive' });
    res.write(`: ${device.name.replace(/[^\w ]/g, '')}\n\n`);
    const ping = setInterval(() => res.write(`: ping ${Date.now()}\n\n`), PING_MS);
    res.on('close', () => {
      clearInterval(ping);
      if (line.res === res) line.res = undefined;
    });
    for (const m of line.kept) if (m.id > after && Date.now() - m.at < KEEP_MS) res.write(`id: ${m.id}\ndata: ${m.data}\n\n`);
  }

  /** Its access or its notifications were taken away. */
  drop(id: string): void {
    this.lines.get(id)?.res?.end();
    this.lines.delete(id);
  }

  private line(id: string): AppLine {
    let line = this.lines.get(id);
    if (!line) this.lines.set(id, (line = { kept: [] }));
    return line;
  }

  private toApp(id: string, data: string): void {
    const line = this.line(id);
    const m = { id: (this.lastId = Math.max(Date.now(), this.lastId + 1)), at: Date.now(), data };
    line.kept = [...line.kept, m].slice(-KEEP_MAX);
    line.res?.write(`id: ${m.id}\ndata: ${data}\n\n`);
  }

  setPrefs(device: Device, prefs: Partial<NotifyPrefs>): void {
    if (!device.push) return;
    device.push.prefs = { ...device.push.prefs, ...prefs };
    this.store.saveNow();
  }

  /** Sends to every device that wants this category (or only to `only`), to each in its language. */
  async send(category: keyof NotifyPrefs, payload: PushPayload, only?: Device): Promise<{ sent: number; failed: number }> {
    const now = Date.now();
    this.sentAt = this.sentAt.filter((t) => now - t < RATE_WINDOW_MS);
    if (!only && this.sentAt.length >= RATE_MAX) {
      this.log.warn('push rate limit reached, dropping:', say(payload.title));
      return { sent: 0, failed: 0 };
    }
    // A category added after the phone subscribed counts as on until the phone turns it off.
    const mayKnow = (d: Device) => category !== 'hosts' || (d.hosts === true && d.kind !== 'desktop');
    const targets = (only ? [only] : this.store.data.devices).filter((d) => d.push && (only || (mayKnow(d) && (d.push.prefs[category] ?? DEFAULT_PREFS[category]))));
    let sent = 0;
    let failed = 0;
    await Promise.all(
      targets.map(async (d) => {
        try {
          const message = JSON.stringify({ ...payload, title: say(payload.title, d.lang), body: say(payload.body, d.lang) });
          if (!d.push!.subscription) this.toApp(d.id, message);
          else await webpush.sendNotification(d.push!.subscription, message, { TTL: 6 * 3600, urgency: 'high', timeout: SEND_TIMEOUT_MS });
          sent++;
        } catch (e) {
          failed++;
          const status = (e as { statusCode?: number }).statusCode;
          this.log.warn(`push to ${d.name} failed (${status ?? 'network'}):`, (e as Error).message);
          if (status === 404 || status === 410) {
            delete d.push; // the phone dropped this subscription
            this.store.save();
          }
        }
      }),
    );
    if (sent) {
      this.sentAt.push(now);
      // Accepted by the push service. Whether the phone then shows it can't be seen from here.
      this.log.info(`push sent to ${sent} of ${targets.length}:`, say(payload.title));
    }
    return { sent, failed };
  }

  /** Called after every scan: alert on problems that have lasted long enough (except those auto-reconnect handles). */
  onUpdate(sessions: SessionView[], handledElsewhere: ReadonlySet<string> = new Set()): void {
    const now = Date.now();
    const current = new Set<string>();
    for (const s of sessions) {
      if (!PROBLEM_HEALTHS.has(s.health) || !s.notify || handledElsewhere.has(s.key)) continue;
      current.add(s.key);
      const id = `${s.health}:${s.healthSince}`;
      if (this.alerted.get(s.key) === id) continue;
      // Problems that were already there when the agent started are shown, not pushed.
      if (!this.initialized) {
        this.alerted.set(s.key, id);
        continue;
      }
      if (now - s.healthSince < this.cfg.alertDelaySeconds * 1000) continue;
      this.alerted.set(s.key, id);
      void this.send('problems', problemPayload(s));
    }
    for (const key of this.alerted.keys()) if (!current.has(key)) this.alerted.delete(key);
    this.initialized = true;
  }

  /** An agent's always-on remote control went from on to off or failing, without an action from here. */
  onAgentRemote(c: { id: string; name: string; from: string; to: string; detail?: string; expected: boolean; always?: boolean }): boolean {
    // Claude Code's sessions have alerts of their own; `always`: its always-on remote control is meant.
    if (c.expected || (c.id === 'claude' && !c.always) || c.from !== 'on' || c.to === 'on' || c.to === 'standby' || c.to === 'starting') return false;
    const now = c.to === 'error' ? 'It was on and now has an error.' : c.to === 'off' ? 'It was on and now is off.' : 'It was on and now can’t be checked.';
    void this.send('problems', {
      title: `${c.name} remote control stopped`,
      body: `${now}${c.detail ? ` ${c.detail}` : ''}`,
      tag: `agent:${c.id}`,
      url: '/#agents',
    });
    return true;
  }

  onWake(sleptMs: number, sessions: SessionView[]): void {
    const problems = sessions.filter((s) => PROBLEM_HEALTHS.has(s.health)).length;
    void this.send('system', {
      title: `${os.hostname()} woke up`,
      body: `It was asleep for ${minutes(sleptMs)}. ${summary(sessions, problems)}`,
      tag: 'system',
      url: '/',
    });
  }

  /** After a reboot, tell the phone the PC is reachable again. */
  onStart(sessions: SessionView[]): void {
    if (os.uptime() > 15 * 60) return;
    const problems = sessions.filter((s) => PROBLEM_HEALTHS.has(s.health)).length;
    void this.send('system', { title: `${os.hostname()} is back online`, body: summary(sessions, problems), tag: 'system', url: '/' });
  }
}

export function sessionUrl(s: { key: string }): string {
  return `/#s=${encodeURIComponent(s.key)}`;
}

function summary(sessions: SessionView[], problems: number): string {
  const live = sessions.filter((s) => s.alive).length;
  return `${live} session${live === 1 ? '' : 's'} running${problems ? `, ${problems} need${problems === 1 ? 's' : ''} attention` : ''}.`;
}

export function problemPayload(s: SessionView): PushPayload {
  return {
    title: { name: s.title },
    body: `${PROBLEM_LABEL[s.health] ?? `${s.health}.`} ${s.detail}`,
    tag: s.key,
    url: sessionUrl(s),
  };
}
