/**
 * `cortex-mesh health`: soak evidence for this node, read-only.
 *
 * The parsing and the verdict are pure, so tests feed them journal and log text;
 * only readJournal, scanLog and installInfo touch the machine.
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

import { UNIT } from './control.js'
import type { Status } from './daemon.js'

export const LOCK_ERROR = /SqliteError|database is locked|SQLITE_BUSY/
export const DEFAULT_SINCE = '24h'
const UNITS_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 }

/** "30m", "24h", "7d" back from now, or an ISO time; undefined when it is neither. */
export const parseSince = (s: string, now = Date.now()): number | undefined => {
  const rel = s.match(/^(\d+)([mhd])$/)
  if (rel) return now - Number(rel[1]) * UNITS_MS[rel[2] as keyof typeof UNITS_MS]
  const at = /^\d{4}-\d{2}-\d{2}/.test(s) ? Date.parse(s) : NaN
  return Number.isNaN(at) ? undefined : at
}

export type JournalSummary = { exits: string[]; restarts: string[]; lockErrors: number }

/**
 * Lines of `journalctl -o short-iso`: "<time> <host> <process>: <message>". One error spans several
 * lines (the message, then `code: 'SQLITE_BUSY'`), so matches with the same time and process count once.
 */
export const summarizeJournal = (text: string): JournalSummary => {
  const out: JournalSummary = { exits: [], restarts: [], lockErrors: 0 }
  let counted: string | undefined
  for (const line of text.split('\n')) {
    const [at = '', host = '', proc = ''] = line.split(' ', 3)
    if (line.includes('Main process exited')) out.exits.push(at)
    if (line.includes('Scheduled restart job')) out.restarts.push(at)
    const entry = `${at} ${host} ${proc}`
    if (LOCK_ERROR.test(line) && entry !== counted) {
      out.lockErrors++
      counted = entry
    }
  }
  return out
}

export type Journal = { ok: true; summary: JournalSummary } | { ok: false; why: string }

export const readJournal = (sinceMs: number): Journal => {
  // The same bound as control's systemctl calls: a user manager in a bad state must not hang the report.
  const r = spawnSync('journalctl', ['--user', '-u', UNIT, '--since', `@${Math.floor(sinceMs / 1000)}`, '-o', 'short-iso', '--no-pager', '-q'], {
    encoding: 'utf-8',
    timeout: 10_000,
  })
  if (r.error || r.status !== 0) return { ok: false, why: (r.error?.message ?? r.stderr ?? `exit ${r.status}`).trim().split('\n')[0]! }
  return { ok: true, summary: summarizeJournal(r.stdout) }
}

const STAMP = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z)/

/**
 * Lock errors at or after `sinceMs`. A line with no timestamp (a stack trace) belongs to the stamped
 * line above it, and that entry counts once. Before any stamp, a line's time is unknown: each match counts.
 */
export const countLockErrors = (text: string, sinceMs: number): { count: number; stamped: boolean } => {
  let at: number | undefined
  let entry = 0
  let counted = -1
  let count = 0
  for (const line of text.split('\n')) {
    const m = line.match(STAMP)
    if (m) {
      at = Date.parse(m[1]!)
      entry++
    }
    if (!LOCK_ERROR.test(line)) continue
    if (at === undefined) count++
    else if (at >= sinceMs && counted !== entry) {
      count++
      counted = entry
    }
  }
  return { count, stamped: at !== undefined }
}

/**
 * The log files Cortex writes itself: every `*.log` in the mesh dir and in each module's data dir,
 * so a module that adds one is checked without being named here (comms names no other module).
 */
export const cortexLogFiles = (meshDir: string, dataRoot: string): string[] => {
  const entries = (dir: string) => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true }).map((e) => ({ path: path.join(dir, e.name), isDir: e.isDirectory() }))
    } catch {
      return []
    }
  }
  const dirs = new Set([meshDir, ...entries(dataRoot).filter((e) => e.isDir).map((e) => e.path)].map((d) => path.resolve(d)))
  return [...dirs].flatMap((d) => entries(d).filter((e) => !e.isDir && e.path.endsWith('.log')).map((e) => e.path)).sort()
}

export type LogScan = { file: string; lockErrors: number; note?: string }
const TAIL_BYTES = 5 * 1024 * 1024

export const scanLog = (file: string, sinceMs: number): LogScan => {
  let stat: fs.Stats
  try {
    stat = fs.statSync(file)
  } catch {
    return { file, lockErrors: 0, note: 'absent' }
  }
  if (stat.mtimeMs < sinceMs) return { file, lockErrors: 0, note: 'not written since' }
  const start = Math.max(0, stat.size - TAIL_BYTES)
  const buf = Buffer.alloc(stat.size - start)
  const fd = fs.openSync(file, 'r')
  try {
    fs.readSync(fd, buf, 0, buf.length, start)
  } finally {
    fs.closeSync(fd)
  }
  const { count, stamped } = countLockErrors(buf.toString('utf-8'), sinceMs)
  const notes = [start > 0 ? 'last 5 MB only' : '', stamped ? '' : 'no timestamps: whole file'].filter(Boolean)
  return { file, lockErrors: count, ...(notes.length ? { note: notes.join('; ') } : {}) }
}

export type Install = { commit: string; branch: string; upstream?: string }

export const installInfo = (repo: string): Install => {
  const git = (...args: string[]) => {
    const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf-8', timeout: 10_000 })
    return r.status === 0 ? r.stdout.trim() : undefined
  }
  return {
    commit: git('log', '-1', '--oneline') ?? 'unknown (not a git checkout)',
    branch: git('rev-parse', '--abbrev-ref', 'HEAD') ?? 'unknown',
    upstream: git('rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'),
  }
}

export type Links = { live: string[]; down: string[] }

/** Live means linked and ready, as status shows it; down is a dropped link or a configured peer not linked. */
export const linksOf = (s: Status | undefined): Links => {
  const name = (l: { node?: string; url?: string }) => l.node ?? l.url ?? '(handshaking)'
  return {
    live: (s?.links ?? []).filter((l) => l.live && l.ready).map(name),
    down: [...(s?.links ?? []).filter((l) => !l.live).map(name), ...(s?.dials ?? []).map((d) => d.url)],
  }
}

export type Health = {
  since: number
  install: Install
  daemon: { running: boolean; connects: boolean }
  journal: Journal
  logs: LogScan[]
  links: Links
  /** Storage errors the running daemon lived through (status file), by code. */
  store?: Record<string, { count: number; lastAt: number }>
}

const storeList = (h: Health) =>
  Object.entries(h.store ?? {}).map(([code, e]) => `${code} x${e.count} (last ${new Date(e.lastAt).toISOString().slice(0, 16)}Z)`)

export const reasons = (h: Health): string[] => {
  const out: string[] = []
  if (h.daemon.connects && !h.daemon.running) out.push('daemon not running')
  if (h.journal.ok) {
    const j = h.journal.summary
    if (j.exits.length) out.push(`${j.exits.length} exit(s)`)
    if (j.restarts.length) out.push(`${j.restarts.length} restart(s)`)
    if (j.lockErrors) out.push(`${j.lockErrors} lock error(s) in the journal`)
  }
  const inLogs = h.logs.reduce((n, l) => n + l.lockErrors, 0)
  if (inLogs) out.push(`${inLogs} lock error(s) in logs`)
  if (h.links.down.length) out.push(`${h.links.down.length} link(s) down`)
  const store = storeList(h)
  if (store.length) out.push(`store errors: ${store.join(', ')}`)
  return out
}

export const renderHealth = (h: Health): string[] => {
  const list = (xs: string[]) => (xs.length ? `: ${xs.join(', ')}` : '')
  const lines = [
    `since:   ${new Date(h.since).toISOString()}`,
    `cortex:  ${h.install.commit}`,
    `branch:  ${h.install.branch}${h.install.upstream ? `, tracking ${h.install.upstream}` : ', no upstream set'}`,
    `daemon:  ${h.daemon.running ? 'running' : 'not running'}${h.daemon.connects ? '' : ' (local-only: none expected)'}`,
  ]
  if (h.journal.ok) {
    const j = h.journal.summary
    lines.push(`journal: ${j.exits.length} "Main process exited"${list(j.exits)}`)
    lines.push(`         ${j.restarts.length} restart(s)${list(j.restarts)}`)
    lines.push(`         ${j.lockErrors} lock error(s)`)
  } else lines.push(`journal: unavailable (${h.journal.why})`)
  lines.push('logs:')
  for (const l of h.logs) lines.push(`  ${l.lockErrors} lock error(s)  ${l.file}${l.note ? `  (${l.note})` : ''}`)
  const store = storeList(h)
  if (store.length) lines.push(`store:   ${store.join(', ')} (a full disk or I/O error; writes are retried)`)
  lines.push(`links:   ${h.links.live.length} live${list(h.links.live)}; ${h.links.down.length} down${list(h.links.down)}`)
  const why = reasons(h)
  lines.push(why.length ? `health: attention (${why.join(', ')})` : 'health: ok')
  return lines
}
