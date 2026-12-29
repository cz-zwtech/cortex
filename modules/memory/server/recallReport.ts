/**
 * How often what recall showed was used, per surface, over a window. Read-only.
 *
 * Showings come from recall.jsonl (and its one rotation); uses from `used_in`
 * observed edges. What each surface records today:
 *
 *   prompt         logged with the ids shown; graded at Stop, so it has uses.
 *   session start  logged with the ids shown; graded at every Stop until used.
 *   ask            logged with the ids shown, but never graded: no uses.
 *
 * A use is counted against the session it was shown to, so a use whose showing
 * fell out of the log is reported as unmatched rather than inflating the rate.
 * A use edge does not say which surface it graded, so it goes to the prompt
 * showings first, which keeps the prompt rate comparable with reports from
 * before session start was logged, and the rest to session start.
 */

import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'

import { RECALL_LOG, type RecallLogRow } from './recallLog.js'

export const LOWER_BOUND_NOTE =
  'This is a LOWER BOUND: a use is graded only when the reply names or quotes a memory, so a memory acted on silently counts as unused.'

/** Fewer showings than this say nothing about a memory. */
export const NEVER_USED_MIN_SHOWN = 5

type Count = { shown: number; used: number }
type MaybeCount = { shown: number | null; used: number | null }

export type RecallReport = {
  since: number
  surfaces: { prompt: Count; start: Count; ask: MaybeCount }
  overall: Count
  /** `surfaced_in` showings in the window, prompt and session start together. */
  surfacedEdges: number
  /** Edges with events before and inside the window: only their last event is counted. */
  straddling: number
  /** `used_in` events in the window with no logged prompt or session start showing to that session. */
  unmatchedUses: number
  neverUsed: { id: string; name: string; shown: number }[]
  log: { files: string[]; rows: number; skipped: number }
  database: boolean
}

type Edge = { src: string; dst: string; rel: 'surfaced_in' | 'used_in'; count: number; firstAt: number; lastAt: number }

const DURATION = /^(\d+)([hd])$/
const UNIT_MS = { h: 60 * 60 * 1000, d: 24 * 60 * 60 * 1000 }

/** `7d`, `12h` or an ISO time, as epoch ms; undefined when it is none of them. */
export const parseSince = (value: string, now = Date.now()): number | undefined => {
  const d = DURATION.exec(value)
  if (d) {
    const n = Number(d[1])
    return n > 0 ? now - n * UNIT_MS[d[2] as 'h' | 'd'] : undefined
  }
  const t = Date.parse(value)
  return Number.isNaN(t) ? undefined : t
}

const readRecallLog = (dataDir: string) => {
  const rows: RecallLogRow[] = []
  const files: string[] = []
  let skipped = 0
  // The rotation is older, so it goes first.
  for (const name of [`${RECALL_LOG}.1`, RECALL_LOG]) {
    let text: string
    try {
      text = fs.readFileSync(path.join(dataDir, name), 'utf-8')
    } catch {
      continue
    }
    files.push(name)
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      try {
        rows.push(JSON.parse(line) as RecallLogRow)
      } catch {
        skipped++
      }
    }
  }
  return { rows, files, skipped }
}

/**
 * The database, opened so that nothing is written beside it. A read-only
 * connection to a WAL database creates its -wal and -shm files when they are
 * missing, so a fully checkpointed file (no -wal) is read into memory instead,
 * with the header's WAL marker (bytes 18 and 19) set back to rollback mode,
 * which is what an in-memory copy needs.
 *
 * Two edges. A -wal without its -shm takes the in-memory path, which misses
 * frames not yet checkpointed: the report is slightly stale, never wrong. And
 * the live read-only connection needs write access to the -shm, which holds
 * when the account running the report is the one running the hooks.
 */
const openReadOnly = (dbFile: string): Database.Database => {
  if (fs.existsSync(`${dbFile}-wal`) && fs.existsSync(`${dbFile}-shm`)) return new Database(dbFile, { readonly: true, fileMustExist: true })
  const bytes = fs.readFileSync(dbFile)
  if (bytes.length > 19 && bytes[18] === 2 && bytes[19] === 2) bytes[18] = bytes[19] = 1
  return new Database(bytes, { readonly: true })
}

const readStore = (dbFile: string, since: number) => {
  if (!fs.existsSync(dbFile)) return undefined
  const db = openReadOnly(dbFile)
  try {
    const edges = (
      db
        .prepare("SELECT src, dst, rel, count, first_at, last_at FROM observed_edges WHERE rel IN ('surfaced_in', 'used_in') AND last_at >= ?")
        .all(since) as { src: string; dst: string; rel: Edge['rel']; count: number; first_at: number; last_at: number }[]
    ).map((r): Edge => ({ src: r.src, dst: r.dst, rel: r.rel, count: r.count, firstAt: r.first_at, lastAt: r.last_at }))
    const names = new Map((db.prepare('SELECT id, name FROM memories').all() as { id: string; name: string }[]).map((m) => [m.id, m.name]))
    return { edges, names }
  } finally {
    db.close()
  }
}

export const recallReport = (opts: { dataDir: string; dbFile: string; since: number; top: number }): RecallReport => {
  const { since, top } = opts
  const log = readRecallLog(opts.dataDir)
  const rows = log.rows.filter((r) => r.at >= since)

  const promptShown = new Map<string, number>()
  const promptShownTo = new Map<string, number>()
  const startShownTo = new Map<string, number>()
  let askShown = 0
  let startShown = 0
  const bump = (m: Map<string, number>, key: string) => m.set(key, (m.get(key) ?? 0) + 1)
  for (const r of rows) {
    const shown = r.shown ?? []
    if (r.event === 'ask') askShown += shown.length
    if (r.event === 'start') {
      startShown += shown.length
      for (const id of shown) bump(startShownTo, `${id}\u0000${r.session ?? ''}`)
    }
    if (r.event !== 'prompt') continue
    for (const id of shown) {
      bump(promptShown, id)
      bump(promptShownTo, `${id}\u0000${r.session ?? ''}`)
    }
  }

  const store = readStore(opts.dbFile, since)
  let straddling = 0
  let surfacedEdges = 0
  let used = 0
  let startUsed = 0
  let unmatchedUses = 0
  const usedIds = new Set<string>()
  for (const e of store?.edges ?? []) {
    const inWindow = e.firstAt >= since ? e.count : 1
    if (e.firstAt < since) straddling++
    if (e.rel === 'surfaced_in') {
      surfacedEdges += inWindow
      continue
    }
    usedIds.add(e.src)
    const key = `${e.src}\u0000${e.dst}`
    const shownTo = promptShownTo.get(key) ?? 0
    // Stop grades only the turn it ends, so a session cannot use a memory more often than it was shown it.
    const promptUses = Math.min(inWindow, shownTo)
    const startUses = Math.min(inWindow - promptUses, startShownTo.get(key) ?? 0)
    used += promptUses
    startUsed += startUses
    unmatchedUses += inWindow - promptUses - startUses
  }

  const neverUsed = [...promptShown]
    .filter(([id, n]) => n >= NEVER_USED_MIN_SHOWN && !usedIds.has(id))
    .sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
    .slice(0, top)
    .map(([id, shown]) => ({ id, name: store?.names.get(id) ?? '(not held here)', shown }))

  const prompt = { shown: [...promptShown.values()].reduce((a, b) => a + b, 0), used }
  return {
    since,
    surfaces: { prompt, start: { shown: startShown, used: startUsed }, ask: { shown: askShown, used: null } },
    overall: { shown: prompt.shown + startShown + askShown, used: used + startUsed },
    surfacedEdges,
    straddling,
    unmatchedUses,
    neverUsed,
    log: { files: log.files, rows: rows.length, skipped: log.skipped },
    database: !!store,
  }
}

const NOT_RECORDED = 'not recorded'
const percent = (used: number, shown: number) => `${shown ? ((100 * used) / shown).toFixed(1) : '0.0'}%`

const surfaceLine = (label: string, c: MaybeCount, why?: string): string => {
  const shown = c.shown === null ? `shown ${NOT_RECORDED}` : `shown ${c.shown}`
  const used = c.used === null ? `used ${NOT_RECORDED}` : `used ${c.used}`
  const rate = c.shown !== null && c.used !== null ? `  ${percent(c.used, c.shown)}` : ''
  return `  ${label.padEnd(14)} ${shown.padEnd(18)}  ${used.padEnd(17)}${rate}${why ? `  (${why})` : ''}`
}

export const renderRecallReport = (r: RecallReport): string[] => {
  const out = [`Recall since ${new Date(r.since).toISOString().slice(0, 16).replace('T', ' ')}Z: used / shown, per surface`]
  out.push(surfaceLine('prompt', r.surfaces.prompt))
  out.push(surfaceLine('session start', r.surfaces.start))
  out.push(surfaceLine('ask', r.surfaces.ask, 'logged, but not graded'))
  out.push(surfaceLine('overall', r.overall, 'prompt, session start and ask'))
  out.push('')
  out.push(`surfaced_in showings in the window, prompt and session start together: ${r.surfacedEdges}`)
  if (r.straddling) out.push(`${r.straddling} edge(s) began before the window: only their last event is counted`)
  if (r.unmatchedUses) out.push(`${r.unmatchedUses} use(s) in the window have no logged prompt or session start showing to that session, and are left out`)
  out.push(
    `log: ${r.log.rows} row(s) in the window from ${r.log.files.length ? r.log.files.join(', ') : `no ${RECALL_LOG}`}` +
      (r.log.skipped ? `; ${r.log.skipped} unreadable line(s) skipped` : ''),
  )
  if (!r.database) out.push('no memory database: no uses or edges read')
  out.push('')
  out.push(`Shown at least ${NEVER_USED_MIN_SHOWN} times at prompts in the window and not used there (top ${r.neverUsed.length}):`)
  if (!r.neverUsed.length) out.push('  none')
  for (const m of r.neverUsed) out.push(`  ${String(m.shown).padStart(4)}  ${m.name}  (${m.id})`)
  out.push('')
  out.push(LOWER_BOUND_NOTE)
  return out
}
