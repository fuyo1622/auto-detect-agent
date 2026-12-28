// Made-up conversations as Claude Code and Antigravity would keep them on this PC, for the import tests and the
// dry-run copy (`node test/fixtures/local.mjs <claude home> <antigravity-cli folder> <project folder>`).
// Codex's come from fake-codex.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const CLAUDE_ID = 'c1a0de00-0000-4000-8000-000000000001';
export const CLAUDE_GONE_ID = 'c1a0de00-0000-4000-8000-000000000002';
export const AGY_ID = 'a9000000-0000-4000-8000-000000000001';

const encode = (cwd) => cwd.replace(/[^a-zA-Z0-9]/g, '-');

function writeSession(home, id, cwd, lines, at) {
  const dir = path.join(home, 'projects', encode(cwd));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.jsonl`);
  fs.writeFileSync(file, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n');
  fs.utimesSync(file, at / 1000, at / 1000);
}

export function writeLocal({ claudeHome, agyHome, folder }) {
  const t0 = Date.parse('2025-12-20T10:00:00Z');
  let n = 0;
  const entry = (cwd, id) => (uuid, parentUuid, type, content, more = {}) => ({ uuid, parentUuid, type, cwd, sessionId: id, isSidechain: false, timestamp: new Date(t0 + n++ * 60_000).toISOString(), ...(content === undefined ? {} : { message: { role: type, content, ...(type === 'assistant' ? { model: 'claude-fake' } : {}) } }), ...more });
  const e = entry(folder, CLAUDE_ID);
  const say = (...texts) => texts.map((text) => ({ type: 'text', text }));
  const human = { origin: { kind: 'human' } };
  writeSession(claudeHome, CLAUDE_ID, folder, [
    { type: 'mode', mode: 'default', sessionId: CLAUDE_ID },
    e('u1', null, 'user', 'Add a dark theme', human),
    e('a1', 'u1', 'assistant', [{ type: 'thinking', thinking: 'HIDDEN REASONING' }, ...say('I will look at the styles.')]),
    e('a2', 'a1', 'assistant', [{ type: 'tool_use', id: 'x', name: 'Bash', input: { command: 'HIDDEN COMMAND' } }]),
    e('r1', 'a2', 'user', [{ type: 'tool_result', tool_use_id: 'x', content: 'HIDDEN OUTPUT' }]),
    e('a3', 'r1', 'assistant', say('The theme is **ready**.')),
    e('u2', 'a3', 'user', 'ABANDONED QUESTION', human),
    e('a4', 'u2', 'assistant', say('ABANDONED ANSWER')),
    '{"type":"user","uuid":"broken', // a line that was cut off
    e('u3', 'a3', 'user', [...say('<system-reminder>HIDDEN REMINDER</system-reminder>\nNow the print view'), { type: 'image', source: { type: 'base64', data: 'AAAA' } }], human),
    e('n1', 'u3', 'user', '<task-notification>HIDDEN NOTE</task-notification>', { origin: { kind: 'task-notification' } }),
    e('m1', 'n1', 'user', 'HIDDEN META', { isMeta: true }),
    e('s1', 'm1', 'assistant', say('HIDDEN SUBAGENT'), { isSidechain: true }),
    e('b1', null, 'system', undefined, { subtype: 'compact_boundary', logicalParentUuid: 'missing' }),
    e('k1', 'b1', 'user', 'HIDDEN SUMMARY', { isCompactSummary: true, isVisibleInTranscriptOnly: true }),
    e('a5', 'k1', 'assistant', say('The print view works too.')),
    { type: 'ai-title', aiTitle: 'Dark theme and print view', sessionId: CLAUDE_ID },
  ], Date.parse('2025-12-26T09:00:00Z'));
  const gone = path.join(path.dirname(folder), 'deleted-project');
  const g = entry(gone, CLAUDE_GONE_ID);
  writeSession(claudeHome, CLAUDE_GONE_ID, gone, [
    g('v1', null, 'user', 'What does this regex do?\nIt has three groups.'),
    g('v2', 'v1', 'assistant', say('It matches a date.')),
  ], Date.parse('2025-12-21T09:00:00Z'));
  // Not conversations: a subagent's file, and a session in which nothing was asked.
  fs.writeFileSync(path.join(claudeHome, 'projects', encode(folder), 'agent-abc.jsonl'), JSON.stringify(e('z', null, 'user', 'HIDDEN AGENT')) + '\n');
  writeSession(claudeHome, 'c1a0de00-0000-4000-8000-000000000003', folder, [{ type: 'mode', mode: 'default' }], t0);
  fs.mkdirSync(path.join(agyHome, 'conversations'), { recursive: true });
  fs.writeFileSync(path.join(agyHome, 'conversations', `${AGY_ID}.db`), JSON.stringify({
    title: 'Plan the database move', cwd: folder, updatedAt: '2025-12-25T08:00:00Z',
    turns: [['How do we move the database?', 'First a backup.', 'Then the copy.'], ['And the risk?', 'Small.']],
  }));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [claudeHome, agyHome, folder] = process.argv.slice(2).map((p) => path.resolve(p));
  fs.mkdirSync(folder, { recursive: true });
  writeLocal({ claudeHome, agyHome, folder });
}
