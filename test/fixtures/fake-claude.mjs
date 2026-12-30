// A stand-in for `claude -p --output-format stream-json` used by the tests. It reads the prompt from stdin and
// answers in Claude Code's stream-json format. In agent mode (--mcp-config) it starts the permission server named
// in that config, exactly as Claude Code would, and asks it whether it may run a Bash command before "running" it.
// FAKE_CLAUDE_KEY_SOURCE sets apiKeySource in the init message; FAKE_CLAUDE_LOST=1 reports a missing session.
// "recall" in the prompt makes it say which session it goes on with, whether as a copy, and up to which message.
// "what" makes it say which files came with the message.
// "where" makes it say which folder it runs in.
// "level" in the prompt makes it say which --model and --effort it was started with.
// --desktop --resume <id> writes how it was called to FAKE_CLAUDE_DESKTOP. FAKE_CLAUDE_VERSION: which version it says it is.
// It also answers the get_usage control request: 42% of the 5 hours and 15% of the week, or what FAKE_CLAUDE_USAGE says
// ("100,15", "api-key", "unsupported", "old", "silent"). And initialize and get_settings: its models, and the one it uses by
// default (Opus 5.6, or "model" in .claude/settings.json of the folder it starts in).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const out = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
const sessionId = opt('--session-id') ?? (args.includes('--fork-session') ? undefined : opt('--resume')) ?? randomUUID();
let prompt = '';
let files = [];

if (args[0] === 'auth' && args[1] === 'status') {
  const state = process.env.FAKE_CLAUDE_AUTH ?? 'claude.ai';
  const status = state === 'none' ? { loggedIn: false } : { loggedIn: true, authMethod: state, apiProvider: 'firstParty', loginExpiresAt: process.env.FAKE_CLAUDE_EXPIRED === '1' ? '2020-01-01T00:00:00Z' : undefined };
  process.stdout.write(JSON.stringify(status), () => process.exit(0));
} else if (args[0] === '--version') {
  process.stdout.write(`${process.env.FAKE_CLAUDE_VERSION ?? '2.0.0'} (Claude Code)\n`, () => process.exit(0));
} else if (args[0] === '--desktop') {
  // As the real one: only in a console, and in the folder of the session.
  if (!process.stdout.isTTY || !process.stdin.isTTY) {
    process.stderr.write('Error: --desktop needs an interactive terminal\n', () => process.exit(1));
  } else {
    if (process.env.FAKE_CLAUDE_DESKTOP) fs.writeFileSync(process.env.FAKE_CLAUDE_DESKTOP, JSON.stringify({ args, cwd: process.cwd() }));
    process.exit(0);
  }
} else if (opt('--input-format') === 'stream-json') {
  controlServer();
} else {
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => (prompt += d));
  process.stdin.on('end', () => void main().catch((e) => {
    process.stderr.write(String(e?.stack ?? e));
    process.exit(1);
  }));
}


const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
const MODELS = [
  ['default', 'claude-opus-5-6', 'Default (recommended)', LEVELS],
  ['opus', 'claude-opus-5-6', 'Opus 5.6', LEVELS],
  ['sonnet', 'claude-sonnet-5-6', 'Sonnet 5.6', LEVELS],
  ['fable', 'claude-fable-5-2', 'Fable 5.2', LEVELS],
  ['haiku', 'claude-haiku-5-5', 'Haiku 5.5', LEVELS],
  ['claude-opus-5-5', 'claude-opus-5-5', 'Opus 5.5', LEVELS],
  ['claude-sonnet-5-5', 'claude-sonnet-5-5', 'Sonnet 5.5', LEVELS],
  ['claude-haiku-4-5-20251001', 'claude-haiku-4-5-20251001', 'Haiku 4.5'],
  ['claude-opus-4-6', 'claude-opus-4-6', 'Opus 4.6', LEVELS.filter((l) => l !== 'xhigh')],
].map(([value, resolvedModel, displayName, levels]) => ({ value, resolvedModel, displayName, description: '', ...(levels ? { supportsEffort: true, supportedEffortLevels: levels } : {}) }));

function usualModel() {
  try {
    return JSON.parse(fs.readFileSync(path.join('.claude', 'settings.json'), 'utf8')).model ?? 'claude-opus-5-6';
  } catch {
    return 'claude-opus-5-6';
  }
}

function controlServer() {
  const mode = process.env.FAKE_CLAUDE_USAGE ?? '42,15';
  if (mode === 'old') {
    process.stderr.write("error: unknown option '--safe-mode'\n", () => process.exit(1));
    return;
  }
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => {
    buf += d;
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      const m = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      if (m.type === 'user' && args[0] === '-p') {
        const content = m.message.content;
        prompt = content.filter((b) => b.type === 'text').map((b) => b.text).join('');
        files = content.filter((b) => b.type !== 'text').map((b) => `${b.type} ${b.source.media_type}${b.title ? ` ${b.title}` : ''} ${Buffer.from(b.source.data, 'base64').length}`);
        void main();
        continue;
      }
      // Anything but the question would be a message, which costs the user a turn.
      const asked = m.type === 'control_request' ? m.request?.subtype : undefined;
      if (!['get_usage', 'initialize', 'get_settings'].includes(asked)) throw new Error(`unexpected input: ${m.type}`);
      if (mode === 'silent') continue;
      const reply = (r) => out({ type: 'control_response', response: { request_id: m.request_id, ...r } });
      if (asked === 'initialize') reply({ subtype: 'success', response: { models: MODELS } });
      else if (asked === 'get_settings') reply({ subtype: 'success', response: { applied: { model: usualModel(), effort: 'medium' } } });
      else if (mode === 'unsupported') reply({ subtype: 'error', error: 'Unsupported control request subtype: get_usage' });
      else if (mode === 'api-key') reply({ subtype: 'success', response: { subscription_type: null, rate_limits_available: false, rate_limits: null } });
      else {
        const [five, week] = mode.split(',').map(Number);
        const at = (ms) => new Date(Math.ceil((Date.now() + ms) / 600_000) * 600_000).toISOString();
        reply({
          subtype: 'success',
          response: {
            subscription_type: 'pro',
            rate_limits_available: true,
            rate_limits: { five_hour: { utilization: five, resets_at: at(2 * 3600_000) }, seven_day: { utilization: week, resets_at: at(5 * 86400_000) }, seven_day_opus: null, extra_usage: { is_enabled: false } },
          },
        });
      }
    }
  });
  process.stdin.on('end', () => args[0] === '-p' || process.exit(0));
}

async function main() {
  if (opt('--resume') && process.env.FAKE_CLAUDE_LOST === '1') {
    out({ type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0, session_id: sessionId, total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 }, errors: [`No conversation found with session ID: ${opt('--resume')}`], startup_failure_reason: 'resume_target_not_found' }); // as 2.1.358 says it
    process.exitCode = 1;
    return;
  }
  out({ type: 'system', subtype: 'init', session_id: sessionId, apiKeySource: process.env.FAKE_CLAUDE_KEY_SOURCE ?? 'none', model: 'claude-fake', tools: args.includes('--tools') ? [] : ['Bash'] });
  await new Promise((r) => setTimeout(r, 50)); // the adapter may stop us here (API key in use)

  const mcpConfig = opt('--mcp-config');
  if (mcpConfig && /\brun\b/i.test(prompt)) {
    const toolUseId = `toolu_${randomUUID().slice(0, 8)}`;
    const toolInput = { command: 'echo hi-from-fake-claude', description: 'Say hi' };
    out({ type: 'assistant', message: { model: 'claude-fake', content: [{ type: 'tool_use', id: toolUseId, name: 'Bash', input: toolInput }] } });
    const answer = await askPermission(JSON.parse(fs.readFileSync(mcpConfig, 'utf8')), { tool_name: 'Bash', input: toolInput, tool_use_id: toolUseId });
    if (answer.behavior === 'allow') {
      out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'hi-from-fake-claude' }] } });
    } else {
      out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: toolUseId, is_error: true, content: `Permission denied: ${answer.message ?? ''}` }] } });
    }
  }

  out({ type: 'stream_event', event: { type: 'message_start' } });
  const words = /\bwhere\b/i.test(prompt) ? [process.cwd()] : /\brecall\b/i.test(prompt) ? [`${args.includes('--fork-session') ? 'copy of' : 'session'} ${opt('--resume') ?? 'nothing'}${opt('--resume-session-at') ? ` at ${opt('--resume-session-at')}` : ''}`] : /\bwhat\b/i.test(prompt) ? [`files: ${files.join(', ') || 'none'}`] : /\blevel\b/i.test(prompt) ? [`model=${opt('--model') ?? 'none'} `, `effort=${opt('--effort') ?? 'none'} `, `env=${process.env.CLAUDE_CODE_EFFORT_LEVEL ?? 'none'}`] : ['Hi ', 'from ', 'fake ', 'Claude.'];
  for (const t of words) {
    out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: t } } });
  }
  out({ type: 'assistant', uuid: randomUUID(), message: { model: 'claude-fake', content: [{ type: 'text', text: words.join('') }] } });
  out({ type: 'result', subtype: 'success', is_error: false, session_id: sessionId, total_cost_usd: 0.0123, usage: { input_tokens: 40, output_tokens: 6, cache_read_input_tokens: 10 } });
}

/** Starts the MCP server from the config and calls its approval tool, like Claude Code's --permission-prompt-tool. */
function askPermission(config, toolArgs) {
  const [name, srv] = Object.entries(config.mcpServers)[0];
  const child = spawn(srv.command, srv.args ?? [], { env: { ...process.env, ...(srv.env ?? {}) }, stdio: ['pipe', 'pipe', 'inherit'] });
  let buf = '';
  const waiting = new Map();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    buf += d;
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      const m = JSON.parse(line);
      waiting.get(m.id)?.(m);
    }
  });
  let id = 0;
  const call = (method, params) =>
    new Promise((resolve) => {
      const n = ++id;
      waiting.set(n, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: n, method, params })}\n`);
    });
  return (async () => {
    await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake-claude', version: '1' } });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    const list = await call('tools/list', {});
    const tool = list.result.tools[0].name;
    if (`mcp__${name}__${tool}` !== opt('--permission-prompt-tool')) throw new Error(`permission tool mismatch: mcp__${name}__${tool}`);
    const r = await call('tools/call', { name: tool, arguments: toolArgs });
    child.stdin.end();
    return JSON.parse(r.result.content[0].text);
  })();
}
