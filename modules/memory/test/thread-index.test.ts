/** The per-member thread index: every write rewrites it, and PreCompact reads it when the capability is absent. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import Database from 'better-sqlite3'

import type { ModuleCtx } from '../../../core/ctx.js'
import { Journal } from '../server/journal.js'
import { onPreCompact } from '../server/on-pre-compact.js'
import { MemoryStore } from '../server/store.js'
import { confirmThread, noteThread, openThread, proposeDone, readThreadIndex, threadIndexPath, type ThreadDeps } from '../server/thread.js'

const schema = fs.readFileSync(path.join(import.meta.dirname, '..', 'schema.sql'), 'utf-8')
const dirs: string[] = []
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })))

const rig = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-thread-index-'))
  dirs.push(root)
  const db = new Database(':memory:')
  db.exec(schema)
  let clock = 1_800_000_000_000
  const deps: ThreadDeps = {
    store: new MemoryStore(db),
    journal: new Journal({ dir: path.join(root, 'journal'), machine: 'node-a' }),
    machine: 'node-a',
    now: () => (clock += 60_000),
    indexDir: root,
  }
  return { deps, root }
}

const A = '-work-client-a'
const OWNER = { member: 'dev-1' }

const noCapCtx = (dataDir: string, logs: string[] = []) =>
  ({ dataDir, log: (m: string) => logs.push(m), capabilities: { get: () => undefined } }) as unknown as ModuleCtx

test('a thread write updates the owner index with its open threads, and done ones leave it', () => {
  const { deps, root } = rig()
  assert.equal(readThreadIndex(root, 'dev-1'), undefined)
  openThread(deps, { name: 'export', project: A, next: 'read the spec' }, OWNER)
  assert.deepEqual(readThreadIndex(root, 'dev-1')?.map((t) => [t.name, t.next_step]), [['export', 'read the spec']])

  noteThread(deps, { name: 'export', next: 'write the exporter' }, { member: 'dev-2', viaSubagent: true })
  assert.deepEqual(readThreadIndex(root, 'dev-1')?.map((t) => t.next_step), ['write the exporter'], "another writer's note updates the owner's index")
  assert.equal(readThreadIndex(root, 'dev-2'), undefined)

  proposeDone(deps, { name: 'export', result: 'written' }, OWNER)
  confirmThread(deps, { name: 'export' }, OWNER)
  assert.deepEqual(readThreadIndex(root, 'dev-1'), [])
  assert.ok(fs.existsSync(threadIndexPath(root, 'dev-1')))
})

test('PreCompact without the capability reads the CKN_MEMBER index; with no member it gives nothing and logs', async () => {
  const { deps, root } = rig()
  openThread(deps, { name: 'mine', project: A, next: 'run the tests' }, OWNER)
  openThread(deps, { name: 'theirs', project: A, next: 'not for this summary' }, { member: 'dev-2' })
  const payload = { session_id: 's1', cwd: '/work/client-a' }

  const out = await onPreCompact(payload, noCapCtx(root), { CKN_MEMBER: 'dev-1' })
  assert.deepEqual(out, {
    additionalContext: 'Keep the open threads: mine: in-progress, run the tests; drop finished tool output; rules and resume state reload at session start.',
  })

  const logs: string[] = []
  assert.equal(await onPreCompact(payload, noCapCtx(root, logs), {}), undefined)
  assert.match(logs.join('\n'), /no keep-list for the compaction: the thread capability is not loaded and CKN_MEMBER is unset/)
})
