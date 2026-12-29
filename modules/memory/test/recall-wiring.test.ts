import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import fs from 'node:fs'
import path from 'node:path'

import { MemoryStore, hashContent } from '../server/store.js'
import { toCandidate as promptCandidate } from '../server/recall.js'
import { buildSessionContext, toCandidate as startCandidate } from '../server/sessionContext.js'
import { INHERITED_WEIGHTS, usageBonus } from '../server/rank.js'
import { lexicalSeed } from '../server/seed.js'
import { onSessionEnd, onSessionStart } from '../server/on-session.js'
import { gradeShown, rememberShown } from '../server/surfacing.js'
import { fixture, logRows, prompt } from './engagement-fixture.js'
import type { Memory, Shape } from '../server/types.js'

const schema = fs.readFileSync(path.join(import.meta.dirname, '..', 'schema.sql'), 'utf-8')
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
    // Old enough to be past the grace period, so decay is live.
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

test('A1: prompt recall and session start count the same usage for the same edges: used, not shown', () => {
  const s = store()
  const m = add(s, 'clean-checkout')
  for (const sess of ['s1', 's2', 's3', 's4']) s.observe(m.id, sess, 'surfaced_in', NOW - DAY)
  s.observe(m.id, 's2', 'used_in', NOW - DAY)

  const { prompt, start } = both(s, m)
  assert.equal(prompt.usageBonus, usageBonus([NOW - DAY], NOW), 'one use, four showings')
  assert.equal(start.usageBonus, prompt.usageBonus)
})

test('A2: coldness counts from the last showing, usage from use, in both builders', () => {
  const s = store()
  const m = add(s, 'clean-checkout')
  s.observe(m.id, 's1', 'used_in', NOW - 300 * DAY)
  s.observe(m.id, 's9', 'surfaced_in', NOW - DAY)

  const { prompt, start } = both(s, m)
  const shownYesterday = 1 - Math.pow(0.5, 1 / 60)
  assert.ok(Math.abs(prompt.decayPenalty - shownYesterday * 0.4) < 1e-9, 'warm: shown yesterday (feedback is damped)')
  assert.equal(start.decayPenalty, prompt.decayPenalty)
  assert.equal(prompt.usageBonus, usageBonus([NOW - 300 * DAY], NOW))
  assert.equal(start.usageBonus, prompt.usageBonus)
})

test('A3: the first Stop grades what session start showed, alongside what the prompt showed', async () => {
  const { store, ctx, dataDir, add: addTo } = fixture()
  addTo('release-from-clean-checkout', CONTENT, { shape: 'feedback' as Shape, description: 'How to cut a release' })
  const started = (await onSessionStart({ session_id: 's1' }, ctx)) as { additionalContext?: string } | undefined
  assert.match(started?.additionalContext ?? '', /release-from-clean-checkout/)
  assert.match(prompt(ctx, 'what is the pricing calculator idea again?'), /idea-acme-pricing-calculator/)

  const reply =
    'I will run the release script from a clean checkout so the build stamps the right commit, ' +
    'then wire the pricing calculator for Acme that quotes orders from live stock levels.'
  const used = gradeShown(store, dataDir, 's1', reply, Date.now()).sort()
  assert.deepEqual(used, ['idea-acme-pricing-calculator-id', 'release-from-clean-checkout-id'], 'neither surface overwrote the other')
  assert.deepEqual(gradeShown(store, dataDir, 's1', reply, Date.now()), [], 'each showing is graded once')
})

const startFile = (dataDir: string, session: string) => path.join(dataDir, 'shown', `${session}.start.json`)

test('A3: what session start showed is graded at every Stop, and each memory is credited once', async () => {
  const { store, ctx, dataDir, add: addTo } = fixture()
  addTo('release-from-clean-checkout', CONTENT, { shape: 'feedback' as Shape, description: 'How to cut a release' })
  await onSessionStart({ session_id: 's1' }, ctx)
  const release = 'I will run the release script from a clean checkout so the build stamps the right commit.'

  assert.deepEqual(gradeShown(store, dataDir, 's1', 'Looking at the tests first.', Date.now()), [])
  assert.deepEqual(gradeShown(store, dataDir, 's1', 'Now the changelog.', Date.now()), [])
  assert.deepEqual(gradeShown(store, dataDir, 's1', release, Date.now()), ['release-from-clean-checkout-id'], 'used at the third Stop')
  assert.deepEqual(gradeShown(store, dataDir, 's1', release, Date.now()), [], 'credited once per session')
  const uses = store.observedEdges('release-from-clean-checkout-id').filter((e) => e.rel === 'used_in')
  assert.equal(uses.length, 1)
  assert.equal(uses[0]!.count, 1)
})

test('A3: session end removes the start file', async () => {
  const { ctx, dataDir, add: addTo } = fixture()
  addTo('release-from-clean-checkout', CONTENT, { shape: 'feedback' as Shape, description: 'How to cut a release' })
  await onSessionStart({ session_id: 's1' }, ctx)
  assert.ok(fs.existsSync(startFile(dataDir, 's1')))
  onSessionEnd({ session_id: 's1' }, ctx)
  assert.ok(!fs.existsSync(startFile(dataDir, 's1')))
})

test('A3: session start removes start files left by sessions that never ended', async () => {
  const { ctx, dataDir } = fixture()
  const shown = { at: Date.now(), memories: [{ id: 'm', name: 'm', text: 'm' }] }
  rememberShown(dataDir, 'abandoned', shown, 'start')
  rememberShown(dataDir, 'recent', shown, 'start')
  const old = new Date(Date.now() - 3 * DAY)
  fs.utimesSync(startFile(dataDir, 'abandoned'), old, old)
  await onSessionStart({ session_id: 's2' }, ctx)
  assert.ok(!fs.existsSync(startFile(dataDir, 'abandoned')), 'older than two days')
  assert.ok(fs.existsSync(startFile(dataDir, 'recent')))
})

test('A3 and C1: session start logs what it showed to recall.jsonl, in the prompt rows\' format', async () => {
  const { ctx, dataDir, add: addTo } = fixture()
  addTo('release-from-clean-checkout', CONTENT, { shape: 'feedback' as Shape, description: 'How to cut a release' })
  addTo('always-sign-commits', 'Sign every commit.', { shape: 'feedback' as Shape, pinned: true })
  await onSessionStart({ session_id: 's1' }, ctx)
  prompt(ctx, 'what is the pricing calculator idea again?')

  const rows = logRows(dataDir)
  const start = rows.filter((r) => r.event === 'start')
  assert.equal(start.length, 1)
  assert.equal(start[0].session, 's1')
  assert.deepEqual([...start[0].shown].sort(), ['always-sign-commits-id', 'release-from-clean-checkout-id'], 'standing and ranked')
  const promptRow = rows.find((r) => r.event === 'prompt')
  const keys = (r: object) => Object.keys(r).filter((k) => !['pass', 'degraded', 'belowRelativeSim'].includes(k)).sort()
  assert.deepEqual(keys(start[0]), keys(promptRow))
})

test('A4: a memory edited recently is exempt from decay in both builders; an old edit is not', () => {
  const s = store()
  const recent = add(s, 'edited-recently')
  const stale = add(s, 'edited-long-ago')
  s.observe(recent.id, 's1', 'edited_in', NOW - 5 * DAY)
  s.observe(stale.id, 's1', 'edited_in', NOW - 90 * DAY)

  for (const sigs of Object.values(both(s, recent))) assert.equal(sigs.decayPenalty, 0, 'recently acted on')
  for (const sigs of Object.values(both(s, stale))) assert.ok(sigs.decayPenalty > 0, 'outside the window, coldness applies')
})

test('A3: a pinned feedback memory appears only in the standing block at session start, even when that block drops it', () => {
  const s = store()
  const pinned = add(s, 'pinned-feedback', { pinned: true, authoredAt: NOW - DAY, ingestedAt: NOW - DAY })
  add(s, 'plain-feedback')

  const built = buildSessionContext({ store: s, asOf: NOW })
  assert.equal(built.included.filter((id) => id === pinned.id).length, 1)
  const [standing, ranked] = built.text.split('memories for this session')
  assert.match(standing!, /pinned-feedback/)
  assert.doesNotMatch(ranked ?? '', /pinned-feedback/)
  assert.match(ranked ?? '', /plain-feedback/)

  const squeezed = buildSessionContext({ store: s, asOf: NOW, standingBudgetBytes: 1 })
  assert.equal(squeezed.standingDropped, 1)
  assert.ok(!squeezed.included.includes(pinned.id), 'a dropped standing memory does not move to the ranked block')
})
