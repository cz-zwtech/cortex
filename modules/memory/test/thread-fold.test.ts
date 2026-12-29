// A thread record stays bounded: older entries fold into one carried entry that derives the same
// thread, and every folded entry can still be read back from the journal.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import Database from 'better-sqlite3'

import { Journal } from '../server/journal.js'
import { MemoryStore } from '../server/store.js'
import { derive, fold, KEEP_ENTRIES, listThreads, noteThread, openThread, showThread, ThreadHeld, threadHistory, type ThreadDeps } from '../server/thread.js'

const schema = fs.readFileSync(path.join(import.meta.dirname, '..', 'schema.sql'), 'utf-8')
const dirs: string[] = []
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })))

const rig = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-thread-fold-'))
  dirs.push(root)
  const db = new Database(':memory:')
  db.exec(schema)
  let clock = 1_800_000_000_000
  const journalDir = path.join(root, 'journal')
  const deps: ThreadDeps = {
    store: new MemoryStore(db),
    journal: new Journal({ dir: journalDir, machine: 'node-a' }),
    machine: 'node-a',
    now: () => (clock += 60_000),
  }
  const journalBytes = () => fs.readdirSync(journalDir).filter((f) => f.endsWith('.ndjson')).reduce((n, f) => n + fs.statSync(path.join(journalDir, f)).size, 0)
  return { deps, journalBytes }
}

const OWNER = { member: 'dev-1' }
const P = '-work-client-a'
const note = (i: number) => `step ${i}: ${'detail '.repeat(100)}`

test('500 notes keep the record within its cap and grow the journal linearly', () => {
  const { deps, journalBytes } = rig()
  openThread(deps, { name: 'long', project: P, next: 'start' }, OWNER)
  const growth: number[] = []
  for (let i = 1; i <= 500; i++) {
    const before = journalBytes()
    noteThread(deps, { name: 'long', next: note(i) }, OWNER)
    growth.push(journalBytes() - before)
  }
  const t = listThreads(deps.store, { owner: OWNER.member, project: P })[0]!
  assert.ok(t.entries.length <= KEEP_ENTRIES + 2, `${t.entries.length} entries`)
  assert.equal(t.entries[1]!.verb, 'carried')
  assert.equal(t.nextStep, note(500))
  const record = deps.store.threadRecords()[0]!
  assert.ok(record.content.length < 120 * 1024, `record ${record.content.length} bytes`)
  const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length
  assert.ok(avg(growth.slice(450)) < avg(growth.slice(100, 150)) * 1.25, 'per-note growth stays flat')
})

test('folding derives the same fields, wait start included, over random histories', () => {
  let seed = 7
  const rand = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), (seed >>> 16) % n)
  const statuses = ['in-progress', 'waiting', 'blocked', 'parked'] as const
  for (let run = 0; run < 200; run++) {
    let at = 1_000
    const all: Parameters<typeof derive>[2] = [{ at, by: 'dev-1', verb: 'open', next: 'start', status: 'in-progress' }]
    let held = [...all]
    for (let i = 0, n = 40 + rand(80); i < n; i++) {
      at += 1 + rand(5)
      const status = rand(3) ? undefined : statuses[rand(4)]
      const e = {
        at,
        by: rand(4) ? 'dev-1' : 'pm',
        verb: 'note' as const,
        ...(status ? { status } : {}),
        ...(rand(2) ? { next: `n${i}` } : {}),
        ...(status === 'waiting' || rand(5) === 0 ? { waitingOn: { member: `m${rand(2)}`, topic: `t${rand(2)}` } } : {}),
        ...(rand(10) === 0 ? { pin: !!rand(2) } : {}),
        ...(rand(8) === 0 ? { result: `r${i}` } : {}),
        ...(rand(8) === 0 ? { deliverables: [`d${rand(5)}`] } : {}),
      }
      all.push(e)
      held = fold([...held, e])
    }
    const want = derive('x', P, all)
    const got = derive('x', P, held)
    for (const k of ['owner', 'status', 'nextStep', 'nextStepAt', 'waitingOn', 'pinned', 'deliverables', 'results', 'updatedAt'] as const) {
      assert.deepEqual(got[k], want[k], `run ${run}: ${k}`)
    }
  }
})

test('a wait started in a folded entry keeps its start time', () => {
  const { deps } = rig()
  openThread(deps, { name: 'w', project: P, next: 'start' }, OWNER)
  const started = noteThread(deps, { name: 'w', status: 'waiting', waitingOn: { member: 'pm', topic: 'go' } }, OWNER).waitingOn!.since
  for (let i = 0; i < KEEP_ENTRIES + 10; i++) noteThread(deps, { name: 'w', next: note(i) }, OWNER)
  const t = listThreads(deps.store, { owner: OWNER.member, project: P })[0]!
  assert.equal(t.entries[1]!.verb, 'carried')
  assert.deepEqual(t.waitingOn, { member: 'pm', topic: 'go', since: started })
})

test('the record says where folded entries are, and show --all prints every one', () => {
  const { deps } = rig()
  openThread(deps, { name: 'h', project: P, next: 'start' }, OWNER)
  for (let i = 1; i <= 80; i++) noteThread(deps, { name: 'h', next: note(i) }, OWNER)
  const record = deps.store.threadRecords()[0]!.content
  assert.match(record, /earlier entries, .* folded .*cortex-memory thread show h --project -work-client-a --all/)
  assert.match(record, /step 1: detail/, 'the digest outlines the oldest folded entry')

  const every = threadHistory(deps.journal, P, 'h')
  assert.equal(every.length, 81)
  assert.deepEqual(every.map((e) => e.next), ['start', ...Array.from({ length: 80 }, (_, i) => note(i + 1))])
  const shown = showThread(deps, { name: 'h', project: P, all: true }, OWNER)
  assert.equal(shown.filter((l) => l.startsWith('- ')).length, 81)
})

test('a held note is still refused once the thread has folded', () => {
  const { deps } = rig()
  openThread(deps, { name: 'k', project: P, next: 'start' }, OWNER)
  for (let i = 0; i < KEEP_ENTRIES + 5; i++) noteThread(deps, { name: 'k', next: note(i) }, OWNER)
  const before = deps.store.threadRecords()[0]!.contentHash
  const credential = ['sk', 'ant', 'api03', 'A'.repeat(32)].join('-')
  assert.throws(() => noteThread(deps, { name: 'k', result: `key ${credential}` }, OWNER), ThreadHeld)
  assert.equal(deps.store.threadRecords()[0]!.contentHash, before)
})

test('show --all finds a thread version larger than one read chunk, multi-byte text intact', () => {
  const { deps } = rig()
  const long = `étape ${'é'.repeat(700_000)}`
  openThread(deps, { name: 'big', project: P, next: long }, OWNER)
  noteThread(deps, { name: 'big', next: 'after' }, OWNER)
  const every = threadHistory(deps.journal, P, 'big')
  assert.deepEqual(every.map((e) => e.next), [long, 'after'])
})
