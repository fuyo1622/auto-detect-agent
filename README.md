# Agent Monitor

**English** | [繁體中文](README.zh-TW.md)

One place on your iPhone and PC for the AI coding agents you subscribe to: **Claude Code, Codex, Antigravity and
opencode**. It shows which ones are installed and signed in, how much of each plan's usage is left, and whether each
one can be reached from your phone. You can start a session of any of them in a folder on the PC, from the PC or the
phone, with the agent's own remote control on. Then you continue it in that agent's official app.

For Claude Code it also keeps Remote Control reachable: when Remote Control drops or a session stops unexpectedly, the
phone gets a notification, and one tap reconnects it.

```
PC (Windows)                                           iPhone
Claude Code, Codex,      ──► Agent Monitor ◄── Tailscale (HTTPS, private) ──► "Agents" app (PWA)
Antigravity, opencode         ├─ its own window (this PC only)
                              └─ tray icon
Each agent's own remote control ─────────────────────────────────────────────► Claude / ChatGPT / Antigravity apps
```

It has two parts, and a button in each switches to the other:

- **Workspace** (opens first): chat and coding-agent conversations with Codex, Claude Code, Antigravity, opencode, models
  on this PC (Ollama) or your own API keys in one window, kept on this PC. It can also work on your other computers. See [AI workspace](#ai-workspace) and
  [Several computers](#several-computers).
- **Monitor:** the sessions and agents running on this PC, and the phone setup.

Agent Monitor never signs in to an agent or reuses its login. It starts each agent's own program, which uses your own
subscription, and reads the status that program reports.

## Install

1. **Download `AgentMonitor.exe`** from the [latest release](https://github.com/fuyo1622/auto-detect-agent/releases/latest):
   one file with everything inside (it carries its own Node). Or build it yourself, as `dist\AgentMonitor.exe` (needs Node.js 24
   or later, only for building; your own copy has no Android app unless you build that too, see [Publishing](#publishing)):
   ```
   npm install
   npm run build
   ```
2. **Double-click `AgentMonitor.exe`.** It installs itself for your Windows user (no admin rights): a Start menu
   entry and an entry in Settings → Apps. Then it starts, shows a tray icon (maybe under **^**), and opens its window at
   the phone setup. It doesn't start by itself when you sign in unless you turn that on (Settings → **Start when you sign in**).
   A copy downloaded from the internet is unsigned, so Windows may warn first: **More info → Run anyway**.

**Open it** from the Start menu or by clicking the tray icon. It is a window of its own, not a browser tab: pin it to the
taskbar if you like. Closing the window leaves Agent Monitor running next to the clock; **Quit Agent Monitor** in the
tray menu stops it. Links to other sites open in your default browser.

**Update:** Agent Monitor looks at this project's releases: the sidebar says when there is a newer version, and nothing is
installed until you click **Update** (see [Publishing](#publishing)). You can also double-click a newer `AgentMonitor.exe`
yourself, which replaces the running copy. Paired phones, settings and conversations are kept. The first start of a version with a new database format keeps a copy of the old one
next to it (`workspace.db.bak-v<n>`); to go back to an older version, quit Agent
Monitor, delete `workspace.db`, `workspace.db-wal` and `workspace.db-shm`, and rename that copy to `workspace.db`.

## Phone setup (once, about 10 minutes)

1. **Tailscale** on the PC and on the iPhone, signed in to the same account (<https://tailscale.com/download>). When it
   is off on the PC, Agent Monitor can start it: **Start** in the workspace's sidebar (shown once a phone or computer is
   paired) or **Start Tailscale** on the Phone setup page. Signing in stays with Tailscale.
2. **Phone address.** The setup page turns it on (Phone setup → **Turn on phone address**; the installer already
   tries this). It is reachable only from your own Tailscale devices. If Tailscale asks for HTTPS certificates, turn
   them on in the Tailscale admin console (DNS → HTTPS Certificates) and try again.
3. **Pair the iPhone.** Scan the QR code on the setup page with the iPhone camera, which opens Safari. Tap Share →
   **Add to Home Screen**, open **Agents** from the Home Screen, and enter the 6-digit code.
4. **Notifications.** In the app: **Settings → Turn on notifications** (iOS 16.4 or later).

**Android:** the same page works in Chrome (⋮ → Add to Home screen). The project also has an Android app, which shows the
page and gets notifications straight from your PC. It isn't part of the build unless you make it: see
[Publishing](#publishing). With it, the pairing page on an Android phone offers **Get the app** and **Open in the app**.
There is no app for the iPhone App Store: that would need a Mac and a paid Apple developer account.

## Uninstall

Settings → Apps → Installed apps → **Agent Monitor** → Uninstall, or tray icon → **Uninstall Agent Monitor…**. This
removes the program, its shortcuts and its phone address. Paired phones and settings stay in
`%LOCALAPPDATA%\AgentMonitor`; delete that folder too (or run `AgentMonitor.exe uninstall --purge`) to remove them.

## AI workspace

- **Chat** needs no project: no commands, no file changes. **Agent** mode works in a folder you choose, shows each
  command and file change, and asks before anything that isn't read-only. Each profile can allow "auto inside the
  folder" instead, after a confirmation.
- **Profiles** say who answers and who pays. Codex, Claude Code, Antigravity and opencode run through your own installed
  program and its login. OpenAI, Anthropic and Gemini API profiles use your own key and are off until you turn on paid
  usage. Ollama profiles use models on this PC, without an account.
- **Claude Code** is off in the workspace until you allow headless use for its profile. Without that, it opens in a
  terminal with Remote Control.
- **Antigravity** runs through its official ACP server (`agy acp`) with rules of its own: your Antigravity settings are
  neither used nor changed, and paid AI credits are off. There is one Google login per Windows user. Conversations of
  the Antigravity app and CLI stay separate; its own Remote Control reaches those.
- **opencode** runs through its official ACP server (`opencode acp`), with rules of its own that ask before every command,
  file change and web request. Offered are the models of your plan (OpenCode Go, GitHub Copilot), opencode's free ones and
  those on this PC. Models that may be billed per use have to be allowed on the profile first. The free models work in
  agent mode only.
- **Ollama:** install it, get a model (`ollama pull`), then **Agents & accounts → Add profile → Ollama**. Chat only. What
  you write stays on this PC; the models in Ollama's cloud are left out unless you allow them.
- **Model and thinking level** are two choices next to the message box, for every provider that has them. Only the
  levels of the chosen model are offered, and each reply names the one it used. **Default** leaves it to the agent's own
  settings, which are never changed. For Claude Code the list is its own: *Opus 5.6 (latest)* moves on to the next Opus
  when there is one, *Opus 5.5* stays with that version. Codex's *Ultra* and *Persistent* run extra agents or keep going by themselves, so they
  are offered only for sessions in a terminal (New session, below).
- **Questions.** When Codex or opencode asks something with options, a card shows them, on the PC and the phone. Choose one or type
  your own answer, and the agent goes on with it. Forms of MCP servers come the same way, and in agent mode Codex asks
  before it uses a tool of an MCP server.
- **Attach files** with the paper clip, by dropping them on the conversation, or by pasting: pictures (PNG, JPEG, GIF,
  WebP), PDFs and text files such as code, logs and CSV, up to 8 per message and 10 MB each. Claude Code, the
  Anthropic API and the Gemini API read a PDF as it is; the others get pictures of its first 40 pages, drawn on your PC. Save Word and Excel files as PDF first.
- **Edit** a message you sent, or let the last one be **answered again**. The agent goes on from just before it and does
  not know what came after. Nothing is lost: **1 earlier version** under the message shows what was replaced and brings
  it back. Changed files stay as they are, unless you put them back too.
- **Put back what an agent changed.** Each reply in agent mode lists the files that changed while it worked. **Put
  back…** shows the changes and restores the files you tick, for that reply or for it and everything after it, and can be
  undone. It works without Git and never touches a repository's history. Copies are kept on your PC for 30 days, without
  files that Git ignores or that are over 10 MB; Settings turns this off.
- **Back up and restore** (Settings, on the PC). One file holds all conversations, attached files, projects and
  profiles, never keys or logins. It is made on request and, by default, once a day when something changed; the newest
  7 daily ones are kept. Restoring either adds the conversations that are missing or goes back to how everything was
  then, after saving the present state. The backups are on the same disk, so download one now and then and keep it
  somewhere else.
- **Long conversations.** When a conversation fills most of the model's context, a note above the message box says so and
  offers to go on in a new session: with the key points picked on your PC, the recent conversation, or a summary that the
  model writes in one more reply. You see and can edit the text first. The conversation stays where it is, in full.
- **Switching** provider or account in a conversation shows exactly what will be sent, and asks first.
- **Keep in mind…** under a message pins a requirement, so it goes along with every switch.
- **Usage** shows plan limits and tokens. API profiles can have daily and monthly budgets. The limits of every plan are
  also at the bottom of the sidebar, on narrow screens above the message box for the agent that answers, and on the
  cards in **Agents & accounts**. They are read again every 5 minutes while the page is open, which uses no tokens.
- **Import** (on the PC) copies conversations that Codex, Claude Code, Antigravity and opencode already keep on this PC, with the
  text of both sides but no commands, file changes or images. The originals are only read. If the folder of a
  conversation is still there, your next message continues it there in agent mode, in a new session; the agent then reads
  the earlier conversation again, which counts toward your plan. It also reads the export files of ChatGPT and Claude;
  nothing is synced with their websites.
- **Projects with settings of their own.** Claude Code settings, hooks and MCP servers in a project's folder can start
  programs. The first time after Agent Monitor starts, and whenever those files change, the workspace asks whether you
  trust them. It doesn't ask for folders you already trust in Claude Code.
- For the Anthropic API, server-side fallback is on: if the model declines a request, Anthropic may answer with
  another model, and the reply names it. Each profile can turn this off.

More: [overview](docs/architecture/overview.md), [what works with each provider](docs/architecture/provider-capabilities.md),
[sessions and handoff](docs/architecture/session-and-handoff.md),
[sign-in and billing](docs/architecture/authentication-and-billing.md),
[Antigravity](docs/architecture/antigravity-acp.md), [several computers](docs/architecture/multi-host.md),
[security between computers](docs/architecture/remote-security.md), checklists
([MVP](docs/mvp-checklist.md), [0.7.0](docs/v0.7.0-checklist.md)), [roadmap](docs/roadmap.md).

## Several computers

Work on another PC from this one: its agents, logins, projects and files stay there, and this one shows them. The PCs
talk to each other directly over your tailnet. A task goes on when you disconnect.

1. Install Agent Monitor 0.7.0 or newer on both, with Tailscale signed in to the same account.
2. **On the PC that does the work:** Monitor → Phone setup → **Turn on phone address**. Then Workspace → **Computers →
   Show a code**.
3. **On the PC you sit at:** Workspace → **Computers → Add a computer**. Enter the address, compare the fingerprint on
   both screens, and enter the code.
4. Pick the computer in the list at the top left, or under **Runs on** in a new conversation.

- The other PC decides what is allowed: only folders it already knows, with its own approvals. To let this PC add folders
  there, tick **May add folders of this computer** on the other PC (Computers). Logins, keys, budgets,
  settings and updates can only be changed there.
- **All computers** shows the conversations of all of them, and **Running now** everything that is running.
- **… → Move to another computer** starts a new conversation there with text you see first, and with the
  attached files you tick (up to 8). The project's files don't move.
- A phone sees the other computers only after you allow it on the PC it is paired with (Computers, at the bottom). It then
  also gets a notification when an agent there needs an answer or is done.
- To end it: Computers → **Remove**, on either PC.

Problems, limits and how it works: [multi-host.md](docs/architecture/multi-host.md).

## What a phone may do

A paired phone can use the agents from the start: conversations, approvals, new sessions in folders the PC knows, remote
control. Three more things are off until you turn them on **for that phone, on the PC**: Monitor → Phone setup → **Paired
devices**. They can be turned off there again, and end at once.

- **Make new folders:** **New folder** wherever a folder is chosen. The phone sends only a name; the folder is made in
  the place set below the switches (without one, where most of your folders are).
- **Update programs:** the **Update** buttons of the agents and of Agent Monitor work on the phone too, after a
  confirmation there.
- **See files, pages and conversations:**
  - **Files & pages** in the workspace's menu lists the folders the PC knows: text, Markdown, pictures and PDFs open on
    the phone, others can be saved to it. Nothing can be changed. Files that usually hold keys (`.env`, `*.pem`, `.git`…)
    are only named, and what looks like a key inside other files is hidden.
  - The same page lists the web pages that run on the PC in one of those folders, for example after `npm run dev`. **Open**
    gives a link that works once. An HTML file opens the same way, with the files next to it.
  - **Continue here** on a session goes on with it in the workspace, also with one of the Claude app that has no remote
    control. It is a copy with the text so far: the original stays as it is and doesn't get what you write in the copy.
    The conversations under **Import** can be taken over too.

On a phone, Agent Monitor comes first: **New conversation** starts in the workspace, and **Continue here** is the main button
of a session even when it could also be opened in the Claude app. That link is under **…**. What can only be answered where a
session runs: the approvals of one that is open in the Claude app or in a terminal.

**Back to the Claude app.** A conversation with Claude Code in a folder has **Send to the Claude app** below the last
reply, and in its menu (**⋯**). It opens in the Claude app as the same session, with Claude Code's own `claude --desktop --resume` (Claude Code
2.1.285 or newer, the Claude app on the PC, one login for both; no turn is used). What you write there afterwards also
appears in Agent Monitor, once each reply is complete, and so does what you write after `claude --resume` in a terminal;
commands and file changes are not shown. While it is open there, a message from Agent Monitor would go to a copy of the
session, so that two programs never write to one. You are asked first: close it on the PC to keep one conversation, or go
on in the copy, and send that one too to have it in the Claude app, as another entry.

**After an update** of Agent Monitor on the PC, pages that are still open load themselves again as soon as nothing is being
typed, sent or chosen in them. A message you had begun stays.

Pages reach the phone through a second address of this PC in your tailnet, on port 8444. It is set up when a phone first
opens a page, and removed when no phone may see pages any more. Limits: a page that calls another port of `localhost`
itself doesn't work from the phone, dev servers with their own HTTPS aren't listed, and pages can't install service
workers.

## Updating the agents

**Agents & accounts** in the workspace, and the **Agents** tab of the monitor, show the installed and the newest version
of each program. **Update** asks first, then runs the vendor's own updater without a window:

| Agent | Runs | Newest version from |
|---|---|---|
| Codex | `codex update` | npm (`@openai/codex`) |
| Claude Code | `claude update` | npm (`@anthropic-ai/claude-code`, the channel in your Claude Code settings) |
| opencode | `opencode upgrade` | npm (`@opencode/cli`) |
| Antigravity | `agy update` | not published there: **Check for update** runs its updater, which checks |

- A phone sees that there is one. It can start it once you allow that on the PC (see
  [What a phone may do](#what-a-phone-may-do)).
- Nothing is updated without a click. Claude Code may still update itself, as its own settings say.
- New models appear in the workspace without a restart, also after an update in a terminal (within `agentRefreshMinutes`).
  A reply that is running finishes on the old version. Open terminal sessions keep the old version until restarted.
- The check asks the public npm registry for a version number, every 6 hours or when you refresh, and sends nothing
  about you beyond a normal web request. `"checkUpdates": false` turns it off.
- Agent Monitor itself: see **Update** under [Install](#install).

## Agents

The **Agents** tab has a card for each agent: version, plan, remote control, and usage left.

| Agent | Plan shown | Usage | Remote control | Continue on the phone in |
|---|---|---|---|---|
| Claude Code | Claude Pro, Max… | 5-hour and weekly limits | always-on for one folder (`claude remote-control`), and per session | Claude app (claude.ai/code) |
| Codex | ChatGPT Plus, Pro… | 5-hour and weekly limits | always-on, for the whole PC (`codex remote-control`) | ChatGPT app → Codex |
| Antigravity | Google account | per model group, 5 hours and week | always-on (`agy remote-control`), and per session | Antigravity app or site |
| opencode | its sign-ins | not reported | phone access over your tailnet (see below) | Safari, with a one-time link |

- **New session** (Sessions tab, or on a card): pick the agent, folder, model and thinking level, and it opens in a new Windows
  Terminal tab on the PC, with remote control on where the agent has it. The phone lists the folders your agents
  already trust and those you started from here; the PC can also type any folder. The first time in a folder, the
  agent may ask in the terminal whether to trust it.
- **Turn on / Turn off** (Codex and Antigravity): their always-on remote control makes the agent reachable from its
  app on your account even with no session open. It asks first, since it opens this PC to that app. If it stops by
  itself, the phone gets a notification.
- **Turn on / Turn off** (Claude Code): pick a folder, and `claude remote-control` runs there in the background, so you
  can start new conversations in that folder from the Claude app or claude.ai, on your Claude plan.
  - One folder at a time. Conversations that are already open elsewhere, such as in the Claude app on the PC, are not
    part of it.
  - It stays on until you turn it off here. Agent Monitor starts it again when it ends by itself (Claude Code gives up
    after about 10 minutes without a network), after a restart of the PC, and after an update of Claude Code once no
    conversation works through it. When that fails several times in a row, the phone gets a notification.
  - The phone can only pick the folders it is offered; the PC can use any folder.
  - The first time, Claude Code asks on the PC whether to turn on Remote Control, and once per folder whether to trust
    it. Turned on at the PC, a terminal opens for that answer. From then on the phone can do it alone.
  - Conversations never run on an API key: the variables with keys are not passed on.
- **Standby** (Codex): ChatGPT takes one connection per PC, and the ChatGPT app has it while it is open here with its
  own remote access on. Codex is reachable on the phone through that app; the connection turned on here takes over
  when the app closes.
- **opencode phone access:** publishes opencode's local server to your own tailnet only (`tailscale serve` on port
  8443, never `funnel`). Then **Phone link** makes a one-time sign-in link (it expires after 5 minutes) to open
  opencode in Safari. Needs Tailscale connected on the PC.
- Codex before 0.157.1 can't start its remote control on Windows ("host Job Object prevents daemon detachment",
  [openai/codex#44503](https://github.com/openai/codex/issues/44503)). Update it with the **Update**
  button or `codex update`. Sessions started from here run without the shared server (`--no-daemon`) unless its remote control is on, so they work either way.
- Not installed agents show an install link. To sign in, run the agent once in a terminal on the PC.

## What the statuses mean

| Status | Meaning | Fix |
|---|---|---|
| **Remote Control lost** | Remote Control was on (or asked for), and Claude now reports it as not connected, or no longer lists the session. New sessions get 30 seconds to connect. | **Reconnect** (terminal) / **Restart Claude app** |
| **Stopped unexpectedly** | The process ended without Claude closing the session, or while it was working. | **Resume** |
| Working / Waiting for you / Closed | Normal. A session closed by Reconnect or an app restart shows as Closed, not as a crash. | |
| Running | A Codex, Antigravity or opencode session open in a terminal. Only Claude reports busy or idle, so the others show Running until they close. | |

**No Remote Control** marks a session that runs without Remote Control. For terminal sessions the button is **Turn on
Remote Control**.

## What the buttons do

- **Reconnect / Turn on Remote Control** (terminal session): closes the process and opens
  `claude --remote-control --resume <id>` in a new Windows Terminal tab, in the same folder. The conversation is kept.
  It asks first if the session is still working, and it never closes a session whose folder it can't reach.
- **Resume:** reopens a session that is gone, the same way.
- **Restart Claude app:** closes the Claude app and starts it again. This is the fix for Claude app sessions: the app
  reopens their processes by itself. **Open Claude app** starts it when it isn't running.
- **Open in Claude:** opens the session's Remote Control link (claude.ai) to continue it on the phone.
- **Dismiss:** hides a closed session.

## Settings (in the app)

- **Language:** English or Traditional Chinese, else that of the system. Each device has its own: push messages use the
  language of the phone, the tray icon and the window that of the PC. Conversations, commands, paths and what agents or
  providers write stay as they are. Console commands and the log are in English.
- **Start when you sign in** (off by default, PC dashboard only): starts Agent Monitor in the background each time
  you sign in to Windows. Switching it off in Windows (Settings → Apps → Startup) turns it off here too.
- **Notifications:** problems (Remote Control lost, stopped unexpectedly, an agent's always-on remote control stopped),
  PC status (woke up, back online after a restart), the workspace (an answer is needed, a long reply is done) and the
  other computers. Each phone can turn each kind off.
- **Keep the PC awake:** off, while working, or always. Stops Windows from sleeping by itself; closing the lid or
  choosing Sleep still sleeps. For Remote Control from the phone, "Always" is the most reliable.
- **Auto-reconnect** (off by default): when an idle terminal session loses Remote Control, reopens it after 2 minutes,
  at most 3 times an hour, and tells the phone.
- **Start Tailscale too** (off by default, changed on the PC only): opens Tailscale when Agent Monitor starts and it is
  off. With **Start when you sign in**, the phone reaches the PC again after a restart and sign-in. If you chose
  "Disconnect" in Tailscale, it stays disconnected until you click **Start**.

## Troubleshooting

- **The phone says "Can't reach your PC":** the PC must be awake with Agent Monitor running, and Tailscale must be
  running and connected on both the PC and the phone. The dashboard's Phone setup page shows whether the phone address
  is on, and starts Tailscale on the PC when it is off.
- **It opens in the browser instead of its window:** the PC has no WebView2 runtime. Windows 11 has it; on Windows 10,
  install Microsoft's "Evergreen" WebView2 runtime. The same page is always at <http://127.0.0.1:7421> on this PC.
- **No tray icon:** Agent Monitor isn't running: after a restart it starts by itself only if **Start when you sign
  in** is on, and **Quit Agent Monitor** in its menu stops it. Start it from the Start menu.
- **Log:** tray icon → **Open log**, or `%LOCALAPPDATA%\AgentMonitor\data\agent.log`.

## Commands

```
AgentMonitor.exe                     install this copy, or open the window of the installed one
AgentMonitor.exe status              list agents and sessions in the console
AgentMonitor.exe pair                show a pairing code and QR code in the console
AgentMonitor.exe stop                stop the running agent
AgentMonitor.exe install [--quiet]   install or update (--quiet: no setup page, no message boxes)
AgentMonitor.exe uninstall [--purge] [--quiet]
AgentMonitor.exe --background        run without a window (what the sign-in shortcut does)
AgentMonitor.exe --foreground        run in this console (Ctrl+C to stop)
```

From source (Node.js 24 or later):

```
npm start              run in this console (Ctrl+C to stop)
npm run start:bg       run in the background
npm run status         list sessions (also: npm run pair, npm run stop)
npm test               run the tests
npm run check          type-check
node scripts/i18n.ts   list texts of the interface that have no translation yet (npm test fails on them)
npm run build          build dist\AgentMonitor.exe (the first time it fetches Microsoft's WebView2 library, 9.8 MB)
npm run window         build the app's window into bin\window; without it, a copy run from source opens in the browser
npm run e2e:exe        end-to-end test of dist\AgentMonitor.exe with real actions on fake sessions (about 5 minutes;
                       self-closing Windows Terminal tabs open). npm run e2e does the same from source.
npm run e2e:workspace  browser test of the workspace with stand-in programs (about a minute; e2e:workspace:exe tests
                       dist\AgentMonitor.exe).
npm run e2e:hosts      browser test with two copies that work with each other (about a minute; e2e:hosts:exe tests
                       dist\AgentMonitor.exe).
npm run e2e:providers  browser test of opencode, Ollama and the Gemini API with stand-ins, long conversations, the note about a new
                       version and the phone page in the Android app (about a minute; e2e:providers:exe tests
                       dist\AgentMonitor.exe).
npm run e2e:remote     browser test of Claude Code's always-on remote control from the phone, with a stand-in (about a minute;
                       e2e:remote:exe tests dist\AgentMonitor.exe)
npm run e2e:phone      browser test of what a phone can be allowed to do: folders, updates, files, pages, going on with a
                       session (under a minute; e2e:phone:exe tests dist\AgentMonitor.exe)
npm run e2e:update     lets a copy of dist\AgentMonitor.exe update itself, in folders of its own (about two minutes)
npm run e2e:window     test of the app's window, which shows on the screen for a moment (about a minute;
                       e2e:window:exe tests dist\AgentMonitor.exe).
npm run live:antigravity   checks the real Antigravity with a few small turns of your plan, in throwaway folders.
npm run live:opencode  the same for opencode, with one of its free models
npm run e2e:android    the Android app on an emulator; GitHub Actions runs it when the app changes ("Android app")
npm run live:android   the Android app's connection to the PC, in plain Java (about a minute; needs the tools of
                       npm run android, given the same way)
npm run release        see Publishing
npm run android        see Publishing
npm run e2e:agents     starts each installed agent (not Claude Code; add -- --with-claude) in this folder with remote
                       control off, checks it is listed, then closes it. About a minute; console windows open and close.
npm run dev            a dry-run copy on ports 17420/17421: sees real sessions, never closes or opens anything
npm run dev:status     list sessions from that copy
node test/e2e/phone-launch-dev.mjs   with npm run dev running: pairs as a phone, checks starting sessions and the
                       phone's limits (listed folders and models only), then unpairs
```

## Publishing

Only for whoever publishes this project (or a copy of it). None of this uploads anything by itself.

**Versions that installed copies can update to:**

1. Once: `npm run release -- key` makes a signing key. The private half stays in `~/.agent-monitor-release`, encrypted for
   your Windows user; the public half goes into `src/update-keys.ts`. Without a key in there, a build never looks for
   updates. If the private half is lost, installed copies can't update themselves any more. To change to a new
   key, or before you reinstall Windows, first publish a version that knows both keys.
2. For each version: `npm run build`, then `npm run release`. It writes `dist\update.json`, a signed note with the version,
   size and SHA-256 of the exe, and prints the `gh release create` command that publishes both.

Installed copies look at `releases/latest/download/update.json` every 12 hours (not with `"checkUpdates": false`). They
take only a newer version whose note is signed with that key and whose file matches it, ask before they install it, and
go back to the previous one when the new one doesn't start. The first version with a key has to be installed by hand.

**The Android app** (`android/`, no Gradle) needs a JDK 17 or newer and Google's Android SDK with `build-tools` and
`platforms;android-35`, which you install yourself:

```
npm run android -- key                                 once: makes the key that signs the app
npm run android -- --jdk <folder> --sdk <folder>       builds web\agent-monitor.apk
npm run build                                          puts it into AgentMonitor.exe, for phones to download
```

## Files

| | Installed | From source |
|---|---|---|
| Program | `%LOCALAPPDATA%\Programs\AgentMonitor\AgentMonitor.exe` | this folder |
| Settings and paired devices | `%LOCALAPPDATA%\AgentMonitor\data\state.json` | `data\state.json` |
| This PC's id and name for other computers | `%LOCALAPPDATA%\AgentMonitor\data\host.json` | `data\host.json` |
| Conversations, profiles, usage | `%LOCALAPPDATA%\AgentMonitor\data\workspace.db` | `data\workspace.db` |
| Attachments and working files | `%LOCALAPPDATA%\AgentMonitor\data\workspace\` | `data\workspace\` |
| A new version while it is checked, and the result of the last update | `%LOCALAPPDATA%\AgentMonitor\updates\` | `updates\` |
| Copies of files in agents' folders, for putting them back | `%LOCALAPPDATA%\AgentMonitor\data\files\` | `data\files\` |
| Backups | `%LOCALAPPDATA%\AgentMonitor\data\backups\` | `data\backups\` |
| API keys and access to other computers (encrypted for your Windows user) | `%LOCALAPPDATA%\AgentMonitor\data\secrets\` | `data\secrets\` |
| Separate Codex and Claude Code logins | `%LOCALAPPDATA%\AgentMonitor\data\profiles\` | `data\profiles\` |
| Log | `%LOCALAPPDATA%\AgentMonitor\data\agent.log` | `data\agent.log` |
| Configuration (optional) | `%LOCALAPPDATA%\AgentMonitor\config.json` | `config.json` |
| The window's size, and the web view's own files | `%LOCALAPPDATA%\AgentMonitor\data\window\` | `data\window\` |

The installed copy unpacks its web app, window, tray script and process helper into `%LOCALAPPDATA%\AgentMonitor\app`.

## Configuration

Copy `config.example.json` to `config.json` (see Files) and change what you need, then restart Agent Monitor. Options:

- `phonePort` / `adminPort` (7420 / 7421), `listenHost` (127.0.0.1)
- `pollIntervalMs` (5000): how often sessions are checked
- `alertDelaySeconds` (30): how long a problem must last before a push
- `staleRetentionHours` (24) / `endedRetentionMinutes` (30): how long gone sessions stay listed
- `claudeCommand` (claude): used when a session's own Claude executable no longer exists
- `agents`: per agent (`claude`, `codex`, `antigravity`, `opencode`), `enabled` (true) and `command` (the program, when
  it isn't found by itself). Example: `"agents": { "opencode": { "enabled": false } }`
- `agentRefreshMinutes` (5): how often versions, sign-ins, usage and remote control are checked
- `checkUpdates` (true): look up the newest versions of the agents, at `updateRegistry` (https://registry.npmjs.org)
- `selfUpdate`: `feed`, where Agent Monitor looks for its own new versions, and `keys`, the public keys it accepts instead
  of the built-in ones
- `opencodePhonePort` (8443): the tailnet HTTPS port for opencode phone access
- `pagesPort` (7422) and `pagesPhonePort` (8444): where web pages of this PC are shown to phones, here and on the
  tailnet. `pagesUrl` (empty = through Tailscale): the address phones use instead
- `geminiWeb` (false): offer the Gemini web app in the workspace, by hand. Each question gets a button that copies it and
  opens gemini.google.com, and you paste the answer back. It uses the Gemini app's own limits. Google offers no way for
  other programs to use that plan, so the workspace doesn't automate the site.
- `tray`, `publicUrl` (empty = ask Tailscale), `vapidSubject`, `dryRun` (plan actions, never close or open anything)
- `defaults`: starting values of the in-app settings (`keepAwake`, `autoReconnect`, `startTailscale`)
- `paths`: where data, Claude's files and Tailscale's programs (`tailscale`, empty = found by itself) are. Relative paths start from `%LOCALAPPDATA%\AgentMonitor` (installed) or
  this folder (from source).

To use another config file, set `AGENT_MONITOR_CONFIG` (that's how `npm run dev` uses `scripts/dev-config.json`).

## How detection works

- **Processes:** `proc-helper.exe` (built from `helper\ProcHelper.cs` with the .NET Framework compiler that ships with
  Windows) lists the `claude.exe` processes with their command line, folder and start time, in a few milliseconds.
  What a session starts for itself, such as its search program, is left out.
- **Claude's session list:** `~/.claude/sessions/<pid>.json` gives each session's status (busy or idle) and whether
  Remote Control is connected. Entries are matched to processes by start time, so a reused process ID can't fool it.
- **Claude app records** (`claude-code-sessions`): titles, whether Remote Control was turned on, and its link.
- **Transcripts** (`~/.claude/projects`): only their file times, to find a session's ID and when it was last active.
  Their content is not read.
- **Other agents' sessions:** `codex.exe`, `agy.exe` and `opencode.exe` processes, leaving out their servers and
  one-off commands (`app-server`, `serve`, `usage`, `--version`…) and the copies that belong to the Codex app.
- **Agent status:** each agent's own commands: `claude auth status`, `codex login status`, `agy usage`,
  `agy remote-control status` (and the files its service keeps in `~/.gemini/antigravity-cli/daemon`, because without
  administrator rights that command says "not registered" while the service runs), `agy models`, `opencode auth list`, `opencode service status`. Claude Code's limits come
  from a `get_usage` request to the program itself (`claude -p` with stream-json input, in safe mode). No message is
  sent, so it uses no tokens. Anthropic calls that request experimental: if it changes, the card says the usage could
  not be read. It is asked every few minutes, and at most once a minute. Its models and default model are asked the same
  way (`initialize` and `get_settings`), about once an hour and after an update. Codex limits and remote
  control come from its app server (`codex app-server`, JSON-RPC over stdin and stdout). Folders come from the trusted
  lists in `~/.claude.json`, `~/.codex/config.toml` and `~/.gemini/antigravity-cli/settings.json`.

Nothing is sent anywhere except push notifications (through the push service of the phone's browser; the Android app gets
them straight from the PC), the version checks, and the app's own traffic over your tailnet.

## Security

- **PC-only port (7421):** listens on 127.0.0.1 only. It rejects other Host headers (DNS rebinding) and cross-site
  requests, and changes need a custom header.
- **Phone port (7420):** also on 127.0.0.1. `tailscale serve` forwards your tailnet to it over HTTPS. It is never
  published to the internet (that would need `tailscale funnel`, which this project doesn't use).
- **Pairing:** each phone gets a random token for a single-use 6-digit code that expires after 15 minutes. Only a
  SHA-256 hash of the token is stored, and you can remove phones on the Phone setup page.
- **What the phone can do in the monitor:** only the listed actions (reconnect or resume known sessions, restart or start the Claude
  app, start an agent, turn an agent's remote control on or off) and the settings above, except Start when you sign
  in. It can never run arbitrary commands: it starts only the four agents' own programs, in a folder from the list,
  with a model and thinking level from the agent's list, and nothing else on the command line. It updates programs only when you allowed that for it.
- **What the phone can do in the workspace:** read and write conversations, use agent mode in folders from the list, and
  answer approvals. An approval lets the agent run that command on this PC, so pair only phones you trust. Profiles, API
  keys and budgets are PC-only.
- **What you can allow a phone:** new folders, updates, and seeing files, pages and the agents' own conversations, each
  for one phone and only on the PC. Files are read-only and only from folders the PC knows, with links followed before
  the check; your Windows profile's settings folders are never shown. A page gets a port of its own (7422), so it can't
  read or use Agent Monitor, and it needs a one-time link from a phone that may. While a dev server is shown, the phone
  can use everything that server offers.
- **Other computers:** each one is paired by hand and gets a fixed list of operations, less than a phone in the monitor.
  The address must be HTTPS, and the other PC has to prove with its key that it is the one you paired. What each device
  may do, and how it is enforced: [remote-security.md](docs/architecture/remote-security.md).
- **Its own updates** are taken only when they are signed with a key built into the running version, over HTTPS, and never
  to an older version. The program has no Authenticode signature, so Windows may warn on the first download.
- **API keys** are encrypted for your Windows user (DPAPI) and are never sent to the page, the phone or the log.
- **Remote control is each agent's own.** Turning it on lets that agent's app on your account reach this PC, through
  the agent maker's service. Agent Monitor asks before turning it on, tells you when it stops by itself, and never
  turns it on without you.

## Not covered

- Your chat history on chatgpt.com and claude.ai: the workspace links to those sites and imports their export files.
- Reconnecting Codex, Antigravity or opencode sessions: their remote control is the agent's own, so there is nothing
  to reconnect per session. Only Claude Code sessions get the reconnect and resume buttons.
- Busy or idle for the other agents: they don't report it, so they show Running.
- Usage of the OpenCode Go plan (opencode doesn't report it), and for Claude Code with an API key (only a Claude plan has limits).
