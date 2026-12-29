# Changes in detail

## 2.1.1: names in the public gate

- **core.** `cortex-public-check` reads `.public-people` from the lists folder (`--lists <dir>` or `CORTEX_PUBLIC_LISTS`): one plain name per line, matched case-insensitively as a whole word, also right after an escape like `\n` in a string. A match fails the gate, in tests too. The gate now exits 1 when `.public-names` or `.public-people` is missing, where before it passed with a note that names were not checked; `--export` writes nothing then. The list files are never exported, whatever `.public-exclude` says.
- Comments, test fixtures and samples are reworded so they name no person, project or private rule; `INSTALL.md` and the telegram server comment use a documentation address (192.0.2.12). `compose.lab.yaml`, the maintainer's lab setup, is excluded from the public tree.

## Unreleased: a strict secret scan for the publish gates

- **core.** The secret scanner has a strict mode, `scanForSecrets(text, { strict: true, path })`, for the publish gates, where a miss costs more than noise. It adds:
  - a literal after a credential name, short passwords and JSON included (in code only quoted literals; in env, YAML, INI, TOML, shell and Markdown unquoted ones too);
  - hex keys after such a name;
  - Discord and Slack webhooks, and Telegram bot tokens;
  - base64 with `/` or `+`;
  - every match on a line.

  It narrows the EXAMPLE exemption to the providers' own published examples. Its exemptions are shapes, never places: placeholders and one-character fills are not values, and alphabets, versioned identifiers, percent-encoded values, Claude Code ids, content hashes and minified scripts switch off only the entropy pass.
- **core.** Strict mode's name rule, after review: one long line is read in linear time (the name is at most 64 characters and starts at a word start); a quoted value runs to its closing quote; typed declarations, lists, JSON inside a code string, env defaults in code, `Basic` headers, `curl -u`, `pw`, `pass`, plurals and trailing qualifiers (`API_TOKEN_PROD`, `password1`) are read; a value starting with a symbol is judged unless it is an exact reference form; in env files every value counts; a PIN of 6 or more digits counts; long hex in config files counts under any name but a hash's; query keys use the same name rule. URL-safe base64 is judged whole as well as in pieces. Versions, expressions, regex fragments, prose and repeated-unit fills are not values.
- **core.** Strict mode, last notes: names that label or describe a credential (`label_password`, `invalid_token`) hold text; translated messages, Japanese runs, placeholder names and word identifiers are not random; go.sum `h1:` is a hash; `MAX_TOKENS=200000` counts things; `token === "return"` is a parser; YAML and JSON next-line values and unquoted YAML passphrases are read. Second delta: a value on the next line in code is only a quoted literal (formatter-broken `password =` lines included), YAML block headers may carry an indent digit or a comment, and `Bearer` followed by one capitalised word is prose; `curl -u` is found without a scan from every `curl`; a `0x` value of more than 40 hex digits is a value (a wallet key has 64); in env files only exact references come before the env rule, a single-quoted value is never a reference and a value runs to the end of the word; `$name` in lower case is a value; prose passes only as a sentence or help text, and never in a values file; versions and regex fragments are anchored; `PGPASSWORD`, `TOKEN_V2`, `.envrc`, `cfg["password"] =`, `password === "..."` and all-caps YAML names are read; `changeme`, `your-...-here` and YAML tags are not values.
- **core.** Strict mode, after review: a URL scheme is at most 32 characters, so a long dotted run is read in linear time in both modes; `value` is a copy word (`secretValue`); `session`, `cookie`, `signature` and `salt` are key names; a flag is `--word` or `-x` only; letters only after a strong name count in config files from 8 letters; `Bearer` from 8 characters; a value that starts on the next line (`password: >-`, `password = (`) is read.
- **core.** Strict mode also flags addresses inside private networks (RFC 1918, 100.64/10, IPv6 unique-local). Loopback, the documentation ranges and Docker's default bridge gateway 172.17.0.1 pass. A private key block with no END line says so.
- **core.** `cortex-public-check` uses strict mode. Memory ingest, capture and the mesh gate keep the default rules, unchanged.

## Unreleased: hooks as prebuilt JavaScript

- **core.** A hook ran through the tsx runner, which compiles the TypeScript again on every call: a second process of about 74 MB and about half a second each time. `cortex-install` (and so `cortex-update`) now compiles the dispatcher and the shipped modules' handlers to plain JavaScript in `dist/` with esbuild, and the hooks in settings.json become `node <checkout>/bin/cortex-hook.mjs <Event>`. That launcher runs the build only while it matches: every source it was built from unchanged, and every installed module one of this checkout's with the manifest it was built from. Otherwise it runs the TypeScript in the same process, so a `git pull` without a rebuild, a failed build or a deleted `dist/` costs time and never a hook or a deny rule. Each run's trace line says which ran (`runner`). Measured warm on a copy of a busy state: PreToolUse 95 MB and 0.3 s (was 166 MB and 0.8 s), PostToolUse 94 MB and 0.26 s (was 194 MB and 1.1 s), UserPromptSubmit 149 MB (was 213 MB). An install switches over at its next `cortex-update` or `cortex-install`, which rewrite settings.json; a git pull alone keeps the tsx command. After a pull, `node_modules/.bin/tsx bin/cortex-build.ts` in the checkout brings the build back in step. A shared deploy checkout builds in `cortex-deploy-update.sh`; each user's hooks switch at their next install.
- **core.** `npm run test:budget` (`CKN_BUDGET_TESTS=1`, skipped in the default suite) holds the hook's budget: each event runs warm through the prebuilt launcher on a synthetic state of 2,000 and 5,000 memories with a long thread and a deny rule, and must stay under 150 MB and 1.5 s (PreToolUse, PostToolUse) or 200 MB and 2.5 s (UserPromptSubmit), with the Artifact deny intact; ten PreToolUse at once run under a 3 GB `systemd-run --user --scope` limit, all exit and deny, and none is OOM-killed. The state builder fails unless the graph holds every synthetic memory, and the full boot check must cost at least 1.6 times a warm PreToolUse, so a state too light to matter fails loudly. Measured here at 5,000 memories: about 95 MB and 0.19 s (PreToolUse), 156 MB and 0.85 s (UserPromptSubmit), 181 MB with the full boot check.

## Unreleased: hooks within container memory

- **memory.** Every hook process re-ran the journal's boot check, parsing every record of every machine (on one machine 12,982 versions, 66 MB), and the journal reopened by reading every segment. Parallel subagents each paid it on every tool call and ran agent containers out of memory. The boot check now runs only when a journal file changed since the last full run; any append, restore or rollback runs it in full again. The journal reopens from the tails of its files. A PreToolUse measured 573 MB and 1.5 s before, 194 MB and 0.85 s after; the first hook after a journal change still pays one full check. Damage that keeps a file's size, time and inode is now found by `cortex-memory verify`, which reports the journal's integrity, or at that file's next append.
- **memory.** A thread record no longer grows with every note. Each note re-wrote the whole thread into the journal, so one long thread reached 485 versions and 181 MB, and every note made the next hook pay the full boot check. Past 30 entries (or 32 KB of them) the older entries fold into one carried entry that keeps the thread's status, next step, wait (with its start time), pin, deliverables and results, and outlines each folded entry in one line. Nothing is lost: the record names `cortex-memory thread show <name> --all`, which prints every entry ever written, read back from the journal. Existing long threads shrink at their next note; their old versions stay in the journal. An older Cortex reading a folded record derives the same fields except a wait's start time and folded results.
- **core.** At most four hooks run at once per install (`CKN_HOOK_SLOTS`). Past the cap, PostToolUse gives up after 1.5 s and is traced as skipped, so a memory file a tool wrote is swept at the next sweep instead; every other event, PreToolUse with its deny rules included, waits up to 4 s and runs.

## Unreleased: less context at session start and on each prompt

- **memory.** The session-start threads block lists only threads with an entry in the last 7 session days, plus pinned and done-proposed threads of any age. A session day is a date on which this machine captured dialogue, so days with no sessions are skipped and a week away changes nothing. Older threads stay open and are counted in one line that points at `cortex-memory thread list`. With fewer than 7 session days on record, or no readable dialogue store, every thread shows.
- **memory.** The per-prompt "possibly relevant" block needs a similarity of 0.25 (was 0.2), and the half-bar path that let a weak hit in on two matched terms is gone at prompt time. Explicit recall and write-time checks are unchanged. The bar was set by replaying 200 real prompts: `scripts/recall-replay.ts` reruns recent prompts under other settings, read-only, and reports what each would drop.
- **comms.** The compaction hint in agent and fresh modes asks for the next step of each thread worked on this session, not every open thread, so untouched threads age out of the session-start block.

## Unreleased: an update that changes the lockfile

- **core.** `cortex-update` installs a changed lockfile's dependencies in a staging folder, and that folder held only package.json and the lockfile. npm also runs package.json's own preinstall, the V1 check in `scripts/`, so the install failed and the update rolled back. The staging folder now gets `scripts/` as well, and the V1 check is told to stand down, since the updater is V2. An update from 2.0.0 runs 2.0.0's update code, so 2.1.0 keeps 2.0.0's lockfile byte for byte, and that update installs no dependencies.

## Unreleased: messages wake a session by themselves

- **comms.** A background listener hook (an async wake-wait on SessionStart and Stop) delivers new bus messages to the session and wakes it, replacing the Monitor watcher the model had to arm and re-arm. One listener runs per session: the slot is taken atomically, and a stale slot left by a reboot is recovered. Claude Code shows every hook wake as "Stop hook blocking error", so each wake starts with `WAKE_NOTE` ("Cortex message delivery: a normal wake, not an error ...") and the session does not report it as a failure.
- **memory.** The Stop rules check returns its reminder as additional context, not a block, so Claude Code no longer shows "Stop hook reported a problem".

## Unreleased: long prompts no longer time out the prompt hook

- **memory.** Recall ran a full scan of every memory's text for each word of a prompt, and the hook cannot interrupt that work, so a long prompt (a pasted page, a prompt after a compaction) could run the hook past its timeout and lose the whole recall block. A prompt's recall now uses at most its 16 rarest terms: those in its last 200 characters, where the question usually is, and the longest of the rest are counted, terms found in no memory are dropped, and the rarest are kept. A long prompt that asks why no longer loses the recall block either: the dialogue search behind it reads the same capped terms (it ORed every word of the prompt in one query, and a 13 KB prompt took 14 s), and the search itself stops at 32 distinct words. Constraints and the depth trigger still read the whole prompt. A short rare word in the middle of a very long prompt can be left out.
- **core.** The dispatcher writes a trace line when a hook starts, so a run the harness kills leaves a start with no end; `/cortex-status` reports such runs under "Hooks seen". The dispatcher's time budget stays the 5 s design budget when settings.json holds the installer's own 10 s; a timeout set there by hand, or one below 5 s, is followed instead, so raising it by hand now gives the modules the extra time. No install's default prompt time changes. The trace file's cap is 1 MiB, so it holds as many runs as before.

## Unreleased: the watcher's mesh daemon alert

- **comms.** The watcher said "mesh daemon not running" after one failed check, which could land in the few seconds a daemon under systemd takes to restart, and it quoted the last line of `daemon.log`, which the daemon under systemd never writes, so the line could be weeks old. Now the daemon is said to be down only after a second failed check about ten seconds later, and `daemon.log` is quoted only when written in the last ten minutes, with its age; otherwise the alert points to `journalctl --user -u cortex-mesh`.
## Unreleased: gateway and service updates keep their mode

- **core.** An update reran the plain user install on every account, so on a gateway or service account it linked every module and wrote Cortex hooks into an account that must have none. Each install now records its mode and options in `install.json` in the state dir (a gateway's domain, alias and port; a service's alias, port, peer, role and extra modules), and an update reruns that install. An account installed before this is recognised from its own files (a gateway from its node config and `gateway.json`; an account with hooks, or with nothing of a gateway or service, as a user's); a service account, or a gateway whose values cannot be read, is refused with the one command that records it, rather than guessed. The installer itself refuses the plain install on a gateway or service account (`--as-user` overrides), so even an older updater cannot do it. A record that cannot be read is refused, never read as a user install; the last good copy is kept beside it. An account with Cortex hooks beside a service-style or gateway node config is refused by both the updater and the installer as a conflict to repair by hand, never read as a user's.

## Fix: session start over the harness limit (30 Nov 2026)

- **core.** Claude Code shows a hook's context over 10,000 characters only as a 2,000-character preview, and Cortex allowed a session start of up to 16,000 bytes. A busy start (open claims, restored state after a compact, memories, threads) reached the session mostly unread. The start now stays under the limit: comms and memory each fill a fixed share, keeping their short lines and open threads whole and cutting long text with a note saying where the rest is. `/cortex-status` shows the last session start's size against the limit and warns when one was over it or had a part dropped.

## Docs: threads and projects (30 Nov 2026)

- **Docs.** `docs/agents/session-modes.md` explains how thread records relate to projects: `cortex-memory thread list --all`, the session-start line counting your threads in other projects, and that memory recall is not project-scoped (only thread records are).

## Fix: ready-compact and threads in another project (30 Nov 2026)

- **comms.** `ready-compact`, `recycle` and the session-start carryover now read your threads in every project. Before, they read only the project of the folder the session stood in, so a thread opened with `--project` was missed: ready-compact reported its claim as named by no open thread and refused to compact. Reported by an external user.

## Unreleased: documents guide

- **Docs.** `docs/agents/documents.md`: where an install's documents live (a doc home, recorded as a standing rule every session loads) and how an orchestrator brings agents' documents to the human. The README points to it.

## Fix: duplicate Cortex hooks (30 Nov 2026)

If your settings.json had each Cortex hook twice, the install this update runs removed the extra copies, and each hook event now runs Cortex once. Run `/cortex-status` to confirm: it warns when a duplicate is left. If you pulled this commit by hand, an update finds nothing to do and does not run the install: run `npx tsx bin/cortex-install.ts` from your checkout instead.

- **core.** A hook that runs Cortex's dispatcher (`bin/cortex-hook.ts <event>`, from any checkout) now counts as Cortex's own, with or without the `cortex:managed` marker. Before, a tool that rewrote settings.json without the marker key (likely a settings change made through Claude Code; not proven) left an unmarked copy, and every later install added Cortex's hook beside it. Install, update and uninstall now keep exactly one per event and leave every other hook as it was. `cortex-install` reports how many duplicates it removed, and `/cortex-status` warns about any it finds.

## Unreleased: recall usage and waste

- **memory.** Usage ranks by when a reply used a memory, not only how often: each use counts by its age (ACT-R base-level activation), so one use yesterday outranks ten uses months ago. Every showing and use is now kept as its own row (`use_events`), created on an existing database at open and backfilled once from the edges, with each edge's count spread evenly between its first and last time.
- **memory.** A memory shown at least five times that replies rarely use ranks a little lower: a new `waste` signal, the unused share of its last 20 showings, weighted 0.1 and unvalidated like the other weights. Standing (pinned), protected, rule and thread memories are exempt.
- **memory.** One recent use now moves a memory's score more than before: about 0.39 x 0.2 for a use yesterday, against about 0.03 under the old count bonus. That is still well under what a good similarity match adds.
- **memory.** Rows the one-time backfill spread are marked `backfill` in a new `source` column (`observed` otherwise, added at open to a table made without it). Usage reads both; waste reads observed rows only, because spread times can put a use before the showing it graded.
- **memory.** A showing no Stop has graded yet is pending, not unused: waste leaves it out of both the count and the share, and the five-showing floor counts graded showings only. Each Stop records when it graded its session, in a new `graded_sessions` table created at open.
- **memory.** Waste counts showings from before the upgrade, more than a day old, as graded.

## Unreleased: recall wiring

- **memory.** Session start ranks memories by how often a reply used them, as prompt recall does. It used to count every showing as a use, so whatever it showed once kept coming back.
- **memory.** A memory cools from the last time it was shown, not the last time a reply quoted it, in prompt recall and at session start. One shown often and never quoted is no longer as cold as one never shown.
- **memory.** What session start shows is graded at every reply of the session, since the start block stays in context, and each memory is credited once per session. The record of it is removed at session end, or at a later session start once it is two days old.
- **memory.** A memory a session wrote in the last 30 days does not decay. The exemption existed but nothing fed it.

## Unreleased: recall report

- **memory.** `cortex-memory recall-report [--since 7d|12h|<ISO time>] [--top N] [--json]` reads recall.jsonl (and its rotation) and the `surfaced_in` and `used_in` edges, read-only, and prints shown, used and used/shown per surface over the window, the overall rate, and the top N memories shown at least 5 times at prompts and never used. Session start now logs what it showed to recall.jsonl (`event: start`), so its row has shown, used and a rate like the prompt row; a use that either could have graded counts to the prompt. Ask is reported as shown but not graded. The rate is a lower bound, because a use counts only when the reply names or quotes the memory.

## Unreleased: rollout fixes

- **comms.** SessionStart reads thread records from memory's per-member index file instead of spawning the memory CLI, so a cold start no longer reports "thread list failed". No index means no threads.
- **comms.** SessionStart lists at most the 10 newest open claims, counts claims older than 7 days instead of listing them, says how many were left out, and asks for `cortex-role done <id>` on finished ones.
- **comms.** `cortex-role delete <role> --archive` (and `leave` or `move` with `--archive` when they empty the role) writes the unhandled queue to a file in the comms data dir's `archive/` and sends no notices. The output names the file.
- **comms.** A role kept empty on a node (`leave --keep`) never takes a bare send meant for the same role with members on another node.
- **Launcher.** `bin/cortex-session.sh` takes `--prompt <text>`, `--cwd <dir>`, and passes everything after `--` to claude.
- **Launcher.** The recycle flag is per member (`ckn/recycle.<member>`, handed to claude as `CKN_RECYCLE_FLAG`), so two sessions in one container never restart each other.

## Lock-safe writes, mesh health and telegram routing (28 Nov 2026)

Nothing to do after updating. The mesh daemon no longer stops on a busy database, `cortex-mesh health` reports a node's soak evidence, and routed Telegram messages say whose they are.

- **comms.** The mesh daemon no longer exits when its log is busy. Every SQLite write transaction (mesh log, memory, private-mind) is now immediate, so it waits out another writer for busy_timeout instead of failing at once; a frame that still meets a busy log waits, in order, and is taken again once the lock clears. The gateway store gets the same 5 s busy_timeout as the others.
- **comms.** `cortex-mesh health [--since 24h|7d|<ISO time>]` reports, for this node and read-only: the Cortex commit and branch, daemon exits and restarts from the systemd journal, lock errors in the journal and in Cortex's logs, the links, and a final `health: ok` or `health: attention (...)`. See INSTALL.md, "Checking a node".
- **core.** `/cortex-update` follows the current branch's upstream, and falls back to `origin/<branch>` when none is set. An install that tracks `origin/main` behaves exactly as before.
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
