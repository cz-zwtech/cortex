/**
 * In-flight thread records (thread.ts): append-only history, the done guardrails, project scope,
 * a stable SessionStart block, and the secret gate.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import Database from 'better-sqlite3'

import type { ModuleCtx } from '../../../core/ctx.js'
import { Journal } from '../server/journal.js'
import { threadsBlock } from '../server/on-session.js'
import { recall } from '../server/recall.js'
import { lexicalSeed } from '../server/seed.js'
import { MemoryStore } from '../server/store.js'
import {
  confirmThread,
  listThreads,
  noteThread,
  openThread,
  proposeDone,
  ThreadHeld,
  ThreadRefused,
  type ThreadDeps,
} from '../server/thread.js'

const schema = fs.readFileSync(path.join(import.meta.dirname, '..', 'schema.sql'), 'utf-8')
const dirs: string[] = []
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })))

const rig = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-thread-'))
  dirs.push(root)
  const db = new Database(':memory:')
  db.exec(schema)
  let clock = 1_800_000_000_000
  const deps: ThreadDeps = {
    store: new MemoryStore(db),
    journal: new Journal({ dir: path.join(root, 'journal'), machine: 'node-a' }),
    machine: 'node-a',
    now: () => (clock += 60_000),
  }
  return { db, deps, root }
}

const OWNER = { member: 'dev-1' }
const SUB = { member: 'dev-1', viaSubagent: true }
const A = '-work-client-a'
const B = '-work-client-b'

test('two updates to one thread both survive, in order, with their writers', () => {
  const { deps } = rig()
  openThread(deps, { name: 'ledger-export', project: A, next: 'read the export spec' }, OWNER)
  noteThread(deps, { name: 'ledger-export', result: 'spec read: three columns are optional', next: 'write the exporter' }, SUB)
  noteThread(deps, { name: 'ledger-export', result: 'exporter written', deliverables: ['src/export.ts'] }, { member: 'dev-2', viaSubagent: true })

  const [t] = listThreads(deps.store, { project: A })
  assert.ok(t)
  assert.deepEqual(
    t.entries.map((e) => [e.verb, e.by, e.via ?? null]),
    [
      ['open', 'dev-1', null],
      ['note', 'dev-1', 'subagent'],
      ['note', 'dev-2', 'subagent'],
    ],
  )
  assert.deepEqual(t.results, ['spec read: three columns are optional', 'exporter written'])
  assert.equal(t.nextStep, 'write the exporter', 'the latest next step, from the entry that set it')
  assert.equal(t.nextStepAt, t.entries[1]!.at)
  assert.deepEqual(t.deliverables, ['src/export.ts'])
  assert.equal(t.owner, 'dev-1', 'a later writer does not take the thread')
  assert.ok(t.entries.every((e, i) => i === 0 || e.at >= t.entries[i - 1]!.at))
  assert.equal(deps.store.threadRecords().length, 1, 'one record, updated in place')
  assert.equal([...deps.journal.stream({})].filter((r) => r.kind === 'memory').length, 3, 'the journal keeps every version')
})

test('a waiting thread names who and what it waits on, and since when', () => {
  const { deps } = rig()
  openThread(deps, { name: 'pricing', project: A, next: 'ask for the rate card' }, OWNER)
  assert.throws(() => noteThread(deps, { name: 'pricing', status: 'waiting' }, OWNER), ThreadRefused)
  const t = noteThread(deps, { name: 'pricing', waitingOn: { member: 'pm', topic: 'rate card' } }, OWNER)
  assert.equal(t.status, 'waiting')
  assert.deepEqual(t.waitingOn, { member: 'pm', topic: 'rate card', since: t.updatedAt })
  const later = noteThread(deps, { name: 'pricing', next: 'draft the quote once it lands' }, OWNER)
  assert.equal(later.waitingOn?.since, t.updatedAt, 'a note that does not change the wait keeps its start')
  assert.equal(noteThread(deps, { name: 'pricing', status: 'in-progress' }, OWNER).waitingOn, null)
})

test('done-proposed stays open and at SessionStart until the owner confirms; a subagent cannot confirm', async () => {
  const { db, deps } = rig()
  openThread(deps, { name: 'audit', project: A, next: 'run the audit' }, OWNER)
  proposeDone(deps, { name: 'audit', result: 'audit clean', deliverables: ['docs/audit.md'] }, SUB)

  const open = listThreads(deps.store, { owner: 'dev-1', project: A })
  assert.equal(open[0]?.status, 'done-proposed', 'still listed as open')
  const block = await threadsBlock(ctxOf(db), { cwd: '/work/client-a' }, { CKN_MEMBER: 'dev-1' })
  assert.match(block, /- audit \[done-proposed\] result: audit clean; confirm: cortex-memory thread confirm audit/)

  assert.throws(() => confirmThread(deps, { name: 'audit' }, SUB), /a subagent may not confirm/)
  assert.throws(() => confirmThread(deps, { name: 'audit' }, { member: 'dev-2' }), /only the owner \(dev-1\)/)
  assert.equal(listThreads(deps.store, { project: A })[0]?.status, 'done-proposed', 'refusals change nothing')

  confirmThread(deps, { name: 'audit' }, OWNER)
  assert.equal(listThreads(deps.store, { project: A }).length, 0, 'done leaves the open list')
  assert.equal(listThreads(deps.store, { project: A, done: true })[0]?.status, 'done')
  assert.equal(await threadsBlock(ctxOf(db), { cwd: '/work/client-a' }, { CKN_MEMBER: 'dev-1' }), '')
  assert.throws(() => noteThread(deps, { name: 'audit', next: 'more' }, OWNER), /is done/)
})

test('nothing but confirm closes a thread: note cannot set done, and confirm needs a proposal', () => {
  const { deps } = rig()
  openThread(deps, { name: 'migrate', project: A, next: 'plan it' }, OWNER)
  assert.throws(() => noteThread(deps, { name: 'migrate', status: 'done' }, OWNER), /status must be one of/)
  assert.throws(() => noteThread(deps, { name: 'migrate', status: 'done-proposed' }, OWNER), /status must be one of/)
  assert.throws(() => confirmThread(deps, { name: 'migrate' }, OWNER), /only a done-proposed thread is confirmed/)
})

test('a thread in project A is not listed or recalled from project B without --all', () => {
  const { deps } = rig()
  openThread(deps, { name: 'invoice-run', project: A, next: 'reconcile the invoice batch' }, OWNER)

  assert.deepEqual(listThreads(deps.store, { owner: 'dev-1', project: B }), [])
  assert.deepEqual(listThreads(deps.store, { owner: 'dev-1', project: B, all: true }).map((t) => t.name), ['invoice-run'])

  const ask = (o: { threadScope?: string; allThreadScopes?: boolean }) =>
    recall('invoice batch reconcile', { store: deps.store, seeds: [lexicalSeed(deps.store)], asOf: Date.now(), ...o }).hits.map((h) => h.memory.name)
  assert.deepEqual(ask({ threadScope: B }), [])
  assert.deepEqual(ask({}), [], 'with no project given, a project thread stays out')
  assert.deepEqual(ask({ threadScope: A }), ['invoice-run'])
  assert.deepEqual(ask({ threadScope: B, allThreadScopes: true }), ['invoice-run'])
})

test('SessionStart thread output is byte-identical across two runs with no change', async () => {
  const { db, deps } = rig()
  openThread(deps, { name: 'zeta', project: A, next: 'later work', status: 'parked' }, OWNER)
  openThread(deps, { name: 'alpha', project: A, next: 'first thing', pin: true }, OWNER)
  openThread(deps, { name: 'mid', project: A, next: 'draft once answered', waitingOn: { member: 'pm', topic: 'scope sign-off' } }, OWNER)
  openThread(deps, { name: 'other', project: B, next: 'elsewhere' }, OWNER)
  openThread(deps, { name: 'not-mine', project: A, next: 'someone else' }, { member: 'dev-2' })

  const ctx = ctxOf(db)
  const env = { CKN_MEMBER: 'dev-1' }
  const first = await threadsBlock(ctx, { cwd: '/work/client-a', session_id: 's1' }, env)
  const second = await threadsBlock(ctx, { cwd: '/work/client-a', session_id: 's2' }, env)
  assert.equal(first, second)
  const lines = first.split('\n')
  assert.equal(lines[0], '## Cortex: your open threads (dev-1, project -work-client-a)')
  assert.match(lines[1]!, /^- alpha \[in-progress, pinned\] next: first thing$/)
  assert.match(lines[2]!, /^- mid \[waiting\] on pm about "scope sign-off" since \d{4}-\d\d-\d\dT\d\d:\d\dZ next: draft once answered$/)
  assert.match(lines[3]!, /^- zeta \[parked\] next: later work$/)
  assert.equal(lines[4], '(1 more in other projects: cortex-memory thread list --all)')
  assert.equal(lines.length, 5, "another member's thread and another project's are not shown")
})

test('the comms-bound member wins over CKN_MEMBER at SessionStart', async () => {
  const { db, deps } = rig()
  openThread(deps, { name: 'bound', project: A, next: 'x' }, { member: 'dev-3' })
  const ctx = ctxOf(db, async () => ({ bound: true, member: 'dev-3' }))
  assert.match(await threadsBlock(ctx, { cwd: '/work/client-a', session_id: 's' }, { CKN_MEMBER: 'dev-1' }), /\(dev-3, /)
})

test('a held update leaves the thread unchanged and says so', () => {
  const { deps } = rig()
  openThread(deps, { name: 'keys', project: A, next: 'rotate the key' }, OWNER)
  const before = deps.store.threadRecords()[0]!
  const credential = ['sk', 'ant', 'api03', 'A'.repeat(32)].join('-')

  assert.throws(
    () => noteThread(deps, { name: 'keys', result: `new key ${credential}` }, SUB),
    (err: unknown) => err instanceof ThreadHeld && /held by the secret gate/.test(err.message) && /thread is as it was/.test(err.message),
  )
  const afterHold = deps.store.threadRecords()[0]!
  assert.equal(afterHold.content, before.content)
  assert.equal(afterHold.contentHash, before.contentHash)
  assert.ok(![...deps.journal.stream({})].some((r) => r.kind === 'memory' && r.content.includes(credential)))
  assert.equal(deps.store.quarantined().length, 1, 'the hold is recorded, as for any memory')
})

const ctxOf = (db: Database.Database, sessionRoles?: (s: string) => Promise<{ bound: boolean; member?: string }>): ModuleCtx =>
  ({
    name: 'memory',
    dir: '',
    db,
    dataDir: '',
    log: () => {},
    capabilities: { get: (id: string) => (id === 'comms.sessionRoles' ? sessionRoles : undefined) },
  }) as unknown as ModuleCtx
