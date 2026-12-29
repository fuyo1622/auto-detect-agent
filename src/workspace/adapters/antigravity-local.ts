// The user's own Antigravity CLI conversations: <home>/conversations/<id>.db, an internal format. They are listed and
// read through Antigravity's ACP server (acp/history.ts). To read or continue one, its file is copied to a folder of the workspace
// first, so the user's own file is never opened for writing and nothing is added to it.
import fs from 'node:fs';
import path from 'node:path';
import { isNativeId } from './local.ts';

/** SQLite's file, and the changes that are not in it yet while Antigravity is running. */
const PARTS = ['.db', '.db-wal'];

/** Copies a conversation from one Antigravity CLI folder to another. False: it isn't there (any more). */
export function copyConversation(home: string, id: string, geminiDir: string): boolean {
  const from = path.join(home, 'conversations', id);
  if (!isNativeId(id) || !fs.existsSync(`${from}.db`)) return false;
  const to = path.join(geminiDir, 'antigravity-cli', 'conversations');
  fs.mkdirSync(to, { recursive: true });
  for (const p of PARTS) if (fs.existsSync(from + p)) fs.copyFileSync(from + p, path.join(to, id + p));
  return true;
}
