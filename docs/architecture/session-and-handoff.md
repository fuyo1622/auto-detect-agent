# Sessions, conversations and handoff

## Conversations are content blocks

A conversation is an ordered list of messages (`user`, `assistant`, and `event` for things like a mode change). Each
message holds content blocks:

| Block | Holds |
|---|---|
| `text` | Markdown text (user text is shown escaped, assistant text rendered) |
| `image`, `attachment` | an attachment id, for a PDF or text file its name, type and size (see [overview.md](overview.md#attached-files)) |
| `files` | what changed in the folder during a reply, or what was put back |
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

- **Native resume.** Codex (`thread/resume`), Claude Code (`--resume`) and Antigravity (`session/resume`) keep their own context. Each turn sends
  only the new message.
- **Stateless.** API providers get the messages of the current session as history on every turn (failed replies
  left out, turns made to alternate).
- **Mode bound to the session.** An Antigravity session keeps the mode it was started in. Switching between chat and
  agent mode therefore starts a new one with the conversation so far, and a notice says so.
- **Copied session.** A conversation imported from an agent on this PC starts with the id of the original session. The
  first message forks it (`thread/fork`, `--fork-session`, `session/fork`); from then on it has a session of its own.
- **Edited or answered again.** The conversation goes on from just before the message (below), in a new session.
- **Lost session.** If the provider no longer knows the session (Codex forgot the thread, Claude Code says "No
  conversation found"), one new session is started on the same profile, seeded with the conversation so far, and
  the reply says so.

## Editing a message and answering again

Both replace a message and everything after it. The replaced part is kept as a **version** on the first message that is
shown instead (`versions`), and going back to one keeps the present part as a version in turn.

The agent must not know what was replaced, so its own session can't simply go on:

| Provider | How it goes on from before the message |
|---|---|
| Codex | `thread/fork` with `lastTurnId` |
| Claude Code | `--resume <id> --fork-session --resume-session-at <message>` |
| Antigravity, or when the point is no longer known | a new session with the conversation up to there as text |
| API providers | they get the messages on every turn anyway |

- The old session stays as it was, so going back to a version continues from its real end.
- Files stay as they are. The dialog says so and offers to put them back first.
- A message from before a switch goes back to the profile it was written to. If that one is gone or off, it is refused.
- Not while a reply is running, and not for text that was added to a running turn.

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

## Long conversations

Every message makes the model read the whole conversation again. `src/workspace/context.ts` keeps track of how much that
is: the provider's own number where it reports one (Codex, Claude Code, Antigravity, opencode, Ollama, the APIs), else an
estimate from the text. The side panel shows it. From 70% of the model's context, 200,000 tokens, or 100,000 where the
size isn't known, a note above the message box suggests a new session:

| Text for the new session | Made by |
|---|---|
| Key points | the checkpoint below, on this PC, without a model |
| Recent conversation | the `replay` text above |
| Summary by the model | one more reply in the old session, only when the user asks for it |

It is the switch above to the same profile: the text is shown, can be edited, and goes along with the next message. The
conversation keeps all its messages. **Not now** hides the note until the conversation has grown by another quarter.

## Task checkpoints

Agent-mode conversations have a **task** (its objective is the first message). After each agent turn that finished,
completed or failed, a checkpoint is built in the background and stored incrementally (`checkpoints`, newest
first). It is shown in the side panel's **Task** tab and used for `checkpoint` handoffs:

| Field | Source |
|---|---|
| Objective | the task |
| Pinned by the user | what the user marked with **Keep in mind…**; always carried over, word for word |
| Requirements, constraints | sentences in **all** of the user's messages that set a limit, in Chinese or English (「不能」「不要」「必須」「只能」, "must", "never", "only", …), word for word |
| Decisions made | permission answers (allowed, denied) |
| Completed work | tool calls that completed |
| Failed attempts | declined steps (what they were), failed ones (with their last output line), error blocks |
| Remaining work | where the last reply left off |
| Relevant files | files the agent changed or the turn diff named, plus `git status` |
| Git state | branch, last commit, changed files |
| Test results | commands that look like test runs (`npm test`, `pytest`, `go test`, …) and their exit code |
| Next action | a plain instruction to continue from here |

Limits are looked for in the whole conversation, not only in its latest part. Up to 60 of them (12,000 characters)
are kept in their order; prohibitions go before softer wishes when there are too many, and what is left out is counted. The `replay` text does the same when older
messages have to be cut: it starts with the pins, the limits from the part that was cut, and the first request. Before
0.7.0 only English was recognized, and an early limit could get lost after about 20 messages.

**Pins** are the sure way: **Keep in mind…** under a message, or the **Task** tab. They are kept until you remove them.

The checkpoint is built from what the workspace saw. It is not a summary written by a model, so building one costs
nothing and sends nothing anywhere.

## Chat mode and agent mode

| | Chat | Agent |
|---|---|---|
| Needs a project folder | no (runs in an empty scratch folder) | yes, confirmed once; phones may use only folders the PC knows |
| Commands and file changes | off; any approval request is declined automatically | asks first, by default for everything not read-only |
| Codex | `read-only` sandbox | `workspace-write` limited to the folder, no network |
| Claude Code | no tools, no MCP servers | its tools, with approvals through the workspace |
| Antigravity | an agent without tools, plus deny rules | asks for everything; reads inside the folder are allowed by the workspace |
| opencode | an agent without tools (not answered by its free models) | asks for everything; reads inside the folder are allowed by the workspace. Changing the mode starts a new session with the text |
| Ollama, APIs | text only | not available |

Moving a conversation from chat to agent keeps it: same conversation, same provider session, the history stays. It
needs the folder and an explicit confirmation (`confirm: true`), and a notice in the conversation records the change.
The sandbox and approval settings go with every turn (Codex gets them in each `turn/start`, Claude Code at each
process start), so the next turn already runs with the new permissions. Moving back to chat takes them away again.

## Moving to another computer

**… → Move to another computer** (when another host is paired). Never automatic:

1. Pick the computer, the profile there, the mode and, for agent mode, a folder that computer already knows.
2. The dialog shows exactly the text that will go: the recent conversation or the checkpoint, with pins and limits. It
   can be edited. Below it are the attached files; the ticked ones (up to 8) go along if the profile there can read them.
3. After the tick, a **new** conversation starts there. It is marked "Moved here", and the text goes to the agent with
   your first message.
4. The original stays as it was.

Not sent: logins, tokens, API keys, cookies, the project's files, uncommitted changes, environment variables and running
programs. If the work depends on uncommitted changes, commit and push them yourself first.

## Permissions

An approval request becomes a `permission` block in the reply, the sidebar shows **Needs approval**, and a push
notification goes to paired phones. Answers: **Allow once**, **Allow for this session** (with a second confirmation;
Codex only), **Deny**. Stop, or the end of the turn, expires any unanswered request. Every answer is kept in
`permission_log` with who answered (the PC, the phone, or the other computer). With several pages open, on one or
several computers, the first answer counts; a later one is refused and the page shows what was decided.

## Background runs and reconnect

A reply runs in the service, not in the browser: closing the page or losing the phone's connection doesn't stop it.
Clients catch up through the event stream (see [overview.md](overview.md#live-updates-and-reconnect)). Drafts are kept
per conversation in the browser's local storage. A service restart marks replies that were streaming as
**interrupted**, keeping what arrived, and the user can **Retry**.
