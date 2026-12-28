# Provider capabilities

What each integration can do, how it is done, and how sure we are. Status values:

- **Officially supported**: the vendor documents this interface for this use.
- **Experimentally verified**: tested live against the real provider on this PC (date given), outside the vendor's
  promises.
- **Stand-in only**: implemented and covered by automated tests against a local stand-in that speaks the
  protocol (`test/fixtures/fake-codex.mjs`, `fake-claude.mjs`, `fake-agy.mjs`, local HTTP servers), but not yet seen with the real
  provider.
- **Unsupported**: not possible, or not allowed, through this integration.
- **Unknown**: not checked.

Last updated 2026-12-24 (version 0.7.0; Codex checked with CLI 0.180.0, first with 0.157.0; Antigravity with CLI 1.6.4).
Later checks have their own dates below. Live checks used a ChatGPT Plus login for Codex, a Google AI Pro login for
Antigravity and, since 2026-12-25, a Claude Pro login for Claude Code. No API keys were used, so no paid API calls were made.

## Codex (`codex app-server`)

Runs the user's own Codex CLI as `codex app-server` (JSON-RPC lines over stdio) with the login Codex already has.
One app-server process per profile, started on demand.

| Capability | How | Status |
|---|---|---|
| Interface | `codex app-server`: OpenAI's documented protocol for editor integrations | Officially supported |
| Sign-in state and plan | `account/read` | Experimentally verified 2026-12-21 (ChatGPT Plus shown) |
| Plan limits (5-hour and weekly) | `account/rateLimits/read`, `account/rateLimits/updated` | Experimentally verified 2026-12-21 |
| Model list | `model/list` (the default the login can use; the list depends on the installed Codex version, so an old CLI hides new models) | Experimentally verified 2026-12-24 |
| Chat (read-only sandbox, empty folder, no approvals) | `thread/start` + `turn/start`, `sandbox: read-only` | Experimentally verified 2026-12-21 |
| Streaming text | `item/agentMessage/delta` | Experimentally verified 2026-12-21 |
| Markdown, tables, code in replies | rendered by the workspace | Experimentally verified 2026-12-21 |
| Token usage | `thread/tokenUsage/updated` | Experimentally verified 2026-12-21 |
| Cost | not reported by Codex | Unsupported (shown as unavailable) |
| Agent mode commands, streamed output, exit code | `item/started`, `item/commandExecution/outputDelta`, `item/completed` | Experimentally verified 2026-12-21 |
| Command approval (ask before anything not read-only) | `approvalPolicy: untrusted` → `item/commandExecution/requestApproval` → `accept` / `acceptForSession` / `decline` | Experimentally verified 2026-12-21 (Allow once) |
| "Auto inside the folder" (opt-in per profile) | `approvalPolicy: on-request`, `workspaceWrite` sandbox limited to the folder, no network | Experimentally verified 2026-12-21 |
| File-change approval | `item/fileChange/requestApproval` | Experimentally verified 2026-12-24 (Allow once) |
| Diff of the turn | `turn/diff/updated`, plus `git status` / `git diff` in the folder | Stand-in only for the event; git part tested on real repositories |
| Continue a thread after a restart | `thread/resume` | Experimentally verified 2026-12-21 (second turn after a service restart) |
| Thread lost (Codex forgot it) | new thread seeded with the conversation so far | Stand-in only |
| Stop | `turn/interrupt` | Experimentally verified 2026-12-24 (then continued the same conversation) |
| Add to a running turn | `turn/steer` | Experimentally verified 2026-12-28 (as the answer to a question) |
| Questions with options | an `agentMessage` with `delivery: "async"` and `questions`: Codex waits a while by itself, and the answer goes to the running turn with `turn/steer` (after the turn, as the next message) | Experimentally verified 2026-12-28 (two questions, answered in the page) |
| Questions it stands still for | `item/tool/requestUserInput` → `answers`; a secret answer is passed on and not kept | Stand-in only (Codex 0.180 didn't ask this way in its default mode) |
| Forms of MCP servers | `mcpServer/elicitation/request` with `mode: "form"`; other modes are declined with a notice | Message and answer experimentally verified 2026-12-28; the card: stand-in only |
| A yes before an MCP tool runs | the same request with `codex_approval_kind`; "for this session" is `_meta.persist`. Declined in chat mode | Message and both answers experimentally verified 2026-12-28; the card: stand-in only |
| Images | `localImage` input items | Experimentally verified 2026-12-28 |
| PDFs | no input type of its own: pictures of the first 40 pages, drawn on this PC | Experimentally verified 2026-12-28 |
| Editing a message, answering again | `thread/fork` with `lastTurnId` | Experimentally verified 2026-12-28 (what was replaced is not known to it any more) |
| Plan limit reached | `error` with `usageLimitExceeded`, profile paused | Stand-in only |
| Codex signed in with an API key | detected from `account/read`; refused on a subscription profile unless API usage is allowed | Stand-in only |
| Separate profiles (`CODEX_HOME` per profile) | its own config folder with `cli_auth_credentials_store = "file"` | Unknown (needs a second real login; environment handling is unit-tested) |
| ChatGPT memory, custom GPTs, ChatGPT history | not part of Codex | Unsupported |

## Antigravity (`agy acp`)

Runs the user's own Antigravity CLI through its official Agent Client Protocol server, with the login it already has.
The full matrix, with what is documented and what was seen, is in [antigravity-acp.md](antigravity-acp.md).

| Capability | How | Status |
|---|---|---|
| Interface | `agy acp`: documented by Google for any ACP client | Officially supported |
| Sign-in state | `agy login --status`; the address is not kept | Experimentally verified 2026-12-24 |
| Models | `session/new`, `agy models` | Experimentally verified 2026-12-24 |
| Chat (no tools at all) | an agent definition without tools, deny rules, and every request declined | Experimentally verified 2026-12-24 |
| Streaming text, token usage | `agent_message_chunk`, `usage` in the result | Experimentally verified 2026-12-24 |
| Agent mode approvals | every tool set to "ask"; `session/request_permission` → allow once / deny | Experimentally verified 2026-12-24 (file change allowed, command denied, reading and writing outside the folder denied) |
| "Auto inside the folder" (opt-in) | file changes inside the folder answered by the workspace after checking the real path; commands still asked | Experimentally verified 2026-12-24 |
| Allow for the whole session | not offered by Antigravity | Unsupported |
| Continue after a restart | `session/resume` | Experimentally verified 2026-12-24 |
| Session lost | one new session with the conversation so far | Experimentally verified 2026-12-24 (the error); replacement: stand-in only |
| Stop, also while an approval is open | `session/cancel` | Experimentally verified 2026-12-24 |
| Add to a running turn | a second `session/prompt` | Experimentally verified 2026-12-24 |
| Images | image blocks | Experimentally verified 2026-12-24 |
| PDFs | pictures of the first 40 pages | Experimentally verified 2026-12-28 |
| Editing a message, answering again | a new session with the conversation up to there as text (ACP can't fork at an earlier point) | Experimentally verified 2026-12-28 |
| A project's own hooks | asked about first, since Antigravity runs them without asking | Experimentally verified 2026-12-24 |
| Quota used up, signed out, crash | error with a clear reason; the profile is paused on a used-up quota | Stand-in only |
| Paid AI credits | switched off in the workspace's own settings | Setting accepted; not provoked |
| Cost | not reported | Unsupported (shown as unavailable) |
| Several accounts | the login belongs to the Windows user | Unsupported |
| Taking over sessions of the CLI, App or IDE | they are kept elsewhere | Unsupported |
| Together with the official Remote Control | separate programs; no conflict documented | Unknown (not run at the same time) |

## Claude Code (`claude -p`)

Runs the user's own, unmodified Claude Code as `claude -p --output-format stream-json --verbose
--include-partial-messages`, one process per turn, resuming the session with `--resume`. It is **off per profile**
until the user turns on "headless" (with a confirmation). Otherwise the workspace offers to open Claude Code in a
terminal with Remote Control.

| Capability | How | Status |
|---|---|---|
| Interface | headless mode, stream-json output: documented by Anthropic | Officially supported |
| Use with a claude.ai plan login from a third-party app | Anthropic doesn't let third-party apps offer claude.ai login or route requests through plan credentials. This runs the user's own Claude Code on their PC, opt-in | Not offered by default; the user decides |
| Sign-in state | `claude auth status` (expired logins detected) | Experimentally verified 2026-12-21 (reported "expired", correctly) |
| Chat (no tools, no MCP servers) | `--tools "" --strict-mcp-config` | Experimentally verified 2026-12-27 |
| Streaming text | `stream_event` / `content_block_delta` | Stand-in only |
| Cost per turn | `total_cost_usd` in the result (what the use would cost on the API) | Stand-in only |
| Agent mode approvals | `--permission-prompt-tool mcp__agentmonitor__approve`: a stdio MCP server (`AgentMonitor.exe mcp-permission`) asks the workspace over a per-turn token | Stand-in only (the real MCP server and bridge are used in the tests) |
| "Auto" for file edits (opt-in) | `--permission-mode acceptEdits`; commands still asked | Stand-in only |
| Allow for the whole session | not available through the permission tool | Unsupported (only Allow once / Deny) |
| Working folder | the conversation's folder; an empty one of its own in chat mode. Up to 0.10.5 it was Agent Monitor's own folder by mistake | Experimentally verified 2026-12-28 |
| The project's own settings (`.claude/settings*.json`, `.mcp.json`) | Claude Code's trust question doesn't come up in `-p` mode, so the workspace asks it, again when the files change; not for folders trusted in Claude Code | Stand-in only |
| Continue the session | `--resume <id>`; an unknown one is recognized by `startup_failure_reason` | Experimentally verified 2026-12-28 |
| Stop | ends the process; the next message resumes | Stand-in only |
| Add to a running turn | n/a in `-p` mode | Unsupported |
| Images, PDFs | `--input-format stream-json` with image and document blocks, only for messages that have some | Experimentally verified 2026-12-28 |
| Editing a message, answering again | `--resume <id> --fork-session --resume-session-at <message>` | Experimentally verified 2026-12-28 (what was replaced is not known to it any more) |
| Plan limits | not reported to `-p` | Unsupported (unavailable) |
| API key in use behind a subscription profile | `apiKeySource` in the init message: stopped before anything is sent | Stand-in only |
| Separate profiles (`CLAUDE_CONFIG_DIR`) | its own config folder; API key variables removed from the environment | Unknown (needs a second real login) |
| Terminal fallback (Remote Control) | the monitor's launcher | Experimentally verified (monitor end-to-end test, 0.4.0) |

## Gemini (web): the Gemini app, by hand

Checked 2026-12-28: Google documents no way for another program to use the Gemini app's plan. Gemini CLI stopped
serving personal accounts on 2026-06-18 (Google points to Antigravity instead), the Gemini API is billed or rated
separately, and Google may refuse sign-ins from browsers embedded in another app. So this profile prepares questions and
keeps answers, and the user does the rest on gemini.google.com in their own browser.

Hidden since 2026-12-28: copying by hand was too much work in practice. `"geminiWeb": true` in `config.json` brings it back.

| Capability | How | Status |
|---|---|---|
| Question as a card, with a button that copies it and opens Gemini | `web_prompt` block; the address is fixed in the page | Stand-in only (nothing is sent to Google in tests) |
| Prefilled question in the address | not documented by Google | Unsupported |
| Answer pasted back, replaced later, also after a restart or from a phone | `POST …/messages/:id/answer` | Stand-in only |
| Follow-up in the same Gemini chat, or the whole conversation for a new one | `GET …/messages/:id/prompt` | Stand-in only |
| Handoff to and from the other agents, with preview and consent | as for every provider | Stand-in only |
| Limits | only in Gemini: Settings → Usage limits (5 hours and weekly) | Unsupported |
| Whether the limits are apart from Antigravity's | Gemini's help doesn't mention Antigravity; Antigravity's plans page speaks of "your shared Gemini quota" for AI Pro | Unknown |
| Models, images, tools | chosen or attached in Gemini | Unsupported here |

## OpenAI API (bring your own key)

| Capability | How | Status |
|---|---|---|
| Interface | `POST /v1/chat/completions` with `stream: true`, `stream_options.include_usage` | Officially supported |
| Off until the user allows API usage (with a confirmation) | budget gate | Stand-in only (local HTTP server) |
| Streaming text, token usage | SSE chunks | Stand-in only |
| Key refused (401/403) | error, not retryable | Stand-in only |
| Rate limited (429) | retryable error; the profile is **not** paused | Stand-in only |
| Model list | `GET /v1/models` | Stand-in only |
| Images, PDFs as pictures of their pages | `image_url` data URLs | Stand-in only |
| Editing a message, answering again | the messages are sent on every turn anyway | Stand-in only |
| OpenAI-compatible endpoints | `baseUrl` setting; https only, plain http only on 127.0.0.1/localhost | Stand-in only |
| Tools, file access | not in this integration | Unsupported (chat only) |

## Anthropic API (bring your own key)

| Capability | How | Status |
|---|---|---|
| Interface | official `@anthropic-ai/sdk` (1.23), Messages API streaming | Officially supported |
| Default model | `claude-opus-5-5` | Stand-in only |
| Server-side fallback on refusals | beta `server-side-fallback-2026-07-01`, `fallbacks: "default"`; on by default, can be turned off per profile; answers from a fallback model are labeled | Stand-in only |
| Refusal (`stop_reason: refusal`) | shown as an error with its category | Stand-in only |
| Streaming text, token usage including cache reads | SDK stream + `finalMessage()` | Stand-in only |
| Key refused, rate limited | auth error / retryable error (not paused) | Stand-in only |
| Model list | Models API (free), falls back to a built-in list | Stand-in only |
| Images, PDFs | base64 image and document blocks | Stand-in only |
| Editing a message, answering again | the messages are sent on every turn anyway | Stand-in only |
| Tools, file access | not in this integration | Unsupported (chat only) |

## Official web apps and imports

| Capability | How | Status |
|---|---|---|
| Open ChatGPT, Claude, Codex (cloud), Gemini | links to the vendor's own sites (Agents & accounts) | Officially supported (plain links) |
| Sync web-app history into the workspace | would need private APIs or session cookies | Unsupported by design |
| Import a ChatGPT export (`conversations.json` or the export zip) | started by the user; branches resolved to the current one; stored as local copies, labeled as imports | Stand-in only (constructed export) |
| Import a Claude export | same | Stand-in only (constructed export) |
| Import twice | duplicates detected by source id | Stand-in only |

## Conversations the agents keep on this PC

Import → From this PC (PC only; a phone or a paired computer can't list or import them). Copies the text of both sides;
commands, file changes and images stay out, and so does everything a program put into the conversation by itself.

| Agent | Listed and read through | Continued through | Status |
|---|---|---|---|
| Codex | `thread/list`, `thread/read` of its app-server | `thread/fork` | Experimentally verified 2026-12-28 |
| Claude Code | its session files (`~/.claude/projects/*/*.jsonl`); there is no command that lists them, so a new version may need changes here | `claude -p --resume <id> --fork-session` | Experimentally verified 2026-12-28 (2.1.358) |
| Antigravity | `session/list`; `session/load` on a copy of the conversation's file | `session/fork` on a copy | Experimentally verified 2026-12-28. Conversations of `agy -p` are not in its own list, so they aren't offered |

The original is never written to: each agent makes a session of its own with the earlier conversation in it. That happens
with the first message, not at the import, so importing uses no tokens. If the folder is gone, or agents may not work
there, the copy is plain text and can be continued with any profile, like an export. Conversations that were started in
the workspace are left out. At most 500 per agent are listed.

## Kept from the monitor

opencode stays managed by the monitor (status, remote control, starting sessions). It is not a workspace chat provider.
It has an ACP server too, so it is the natural next one. Antigravity's sessions outside the workspace, its usage and
its official Remote Control also stay in the monitor.

## Architecture only (no provider yet)

- **Gemini API**: would be a new adapter. Nothing implemented.
- **Ollama and other local servers**: an OpenAI API profile with a `http://127.0.0.1:…/v1` base URL can reach an
  OpenAI-compatible local server, but it is treated as a metered API (needs a key and API usage switched on). A
  proper `local` billing type exists in the data model; no provider uses it yet.
- **Other OpenAI-compatible providers**: through the OpenAI API provider's `baseUrl`.
