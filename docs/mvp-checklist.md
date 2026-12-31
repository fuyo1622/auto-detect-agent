# Universal AI Workspace — MVP v1 checklist

The working checklist for the MVP, kept so work can resume in a later session. Update it whenever something
changes.

Legend: `[x]` done and tested · `[~]` done, verified only partly (see the note) · `[ ]` not done.
Evidence column: **U** unit or integration test (`npm test`), **B** browser test (`npm run e2e:workspace`), **M** the
monitor's end-to-end test (`npm run e2e`), **L** live check against the real provider (date), **S** stand-in only.

Last updated 2026-12-30, version 0.10.15. `npm test`: 477/477. `npm run e2e:phone:exe`: 68/68. `npm run e2e:workspace:exe`: 111/111. `npm run e2e:providers:exe`: 36/36.
`npm run e2e:update`: 19/19. `npm run e2e:hosts:exe`: 49/49. `npm run e2e:window:exe`: 36/36. `npm run e2e:remote:exe`: 25/25. `npm run e2e:exe`: 40/40. Details of 0.7.0: [v0.7.0-checklist.md](v0.7.0-checklist.md). On a very busy PC some tests time out; run them again alone before looking for a bug. Run `e2e:exe` by itself: next to
another test that starts Edge, Microsoft's push service accepts the "Stopped unexpectedly" push but doesn't deliver it.

## Phase A — Foundation

| | Item | Evidence |
|---|---|---|
| [x] | Repository inspected, test baseline recorded (0.4.0: 162 tests, all passing) | U |
| [x] | Provider capability matrix | [architecture/provider-capabilities.md](architecture/provider-capabilities.md) |
| [x] | Separate concepts: provider, account, service, profile, auth method, billing, runtime, session, conversation, task | `src/workspace/types.ts`, DB schema |
| [x] | SQLite persistence (`node:sqlite`, no new native dependency), versioned migrations, backup before upgrade, newer DB refused | U (`ws-units`) |
| [x] | Upgrade from 0.4.0 keeps config, paired devices and session history (`state.json` untouched, workspace in its own DB) | U (`server.test`, `ws-units`), M |
| [x] | Adapter interface with optional capabilities and normalized events | `adapters/types.ts`, U |
| [x] | Secrets never in the DB in plain text (DPAPI store) | U (`ws-server`: scans every data file for the key) |

## Phase B — Functional chat

| | Item | Evidence |
|---|---|---|
| [x] | Unified chat UI: sidebar (new, search, projects, active, pinned, recent, archived, accounts, usage, import, settings), header, messages, composer | B, L |
| [x] | Persistence of conversations, messages, drafts (per conversation, in the browser) | U, B |
| [x] | Streaming with reconnect and replay (SSE, epoch + sequence, reset after a restart) | U, B |
| [x] | Provider, profile, model and billing labels on every reply | B, L 2026-12-21 |
| [x] | Real subscription-backed integration: Codex with a ChatGPT login | L 2026-12-21 (Plus) |
| [x] | Claude Code headless chat (opt-in) | U, B, L 2026-12-27 |
| [~] | Optional API integrations: OpenAI-compatible and Anthropic (official SDK, server-side fallback on by default) | U against local servers. No live call (needs a key and paid usage) |
| [x] | Markdown, syntax highlighting, copy code, tables, math (MathML), collapsible tool output, timestamps | U (`ws-units`), B, L |
| [x] | Stop, Retry, auto-scroll that respects manual scrolling, "Latest" button | B, L |
| [x] | Untrusted Markdown can't inject HTML or script (allowlist test) | U |
| [x] | Attachments: pictures, PDFs and text files, byte-checked (pictures only before 0.10.8) | U, B, L 2026-12-28 with Codex, Claude Code and Antigravity |

## Phase C — Coding agent

| | Item | Evidence |
|---|---|---|
| [x] | Working-directory selection: known folders, typed path (PC only), unsafe folders refused, phones limited to known folders | U, B, L |
| [x] | Codex agent mode: commands, streamed output, exit codes | L 2026-12-21, U, B |
| [x] | Approvals: ask before anything not read-only by default; "auto inside the folder" opt-in with confirmation | L 2026-12-21 (Allow once), U |
| [x] | Codex file-change approvals | L 2026-12-24 (Allow once, Codex 0.180.0), U, B |
| [~] | Claude Code agent mode through the permission MCP server (Allow once / Deny) | U, B (real MCP server and bridge, stand-in CLI). No approval seen live yet |
| [x] | Claude Code terminal fallback (Remote Control) | M (0.4.0 launcher), button in the new-conversation form |
| [x] | Tool-execution UI: tool cards, permission cards, "Needs approval" in the sidebar, push to phones | U, B, L |
| [x] | Interrupt (Stop) and steer ("Add to turn") | Stop: L 2026-12-24 (Codex, then continued the conversation), U, B. Steer: L 2026-12-28 (Codex, as the answer to its question), U |
| [x] | Resume: native session resume after a service restart | L 2026-12-21 (Codex `thread/resume`), U |
| [x] | Git status and diff, including new files | U, B |

## Phase D — Unified workspace

| | Item | Evidence |
|---|---|---|
| [x] | Chat → agent transition in the same conversation, with folder and confirmation | U |
| [x] | Manual provider/profile switching with preview, editable context, consent; sent exactly once | U, B |
| [x] | Checkpoint handoff (objective, requirements, constraints, decisions, completed, failed, remaining, files, git, tests, next action), saved after each agent turn | U, B |
| [~] | Multi-account profiles: create, rename, remove, default, per-project default, choose per conversation, isolated config folders | U, B. Isolation not verified with two real logins |
| [x] | Usage dashboard: tokens, cost (or unavailable), plan limits, budgets, policy, resume | U, L (Codex limits) |
| [x] | Budgets and policy: API off by default, daily/monthly budgets with the user's prices, notify near limits, pause when exhausted, optional resume after reset | U |
| [x] | Background execution and reconnect: replies run in the service; stopped cleanly at shutdown | U, B |

## Phase E — Polish

| | Item | Evidence |
|---|---|---|
| [x] | Responsive layout: desktop, overlay panel at 900–1199px, drawer below 900px, 16px inputs on phones | B (390×844), manual check at 375×812 and 1024 |
| [x] | PWA: service worker caches the workspace files; the monitor PWA still works | M, B |
| [~] | iPhone PWA on a real device | L 2026-12-29: pairing, push messages, an approval of a Codex command, and turning remote control on. Sending a message from it is still to be seen |
| [x] | Errors and empty states (no profiles, signed out, limits, folder errors, offline banner) | B, manual |
| [x] | Keyboard shortcuts (Enter, Shift+Enter, Esc, Ctrl+K, Alt+N, Alt+↑/↓, Ctrl+/, Ctrl+J, ?) | manual |
| [x] | Accessibility basics: labels, roles, focus trap in dialogs, live region, aria-current | manual |
| [x] | Light and dark themes (system or chosen) | manual |
| [x] | Migration verification | U |
| [x] | Packaging: `npm run build` bundles the workspace into `AgentMonitor.exe` | build output (see the final report) |
| [x] | Docs: README, architecture docs, this checklist, roadmap | — |

## After the MVP

| | Item | Evidence |
|---|---|---|
| [~] | Program updates from the app: installed and newest version, Update with confirmation (PC only), new models without a restart | U, B with a stand-in updater. Real versions looked up 2026-12-24; `codex update` run for real in a terminal, the others not |
| [x] | Antigravity as a workspace provider through ACP (0.7.0) | U, B, L 2026-12-24 |
| [~] | Several computers: pairing, remote conversations, approvals, reconnecting, moving a conversation (0.7.0) | U, B with two installations on one PC. Not on two physical computers |
| [x] | Limits in Chinese and pinned requirements survive handoffs (0.7.0) | U, B |
| [x] | The app opens in a window of its own instead of the browser (0.8.0) | U, `npm run e2e:window:exe` with the real web view. Not tried on Windows 10 |
| [x] | Traditional Chinese next to English: pages, messages of the PC, push, tray icon, window (0.9.0) | U (fails when a text has no translation), `npm run e2e:window:exe`, M at desktop and phone size. Push in Chinese not seen on a real iPhone |
| [x] | Claude Code's 5-hour and weekly limits, in the monitor and the workspace (0.10.0) | U, B, L 2026-12-25 (Pro plan, no tokens used). Limits of single models not seen live |
| [x] | Thinking level chosen apart from the model, for Claude Code, Codex and Antigravity, in conversations and for new sessions (0.10.1) | U, B, L 2026-12-25: Codex recorded each chosen level and Antigravity answered at each; Claude Code reported the level it applies (no turn used) |
| [x] | Plan limits next to every conversation (sidebar, or message box on a phone) and on all account cards (0.10.2) | U, B, L 2026-12-26 with the real limits of Claude Code, Codex and Antigravity |
| [x] | Every version of Claude Code's models, from its own list, and thinking levels for Antigravity's default model (0.10.3) | U, B, L 2026-12-27: Sonnet 5.5, Haiku 4.5, Haiku 5.5 and the default answered as chosen, Antigravity at low and at its default. Fable and Mythos not tried |
| [x] | Starting Tailscale from the app, in the sidebar and on the Phone setup page, or by itself when the app starts (off by default) (0.10.4) | U, B with a stand-in Tailscale. The real one was started from the app on 2026-12-29 and connected after 12 seconds. Not yet seen: by itself when the app starts |
| [~] | The Gemini web app as a profile: the workspace prepares the question, the user sends it on gemini.google.com and pastes the answer back (0.10.5). Hidden unless `geminiWeb` is on in the config | U, B. No real round trip with a signed-in Gemini yet, and not tried on a real iPhone |
| [x] | Importing conversations that Codex, Claude Code and Antigravity keep on this PC, and going on with them in a new session (0.10.6) | U, B, L 2026-12-28: all of this PC's conversations listed and read (94 in 2.3 s) into a database that was deleted again; one short test conversation of each agent continued, the original unchanged |
| [x] | Claude Code works in the conversation's folder, notices a lost session, and a project's own settings need a yes (0.10.6) | U, B, L 2026-12-28 for the folder and the lost session |
| [x] | Codex's questions with options, answered in the conversation, from the phone or another computer (0.10.7) | U, B, L 2026-12-28: two questions of Codex 0.180 answered by clicks, and it went on with them |
| [~] | Forms of MCP servers, and a yes before an MCP tool runs in Codex (0.10.7) | U. The messages and answers were checked with the real Codex and a small MCP server (2026-12-28), not yet through the page |
| [x] | Editing a sent message and answering the last one again, with the replaced part kept as an earlier version (0.10.8) | U, B, L 2026-12-28: Codex, Claude Code and Antigravity no longer knew what was replaced, and went on correctly after going back. Not live with the API providers |
| [x] | Putting back files that an agent changed, one reply or everything since, and undoing that (0.10.8) | U, B, L 2026-12-28 with the three agents in a test folder |
| [x] | Backing up the whole workspace and restoring it, by hand and once a day (0.10.8) | U, B, and a made-up workspace of 400 conversations and 232 MB. Not yet with a real workspace |
| [~] | opencode in the workspace, with approvals, questions and thinking levels (0.10.9) | U, B, L 2026-12-29 with a free model of opencode 2.6.7 (25 checks). Chat mode with a model of a plan: stand-in only |
| [~] | Ollama and Gemini API profiles (0.10.9) | U, B with stand-in servers. The real Gemini API only answered an invalid key; Ollama isn't installed here |
| [x] | A note when a conversation gets long, and going on in a new session with key points, recent text or the model's own summary (0.10.9) | U, B; the size of the context read from real replies of Codex, Antigravity and Claude Code (L 2026-12-29) |
| [~] | Push messages about conversations on a paired computer (0.10.9) | U, B with two installations on one PC. Not yet on a real phone |
| [x] | Attached files go along when a conversation moves to another computer; adding a folder there after a yes (0.10.9) | U, B with two installations on one PC |
| [~] | Agent Monitor updates itself from signed releases, and goes back when the new version doesn't start (0.10.9) | U, B, and the packaged program replacing itself with a test key. The first release with the real key is 0.10.9 (2026-12-29); the published 0.10.9 updated itself to 0.10.10 from GitHub, in a sandbox, the same day |
| [~] | Android app (0.10.9) | The PC side and the page: U, B with a stand-in for the app. The app itself on emulators of Android 14 and 16, on GitHub (30 checks each, 2026-12-29), and its connection alone in plain Java (19 checks). Not yet on a real phone |
| [x] | Claude Code's always-on remote control turned on and off from the phone, for one folder (0.10.11) | U, `npm run e2e:remote:exe` with a stand-in, L 2026-12-29 with Claude Code 2.1.358 from the page at phone size: on, back after it ended and after a restart, off. Not yet turned on from a real phone; **New session** with Remote Control from the iPhone worked, with a conversation in the Claude app (L 2026-12-30) |
| [~] | A phone may make folders, update programs, and see files, pages and the agents' own conversations, each allowed on the PC (0.10.13) | U, `npm run e2e:phone:exe` with stand-ins at 375 px, `npm run e2e:update` asked for by a phone. **Continue here** from a real iPhone with the real Claude Code (L 2026-12-30). The rest not yet on a real phone, nor web pages over the real Tailscale address |
| [x] | A conversation goes to the Claude app and back in one session; the workspace comes first on a phone (0.10.14) | U, `npm run e2e:phone:exe` with stand-ins at 375 px. Opening one in the real Claude app with Claude Code 2.1.358: same session, about 2 seconds, nothing sent (L 2026-12-30), and from the user's iPhone, where the conversation went on in the Claude app (L 2026-12-30). What was written there came back into the same conversation (L 2026-12-30) |
| [~] | A button for that below the reply, a question before going on in a copy, and open pages that load themselves again after an update (0.10.15) | U, `npm run e2e:phone:exe` with stand-ins at 375 px. Not yet on a real phone |

## Still to verify (needs the user)

1. Claude Code live: one agent turn with an approval.
2. API providers live: put a key in a profile, allow API usage, send one short message (paid; the Gemini API has a free tier).
3. A second Codex or Claude Code login in an isolated profile.
4. Two physical computers over Tailscale: pair them, send a message, answer an approval.
5. The PWA on the iPhone: send a message from the workspace.
