// A host is one installation of Agent Monitor. Every host owns its agents, logins, projects, conversations, database
// and running processes; another host can only ask it to do things, through the operations in allowlist.ts.

/** Raised when hosts of different versions could misunderstand each other. */
export const HOST_PROTOCOL = 1;
export const MIN_HOST_PROTOCOL = 1;

export type HostStatus =
  | 'online'
  | 'connecting'
  | 'offline'
  /** The pairing was revoked or is unknown there: it has to be paired again. */
  | 'unauthorized'
  /** The two versions don't share a protocol version. */
  | 'incompatible'
  /** Another installation answers at the address: nothing is sent to it. */
  | 'identity_changed';

/** What an installation says about itself to anyone who asks (GET /api/host/identity). No account or project data. */
export interface HostIdentityInfo {
  product: 'agent-monitor';
  installationId: string;
  name: string;
  version: string;
  protocolVersion: number;
  minProtocolVersion: number;
  /** Ed25519, SPKI DER, base64. */
  publicKey: string;
  nonce: string;
  /** Over the nonce and everything above, so an answer can't be replayed or altered. */
  signature: string;
}

export interface HostRow {
  /** The host's installation id: stays the same across restarts, updates, and changes of name or address. */
  id: string;
  displayName: string;
  type: 'local' | 'remote';
  endpoint?: string;
  /** Where the secret store keeps this host's token. Never sent to a browser. */
  credentialRef?: string;
  publicKey?: string;
  platform?: string;
  appVersion?: string;
  protocolVersion?: number;
  capabilities: string[];
  lastSeenAt?: number;
  createdAt: number;
  updatedAt: number;
}

export class HostError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function protocolsOverlap(theirs: { protocolVersion?: number; minProtocolVersion?: number }): boolean {
  const max = Number(theirs.protocolVersion);
  const min = Number(theirs.minProtocolVersion ?? max);
  return Number.isInteger(max) && Number.isInteger(min) && max >= MIN_HOST_PROTOCOL && min <= HOST_PROTOCOL;
}
