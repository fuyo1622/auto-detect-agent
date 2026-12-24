// Profiles: one way to use a provider (an account, a login, a billing source). Several profiles of the same provider
// can exist side by side. A profile either uses the CLI's own global config as it is (never written to), or an
// isolated config folder of its own (a separate CODEX_HOME / CLAUDE_CONFIG_DIR with its own login).
import fs from 'node:fs';
import path from 'node:path';
import { PROVIDERS } from './providers.ts';
import { newId, type Repo } from './repo.ts';
import type { BillingType, Profile, ProfileSettings, ProviderId } from './types.ts';
import { PROVIDER_IDS } from './types.ts';

/** Environment variables that switch a CLI to metered API billing. Removed for subscription profiles. */
const API_KEY_ENV: Record<'codex' | 'claude-code', string[]> = {
  codex: ['OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL'],
  'claude-code': ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'],
};

/** First run: one profile per CLI provider, using the login that CLI already has. API profiles are added by the user. */
export function seedProfiles(repo: Repo): void {
  if (repo.getSetting('profilesSeeded', false)) return;
  repo.tx(() => {
    for (const id of ['codex', 'claude-code'] as const) {
      const def = PROVIDERS[id];
      repo.createProfile({
        providerId: id,
        displayName: `${def.name} (your ${def.name} login)`,
        serviceId: def.serviceId,
        authType: def.authType,
        billingType: def.billingType,
        settings: {},
        enabled: true,
        isDefault: true,
      });
    }
    repo.setSetting('profilesSeeded', true);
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
  const cli = input.providerId === 'codex' || input.providerId === 'claude-code';
  if (cli && input.isolated) {
    configDir = path.join(profilesDir, id);
    prepareConfigDir(input.providerId as 'codex' | 'claude-code', configDir);
  }
  const account = input.accountName?.trim()
    ? repo.createAccount({ providerId: input.providerId, displayName: input.accountName.trim().slice(0, 80), subscription: input.subscription?.trim().slice(0, 60) || undefined })
    : undefined;
  // API providers are always metered; CLI providers default to the plan but may be API-key logins (detected live).
  const billing: BillingType = cli ? (input.billingType === 'api_credit' || input.billingType === 'pay_as_you_go' ? input.billingType : 'subscription') : (input.billingType === 'api_credit' ? 'api_credit' : 'pay_as_you_go');
  const settings: ProfileSettings = { ...(input.settings ?? {}) };
  if (!cli) settings.apiEnabled = false; // metered billing is never on until the user turns it on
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
export function prepareConfigDir(provider: 'codex' | 'claude-code', dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  if (provider === 'codex') {
    const toml = path.join(dir, 'config.toml');
    if (!fs.existsSync(toml)) fs.writeFileSync(toml, '# Created by Agent Monitor for an isolated Codex profile.\ncli_auth_credentials_store = "file"\n');
  }
}

/** The environment a profile's CLI runs with: its own config folder, and no API keys unless it is a metered profile. */
export function profileEnv(profile: Profile, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  if (profile.providerId === 'codex' || profile.providerId === 'claude-code') {
    if (profile.billingType === 'subscription') for (const k of API_KEY_ENV[profile.providerId]) delete env[k];
    // Without an isolated folder the CLI's own setting (or default) is used untouched.
    if (profile.configDir) env[profile.providerId === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR'] = profile.configDir;
  }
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
