# Roadmap

What is left after the workspace MVP (0.5.0) and program updates (0.6.0). Nothing here is promised or dated. The
state of each finished item is in [mvp-checklist.md](mvp-checklist.md).

## Next: verify with real accounts

- Claude Code: one chat turn and one agent turn with a renewed login.
- OpenAI and Anthropic APIs: one short message each (needs a key and paid usage).
- Two real logins of the same program in separate profiles.
- The workspace on a real iPhone: a message, an approval from a push notification.
- `claude update`, `agy update` and `opencode upgrade` started from the app (only `codex update` has really been run).

## Later

- **Updating Agent Monitor itself.** Needs a place to publish releases and a signed program, so an update can be
  checked before it replaces the running copy.
- **More providers:** Gemini, Ollama and other OpenAI-compatible servers. The adapter interface and the
  OpenAI-compatible adapter are the starting point.
- **Codex questions with options** (`requestUserInput`) and MCP forms: shown as a notice today.
- **Translations.** The interface is English; its texts are still inside the page scripts.
- **Automatic checkpoint choice** when a conversation gets long, with the same preview and consent as today.

## Not planned

- Private web APIs, browser cookies or session tokens of ChatGPT or Claude.
- Switching accounts or providers automatically to get around a limit.
- Falling back from a subscription to a paid API without asking.
- Updating programs without asking.
