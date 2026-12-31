# Roadmap

What is left after the workspace MVP (0.5.0), program updates (0.6.0), Antigravity and several computers (0.7.0),
the app's own window (0.8.0), Traditional Chinese (0.9.0), Claude Code's plan limits (0.10.0), the thinking
level apart from the model (0.10.1), plan limits next to every conversation (0.10.2), every version of Claude
Code's models (0.10.3), starting Tailscale from the app (0.10.4), the Gemini web app by hand (0.10.5, hidden by default), importing the conversations that the agents keep on this PC (0.10.6), answering
Codex's questions (0.10.7), and PDF and text attachments, editing and answering again, putting files back, and backups
(0.10.8), and opencode, Ollama and the Gemini API in the workspace, a suggestion when a conversation gets long, push
messages, files and new folders across computers, self-update and an Android app (0.10.9), and Claude Code's always-on
remote control from the phone (0.10.11), and new folders, updates, files, web pages and going on with the agents' own
conversations from the phone (0.10.13), and sending a conversation back to the Claude app (0.10.14), with a
button below the reply, a question before it becomes a copy, and pages that load themselves again after an update (0.10.15).
Nothing here is promised or dated. The state of each finished item is in [mvp-checklist.md](mvp-checklist.md) and
[v0.7.0-checklist.md](v0.7.0-checklist.md).

## Next: verify with real accounts

- **Two physical computers** over Tailscale: pairing, a conversation, an approval, a cut connection.
- The iPhone on a remote host, through the PC it is paired with.
- Antigravity's official Remote Control switched on while the workspace uses Antigravity.
- Claude Code: one agent turn with an approval (chat works).
- OpenAI, Anthropic and Gemini APIs: one short message each (needs a key; the first two need paid usage).
- Ollama with a real model (needs a download of about 2.5 GB).
- opencode in chat mode with a model of a plan (its free models work in agent mode only).
- **The Android app** on a real phone, over the PC's https address: installing it from the pairing page, and notifications
  after hours in a pocket with the maker's own battery saving. Emulators of Android 14 and 16 are tested on GitHub.
- Two real logins of the same program in separate profiles.
- From the real iPhone: a new folder, an update, a file and a page that runs on the PC (0.10.13); the button below
  a reply, the question before a copy, and a page that loads itself again after an update (0.10.15).
- The workspace on a real iPhone: sending a message (approvals and push messages work, 2026-12-29).
- `claude update`, `agy update` and `opencode upgrade` started from the app (only `codex update` has really been run).

## Later

- **An Authenticode certificate** (paid), so that Windows doesn't warn about the first download.
- **Backups into a folder of your choice**, such as another disk or a synced folder.
- **Questions with options from Claude Code and Antigravity**, with the card that Codex and opencode have.
- **More languages.** One file like `web/i18n/zh-TW.js` each; the pages and the push messages take it from there.
- **A native iPhone app.** Needs a Mac and a paid Apple developer account; the Home Screen app covers the same.

## Not planned

- Private web APIs, browser cookies or session tokens of ChatGPT, Claude or Gemini, or a browser that works those sites.
- Switching accounts or providers automatically to get around a limit.
- Falling back from a subscription to a paid API without asking.
- A server in the middle, or passing one computer's access on to another.
- A free command line on another computer.
- Updating programs without asking.
