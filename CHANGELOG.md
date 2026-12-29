# Changelog

The main changes in each release of Cortex, newest first. For the full detail of each change, see [docs/CHANGES-DETAIL.md](docs/CHANGES-DETAIL.md).

## 2.1.1 (29 Dec 2026)

### Changed

- **The public gate checks for people's names.** `cortex-public-check` reads a list of names (`.public-people`: plain names, any case, whole words) beside its patterns, and fails when either list is missing, so a tree whose names were not checked never passes.
- Neutral wording in comments, test fixtures and samples; documentation addresses in examples. The lab compose file is no longer in the public tree.

## 2.1.0 (29 Dec 2026)

Changes since the last release to main (30 Nov 2026).

### Added

- `cortex-memory recall-report`: a read-only report of how often shown memories are used.
- `cortex-role delete --archive`: saves a role's unhandled messages to a file when the role is deleted.
- A guide to where an install's documents live, and how an orchestrator brings agents' documents to the human.
- **Messages wake a session by themselves.** A background hook delivers new messages to the session, so there is no watcher to arm, and each wake says it is a delivery, not an error.
- **A strict secret scan for publishing.** `scanForSecrets(text, { strict: true, path })` finds credentials by name and shape, with no allow list, for gates where a miss costs more than a false alarm. It also finds addresses in private networks, and stays fast on any input.

### Changed

- **Lighter hooks.** Hooks run as prebuilt JavaScript and no longer reread the whole memory journal on every call, so each one uses much less memory and time. At most four run at once, so agent containers no longer run out of memory under parallel subagents.
- **Less context at session start and on each prompt.** Session start lists only recently active threads, plus pinned ones. Prompt recall needs a closer match before it adds a memory.
- **Recall learns from use.** Memories rank by how recently a reply used them. A memory that is shown often and rarely used ranks a little lower.
- **Long thread records stay small.** Older entries fold into one summary entry, and `cortex-memory thread show <name> --all` still prints every entry.
- **Updates keep their install mode.** An update on a gateway or service account reruns that kind of install, never a plain user install.
- **Session start** lists the newest open claims and asks you to close finished ones.
- **Launcher.** `cortex-session.sh` takes a prompt, a working folder and extra options for Claude Code. Two sessions in one container can no longer restart each other.

### Fixed

- An update that changes dependencies no longer fails at install and rolls back.
- Long prompts no longer make the prompt hook time out and lose its recall block.
- The watcher no longer reports the mesh daemon as down during a short restart, or quotes an old log line.
- A role kept empty on one machine no longer takes messages meant for the same role on another machine.
