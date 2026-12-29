/**
 * A long prompt is cut to its rarest terms before recall (prompt hook timeouts, 8 Dec 2026): every
 * recall term costs a scan of every memory, and the hook cannot interrupt that work.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { capQuery, MAX_QUERY_TERMS, TERM_POOL } from '../server/seed.js'
import { queryTerms } from '../server/relevance.js'
import { fixture, prompt } from './engagement-fixture.js'

const counting = (df: (t: string) => number) => {
  const asked: string[] = []
  return { asked, store: { documentFrequency: (t: string) => (asked.push(t), df(t)) } }
}

test('a short prompt is left as it is, and costs no counting', () => {
  const { asked, store } = counting(() => 1)
  const q = 'Draft the Acme release notes for the pricing calculator'
  assert.equal(capQuery(store, q).query, q)
  assert.deepEqual(asked, [])
})

// Known limit, by design: rarity is counted only for TERM_POOL terms (the prompt's end, then the
// longest), so a short rare word in the middle of a long prompt can be dropped. Counting every term is
// the cost being removed.
test('a long prompt keeps at most the rarest terms, in its own words and case, and counts only a bounded pool', () => {
  const words = Array.from({ length: 400 }, (_, i) => `word${i % 60}`)
  words.splice(200, 0, 'Zephyrine')
  const { asked, store } = counting((t) => (t === 'zephyrine' ? 1 : 50))
  const { query: capped, frequencies } = capQuery(store, words.join(' '))
  assert.ok(queryTerms(capped).size <= MAX_QUERY_TERMS, `kept ${queryTerms(capped).size} terms`)
  assert.match(capped, /\bZephyrine\b/, 'the rare word survives, with its capital')
  assert.ok(asked.length <= TERM_POOL, `counted ${asked.length} terms`)
  assert.equal(frequencies.get('zephyrine'), 1, 'the counts are handed on, so recall need not take them again')
})

test('the question at the end of a pasted block is always counted, however short its words', () => {
  const pasted = Array.from({ length: 80 }, (_, i) => `longpastedword${i}`).join(' ')
  const { store } = counting((t) => (t === 'rollout' ? 1 : 40))
  assert.match(capQuery(store, `${pasted}\nwhere is the rollout?`).query, /\brollout\b/)
})

test('a term no memory contains is dropped before any rare one', () => {
  const words = Array.from({ length: 40 }, (_, i) => `term${i}`).concat(['Zephyrine'])
  const { store } = counting((t) => (t === 'zephyrine' ? 3 : 0))
  assert.equal(capQuery(store, words.join(' ')).query, 'Zephyrine')
})

test('end to end: a page-long prompt still recalls the memory its rare words name', () => {
  const { ctx, add } = fixture()
  add('zephyrine-rollout', 'The zephyrine rollout ships to staging first, then to every node after a soak.', { description: 'How the zephyrine rollout goes' })
  const many = Array.from({ length: 60 }, (_, i) => `topic${i}`).join(' ')
  const text = `Notes from the weekly sync. We covered ${many}.\nAlso, where are we on the zephyrine rollout?`
  assert.ok(queryTerms(text).size > MAX_QUERY_TERMS, 'the prompt really is long')
  assert.match(prompt(ctx, text), /zephyrine-rollout/)
})

test('a long prompt none of whose words any memory holds injects nothing, cleanly', () => {
  const { ctx, db } = fixture()
  const words = Array.from({ length: 60 }, (_, i) => `nowhereword${i}`).join(' ')
  const before = db.prepare('SELECT count(*) c FROM memories').get() as { c: number }
  assert.equal(prompt(ctx, `${words}\nanything on these?`), '')
  assert.equal((db.prepare('SELECT count(*) c FROM memories').get() as { c: number }).c, before.c)
})

test('recall takes no second count of a term capQuery already counted', async () => {
  const { ctx, add, db } = fixture()
  add('zephyrine-rollout', 'The zephyrine rollout ships to staging first.', { description: 'How the zephyrine rollout goes' })
  const { MemoryStore } = await import('../server/store.js')
  const counted: string[] = []
  const original = MemoryStore.prototype.documentFrequency
  MemoryStore.prototype.documentFrequency = function (t: string) {
    counted.push(t)
    return original.call(this, t)
  }
  try {
    const many = Array.from({ length: 60 }, (_, i) => `topic${i}`).join(' ')
    assert.match(prompt(ctx, `We covered ${many}.\nwhere are we on the zephyrine rollout?`), /zephyrine-rollout/)
  } finally {
    MemoryStore.prototype.documentFrequency = original
  }
  const twice = [...new Set(counted)].filter((t) => counted.filter((x) => x === t).length > 1)
  assert.deepEqual(twice, [], `counted more than once: ${twice.join(', ')}`)
  void db
})
