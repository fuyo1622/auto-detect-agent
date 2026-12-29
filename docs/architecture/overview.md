# Architecture overview

Agent Monitor is one Node.js program for Windows (run from source, or packaged as `AgentMonitor.exe`). It has three
parts that share the same background service, ports, pairing and push notifications:

- **The session monitor** (0.1–0.4): watches Claude Code, Codex, Antigravity and opencode sessions on the PC,
  reconnects Remote Control, starts sessions in Windows Terminal. Unchanged by the workspace.
- **The AI workspace** (0.5): a chat and coding-agent UI. Conversations live in a local SQLite database. Replies come
  from the user's own subscription programs (Codex, Claude Code, Antigravity, opencode), from models on this PC (Ollama)
  or, if the user opts in, from their own API keys.
- **Hosts** (0.7): one Agent Monitor can work on another computer's Agent Monitor, directly and without a server in
  between. See [multi-host.md](multi-host.md) and [remote-security.md](remote-security.md).

```
 App window (PC only, 127.0.0.1:7421)          iPhone PWA (Tailscale HTTPS → 127.0.0.1:7420, device token)
        │  /ws/main.js  (workspace UI)                │  same files; account administration hidden
        │  /app.js      (monitor UI)                  │
        └──────────── HTTP JSON + SSE (/api/ws/events) ──────────────┘
                                 │
                       src/server.ts  (Host/Origin checks, X-Agent-Client header, Bearer tokens, CSP)
                                 │
                 src/workspace/service.ts  (routes, validation, admin-only scopes)
                                 │
                 src/workspace/engine.ts   (runs, permissions, sessions, usage gate, event bus)
          ┌──────────────┬───────┴─────────┬──────────────────────┬──────────────────┐
     repo.ts + db.ts   secrets.ts      budget.ts             handoff.ts           git.ts
     (SQLite,          (DPAPI-encrypted (policy, budgets,     (replay, checkpoint) (status + diff)
      migrations)       API keys)        plan limits)
                                 │
                        adapters/  (one per provider, normalized events)
     antigravity.ts ─ agy acp (Agent Client Protocol; the user's Antigravity and its login), through ../acp/
     opencode.ts ─── opencode acp (the user's opencode and its sign-ins), through ../acp/
     codex.ts ─── codex app-server (JSON-RPC over stdio, the user's Codex and its login)
     claude-code.ts ─ claude -p --output-format stream-json (the user's Claude Code) + permission MCP server
     openai-compat.ts ─ HTTPS /chat/completions (user's key; OpenAI or a compatible endpoint)
     anthropic.ts ─── official @anthropic-ai/sdk, Messages API (user's key)
     gemini-api.ts ── HTTPS streamGenerateContent (user's key)
     ollama.ts ────── /api/chat of Ollama on this PC
```

With a second computer, `src/hosts/` stands between the page and the other installation:

```
 page ── /api/hosts/<id>/api/ws/… ──► routes.ts ─► allowlist.ts ─► manager.ts ── HTTPS + device token ──► other host's
                                                                      │                                  phone port,
 page ◄── event `remote {hostId, event}` ◄── event bus ◄── client.ts ─┘  one event stream per host       same allowlist
```

| File | Job |
|---|---|
| `hosts/identity.ts` | this installation's id and key; answers "who are you?" with a signature |
| `hosts/endpoint.ts` | which addresses are accepted |
| `hosts/allowlist.ts` | the operations one computer may ask of another, used on both sides |
| `hosts/client.ts` | one connection: identity check, event stream, reconnecting |
| `hosts/manager.ts` | pairing, the list of hosts, forwarding, finding out what became of a lost request |
| `workspace/requests.ts` | the same request id never runs twice |

## Concepts kept separate

| Concept | What it is | Where |
|---|---|---|
| Host | One installation of Agent Monitor, with everything below | `hosts` table, `data/host.json` |
| Provider | Who makes the model or agent (Codex, Claude Code, Antigravity, opencode, Ollama, OpenAI API, Anthropic API, Gemini API) | `providers.ts` |
| Account | The person's account at a provider (personal, work); optional label on a profile | `accounts` table |
| Service | The interface used (codex app-server, claude-code CLI, chat completions, messages) | `Profile.serviceId` |
| Profile | One way to use a provider: account + login or key + billing + settings | `profiles` table |
| Auth method | `external_cli` (the CLI's own login), `api_key` (encrypted key), `local`, `none` | `Profile.authType` |
| Billing | `subscription`, `pay_as_you_go`, `api_credit`, `local` | `Profile.billingType` |
| Runtime | The running program for a profile (one codex app-server per profile; one `agy acp` per profile and mode; one claude process per turn) | adapters |
| Session | A provider-side session or thread inside a conversation (Codex thread id, Claude or Antigravity session id) | `agent_sessions` table |
| Conversation | What the user sees: messages made of content blocks, possibly across several sessions and profiles | `conversations`, `messages` |
| Task | The objective of an agent conversation, with checkpoints | `tasks`, `checkpoints` |

## Adapters

Every adapter implements `AgentAdapter` (`src/workspace/adapters/types.ts`): `capabilities`, `status`,
`listModels`, `run`, plus optional `steer` and `blocked`. `run` gets a `RunInput` (text, images, PDFs, history for
stateless providers, the provider session to continue, an abort signal, a `requestPermission` callback and, for API
profiles only, the decrypted key in memory). It reports progress as normalized `AgentEvent`s:
`session.created/resumed`, `message.started/delta/completed`, `tool.started/output/completed`,
`file.changed`, `diff.updated`, `usage.updated`, `rate_limit.updated/reached`, `notice`, `error`.

The engine turns those events into content blocks (`text`, `tool_call`, `permission`, `question`, `error`, `notice`, `handoff`,
`image`, `attachment`, `files`) on one assistant message. It writes the message to SQLite at most every `flushMs` (and always at the end).
It publishes each change on the event bus. Adding a provider means writing one adapter and one entry in
`providers.ts`; the UI reads capabilities from the server and shows only what the provider can do.

## Live updates and reconnect

`EventBus` gives every event a sequence number and keeps the last 5000 in memory (events of other hosts up to 32 MB). It also has a random epoch per
process start. The browser reads `/api/ws/events?epoch=…&since=…` as Server-Sent Events, through `fetch`, so it can
send the phone's Bearer token. Reconnects back off from 1 s to 15 s and resend the last epoch and sequence:

- same epoch, sequence still in the buffer → the missed events are replayed;
- other epoch (the service restarted) or too old → `event: reset`, and the client reloads the conversation from the
  database.

Replies keep running when the browser closes. The run belongs to the service, not to the page. After a crash or
reboot, replies that were streaming are marked "interrupted" at the next start, keeping the text that had arrived.
At a normal shutdown, running replies are stopped and have up to 3 seconds to record that before the database closes.

## Storage and upgrade

- `data/workspace.db`: SQLite (`node:sqlite`, WAL mode), schema version in `pragma user_version`.
  Migrations are applied one by one inside a transaction. Before upgrading an existing file, a consistent copy is
  written next to it (`workspace.db.bak-v<old>`). A database from a newer version is refused and left untouched.
  0.7.0 brings version 3, which only adds tables: `hosts`, `request_log`, `audit_log` and `pins`.
- `data/host.json`: this installation's id, name and public key. The private key is in `data/secrets/`.
- `data/secrets/`: API keys, access to other hosts and this installation's private key, each encrypted with Windows DPAPI for the current user. The database holds only an
  opaque reference.
- `data/profiles/<id>/`: config folders of isolated profiles (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`).
- `data/workspace/`: attachments, per-turn MCP config files, and an empty scratch folder per chat-mode conversation
  (the working directory the CLI gets when it must not touch a project).
- `data/state.json`: the monitor's settings and paired devices. The workspace never writes to it, so upgrading from
  0.4.0 keeps settings, paired devices and session history.

- `data/files/`: copies of files in agents' folders, for putting them back (below).
- `data/backups/`: backups of the workspace (below).

## Attached files

`src/workspace/files.ts` decides by the bytes what an upload is: a picture (PNG, JPEG, GIF, WebP), a PDF, or text. Text is
stored as UTF-8, whatever encoding it came in. At most 8 files per message, 10 MB each, 400,000 characters of text.

- Text files go to every provider as text, in a fence that the file itself can't close.
- A PDF goes as it is to providers whose capability `pdf` is `native`. For `pages`, `scripts/pdf-pages.ps1` draws the
  first 40 pages with the PDF reader that is part of Windows, and the pictures go along. Nothing is sent anywhere for that.

## Putting files back

`src/workspace/keeper.ts` reads the folder of an agent conversation before and after each reply and copies contents it
doesn't have yet into `data/files/`, compressed and once each. The project's Git repository is only asked which files
it ignores and is never written to; in other folders the usual tool folders (`node_modules`, `.venv`, …) are left out.

- The reply gets a `files` block with the paths, and `file_changes` holds the states before and after.
- Undoing compares the disk with those states first. A file that was changed again since is not ticked, and the server
  refuses a file whose content is no longer the one the dialog showed. Links are not followed out of the folder.
- An undo is recorded in the same way, so it can be undone.
- Limits: 20,000 files, 10 MB per file, 200 MB copied at once. Above that the reply says that nothing can be put back.
  Copies are kept for 30 days.

## Backups

`src/workspace/backup.ts` writes one SQLite file with `vacuum into`: conversations with their earlier versions, projects,
profiles and the attached files. Hosts, paired devices, keys, logins, settings, logs and the copies for putting files back
are left out. One is made a day when something changed (7 are kept), on request, and before going back to an older one.

- The copy of the database is taken in one go, so it is consistent also while replies are written; the attached files are
  added after that. Measured with 400 conversations and 232 MB (mostly attachments): the service stands still for a few
  seconds at most, depending on the disk. At usual sizes it isn't noticeable.
- A backup may come from anywhere, so restoring checks it like any other input: its format and version, ids, kinds of
  blocks, and every attached file by its bytes. Nothing in it is run, and profiles from it get no key and no paid usage.
- **Add** brings in conversations that are missing here. **Go back** also resets changed ones and removes newer ones, in
  one transaction, and only while no reply is running.
- All of it is for the PC only: no phone and no paired computer can list, make, read or restore a backup.

## The window

On the PC the app is `AgentMonitorApp.exe` (`helper/AppWindow.cs`), a small Windows program around WebView2, the web view
that is part of Windows 11. It shows the same page a browser would; the service, the ports and the phone app don't change.

- The Start menu, the tray icon and the installer open it (`src/window.ts`). The agent writes `window.json` for it: the
  address, the data folder, and the program to start when nothing answers. One window per data folder; a second start
  hands its page (`#pc`) over a named pipe that other Windows users can't write to, and ends. The pipe takes "show" and "close", nothing else.
- It shows only `http://127.0.0.1:<adminPort>`. Other `http(s)` and `mailto` links open in the default browser, and only
  after a click. Any other scheme is dropped. Camera, microphone, location and notifications are refused, developer tools
  and password saving are off, and its cookies and storage are separate from the user's browser.
- Closing it leaves the service running. Stopping, updating or uninstalling the service closes it first, because an open
  window holds its files. Without the WebView2 runtime, or with a damaged file, the page opens in the default browser.
- `scripts/window.ts` compiles it with the C# compiler that ships with Windows, and fetches Microsoft's WebView2 library
  from nuget.org in a pinned version with a pinned hash. Its license is packed next to it.

## Languages

English is the language of the code: every text is written in it, and the dictionary `web/i18n/zh-TW.js` gives the Chinese
for it. `web/i18n/core.js` does the looking up, for the pages and for the PC (`src/i18n.ts`).

- Pages: `` T`<p>Hello ${name}</p>` `` looks up "Hello {0}", so the values, which may be names or what an agent wrote, are never
  translated. `tr('text')` is for plain texts.
- The PC keeps sending English over the API, and the page that shows a message translates it (`fromPC`): two devices can use
  different languages, and a paired computer of another version still makes sense. What is not in the dictionary stays
  as it is. What an agent asks for goes through `action`, which only touches the first words ("Run …"), never the command.
- Push messages, the tray icon and the messages of the installer have no page. The PC translates them itself, in the language that the phone or
  the PC's own page reported (`POST /api/language`). Names in them are marked, so a conversation called "Closed" stays "Closed".
- `scripts/i18n.ts` collects all texts from the source. `npm test` fails when one has no translation, when a translation
  is left over, or when it fills in other values.

## Program updates

`src/agents/updates.ts` knows each vendor's update command and where its newest version number is published.
`Agents` (`registry.ts`) adds `update` to each agent's status and runs the updater when asked. `Actions` allows it only
from the PC and only after a confirmation. Agent Monitor downloads nothing itself, and doesn't stop an updater that
takes long, because half an installation is worse than a slow one.

Every version change, whether made here or in a terminal, raises `version-changed`. The workspace then calls the adapter's
`reload()`: Codex's model list is forgotten, idle `codex app-server` processes are closed, and one with a running turn is
closed when that turn ends. The page gets `models.updated` and `programs.updated`, so no restart or reload is needed.

## Its own updates

`src/update.ts` looks for a newer Agent Monitor, `src/install.ts` puts it in place. `scripts/release.ts` makes what it
looks for: `update.json`, with a text (version, address, size, SHA-256) and an Ed25519 signature of that text.

- `src/update-keys.ts` holds the public keys. It is empty until somebody makes one, and then nothing is looked for.
- The note counts only with a valid signature, a higher version and an https address. The file is saved under
  `updates/` and has to match size and hash. Only the PC's own page can start it, and it asks first when replies are running.
- The new program runs itself as `install --update`: it stops the old one, keeps its file, takes its place and starts. If
  the new version doesn't answer within a minute, the old file is put back and started. The result is shown in the page.
- Copies run from source, and those without a key, say how to update by hand.

## The Android app

`android/` is a small app around Android's WebView, without libraries: `MainActivity` shows the phone page of the paired PC
and nothing else (other links open in the browser), `PushService` holds one connection to `GET /api/push/stream` and shows
what comes, `BootReceiver` starts it again after a restart. The page finds the app as `window.AgentMonitorApp`, with four calls:
`mayNotify`, `listen`, `stop` and `save`; they answer only the paired PC's own page.

- No push service is involved. The PC keeps up to 20 messages for 6 hours for a phone that is away.
- Android's own rule: an app that listens all the time shows a silent, permanent notification.
- The app is part of `AgentMonitor.exe` only if `web/agent-monitor.apk` was there when it was built (`npm run android`).
- Waits stand still while the phone sleeps, so an alarm checks the connection every 15 minutes as well.
- Several messages stand under a heading of the app's own that leads to the newest one: under Android's, a tap only opens
  the app.
- `.github/workflows/android.yml` tries every change on emulators of Android 14 and 16 (`test/e2e/android.mjs`): pairing,
  notifications in deep sleep, approvals, files, a web view that Android ends, a PC that is off, a restart of the phone.
- `npm run live:android` runs only the connection, in plain Java with stand-ins for Android's classes. Both use a real copy of
  Agent Monitor. The test version differs from the real one in two ways: it may go without https, and its page can be debugged.

## Security model (summary)

- Two ports, both on 127.0.0.1. The PC port (7421) checks Host and Origin headers, and changes need an
  `X-Agent-Client` header. The phone port (7420) needs a device token from pairing and is reached only through
  `tailscale serve` (tailnet only, never `funnel`).
- Routes have a scope. `any`: PC or a paired phone. `admin`: PC only (profiles, keys, policy, import, project
  settings, the permission bridge, pairing, other hosts). A phone may pick only folders the PC already knows, and a paired
  computer too unless the PC lets it add some.
  Another computer gets only the operations in `hosts/allowlist.ts`.
- Inputs are validated on the server (lengths, ids, model names, URLs, settings keys; unknown setting values are
  refused). Folders for agent mode must exist and be absolute. Drive roots, the user folder itself, Windows and
  program folders, and Agent Monitor's data are refused.
- No shell is ever built from user text. The CLIs are started with argument arrays, and the user's message goes to
  the agent's stdin or protocol, not to a command line.
- Provider sandboxes are kept: Codex runs read-only in chat mode and `workspace-write` (the chosen folder only, no
  network) in agent mode. Claude Code chat mode has no tools and no MCP servers. Antigravity and opencode have no tools
  in chat mode either, and in agent mode they ask for everything; the workspace answers only reads inside the folder by itself.
- Secrets never reach the browser or the log. Keys stay in DPAPI files. Provider output is redacted (key patterns,
  bearer tokens, JWTs, secret-named fields) before it is stored or logged.
- Markdown from models is rendered by `web/ws/markdown.js`. It escapes everything first, writes only its own tags,
  and allows only `http(s)`/`mailto` links. CSP `script-src 'self'` blocks inline script anyway.

Details: [provider-capabilities.md](provider-capabilities.md), [antigravity-acp.md](antigravity-acp.md),
[session-and-handoff.md](session-and-handoff.md), [authentication-and-billing.md](authentication-and-billing.md),
[multi-host.md](multi-host.md), [remote-security.md](remote-security.md).
