// A stand-in for `claude -p --output-format stream-json` used by the tests. It reads the prompt from stdin and
// answers in Claude Code's stream-json format. In agent mode (--mcp-config) it starts the permission server named
// in that config, exactly as Claude Code would, and asks it whether it may run a Bash command before "running" it.
// FAKE_CLAUDE_KEY_SOURCE sets apiKeySource in the init message; FAKE_CLAUDE_LOST=1 reports a missing session.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const out = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
const sessionId = opt('--session-id') ?? opt('--resume') ?? randomUUID();
let prompt = '';

if (args[0] === 'auth' && args[1] === 'status') {
  const state = process.env.FAKE_CLAUDE_AUTH ?? 'claude.ai';
  const status = state === 'none' ? { loggedIn: false } : { loggedIn: true, authMethod: state, apiProvider: 'firstParty', loginExpiresAt: process.env.FAKE_CLAUDE_EXPIRED === '1' ? '2020-01-01T00:00:00Z' : undefined };
  process.stdout.write(JSON.stringify(status), () => process.exit(0));
} else if (args[0] === '--version') {
  process.stdout.write('2.0.0 (Claude Code)\n', () => process.exit(0));
} else {
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => (prompt += d));
  process.stdin.on('end', () => void main().catch((e) => {
    process.stderr.write(String(e?.stack ?? e));
    process.exit(1);
  }));
}


async function main() {
  if (opt('--resume') && process.env.FAKE_CLAUDE_LOST === '1') {
    out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: `No conversation found with session ID: ${opt('--resume')}` });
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
  for (const t of ['Hi ', 'from ', 'fake ', 'Claude.']) {
    out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: t } } });
  }
  out({ type: 'assistant', message: { model: 'claude-fake', content: [{ type: 'text', text: 'Hi from fake Claude.' }] } });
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
