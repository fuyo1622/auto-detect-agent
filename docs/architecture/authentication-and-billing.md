# Authentication and billing

## Principles

1. **Subscriptions are used only through the vendor's own program.** For Codex, Claude Code, Antigravity and opencode the workspace starts
   the user's installed CLI, which signs in and talks to its vendor by itself. The workspace never reads, copies,
   stores or forwards those logins. It has no private API clients and does not reuse browser cookies.
2. **Paid API usage is opt-in, per profile, with a confirmation.** A new API profile always starts with API usage
   off. Nothing is sent until the user switches it on and confirms. The workspace never falls back from a
   subscription to an API by itself.
3. **Keys are encrypted at rest and never leave the service.** API keys are stored with Windows DPAPI (current user)
   in `data/secrets/`. The database holds only an opaque reference. No route returns a key; profiles report only
   `hasKey`.
4. **Unknown is shown as unknown.** Codex reports no cost, so cost shows "—" (unavailable), not $0. Claude Code
   reports what the same use would cost on the API, labeled as such. Providers without plan limits say
   "unavailable".

## Auth methods

| Profile type | Auth method | Where the credential lives | Billing |
|---|---|---|---|
| Codex (your login) | `external_cli` | Codex's own store (`~/.codex`, or the profile's `CODEX_HOME`) | Subscription (ChatGPT plan's Codex limits) |
| Claude Code (your login) | `external_cli` | Claude Code's own store (`~/.claude`, or the profile's `CLAUDE_CONFIG_DIR`) | Subscription (claude.ai plan limits) |
| Antigravity (your login) | `external_cli` | Antigravity's own store. One login per Windows user, so no separate accounts | Subscription (your Google plan's Antigravity limits); paid AI credits are switched off |
| opencode (your login) | `external_cli` | opencode's own store, or the profile's `XDG_DATA_HOME` | Subscription (OpenCode Go or GitHub Copilot), or free models. Models that may be billed per use are off until allowed on the profile |
| Ollama | `local` | none needed | None: it runs on this PC. Models in Ollama's cloud are off until allowed on the profile |
| Gemini (web), hidden unless `geminiWeb` is on | `web` | Only in the user's own browser. The workspace never sees it | Subscription (the Gemini app's limits, which only Gemini shows) |
| OpenAI API | `api_key` | DPAPI-encrypted file in `data/secrets/` | Pay as you go, to that API account |
| Anthropic API | `api_key` | DPAPI-encrypted file in `data/secrets/` | Pay as you go, to that Console organization (not a claude.ai plan) |
| Gemini API | `api_key` | DPAPI-encrypted file in `data/secrets/` | Pay as you go, to the key's Google Cloud project, or its free tier (not a Google AI plan) |

**Sign in…** on a CLI profile opens the vendor's own sign-in (`codex login` / `claude auth login` / `agy login` /
`opencode auth login`) in a new window,
with the profile's environment. The user signs in there, in the vendor's flow. API keys are typed into a password
field on the PC dashboard only. They go straight to the encrypted store and are never shown again.

## Billing checks before a turn

`checkGate` (`src/workspace/budget.ts`) and the engine's preflight run before anything is sent:

1. The profile is turned on.
2. **Metered profiles** (API): API usage must be on. With a daily or monthly budget, the model must have a price
   entered by the user (USD per million tokens, never guessed). Turns stop when the budget is used up. A warning
   is shown at the notify threshold (default 80%).
3. **Subscription profiles**: if the plan limit was reached and "pause when exhausted" is on (default), new turns
   are refused until the reset time the provider gave. When there is no reset time, they wait until the user
   presses **It has reset: resume** under Usage. After the reset, the profile resumes by itself only if the user
   turned on "allow it again by itself" (off by default).
4. **CLI billing mismatch**: if Codex or Claude Code turns out to be signed in with an API key while the profile
   is a subscription profile, the turn is refused, unless the user allowed API usage for that profile. Claude Code is
   also checked while running: if its init message reports an API key source, the run is stopped before the prompt
   is processed. The profile's environment never passes `OPENAI_API_KEY`, `CODEX_API_KEY`, `ANTHROPIC_API_KEY` or
   `ANTHROPIC_AUTH_TOKEN` to a subscription CLI, and no Gemini or Google Cloud key to Antigravity.
5. **opencode and Ollama** mix models with different payers in one profile. The model is checked before each turn: one that
   may be billed per use, or that runs in Ollama's cloud, is refused unless the profile allows it. A model whose payer
   isn't known counts as billed. If "Use balance" is on in the OpenCode Console, opencode itself takes usage beyond the
   plan from that balance; the workspace can't see or stop that.
6. An API 429 (rate limit) is a retryable error. It never pauses the profile and never switches provider.

## Usage policy (defaults)

| Setting | Default |
|---|---|
| Prefer subscription profiles for new conversations | on |
| Notify at | 80% of a plan window or budget |
| Notify when a limit is reached | on |
| Pause a profile when its plan limit is reached | on |
| Allow it again by itself once the limit resets | off |

Policy changes are PC-only. Budgets and prices are per API profile.

## Claude Code and claude.ai plans

Anthropic doesn't allow third-party products to offer claude.ai login or to route requests through a user's plan
credentials. So Claude Code headless use is **off per profile**, and the workspace offers **Open Claude Code in a
terminal** (with Remote Control) instead. If the user turns headless on (with a confirmation), the workspace runs the
user's own unmodified Claude Code on the user's own PC. Anthropic's documentation says `claude -p` usage with a
claude.ai login counts against the plan's limits. The workspace never handles the credential.

## Anthropic API specifics

The Anthropic adapter uses the official TypeScript SDK with the user's key. The default model is `claude-opus-5-5`.
For models that support it, the request opts into **server-side fallback** (`server-side-fallback-2026-07-01`,
`fallbacks: "default"`). If the model declines, Anthropic may answer with a fallback model, and the reply is labeled
with the model that answered. It is on by default and can be turned off per profile ("If the model declines a
request, let Anthropic retry it on a fallback model"). A refusal that still stands is shown as an error with its
category.

## Multiple accounts

- Each profile can have its **own config folder** ("Separate login", on by default for new CLI profiles):
  `data/profiles/<id>/` becomes `CODEX_HOME` or `CLAUDE_CONFIG_DIR` for that profile only. The user's global CLI
  configuration is never written to by the workspace. (Codex itself records a folder used in agent mode as trusted in
  its own `config.toml`.) A Codex profile folder gets `cli_auth_credentials_store = "file"`, so its login
  stays inside that folder.
- The seeded profiles ("your Codex login", "your Claude Code login") use the CLI's normal configuration, read-only
  from the workspace's side.
- Removing an isolated profile deletes its config folder (only inside `data/profiles/`). Removing a non-isolated
  profile never touches the CLI's login.
- A **project** can name a default profile (a work account for a work repository). New conversations in that
  folder start with it, and the user can still pick another.
- Switching a conversation to another account or provider needs explicit consent with a preview (see
  [session-and-handoff.md](session-and-handoff.md)). There is no automatic account rotation.

Isolation is implemented and its environment handling is unit-tested. It has **not** been verified with two real
logins of the same CLI on one PC. See [provider-capabilities.md](provider-capabilities.md).

## What never happens

- No browser credential extraction, cookie reuse, session-token scraping or private web APIs.
- No consumer login offered through the workspace UI.
- No API call without the user enabling API usage on that profile.
- No key, token or credential in the database, the log, a response, or the browser.
- No silent switch from a subscription to a paid API, or from one account to another.
