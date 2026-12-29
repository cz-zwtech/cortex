/**
 * Boot reconciliation is skipped while the journal is as it was after the last full run (19 Dec
 * 2026: it parsed every record of every machine in every hook process, about 400 MB each). Any
 * change to the journal, or a graph without the stamp (a restore), runs it in full again.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import Database from 'better-sqlite3'

import { EventBus } from '../../../core/events.js'
import { isolatedEnv } from '../../../test/isolatedEnv.js'
import { createCapabilities, type ModuleCtx } from '../../../core/ctx.js'
import mod from '../server/index.js'
import { Journal } from '../server/journal.js'
import { MemoryStore, hashContent } from '../server/store.js'

const SCHEMA = path.join(import.meta.dirname, '..', 'schema.sql')
// start() resolves the machine id from the state dir: point every root at a temp dir, whatever runs this file.
const iso = isolatedEnv()
for (const k of ['HOME', 'CLAUDE_CONFIG_DIR', 'CKN_STATE_DIR', 'CKN_MEMORY_DIRS', 'CKN_SERVER_URL']) process.env[k] = iso.env[k]
const dirs: string[] = [iso.root]
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })))

const SECRET = `a pasted token ${['sk', 'ant', 'api03', ['PLANTED', 'synthetic', 'VALUE0123'].join('')].join('-')} since rotated`

const rig = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-boot-stamp-'))
  dirs.push(root)
  const dbFile = path.join(root, 'cortex.sqlite')
  const boot = async () => {
    const db = new Database(dbFile)
    MemoryStore.applySchema(db, SCHEMA)
    const ctx: ModuleCtx = {
      name: 'memory',
      dir: path.join(import.meta.dirname, '..'),
      db,
      dataDir: root,
      events: new EventBus(),
      capabilities: createCapabilities(),
      core: { version: '2.0.0', contract: '2.0.0' },
      log: () => {},
    }
    await mod.start?.(ctx)
    await mod.stop?.(ctx)
    db.close()
  }
  const graph = <T>(fn: (s: MemoryStore, db: Database.Database) => T): T => {
    const db = new Database(dbFile)
    try {
      return fn(new MemoryStore(db), db)
    } finally {
      db.close()
    }
  }
  const journal = () => new Journal({ dir: path.join(root, 'journal'), machine: 'node-a' })
  return { boot, graph, journal }
}

const plant = (s: MemoryStore) =>
  s.upsert({
    id: 'leaky',
    source: '/memory/leaky.md',
    name: 'leaky',
    description: '',
    content: SECRET,
    contentHash: hashContent('leaky', '', SECRET),
    shape: 'observation',
    authorship: 'authored',
    scope: 'user',
    pinned: false,
    protected: false,
    machine: 'node-a',
    authoredAt: 1,
    ingestedAt: 1,
    outcome: '',
    outcomeText: '',
  } as never)

test('a boot with an unchanged journal skips the reconciliation, and any journal change runs it again', async () => {
  const { boot, graph, journal } = rig()
  journal().redact(hashContent('leaky', '', SECRET), { memoryId: 'leaky', note: 'rotated' })
  await boot()
  const stamp = graph((s) => s.reconciledJournalStamp())
  assert.ok(stamp, 'the full run is stamped')
  assert.equal(stamp, journal().stamp())

  graph((s) => plant(s))
  await boot()
  assert.ok(graph((s) => s.get('leaky')), 'unchanged journal: the reconciliation did not run')

  journal().appendMemory({ slug: 'other', source: '/memory/other.md', scope: 'user', machine: 'node-a', authoredAt: 2, content: 'unrelated' })
  await boot()
  assert.ok(!graph((s) => s.get('leaky')), 'a journal append runs it in full: the redacted row goes')
  assert.equal(graph((s) => s.reconciledJournalStamp()), journal().stamp())
})

test('a graph without the stamp (restored from an older backup) gets the full run', async () => {
  const { boot, graph, journal } = rig()
  journal().redact(hashContent('leaky', '', SECRET), { memoryId: 'leaky', note: 'rotated' })
  await boot()
  graph((s, db) => {
    plant(s)
    db.prepare("DELETE FROM meta WHERE key = 'reconciled_journal_stamp'").run()
  })
  await boot()
  assert.ok(!graph((s) => s.get('leaky')))
})

test('the stamp changes with each kind of journal file: own segment, peer file, redaction manifest', () => {
  const { journal } = rig()
  const j = journal()
  const seen = new Set([j.stamp()])
  j.appendMemory({ slug: 'a', source: '/memory/a.md', scope: 'user', machine: 'node-a', authoredAt: 1, content: 'a' })
  seen.add(j.stamp())
  const peers = path.join(path.dirname(j.segments()[0]!), 'peers')
  fs.mkdirSync(peers, { recursive: true })
  fs.appendFileSync(path.join(peers, 'node-b.ndjson'), JSON.stringify({ kind: 'gap', machine: 'node-b', seq: 1 }) + '\n')
  seen.add(j.stamp())
  j.redact(hashContent('x', '', 'y'), { note: 'test' })
  seen.add(j.stamp())
  assert.equal(seen.size, 4)
})

test('a reopened journal continues its seq after a last record larger than the tail window', () => {
  const { journal } = rig()
  const j = journal()
  j.appendMemory({ slug: 'small', source: '/memory/small.md', scope: 'user', machine: 'node-a', authoredAt: 1, content: 'small' })
  const big = j.appendMemory({ slug: 'thread', source: '/memory/thread.md', scope: 'user', machine: 'node-a', authoredAt: 2, content: 'x'.repeat(1_200_000) })
  const next = journal().appendMemory({ slug: 'after', source: '/memory/after.md', scope: 'user', machine: 'node-a', authoredAt: 3, content: 'after' })
  assert.equal(next.seq, big.seq + 1)
})
