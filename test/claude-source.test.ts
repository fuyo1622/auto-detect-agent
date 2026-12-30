import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { CLAUDE_ASK_ARGS } from '../src/agents/claude-ask.ts';
import { buildSnapshot } from '../src/proc/helper.ts';
import { ClaudeSource } from '../src/sources/claude.ts';

// A fake ~/.claude plus a fake process snapshot covering the cases seen on real machines.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-monitor-test-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const cfg = loadConfig(path.join(root, 'no-config.json'));
cfg.paths.claudeHome = path.join(root, '.claude');
cfg.paths.claudeAppData = path.join(root, 'Claude');
const sessionsDir = path.join(cfg.paths.claudeHome, 'sessions');
const workDir = path.join(root, 'work');
const projectDir = path.join(cfg.paths.claudeHome, 'projects', workDir.replace(/[^a-zA-Z0-9]/g, '-'));
fs.mkdirSync(sessionsDir, { recursive: true });
fs.mkdirSync(projectDir, { recursive: true });
fs.mkdirSync(workDir, { recursive: true });

const NOW = Date.now();
const ft = (ms: number) => String(BigInt(ms + 11644473600000) * 10000n);
const ID = {
  registered: '11111111-1111-4111-8111-111111111111',
  stale: '22222222-2222-4222-8222-222222222222',
  unregistered: '33333333-3333-4333-8333-333333333333',
  bare: '44444444-4444-4444-8444-444444444444',
  desktop: '55555555-5555-4555-8555-555555555555',
  forkParent: '66666666-6666-4666-8666-666666666666',
  oneOff: '77777777-7777-4777-8777-777777777777',
  question: '88888888-8888-4888-8888-888888888888',
};

function registry(pid: number, startMs: number, extra: object) {
  fs.writeFileSync(
    path.join(sessionsDir, `${pid}.json`),
    JSON.stringify({ pid, procStart: ft(startMs), startedAt: startMs + 500, cwd: workDir, kind: 'interactive', updatedAt: NOW - 1000, ...extra }),
  );
}

function transcript(id: string, lines: object[]) {
  fs.writeFileSync(path.join(projectDir, `${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}

const t = (msAgo: number) => new Date(NOW - msAgo).toISOString();

// 100: healthy terminal session with Remote Control on.
registry(100, NOW - 3600_000, { sessionId: ID.registered, status: 'idle', entrypoint: 'cli', name: 'Fix login', nameSource: 'user', bridgeSessionId: 'session_01AAA' });
transcript(ID.registered, [{ type: 'assistant', timestamp: t(5000), message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done.' }] } }]);
// 200: registry left behind by a process that no longer exists (it was working).
registry(200, NOW - 7200_000, { sessionId: ID.stale, status: 'busy', entrypoint: 'cli', bridgeSessionId: 'session_01BBB' });
// 300: process alive but Claude's registry lost it (Remote Control is probably gone too).
transcript(ID.unregistered, [
  { type: 'bridge-session', sessionId: ID.unregistered, bridgeSessionId: 'cse_01CCC' },
  { type: 'custom-title', customTitle: 'E2E run' },
  { type: 'assistant', timestamp: t(120_000), cwd: workDir, message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'npm run test:e2e' } }] } },
]);
// 400: bare `claude --remote-control`, no registry: found through its folder's newest transcript.
transcript(ID.bare, [{ type: 'user', timestamp: t(1000), message: { content: 'hello' } }]);
// 600: Claude app session, registered with the desktop entrypoint.
registry(600, NOW - 600_000, { sessionId: ID.desktop, status: 'busy', entrypoint: 'claude-desktop', hostSessionId: 'local_x', name: 'App task' });
// 800: a terminal session started with --fork-session: --resume names the parent, not this conversation.
transcript(ID.forkParent, [{ type: 'user', timestamp: t(9_000_000), message: { content: 'old' } }]);
fs.utimesSync(path.join(projectDir, `${ID.forkParent}.jsonl`), new Date(NOW - 9_000_000), new Date(NOW - 9_000_000));

// 500: a one-off `claude -p` (a workspace turn), and 510: the question about usage. Claude Code registers both.
registry(505, NOW - 5000, { sessionId: ID.desktop, status: 'busy', entrypoint: 'sdk-cli' }); // the same with a picture
registry(500, NOW - 60_000, { sessionId: ID.oneOff, status: 'busy', entrypoint: 'sdk-cli' });
registry(510, NOW - 1000, { sessionId: ID.question, status: 'idle', entrypoint: 'sdk-cli' });

const DESKTOP_EXE = 'C:\\Program Files\\WindowsApps\\Claude_1.0_x64__abc\\app\\Claude.exe';
const CLI_EXE = 'C:\\nowhere\\claude.exe';
const proc = (pid: number, ppid: number, startMs: number, cmd: string, extra: object = {}) => ({
  pid,
  ppid,
  name: 'claude.exe',
  startFt: ft(startMs),
  exe: CLI_EXE,
  cwd: workDir,
  cmd,
  ...extra,
});

const snap = buildSnapshot(NOW, [
  proc(100, 1, NOW - 3600_000, `"${CLI_EXE}" --remote-control`),
  proc(300, 1, NOW - 1800_000, `"${CLI_EXE}" --remote-control --resume ${ID.unregistered}`),
  proc(400, 1, NOW - 60_000, `"${CLI_EXE}" --remote-control`),
  proc(500, 1, NOW - 60_000, `"${CLI_EXE}" -p "summarize"`),
  proc(505, 1, NOW - 5000, `"${CLI_EXE}" -p --output-format stream-json --input-format stream-json --resume ${ID.desktop}`),
  proc(510, 1, NOW - 1000, `"${CLI_EXE}" ${CLAUDE_ASK_ARGS.join(' ')}`),
  proc(800, 1, NOW - 30_000, `"${CLI_EXE}" --resume ${ID.forkParent} --fork-session`),
  { pid: 900, ppid: 1, name: 'Claude.exe', startFt: ft(NOW - 9_000_000), exe: DESKTOP_EXE, cmd: `"${DESKTOP_EXE}"` },
  proc(600, 900, NOW - 600_000, `"${CLI_EXE}" --output-format stream-json --input-format stream-json`),
  proc(700, 900, NOW - 600_000, `"${CLI_EXE}" --output-format stream-json --input-format stream-json --resume ${ID.desktop}`),
]);

const source = new ClaudeSource(cfg);
const facts = source.collect(snap, NOW, 900);
const byPid = new Map(facts.map((f) => [f.pid, f]));

test('a registered session is linked to its process', () => {
  const f = byPid.get(100)!;
  assert.equal(f.key, `claude:${ID.registered}`);
  assert.equal(f.registered, true);
  assert.equal(f.rcState, 'on');
  assert.equal(f.rcUrl, 'https://claude.ai/code/session_01AAA');
  assert.equal(f.title, 'Fix login');
  assert.equal(f.phase, 'idle', "Claude's own status");
  assert.ok(f.lastActivityAt! >= NOW - 60_000, 'the transcript was written just now');
  assert.deepEqual(f.resume?.command, ['claude', '--remote-control', '--resume', ID.registered]);
});

test('a registry entry without a process is a stale (crashed) session', () => {
  const f = facts.find((x) => x.sessionId === ID.stale)!;
  assert.equal(f.alive, false);
  assert.equal(f.staleRecord, true);
  assert.equal(f.lastKnownBusy, true);
  assert.equal(f.rcExpected, true);
});

test('a live process Claude no longer lists is found from its --resume id', () => {
  const f = byPid.get(300)!;
  assert.equal(f.sessionId, ID.unregistered);
  assert.equal(f.registered, false);
  assert.equal(f.rcState, 'unknown');
  assert.equal(f.rcExpected, true);
  assert.equal(f.phase, 'unknown', 'no registry, so its busy/idle state is not known');
  assert.equal(f.title, 'work', 'the folder name');
});

test('a bare process is matched to the newest transcript in its folder', () => {
  assert.equal(byPid.get(400)?.sessionId, ID.bare);
});

test('a test can leave out what runs on this PC for real', () => {
  const mine = 'D:\\test\\claude.exe';
  const only = new ClaudeSource({ ...cfg, onlyThisClaude: true, claudeCommand: mine });
  const both = buildSnapshot(NOW, [proc(100, 1, NOW - 3600_000, `"${CLI_EXE}" remote-control`), { ...proc(101, 1, NOW - 3600_000, `"${mine}" remote-control`), exe: mine }]);
  assert.deepEqual([only.collect(both, NOW, undefined).filter((f) => f.alive).length, only.servers.map((p) => p.pid)], [0, [101]]);
  const all = new ClaudeSource(cfg);
  all.collect(both, NOW, undefined);
  assert.deepEqual(all.servers.map((p) => p.pid), [100, 101]);
});

test('one-off commands and unregistered app helpers are ignored', () => {
  assert.equal(byPid.has(500), false);
  assert.equal(byPid.has(505), false, 'not a session of the Claude app');
  assert.equal(byPid.has(510), false, 'the question about usage');
  assert.equal(byPid.has(700), false);
  assert.equal(byPid.has(900), false);
});

test('programs that a session starts for itself, such as its search, are no sessions', () => {
  const own = new ClaudeSource(cfg);
  const registered = proc(100, 1, NOW - 3600_000, `"${CLI_EXE}" --remote-control`);
  const pids = (...more: ReturnType<typeof proc>[]) => own.collect(buildSnapshot(NOW, [registered, ...more]), NOW, 900).filter((f) => f.alive).map((f) => f.pid);
  const search = (pid: number, ppid: number) => proc(pid, ppid, NOW - 60_000, 'rg --ant-search-server', { cwd: 'C:\\' });
  assert.deepEqual(pids(search(1501, 100)), [100]);
  assert.deepEqual(pids(search(1502, 1)), [100], 'also when its session is gone already');
  assert.deepEqual(pids(proc(1503, 100, NOW - 60_000, `"${CLI_EXE}" --some-helper`)), [100]);
  // What the user starts stays, also before Claude Code has registered it.
  assert.deepEqual(pids(proc(1504, 1, NOW - 1000, 'claude --remote-control'), proc(1505, 1, NOW - 1000, 'claude.exe'), proc(1506, 1, NOW - 1000, CLI_EXE)), [100, 1504, 1505, 1506]);
  // And one that was started from within another session, once it is registered.
  registry(1507, NOW - 5000, { sessionId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', status: 'idle', entrypoint: 'cli' });
  assert.deepEqual(pids(proc(1507, 100, NOW - 5000, `"${CLI_EXE}"`)), [100, 1507]);
  fs.rmSync(path.join(sessionsDir, '1507.json'));
});

test('conversations started from the Claude app through `claude remote-control`: no terminal, and not the app’s own', () => {
  const id = { remote: '99999999-9999-4999-8999-999999999999', back: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', busy: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' };
  const child = (pid: number, ppid: number, start: number) => proc(pid, ppid, start, `${CLI_EXE} --print --sdk-url https://api.anthropic.com/v1/code/sessions/cse_01DDD --session-id cse_01DDD --input-format stream-json --output-format stream-json`);
  const own = new ClaudeSource(cfg);
  registry(1010, NOW - 50_000, { sessionId: id.remote, status: 'idle', entrypoint: 'sdk-cli', bridgeSessionId: 'session_01DDD' });
  const at = (f: typeof facts, sessionId: string) => f.find((x) => x.sessionId === sessionId);
  const running = own.collect(buildSnapshot(NOW, [proc(1000, 1, NOW - 60_000, `"${CLI_EXE}" remote-control --spawn same-dir`), proc(1001, 1, NOW - 60_000, `"${CLI_EXE}" rc`), child(1010, 1000, NOW - 50_000), child(1011, 1000, NOW - 1000)]), NOW, 900);
  assert.deepEqual(own.servers.map((p) => p.pid), [1000, 1001]);
  assert.ok(!running.some((f) => [1000, 1001, 1011].includes(f.pid!) && f.alive), 'the program itself is no session, nor is one that is still starting');
  const f = at(running, id.remote)!;
  assert.deepEqual([f.host, f.viaServer, f.rcState, f.rcUrl], ['cli', true, 'on', 'https://claude.ai/code/session_01DDD']);
  assert.equal(f.resume, undefined, 'nothing was said in it');

  // The program ended (a restart of the PC), and came back: the same conversation, with another id here.
  const gone = own.collect(buildSnapshot(NOW, []), NOW, 900);
  assert.deepEqual([at(gone, id.remote)!.alive, at(gone, id.remote)!.viaServer], [false, true]);
  registry(1110, NOW - 5000, { sessionId: id.back, status: 'busy', entrypoint: 'sdk-cli', bridgeSessionId: 'session_01DDD' });
  registry(1111, NOW - 5000, { sessionId: id.busy, status: 'busy', entrypoint: 'sdk-cli', bridgeSessionId: 'session_01EEE' });
  transcript(id.back, [{ type: 'user', timestamp: t(1000), message: { content: 'hello' } }]);
  const back = own.collect(buildSnapshot(NOW, [proc(1100, 1, NOW - 6000, `"${CLI_EXE}" remote-control`), child(1110, 1100, NOW - 5000), child(1111, 1100, NOW - 5000)]), NOW, 900);
  assert.equal(at(back, id.remote), undefined, 'its old record is history');
  assert.deepEqual(at(back, id.back)!.resume?.command, ['claude', '--remote-control', '--resume', id.back]);
  for (const pid of [1010, 1110, 1111]) fs.rmSync(path.join(sessionsDir, `${pid}.json`));
});

test('a one-off command is no crashed session, while it runs or after it was stopped', () => {
  const oneOffs = (list: typeof facts) => list.filter((f) => f.sessionId === ID.oneOff || f.sessionId === ID.question);
  assert.deepEqual(oneOffs(facts), [], 'their processes are alive');
  const later = source.collect(buildSnapshot(NOW + 1000, []), NOW + 1000, undefined);
  assert.deepEqual(oneOffs(later), [], 'stopped before they could remove their records');
  assert.ok(later.some((f) => f.sessionId === ID.registered && f.staleRecord), 'a real session is still reported');
});

test('Claude app sessions are marked as desktop', () => {
  const f = byPid.get(600)!;
  assert.equal(f.host, 'desktop');
  assert.equal(f.phase, 'busy');
  assert.equal(f.title, 'App task');
});

test('--fork-session never reuses the parent conversation id', () => {
  const f = byPid.get(800)!;
  assert.notEqual(f.sessionId, ID.forkParent);
});
