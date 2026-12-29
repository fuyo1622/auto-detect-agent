// One error shape for everything that can go wrong between the workspace and an ACP agent.
import { MessageTooLargeError, RequestError } from '@agentclientprotocol/sdk';
import { redactText } from '../redact.ts';

export type AcpErrorCode = 'runtime_exited' | 'timeout' | 'auth' | 'session_not_found' | 'unsupported' | 'incompatible' | 'too_large' | 'invalid' | 'agent_error';

export class AcpError extends Error {
  code: AcpErrorCode;
  /** The JSON-RPC code, when the agent answered with an error. */
  rpc?: number;
  constructor(code: AcpErrorCode, message: string, rpc?: number) {
    super(message);
    this.code = code;
    this.rpc = rpc;
  }
}

/** The first line of a message, without secrets and not endless. */
export function cleanLine(s: unknown, max = 500): string {
  return redactText(String(s ?? '').trim().split(/\r?\n/)[0].slice(0, max));
}

/** Anything thrown by the SDK, the agent or Node, as an AcpError. */
export function toAcpError(e: unknown, method?: string): AcpError {
  if (e instanceof AcpError) return e;
  if (e instanceof MessageTooLargeError) return new AcpError('too_large', 'The agent sent a message that is too large.');
  if (e instanceof RequestError || typeof (e as { code?: unknown })?.code === 'number') {
    const { code, message, data } = e as RequestError;
    const detail = typeof data === 'string' ? data : typeof (data as { details?: unknown })?.details === 'string' ? (data as { details: string }).details : '';
    const text = cleanLine(detail && !message.includes(detail) ? `${message}: ${detail}` : message);
    // -32000 is ACP's auth_required, -32002 its resource_not_found.
    if (code === -32000) return new AcpError('auth', text || 'Authentication required', code);
    if (code === -32002) return new AcpError('session_not_found', text, code);
    if (code === -32601) return new AcpError('unsupported', method ? `The agent does not support ${method}.` : text, code);
    if (/session/i.test(text) && /(not found|failed to read|unknown|no such|does not exist|does not belong)/i.test(text)) return new AcpError('session_not_found', text, code);
    if (code === -32602) return new AcpError('invalid', text, code);
    return new AcpError('agent_error', text || 'The agent returned an error.', code);
  }
  return new AcpError('agent_error', cleanLine((e as Error)?.message ?? e) || 'The agent failed.');
}
