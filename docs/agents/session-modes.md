# Session modes: agent mode, compact and recycle hand-offs, thread records, the launcher

Audience: an agent. See [README.md](README.md) for the conventions (`$CORTEX`, how to run `cortex-memory`).

## When to use it

- A session should run for a long time as an agent that takes work from the bus, and a human or an
  orchestrator role decides when its context is compacted.
- A session should start fresh at each completion boundary instead of keeping a growing context.
- A session carries work across a compact, a restart or a fresh start, and must not lose it.

Defaults change nothing: mode `interactive`, context `keep`, no orchestrator. Only a session given
other settings behaves differently.

| Setting | Values (default first) | Effect |
| --- | --- | --- |
| `mode` | `interactive`, `agent` | `agent`: the session tells its orchestrator when it is ready to compact (`ready-compact`); the human runs `/compact` |
| `context` | `keep`, `fresh` | `fresh`: the session may end itself at a completion boundary (`recycle`) so the launcher starts a new one |
| `orchestrator` | none, a role | the role that receives "ready to compact" and relays it to the human |

## Ask the human first

1. Which role this session works in, and its member name if it has one (for example `builder`, `builder-1`).
2. Which role is the orchestrator (for example `lead`). It must be reachable from this node.
3. `keep` or `fresh`: does the work need the session's context between tasks, or can each task start from the records?
4. For a launched session: the working directory, and whether it should run under systemd and tmux.

## Prerequisites

- Cortex installed with the comms and memory modules (`/cortex-status` lists both).
- The session is a member of a role: `cortex-role whoami` names it, or the launcher sets `CKN_ROLE`.
- The orchestrator role exists: `cortex-role list`.
- For `recycle`: the session runs under `bin/cortex-session.sh` (otherwise it just ends).
- For the launcher under systemd: tmux, and a tmux whose `new-session` and `new-window` take `-e` (checked with tmux 3.4).

## Steps

### 1. Set the session's mode

```bash
cortex-role session
cortex-role session mode agent
cortex-role session orchestrator lead
cortex-role session context fresh        # only if the human chose fresh
```

Expected output, one line per call:

```
builder-1: mode interactive, context keep, orchestrator none
builder-1: mode agent, context keep, orchestrator none
builder-1: mode agent, context keep, orchestrator lead
```

`orchestrator none` clears it. The settings are kept per member (in the comms data dir,
`session/<member>.json`), so they survive a resume, a compact and a recycle. A later start whose
environment sets `CKN_MODE`, `CKN_CONTEXT` or `CKN_ORCHESTRATOR` overwrites that setting; an unset
variable leaves the stored one alone. A compact or `/clear` never reseeds from the environment.

From the next session start, the start context carries a line like:

```
Cortex session: mode agent, context keep, orchestrator lead. At a natural compact point, with no background subagent running, run <cli> ready-compact --no-background; the human compacts. Write the next step of each thread you worked on this session as your last action, then run it; a thread carrying a claim names the claim id in next_step or links.
```

### 2. Keep a thread record for each item in flight

Run these from the project's directory: a thread belongs to the project of the cwd unless you pass
`--project <scope>` (the scope is the directory path with every non-alphanumeric character replaced
by `-`).

```bash
cortex-memory thread open add-login --next "write the form handler"
cortex-memory thread note add-login --waiting-on lead-1 --topic "which auth provider"
cortex-memory thread note add-login --status in-progress --next "wire the provider" --deliverable src/login.ts
cortex-memory thread propose-done add-login --result "login form merged" --deliverable src/login.ts
cortex-memory thread confirm add-login
cortex-memory thread list            # this project's open threads; --all every project, --done done ones, --json
```

Expected output of each write is the thread's current state:

```
thread add-login (<project>): in-progress; next: write the form handler
thread add-login (<project>): waiting on lead-1 about "which auth provider"; next: write the form handler
```

Rules the CLI enforces:
- Names are letters, digits, dot, dash and underscore. `--status` is `in-progress`, `waiting`,
  `blocked` or `parked`; `done-proposed` comes only from `propose-done`, `done` only from `confirm`.
- `--waiting-on <member>` needs `--topic`, and sets status `waiting`.
- A subagent writing for the session adds `--via-subagent`; it may propose done, never confirm.
- Only the owner confirms. Records are append-only and pass the secret gate.
- `--pin` on `open` marks a thread that needs this session's context: `recycle` refuses while a
  pinned thread is `in-progress`.

The member is the one this session is bound to, else `CKN_MEMBER`.

**Threads and projects.** A thread record belongs to one project; memories do not.

- `cortex-memory thread list` shows this project's open threads only. `cortex-memory thread list --all`
  shows yours in every project, each with its project.
- At session start, the open-threads block lists this project's recent threads: those with an entry in
  the last 7 session days, plus pinned and done-proposed threads of any age. A session day is a date on
  which this machine captured dialogue; dates with no sessions are skipped, so a week away changes
  nothing. With fewer than 7 session days on record, every open thread shows. Older threads stay open
  and are counted in one line: `(3 older open threads, no activity in the last 7 session days: ...)`;
  `cortex-memory thread list` shows them. Threads in other projects are counted too:
  `(2 more in other projects: cortex-memory thread list --all)`. Those threads are still yours: read
  them before you act on one. `note`, `propose-done` and `confirm` find a
  thread by name in any project; pass `--project <scope>` only when the name exists in more than one
  project (the refusal tells you).
- `ready-compact`, `recycle` and the session-start carryover read your threads in every project.
- Memory recall is not project-scoped: a memory from another project ranks lower, but it can still
  be recalled. Only thread records are kept to their project (recall shows another project's threads
  only with `cortex-memory recall <words> --all`), so one client's work in flight does not appear in
  another client's session.

### 3a. Agent mode: hand off for a compact

At a natural point (nothing mid-step, no background subagent running):

1. Write the next step of each thread you worked on this session as your last action: `cortex-memory thread note <name> --next "..."`.
   A thread carrying a claim names the claim id in `--next`.
2. Answer or `cortex-role ack <id>` every message you read; commit and push your work.
3. Run:

```bash
cortex-role ready-compact --no-background
```

`--no-background` is your statement that no background subagent is running; the CLI cannot see them.

The readiness check passes only when:
- every open thread you own, in every project (also those opened with `--project`), has a valid status
  and a `next_step` written in this turn (since your last prompt, and at most 15 minutes ago); a waiting
  thread names its member, topic and since
- no message read in the last 24 hours is left unanswered (not replied to, not acked, or work neither
  claimed nor answered), and every claim you hold is named by an open thread
- no uncommitted change to a tracked file and no unpushed commit, in the cwd's repo and in every repo
  holding a deliverable of an open thread (a relative deliverable path is read from the cwd, so give a
  thread in another project absolute paths)

Expected output on success:

```
sent node-a.7 to lead. Compact pending: answer any new event with one line and start no new work until it lands.
```

**What the orchestrator receives**, as a work message to its role:

```
builder/builder-1 [work: claim before acting] (id node-a.7):
  builder-1 on node-a is ready to compact (tmux agents:0.0)
```

The node is `CKN_MACHINE` or the host name; the tmux target (`session:window.pane`) appears when the
session runs in tmux. The orchestrator relays it to the human and replies (or acks) so it is answered.

**The hold.** Until the compact lands or 30 minutes pass, each prompt and message delivery carries:

```
Cortex comms: compact pending (ready sent to lead at 14:05Z): answer any new event with one line, start no new work.
```

Answer events with one line and start nothing new. The human attaches to the pane, checks it shows
the idle prompt, and types a bare `/compact`: a PreCompact hook gives the summary the keep-list of
your open threads. The compact's SessionStart ends the hold and lists your open threads, open claims
and replies beside waiting threads; the listener restarts by itself (a session still on the Monitor
watcher re-arms it). If no
compact comes in 30 minutes, the session hears, once:

```
Cortex comms: no compact came within 30 minutes of your ready message at 14:05Z; the hold is over. Carry on, and run ready-compact again at your next natural point.
```

### 3b. Context fresh: recycle at a completion boundary

Do steps 1 and 2 of 3a, then:

```bash
cortex-role recycle --no-background --reason "add-login done"
```

It runs the same readiness check (plus the pinned rule), stands the watcher down, writes the recycle
flag (`$XDG_STATE_HOME/ckn/recycle`, else `~/.local/state/ckn/recycle`, holding `member=` and
`reason=` lines) and sends SIGTERM to the nearest `claude` process above it:

```
recycling builder-1: flag at /home/you/.local/state/ckn/recycle; ending claude (pid 4242) for a fresh start
```

The turn ends mid-call by design. The launcher sees the flag and starts a fresh `claude`, which does
not resume the old transcript; it starts from your thread records, claims and the bus.

### 3c. Compactions Claude Code starts by itself

Claude Code can compact a session without anyone typing `/compact`, in two ways. Both show in the
transcript as trigger `auto`, so the trigger alone does not tell them apart.

| | Size compaction | Idle compaction |
| --- | --- | --- |
| When | the context nears the auto-compact window | the session is idle. Seen once, 56 minutes after the last turn, with the screen line "Compacted while idle, before the prompt cache expired". Claude Code's setting text also describes a case after the prompt cache has expired |
| Setting | `modelSettings.<model>.autoCompactWindow` (tokens, at least 100000, or `"auto"`), or the top-level `autoCompactWindow`, or `CLAUDE_CODE_AUTO_COMPACT_WINDOW` | `"idleCompaction": false` in `settings.json` turns it off |
| Default | on, at the window tuned for the model | on: present in 2.1.332, the oldest build checked, and seen on one machine with nothing set |
| Speed | fast when a background summary was prepared ahead (four of five seen took under 50 ms), otherwise a normal compaction | seen once: 61 s, not marked precomputed |
| Sizes seen (examples only) | about 367k and 567k tokens (the windows set then are not known) | 228k tokens, with a 600k window |

The setting names, the environment variable and the quoted setting text were read from the setting
descriptions built into Claude Code 2.1.345.

Claude Code prepares a background summary as the context grows toward the window, so that a
compaction finds it ready. Its setting text says that summary can also compact the conversation once
the prompt cache has expired, unless `idleCompaction` is false. The one idle compaction seen was not
marked as using a prepared summary, so how idle compaction picks its moment is not fully known.

**What Cortex does at either one.** It does the same as at a `/compact`:

- **PreCompact.** The memory module gives the summary the keep-list of this member's open threads.
  - Tested for size compaction (2.1.345): PreCompact ran before each compaction.
  - Not tested: whether a summary that was prepared before PreCompact ran still takes in the keep-list.
- **SessionStart (source `compact`).**
  - The start context reloads rules, open threads, open claims, and replies beside waiting threads.
  - A ready-compact hold ends.

**What can be lost.**
- Work in flight that no thread records, such as a step half done, or a reason not yet written to a
  thread's next step, survives only as well as the summary keeps it.
- In agent mode, `ready-compact` makes the session write every next step first. A compaction Claude Code
  starts by itself skips that step. So keep `next_step` current as you work, not only before a
  planned compact.

**Agent mode and the hold.**
- If the session sent `ready-compact` and Claude Code compacts it first, that compaction ends the hold
  like any compact.
- The human's `/compact` that follows is then a second compaction, which loses nothing but does no
  good; the orchestrator can skip it.
- A compaction nobody asked for sends no message to the orchestrator.

**The listener.**
- The background listener (`wake-wait`) waits while the session is idle, so idle compaction can now
  happen in a Cortex session. The 30-minute Monitor watcher used to wake the session before the cache
  expired.
- Tested with size compaction (2.1.345, two compactions in one turn):
  - The listener from before a compaction ended.
  - Each compaction's SessionStart started a new one, and one listener per member held the slot.
  - Nothing was logged as a failure.
  - An hour later, with no new turn, a message woke the session, which answered it. Its next Stop
    started a fresh listener.
- Not tested:
  - The same with an idle compaction. A test session with a 100k window sat idle for 81 minutes and
    did not compact; why is not known.
  - A message that arrives during the compaction itself. If the old listener had already taken it
    and was then ended before the wake reached the session, the message would show only at the next
    session start or `cortex-role inbox`.

**The setting to change.** To keep a long-running agent session from compacting while idle, add
`"idleCompaction": false` to the account's `~/.claude/settings.json`. Size compaction stays on; set
`autoCompactWindow` to choose where it happens.

### 4. Launch a long-running session: bin/cortex-session.sh

```
usage: cortex-session.sh [--mode interactive|agent] [--context keep|fresh] [--orchestrator <role>] [dir]
```

- Each flag defaults to `CKN_MODE`, `CKN_CONTEXT` and `CKN_ORCHESTRATOR`, then to `interactive` and
  `keep`; the result is exported to `claude`, whose session start writes it to the member's settings.
- `CKN_ROLE` (default `agent`) names the role in the start prompt, and comms joins it at session
  start; `CKN_MEMBER` sets the member name; `CKN_ROLE_CREATE=1` creates the role if it is missing.
- In `dir` (default `$HOME`) it runs `claude --continue` when the directory has a transcript, a fresh
  `claude` otherwise. The start prompts tell the agent to arm its watcher and read its inbox.
- A stale recycle flag is removed at start. While a session exits leaving the flag, a fresh `claude`
  starts, but not twice within 60 seconds. When the loop ends it runs `exec bash -l`, so a tmux pane
  stays open.

### 5. Run it under systemd and tmux

A systemd user unit, `~/.config/systemd/user/cortex-builder.service`:

```ini
[Unit]
Description=Cortex agent session (builder)

[Service]
Type=forking
Environment=PATH=%h/.local/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=/usr/bin/tmux -L builder new-session -d -s agents \
  -e CKN_ROLE=builder -e CKN_MEMBER=builder-1 \
  %h/cortex/bin/cortex-session.sh --mode agent --context keep --orchestrator lead %h/work/app
ExecStop=/usr/bin/tmux -L builder kill-server

[Install]
WantedBy=default.target
```

```bash
systemctl --user daemon-reload && systemctl --user enable --now cortex-builder
tmux -L builder attach -t agents      # the human attaches here to type /compact
```

The launcher flags carry the mode settings and `-e` carries the role, so they reach `claude` however
the tmux server was started. `-L builder` gives the unit its own tmux server.

**Two windows in one tmux: the environment does not follow.** A window opened with
`tmux new-window` (or a session with `tmux new-session` on a server that already runs) inherits the
tmux server's environment, not the systemd unit's `Environment=` and not the shell you typed it in.
`CKN_*` set there never reach it. Either pass them:

```bash
tmux -L builder new-window -t agents \
  -e CKN_ROLE=reviewer -e CKN_MODE=agent -e CKN_CONTEXT=keep -e CKN_ORCHESTRATOR=lead \
  "$CORTEX/bin/cortex-session.sh" ~/work/app
```

or give the launcher its flags (`--mode agent --orchestrator lead`), or, in a session already
running there, join its role and run `cortex-role session mode agent` and
`cortex-role session orchestrator lead` once. That setting is stored for the member and kept from
then on.

## Verify

- `cortex-role session` prints the settings you set.
- The next session start shows the `Cortex session: mode agent, ...` line and, with open threads, a
  `## Cortex: your open threads (<member>, project <scope>)` block.
- `cortex-memory thread list` shows each item in flight with its next step.
- After `ready-compact`, the orchestrator's `cortex-role inbox` shows the ready message.

## Failure cases

| What the CLI prints | Cause | Fix |
| --- | --- | --- |
| `ready-compact is for agent mode; builder-1 is in interactive mode (cortex-role session mode agent)` | mode is interactive | set mode agent |
| `no orchestrator to tell: cortex-role session orchestrator <role>` | no orchestrator set | set one |
| `the ready message did not go: <outcome>` | the send failed (no such role, bus down) | check `cortex-role list`, then run it again |
| `already sent to lead at 2026-11-27 14:05Z; the compact is pending` | a hold stands | wait for the compact, or for the hold to time out |
| `not ready to compact; nothing was sent:` followed by `  - ` gap lines | the readiness check failed | fix each gap, then run it again |
| `  - no background subagent may be running: once none is, say so with --no-background` | flag left off | wait for background subagents, then pass `--no-background` |
| `  - thread add-login: next_step not written this turn (written 2026-11-27 13:40Z, needs 2026-11-27 13:50Z or later)` | stale next step | `thread note add-login --next "..."` |
| `  - thread add-login: waiting with no topic` | incomplete wait | note it with `--waiting-on` and `--topic` |
| `  - message node-a.8 from lead/lead-1: work read, neither claimed nor answered` | owed on the bus | claim it, reply, or `cortex-role ack node-a.8` |
| `  - message node-a.9 from lead/lead-1: read, not replied to (cortex-role ack <id> if it needs no reply)` | a direct message not answered | reply, or ack it |
| `  - message node-a.10 from lead/lead-1: an answer is expected (...)` | an ask that needs your answer | answer it |
| `  - claim node-a.5 from lead/lead-1: no open thread names it` | a claim with no record | open or note a thread naming `node-a.5` |
| `  - repo /home/you/work/app: uncommitted changes to 1 tracked file(s)` / `1 commit(s) not pushed to origin/main` / `the branch has no upstream, so its work is not pushed` | work not saved upstream | commit and push |
| `  - thread records unreadable: cortex-memory thread list failed: ...` | memory module not running | check `/cortex-status` |
| `recycle is for context fresh; builder-1 keeps its context (cortex-role session context fresh)` | context keep | set context fresh, or use ready-compact |
| `not recycling; nothing was changed:` with `  - thread add-login is pinned and in progress: it needs this session's context` | a pinned thread | finish or park it first |
| `no claude process above this command, so there is nothing to end; nothing was changed` | not run from inside a claude session | run it from the session |
| `cortex-session: recycle asked again within 60 s of the last fresh start; not starting another session` | a recycle loop | read the fresh session's start; fix what makes it recycle at once |
| `cortex-session: --mode must be interactive or agent, not x` (also `--context`, `unknown option`, `needs a value`) | a bad launcher flag | fix the flag |
| `Cortex session: ignored CKN_MODE: mode is interactive or agent, not "x".` | a bad variable at session start | fix the variable; the stored value stands |
| `CKN_ROLE=builder: no such role here; CKN_ROLE_CREATE=1 creates it` | the role does not exist | create it, or set `CKN_ROLE_CREATE=1` |
| `cortex-memory thread: a waiting thread names who it waits on: add --waiting-on <member> --topic "<text>"` | `--status waiting` alone | add both flags |
| `cortex-memory thread: only the owner (builder-1) confirms thread add-login` | another member confirming | the owner confirms |
| `cortex-memory thread: thread add-login is in-progress; only a done-proposed thread is confirmed (propose-done first)` | confirm too early | `propose-done` first |
| `cortex-memory thread: update to thread add-login held by the secret gate (...); nothing was written ...` | a credential-shaped value in the text | rewrite the text without it |
| `no member: this session is in no role (cortex-role join <role>) and CKN_MEMBER is unset` | no member to own threads | join a role |
| `Cortex session: mode ...` line missing in a second tmux window | `CKN_*` did not reach it | see "Two windows in one tmux" |

## Worked example

The human wants a builder agent that compacts when its orchestrator `lead` says so.

```
human: run a builder agent on ~/work/app, orchestrator lead, keep context
agent: systemd unit above, enabled; `cortex-role session` in it prints
       builder-1: mode agent, context keep, orchestrator lead

  builder-1                          lead                         human
  ---------                          ----                         -----
  thread open add-login ...
  ... works, pushes ...
  thread note add-login --next ...
  ready-compact --no-background  --> "builder-1 on node-a is
                                      ready to compact
                                      (tmux agents:0.0)"    -->  attaches:
  (hold: one-line answers only)                                   tmux -L builder attach -t agents
                                                                  types /compact
  SessionStart (compact): hold ends,
  open threads listed, carries on
```

The same agent with `context fresh` runs `cortex-role recycle --no-background --reason "add-login done"`
at the end of the task instead, and the launcher starts its next session from the records.
