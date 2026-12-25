// The app's own window (helper/AppWindow.cs): opening and closing it. Where it can't be used, the page opens in the
// default browser instead.
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PACKAGED, type Config } from './config.ts';
import { INSTALLED_EXE, openUrl } from './install.ts';
import { writeJsonAtomic } from './util.ts';

/** What the window has to know. Packaged it is next to the program, so the Start menu and the taskbar can start it alone. */
export function windowConfig(cfg: Config): string {
  return PACKAGED ? path.join(path.dirname(cfg.paths.windowExe), 'window.json') : path.join(cfg.paths.data, 'window', 'window.json');
}

function usable(cfg: Config): boolean {
  return !!cfg.paths.windowExe && fs.existsSync(cfg.paths.windowExe);
}

/** Tells the window where the agent answers, and which program to start when it doesn't. */
export function writeWindowConfig(cfg: Config): void {
  if (!usable(cfg)) return;
  writeJsonAtomic(windowConfig(cfg), {
    url: `http://127.0.0.1:${cfg.adminPort}`,
    data: path.join(cfg.paths.data, 'window'),
    agent: PACKAGED && fs.existsSync(INSTALLED_EXE) ? INSTALLED_EXE : '',
  });
}

/** Shows the app, at a page like "#pc" if given. A window that is already open comes to the front. (`browser` is for tests.) */
export function openWindow(cfg: Config, page = '', browser = openUrl): void {
  const inBrowser = () => browser(`http://127.0.0.1:${cfg.adminPort}/${page}`);
  if (!usable(cfg)) return inBrowser();
  if (!fs.existsSync(windowConfig(cfg))) writeWindowConfig(cfg);
  const { AGENT_MONITOR_CHILD: _, ...env } = process.env;
  try {
    const child = spawn(cfg.paths.windowExe, ['--config', windowConfig(cfg), ...(page ? ['--page', page] : [])], { detached: true, stdio: 'ignore', env });
    child.on('error', inBrowser);
    child.unref();
  } catch {
    inBrowser(); // a damaged file: Windows refuses it right away
  }
}

/** Closes the window if it is open, and waits until it is gone: its files can be replaced then. */
export function closeWindow(cfg: Config): Promise<void> {
  if (!usable(cfg) || !fs.existsSync(windowConfig(cfg))) return Promise.resolve();
  return new Promise((resolve) => {
    try {
      execFile(cfg.paths.windowExe, ['--config', windowConfig(cfg), '--close'], { timeout: 12000, windowsHide: true }, () => resolve());
    } catch {
      resolve(); // a damaged file: it can't be open
    }
  });
}
