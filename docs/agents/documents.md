# Documents: where they live, and how an orchestrator brings them to the human

Audience: an agent. See [README.md](README.md) for the conventions (`$CORTEX`, how to run `cortex-memory`).
`cortex-rules` runs the same way as `cortex-memory` (`"$CORTEX/node_modules/.bin/tsx" "$CORTEX/bin/cortex-rules.ts"`), or `/cortex-rules` in a session; below it is written `cortex-rules` for short.

Agents write plans, reports, reviews and research. Cortex does not pick a folder for them, and a
document the human never finds is work lost. This doc sets two things up:

1. a **doc home**: the one place this install's documents go, recorded as a standing rule so every
   session knows it;
2. the **orchestrator's job**: when agents work for an orchestrator, it brings what they wrote to the
   human, instead of leaving it in each agent's folder.

## When to use it

- A new install, before the first agent writes a document.
- The human asks "where did that report go?" or finds the same document in two places.
- Several agents work for one orchestrator, and the human talks only to the orchestrator.

## Ask the human first

1. **Where should documents live?** A folder on this machine (for example `~/docs`), or a shared folder
   every node reads, or a git repository. Do not pick one yourself.
2. **One home, or one per project?** A per-project folder (`<repo>/docs`) suits documents that ship
   with the code; one home suits plans, reports and reviews.
3. **Hosted pages:** may agents publish documents to a hosted page (a claude.ai artifact, a wiki), or
   only write local files?
4. **With an orchestrator:** where does the human read: one folder of their own, a list the
   orchestrator keeps, a message per document, or all three?

## Prerequisites

- Cortex installed with the memory module (`/cortex-status` lists it). Rules are memories.
- For a shared doc home: every node that writes there can reach it (a shared mount or a git remote).

## Steps

### 1. Record the doc home as a standing rule

A standing rule is a memory with `kind: rule`; Cortex renders `when: always` rules into `rules.md`,
which every session loads. Save it as `~/.claude/memory/documents-go-to-doc-home.md` (the file name
is the rule's name), with the human's answers in place of the examples:

```markdown
---
description: where this install's documents live
kind: rule
category: docs
scope: user
valid: always
when: always
do: write plans, reports, reviews and research as files under ~/docs/<project>/, named <topic>-<YYYY-MM-DD>.md; reply with the path, not the whole text
why: the human reads documents in one place; a document left elsewhere is not found
enforce: remind
---
```

Then ingest it and check it rendered:

```bash
"$CORTEX/node_modules/.bin/tsx" "$CORTEX/bin/cortex-memory.ts" sweep
"$CORTEX/node_modules/.bin/tsx" "$CORTEX/bin/cortex-rules.ts" list | grep -A1 documents-go-to-doc-home
"$CORTEX/node_modules/.bin/tsx" "$CORTEX/bin/cortex-rules.ts" render
```

Expected: the rule is listed with `[user; when always; remind]`, and `rules.md` holds its `do` line.

- **Hosted pages not allowed:** add that to the same rule's `do` ("never publish to a hosted page;
  write a local file"), and, for a hard stop, deny the publishing tool in the harness's own
  permissions as well.
- **A role-only home:** use `scope: role:<role>` so only sessions in that role see it.

### 2. With an orchestrator: surface agents' output

The orchestrator (see [session-modes.md](session-modes.md)) is the session the human talks to. Its
job includes bringing documents to the human. Record it as a rule scoped to the orchestrator's
role, so it is in that session's context and no other. Save it as
`~/.claude/memory/orchestrator-surfaces-agent-docs.md`:

```markdown
---
description: the orchestrator brings agents' documents to the human
kind: rule
category: docs
scope: role:lead
valid: always
when: always
do: when an agent reports a document, read it, give the human a two-line summary and its path, and keep the open-documents list current; copy it to the human's reading folder when that differs from the doc home
why: the human talks to the orchestrator, not to each agent; an agent's document is only useful once the human knows it exists
enforce: remind
---
```

And tell each agent, in its own role rule or brief, to report every document to the orchestrator by
path when it finishes one:

```bash
cortex-role send lead "Report written: ~/docs/<project>/<topic>-<date>.md (summary in one line)"
```

### 3. Keep one list of open documents (optional)

If the human wants a single page to read from, the orchestrator keeps a list file in the doc home
(for example `~/docs/open-items.md`): one line per document, with the date, the path and what it
waits on. Strike an item through when it closes rather than deleting it, so the history stays.

## Verify

- `cortex-rules list` shows the doc-home rule, and the orchestrator rule when there is one.
- Start a new session and ask it where a report would go. It names the doc home without looking.
- With an orchestrator: have an agent report a test document. The orchestrator replies to the human
  with its summary and path.

## Failure cases

| What you see | Cause | Fix |
| --- | --- | --- |
| `cortex-rules list` does not show the rule | the memory was not swept, or its front matter is not at the top of the file | run `cortex-memory sweep`; check the file starts with `---` and has `kind: rule` |
| The rule is listed but a new session does not follow it | `when:` is not `always`, so it is not in `rules.md`; or CLAUDE.md lost Cortex's import block | set `when: always`; run `cortex-setup commands` to restore the import, then `/cortex-status` |
| Documents land in two places | two rules name different homes (an old one left behind) | `cortex-rules list`, then retire the old one with `cortex-memory retire <name>` |
| The orchestrator does not surface a document | the agent did not report it, or the orchestrator rule is scoped to another role | check the agent's report on the bus (`cortex-role inbox --all`); check the rule's `scope:` matches the orchestrator's role (`cortex-role whoami`) |

## Worked example

The human says: "Put everything you write in ~/docs, and the lead session should tell me when
something is ready."

1. Ask: one folder for all projects, or `~/docs/<project>`? They say per project. Ask whether hosted
   pages are allowed. They say no.
2. Write `documents-go-to-doc-home` (step 1) with `do: write documents under ~/docs/<project>/ ...;
   never publish to a hosted page`, and `orchestrator-surfaces-agent-docs` with `scope: role:lead`.
3. Sweep, then `cortex-rules list`: both rules show.
4. Reply: "Documents now go to ~/docs/<project>/, as a standing rule every session loads. The lead
   session tells you about each one with a short summary and its path."
