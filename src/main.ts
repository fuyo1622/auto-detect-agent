import { spawn, type ChildProcess } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Actions } from './actions.ts';
import { ClaudeServer } from './agents/claude-server.ts';
import { Agents, type RemoteChange, type VersionChange, viaNode } from './agents/registry.ts';
import { AutoReconnect } from './auto.ts';
import { KeepAwake } from './awake.ts';
import { CLI_COMMANDS, runCliCommand } from './cli.ts';
import { loadConfig, PACKAGED, ROOT, type Config } from './config.ts';
import { install, installUpdate, isInstalledCopy, messageBox, startAtSignIn, startInstalled, uninstall, unpackAssets, waitForAgent } from './install.ts';
import { say, systemLang } from './i18n.ts';
import { detectClaudeAppId } from './launch.ts';
import { createLogger, type Logger } from './log.ts';
import { Monitor } from './monitor.ts';
import { Notifier } from './notify.ts';
import { DevServers } from './dev-servers.ts';
import { FileView } from './file-view.ts';
import { pagesAddress, Pages } from './pages.ts';
import { Pairing } from './pairing.ts';
import { ProcHelper } from './proc/helper.ts';
import { Servers } from './server.ts';
import { Store } from './store.ts';
import { Tailscale } from './tailscale.ts';
import { SelfUpdater } from './update.ts';
import { sleep } from './util.ts';
import { VERSION } from './version.ts';
import { closeWindow, openWindow, windowConfig, writeWindowConfig } from './window.ts';
import { runPermissionMcp } from './workspace/permission-mcp.ts';
import { Workspace } from './workspace/service.ts';

const args = process.argv.slice(2);
const command = args.find((a) => !a.startsWith('-'));
const background = args.includes('--background');

const USAGE = `Agent Monitor ${VERSION}
  (no arguments)   install this copy, or open the installed one
  --background     run in the background (what the sign-in shortcut does)
  --foreground     run in this console (Ctrl+C to stop)
  status | pair | stop
  install | uninstall [--purge] [--quiet]
  mcp-permission   (started by the workspace for Claude Code's permission prompts)`;

async function entry(): Promise<void> {
  // Claude Code starts this for one workspace turn: answer on stdio and exit, nothing else.
  if (command === 'mcp-permission') {
    await runPermissionMcp();
    process.exit(0);
  }
  const cfg = loadConfig();

  if (command && CLI_COMMANDS.has(command)) process.exit(await runCliCommand(cfg, command));
  if (command === 'install' || command === 'uninstall') process.exit(await installCommand(cfg, command));
  if (command) {
    console.log(USAGE);
    process.exit(1);
  }

  // Double-click or Start menu: set up this copy, or show the running one.
  if (PACKAGED && !background && !args.includes('--foreground') && !process.env.AGENT_MONITOR_CHILD) process.exit(await openOrInstall(cfg));

  if (background && !process.env.AGENT_MONITOR_CHILD) {
    // Relaunch without a console window and return right away (used by autostart).
    const self = PACKAGED ? [] : [fileURLToPath(import.meta.url)];
    const child = spawn(process.execPath, [...self, ...args], {
      cwd: ROOT,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, AGENT_MONITOR_CHILD: '1' },
    });
    child.unref();
    console.log(`Agent Monitor is starting in the background (pid ${child.pid}).`);
    process.exit(0);
  }

  await runAgent(cfg);
}

/** Setting up and removing have no page to translate what they say: the language that was picked, or that of Windows. */
function inOwnLanguage(cfg: Config): (text: string) => string {
  const lang = new Store(path.join(cfg.paths.data, 'state.json'), cfg.defaults).data.settings.language ?? systemLang();
  return (text) => say(text, lang);
}

async function installCommand(cfg: Config, which: 'install' | 'uninstall'): Promise<number> {
  const update = which === 'install' && args.includes('--update'); // started by the version that downloaded this one
  const quiet = update || args.includes('--quiet');
  const own = inOwnLanguage(cfg);
  try {
    if (update) {
      const log = createLogger(path.join(cfg.paths.data, 'agent.log'), false, false);
      return (await installUpdate(cfg, (s) => log.info('update:', s))) ? 0 : 1;
    }
    if (which === 'install') await install(cfg, (s) => console.log(own(s)), !quiet);
    else {
      let said = '';
      await uninstall(cfg, { purge: args.includes('--purge') }, (s) => console.log((said = own(s))));
      // From Settings > Apps there is no console to read the result in.
      if (!quiet) await messageBox(said);
    }
    return 0;
  } catch (e) {
    console.error(own((e as Error).message));
    if (!quiet) await messageBox(own((e as Error).message));
    return 1;
  }
}

async function openOrInstall(cfg: Config): Promise<number> {
  const own = inOwnLanguage(cfg);
  try {
    if (!isInstalledCopy()) {
      console.log(own(`Setting up Agent Monitor ${VERSION}...`));
      await install(cfg, (s) => console.log(own(s)));
      await sleep(4000); // time to read the console before it closes
      return 0;
    }
    if (!(await isRunning(cfg))) {
      startInstalled();
      if (!(await waitForAgent(cfg.adminPort, 30000))) throw new Error('Agent Monitor did not start.');
    }
    openWindow(cfg);
    return 0;
  } catch (e) {
    console.error(own((e as Error).message));
    await messageBox(own((e as Error).message));
    return 1;
  }
}

async function runAgent(cfg: Config): Promise<void> {
  const log = createLogger(path.join(cfg.paths.data, 'agent.log'), !background, args.includes('--verbose'));
  const version = VERSION;

  if (await isRunning(cfg)) {
    log.info(`Agent Monitor is already running (http://127.0.0.1:${cfg.adminPort}).`);
    process.exit(0);
  }
  unpackAssets(cfg, (...a) => log.warn(...a));
  try {
    writeWindowConfig(cfg);
  } catch (e) {
    log.warn('the window could not be set up:', (e as Error).message);
  }

  const store = new Store(path.join(cfg.paths.data, 'state.json'), cfg.defaults);
  const helper = new ProcHelper({ exe: cfg.paths.helperExe, source: cfg.paths.helperSource, log });
  await helper.start();

  const monitor = new Monitor(cfg, store, helper, log);
  const notifier = new Notifier(cfg, store, log);
  notifier.init();
  const pairing = new Pairing(store);
  const tailscale = new Tailscale(cfg.phonePort, log, { dir: cfg.paths.tailscale });
  const awake = new KeepAwake(helper, store, log);
  const claudeServer: ClaudeServer = new ClaudeServer({ cfg, store, log, exe: () => agents.exe('claude'), scan: () => monitor.claudeServers(), sessions: () => monitor.sessions, markStopped: (key) => monitor.markStopped(key), via: viaNode });
  const agents: Agents = new Agents({ cfg, store, log, tailscale, sessions: () => monitor.sessions, claudeServer, codexAppOpen: () => monitor.codexApp });
  monitor.agentRemoteOn = (id) => agents.get(id)?.remote.state === 'on';
  const actions = new Actions(cfg, monitor, store, log, undefined, agents);
  const auto = new AutoReconnect(store, actions, notifier, log);
  const startedAt = Date.now();

  let workspace: Workspace | undefined;
  try {
    workspace = new Workspace({
      cfg,
      log,
      agents,
      version,
      claudeApp: () => !!monitor.appId,
      notify: (p) => void notifier.send(p.kind === 'host' ? 'hosts' : 'workspace', { title: p.title, body: p.body, tag: p.tag, url: p.url }),
    });
  } catch (e) {
    log.error('the AI workspace could not start (the monitor keeps running):', e);
  }

  const known = () => workspace?.knownFolders() ?? [];
  const files = new FileView(known);
  const devServers = new DevServers({ byIds: (pids) => helper.byIds(pids), known, notPorts: () => [cfg.phonePort, cfg.adminPort, cfg.pagesPort] });
  const pages = new Pages({
    port: cfg.pagesPort,
    files,
    servers: devServers,
    log,
    allowed: (id) => id === undefined || !!store.data.devices.find((d) => d.id === id)?.files,
    publish: () => pagesAddress(cfg, tailscale),
  });

  const updater = new SelfUpdater({ cfg, log, version, installed: isInstalledCopy() });

  let tray: ChildProcess | undefined;
  let stopping = false;
  const shutdown = async (why: string) => {
    if (stopping) return;
    stopping = true;
    log.info(`stopping (${why})`);
    monitor.stop();
    agents.stop();
    updater.stop();
    const closing = Promise.all([servers.close(), closeWindow(cfg)]);
    await awake.release();
    helper.stop();
    tray?.kill();
    store.saveNow();
    await closing; // the workspace waits at most a few seconds for running replies to record that they stopped
    setTimeout(() => process.exit(0), 300);
  };

  const servers = new Servers({
    cfg,
    log,
    store,
    monitor,
    actions,
    agents,
    notifier,
    pairing,
    tailscale,
    awake,
    version,
    startedAt,
    helperMode: () => helper.mode,
    shutdown: () => void shutdown('requested'),
    startAtSignIn: isInstalledCopy() ? (on) => startAtSignIn(on) : undefined,
    updater,
    workspace,
    look: workspace && { files, servers: devServers, pages },
  });
  try {
    await servers.listen();
  } catch (e) {
    log.error(`cannot listen on ports ${cfg.adminPort}/${cfg.phonePort}:`, (e as Error).message);
    process.exit(1);
  }

  monitor.on('update', (sessions) => {
    servers.broadcast();
    notifier.onUpdate(sessions, auto.onUpdate(sessions));
    void awake.update(sessions);
    void claudeServer.keep();
    workspace?.claudeApp.seen(sessions);
  });
  claudeServer.onLost = (detail) => void notifier.onAgentRemote({ id: 'claude', name: 'Claude Code', from: 'on', to: 'error', detail, expected: false, always: true });
  monitor.on('wake', (sleptMs: number) => {
    log.info(`PC woke up after ${Math.round(sleptMs / 60000)} min`);
    void tailscale.refresh(true);
    claudeServer.retryNow();
    // Give sessions a moment to reconnect on their own before summarizing.
    setTimeout(() => notifier.onWake(sleptMs, monitor.sessions), 20000);
  });
  monitor.once('update', (sessions) => notifier.onStart(sessions));
  agents.on('update', () => servers.broadcast());
  agents.on('version-changed', (c: VersionChange) => {
    if (c.id === 'claude') claudeServer.renew();
  });
  agents.on('remote-changed', (c: RemoteChange) => {
    log.info(`${c.name} remote control: ${c.from} -> ${c.to}${c.expected ? ' (from here)' : ''}`);
    notifier.onAgentRemote(c);
  });

  monitor.appId = await detectClaudeAppId();
  log.info('Claude app:', monitor.appId ?? 'not installed');
  monitor.start();
  updater.start();
  void tailscale.refresh(true).then((s) => {
    log.info('tailscale:', s.installed ? (s.serving ? s.url : s.state) : 'not installed');
    agents.start(); // opencode's phone address needs Tailscale's state
    if (!store.data.settings.startTailscale || !s.installed || s.running) return;
    if (cfg.dryRun) return log.info('dry run: would start Tailscale');
    void tailscale.start(true).then(
      (r) => {
        log.info('started Tailscale by itself:', r.message);
        servers.broadcast();
      },
      (e) => log.warn('Tailscale could not be started:', (e as Error).message),
    );
  });
  setInterval(() => void tailscale.refresh(), 60000).unref();

  if (cfg.tray && !args.includes('--no-tray')) tray = startTray(cfg, log);

  process.on('SIGINT', () => void shutdown('Ctrl+C'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGBREAK', () => void shutdown('SIGBREAK'));
  process.on('uncaughtException', (e) => log.error('uncaught:', e));
  process.on('unhandledRejection', (e) => log.error('unhandled rejection:', e));

  log.info(`Agent Monitor ${version} running. Dashboard: http://127.0.0.1:${cfg.adminPort}  Phone port: ${cfg.listenHost}:${cfg.phonePort}`);
}

function startTray(cfg: Config, log: Logger): ChildProcess | undefined {
  try {
    const child = spawn(
      'powershell.exe',
      [
        '-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', cfg.paths.trayScript,
        '-AdminUrl', `http://127.0.0.1:${cfg.adminPort}`,
        '-AgentPid', String(process.pid),
        '-LogPath', path.join(cfg.paths.data, 'agent.log'),
        ...(cfg.paths.windowExe ? ['-WindowExe', cfg.paths.windowExe, '-WindowConfig', windowConfig(cfg)] : []),
        // The installed exe can remove itself; from source there is nothing to uninstall.
        ...(PACKAGED ? ['-ExePath', process.execPath] : []),
      ],
      { windowsHide: true, stdio: 'ignore' },
    );
    child.on('exit', (code) => log.info('tray icon exited', code ?? ''));
    return child;
  } catch (e) {
    log.warn('tray icon failed to start:', (e as Error).message);
    return undefined;
  }
}

/** Another agent already answers on the PC-only port. */
function isRunning(cfg: Config): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: cfg.adminPort, path: '/api/whoami', timeout: 1500 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

void entry();
