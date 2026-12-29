/**
 * The session-start threads block shows threads touched in the last 7 session days (the maintainer, 15 Dec
 * 2026): dates with no sessions are skipped, and missing data never hides a thread.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import Database from 'better-sqlite3'

import type { ModuleCtx } from '../../../core/ctx.js'
import { NEXT_STEP_HINT } from '../../comms/server/hooks.js'
import { contextStorePath } from '../server/context/hooks.js'
import { ContextStore } from '../server/context/store.js'
import { Journal } from '../server/journal.js'
import { threadsBlock, threadWindowStart } from '../server/on-session.js'
import { MemoryStore } from '../server/store.js'
import { noteThread, openThread, proposeDone, renderThreads, type ThreadDeps } from '../server/thread.js'

const schema = fs.readFileSync(path.join(import.meta.dirname, '..', 'schema.sql'), 'utf-8')
const dirs: string[] = []
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })))

const MACHINE = 'node-a'
const A = '-work-client-a'
const OWNER = { member: 'dev-1' }
const day = (d: string, hour = 12) => new Date(`${d}T${String(hour).padStart(2, '0')}:00:00`).getTime()

const rig = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-thread-window-'))
  dirs.push(root)
  const db = new Database(':memory:')
  db.exec(schema)
  let clock = 0
  const deps: ThreadDeps = {
    store: new MemoryStore(db),
    journal: new Journal({ dir: path.join(root, 'journal'), machine: MACHINE }),
    machine: MACHINE,
    now: () => clock,
  }
  const at = (d: string) => (clock = day(d))
  const ctx = { name: 'memory', dir: '', db, dataDir: root, log: () => {}, capabilities: { get: () => undefined } } as unknown as ModuleCtx
  const sessionsOn = (days: string[], machine = MACHINE) => {
    const store = new ContextStore(contextStorePath(root))
    days.forEach((d, i) => store.apply(machine, `s-${d}`, { key: `k${i}`, uuid: `${machine}-u${i}`, speaker: 'user', at: day(d, 9), text: 'hello' }))
    store.close()
  }
  return { db, deps, at, ctx, root, sessionsOn }
}

const dates = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `2026-12-${String(from + i).padStart(2, '0')}`)

test('a week with no sessions does not age a thread out: the window counts session days', () => {
  const { ctx, sessionsOn } = rig()
  sessionsOn([...dates(1, 3), ...dates(10, 13)])
  assert.equal(threadWindowStart(ctx, MACHINE, day('2026-12-13', 18)), day('2026-12-01', 0))
})

test('on 13 Dec, after sessions on 1-3 and 10-13 Dec, a thread updated 2 Dec is in the block', async () => {
  const { deps, at, ctx, sessionsOn } = rig()
  sessionsOn([...dates(1, 3), ...dates(10, 13)])
  at('2026-12-02')
  openThread(deps, { name: 'early', project: A, next: 'from the 2nd' }, OWNER)
  const block = renderThreads(deps.store, 'dev-1', A, threadWindowStart(ctx, MACHINE, day('2026-12-13', 18)))
  assert.match(block, /- early \[in-progress\] next: from the 2nd/)
  assert.doesNotMatch(block, /older open/)
})

test('with sessions every day, a thread untouched for 8 session days is counted, not listed', () => {
  const { deps, at, ctx, sessionsOn } = rig()
  sessionsOn(dates(1, 13))
  at('2026-12-05')
  openThread(deps, { name: 'stale', project: A, next: 'old work' }, OWNER)
  openThread(deps, { name: 'pinned-old', project: A, next: 'always shown', pin: true }, OWNER)
  openThread(deps, { name: 'proposed-old', project: A, next: 'finish' }, OWNER)
  proposeDone(deps, { name: 'proposed-old', result: 'done, please confirm' }, OWNER)
  at('2026-12-07')
  openThread(deps, { name: 'edge', project: A, next: 'first day of the window' }, OWNER)
  at('2026-12-12')
  openThread(deps, { name: 'fresh', project: A, next: 'new work' }, OWNER)

  const since = threadWindowStart(ctx, MACHINE, day('2026-12-13', 18))
  assert.equal(since, day('2026-12-07', 0))
  const lines = renderThreads(deps.store, 'dev-1', A, since).split('\n')
  const names = lines.filter((l) => l.startsWith('- ')).map((l) => l.slice(2).split(' ')[0])
  assert.deepEqual(names.sort(), ['edge', 'fresh', 'pinned-old', 'proposed-old'])
  assert.equal(lines.at(-1), '(1 older open thread, no activity in the last 7 session days: cortex-memory thread list shows every open thread here; offer them when asked about open threads)')
})

test('a note brings an old thread back into the block, and it stays open throughout', () => {
  const { deps, at, ctx, sessionsOn } = rig()
  sessionsOn(dates(1, 13))
  at('2026-12-02')
  openThread(deps, { name: 'revived', project: A, next: 'old' }, OWNER)
  const since = threadWindowStart(ctx, MACHINE, day('2026-12-13', 18))
  assert.match(renderThreads(deps.store, 'dev-1', A, since), /^\(1 older open thread,/m)
  at('2026-12-13')
  noteThread(deps, { name: 'revived', next: 'picked up again' }, OWNER)
  assert.match(renderThreads(deps.store, 'dev-1', A, since), /- revived \[in-progress\] next: picked up again/)
})

test('fewer than 7 session days, another machine\'s days, or no dialogue store: every thread shows', async () => {
  const { deps, at, ctx, root, sessionsOn } = rig()
  at('2026-11-01')
  openThread(deps, { name: 'ancient', project: A, next: 'still open' }, OWNER)

  assert.equal(threadWindowStart(ctx, MACHINE, day('2026-12-13')), undefined, 'no store')
  assert.equal(fs.existsSync(contextStorePath(root)), false, 'the check does not create the store')

  sessionsOn(dates(1, 13), 'node-b')
  sessionsOn(dates(8, 13))
  assert.equal(threadWindowStart(ctx, MACHINE, day('2026-12-13', 18)), undefined, 'six days here; node-b\'s are not ours')

  const block = await threadsBlock(ctx, { cwd: '/work/client-a' }, { CKN_MEMBER: 'dev-1' })
  assert.match(block, /- ancient \[in-progress\]/)
  assert.doesNotMatch(block, /older open/)
})

test('an unreadable dialogue store is logged and hides nothing', () => {
  const { ctx, root } = rig()
  fs.mkdirSync(path.dirname(contextStorePath(root)), { recursive: true })
  fs.writeFileSync(contextStorePath(root), 'not a database')
  const logged: string[] = []
  assert.equal(threadWindowStart({ ...ctx, log: (m: string) => logged.push(m) } as ModuleCtx, MACHINE), undefined)
  assert.match(logged[0] ?? '', /thread window skipped, every thread shown/)
})

test('the compaction hint asks for the threads worked on this session, not every thread', () => {
  assert.match(NEXT_STEP_HINT, /each thread you worked on this session/)
  assert.doesNotMatch(NEXT_STEP_HINT, /every open thread/)
  assert.match(NEXT_STEP_HINT, /claim id/)
})
