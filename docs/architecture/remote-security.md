# Security between computers

What protects a computer that others may work on, and the computer that stores the access. The general security model is
in [overview.md](overview.md#security-model-summary).

## What a paired computer can do

The table in `src/hosts/allowlist.ts` is the whole list. The asking side forwards nothing else, and the asked side
serves nothing else to a paired computer, whatever a route's own rule says.

| Operation | On the PC itself | Paired computer | Paired phone |
|---|---|---|---|
| See agents, versions, sign-in state, usage, running sessions | yes | yes | yes |
| Read, search, export conversations; git status and diff | yes | yes | yes |
| Create, rename, archive, delete conversations; send, stop, add to a turn | yes | yes | yes |
| Attach files, edit a message, answer again, go back to a version | yes | yes | yes |
| Put back files that an agent changed, in the conversation's folder | yes | yes | yes |
| Answer approvals | yes | yes | yes |
| Agent mode in a folder the PC already knows | yes | yes | yes |
| Add another folder and use it in agent mode | yes | only when allowed on the PC, for each computer (off by default) | **no** |
| Choose an existing profile, switch with preview and consent | yes | yes | yes |
| Start an agent in a terminal, in a known folder | yes | yes | yes |
| Close, resume or reconnect terminal sessions; restart the Claude app; official remote control | yes | **no** | yes |
| Sign in, add profiles, API keys, budgets, paid usage | yes | **no** | **no** |
| Change settings, install or update programs | yes | **no** | some settings |
| Make, download, open or restore a backup | yes | **no** | **no** |
| Pair or remove devices, see the audit log | yes | **no** | **no** |
| Add, remove or rename other computers | yes | **no** | **no** |
| Use the other computers of this PC | yes | **no**: no chains | only when allowed on the PC |
| Run a free command | through an agent, with its approvals | same | same |

**An approval is real power.** Whoever may answer approvals can let an agent run a command on that PC. Pair only
computers and phones you trust.

## How it is enforced

| Requirement | How |
|---|---|
| Explicit pairing, single use | 6-digit code shown on the host, works once, for 15 minutes |
| Guessing | after 10 wrong codes within 15 minutes, every code is refused; phones and computers share the limit |
| Device credentials | 256 random bits per device; the host keeps only a SHA-256 hash |
| Stored credentials | the client keeps the token sealed with Windows DPAPI, in `data/secrets/`. It is in no database, page, answer or log |
| Encryption | only `https://` addresses; plain `http://` is accepted for 127.0.0.1 only. Certificates are always checked, and a connection is refused if checks were turned off for the whole program |
| Right computer | an Ed25519 key per installation. The user compares its fingerprint at pairing; later it is checked before the token is sent |
| Redirects | never followed |
| Host's rights | decided by the host from the token. A client can't claim to be an administrator, and running the same app doesn't make it one |
| No proxy | only paired hosts, only listed operations, only exact paths, only JSON, text, image and PDF answers |
| No chains | a paired computer never gets the host's own list of computers, nor their events |
| Folders | checked on the host, with links followed: only folders it already knows. A computer that may add folders can add any that agent mode allows, but a phone behind it can't |
| Notifications | what another host reports is treated as text only: checked for shape and length, limited in number, and the address of the message is made here |
| Revoking | takes effect at once; open event streams are closed |
| Repeats | request ids; see [multi-host.md](multi-host.md#nothing-is-sent-twice) |
| Approvals | the host decides; the first answer counts |
| Audit | every change by another device, every pairing (also failed) and every removal, with name, time and result. No message text. Computers → "What other devices did here" (last 5000) |
| Content | everything another host sends is escaped, and Markdown is rendered from an allowlist. The page's CSP allows no foreign scripts |
| Size | answers over 32 MB and events over 16 MB are refused; what is kept for reconnecting pages is limited to 32 MB |

Agent Monitor changes no firewall rule and publishes nothing to the internet. The phone address (`tailscale serve`) is
the only way in, and only the user turns it on.

## What stays on a host

Logins, tokens, API keys, cookies, environment variables, files, uncommitted changes and running programs. No operation
returns them. Moving a conversation sends only the text shown in the preview and the attached files that are ticked.

## Remaining risks

- Anyone who can use your Windows account can use everything Agent Monitor can, on this PC and on paired ones.
- A client that is taken over can do what the table allows until its access is removed on the host. With the right to add
  folders, that includes agents in nearly every folder of the user.
- Someone in the same tailnet can block pairing for 15 minutes by entering wrong codes.
- The identity answer (name, version, id, public key) can be read by anyone who reaches the address.
