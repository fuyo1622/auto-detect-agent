# Several computers

From 0.7.0 one Agent Monitor can work with others. Each installation is a **host**. There is no server in the middle:
the computers talk to each other directly over your own tailnet.

```
 iPhone (PWA) ───────┐                                       ┌─ Codex, Claude Code, Antigravity (B's logins)
                     ▼                                       │
 Browser on A ──► Agent Monitor A ──── HTTPS (Tailscale) ──► Agent Monitor B ── B's database, projects, processes
                     │  B's token, sealed with DPAPI         │  checks every request against its own allowlist
                     │                                       └─ runs the agents; goes on without A
                     └─ A's own agents, database, projects
```

The browser never talks to B itself. A passes on a fixed list of operations, and B checks the same list again.

## Who does what

| | The computer you sit at (client) | The computer that works (host) |
|---|---|---|
| Agents, logins, API keys, budgets | its own | its own; never sent anywhere |
| Projects, files, git | – | here only |
| Conversations, messages, usage | a view of them, in memory | the only stored copy |
| Running replies | shows them | runs them; a client going away changes nothing |
| Approvals | shows them, sends the answer | decides: the first answer counts, later ones are refused |
| Stored about the other one | name, address, public key, version, last seen, sealed token | device name, id, hash of the token |

A conversation belongs to one host for good. Every remote conversation and folder carries its host's name, and paths
are shown as that computer writes them.

## Connect two computers

On both: Agent Monitor 0.7.0 or newer, and Tailscale signed in to the same tailnet.

1. **On the computer that should do the work (B):** the phone address has to be on (Monitor → Phone setup → **Turn on
   phone address**). Then open **Workspace → Computers → Show a code**. It shows an address, a 6-digit code and a
   fingerprint.
2. **On the computer you sit at (A):** Workspace → **Computers → Add a computer**. Enter B's address.
3. A shows the name, version and fingerprint of whoever answers there. **Compare the fingerprint with B's screen**, tick
   the box, enter the code and connect.
4. Choose B in the list at the top left, or under **Runs on** in a new conversation.

This lets A work on B. For the other direction, do the same with the roles swapped.

**On a phone:** a phone paired with A doesn't see A's other computers until you allow it on A: Computers → "Phones that
may use the other computers through this one".

Its notifications then also cover A's other computers: see below.

**To add folders on B from A**, tick **May add folders of this computer** under A's name on B (Computers). Without it, A
is told so when it tries. Drive roots, the user folder, Windows folders and the like stay refused either way.

**To end it:** on B, Computers → "Computers that may work on this one" → **Remove**. A is disconnected at once. On A,
**Remove** forgets B and gives the access back if B can be reached.

## Identity and addressing

- Each installation makes a random id and an Ed25519 key pair once and keeps them. Renaming the PC, changing its
  address, restarting and updating don't change them.
- Before every connection, A asks B to sign a random number. The token is sent only when the id and key are the ones
  from pairing. A different installation at the same address gets nothing (status **Not the same computer**).
- Everything remote is addressed as host id + resource id (`/api/hosts/<host>/api/ws/conversations/<id>`), so equal ids
  on two hosts can't be mixed up.
- A computer can't be paired with itself. Pairing the same one again renews its access instead of adding it twice.
- If a data folder is copied to another PC, both would claim one id. Delete `host.json` in the copy's data folder.

## Life of a connection

```
 connecting ──► online ──(no sign of life for 40 s, or closed)──► offline ──► wait 1–60 s ──► connecting
      │
      └──► unauthorized · incompatible · identity_changed     (looked at again every 5 minutes, or "Reconnect now")
```

The wait doubles with each failure, and is shortened by a random part so that several clients don't come back at the same moment.

- **Live view.** A keeps one event stream to each host. Events have numbers, so after a short break A gets exactly what
  it missed. After a long one, or when B was restarted, A loads the conversation again.
- **While B is offline** the page keeps what it showed, marks it as possibly old, and accepts no messages.
- **B goes on alone.** Running replies finish, and approvals wait for someone to answer.
- Agents, sessions and versions of a host are asked for every 15 seconds and kept in memory only.

## Nothing is sent twice

Every change carries an id made by the page. B remembers the ids for three days, per device:

| What happened | What A does |
|---|---|
| The same id arrives again | B returns the first result and does nothing |
| The answer was lost | A asks B what became of the id |
| B never got it | "You can send it again"; the old id is refused from then on |
| B is still unreachable | "Not certain that this arrived". The text stays in the box and is checked when B is back |
| B was restarted in the middle | "Check the conversation before you send it again" |

Nothing that changes something is ever repeated blindly.

## Several people or devices at once

Any number of pages can watch one conversation. All see the same reply being written, the same approvals and who
answered them ("Allowed by Laptop", "iPhone via Laptop"). Stop is meant for one particular reply, so a late one can't
hit the next.

## Notifications

When an agent on B needs an answer, is done after a long reply, or reached a limit, B tells A over the open connection.
A sends a push to the phones that may use the other computers (kind **Other computers** in the phone's settings). It
names B, and a tap opens the conversation through A.

- Only the kind of news, the title and one line go along, in B's words; A translates them for the phone.
- Something that is answered within two seconds sends nothing. At most 10 a host in 10 minutes.
- A has to be running and connected to B. After a short break it hears what it missed, and pushes a question or approval
  only if it still waits.
- A phone paired with both PCs would hear everything twice: turn the kind off there.

## Moving a conversation

**… → Move to another computer** starts a new conversation on the other host with text you see and can edit first, and
with the attached files you tick. See
[session-and-handoff.md](session-and-handoff.md#moving-to-another-computer).

## Versions

Hosts state a protocol version (now 1) and the oldest one they accept. When these don't overlap, the host shows as **Needs an
update** and nothing is sent. Agent Monitor 0.6.0 and older can't be controlled.

## Troubleshooting

| What you see | Reason and fix |
|---|---|
| "Its name was not found" | Tailscale isn't connected on both computers, or the address has a typo |
| "Nothing answers at its address" | B is off or asleep, Agent Monitor isn't running there, or its phone address is off |
| "Its certificate is not valid" | Use the full `…ts.net` name, not an IP address. HTTPS certificates have to be on in Tailscale |
| "There is no Agent Monitor that can be controlled" | Another service answers there, or B is older than 0.7.0 |
| "Access was removed" | It was removed on B. Choose **Pair again** |
| "Not the same computer" | B was reinstalled, or the address now belongs to another PC. If you know why, remove it and add it again |
| B sleeps while nobody is there | On B: Monitor → Settings → **Keep the PC awake → Always** |
| A folder is missing in the list | Only folders B already knows are offered. Use it once on B, or allow A to add folders (above) |

## Known limitations

- Notifications about B, files with a moved conversation and adding folders need 0.10.9 or newer on both computers.
- Starting a terminal session on B opens the terminal on B's screen.
- Tested with two installations on one PC. Two physical computers over Tailscale have not been tried yet.
