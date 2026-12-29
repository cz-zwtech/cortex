import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { MemoryStore, hashContent } from '../server/store.js'
import { toCandidate as promptCandidate } from '../server/recall.js'
import { toCandidate as startCandidate } from '../server/sessionContext.js'
import { INHERITED_WEIGHTS, WASTE_WINDOW, boundedSignals, rankCandidates, usageBonus, wasteRatio } from '../server/rank.js'
import { lexicalSeed } from '../server/seed.js'
import { gradeShown } from '../server/surfacing.js'
import type { Memory, Shape, UseEvent } from '../server/types.js'

const schemaPath = path.join(import.meta.dirname, '..', 'schema.sql')
const schema = fs.readFileSync(schemaPath, 'utf-8')
const NOW = 1_800_000_000_000
const DAY = 24 * 60 * 60 * 1000

const store = () => {
  const db = new Database(':memory:')
  db.exec(schema)
  return new MemoryStore(db)
}

const CONTENT = 'Always run the release script from a clean checkout so the build stamps the right commit.'

const add = (s: MemoryStore, id: string, over: Partial<Memory> = {}): Memory => {
  s.upsert({
    id,
    source: `/mem/${id}.md`,
    name: id,
    description: '',
    content: CONTENT,
    shape: 'feedback' as Shape,
    authorship: 'authored',
    scope: 'user',
    pinned: false,
    protected: false,
    machine: 'node-a',
    authoredAt: NOW - 400 * DAY,
    ingestedAt: NOW - 400 * DAY,
    outcome: '',
    outcomeText: '',
    contentHash: hashContent(id, '', CONTENT),
    ...over,
  } as never)
  return s.get(id) as Memory
}

const both = (s: MemoryStore, m: Memory) => ({
  prompt: promptCandidate(m, 'release script', { store: s, seeds: [lexicalSeed(s)], asOf: NOW }, 'seed', 0, undefined).signals,
  start: startCandidate(m, { store: s, asOf: NOW }, INHERITED_WEIGHTS).signals,
})

const times = (n: number, at: number) => Array.from({ length: n }, () => at)

// ── B1: usage is base-level activation over use events ──────────────────────

test('B1: one use yesterday beats ten uses two hundred days ago', () => {
  assert.ok(usageBonus([NOW - DAY], NOW) > usageBonus(times(10, NOW - 200 * DAY), NOW))
})

test('B1: usage is clamped to [0, 1], and no use is no bonus', () => {
  assert.equal(usageBonus([], NOW), 0)
  assert.equal(usageBonus(times(10_000, NOW), NOW), 1)
  assert.equal(usageBonus([NOW - 5 * 365 * DAY], NOW), 0, 'one use five years ago')
  for (const n of [1, 3, 30, 300]) {
    for (const age of [0, DAY, 30 * DAY, 400 * DAY]) {
      const u = usageBonus(times(n, NOW - age), NOW)
      assert.ok(u >= 0 && u <= 1, `${n} uses ${age / DAY} days old gave ${u}`)
    }
  }
})

test('B1: a use after asOf does not count, so a past ranking can be recomputed', () => {
  assert.equal(usageBonus([NOW + DAY], NOW), 0)
})

test('B1: observe records each showing and use as an event, not only a count', () => {
  const s = store()
  const m = add(s, 'clean-checkout')
  s.observe(m.id, 's1', 'used_in', NOW - 3 * DAY)
  s.observe(m.id, 's1', 'used_in', NOW - 2 * DAY)
  s.observe(m.id, 's1', 'surfaced_in', NOW - DAY)
  s.observe(m.id, 's1', 'edited_in', NOW - DAY)
  const events = s.useEvents([m.id])
  assert.deepEqual(
    events.map((e) => [e.rel, e.at]),
    [
      ['used_in', NOW - 3 * DAY],
      ['used_in', NOW - 2 * DAY],
      ['surfaced_in', NOW - DAY],
    ],
  )
})

test('B1: both builders agree, and the recent single use ranks above the many old ones', () => {
  const s = store()
  const recent = add(s, 'used-yesterday')
  const old = add(s, 'used-long-ago')
  s.observe(recent.id, 's1', 'used_in', NOW - DAY)
  for (let i = 0; i < 10; i++) s.observe(old.id, `old-${i}`, 'used_in', NOW - 200 * DAY)

  const r = both(s, recent)
  const o = both(s, old)
  assert.equal(r.start.usageBonus, r.prompt.usageBonus)
  assert.equal(o.start.usageBonus, o.prompt.usageBonus)
  assert.equal(r.prompt.usageBonus, usageBonus([NOW - DAY], NOW))
  assert.ok(r.prompt.usageBonus > o.prompt.usageBonus)
  assert.ok(boundedSignals(r.prompt) && boundedSignals(o.start))
})

test('B1: use recency and authored recency stay separate clocks', () => {
  const s = store()
  const newer = add(s, 'written-last-week', { authoredAt: NOW - 7 * DAY, ingestedAt: NOW - 7 * DAY })
  const older = add(s, 'written-last-year')
  for (const m of [newer, older]) s.observe(m.id, 's1', 'used_in', NOW - 2 * DAY)
  const n = both(s, newer).prompt
  const o = both(s, older).prompt
  assert.equal(n.usageBonus, o.usageBonus, 'usage does not read authored time')
  assert.ok(n.recencyBonus > o.recencyBonus, 'recency does not read use time')
})

// ── B1: the schema addition on an existing database ─────────────────────────

/** The schema as it was before use_events: what an existing database holds. */
const oldSchema = schema.replace(/CREATE TABLE IF NOT EXISTS use_events[\s\S]*?\);\s*/, '').replace(/CREATE INDEX IF NOT EXISTS idx_use_events\w*[^;]*;\s*/g, '')

const hasTable = (db: Database.Database, name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)

test('B1 migration: opening a database made without use_events creates it and its index', () => {
  assert.ok(!/use_events/.test(oldSchema), 'the old schema really lacks the table')
  const db = new Database(':memory:')
  db.exec(oldSchema)
  assert.ok(!hasTable(db, 'use_events'))
  MemoryStore.applySchema(db, schemaPath)
  assert.ok(hasTable(db, 'use_events'))
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND tbl_name = 'use_events'").get(), 'indexed')
  const s = new MemoryStore(db)
  const m = add(s, 'clean-checkout')
  s.observe(m.id, 's1', 'used_in', NOW)
  assert.equal(s.useEvents([m.id]).length, 1, 'and observe writes to it')
})

test('B1 backfill: existing edges become events spread from first_at to last_at, once', () => {
  const db = new Database(':memory:')
  db.exec(oldSchema)
  const put = db.prepare('INSERT INTO observed_edges (src, dst, rel, count, first_at, last_at) VALUES (?,?,?,?,?,?)')
  put.run('m1', 's1', 'used_in', 3, NOW - 10 * DAY, NOW - 2 * DAY)
  put.run('m1', 's2', 'used_in', 1, NOW - 5 * DAY, NOW - 4 * DAY)
  put.run('m1', 's1', 'surfaced_in', 2, NOW - 10 * DAY, NOW - 3 * DAY)
  put.run('m1', 's1', 'edited_in', 4, NOW - 10 * DAY, NOW - DAY)

  MemoryStore.applySchema(db, schemaPath)
  MemoryStore.applySchema(db, schemaPath)
  const s = new MemoryStore(db)
  const got = s.useEvents(['m1']).map((e) => `${e.at - NOW} ${e.session} ${e.rel}`).sort()
  const want = [
    [-10, 's1', 'used_in'],
    [-6, 's1', 'used_in'],
    [-2, 's1', 'used_in'],
    [-4, 's2', 'used_in'],
    [-10, 's1', 'surfaced_in'],
    [-3, 's1', 'surfaced_in'],
  ].map(([d, sess, rel]) => `${(d as number) * DAY} ${sess} ${rel}`)
  assert.deepEqual(got, want.sort(), 'count events from first_at to last_at; a single one at last_at; edited_in is not an event')
  assert.equal((db.prepare('SELECT COUNT(*) n FROM observed_edges').get() as { n: number }).n, 4, 'the edges themselves are untouched')
})

test('B1: deleting a memory with its history removes its events too', () => {
  const s = store()
  const m = add(s, 'clean-checkout')
  s.observe(m.id, 's1', 'used_in', NOW)
  s.deleteCascade(m.id)
  assert.deepEqual(s.useEvents([m.id]), [])
})

// ── C2: shown but never used ────────────────────────────────────────────────

const ev = (session: string, rel: UseEvent['rel'], at: number, source: UseEvent['source'] = 'observed'): UseEvent => ({ memory: 'm', session, rel, at, source })

/** n showings, one session each, a day apart; the sessions in `used` also used it. */
const showings = (n: number, used: Set<number> = new Set()): UseEvent[] =>
  Array.from({ length: n }, (_, i) => {
    const at = NOW - (n - i) * DAY
    return [ev(`s${i}`, 'surfaced_in', at), ...(used.has(i) ? [ev(`s${i}`, 'used_in', at + 1000)] : [])]
  }).flat()

/** No showing predates graded_sessions, so only a Stop grades one. */
const NO_HISTORY = -Infinity

/** Every session's Stop has run after all its showings. */
const wasteOfGraded = (events: UseEvent[]) => wasteRatio(events, new Map(events.map((e) => [e.session, NOW])), NO_HISTORY, NOW)

test('C2: waste is 0 below five showings, however unused', () => {
  assert.equal(wasteOfGraded(showings(4)), 0)
  assert.equal(wasteOfGraded([]), 0)
  assert.equal(wasteOfGraded(showings(5)), 1)
})

test('C2: waste is the unused share of the showings', () => {
  assert.equal(wasteOfGraded(showings(10, new Set([0, 2, 4, 6, 8]))), 0.5)
  assert.equal(wasteOfGraded(showings(5, new Set([0, 1, 2, 3, 4]))), 0)
})

test('C2: only the last twenty showings count', () => {
  const lateUse = new Set(Array.from({ length: 20 }, (_, i) => i + 10))
  assert.equal(WASTE_WINDOW, 20)
  assert.equal(wasteOfGraded(showings(30, lateUse)), 0, 'ten old unused showings fell out of the window')
})

test('C2: a use credits the showing before it in that session, not an earlier one', () => {
  const events = [
    ...showings(4),
    ev('s9', 'surfaced_in', NOW - 3 * 60 * 60 * 1000),
    ev('s9', 'surfaced_in', NOW - 2 * 60 * 60 * 1000),
    ev('s9', 'used_in', NOW - 60 * 60 * 1000),
  ].sort((a, b) => a.at - b.at)
  assert.equal(wasteOfGraded(events), 5 / 6)
})

test('C2: a session with no Stop yet contributes nothing to waste', () => {
  const events = showings(6, new Set([0]))
  const graded = (except: string[]) => new Map(events.filter((e) => !except.includes(e.session)).map((e) => [e.session, NOW]))
  assert.equal(wasteRatio(events, graded([]), NO_HISTORY, NOW), 5 / 6)
  assert.equal(wasteRatio(events, graded(['s5']), NO_HISTORY, NOW), 4 / 5, 's5 is pending, not unused')
  assert.equal(wasteRatio(events, new Map(), NO_HISTORY, NOW), 0, 'nothing graded, nothing judged')
  assert.equal(wasteRatio(showings(5), graded(['s4']), NO_HISTORY, NOW), 0, 'the five-showing floor counts graded showings only')
})

test('C2: a showing after its session\'s last Stop is pending; one before it is graded, start showings included', () => {
  const HOUR = 60 * 60 * 1000
  const events = [...showings(4, new Set([0])), ev('x', 'surfaced_in', NOW - 3 * HOUR), ev('x', 'surfaced_in', NOW - HOUR)].sort((a, b) => a.at - b.at)
  const gradedAt = (x: number) => new Map([...['s0', 's1', 's2', 's3'].map((id): [string, number] => [id, NOW]), ['x', x]])
  assert.equal(wasteRatio(events, gradedAt(NOW - 2 * HOUR), NO_HISTORY, NOW), 4 / 5, 'the later showing waits for its Stop')
  assert.equal(wasteRatio(events, gradedAt(NOW), NO_HISTORY, NOW), 5 / 6)
})

test('C2: showings more than a day before graded_sessions existed count as graded; later ones wait for a Stop', () => {
  const HOUR = 60 * 60 * 1000
  const since = NOW - 3 * DAY
  const events = [
    ...showings(4, new Set([0])),
    ev('x', 'surfaced_in', since - DAY - HOUR),
    ev('x', 'surfaced_in', since - HOUR),
    ev('x', 'surfaced_in', since + HOUR),
  ].sort((a, b) => a.at - b.at)
  const base = new Map(['s0', 's1', 's2', 's3'].map((id): [string, number] => [id, NOW]))
  assert.equal(wasteRatio(events, base, since, NOW), 4 / 5, 'only the showing a day and more before counts')
  assert.equal(wasteRatio(events, new Map([...base, ['x', NOW]]), since, NOW), 6 / 7, 'a Stop grades the other two')
})

test('C2: graded_sessions_since is written at open, once, and survives a reopen', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'graded-since-')), 'memory.db')
  const open = () => {
    const db = new Database(file)
    MemoryStore.applySchema(db, schemaPath)
    return db
  }
  const before = Date.now()
  const first = open()
  const since = new MemoryStore(first).gradedSessionsSince()
  first.close()
  assert.ok(since >= before && since <= Date.now())

  const again = open()
  assert.equal(new MemoryStore(again).gradedSessionsSince(), since)
  assert.equal((again.prepare("SELECT COUNT(*) AS n FROM meta WHERE key = 'graded_sessions_since'").get() as { n: number }).n, 1)
  again.close()
})

test('C2: after a Stop, its showings count toward waste, in both builders', () => {
  const s = store()
  const m = add(s, 'shown-five-times')
  for (let i = 0; i < 5; i++) s.observe(m.id, `w${i}`, 'surfaced_in', NOW - (5 - i) * DAY)
  for (const sigs of Object.values(both(s, m))) assert.equal(sigs.wastePenalty, 0, 'no Stop has graded them')

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'waste-'))
  for (let i = 0; i < 5; i++) gradeShown(s, dataDir, `w${i}`, 'Looking at the tests first.', NOW - (5 - i) * DAY + 1000)
  for (const sigs of Object.values(both(s, m))) assert.equal(sigs.wastePenalty, 1)
})

test('C2: waste weighs 0.1, subtracts, is unvalidated, and leaves the ceiling alone', () => {
  assert.equal(INHERITED_WEIGHTS.waste, 0.1)
  assert.equal(INHERITED_WEIGHTS.unvalidated, true)
  assert.equal(INHERITED_WEIGHTS.usage, 0.2, 'usage weight unchanged')
  const s = store()
  const m = add(s, 'clean-checkout')
  const base = promptCandidate(m, 'release script', { store: s, seeds: [lexicalSeed(s)], asOf: NOW }, 'seed', 0, undefined)
  const [plain] = rankCandidates([base], { asOf: NOW })
  const [wasted] = rankCandidates([{ ...base, signals: { ...base.signals, wastePenalty: 1 } }], { asOf: NOW })
  assert.ok(Math.abs(plain!.score - wasted!.score - 0.1) < 1e-9)
  assert.ok(boundedSignals({ ...base.signals, wastePenalty: 1 }))
  assert.equal(boundedSignals({ ...base.signals, wastePenalty: 1.5 }), false)
})

const showUnused = (s: MemoryStore, m: Memory, n: number) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'waste-'))
  for (let i = 0; i < n; i++) {
    s.observe(m.id, `w${i}`, 'surfaced_in', NOW - (n - i) * DAY)
    gradeShown(s, dataDir, `w${i}`, 'Looking at the tests first.', NOW - (n - i) * DAY + 1000)
  }
}

test('C2: both builders agree on waste, and it needs five showings', () => {
  const s = store()
  const five = add(s, 'shown-five-times')
  const four = add(s, 'shown-four-times')
  showUnused(s, five, 5)
  showUnused(s, four, 4)
  const a = both(s, five)
  assert.equal(a.prompt.wastePenalty, 1)
  assert.equal(a.start.wastePenalty, a.prompt.wastePenalty)
  const b = both(s, four)
  assert.equal(b.prompt.wastePenalty, 0)
  assert.equal(b.start.wastePenalty, 0)
})

for (const [name, over, rule] of [
  ['pinned (standing)', { pinned: true }, false],
  ['protected', { protected: true }, false],
  ['a thread', { shape: 'thread' as Shape }, false],
  ['a rule', {}, true],
] as const) {
  test(`C2: ${name} never gets a waste penalty, in either builder`, () => {
    const s = store()
    const m = add(s, 'exempt-memory', over)
    if (rule) s.setRule(m.id, { enforce: 'remind' } as never)
    showUnused(s, m, 10)
    for (const sigs of Object.values(both(s, m))) assert.equal(sigs.wastePenalty, 0)
  })
}

// ── B1 and C2: backfilled events are marked, and only usage reads them ──────

const sources = (db: Database.Database) =>
  (db.prepare('SELECT rel, source FROM use_events ORDER BY rel, source').all() as { rel: string; source: string }[]).map((r) => `${r.rel} ${r.source}`)

test('B1: events observe writes are observed; events the backfill spreads are backfill', () => {
  const db = new Database(':memory:')
  db.exec(oldSchema)
  db.prepare('INSERT INTO observed_edges (src, dst, rel, count, first_at, last_at) VALUES (?,?,?,?,?,?)').run('m1', 's1', 'surfaced_in', 2, NOW - 3 * DAY, NOW - DAY)
  MemoryStore.applySchema(db, schemaPath)
  new MemoryStore(db).observe('m1', 's2', 'used_in', NOW)
  assert.deepEqual(sources(db), ['surfaced_in backfill', 'surfaced_in backfill', 'used_in observed'])
})

test('B1 migration: a use_events table made without source gains it, and its rows read as observed', () => {
  const db = new Database(':memory:')
  db.exec(oldSchema)
  db.exec('CREATE TABLE use_events (memory TEXT NOT NULL, session TEXT NOT NULL, rel TEXT NOT NULL, at INTEGER NOT NULL)')
  db.prepare('INSERT INTO use_events (memory, session, rel, at) VALUES (?,?,?,?)').run('m1', 's1', 'used_in', NOW)
  MemoryStore.applySchema(db, schemaPath)
  MemoryStore.applySchema(db, schemaPath)
  const s = new MemoryStore(db)
  assert.deepEqual(s.useEvents(['m1']).map((e) => e.source), ['observed'])
  s.observe('m1', 's2', 'used_in', NOW)
  assert.deepEqual(sources(db), ['used_in observed', 'used_in observed'])
})

test('C2: backfilled showings and uses do not count toward waste', () => {
  const backfilled = showings(10).map((e) => ({ ...e, source: 'backfill' as const }))
  assert.equal(wasteOfGraded(backfilled), 0, 'ten backfilled unused showings are not judged')
  const mixed = [...backfilled, ...showings(5)].sort((a, b) => a.at - b.at)
  assert.equal(wasteOfGraded(mixed), 1, 'the five observed showings are')
})

test('B1 and C2: on a backfilled database, usage reads the spread uses and waste ignores the spread showings', () => {
  const db = new Database(':memory:')
  db.exec(oldSchema)
  const s = new MemoryStore(db)
  const m = add(s, 'long-lived')
  const put = db.prepare('INSERT INTO observed_edges (src, dst, rel, count, first_at, last_at) VALUES (?,?,?,?,?,?)')
  put.run(m.id, 's1', 'surfaced_in', 10, NOW - 20 * DAY, NOW - 2 * DAY)
  put.run(m.id, 's1', 'used_in', 1, NOW - 2 * DAY, NOW - 2 * DAY)
  MemoryStore.applySchema(db, schemaPath)
  const sigs = both(s, m)
  assert.equal(sigs.prompt.usageBonus, usageBonus([NOW - 2 * DAY], NOW))
  assert.equal(sigs.prompt.wastePenalty, 0)
  assert.equal(sigs.start.wastePenalty, 0)
})
