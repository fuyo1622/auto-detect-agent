// The providers the workspace can talk to, what each one can do, and how its billing works.
// These are static facts about each integration; a profile's live status comes from its adapter.
import type { AgentId } from '../types.ts';
import type { AuthType, BillingType, Capabilities, ProviderId } from './types.ts';

export interface ProviderDef {
  id: ProviderId;
  name: string;
  vendor: string;
  serviceId: string;
  /** How a new profile of this provider signs in, and who pays by default. */
  authType: AuthType;
  billingType: BillingType;
  capabilities: Capabilities;
  /** Plain-language description of what this integration is (and is not). */
  about: string;
  /** Honest limits, shown next to the provider. */
  limits: string[];
  /** Agent Monitor agent whose program this provider runs, if any. */
  agentId?: AgentId;
  /** Arguments that open the program's own sign-in. */
  loginArgs?: string[];
  /** Whether a profile can have a login of its own, apart from the program's normal one, and why not. */
  isolatedLogin?: boolean;
  isolationNote?: string;
  /** What a profile's agent approvals setting means here ("auto" is the looser choice). */
  approvals?: { ask: string; auto: string };
  /** Where the user continues in the vendor's own app. */
  officialApp?: { name: string; url: string };
}

export const PROVIDERS: Record<ProviderId, ProviderDef> = {
  codex: {
    id: 'codex',
    name: 'Codex',
    vendor: 'OpenAI',
    serviceId: 'codex-app-server',
    authType: 'external_cli',
    billingType: 'subscription',
    agentId: 'codex',
    loginArgs: ['login'],
    isolatedLogin: true,
    approvals: {
      ask: 'Ask before each command or change that is not read-only',
      auto: 'Let Codex work inside the chosen folder on its own (no network); ask only to go beyond it',
    },
    officialApp: { name: 'ChatGPT', url: 'https://chatgpt.com/codex' },
    capabilities: {
      chat: true, agent: true, streaming: true, interrupt: true, steer: true, resume: true, fork: true,
      images: true, pdf: 'pages', permissions: true, diff: true, usage: 'quota', models: 'live',
    },
    about:
      'Runs your own Codex (codex app-server, OpenAI’s documented protocol) with the login Codex already has. With a ChatGPT login, turns count against your plan’s Codex limits.',
    limits: [
      'Codex is a coding agent, not ChatGPT: no ChatGPT memory, custom GPTs or ChatGPT history. Chat mode runs it read-only in an empty folder.',
      'If Codex is signed in with an API key instead of ChatGPT, its turns are billed to that API account; the workspace refuses them unless you allow API usage for the profile.',
    ],
  },
  'claude-code': {
    id: 'claude-code',
    name: 'Claude Code',
    vendor: 'Anthropic',
    serviceId: 'claude-code-cli',
    authType: 'external_cli',
    billingType: 'subscription',
    agentId: 'claude',
    loginArgs: ['auth', 'login'],
    isolatedLogin: true,
    approvals: {
      ask: 'Ask before each command or change that is not read-only',
      auto: 'Let Claude Code edit files in the chosen folder on its own; still ask before commands',
    },
    officialApp: { name: 'Claude', url: 'https://claude.ai/code' },
    capabilities: {
      chat: true, agent: true, streaming: true, interrupt: true, steer: false, resume: true, fork: true,
      images: true, pdf: 'native', permissions: true, diff: true, usage: 'quota', models: 'static',
    },
    about:
      'Runs your own unmodified Claude Code program (claude -p, stream-json) with its own login. The workspace never reads, stores or forwards Claude credentials.',
    limits: [
      'Off until you allow it on the profile: Anthropic does not let third-party apps offer claude.ai login or route requests through plan credentials. This runs your own Claude Code on your own PC; with a claude.ai login, Anthropic says claude -p usage draws from your plan’s limits.',
      'Each reply starts Claude Code again (resuming the same session), so the first output takes a few seconds. Stop ends the process; the session is resumed on the next message.',
      'Claude Code is a coding agent, not Claude.ai: no claude.ai projects, memory or chat history.',
    ],
  },
  antigravity: {
    id: 'antigravity',
    name: 'Antigravity',
    vendor: 'Google',
    serviceId: 'antigravity-acp',
    authType: 'external_cli',
    billingType: 'subscription',
    agentId: 'antigravity',
    loginArgs: ['login'],
    isolatedLogin: false,
    isolationNote: 'Antigravity keeps one login per Windows user, so all its profiles use the same Google account.',
    approvals: {
      ask: 'Ask before each command, file change, web request or MCP tool',
      auto: 'Let Antigravity change files in the chosen folder on its own; still ask before everything else',
    },
    officialApp: { name: 'Antigravity', url: 'https://antigravity.google/' },
    capabilities: {
      chat: true, agent: true, streaming: true, interrupt: true, steer: true, resume: true, fork: false,
      images: true, pdf: 'pages', permissions: true, diff: true, usage: 'quota', models: 'live',
    },
    about:
      'Runs your own Antigravity CLI through its official ACP server (agy acp) with the Google login it already has. Turns count against your plan’s Antigravity limits; AI credits are never spent from here.',
    limits: [
      'Conversations started here are kept apart from the ones in the Antigravity CLI, App and IDE, and those can’t be taken over here. Antigravity’s own Remote Control (in Monitor) reaches them.',
      'It runs with the workspace’s own rules instead of your Antigravity settings, so your MCP servers, plugins and allow rules don’t apply here. Your settings are never changed.',
      'Approvals are per action: Antigravity offers “allow once” and “deny”, not “allow for this session”.',
      'Chat mode runs an agent without any tools. Changing between chat and agent mode starts a new Antigravity session with the conversation’s text.',
      'One login per Windows user: separate accounts are not possible.',
    ],
  },
  opencode: {
    id: 'opencode',
    name: 'opencode',
    vendor: 'opencode',
    serviceId: 'opencode-acp',
    authType: 'external_cli',
    billingType: 'subscription',
    agentId: 'opencode',
    loginArgs: ['auth', 'login', '--standalone'],
    isolatedLogin: true,
    approvals: {
      ask: 'Ask before each command, file change, web request or MCP tool',
      auto: 'Let opencode change files in the chosen folder on its own; still ask before everything else',
    },
    officialApp: { name: 'opencode', url: 'https://opencode.ai/' },
    capabilities: {
      chat: true, agent: true, streaming: true, interrupt: true, steer: true, resume: true, fork: false,
      images: true, pdf: 'pages', permissions: true, diff: true, usage: 'tokens', models: 'live',
    },
    about:
      'Runs your own opencode through its official ACP server (opencode acp) with the sign-ins it already has. OpenCode Go counts against that plan; opencode’s free models need no sign-in.',
    limits: [
      'Only models of a plan (OpenCode Go, GitHub Copilot), free ones and those on this PC are offered. Every other model may be billed per use: allow that on the profile to use them.',
      'opencode doesn’t tell other programs how much of OpenCode Go is left: see the OpenCode Console. If you turned on “Use balance” there, usage beyond the plan is paid from it.',
      'It runs with the workspace’s own rules: settings, plugins and MCP servers that come with a project are not loaded. Your own settings are read, never changed.',
      'What you always allowed in opencode itself for a project stays allowed here. From here, approvals are for one action, and declining one ends the turn.',
      'opencode’s helper agents are off here: they go on in the background when the turn has ended.',
      'Chat mode runs an agent without any tools, which opencode’s free models don’t answer. Changing between chat and agent mode starts a new opencode session with the conversation’s text.',
    ],
  },
  'gemini-web': {
    id: 'gemini-web',
    name: 'Gemini (web)',
    vendor: 'Google',
    serviceId: 'gemini-web-app',
    authType: 'web',
    billingType: 'subscription',
    officialApp: { name: 'Gemini', url: 'https://gemini.google.com/app' },
    capabilities: {
      chat: true, agent: false, streaming: false, interrupt: false, steer: false, resume: true, fork: false,
      images: false, pdf: 'none', permissions: false, diff: false, usage: 'none', models: 'manual',
    },
    about:
      'Uses the Gemini app at gemini.google.com with your own hands: the workspace prepares each question, you send it in Gemini and paste the answer back. The conversation stays here, and you can move it to and from the other agents.',
    limits: [
      'Copying the question and pasting the answer is up to you: Google offers no way for other programs to use the Gemini app’s plan, and the workspace does not automate the site or touch your Google login.',
      'It counts against the Gemini app’s own limits. Only Gemini shows them: gemini.google.com → Settings → Usage limits.',
      'Chat only (no tools or file access). The model is chosen in Gemini, and images are attached there.',
    ],
  },
  ollama: {
    id: 'ollama',
    name: 'Ollama',
    vendor: 'Ollama',
    serviceId: 'ollama-chat',
    authType: 'local',
    billingType: 'local',
    capabilities: {
      chat: true, agent: false, streaming: true, interrupt: true, steer: false, resume: false, fork: false,
      images: true, pdf: 'pages', permissions: false, diff: false, usage: 'tokens', models: 'live',
    },
    about: 'Models that run on this PC with Ollama. No account and no costs: what you write stays on this PC.',
    limits: [
      'Chat only (no tools or file access).',
      'Install Ollama and get a model first (“ollama pull”). How well and how fast it answers depends on the model and on this PC.',
      'A model reads only part of a long conversation: Ollama leaves out the oldest messages that don’t fit. The workspace says so when that happens; a larger context length can be set in the profile.',
      'Ollama also offers models that run in its cloud. They are left out unless you allow them in the profile, because your text then goes to Ollama and counts against your plan or credits there.',
    ],
  },
  'openai-api': {
    id: 'openai-api',
    name: 'OpenAI API',
    vendor: 'OpenAI',
    serviceId: 'openai-chat-completions',
    authType: 'api_key',
    billingType: 'pay_as_you_go',
    capabilities: {
      chat: true, agent: false, streaming: true, interrupt: true, steer: false, resume: false, fork: false,
      images: true, pdf: 'pages', permissions: false, diff: false, usage: 'tokens', models: 'live',
    },
    about: 'Your own API key, billed per token by the API account. Also works with OpenAI-compatible endpoints (set the base URL).',
    limits: ['Chat only (no tools or file access).', 'Every request is billed to the API account. Off until you allow API usage on the profile.'],
  },
  'anthropic-api': {
    id: 'anthropic-api',
    name: 'Anthropic API',
    vendor: 'Anthropic',
    serviceId: 'anthropic-messages',
    authType: 'api_key',
    billingType: 'pay_as_you_go',
    capabilities: {
      chat: true, agent: false, streaming: true, interrupt: true, steer: false, resume: false, fork: false,
      images: true, pdf: 'native', permissions: false, diff: false, usage: 'tokens', models: 'live',
    },
    about: 'Your own Claude Console API key, billed per token to that Console organization (not to a claude.ai plan).',
    limits: ['Chat only (no tools or file access).', 'Every request is billed to the API account. Off until you allow API usage on the profile.'],
  },
  'gemini-api': {
    id: 'gemini-api',
    name: 'Gemini API',
    vendor: 'Google',
    serviceId: 'gemini-generate-content',
    authType: 'api_key',
    billingType: 'pay_as_you_go',
    capabilities: {
      chat: true, agent: false, streaming: true, interrupt: true, steer: false, resume: false, fork: false,
      images: true, pdf: 'native', permissions: false, diff: false, usage: 'tokens', models: 'live',
    },
    about: 'Your own Gemini API key from Google AI Studio, billed per token to its Google Cloud project (not to a Google AI plan, and apart from Antigravity).',
    limits: [
      'Chat only (no tools or file access).',
      'Every request is billed to the API account. Off until you allow API usage on the profile.',
      'Some models can be used on Google’s free tier. Google says that it uses what is sent on the free tier to improve its products: don’t send anything private with such a key. Google doesn’t tell the workspace which tier a key has.',
    ],
  },
};

/** Runs one of the vendors' own programs, with that program's login. */
export function isCli(id: ProviderId): boolean {
  return PROVIDERS[id].authType === 'external_cli';
}

/** The vendor's own web app, used by hand: the user sends the questions there and pastes the answers back. */
export function isWeb(id: ProviderId): boolean {
  return PROVIDERS[id].authType === 'web';
}

/** Runs on this PC by itself: no account, no key, nothing billed. */
export function isLocal(id: ProviderId): boolean {
  return PROVIDERS[id].authType === 'local';
}

/** Billing as a short label for the UI. */
export function billingLabel(b: BillingType): string {
  switch (b) {
    case 'subscription':
      return 'Subscription';
    case 'api_credit':
      return 'API credits';
    case 'pay_as_you_go':
      return 'API (pay as you go)';
    case 'local':
      return 'Local';
  }
}

export function isMetered(b: BillingType): boolean {
  return b === 'api_credit' || b === 'pay_as_you_go';
}
