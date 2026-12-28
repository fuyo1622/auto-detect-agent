# Roadmap

What is left after the workspace MVP (0.5.0), program updates (0.6.0), Antigravity and several computers (0.7.0),
the app's own window (0.8.0), Traditional Chinese (0.9.0), Claude Code's plan limits (0.10.0), the thinking
level apart from the model (0.10.1), plan limits next to every conversation (0.10.2), every version of Claude
Code's models (0.10.3), starting Tailscale from the app (0.10.4), the Gemini web app by hand (0.10.5, hidden by default), importing the conversations that the agents keep on this PC (0.10.6), answering
Codex's questions (0.10.7), and PDF and text attachments, editing and answering again, putting files back, and backups
(0.10.8).
Nothing here is promised or dated. The state of each finished item is in [mvp-checklist.md](mvp-checklist.md) and
[v0.7.0-checklist.md](v0.7.0-checklist.md).

## Next: verify with real accounts

- **Two physical computers** over Tailscale: pairing, a conversation, an approval, a cut connection.
- The iPhone on a remote host, through the PC it is paired with.
- Antigravity's official Remote Control switched on while the workspace uses Antigravity.
- Claude Code: one agent turn with an approval (chat works).
- OpenAI and Anthropic APIs: one short message each (needs a key and paid usage).
- Two real logins of the same program in separate profiles.
- The workspace on a real iPhone: a message, an approval from a push notification.
- `claude update`, `agy update` and `opencode upgrade` started from the app (only `codex update` has really been run).

## Later

- **Updating Agent Monitor itself.** Needs a place to publish releases and a signed program, so an update can be
  checked before it replaces the running copy.
- **Push for approvals on another computer**, sent by the PC the phone is paired with.
- **opencode in the workspace** through its ACP server, with the same client as Antigravity.
- **Attached files** when a conversation moves to another computer.
- **Backups into a folder of your choice**, such as another disk or a synced folder.
- **Adding a folder on a paired computer** from there, after a yes on that computer.
- **More providers:** the Gemini API (own key), Ollama and other OpenAI-compatible servers. The adapter interface and the
  OpenAI-compatible adapter are the starting point.
- **Questions with options from Claude Code and Antigravity**, with the card that Codex has.
- **More languages.** One file like `web/i18n/zh-TW.js` each; the pages and the push messages take it from there.
- **Automatic checkpoint choice** when a conversation gets long, with the same preview and consent as today.

## Not planned

- Private web APIs, browser cookies or session tokens of ChatGPT, Claude or Gemini, or a browser that works those sites.
- Switching accounts or providers automatically to get around a limit.
- Falling back from a subscription to a paid API without asking.
- A server in the middle, or passing one computer's access on to another.
- A free command line on another computer.
- Updating programs without asking.
