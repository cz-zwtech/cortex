/**
 * The prompt-time floor: the strict floor and the relative cut, both off by
 * default so explicit recall and write-time checks keep today's behaviour.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import fs from 'node:fs'
import path from 'node:path'

import { MemoryStore, hashContent } from '../server/store.js'
import { recall, withinRelative } from '../server/recall.js'
import { clearsFloor } from '../server/relevance.js'
import { lexicalSeed } from '../server/seed.js'
import type { Memory, Shape } from '../server/types.js'

const schema = fs.readFileSync(path.join(import.meta.dirname, '..', 'schema.sql'), 'utf-8')
const NOW = 1_800_000_000_000

const store = () => {
  const db = new Database(':memory:')
  db.exec(schema)
  return new MemoryStore(db)
}

const add = (s: MemoryStore, name: string, content: string) =>
  s.upsert({
    id: name,
    source: `/mem/${name}.md`,
    name,
    description: '',
    content,
    shape: 'reference' as Shape,
    authorship: 'authored',
    scope: 'user',
    pinned: false,
    protected: false,
    machine: 'node-a',
    authoredAt: NOW - 1000,
    ingestedAt: NOW - 1000,
    outcome: '',
    outcomeText: '',
    contentHash: hashContent(name, '', content),
  } as Omit<Memory, 'ingestedAt'>)

// Uniform weights, so a hit's similarity is its share of the query's terms.
const run = (s: MemoryStore, q: string, over: Record<string, unknown> = {}) =>
  recall(q, { store: s, seeds: [lexicalSeed(s)], asOf: NOW, k: 8, termWeight: () => 1, ...over })

const names = (r: ReturnType<typeof run>) => r.hits.map((h) => h.memory.name)

test('clearsFloor: a 0.15 in-head two-term match passes on the half-bar path, and not when strict', () => {
  const m = { score: 0.15, matched: 2, inHead: true, topical: true }
  assert.equal(clearsFloor(m, 0.2), true)
  assert.equal(clearsFloor(m, 0.2, { strict: true }), false)
  assert.equal(clearsFloor({ ...m, score: 0.2 }, 0.2, { strict: true }), true, 'at the bar, strict still admits it')
  assert.equal(clearsFloor({ ...m, score: 0.3, matched: 1 }, 0.2, { strict: true }), true, 'one term in the head still does at the bar')
})

test('recall: a ~0.15 in-head two-term hit is kept by default and cut by strictFloor', () => {
  const s = store()
  add(s, 'zorbex-quintal', 'setup notes for the lab')
  // 13 terms, two of them in the memory's name: similarity 2/13.
  const q = 'zorbex quintal alpha bravo charlie delta echo foxtrot golfer hotel india juliet kilo'
  const loose = run(s, q, { minSimilarity: 0.2 })
  assert.deepEqual(names(loose), ['zorbex-quintal'])
  assert.ok(Math.abs(loose.hits[0]!.signals.similarity! - 2 / 13) < 1e-9)
  const strict = run(s, q, { minSimilarity: 0.2, strictFloor: true })
  assert.deepEqual(names(strict), [])
  assert.equal(strict.cut.belowMinSim, 1)
})

test('withinRelative: a 0.31 hit behind a 0.7 top hit is cut, a 0.4 one is kept', () => {
  const hit = (id: string, similarity: number) => ({ id, signals: { similarity } as never })
  const kept = withinRelative([hit('top', 0.7), hit('weak', 0.31), hit('fair', 0.4)], 0.5)
  assert.deepEqual(kept.map((h) => h.id), ['top', 'fair'])
  assert.equal(withinRelative([hit('top', 0.7), hit('weak', 0.31)], undefined).length, 2, 'no fraction, no cut')
})

test('recall: the relative cut drops a weak follower and reports it in the cut counts', () => {
  const s = store()
  const q = 'alpha bravo charlie delta echo foxtrot golfer hotel india juliet'
  add(s, 'alpha-bravo-charlie-delta-echo-foxtrot-golfer', 'strong')
  add(s, 'alpha-bravo-charlie-delta', 'fair')
  add(s, 'alpha-bravo-charlie', 'weak')
  const plain = run(s, q, { relevanceFraction: 0 })
  assert.deepEqual(names(plain).sort(), ['alpha-bravo-charlie', 'alpha-bravo-charlie-delta', 'alpha-bravo-charlie-delta-echo-foxtrot-golfer'])
  assert.equal(plain.cut.belowRelativeSim, 0)
  const cut = run(s, q, { relevanceFraction: 0, relativeSimilarity: 0.5 })
  assert.deepEqual(names(cut).sort(), ['alpha-bravo-charlie-delta', 'alpha-bravo-charlie-delta-echo-foxtrot-golfer'])
  assert.equal(cut.cut.belowRelativeSim, 1)
})

test('defaults are unchanged: no new option, same hits and no relative cut', () => {
  const s = store()
  add(s, 'zorbex-quintal', 'setup notes for the lab')
  add(s, 'alpha-bravo-charlie', 'weak')
  const q = 'zorbex quintal alpha bravo charlie delta echo foxtrot golfer hotel india juliet kilo'
  const base = run(s, q, { minSimilarity: 0.2 })
  const explicit = run(s, q, { minSimilarity: 0.2, strictFloor: false, relativeSimilarity: undefined })
  assert.ok(names(base).includes('zorbex-quintal'), 'the half-bar path still admits it by default')
  assert.deepEqual(names(base), names(explicit))
  assert.equal(base.cut.belowRelativeSim, 0)
  assert.equal(run(s, q).cut.belowRelativeSim, 0)
})

test('the prompt hook runs the strict floor at 0.25 with no relative cut (set from the 15 Dec replay)', async () => {
  const { PROMPT_RECALL } = await import('../server/on-user-prompt.js')
  assert.deepEqual(PROMPT_RECALL, { minSimilarity: 0.25, strictFloor: true })
})
