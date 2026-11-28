# Agent docs

**Audience: a Claude Code agent setting Cortex up or running it for a person.** The human docs are
the [README](../../README.md) and [INSTALL.md](../../INSTALL.md); they say what each feature is for
and hand the recipe to you here.

Each doc has the same shape: when to use it, what to ask the human first, prerequisites, steps with
expected output, verify, failure cases (with the exact text the CLI prints) and a worked example.

Conventions:
- **Ask before you act** on anything the doc lists under "Ask the human first". Do not guess a role
  name, a directory or which session is meant.
- **`$CORTEX`** is the Cortex checkout (for example `~/cortex`). `cortex-role` and `cortex-mesh` are
  on PATH after an install; `cortex-memory` is not, so run it as
  `"$CORTEX/node_modules/.bin/tsx" "$CORTEX/bin/cortex-memory.ts"`, or `/cortex-memory` in a session.
- **Quote what the CLI printed** when you report a failure, rather than paraphrasing it.

| Doc | Use it for |
| --- | --- |
| [session-modes.md](session-modes.md) | long-running agent sessions: agent mode, an orchestrator, compact and recycle hand-offs, thread records, the launcher |
