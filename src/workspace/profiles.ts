// Profiles: one way to use a provider (an account, a login, a billing source). Several profiles of the same provider
// can exist side by side. A profile either uses the CLI's own global config as it is (never written to), or an
// isolated config folder of its own (a separate CODEX_HOME / CLAUDE_CONFIG_DIR with its own login).
import fs from 'node:fs';
import path from 'node:path';
import { isCli, isLocal, isWeb, PROVIDERS } from './providers.ts';
import { newId, type Repo } from './repo.ts';
import type { BillingType, Profile, ProfileSettings, ProviderId } from './types.ts';
import { PROVIDER_IDS } from './types.ts';

/** Environment variables that switch a CLI to metered API billing. Removed for subscription profiles. */
const API_KEY_ENV: Partial<Record<ProviderId, string[]>> = {
  codex: ['OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL'],
  'claude-code': ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'],
  // Antigravity takes a Gemini API key or a Google Cloud project from its environment.
  antigravity: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_API_KEY', 'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION'],
  // opencode takes the keys of any provider it finds.
  opencode: [
    'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY', 'OPENROUTER_API_KEY', 'GROQ_API_KEY', 'XAI_API_KEY',
    'MISTRAL_API_KEY', 'DEEPSEEK_API_KEY', 'AWS_BEARER_TOKEN_BEDROCK', 'AZURE_API_KEY', 'OPENCODE_API_KEY',
  ],
};

/** The variable that gives a CLI another config folder, for the providers whose login can be isolated. */
const CONFIG_DIR_ENV: Partial<Record<ProviderId, string>> = { codex: 'CODEX_HOME', 'claude-code': 'CLAUDE_CONFIG_DIR', opencode: 'XDG_DATA_HOME' };

/**
 * One profile per CLI provider, using the login that CLI already has, and one per web app if those are on (`web`).
 * API profiles are added by the user.
 * A provider that a newer version added gets its profile once, at the first start of that version; a profile the user
 * removed doesn't come back.
 */
export function seedProfiles(repo: Repo, web = false): void {
  const seeded = repo.getSetting<ProviderId[]>('seededProviders', repo.getSetting('profilesSeeded', false) ? ['codex', 'claude-code'] : []);
  const missing = PROVIDER_IDS.filter((id) => (isCli(id) || (web && isWeb(id))) && !seeded.includes(id));
  if (!missing.length) return;
  repo.tx(() => {
    for (const id of missing) {
      const def = PROVIDERS[id];
      repo.createProfile({
        providerId: id,
        displayName: isWeb(id) ? def.name : `${def.name} (your ${def.name} login)`,
        serviceId: def.serviceId,
        authType: def.authType,
        billingType: def.billingType,
        settings: {},
        enabled: true,
        isDefault: !repo.listProfiles().some((p) => p.providerId === id && p.isDefault),
      });
    }
    repo.setSetting('profilesSeeded', true);
    repo.setSetting('seededProviders', [...seeded, ...missing]);
  });
}

export interface NewProfileInput {
  providerId: ProviderId;
  displayName: string;
  /** CLI providers: give this profile its own config folder (its own login), instead of the CLI's global one. */
  isolated?: boolean;
  billingType?: BillingType;
  settings?: ProfileSettings;
  accountName?: string;
  subscription?: string;
}

export function createProfile(repo: Repo, profilesDir: string, input: NewProfileInput): Profile {
  if (!PROVIDER_IDS.includes(input.providerId)) throw new Error('Unknown provider');
  const def = PROVIDERS[input.providerId];
  const name = input.displayName.trim().slice(0, 80);
  if (!name) throw new Error('Give the profile a name.');
  const id = newId();
  let configDir: string | undefined;
  const cli = isCli(input.providerId);
  const web = isWeb(input.providerId);
  const local = isLocal(input.providerId);
  if (cli && input.isolated) {
    if (!def.isolatedLogin) throw new Error(def.isolationNote ?? `${def.name} profiles can’t have a login of their own.`);
    configDir = path.join(profilesDir, id);
    prepareConfigDir(input.providerId, configDir);
  }
  const account = input.accountName?.trim()
    ? repo.createAccount({ providerId: input.providerId, displayName: input.accountName.trim().slice(0, 80), subscription: input.subscription?.trim().slice(0, 60) || undefined })
    : undefined;
  // API providers are always metered; CLI providers default to the plan but may be API-key logins (detected live).
  const billing: BillingType = local ? 'local' : web ? 'subscription' : cli ? (input.billingType === 'api_credit' || input.billingType === 'pay_as_you_go' ? input.billingType : 'subscription') : (input.billingType === 'api_credit' ? 'api_credit' : 'pay_as_you_go');
  const settings: ProfileSettings = { ...(input.settings ?? {}) };
  if (!cli && !web) settings.apiEnabled = false; // metered billing is never on until the user turns it on
  return repo.createProfile({
    id,
    providerId: input.providerId,
    accountId: account?.id,
    displayName: name,
    serviceId: def.serviceId,
    authType: def.authType,
    billingType: billing,
    configDir,
    settings,
    enabled: true,
    isDefault: !repo.listProfiles().some((p) => p.providerId === input.providerId),
  });
}

/**
 * A new, empty config folder for an isolated profile. For Codex, credentials are forced into a file inside it
 * (cli_auth_credentials_store = "file"), so they can't land in the shared OS keyring next to another account's.
 */
export function prepareConfigDir(provider: ProviderId, dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  if (provider === 'codex') {
    const toml = path.join(dir, 'config.toml');
    if (!fs.existsSync(toml)) fs.writeFileSync(toml, '# Created by Agent Monitor for an isolated Codex profile.\ncli_auth_credentials_store = "file"\n');
  }
}

/** The environment a profile's CLI runs with: its own config folder, and no API keys unless it is a metered profile. */
export function profileEnv(profile: Profile, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  // In opencode, one sign-in can have both plan and paid models: with a yes to the paid ones, it keeps its keys.
  const paidToo = profile.providerId === 'opencode' && profile.settings.apiEnabled;
  if (profile.billingType === 'subscription' && !paidToo) for (const k of API_KEY_ENV[profile.providerId] ?? []) delete env[k];
  // Without an isolated folder the CLI's own setting (or default) is used untouched.
  const dirVar = CONFIG_DIR_ENV[profile.providerId];
  if (dirVar && profile.configDir) env[dirVar] = profile.configDir;
  return env;
}

/** Removing an isolated profile also removes its config folder (with its login), but only inside profilesDir. */
export function removeProfileDir(profile: Profile, profilesDir: string): void {
  if (!profile.configDir) return;
  const dir = path.resolve(profile.configDir);
  const root = path.resolve(profilesDir);
  if (!dir.toLowerCase().startsWith(root.toLowerCase() + path.sep)) return; // never outside our own folder
  fs.rmSync(dir, { recursive: true, force: true });
}
