/**
 * Recording that a memory was SURFACED — the write half of a log three things
 * were already reading and nobody was writing.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHAT WAS INERT WITHOUT THIS
 *
 * `surfaced_in` observed edges are read in three places. They were written in
 * none. The consequences were silent and each looked like ordinary behaviour:
 *
 *   1. `usageBonus` was ALWAYS ZERO, so the entire usage weight (0.2, the second
 *      largest) contributed nothing to any ranking, ever.
 *   2. `decayPenalty` never found a `lastSurfacedAt`, so "coldness" measured
 *      from `authoredAt` — decay was really AGE wearing coldness's name, and no
 *      memory could ever be warmed by being shown.
 *   3. RUNG 0 OF THE RECONCILE LADDER WAS UNREACHABLE. Its second corroboration
 *      route — "the graph knows what it surfaced to this session", which exists
 *      precisely to cover resolve-then-heavily-edit, the case where an honest
 *      rewrite is least similar — could never fire in production.
 *
 * The third is the sharpest, because there IS a passing test for it. The test
 * calls `store.observe(...)` itself to create the precondition, so it proves the
 * rung works while the system that would have to reach it never could. A test
 * that manufactures a state production cannot produce is green and worthless —
 * the same family as verifying an emitter and calling the consumer proven.
 *
 * Today `surfaced_in` feeds decay's coldness and the repeat window. Usage has
 * since moved to `used_in` (see "shown is not used" below).
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * SURFACED MEANS SHOWN, NOT RETURNED
 *
 * Only memories actually injected are recorded. Candidates that ranked, and hits
 * dropped by the budget or the relevance floor, are NOT surfaced — they were
 * never in front of anyone. Recording them would inflate usage for memories
 * nobody saw and, worse, would warm them against decay for losing.
 */

import fs from 'node:fs'
import path from 'node:path'

import type { MemoryStore } from './store.js'
import type { Memory, UseEvent } from './types.js'

/**
 * Record that these memories were shown to this session.
 *
 * The session hub is upserted first because an edge needs somewhere to land —
 * hubs exist so edges have a destination, carry no authored content, never
 * decay, and are never a search result.
 *
 * Best-effort by construction: surfacing is a usage signal, and failing to
 * record it must never break the recall that produced it. A memory shown but
 * not logged is a slightly stale ranking; an exception here would be a broken
 * session.
 */
export const recordSurfacing = (
  store: MemoryStore,
  memoryIds: string[],
  sessionId: string | undefined,
  at: number,
): number => {
  if (!sessionId || !memoryIds.length) return 0

  try {
    store.upsertHub({ id: sessionId, kind: 'session', name: sessionId })
  } catch {
    return 0
  }

  let recorded = 0
  for (const id of memoryIds) {
    try {
      store.observe(id, sessionId, 'surfaced_in', at)
      recorded++
    } catch {
      // One bad edge must not lose the rest.
    }
  }
  return recorded
}

// ── shown is not used ───────────────────────────────────────────────────────
//
// Counting every injection as usage made a feedback loop: a memory shown once
// ranked higher, so it was shown again (one off-topic memory could be injected
// over and over into one session). Usage now counts `used_in` events, written at Stop when
// the reply used what was shown; `surfaced_in` still records what was shown,
// measures coldness for decay, and suppresses a repeat while it is still in the
// session's context.

export type EdgeHistory = {
  /** Last time it was shown (`surfaced_in`): what decay's coldness counts from. */
  lastShownAt?: number
  /** Last time a session wrote it (`edited_in`): decay's recently-acted-on exemption. */
  lastEditedAt?: number
}

/** What the observed edges say about a memory, read the same way by prompt recall and session start. */
export const edgeHistory = (store: MemoryStore, id: string): EdgeHistory => {
  const h: EdgeHistory = {}
  const latest = (a: number | undefined, b: number) => (a === undefined ? b : Math.max(a, b))
  for (const e of store.observedEdges(id)) {
    if (e.rel === 'surfaced_in') h.lastShownAt = latest(h.lastShownAt, e.lastAt)
    else if (e.rel === 'edited_in') h.lastEditedAt = latest(h.lastEditedAt, e.lastAt)
  }
  return h
}

/**
 * A memory's showings and uses, oldest first, whether it is a rule (exempt from
 * waste), when a Stop last graded each session they were in, and when grading
 * began to be recorded.
 */
export type UseHistory = { events: UseEvent[]; isRule: boolean; gradedAt: ReadonlyMap<string, number>; gradedSince: number }

/** Use histories for a whole candidate set: one query each for the events, the rules and the grading times. */
export const useHistories = (store: MemoryStore, ids: string[]): Map<string, UseHistory> => {
  const unique = [...new Set(ids)]
  const rules = store.rulesAmong(unique)
  const events = store.useEvents(unique)
  const gradedAt = store.gradedAt([...new Set(events.map((e) => e.session))])
  const gradedSince = store.gradedSessionsSince()
  const out = new Map(unique.map((id): [string, UseHistory] => [id, { events: [], isRule: rules.has(id), gradedAt, gradedSince }]))
  for (const e of events) out.get(e.memory)!.events.push(e)
  return out
}

/** `useHistories` kept across calls: recall ranks a growing candidate set once per depth, and reads each memory once. */
export const useHistoryCache = (store: MemoryStore) => {
  const cache = new Map<string, UseHistory>()
  return (memories: Memory[]): Map<string, UseHistory> => {
    const missing = memories.map((m) => m.id).filter((id) => !cache.has(id))
    for (const [id, h] of useHistories(store, missing)) cache.set(id, h)
    return cache
  }
}

export const usedAt = (events: UseEvent[]): number[] => events.filter((e) => e.rel === 'used_in').map((e) => e.at)

/** A memory shown to a session this recently is still in its context: showing it again only spends the slot. */
export const REPEAT_WINDOW_MS = 30 * 60 * 1000

export const shownRecently = (store: MemoryStore, id: string, sessionId: string | undefined, now: number): boolean =>
  !!sessionId && store.observedEdges(id).some((e) => e.rel === 'surfaced_in' && e.dst === sessionId && now - e.lastAt < REPEAT_WINDOW_MS)

export type Shown = { at: number; memories: { id: string; name: string; text: string }[] }

/**
 * Which hook showed it. Each surface keeps its own file so the first prompt does
 * not overwrite what session start showed before the first Stop can grade it.
 */
export type Surface = 'prompt' | 'start'

const SHOWN_DIR = 'shown'
const START_SUFFIX = '.start.json'

const shownFile = (dataDir: string, session: string, surface: Surface) =>
  path.join(dataDir, SHOWN_DIR, `${session.replace(/[^A-Za-z0-9_-]/g, '_')}${surface === 'prompt' ? '.json' : START_SUFFIX}`)

/** What this turn showed, for Stop to grade. Overwritten each time: Stop grades the turn it ends. */
export const rememberShown = (dataDir: string, session: string | undefined, s: Shown, surface: Surface = 'prompt'): void => {
  if (!session || !s.memories.length) return
  try {
    fs.mkdirSync(path.join(dataDir, SHOWN_DIR), { recursive: true })
    fs.writeFileSync(shownFile(dataDir, session, surface), JSON.stringify(s))
  } catch {
    // Grading is a refinement: losing it never costs a turn.
  }
}

const readShown = (f: string): Shown | undefined => {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf-8')) as Shown
  } catch {
    return undefined
  }
}

/**
 * Everything shown since the last Stop, on every surface, each memory once.
 * The prompt file is taken; the start file is only read, because the start
 * block stays in context all session and a later reply may still use it.
 */
export const takeShown = (dataDir: string, session: string): Shown | undefined => {
  const promptFile = shownFile(dataDir, session, 'prompt')
  const taken = [readShown(shownFile(dataDir, session, 'start')), readShown(promptFile)].filter((s) => s !== undefined)
  fs.rmSync(promptFile, { force: true })
  if (!taken.length) return undefined
  const memories = new Map(taken.flatMap((s) => s.memories).map((m) => [m.id, m]))
  return { at: Math.max(...taken.map((s) => s.at)), memories: [...memories.values()] }
}

/** Drop the start memories a reply used, so each is credited once per session. */
const settleStart = (dataDir: string, session: string, used: string[]): void => {
  const f = shownFile(dataDir, session, 'start')
  const start = readShown(f)
  if (!start || !used.length) return
  const left = start.memories.filter((m) => !used.includes(m.id))
  try {
    if (left.length) fs.writeFileSync(f, JSON.stringify({ ...start, memories: left }))
    else fs.rmSync(f, { force: true })
  } catch {
    // Grading is a refinement: losing it never costs a turn.
  }
}

/** Session end: the start block leaves context with the session. */
export const forgetStartShown = (dataDir: string, session: string): void => {
  try {
    fs.rmSync(shownFile(dataDir, session, 'start'), { force: true })
  } catch {
    // A file left behind is removed by the next start's sweep.
  }
}

/** Start files kept longer than this belong to sessions that never reached SessionEnd. */
export const STALE_START_MS = 2 * 24 * 60 * 60 * 1000

/** Remove start files not touched within STALE_START_MS; returns how many. */
export const sweepStaleStartShown = (dataDir: string, now: number): number => {
  let removed = 0
  let names: string[]
  try {
    names = fs.readdirSync(path.join(dataDir, SHOWN_DIR)).filter((n) => n.endsWith(START_SUFFIX))
  } catch {
    return 0
  }
  for (const name of names) {
    const f = path.join(dataDir, SHOWN_DIR, name)
    try {
      if (now - fs.statSync(f).mtimeMs > STALE_START_MS) {
        fs.rmSync(f, { force: true })
        removed++
      }
    } catch {
      // Another hook removed it first.
    }
  }
  return removed
}

const words = (s: string) => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)
/** Runs this long are not shared by chance. */
const RUN = 6

/**
 * Whether a reply used a shown memory: it names it, or repeats a run of six of
 * the words it was shown. Conservative on purpose: a false `used` feeds the
 * loop this replaced.
 */
export const memoryUsed = (reply: string, m: { name: string; text: string }): boolean => {
  if (m.name.length >= 6 && reply.toLowerCase().includes(m.name.toLowerCase())) return true
  const r = ` ${words(reply).join(' ')} `
  for (const line of m.text.split('\n')) {
    if (/^- \*\*|^\s*\(excerpt;/.test(line)) continue
    const w = words(line)
    for (let i = 0; i + RUN <= w.length; i++) if (r.includes(` ${w.slice(i, i + RUN).join(' ')} `)) return true
  }
  return false
}

/** Grade what the turn showed against the reply; returns the ids recorded as used. */
export const gradeShown = (store: MemoryStore, dataDir: string, sessionId: string, reply: string, at: number): string[] => {
  const shown = takeShown(dataDir, sessionId)
  if (!reply) return []
  try {
    store.markGraded(sessionId, at)
  } catch {
    // Without it the showings stay pending: left out of waste, never counted unused.
  }
  if (!shown) return []
  const used = shown.memories.filter((m) => memoryUsed(reply, m)).map((m) => m.id)
  settleStart(dataDir, sessionId, used)
  for (const id of used) {
    try {
      store.observe(id, sessionId, 'used_in', at)
    } catch {
      // One bad edge must not lose the rest.
    }
  }
  return used
}
