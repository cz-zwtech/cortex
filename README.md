# Cortex

> **Coming from Cortex V1?** This repository is now V2, a rewrite. Do not restart V1 from this checkout. Read [ATTENTION.md](ATTENTION.md), then follow [docs/migrating-from-v1.md](docs/migrating-from-v1.md). V1 stays available as the tag `v1-final`.

Cortex is a modular layer for Claude Code. A small core plugs into Claude Code's hooks once, and modules add what you install: persistent memory, messaging between sessions and machines, one mind across your own machines, a gateway to other organisations, and operator notifications.

## What it does

- **Core.**
  - **Hooks.** Registers one hook per Claude Code lifecycle event. Modules subscribe in-process, so installing or removing a module leaves `settings.json` unchanged.
  - **Modules.** Discovers modules, resolves their dependencies (an install is refused when a hard dependency is missing) and checks version compatibility.
  - **Commands.** Installs their slash commands and CLIs.
  - **Status line and updates.** A small status line segment that installed modules extend with their own parts, and in-place updates that modules hook into.
  - **Install and status.** Install, uninstall, status, backup and an isolated test runner.
- **memory.**
  - **Storage.** Memories live in a graph store, with recall that ranks by relevance, usage, links and recency, and decay over time. A journal is the source of truth; the graph is derived from it.
  - **Capture.** Memory files written during sessions are swept into the store.
  - **Standing rules.** Rules can be checked against what a session writes.
- **comms.** Messaging, on one machine and across machines.
  - **Role mailboxes.** Messages go to roles, never to session ids, and a session joins a role under a member name. A watcher delivers messages as they arrive; work messages carry claims, so two members never act on the same one.
  - **Local-only by default.** On one machine, messages go through a local log, with no daemon, no open port and no outbound link.
  - **The mesh, when you connect.** Connecting is a setting, not an install: `cortex-mesh listen on` lets other nodes dial in, `cortex-mesh peers add <host:port>` dials one. Nodes stream the log over one WebSocket link per pair, with link-state routing across hops and files sent through a secret scan.
  - **Health.** `cortex-mesh health` reports whether a node has been stable: daemon exits and restarts, lock errors and links, ending in `health: ok` or the reasons it needs attention. Useful after an update, or before trusting a node with long-running agents.
- **private-mind.** One mind across your own machines: what you learn on one is recallable on the others. Knowledge syncs through a central node you choose; working detail stays on the machine that wrote it and travels only as a pointer; nothing passes a gateway. Off until enabled per node; a machine with no long-running service syncs from its session hooks.
- **gateway.** The only path between your Cortex and another organisation's.
  - **Links.** Mutual TLS between gateways, pinned by key.
  - **Exposure.** Only the roles you expose are reachable, and peer messages are data, never commands.
  - **Return paths, mailbox, secrets.** Replies come back by standing return paths; a mailbox holds messages for home nodes; a secret scan holds outbound messages for review.
  - **Audit.** Every crossing is written to a hash-chained audit log.
- **telegram.** Operator notifications through Telegram bots you configure (there is no built-in bot): store-first delivery, fallback clocks, inbound messages from operators only, several bots by config. Secrets come from environment variables or OpenBao.

## Modules

Which do you need? On one machine, comms and memory. Add private-mind to carry what you learn between your own machines, gateway to reach another team's Cortex across domains, and telegram for operator notifications.

| Module | Requires | Optional | Runs |
| --- | --- | --- | --- |
| comms | | | in sessions |
| memory | | comms | in sessions |
| gateway | comms | | in sessions |
| private-mind | memory, comms | | host only (its session sync runs in sessions) |
| telegram | | comms | host only |

Host-only modules start in the long-running Cortex host (`cortex-host.service`, see [INSTALL.md](INSTALL.md)); status lists them as host only.

Run these from the checkout:

- **Install.** `npx tsx bin/cortex-install.ts` links every module in the checkout's `modules/` into `~/.config/ckn/modules/` and installs their commands. A user install has no flag to pick modules: `--with` applies only to `--service` installs (comms plus the modules named), and `--gateway` installs comms and gateway only. See [INSTALL.md](INSTALL.md).
- **See what you have.** `npx tsx bin/cortex-setup.ts module list` shows every module and its state (installed, removed by you, not installed); `/cortex-status` shows what is running.
- **Remove one.** `npx tsx bin/cortex-setup.ts module remove telegram` takes it out, with its commands, CLIs and status line part, and installs and updates leave it out from then on. It refuses while another installed module requires it. The choice is kept in `~/.config/ckn/modules.json`, which an uninstall leaves, so a reinstall keeps it. A module that runs in the Cortex host stops when you restart `cortex-host.service`; for comms, stop the mesh daemon with `cortex-mesh stop`.
- **Add one.** `npx tsx bin/cortex-setup.ts module add telegram` brings it in or back. It refuses while a module it requires is not installed.
- **A module of your own** is a directory you place in `~/.config/ckn/modules/`; the install never overwrites it, and you remove it yourself (`rm -r`).
- **Its data stays.** A module's files stay under `~/.config/ckn/data/<module>` (comms keeps its log in `data/mesh`), and memory's tables stay in `~/.config/ckn/cortex.sqlite`. Memory is the only shipped module with tables there. To delete the data, back up first with `npx tsx bin/cortex-backup.ts now` (it saves your memory files, `cortex.sqlite` and `data/memory`, not other modules' data), then delete the directory.
- **Dependencies.** An install is refused when a module it would install requires one that is neither installed nor being installed. A missing optional module only turns a feature off. `module remove` refuses to take out a module another one requires; if a link is deleted by hand instead, the dependent stays installed but blocked, shown in status as `requires "comms", which is not installed`, until the dependency is back.

## Session modes

By default a Cortex session is **interactive**: you work in it, and it keeps its context until you compact or clear it. Nothing about that changes unless you set a mode.

Session modes are for long-running agent sessions that take work from other sessions over comms:

- **Agent mode, with an orchestrator.** Set `mode agent` and name an orchestrator role (another session, often the one you talk to). When the agent reaches a natural point to compact, it checks that nothing would be lost and tells the orchestrator it is ready (`cortex-role ready-compact`). You then run `/compact` in the agent's terminal. Until you do, the agent answers new events in one line and starts nothing new; after 30 minutes it carries on.
- **Context keep or fresh.** `keep` (the default) keeps the context between tasks. `fresh` lets the agent end its session at a completion boundary (`cortex-role recycle`); the launcher, `bin/cortex-session.sh`, starts a fresh one in its place.
- **Thread records.** Each item a session has in flight is a thread record in memory (`cortex-memory thread ...`): its status, next step and who it waits on. A compact keeps them and a fresh session starts from them, so nothing in flight is lost.

The readiness check passes only when every open thread's next step was written in this turn, nothing read on the bus is left unanswered, and the work is committed and pushed.

```
agent                                orchestrator              you
-----                                ------------              ---
finishes a step, writes its threads
ready-compact  ------------------->  "agent is ready to
                                      compact (tmux pane)" -->  attach to the pane
(holds: one-line answers only)                                  type /compact
compact lands; open threads reload;
carries on
```

For the recipe, your agent reads [docs/agents/session-modes.md](docs/agents/session-modes.md).

**Where documents go.** Cortex does not choose a folder for what agents write. Pick a doc home and record it as a standing rule, so every session knows it; with an orchestrator, give it the job of bringing agents' documents to you. Your agent reads [docs/agents/documents.md](docs/agents/documents.md) for the recipe.

## Requirements

- Node.js 20.11 or later, and git. `npm ci` builds better-sqlite3, which ships prebuilt binaries for common platforms; elsewhere it needs Python 3, make and a C++ compiler.
- Claude Code.
- Linux, macOS or WSL. Services use systemd user units on Linux.
- `jq`, for the status line.
- Docker, only for the container simulations under `test/sim` and `examples/gateway-e2e`.

## Install

See [INSTALL.md](INSTALL.md). For one user on one machine:

```bash
git clone https://github.com/cz-zwtech/cortex.git ~/cortex && cd ~/cortex && npm ci
npx tsx bin/cortex-install.ts
```

If another account on the machine already runs Cortex, the install asks for a shared checkout that every account can run (see INSTALL.md); add `--single-user` if yours is to be separate.

Moving from Cortex V1? Follow [docs/migrating-from-v1.md](docs/migrating-from-v1.md). It links to what changes and to the V1 purge checklist.

The node starts local-only. Connect it to your other machines with `cortex-mesh` when you want to.
To connect, a node that dials needs TCP to the listening node's mesh port (3021 by default) over a private network: the mesh accepts connections from private addresses only. A machine that can only dial out (a laptop, WSL) adds the other as a peer; nothing needs to reach it.

## Writing a module

See [docs/module-author-guide.md](docs/module-author-guide.md), and `examples/hello-world` for a minimal module.

## Tests

```bash
npm test                 # every suite, each in an isolated sandbox
bash test/sim/<name>.sh  # container simulations of multi-node and multi-user setups
```

Tests never touch your real Claude Code config or memory: under test, every path that would reach them is refused.

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). Copyright 2026 ZW-Tech LLC.
