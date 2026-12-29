/**
 * Synthetic state for the hook budget tests: N memories through the real ingest path (journal and
 * graph), one long thread grown note by note as a working session grows it, and standing rules with a
 * deny among them. Written into an isolated state dir before any hook runs against it.
 */
import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'

import { ingest } from '../../modules/memory/server/ingest.js'
import { Journal } from '../../modules/memory/server/journal.js'
import { MemoryStore } from '../../modules/memory/server/store.js'
import { scopeOfCwd } from '../../modules/memory/server/constraints.js'
import { noteThread, openThread } from '../../modules/memory/server/thread.js'

export const MACHINE = 'budget-node'

const SHAPES = ['feedback', 'project', 'reference', 'user'] as const
const COMMON = (
  'the a deploy build release server client database backup config branch staging service script ' +
  'test hook memory journal session agent prompt tool user team review migration schema index cache ' +
  'queue timeout retry port network container volume secret token cert proxy route log metric alert'
).split(' ')

// mulberry32: integer arithmetic, so the stream does not fall into a short cycle the way a
// float LCG does (one repeated after about 10,500 draws, and the repeated bodies folded as duplicates).
const seeded = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32
}

/** A word list with a long tail of rare terms, so recall has both common and distinctive words to rank. */
const vocabulary = (rand: () => number, n: number): string[] => {
  const syllables = ['ka', 'lo', 'mi', 'ner', 'tor', 'vex', 'qua', 'zil', 'bra', 'dun', 'fel', 'gor', 'hal', 'jin', 'pra', 'sul']
  return Array.from({ length: n }, () => {
    const parts = 2 + Math.floor(rand() * 3)
    return Array.from({ length: parts }, () => syllables[Math.floor(rand() * syllables.length)]).join('')
  })
}

const sentence = (rand: () => number, rare: string[], words: number) =>
  Array.from({ length: words }, () => (rand() < 0.7 ? COMMON[Math.floor(rand() * COMMON.length)] : rare[Math.floor(rand() * rare.length)])).join(' ')

const paragraph = (rand: () => number, rare: string[]) =>
  Array.from({ length: 3 + Math.floor(rand() * 5) }, () => `${sentence(rand, rare, 12 + Math.floor(rand() * 20))}.`).join(' ')

/** A memory of a few paragraphs, about the size of a real one; `version` adds a paragraph per rewrite. */
const memoryText = (i: number, version: number, rand: () => number, rare: string[]) => {
  const shape = SHAPES[i % SHAPES.length]
  const body = Array.from({ length: 1 + Math.floor(rand() * 3) + version }, () => paragraph(rand, rare)).join('\n\n')
  const name = `synthetic-${shape}-${i}`
  return { name, raw: `---\nname: ${name}\ndescription: ${sentence(rand, rare, 8)}\ntype: ${shape}\n---\n\n${body}\n`, body }
}

export const DENY_RULE = `---
name: no-artifacts-deny-at-tool
kind: rule
category: clients-and-docs
why: deliverables go to the docs folder as local files
source: [[no-artifacts]]
scope: user
valid: always
when: tool:Artifact
do: Never publish an Artifact unless directed
check: manual
enforce: deny
---
Deliverables go to the docs folder.
`

const rule = (name: string, when: string, act: string) => `---
name: ${name}
kind: rule
category: engagement
why: synthetic standing rule for the budget tests
scope: user
valid: always
when: ${when}
do: ${act}
check: manual
---
${act}.
`

const RULES = [
  rule('budget-rule-no-force-push', 'tool:Bash', 'Never force-push the shared origin'),
  rule('budget-rule-concise', 'always', 'Be concise and precise'),
  rule('budget-rule-plan-first', 'always', 'Write a plan before any significant change'),
]

export type Paths = { stateDir: string; memoryDir: string; cwd: string }

/**
 * Fill an empty state: memories into the graph and journal, a thread of `notes` notes, and the rules
 * into the memory dir for the next sweep (the session start the caller runs) to ingest. Returns words
 * from one memory, for a prompt that recall has something to find for.
 */
export const generateState = (p: Paths, o: { memories: number; notes: number }) => {
  const rand = seeded(o.memories)
  const rare = vocabulary(rand, 3_000)
  const db = new Database(path.join(p.stateDir, 'cortex.sqlite'))
  db.pragma('journal_mode = WAL')
  MemoryStore.applySchema(db)
  const store = new MemoryStore(db)
  const dataDir = path.join(p.stateDir, 'data', 'memory')
  const journal = new Journal({ dir: path.join(dataDir, 'journal'), machine: MACHINE })
  const started = Date.now() - o.memories * 60_000
  let probe = ''
  try {
    for (let i = 0; i < o.memories; i++) {
      // One memory in three is rewritten twice, so the journal holds old versions as a live one does.
      for (let version = 0; version < (i % 3 ? 1 : 3); version++) {
        const m = memoryText(i, version, rand, rare)
        const at = started + i * 60_000 + version
        const r = ingest({ content: m.raw, body: m.body, slug: m.name, scope: 'user', source: path.join(p.memoryDir, `${m.name}.md`), machine: MACHINE, authoredAt: at }, { store, journal })
        if (r.status !== 'ingested') throw new Error(`synthetic memory ${i} was ${r.status}`)
        if (i === Math.floor(o.memories / 2)) probe = m.body.split(' ').slice(0, 10).join(' ')
      }
    }
    const deps = { store, journal, machine: MACHINE, indexDir: dataDir }
    const owner = { member: 'dev-1' }
    openThread(deps, { name: 'budget-long-thread', project: scopeOfCwd(p.cwd), next: 'start' }, owner)
    for (let i = 1; i <= o.notes; i++) noteThread(deps, { name: 'budget-long-thread', next: `step ${i}: ${sentence(rand, rare, 60)}` }, owner)
    // The ladder folds an exact duplicate into the memory it repeats, so ingested is not enough:
    // the graph must hold every synthetic memory, or the tests measure a lighter state than they name.
    const { n } = db.prepare("SELECT count(*) AS n FROM memories WHERE source LIKE ? AND retired_at IS NULL").get(`${path.join(p.memoryDir, 'synthetic-')}%`) as { n: number }
    if (n !== o.memories) throw new Error(`the graph holds ${n} of ${o.memories} synthetic memories`)
  } finally {
    db.close()
  }
  fs.writeFileSync(path.join(p.memoryDir, 'no-artifacts-deny-at-tool.md'), DENY_RULE)
  RULES.forEach((r, i) => fs.writeFileSync(path.join(p.memoryDir, `budget-rule-${i}.md`), r))
  return { probe }
}
