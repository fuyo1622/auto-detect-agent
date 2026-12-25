// Builds the app's window (helper/AppWindow.cs) into a folder. Used by `npm run build`, and by `npm run window` for
// running from source (bin/window). Microsoft's WebView2 library is fetched once from nuget.org, in a pinned version
// that has to match a pinned hash, and kept in vendor/ (not in git).
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERSION = '1.0.4402.50';
const SHA512 = '424rmGU0W+m74G3HM6s+MvPDZa8hGdIsU87vRgVDkzKg67q5Hp2t7quzdEXWqh1KkofUHkcgwHj2dZts1fDR0Q==';
const URL_ = `https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/${VERSION}/microsoft.web.webview2.${VERSION}.nupkg`;
/** What the window needs next to it, from where in the package. */
const PARTS: Record<string, string> = {
  'Microsoft.Web.WebView2.Core.dll': 'lib/net462/Microsoft.Web.WebView2.Core.dll',
  'Microsoft.Web.WebView2.WinForms.dll': 'lib/net462/Microsoft.Web.WebView2.WinForms.dll',
  'WebView2Loader.dll': 'runtimes/win-x64/native/WebView2Loader.dll',
  'WebView2-LICENSE.txt': 'LICENSE.txt',
  'WebView2-NOTICE.txt': 'NOTICE.txt',
};
export const WINDOW_EXE = 'AgentMonitorApp.exe';

async function library(): Promise<string> {
  const dir = path.join(ROOT, 'vendor', `webview2-${VERSION}`);
  const pkg = path.join(dir, 'package.nupkg');
  const good = () => fs.existsSync(pkg) && crypto.createHash('sha512').update(fs.readFileSync(pkg)).digest('base64') === SHA512;
  if (!good()) {
    console.log(`  fetching Microsoft.Web.WebView2 ${VERSION} from nuget.org (9.8 MB, once)`);
    const res = await fetch(URL_);
    if (!res.ok) throw new Error(`nuget.org answered ${res.status}`);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(pkg, Buffer.from(await res.arrayBuffer()));
    if (!good()) {
      fs.rmSync(pkg);
      throw new Error('The WebView2 package does not have the expected hash, so it was not used.');
    }
  }
  const files = path.join(dir, 'files');
  if (!Object.values(PARTS).every((f) => fs.existsSync(path.join(files, f)))) {
    fs.mkdirSync(files, { recursive: true });
    const tar = path.join(process.env.WINDIR ?? 'C:\\Windows', 'System32', 'tar.exe'); // reads zip files too
    execFileSync(tar, ['-xf', pkg, '-C', files, ...Object.values(PARTS)], { stdio: 'inherit' });
  }
  return files;
}

/** Compiles the window into `out`, with the files it needs. Returns their names. */
export async function buildWindow(out: string, version: string): Promise<string[]> {
  const files = await library();
  fs.mkdirSync(out, { recursive: true });
  for (const [name, from] of Object.entries(PARTS)) fs.copyFileSync(path.join(files, from), path.join(out, name));
  const info = path.join(out, 'version.cs');
  fs.writeFileSync(info, `using System.Reflection;\n[assembly: AssemblyVersion("${version}.0")]\n[assembly: AssemblyFileVersion("${version}.0")]\n[assembly: AssemblyInformationalVersion("${version}")]\n`);
  const csc = path.join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  execFileSync(
    csc,
    [
      '-nologo', '-codepage:65001', '-optimize+', '-warnaserror+', '-target:winexe', '-platform:x64', `-out:${path.join(out, WINDOW_EXE)}`,
      `-win32icon:${path.join(ROOT, 'assets', 'app.ico')}`, `-win32manifest:${path.join(ROOT, 'helper', 'AppWindow.manifest')}`,
      `-r:${path.join(out, 'Microsoft.Web.WebView2.Core.dll')}`, `-r:${path.join(out, 'Microsoft.Web.WebView2.WinForms.dll')}`,
      '-r:System.Web.Extensions.dll', '-r:System.Windows.Forms.dll', '-r:System.Drawing.dll',
      path.join(ROOT, 'helper', 'AppWindow.cs'), info,
    ],
    { stdio: 'inherit' },
  );
  fs.rmSync(info);
  return [WINDOW_EXE, ...Object.keys(PARTS)];
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const out = path.join(ROOT, 'bin', 'window');
  await buildWindow(out, version);
  console.log(`Built ${path.join('bin', 'window', WINDOW_EXE)}.`);
}
