# Sessions, conversations and handoff

## Conversations are content blocks

A conversation is an ordered list of messages (`user`, `assistant`, and `event` for things like a mode change). Each
message holds content blocks:

| Block | Holds |
|---|---|
| `text` | Markdown text (user text is shown escaped, assistant text rendered) |
| `image` | an attachment id (images are checked by their bytes; PNG, JPEG, GIF, WebP) |
| `tool_call` | tool, title, input, streamed output, exit code, files, status (running, completed, failed, declined) |
| `permission` | what was asked (command, file change, tool), the options, and the answer, who answered, when |
| `error` | message, code, whether a retry makes sense |
| `notice` | something the user should know ("Stopped.", "Answered by … (server-side fallback)") |
| `handoff` | a provider or profile switch: from, to, strategy, size of the text sent |

Every assistant message also carries the profile, provider and model that produced it, its token usage (and cost
when one is known), and its status: `streaming`, `complete`, `interrupted`, or `error`. The UI labels each reply
with these, so a reply from a CLI is never shown as if it came from a consumer web app.

## Sessions

A **session** (`agent_sessions`) is one provider-side context inside a conversation: a Codex thread id, a Claude
Code session id, or a range of messages for stateless API providers. A conversation has at most one open session.
Switching profile closes it and opens a new one.

- **Native resume.** Codex (`thread/resume`) and Claude Code (`--resume`) keep their own context. Each turn sends
  only the new message.
- **Stateless.** API providers get the messages of the current session as history on every turn (failed replies
  left out, turns made to alternate).
- **Lost session.** If the provider no longer knows the session (Codex forgot the thread, Claude Code says "No
  conversation found"), one new session is started on the same profile, seeded with the conversation so far, and
  the reply says so.

## Handoff between profiles

The header's profile button opens **Switch**. The workspace builds a preview of what the new profile will get, and
the user can edit it:

| Strategy | When | What is sent |
|---|---|---|
| `native` | same profile, new model | nothing: the provider's own session continues |
| `replay` | another profile, short conversations (default up to 20 messages) | the recent messages as plain text, newest kept first, up to 60,000 characters |
| `checkpoint` | another profile, longer conversations (default from 21 messages) | the task checkpoint (below), rendered as Markdown |

Rules:

- Anything but `native` needs **explicit consent** in the dialog (a checkbox). The server refuses the switch
  without `confirm: true`. The dialog warns when the text goes to a **different provider** or a **different
  account**, and when the new profile is **billed per token**.
- Exactly the previewed text, as edited, is stored with the new session (`seedContext`). It is sent **once**, in
  front of the next message, under the heading "Context from earlier in this conversation (it was moved here from
  another session; this text is all that was carried over)". After a successful turn it is marked sent.
- The warning in the preview says it plainly: only this text moves. **Hidden reasoning, provider caches, tool
  state and memory are not transferred**, and the workspace never claims they are.
- Nothing switches by itself. A plan limit pauses the profile and tells the user. It never moves the
  conversation to another account or provider (no automatic account rotation).

## Task checkpoints

Agent-mode conversations have a **task** (its objective is the first message). After each agent turn that finished,
completed or failed, a checkpoint is built in the background and stored incrementally (`checkpoints`, newest
first). It is shown in the side panel's **Task** tab and used for `checkpoint` handoffs:

| Field | Source |
|---|---|
| Objective | the task |
| Requirements, constraints | sentences in the user's messages ("must", "never", "only", …) |
| Decisions made | permission answers (allowed, denied) |
| Completed work | tool calls that completed |
| Failed attempts | declined steps (what they were), failed ones (with their last output line), error blocks |
| Remaining work | where the last reply left off |
| Relevant files | files the agent changed or the turn diff named, plus `git status` |
| Git state | branch, last commit, changed files |
| Test results | commands that look like test runs (`npm test`, `pytest`, `go test`, …) and their exit code |
| Next action | a plain instruction to continue from here |

The checkpoint is built from what the workspace saw. It is not a summary written by a model, so building one costs
nothing and sends nothing anywhere.

## Chat mode and agent mode

| | Chat | Agent |
|---|---|---|
| Needs a project folder | no (runs in an empty scratch folder) | yes, confirmed once; phones may use only folders the PC knows |
| Commands and file changes | off; any approval request is declined automatically | asks first, by default for everything not read-only |
| Codex | `read-only` sandbox | `workspace-write` limited to the folder, no network |
| Claude Code | no tools, no MCP servers | its tools, with approvals through the workspace |

Moving a conversation from chat to agent keeps it: same conversation, same provider session, the history stays. It
needs the folder and an explicit confirmation (`confirm: true`), and a notice in the conversation records the change.
The sandbox and approval settings go with every turn (Codex gets them in each `turn/start`, Claude Code at each
process start), so the next turn already runs with the new permissions. Moving back to chat takes them away again.

## Permissions

An approval request becomes a `permission` block in the reply, the sidebar shows **Needs approval**, and a push
notification goes to paired phones. Answers: **Allow once**, **Allow for this session** (with a second confirmation;
Codex only), **Deny**. Stop, or the end of the turn, expires any unanswered request. Every answer is kept in
`permission_log` with who answered (PC or the phone's name).

## Background runs and reconnect

A reply runs in the service, not in the browser: closing the page or losing the phone's connection doesn't stop it.
Clients catch up through the event stream (see [overview.md](overview.md#live-updates-and-reconnect)). Drafts are kept
per conversation in the browser's local storage. A service restart marks replies that were streaming as
**interrupted**, keeping what arrived, and the user can **Retry**.
