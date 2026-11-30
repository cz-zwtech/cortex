# Changelog

## Fix: session start over the harness limit (30 Nov 2026)

- **core.** Claude Code shows a hook's context over 10,000 characters only as a 2,000-character preview, and Cortex allowed a session start of up to 16,000 bytes. A busy start (open claims, restored state after a compact, memories, threads) reached the session mostly unread. The start now stays under the limit: comms and memory each fill a fixed share, keeping their short lines and open threads whole and cutting long text with a note saying where the rest is. `/cortex-status` shows the last session start's size against the limit and warns when one was over it or had a part dropped.

## Docs: threads and projects (30 Nov 2026)

- **Docs.** `docs/agents/session-modes.md` explains how thread records relate to projects: `cortex-memory thread list --all`, the session-start line counting your threads in other projects, and that memory recall is not project-scoped (only thread records are).

## Fix: ready-compact and threads in another project (30 Nov 2026)

- **comms.** `ready-compact`, `recycle` and the session-start carryover now read your threads in every project. Before, they read only the project of the folder the session stood in, so a thread opened with `--project` was missed: ready-compact reported its claim as named by no open thread and refused to compact. Reported by an external user.

## Fix: duplicate Cortex hooks (30 Nov 2026)

If your settings.json had each Cortex hook twice, the install this update runs removed the extra copies, and each hook event now runs Cortex once. Run `/cortex-status` to confirm: it warns when a duplicate is left. If you pulled this commit by hand, an update finds nothing to do and does not run the install: run `npx tsx bin/cortex-install.ts` from your checkout instead.

- **core.** A hook that runs Cortex's dispatcher (`bin/cortex-hook.ts <event>`, from any checkout) now counts as Cortex's own, with or without the `cortex:managed` marker. Before, a tool that rewrote settings.json without the marker key (likely a settings change made through Claude Code; not proven) left an unmarked copy, and every later install added Cortex's hook beside it. Install, update and uninstall now keep exactly one per event and leave every other hook as it was. `cortex-install` reports how many duplicates it removed, and `/cortex-status` warns about any it finds.

## Unreleased: mesh lock fix

- **comms.** The mesh daemon no longer exits when its log is busy. Every SQLite write transaction (mesh log, memory, private-mind) is now immediate, so it waits out another writer for busy_timeout instead of failing at once; a frame that still meets a busy log waits, in order, and is taken again once the lock clears. The gateway store gets the same 5 s busy_timeout as the others.

## Unreleased: telegram routing

- **telegram.** A routed operator message's notice opens with the routing facts: "Operator message for your role X (how it matched), inbound N. It is yours: read it and answer on Telegram.", then how to read it, then "The operator (name) expects an answer". The id comes before any command, so a clipped notice keeps it.
- **telegram.** Owned and unowned notices open differently. A claim on a message already answered sends no "You claimed" notice; otherwise that notice goes as a notify, so another member of the role does not see it as unclaimed work.
- **telegram.** An optional triage role (`triageRole`, set with `cortex-telegram-admin init --triage <role>|none`). None is the default and keeps the first-come claim request to every live role, so telegram needs no orchestrator. A named role gets unowned messages as work; the other live roles get a notice only.
- **telegram.** A bot alert that no bot can carry goes to the triage role, or to every live role as a notice, instead of a fixed role name.
- **telegram.** The module joins its member to the role `telegram` when it starts, so the role exists without `cortex-install --service`, and the member is a registered service member.
- **comms.** Messages from a service member that a module running on this node registered are tagged `[service: <role>]`, without the claim or untrusted-peer framing. The tag comes only from that local registration: never from a member's metadata, never for a message from another node or through a gateway.
- **comms.** A message line puts the id before the body. A clipped body ends with "(full text: cortex-role inbox --all)", in session delivery and in `cortex-role watch`.
- **memory.** The status line's memory count is written after a CLI sweep and after a private mind bundle is applied, not only at session start.
- **Docs.** The telegram command doc says a routed message is the role's to answer; `docs/agents/telegram.md` has setup and routing, with the real notices; INSTALL.md has a private mind section and the triage question. Examples use an operator name instead of "me".

## Session modes and thread records (after 2.0.0)

Nothing to do after updating: the defaults are unchanged, so a session you do not configure runs as before (interactive mode, context kept). Session modes are opt-in, for long-running agent sessions. See the README section "Session modes"; your agent reads [docs/agents/session-modes.md](docs/agents/session-modes.md) for the recipe.

- **memory: thread records.** `cortex-memory thread open|note|propose-done|confirm|list` keeps each item a session has in flight: status, next step, who it waits on, deliverables. Records are append-only, scoped to the project, pass the secret gate, and only the owner confirms one done. A session starts with its open threads listed, and a compaction is told to keep them.
- **comms: session settings.** `cortex-role session` shows and sets this member's `mode` (`interactive` or `agent`), `context` (`keep` or `fresh`) and `orchestrator` (a role). The launcher seeds them from `CKN_MODE`, `CKN_CONTEXT` and `CKN_ORCHESTRATOR`.
- **comms: ready-compact.** In agent mode, `cortex-role ready-compact --no-background` checks that nothing would be lost (threads written this turn, nothing owed on the bus, work pushed), tells the orchestrator the session is ready, and holds new work until you run `/compact` in that terminal or 30 minutes pass.
- **comms: recycle.** With context `fresh`, `cortex-role recycle --no-background` runs the same check, then ends the session so the launcher starts a fresh one. Open claims and replies to waiting threads are carried into the next session.
- **comms: ack.** `cortex-role ack <id>` records a message as answered without sending a reply.
- **bin/cortex-session.sh**, a launcher for long-running sessions: `--mode`, `--context`, `--orchestrator`, resume when a transcript exists, and a guarded recycle loop.
- **/cortex-update** now names the new CHANGELOG entries it brought.

## 2.0.0

A rewrite. Cortex is now a small core that plugs into Claude Code's hooks once, plus modules you install. Moving from V1: see [docs/migrating-from-v1.md](docs/migrating-from-v1.md), [docs/v1-features-in-v2.md](docs/v1-features-in-v2.md) and [docs/v1-purge.md](docs/v1-purge.md).

- **Core.** One hook per Claude Code event, with modules subscribed in-process. Module discovery, dependency checks and version checks. Slash commands, a status line that modules extend, in-place updates, install, uninstall, status, backup, and an isolated test runner.
- **memory.** A journal is the source of truth and a graph store is derived from it. Recall ranks by relevance, usage, links and recency. Memory files are taken in and left as stubs. Standing rules are checked against what a session writes. Transcript capture, restore after a compaction, a secret gate with quarantine, and optional nightly consolidation on your subscription.
- **comms.** Role mailboxes with claims. Local-only by default; the mesh (one WebSocket link per node pair, routing across hops, file transfer through a secret scan) when you connect.
- **private-mind.** One mind across your own machines, synced through a central node you choose. Working detail stays on the machine that wrote it. Off until enabled.
- **gateway.** The only path to another organisation's Cortex: mutual TLS pinned by key, exposed roles only, and a hash-chained audit log.
- **telegram.** Operator notifications through bots you configure. No built-in bot; secrets come from environment variables or OpenBao.
- **Removed from V1:** the server and web UI, the code graph, thread resume commands, the team shared mind, the personal profile, embeddings, and Obsidian import. Each is listed with its workaround in docs/v1-features-in-v2.md.
