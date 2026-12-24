// `AgentMonitor mcp-permission`: a tiny MCP server (stdio, newline-delimited JSON-RPC) that Claude Code runs for one
// workspace turn through --permission-prompt-tool. Each call is forwarded to the workspace on this PC, which asks the
// user; the answer goes back to Claude Code as {behavior: allow|deny}. The URL and a one-time token come in the
// environment from the workspace run that started Claude Code; nothing here touches Claude credentials.
import http from 'node:http';
import readline from 'node:readline';

const TOOL = {
  name: 'approve',
  description: 'Asks the Agent Monitor workspace user to allow or deny a tool call.',
  inputSchema: {
    type: 'object',
    properties: { tool_name: { type: 'string' }, input: { type: 'object' }, tool_use_id: { type: 'string' } },
    required: ['tool_name', 'input'],
  },
};

type Json = any;

export async function runPermissionMcp(env: NodeJS.ProcessEnv = process.env, input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout): Promise<void> {
  const url = env.AGENT_MONITOR_PERMISSION_URL;
  const token = env.AGENT_MONITOR_PERMISSION_TOKEN;
  const send = (m: Json) => output.write(JSON.stringify(m) + '\n');

  const answer = async (args: Json): Promise<string> => {
    const deny = (message: string) => JSON.stringify({ behavior: 'deny', message });
    if (!url || !token || !/^http:\/\/127\.0\.0\.1:\d+\//.test(url)) return deny('Agent Monitor is not reachable, so nothing was allowed.');
    try {
      const j = await post(url, token, { tool_name: args?.tool_name, input: args?.input ?? {}, tool_use_id: args?.tool_use_id });
      if (j?.behavior === 'allow') return JSON.stringify({ behavior: 'allow', updatedInput: j.updatedInput ?? args?.input ?? {} });
      return deny(typeof j?.message === 'string' ? j.message : 'Declined.');
    } catch (e) {
      return deny((e as Error).message || 'Agent Monitor is not reachable, so nothing was allowed.');
    }
  };

  const rl = readline.createInterface({ input });
  const pending: Promise<void>[] = [];
  for await (const line of rl) {
    let m: Json;
    try {
      m = JSON.parse(line);
    } catch {
      continue;
    }
    if (!m || typeof m !== 'object' || m.id === undefined) continue; // notifications need no answer
    switch (m.method) {
      case 'initialize':
        send({
          jsonrpc: '2.0',
          id: m.id,
          result: { protocolVersion: m.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'agentmonitor', version: '1' } },
        });
        break;
      case 'ping':
        send({ jsonrpc: '2.0', id: m.id, result: {} });
        break;
      case 'tools/list':
        send({ jsonrpc: '2.0', id: m.id, result: { tools: [TOOL] } });
        break;
      case 'tools/call':
        if (m.params?.name !== TOOL.name) {
          send({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'Unknown tool' } });
          break;
        }
        pending.push(answer(m.params?.arguments).then((text) => void send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text }] } })));
        break;
      default:
        send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found' } });
    }
  }
  await Promise.all(pending);
}

/** node:http rather than fetch: the answer can take as long as the user takes, and fetch gives up after 5 minutes. */
function post(url: string, token: string, body: unknown): Promise<Json> {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body));
    const req = http.request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': data.length, 'X-Agent-Client': 'permission-mcp', Authorization: `Bearer ${token}` },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        if ((res.statusCode ?? 500) >= 300) return reject(new Error(`Agent Monitor refused the request (${res.statusCode}).`));
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          reject(new Error('Agent Monitor sent an unreadable answer.'));
        }
      });
    });
    req.on('error', () => reject(new Error('Agent Monitor is not reachable, so nothing was allowed.')));
    req.end(data);
  });
}
