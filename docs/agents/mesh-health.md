# Checking a node's health (for agents)

## When to use this

- After updating Cortex on a node, to confirm nothing broke.
- When the human asks whether a node is stable, or why messages from another machine stopped arriving.
- Before trusting a node with long-running agent sessions.

`cortex-mesh health` is read-only. It changes nothing, so you can run it without asking.

## Ask the human first

Nothing is needed for a run on this node. Ask only:
- which other machines to check, if they want more than this one. Each node reports only on itself, so run the command on each;
- the time window, if "since the update" means something other than the last 24 hours.

## Prerequisites

- Cortex is installed on the node. `cortex-mesh` is on PATH after an install; otherwise run `npx tsx bin/cortex-mesh.ts` from the checkout.
- The daemon and restart counts come from the systemd user journal. A node without systemd (or without the `cortex-mesh` user unit) shows `journal: unavailable (...)`. That is expected there, not a fault.

## Steps

1. Run it for the window you need:

   ```bash
   cortex-mesh health                 # the last 24 hours
   cortex-mesh health --since 7d      # relative: m, h or d
   cortex-mesh health --since 2026-11-28T12:00:00Z
   ```

2. Read the output line by line. A healthy node looks like this:

   ```
   since:   2026-11-27T20:42:45.215Z
   cortex:  ac48deb Lock-safe SQLite writes, mesh health, telegram routing and session-mode docs
   branch:  main, tracking origin/main
   daemon:  running
   journal: 0 "Main process exited"
            0 restart(s)
            0 lock error(s)
   logs:
     0 lock error(s)  <state dir>/data/mesh/daemon.log
   links:   2 live: <node>, <node>; 0 down
   health: ok
   ```

   | Line | What it tells you |
   | --- | --- |
   | `cortex`, `branch` | the commit the node runs and what it updates from. Confirm an update landed here. |
   | `daemon` | whether the mesh daemon runs. `(local-only: none expected)` means the node has no peers and does not listen, so no daemon is normal. |
   | `journal` | daemon crashes (`Main process exited`), restarts, and lock errors that systemd recorded in the window, each with its time |
   | `logs` | lock errors found in each Cortex log file. Files with no timestamps are counted whole. |
   | `links` | the peers this node is linked to now, live and down |
   | `health` | `ok`, or `attention (...)` naming each reason |

## Verify

Report the `health:` line and any non-zero count, quoting the output. If the human asked about several nodes, give one line per node.

## Failure cases

| `health: attention (...)` reason | What it means | What to do |
| --- | --- | --- |
| `daemon not running` | the node should be linked, but no daemon is up | `cortex-mesh start`, then `cortex-mesh status`. If it stops again, read `journalctl --user -u cortex-mesh -n 50` and quote the error. |
| `N exit(s)`, `N restart(s)` | the daemon ended and systemd restarted it | look at the journal around the listed times, and quote the error that came before each exit |
| `N lock error(s) in the journal` or `in logs` | a write met a busy SQLite database | with no exit at the same time, the daemon survived it, and the frame was retried. Mention it, but it is not a crash. Together with an exit, it is a crash: report the error text. |
| `N link(s) down` | a configured peer is not linked | `cortex-mesh status` shows each peer's last error. Check that this machine can reach the peer's address and port (3021 by default) on a private network. |
| `journal: unavailable (...)` | no systemd journal for the user unit | not a failure. The log and link lines still apply. |

## Worked example

The human says: "I updated both machines. Are they fine?"

1. On this machine, run `cortex-mesh health --since 2h`. It reports `health: ok`, with `cortex: <new commit>`.
2. Ask the human to run the same command on the other machine, or run it there yourself if you have a session on it.
3. Reply: "Both nodes run `<commit>` and report `health: ok` for the last 2 hours: no exits, no restarts, no lock errors, links live."
