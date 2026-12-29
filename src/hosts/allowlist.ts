// Everything one host may ask another to do. Both sides use this table: the asking host refuses to forward anything
// else, and the asked host refuses to serve anything else to a paired computer. What is missing here is missing on
// purpose: provider logins and keys, budgets, settings, installing or updating programs, pairing, other
// hosts, and any kind of free command.

export interface RemoteOp {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  pattern: RegExp;
  /** Name for the audit log. */
  action: string;
  /** Changes something: needs a request id, and is recorded. */
  write?: boolean;
  /** Used by the host-to-host connection itself; never forwarded for a browser. */
  link?: boolean;
  /** Takes a file instead of JSON, up to this many bytes. */
  raw?: number;
}

const ID = '[0-9a-f-]{36}';
const c = (rest: string) => new RegExp(`^/api/ws/conversations/${ID}${rest}$`);

export const REMOTE_OPS: RemoteOp[] = [
  // the connection
  { method: 'GET', pattern: /^\/api\/whoami$/, action: 'whoami', link: true },
  { method: 'GET', pattern: /^\/api\/ws\/events$/, action: 'events', link: true },
  { method: 'GET', pattern: /^\/api\/state$/, action: 'state', link: true },
  { method: 'POST', pattern: /^\/api\/device\/unpair$/, action: 'unpair', link: true },
  { method: 'POST', pattern: new RegExp(`^/api/ws/requests/${ID}/settle$`), action: 'request.settle' },
  // reading
  { method: 'GET', pattern: /^\/api\/ws\/bootstrap$/, action: 'bootstrap' },
  { method: 'GET', pattern: /^\/api\/ws\/conversations$/, action: 'conversations.list' },
  { method: 'GET', pattern: c(''), action: 'conversation.read' },
  { method: 'GET', pattern: c('/diff'), action: 'conversation.diff' },
  { method: 'GET', pattern: c(`/messages/${ID}/prompt`), action: 'prompt.read' },
  { method: 'GET', pattern: c(`/messages/${ID}/versions`), action: 'versions.read' },
  { method: 'GET', pattern: c(`/files/${ID}`), action: 'files.read' },
  { method: 'GET', pattern: c('/export'), action: 'conversation.export' },
  { method: 'GET', pattern: new RegExp(`^/api/ws/attachments/${ID}$`), action: 'attachment.read' },
  { method: 'GET', pattern: /^\/api\/ws\/profiles$/, action: 'profiles.list' },
  { method: 'GET', pattern: new RegExp(`^/api/ws/profiles/${ID}/models$`), action: 'models.list' },
  { method: 'GET', pattern: /^\/api\/ws\/projects$/, action: 'projects.list' },
  { method: 'GET', pattern: /^\/api\/ws\/usage$/, action: 'usage.read' },
  { method: 'GET', pattern: /^\/api\/folders$/, action: 'folders.list' },
  // working in a conversation
  { method: 'POST', pattern: /^\/api\/ws\/conversations$/, action: 'conversation.create', write: true },
  { method: 'PATCH', pattern: c(''), action: 'conversation.update', write: true },
  { method: 'DELETE', pattern: c(''), action: 'conversation.delete', write: true },
  { method: 'POST', pattern: c('/messages'), action: 'message.send', write: true },
  { method: 'POST', pattern: c(`/messages/${ID}/answer`), action: 'answer.add', write: true },
  { method: 'POST', pattern: c('/retry'), action: 'message.retry', write: true },
  { method: 'POST', pattern: c(`/messages/${ID}/edit`), action: 'message.edit', write: true },
  { method: 'POST', pattern: c(`/messages/${ID}/regenerate`), action: 'message.regenerate', write: true },
  { method: 'POST', pattern: c(`/messages/${ID}/versions/${ID}`), action: 'version.restore', write: true },
  { method: 'POST', pattern: c(`/files/${ID}/undo`), action: 'files.undo', write: true },
  { method: 'POST', pattern: c('/interrupt'), action: 'turn.interrupt', write: true },
  { method: 'POST', pattern: c('/steer'), action: 'turn.steer', write: true },
  { method: 'POST', pattern: c('/permissions/[^/]{1,300}'), action: 'permission.answer', write: true },
  { method: 'POST', pattern: c('/questions/[^/]{1,300}'), action: 'question.answer', write: true },
  { method: 'POST', pattern: c('/mode'), action: 'conversation.mode', write: true },
  { method: 'POST', pattern: c('/handoff/preview'), action: 'handoff.preview' },
  { method: 'POST', pattern: c('/handoff'), action: 'handoff.switch', write: true },
  { method: 'POST', pattern: c('/pins'), action: 'pin.add', write: true },
  { method: 'DELETE', pattern: c(`/pins/${ID}`), action: 'pin.remove', write: true },
  { method: 'POST', pattern: c('/transfer/preview'), action: 'transfer.preview' },
  { method: 'POST', pattern: /^\/api\/ws\/conversations\/transfer$/, action: 'transfer.receive', write: true },
  { method: 'POST', pattern: /^\/api\/ws\/attachments$/, action: 'attachment.add', write: true, raw: 10 * 1024 * 1024 },
  { method: 'POST', pattern: new RegExp(`^/api/ws/profiles/${ID}/resume$`), action: 'profile.resume', write: true },
  // Only folders the host already knows (checkFolder, Actions.start). A project may be a new folder if the host's own
  // user has allowed that computer to add folders.
  { method: 'POST', pattern: /^\/api\/ws\/projects$/, action: 'project.add', write: true },
  { method: 'POST', pattern: /^\/api\/launch$/, action: 'agent.start', write: true },
];

export function remoteOp(method: string, pathname: string): RemoteOp | undefined {
  return REMOTE_OPS.find((o) => o.method === method && o.pattern.test(pathname));
}
