import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import Database from 'better-sqlite3'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { MemoryStore, hashContent } from '../server/store.js'
import { RECALL_LOG } from '../server/recallLog.js'
import { LOWER_BOUND_NOTE, parseSince, recallReport, renderRecallReport } from '../server/recallReport.js'
import type { Shape } from '../server/types.js'

const schema = fs.readFileSync(path.join(import.meta.dirname, '..', 'schema.sql'), 'utf-8')
const NOW = 1_800_000_000_000
const DAY = 24 * 60 * 60 * 1000
const SINCE = NOW - 7 * DAY

const dirs: string[] = []
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })))

/** A state dir with a data dir and a database, both written by hand. */
const fixture = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'recall-report-'))
  dirs.push(root)
  const dataDir = path.join(root, 'data', 'memory')
  fs.mkdirSync(dataDir, { recursive: true })
  const dbFile = path.join(root, 'cortex.sqlite')
  const db = new Database(dbFile)
  db.exec(schema)
  const store = new MemoryStore(db)
  return { root, dataDir, dbFile, db, store }
}

const addMemory = (store: MemoryStore, id: string, name = id) =>
  store.upsert({
    id,
    source: `/mem/${id}.md`,
    name,
    description: '',
    content: `the text of ${name}`,
    shape: 'reference' as Shape,
    authorship: 'authored',
    scope: 'user',
    pinned: false,
    protected: false,
    machine: 'node-a',
    authoredAt: NOW - 30 * DAY,
    ingestedAt: NOW - 30 * DAY,
    outcome: '',
    outcomeText: '',
    contentHash: hashContent(id, '', `the text of ${name}`),
  } as never)

type Row = { at: number; session?: string; event: 'prompt' | 'start' | 'write' | 'ask'; shown: string[] }
const line = (r: Row) =>
  JSON.stringify({ via: 'lexical', terms: 1, expanded: 0, hits: [], trimmed: [], suppressed: [], belowMinSim: 0, droppedForSize: 0, droppedByFloor: 0, constraints: [], ...r })
const writeLog = (file: string, rows: Row[]) => fs.writeFileSync(file, rows.map(line).join('\n') + '\n')

const report = (f: ReturnType<typeof fixture>, top = 10) => {
  f.db.close()
  return recallReport({ dataDir: f.dataDir, dbFile: f.dbFile, since: SINCE, top })
}

test('per surface: prompt and session start shown and used, ask shown', () => {
  const f = fixture()
  addMemory(f.store, 'm1')
  addMemory(f.store, 'm2')
  writeLog(path.join(f.dataDir, RECALL_LOG), [
    { at: NOW - DAY, session: 's1', event: 'prompt', shown: ['m1', 'm2'] },
    { at: NOW - DAY + 1, session: 's1', event: 'prompt', shown: ['m1'] },
    { at: NOW - DAY + 2, session: 's2', event: 'prompt', shown: ['m2'] },
    { at: NOW - DAY + 3, session: 's1', event: 'ask', shown: ['m2'] },
    { at: NOW - DAY + 4, session: 's1', event: 'write', shown: [] },
    { at: NOW - DAY, session: 's3', event: 'start', shown: ['m2', 'm1'] },
  ])
  f.store.observe('m1', 's1', 'surfaced_in', NOW - DAY)
  f.store.observe('m1', 's1', 'used_in', NOW - DAY + 10)
  f.store.observe('m2', 's2', 'used_in', NOW - DAY + 10)
  f.store.observe('m2', 's3', 'surfaced_in', NOW - DAY)
  f.store.observe('m2', 's3', 'used_in', NOW - DAY + 10)

  const r = report(f)
  assert.deepEqual(r.surfaces.prompt, { shown: 4, used: 2 })
  assert.deepEqual(r.surfaces.ask, { shown: 1, used: null })
  assert.deepEqual(r.surfaces.start, { shown: 2, used: 1 })
  assert.deepEqual(r.overall, { shown: 7, used: 3 })
  assert.equal(r.unmatchedUses, 0)
  assert.equal(r.surfacedEdges, 2)

  const text = renderRecallReport(r).join('\n')
  assert.match(text, /prompt\s+shown 4\s+used 2\s+50\.0%/)
  assert.match(text, /session start\s+shown 2\s+used 1\s+50\.0%/)
  assert.match(text, /ask\s+shown 1\s+used not recorded/)
  assert.match(text, /overall\s+shown 7\s+used 3\s+42\.9%/)
  assert.ok(text.includes(LOWER_BOUND_NOTE))
})

test('a use is counted only against a logged prompt showing of that memory to that session', () => {
  const f = fixture()
  addMemory(f.store, 'm1')
  writeLog(path.join(f.dataDir, RECALL_LOG), [{ at: NOW - DAY, session: 's1', event: 'prompt', shown: ['m1'] }])
  f.store.observe('m1', 's1', 'used_in', NOW - DAY + 10)
  f.store.observe('m1', 's9', 'used_in', NOW - DAY + 10)
  const r = report(f)
  assert.equal(r.surfaces.prompt.used, 1)
  assert.equal(r.unmatchedUses, 1)
})

test('a use in a session shown the memory at start and at a prompt counts once, to the prompt first', () => {
  const f = fixture()
  addMemory(f.store, 'm1')
  writeLog(path.join(f.dataDir, RECALL_LOG), [
    { at: NOW - DAY, session: 's1', event: 'start', shown: ['m1'] },
    { at: NOW - DAY + 1, session: 's1', event: 'prompt', shown: ['m1'] },
  ])
  f.store.observe('m1', 's1', 'used_in', NOW - DAY + 10)
  const r = report(f)
  assert.deepEqual(r.surfaces.prompt, { shown: 1, used: 1 })
  assert.deepEqual(r.surfaces.start, { shown: 1, used: 0 })
  assert.equal(r.unmatchedUses, 0)
})

test('a use matched only by a session start showing counts to session start, not as unmatched', () => {
  const f = fixture()
  addMemory(f.store, 'm1')
  writeLog(path.join(f.dataDir, RECALL_LOG), [{ at: NOW - DAY, session: 's1', event: 'start', shown: ['m1'] }])
  f.store.observe('m1', 's1', 'used_in', NOW - DAY + 10)
  f.store.observe('m1', 's1', 'used_in', NOW - DAY + 20)
  const r = report(f)
  assert.deepEqual(r.surfaces.start, { shown: 1, used: 1 })
  assert.equal(r.unmatchedUses, 1, 'one showing grades at most one use')
})

test('the window cuts log rows and edges at --since', () => {
  const f = fixture()
  addMemory(f.store, 'm1')
  writeLog(path.join(f.dataDir, RECALL_LOG), [
    { at: SINCE - 1, session: 's1', event: 'prompt', shown: ['m1'] },
    { at: SINCE - 1, session: 's1', event: 'ask', shown: ['m1'] },
    { at: SINCE + 1, session: 's1', event: 'prompt', shown: ['m1'] },
    { at: SINCE + 2, session: 's1', event: 'prompt', shown: ['m1'] },
  ])
  // Two uses before the window and one inside it: the edge straddles, so only its last use is known to fall inside.
  f.store.observe('m1', 's1', 'used_in', SINCE - 10)
  f.store.observe('m1', 's1', 'used_in', SINCE - 5)
  f.store.observe('m1', 's1', 'used_in', SINCE + 5)
  // Entirely before the window.
  f.store.observe('m1', 's0', 'used_in', SINCE - 100)

  const r = report(f)
  assert.deepEqual(r.surfaces.prompt, { shown: 2, used: 1 })
  assert.equal(r.surfaces.ask.shown, 0)
  assert.equal(r.straddling, 1)
  assert.equal(r.unmatchedUses, 0)
})

test('never used: shown at least 5 times at prompts in the window, no use, top N by shown', () => {
  const f = fixture()
  for (const id of ['four', 'five', 'six', 'used', 'askOnly']) addMemory(f.store, id, `name of ${id}`)
  const shows = (id: string, n: number, event: Row['event'] = 'prompt') =>
    Array.from({ length: n }, (_, i): Row => ({ at: NOW - DAY + i, session: `s-${id}-${i}`, event, shown: [id] }))
  writeLog(path.join(f.dataDir, RECALL_LOG), [
    ...shows('four', 4),
    ...shows('five', 5),
    ...shows('six', 6),
    ...shows('used', 9),
    ...shows('askOnly', 7, 'ask'),
    // Old showings do not count toward the threshold.
    { at: SINCE - 1, session: 'old', event: 'prompt', shown: ['four'] },
  ])
  f.store.observe('used', 's-used-3', 'used_in', NOW - DAY + 100)

  const r = report(f)
  assert.deepEqual(r.neverUsed, [
    { id: 'six', name: 'name of six', shown: 6 },
    { id: 'five', name: 'name of five', shown: 5 },
  ])
  const text = renderRecallReport(r).join('\n')
  assert.match(text, /6\s+name of six\s+\(six\)/)

  const f2 = fixture()
  addMemory(f2.store, 'a')
  addMemory(f2.store, 'b')
  writeLog(path.join(f2.dataDir, RECALL_LOG), [...Array(5)].flatMap((_, i): Row[] => [{ at: NOW - DAY + i, session: `s${i}`, event: 'prompt', shown: ['a', 'b'] }]))
  assert.equal(report(f2, 1).neverUsed.length, 1)
})

test('empty: a missing recall.jsonl and no database print zeros, not an error', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'recall-report-'))
  dirs.push(root)
  const r = recallReport({ dataDir: path.join(root, 'nope'), dbFile: path.join(root, 'none.sqlite'), since: SINCE, top: 10 })
  assert.deepEqual(r.surfaces.prompt, { shown: 0, used: 0 })
  assert.deepEqual(r.overall, { shown: 0, used: 0 })
  assert.deepEqual(r.neverUsed, [])
  const text = renderRecallReport(r).join('\n')
  assert.match(text, /prompt\s+shown 0\s+used 0\s+0\.0%/)
  assert.ok(text.includes(LOWER_BOUND_NOTE))
  assert.deepEqual(fs.readdirSync(root), [], 'nothing is created')
})

test('empty: an empty recall.jsonl reads as no rows', () => {
  const f = fixture()
  fs.writeFileSync(path.join(f.dataDir, RECALL_LOG), '')
  const r = report(f)
  assert.equal(r.overall.shown, 0)
  assert.equal(r.log.rows, 0)
})

test('the rotated log is read too, and an unreadable line is counted, not fatal', () => {
  const f = fixture()
  addMemory(f.store, 'm1')
  const file = path.join(f.dataDir, RECALL_LOG)
  writeLog(`${file}.1`, [{ at: NOW - 2 * DAY, session: 's1', event: 'prompt', shown: ['m1'] }])
  writeLog(file, [{ at: NOW - DAY, session: 's1', event: 'prompt', shown: ['m1'] }])
  fs.appendFileSync(file, '{"at": 1, broken\n')
  const r = report(f)
  assert.equal(r.surfaces.prompt.shown, 2)
  assert.deepEqual(r.log.files, [`${RECALL_LOG}.1`, RECALL_LOG])
  assert.equal(r.log.skipped, 1)
  assert.match(renderRecallReport(r).join('\n'), /1 unreadable line/)
})

test('read-only: the report changes neither the log nor the database', () => {
  const f = fixture()
  addMemory(f.store, 'm1')
  const file = path.join(f.dataDir, RECALL_LOG)
  writeLog(file, [{ at: NOW - DAY, session: 's1', event: 'prompt', shown: ['m1'] }])
  f.store.observe('m1', 's1', 'used_in', NOW - DAY + 1)
  f.db.close()
  const before = fs.readFileSync(f.dbFile)
  const listing = fs.readdirSync(f.root, { recursive: true }).sort()
  recallReport({ dataDir: f.dataDir, dbFile: f.dbFile, since: SINCE, top: 10 })
  assert.deepEqual(fs.readFileSync(f.dbFile), before)
  assert.deepEqual(fs.readdirSync(f.root, { recursive: true }).sort(), listing)
})

test('read-only: a checkpointed WAL database gets no -wal or -shm beside it', () => {
  const f = fixture()
  f.db.pragma('journal_mode = WAL')
  addMemory(f.store, 'm1')
  f.store.observe('m1', 's1', 'used_in', NOW - DAY)
  f.db.close()
  const listing = fs.readdirSync(f.root).sort()
  assert.ok(!listing.some((n) => n.endsWith('-wal')), 'closing checkpoints the WAL away')
  const r = recallReport({ dataDir: f.dataDir, dbFile: f.dbFile, since: SINCE, top: 10 })
  assert.equal(r.unmatchedUses, 1, 'the edge was read')
  assert.deepEqual(fs.readdirSync(f.root).sort(), listing)
})

test('read-only: with a writer open on a WAL database, the report reads its unflushed frames and leaves the files alone', () => {
  const f = fixture()
  f.db.pragma('journal_mode = WAL')
  f.db.pragma('wal_autocheckpoint = 0')
  addMemory(f.store, 'm1')
  writeLog(path.join(f.dataDir, RECALL_LOG), [{ at: NOW - DAY, session: 's1', event: 'prompt', shown: ['m1'] }])
  f.store.observe('m1', 's1', 'used_in', NOW - DAY + 1)
  const listing = fs.readdirSync(f.root).sort()
  assert.ok(listing.some((n) => n.endsWith('-wal')) && listing.some((n) => n.endsWith('-shm')), 'the writer holds both side files')
  const main = fs.readFileSync(f.dbFile)

  const r = recallReport({ dataDir: f.dataDir, dbFile: f.dbFile, since: SINCE, top: 10 })
  assert.deepEqual(r.surfaces.prompt, { shown: 1, used: 1 }, 'the use is only in the WAL, and was read')
  assert.deepEqual(fs.readFileSync(f.dbFile), main)
  assert.deepEqual(fs.readdirSync(f.root).sort(), listing)
  f.store.observe('m1', 's2', 'used_in', NOW)
  f.db.close()
})

test('--since takes a duration in hours or days, or an ISO time', () => {
  assert.equal(parseSince('7d', NOW), NOW - 7 * DAY)
  assert.equal(parseSince('12h', NOW), NOW - 12 * 60 * 60 * 1000)
  assert.equal(parseSince('2026-11-01T00:00:00Z', NOW), Date.parse('2026-11-01T00:00:00Z'))
  assert.equal(parseSince('soon', NOW), undefined)
  assert.equal(parseSince('0d', NOW), undefined)
})
