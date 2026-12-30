import type { PushSubscription } from 'web-push';
import { isLang, type Lang } from './i18n.ts';
import type { NotifyPrefs, Settings } from './types.ts';
import { readJsonFile, writeJsonAtomic } from './util.ts';

export interface Device {
  id: string;
  name: string;
  tokenHash: string;
  createdAt: number;
  lastSeenAt: number;
  userAgent?: string;
  /** Missing (paired before 0.7.0): a phone. A desktop is another Agent Monitor, limited to src/hosts/allowlist.ts. */
  kind?: 'phone' | 'desktop';
  /** Which installation a desktop is. */
  installationId?: string;
  /** This phone may also use the other computers this PC is paired with. Off unless turned on at the PC. */
  hosts?: boolean;
  /** A computer: it may add folders here that this PC doesn't know yet. A phone: it may make new ones. Off unless turned on at this PC. */
  folders?: boolean;
  /** This phone may update Agent Monitor and the agents. Off unless turned on at the PC. */
  updates?: boolean;
  /** This phone may see the files of the known folders, web pages that run there, and the agents' own conversations. Off unless turned on at the PC. */
  files?: boolean;
  /** The language of its pages, for push messages. Missing: English. */
  lang?: Lang;
  /** Where its notifications go: to its browser's push service, or (without `subscription`) to the Android app, which keeps a connection to this PC. */
  push?: { subscription?: PushSubscription; prefs: NotifyPrefs; updatedAt: number };
}

export interface StoreData {
  version: 1;
  vapid?: { publicKey: string; privateKey: string };
  devices: Device[];
  settings: Settings;
  /** Session key -> when the user dismissed it. */
  dismissed: Record<string, number>;
  /** Session key -> when Stop / Reconnect closed it from here (shown as "Stopped", not as a crash). */
  stopped: Record<string, number>;
  /** Claude session records ("pid:procStart") left by a process whose conversation went on in a newer one. */
  superseded: Record<string, number>;
  /** Claude Code's always-on remote control should be on in this folder. `pid`: the one that was started last. */
  claudeRemote?: { folder: string; pid?: number; at: number };
  /** Folders sessions were started in from here (normalized path -> path and when), newest kept. */
  launched: Record<string, { path: string; at: number }>;
}

export class Store {
  data: StoreData;
  private timer: NodeJS.Timeout | undefined;
  private readonly file: string;

  constructor(file: string, defaults: Settings) {
    this.file = file;
    const loaded = readJsonFile<Partial<StoreData>>(file);
    this.data = {
      version: 1,
      vapid: loaded?.vapid,
      devices: loaded?.devices ?? [],
      // Only known settings: files from older versions may carry ones that no longer exist.
      settings: {
        keepAwake: loaded?.settings?.keepAwake ?? defaults.keepAwake,
        autoReconnect: loaded?.settings?.autoReconnect ?? defaults.autoReconnect,
        startTailscale: loaded?.settings?.startTailscale ?? defaults.startTailscale,
        ...(typeof loaded?.settings?.newFoldersIn === 'string' ? { newFoldersIn: loaded.settings.newFoldersIn } : {}),
        ...(isLang(loaded?.settings?.language) ? { language: loaded.settings.language } : {}),
      },
      dismissed: loaded?.dismissed ?? {},
      stopped: loaded?.stopped ?? {},
      superseded: loaded?.superseded ?? {},
      claudeRemote: typeof loaded?.claudeRemote?.folder === 'string' ? loaded.claudeRemote : undefined,
      launched: loaded?.launched ?? {},
    };
  }

  /** Write soon; many changes in a row become one write. */
  save(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.saveNow();
    }, 200);
  }

  saveNow(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    writeJsonAtomic(this.file, this.data);
  }
}
