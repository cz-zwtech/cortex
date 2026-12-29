/**
 * Stage 1 of recall — seeding, and SAYING WHICH SEED RAN.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * THE PROVENANCE IS THE POINT, NOT AN EXTRA
 *
 * The design calls for a vector seed. The vector half depends on an embedding
 * backend that does not exist yet, so today the lexical seed does the work.
 *
 * That is fine. What is NOT fine is the two being indistinguishable from
 * outside. A system running lexical-only because embeddings are OFF and one
 * running lexical-only because embeddings are BROKEN must not produce the same
 * result: that is the exact shape that lets a store sit with hundreds of
 * unembedded memories for months unnoticed, and the shape that had the dedupe reflex answering
 * "no duplicates" against an empty graph forever.
 *
 * So every seed result carries `via` and, when a better seed was available but
 * declined to run, `degradedFrom` with the reason. Silence is never the report.
 */

import { queryTerms, terms } from './relevance.js'
import type { EmbeddingEstimator } from './embedding.js'
import type { MemoryStore } from './store.js'
import type { Memory } from './types.js'

export type SeedKind = 'vector' | 'lexical' | 'none'

export type SeedResult = {
  memories: Memory[]
  via: SeedKind
  /**
   * Set when a stronger seed COULD have run and did not, with why.
   *
   * Never omitted on a degrade. A caller that cannot tell a deliberate
   * configuration from a broken backend will report both as healthy.
   */
  degradedFrom?: { kind: SeedKind; reason: string }
  /** True when the seed hit its bound — coverage was reduced, so it is said. */
  truncated: boolean
}

export type Seed = {
  kind: SeedKind
  /** Ready to do its job right now? A backend that cannot embed says so here. */
  available(): { ok: true } | { ok: false; reason: string }
  seed(query: string, k: number): Memory[]
}

/**
 * Term-based lexical search. The honest placeholder, and labelled as one.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY NOT `store.search(query)` DIRECTLY — IT IS WEAKER THAN IT SOUNDS
 *
 * `MemoryStore.search` is a LIKE over name/description/content, and it matches
 * THE WHOLE QUERY AS ONE SUBSTRING. Passing a real query — a sentence, a
 * session's prompt — therefore only matches memories containing that sentence
 * near-verbatim, which is approximately never. Measured while testing recall:
 * two memories about the same subject in different words produced zero seeds.
 *
 * "Substring search" reads like a weak-but-working baseline. Whole-query
 * substring search is not a baseline, it is a near-guarantee of no results, and
 * the difference is invisible from the call site.
 *
 * So the query is split into terms and each is searched, results unioned in
 * first-hit order. Still not semantic, still labelled `via: 'lexical'` — but it
 * is a placeholder that actually places.
 *
 * Very short tokens are dropped: they match everything and would return the
 * corpus in arbitrary order, which is worse than returning nothing because it
 * looks like a result.
 */
export const MIN_TERM_LENGTH = 3

/** A prompt's recall uses at most this many terms (the maintainer's call, 8 Dec 2026: prompt hook timeouts). */
export const MAX_QUERY_TERMS = 16
/** The longest terms first, as a cheap stand-in for rarity; only these are counted for the real one. */
export const TERM_POOL = 32
/** The end of a prompt, where its question usually is: these terms are always counted. */
export const ASK_CHARS = 200

/**
 * A long prompt cut to its rarest terms, in its own words and order.
 *
 * Every recall term costs a LIKE scan over every memory's text (searchTerms, documentFrequency), and
 * the hook cannot interrupt that work, so a pasted page of a prompt ran the hook past its timeout and
 * lost the whole recall block. Rare words carry the match; common ones mostly add candidates.
 * Rarity needs a scan per term, so only TERM_POOL terms are counted: those in the prompt's last
 * ASK_CHARS (where the question usually is), then the longest of the rest. A term found in no
 * memory is dropped, since it can match nothing. The kept words keep their case, which proper-noun
 * matching reads. When none of the pool is found anywhere, nothing is kept and recall finds nothing,
 * as it would have.
 */
export type CappedQuery = {
  query: string
  /** Document frequencies already counted while choosing, so recall need not count them again. */
  frequencies: Map<string, number>
}

export const capQuery = (store: Pick<MemoryStore, 'documentFrequency'>, query: string, max = MAX_QUERY_TERMS, pool = TERM_POOL): CappedQuery => {
  const all = [...queryTerms(query)].filter((t) => t.length >= MIN_TERM_LENGTH)
  if (all.length <= max) return { query, frequencies: new Map() }
  // The question usually comes last, after whatever was pasted: its terms always get counted.
  const ask = [...queryTerms(query.slice(-ASK_CHARS))].filter((t) => all.includes(t)).slice(0, pool)
  const rest = all.filter((t) => !ask.includes(t)).sort((a, b) => b.length - a.length)
  const longest = [...ask, ...rest].slice(0, pool)
  const df = new Map(longest.map((t) => [t, store.documentFrequency(t)]))
  // A term no memory contains can match nothing: it goes first. Then the rarest of the rest.
  const found = longest.filter((t) => df.get(t)! > 0)
  const keep = new Set(found.sort((a, b) => df.get(a)! - df.get(b)! || b.length - a.length).slice(0, max))
  // Each kept term once, at its first appearance: a repeated word adds nothing to a term set.
  const seen = new Set<string>()
  const capped = query
    .split(/\s+/)
    .filter((w) => {
      const fresh = [...terms(w)].filter((t) => keep.has(t) && !seen.has(t))
      fresh.forEach((t) => seen.add(t))
      return fresh.length > 0
    })
    .join(' ')
  return { query: capped, frequencies: df }
}

export const lexicalSeed = (store: MemoryStore, frequencies?: Map<string, number>): Seed => ({
  kind: 'lexical',
  available: () => ({ ok: true }),
  seed: (query, k) => {
    const terms = [...queryTerms(query)].filter((t) => t.length >= MIN_TERM_LENGTH)
    if (!terms.length) return store.search(query, k).filter((m) => m.authorship !== 'extracted')
    return store.searchTerms(terms, k, frequencies)
  },
})

/**
 * Vector seed — present when an embedding backend is READY, absent loudly
 * otherwise.
 *
 * NOT BUILT BEYOND THE SEAM: no backend loads a model yet, so `available()`
 * reports unavailable and the pipeline degrades to lexical WITH THAT REASON
 * ATTACHED. When the backend lands this becomes live without any caller
 * changing, and — more importantly — without any caller having silently
 * believed it was live all along.
 */
export const vectorSeed = (store: MemoryStore, estimator: EmbeddingEstimator): Seed => ({
  kind: 'vector',
  available: () => {
    const why = estimator.unavailable()
    return why ? { ok: false, reason: why } : { ok: true }
  },
  seed: (query, k) => {
    // Placeholder shape: with a live backend this ranks the corpus by cosine
    // against the query vector. Deliberately not faked with lexical results —
    // a vector seed that silently returns lexical hits is the lie this whole
    // file exists to prevent.
    void query
    void k
    void store
    return []
  },
})

/**
 * Run the best available seed, and report the degrade.
 *
 * Order is preference order. The first seed whose `available()` says yes runs;
 * every seed skipped before it is recorded as the thing we degraded FROM.
 */
export const runSeed = (seeds: Seed[], query: string, k: number): SeedResult => {
  let degradedFrom: SeedResult['degradedFrom']

  for (const s of seeds) {
    const avail = s.available()
    if (!avail.ok) {
      // Only the FIRST (most-preferred) refusal is worth reporting — that is the
      // capability the caller thought they had.
      degradedFrom ??= { kind: s.kind, reason: avail.reason }
      continue
    }
    const memories = s.seed(query, k)
    return { memories, via: s.kind, degradedFrom, truncated: memories.length >= k }
  }

  return { memories: [], via: 'none', degradedFrom, truncated: false }
}
