# Multi-agent hub: availability survey

Surveyed 2026-12-16 on this PC (Windows 11). Goal: turn Agent Monitor into one entrance for every AI coding
subscription: see which agents are installed and signed in, start any of them in any folder, watch their sessions
and quotas, and control them from the phone.

"Verified" below means checked on this PC by running the command. Everything else comes from vendor docs (see
Sources).

## 1. What is on this PC

| Agent | Version | Signed in | Desktop app | Official remote control | State on this PC |
|---|---|---|---|---|---|
| **Claude Code** | 2.1.358 | Yes, claude.ai subscription | Claude app 19.28495 | `claude --remote-control`, or `claude remote-control` as a multi-session server (`--spawn same-dir`). Phone: Claude app / claude.ai/code | Works. Agent Monitor watches and repairs both, and turns the server on and off (0.10.11). The server asks once on the PC (y/n) and needs a trusted folder; after that it runs without a terminal, and takes up the same conversation when it starts again. |
| **OpenAI Codex** | CLI 0.157.0, bundled with the Codex app | Yes, ChatGPT login | Codex app 26.1212 | `codex remote-control start` (daemon). Phone: ChatGPT app. Windows supported since May 2026 | Daemon not running. The Windows Job Object bug that blocked it here ([openai/codex#44503](https://github.com/openai/codex/issues/44503)) is **fixed in 0.157.1**; this PC has 0.157.0. Not tested yet. |
| **Google Antigravity** (`agy`) | CLI 1.5.27, IDE 2.1.4 | Yes, Google account (`agy usage` works) | Antigravity IDE | `agy --remote-control`, or `agy remote-control start` (always-on, a Scheduled Task on Windows). Phone/web: Antigravity dashboard | Daemon "not registered". Not tested yet. |
| **opencode** | 2.3.2 (npm) | Yes, 2 "OpenCode Go" credentials | None | `opencode pair` (local) or `opencode pair --remote` (OpenTunnel, **exposes the server to the internet**). Official iOS/Android apps reported | Background service running at `127.0.0.1:28894`. |
| GitHub Copilot CLI | not installed (`gh` is) | n/a | n/a | `copilot --remote`, GA since May 2026, GitHub Mobile / github.com | Install with `gh copilot` if you have a Copilot plan. |
| Cursor CLI | not installed (only a 2024 `.cursor` folder) | n/a | n/a | `/remote-control`, newer and buggy per forum reports | Skip for now. |
| Gemini CLI | not installed | n/a | n/a | n/a | Antigravity CLI covers Google here. |

Every installed agent has its **own** official remote control and phone app. None of them can see another vendor's
sessions.

## 2. How a hub can drive each agent

| | Claude Code | Codex | Antigravity (`agy`) | opencode |
|---|---|---|---|---|
| Start interactive | `claude` | `codex` | `agy` | `opencode` |
| Start with remote control on | `--remote-control` | daemon `remote-control start` (sessions run on it) | `--remote-control` | `pair` / `serve` |
| One-shot, no UI | `claude -p` | `codex exec` | `agy -p` | `opencode run` |
| Structured output | `--output-format stream-json`, `--input-format stream-json` | `exec --json` (JSONL) | `--output-format stream-json`, `--input-format stream-json` | HTTP API, `session export` |
| Long-lived protocol | none official (Agent SDK; third-party ACP adapter) | **`codex app-server`**: documented JSON-RPC over stdio or WebSocket (`thread/*`, `turn/*`, approvals) | **`agy acp`** (Agent Client Protocol), `agy agentapi` | **HTTP server** (`opencode serve` / background service), `opencode acp` |
| List / resume sessions | `~/.claude/sessions/*.json` (used today), `--resume`, `claude agents --json`, `--bg` | `codex resume`, `thread/list` | `agy conversations`, `--conversation` | `opencode session list` |
| Quota / usage | no command; the `get_usage` control request over stream-json input (experimental, verified with 2.1.328; used since 0.10.0) | `account/rateLimits/read`, `account/usage/read` in app-server (verified in the generated schema) | `agy usage` (verified: weekly and 5-hour limits, per model family) | `opencode stats` |
| Thinking level | `--effort low…max`; `CLAUDE_CODE_EFFORT_LEVEL` wins over it; the `initialize` control request lists the levels per model | per model in `model/list` and `models_cache.json`; `effort` in `turn/start` (stays for later turns), `-c model_reasoning_effort=…` | part of the model id (`gemini-4-neon-high`), as `agy models` lists it | none found |

## 3. Three ways to do remote control

**A. Use each vendor's remote control (what Agent Monitor does for Claude today).** The hub starts agents with their
own remote control on, watches them, and repairs them. The conversation happens in each vendor's phone app.
Official approvals, diffs and notifications for free; no terms-of-service risk. Downside: four phone apps.

**B. The hub's own phone chat for every agent.** Extend the existing PWA (over Tailscale) into a chat client that
talks to Codex app-server, `agy acp`, opencode's API and `claude -p` stream-json. One app for everything, but a large
build (chat, approvals, diffs, images per agent), and see the Claude constraint below.

**C. Hybrid (recommended).** The hub is the one entrance: on the PC dashboard or the phone you pick an agent, a
folder and a model, and the hub starts it on the PC with that agent's remote control on, then hands you a link into
that agent's own app. The hub also shows every agent's sessions, health and remaining quota in one list, and
reconnects dropped ones. An in-hub chat (B) can be added later, agent by agent, starting with Codex app-server
because it is the most complete documented protocol.

## 4. Constraints

- **Claude subscriptions.** Anthropic's terms do not let third-party products route requests through Free, Pro or
  Max credentials. Running the official `claude` program on your own PC is fine, so the hub must always launch the
  official CLI and never read or reuse its login token. Anthropic's support page says programmatic use (`claude -p`,
  the Agent SDK) draws from a separate credit rather than the plan's normal limits, so option B for Claude would
  spend that credit. Check the current terms before building B for Claude.
- **opencode `pair --remote`** opens the server to the internet through OpenTunnel. This project keeps everything
  inside Tailscale, so the hub should use `opencode serve` behind `tailscale serve` instead.
- **Codex needs 0.157.1 or later** for its remote-control daemon on this PC (bug above). The Codex app bundles the
  CLI, so updating the app (or `codex update`) is the fix.
- **Testing from Claude's tools** runs inside the Claude app's container; real installs must be driven through
  `explorer.exe` (already the practice in this repo).

## 5. What can be reused from this repo

| Today | Becomes |
|---|---|
| `src/sources/claude.ts` | One source per agent: `claude.ts`, `codex.ts`, `agy.ts`, `opencode.ts`, behind a common interface (detect, list sessions, launch, quota) |
| `helper/ProcHelper.cs`, `src/proc/helper.ts` (lists `claude.exe`) | Also lists `codex.exe`, `agy.exe` and opencode's process |
| `src/launch.ts` (Windows Terminal tabs) | Launcher for any agent with its remote-control flag |
| `src/types.ts` (`Host = cli \| desktop`, `AppId = claude-desktop`) | Adds an `agent` field to sessions and apps |
| Web push, pairing, `tailscale serve`, PWA, installer, tray | Unchanged |

## 6. Suggested first version (option C)

1. **Agent list:** for each of the four, installed or not, version, signed in, remote control on or off, quota left.
2. **Launcher:** pick agent, folder and model on the PC or phone, start it in Windows Terminal with remote control
   on, open the right link.
3. **Sessions:** one list for all agents. Keep Claude's alerts and reconnect; add Codex (daemon status, threads) and
   Antigravity (daemon status, conversations).
4. **Quota panel:** Claude Code, Codex and Antigravity limits now; opencode where something is readable.

Seen on 2026-12-29, when both services were turned on from the phone for the first time:

- **Codex 0.180.0:** `codex app-server proxy` passes bytes through, and the daemon's socket speaks WebSocket, not JSON
  lines. ChatGPT allows one connection per PC: with the ChatGPT app open, the daemon gets "409 Remote app server already
  online", reports `errored` and keeps trying.
- **Antigravity 1.6.5:** without administrator rights `agy remote-control start` registers the service in the `Run` key
  of the registry instead of as a Scheduled Task, and `status` goes on saying "not registered". The service writes its
  process id and a heartbeat to `~/.gemini/antigravity-cli/daemon`.

Not tested yet: opencode pairing.

## Sources

- [OpenAI: Work with Codex from anywhere](https://openai.com/index/work-with-codex-from-anywhere/),
  [9to5Mac: ChatGPT for iOS can start Codex work on Windows](https://9to5mac.com/2026/05/29/chatgpt-for-ios-can-now-start-codex-work-on-windows/)
- [Codex App Server docs](https://developers.openai.com/codex/app-server)
- [Antigravity Remote Control docs](https://antigravity.google/docs/remote-control/),
  [AgentsRoom: Antigravity Remote Control](https://agentsroom.dev/blog/antigravity-remote-control-from-your-phone)
- [opencode web and remote access docs](https://opencode.ai/docs/cli/web)
- [GitHub: Copilot CLI remote control GA](https://github.blog/changelog/2026-05-18-remote-control-for-copilot-cli-sessions-now-generally-available-on-mobile-web-and-vs-code/),
  [About remote control](https://docs.github.com/en/copilot/concepts/agents/copilot-cli/about-remote-control)
- [Cursor forum: remote control for CLI sessions](https://forum.cursor.com/t/remote-control-for-existing-cursor-cli-sessions-from-mobile-cursor-apps/171474)
- [Agent Client Protocol: agents](https://agentclientprotocol.com/get-started/agents.md)
- [Claude Code legal and compliance](https://code.claude.com/docs/en/legal-and-compliance),
  [Use the Claude Agent SDK with your plan](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-plan),
  [The Register, Feb 2026](https://www.theregister.com/2026/02/20/anthropic_clarifies_ban_third_party_claude_access)
