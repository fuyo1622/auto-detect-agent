# Antigravity through ACP

How the workspace runs Google Antigravity: `agy acp`, the official [Agent Client Protocol](https://agentclientprotocol.com)
server of the Antigravity CLI. Checked on 2026-12-24 with CLI 1.6.4 and a Google AI Pro login on Windows 11.

Sources: Antigravity's documentation (<https://antigravity.google/docs>, pages "ACP", "CLI", "Permissions", "Hooks",
"Remote Control"), the ACP specification, and runs of the real program (`npm run live:antigravity`).

## What each word means here

- **Documented**: the vendor or the ACP specification describes it.
- **Verified**: seen with the real program on the date above.
- **Implemented**: the workspace uses it, with automated tests against `test/fixtures/fake-agy.mjs`.
- **Unsupported**: not offered by the program, or not allowed.
- **Unknown**: not checked.

## Capability matrix

| Topic | Finding | Documented | Verified | Implemented |
|---|---|---|---|---|
| Initialization | Protocol version 1. Announces load, resume, close, list and fork of sessions; image, audio and embedded-context prompts | yes | yes | yes |
| Authentication | Uses the CLI's own login. `authMethods` lists Google sign-in, a Gemini key and Google Cloud; the workspace uses only the existing login | yes | yes | existing login only |
| Sign-in state | `agy login --status`, exit code only. It prints the address, which is dropped. ACP `auth/status` is not there (-32601) | partly | yes | yes |
| New session | `session/new` returns models, modes and options | yes | yes | yes |
| Continue a session | `session/resume` in a new process | yes | yes | yes |
| Load with history | `session/load` | yes | no | not used: the workspace has the history |
| List, fork sessions | `session/list`, `session/fork` | yes | announced only | not used |
| Unknown session | Error -32603 "Failed to read session …" (the documentation says -32002); both are understood | differs | yes | yes: one new session with the text so far |
| Prompt, streaming | `agent_message_chunk` | yes | yes | yes |
| Reasoning | `agent_thought_chunk` | yes | yes | dropped: never stored or shown |
| Tool updates | `tool_call`, `tool_call_update` with paths, diffs and output | yes | yes | yes |
| Permission requests | Only `allow` once and `deny` are offered | yes | yes | yes, no "for this session" button |
| Cancel | `session/cancel`, also while an approval is open | yes | yes | yes; a program that ignores it is ended |
| Add to a running turn | A second `session/prompt` during the turn | yes | yes | yes |
| Models | From `session/new` and `agy models`; `session/set_model` | yes | yes | yes |
| Modes | `default`, `accept-edits`, `auto`, `plan` | yes | listed | always `default`; the looser ones are never set |
| Thinking level | `configOptions.thought_level` | yes | listed | not used (the model names carry a level) |
| Client file and terminal operations | `fs/*`, `terminal/*` | yes | n/a | not offered to the program: it uses its own tools, which ask |
| Images | Image blocks in a prompt | yes | yes | yes |
| Token usage | `usage` in the prompt result | yes | yes | yes |
| Plan limits | `agy usage` (read by the monitor) | yes | yes | yes |
| Cost | not reported | – | – | shown as unavailable |
| Errors | JSON-RPC errors, crash, signed out, quota used up | partly | lost session only | yes |
| End of the process | Closing stdin ends it with exit code 0 | yes | yes | yes, forced after a wait |
| Settings of its own | `--gemini-dir <folder>`. `--settings` before `acp` is ignored | yes | yes | yes |
| Separate accounts | The login belongs to the Windows user, also with `--gemini-dir` | no | yes | **Unsupported** |
| Subscription | ACP is documented for "any ACP client", with the normal login; turns count against the plan | yes | yes | yes |
| Paid AI credits | `useG1Credits: false` | yes | setting accepted | always off |
| Official Remote Control at the same time | A separate service (`agy remote-control`); no conflict is documented | partly | **no** | see below |

## How it runs

```
engine.ts ── adapters/antigravity.ts ── acp/client.ts ── acp/transport.ts ── agy acp --gemini-dir <own folder>
                     │                     │                                        │
                     │                     └─ @agentclientprotocol/sdk (JSON-RPC)   └─ the user's own CLI and login
                     ├─ acp/events.ts       updates → normalized events
                     ├─ acp/permissions.ts  requests → the workspace's approval cards
                     └─ acp/guard.ts        which paths need no question
```

`src/workspace/acp/` knows nothing about Antigravity, so another ACP agent needs only an adapter.

One process runs per profile and mode. It starts with the first message and closes after a while without turns. Its
settings folder is in Agent Monitor's data and is written anew before each start. **The user's Antigravity settings
are neither read nor changed**, so their allow rules can't loosen anything here, and their MCP servers and plugins are
not available here. Variables with Gemini or Google Cloud keys are removed from its environment, so it can't switch to
paid API use.

## Chat mode

Three independent layers, none of which relies on asking the model nicely:

1. an agent definition with no tools (`tools: []`, `excludeDefaultComponents: true`), started with `--agent`;
2. deny rules for commands, reading, writing, web access and MCP (deny wins over every other rule);
3. the client declines every permission request.

It runs in an empty scratch folder. Verified: asked to write a file and run a command, it did neither.

## Agent mode

Every kind of tool is set to **ask**. The workspace then answers some requests itself and passes on the rest:

| Request | "Ask" (default) | "Auto inside the folder" (opt-in) |
|---|---|---|
| Read inside the folder | allowed | allowed |
| Change a file inside the folder | asks | allowed |
| Change `.git`, `.husky`, `.agents`, `.vscode` and similar | asks | asks |
| Anything outside the folder | asks | asks |
| Commands, web access, MCP tools, unknown tools | asks | asks |

"Inside the folder" is decided from the real path, with links and junctions followed.

**A project's own automation.** Antigravity runs `.agents/hooks.json` under ACP without asking, and project MCP servers
and plugins can start too. There is no switch for it. The workspace therefore looks for these files before a turn and
asks once per content; when they change, it asks again.

## Which sessions can be controlled

| | Managed (started in the workspace) | External (CLI, App, IDE) |
|---|---|---|
| Shown in | Workspace, and "Running now" as **Workspace** | Monitor, and "Running now" as **Terminal or app** |
| Read, send, stop, approve | yes | no |
| Taken over by the other side | no: they are kept in a folder of their own | no |
| From the phone | through Agent Monitor | through Antigravity's own Remote Control |

The program's own helper processes (`agy acp`, `agy remote-control`, `agy login`, …) are not listed as sessions, so
nothing appears twice.

## Official Remote Control

It stays as it was: **Monitor → Agents → Antigravity → Turn on / Turn off**, always after a question. The workspace
never starts or stops it. Use it for sessions of the CLI, App or IDE, and the workspace for conversations started
there. Both can be on. They use separate programs and separate conversation folders, but both count against the same
plan limits, and two agents working in the same project folder can overwrite each other's changes. Running both at the
same moment has not been tested.

## Known limitations

- One Google login per Windows user. All Antigravity profiles use it.
- Switching between chat and agent mode starts a new Antigravity session with the conversation's text.
- Approvals are per action.
- Your own MCP servers, plugins and rules don't apply in the workspace.
- ACP support is young; a new CLI version may change it. `npm run live:antigravity` checks a new version with a few
  small turns of the plan.
