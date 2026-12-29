/**
 * In-flight thread records: one memory of shape `thread` per item a member is carrying.
 *
 * The record is append-only. Every open, note, proposal and confirmation is one entry with its
 * time and writer, and the current fields (status, next step, waiting on, deliverables) are
 * derived from the entries. A write reads the record, appends, and ingests the whole text inside
 * one immediate transaction, so two writers on one thread queue rather than overwrite each other.
 *
 * Every write goes through ingest, so the secret gate holds a thread update exactly as it holds a
 * memory file, and the journal keeps every version.
 *
 * A record stays bounded: past KEEP_ENTRIES (or KEEP_BYTES) the older entries fold into one carried
 * entry that derives the same fields and outlines what it folded. The folded entries stay in the
 * journal's earlier versions of the record; `thread show --all` (threadHistory) reads them back.
 *
 * Only the owner, writing for itself, moves a thread to done, and only from done-proposed. Nothing
 * here closes a thread by inference.
 *
 * Every write also rewrites the owner's index file (threadIndexPath): that member's open threads as
 * `thread list --all --json` rows, so a hook outside the module process reads them without a spawn.
 */
import fs from 'node:fs'
import path from 'node:path'

import { bodyOf } from './consume.js'
import { ingest, type IngestDeps } from './ingest.js'
import { hashContent, type Journal } from './journal.js'
import type { MemoryStore } from './store.js'
import { threadIndexPath } from './threadIndex.js'
import type { Memory } from './types.js'
import type { SecretFinding } from '../../../core/secrets.js'

export { readThreadIndex, threadIndexPath } from './threadIndex.js'

export const THREAD_STATUSES = ['in-progress', 'waiting', 'blocked', 'parked', 'done-proposed', 'done'] as const
export type ThreadStatus = (typeof THREAD_STATUSES)[number]
/** What open and note may set; done-proposed and done have their own verbs. */
export const WORKING_STATUSES = ['in-progress', 'waiting', 'blocked', 'parked'] as const satisfies readonly ThreadStatus[]
type WorkingStatus = (typeof WORKING_STATUSES)[number]

export type Writer = { member: string; viaSubagent?: boolean }

/**
 * What a carried entry stands in for: the entries folded into it, and the derived values that
 * cannot be read back from its own fields (when the next step and the wait were set).
 */
type Carried = {
  count: number
  from: number
  to: number
  nextAt: number
  waitingSince?: number
  results: string[]
  /** One line per folded entry, newest kept when over DIGEST_BYTES. */
  digest: string[]
  digestDropped: number
}

type Entry = {
  at: number
  by: string
  via?: 'subagent'
  verb: 'open' | 'note' | 'propose-done' | 'confirm' | 'carried'
  carried?: Carried
  project?: string
  status?: ThreadStatus
  next?: string
  result?: string
  deliverables?: string[]
  waitingOn?: { member: string; topic: string }
  pin?: boolean
}

export type Thread = {
  name: string
  project: string
  owner: string
  status: ThreadStatus
  nextStep: string
  nextStepAt: number
  waitingOn: { member: string; topic: string; since: number } | null
  pinned: boolean
  deliverables: string[]
  results: string[]
  updatedAt: number
  entries: Entry[]
}

/** The shape `thread list --json` prints; other modules and the launcher read it. */
export type ThreadJson = {
  name: string
  status: ThreadStatus
  next_step: string
  next_step_at: number
  waiting_on: { member: string; topic: string; since: number } | null
  owner: string
  project: string
  pinned: boolean
  deliverables: string[]
  updated_at: number
}

export class ThreadRefused extends Error {
  override name = 'ThreadRefused'
}

/** The secret gate held the update: nothing was written. */
export class ThreadHeld extends Error {
  override name = 'ThreadHeld'
  constructor(
    readonly thread: string,
    readonly hash: string,
    readonly findings: SecretFinding[],
  ) {
    super(
      `update to thread ${thread} held by the secret gate (${[...new Set(findings.map((f) => f.kind))].join(', ')}); ` +
        `nothing was written and the thread is as it was. Rewrite the text without the credential-shaped value ` +
        `(cortex-memory unquarantine ${hash.slice(0, 12)} drops the held entry)`,
    )
  }
}

const refuse = (msg: string): never => {
  throw new ThreadRefused(msg)
}

export const threadSource = (project: string, name: string) => `thread:${project}/${name}`
/** A thread record written here, or one adopted from a peer (its source carries the peer's prefix). */
export const isThreadRecord = (m: Pick<Memory, 'source' | 'shape'>) => m.shape === 'thread' && /^(?:[^:/]+:)?thread:/.test(m.source)

const HISTORY_OPEN = '```thread-history'
const HISTORY_CLOSE = '```'

const entriesOf = (body: string): Entry[] => {
  const lines = body.split('\n')
  const start = lines.indexOf(HISTORY_OPEN)
  if (start < 0) return []
  const out: Entry[] = []
  for (const line of lines.slice(start + 1)) {
    if (line === HISTORY_CLOSE) break
    if (line.trim()) out.push(JSON.parse(line) as Entry)
  }
  return out
}

const writerOf = (e: Entry) => `${e.by}${e.via ? ' via subagent' : ''}`

export const derive = (name: string, project: string, entries: Entry[]): Thread => {
  const t: Thread = {
    name,
    project,
    owner: entries[0]?.by ?? '',
    status: 'in-progress',
    nextStep: '',
    nextStepAt: 0,
    waitingOn: null,
    pinned: false,
    deliverables: [],
    results: [],
    updatedAt: 0,
    entries,
  }
  for (const e of entries) {
    if (e.pin !== undefined) t.pinned = e.pin
    if (e.next !== undefined) {
      t.nextStep = e.next
      t.nextStepAt = e.at
    }
    if (e.result !== undefined) t.results.push(e.result)
    for (const d of e.deliverables ?? []) if (!t.deliverables.includes(d)) t.deliverables.push(d)
    if (e.carried) {
      t.nextStepAt = e.carried.nextAt
      t.results.push(...e.carried.results)
    }
    if (e.waitingOn) {
      const same = t.waitingOn && t.waitingOn.member === e.waitingOn.member && t.waitingOn.topic === e.waitingOn.topic
      if (!same || e.carried) t.waitingOn = { member: e.waitingOn.member, topic: e.waitingOn.topic, since: e.carried?.waitingSince ?? e.at }
    }
    if (e.status) t.status = e.status
    if (t.status !== 'waiting') t.waitingOn = null
    t.updatedAt = e.at
  }
  return t
}

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim()
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 16) + 'Z'

/** How a thread record stays bounded: the opening entry, one carried entry, and the newest entries within both caps. */
export const KEEP_ENTRIES = 30
export const KEEP_BYTES = 32 * 1024
const DIGEST_BYTES = 8 * 1024
const DIGEST_NEXT_CHARS = 100

const digestLine = (e: Entry) =>
  [iso(e.at), e.verb, e.status ?? '', e.next !== undefined ? oneLine(e.next).slice(0, DIGEST_NEXT_CHARS) : ''].filter(Boolean).join(' ')

/**
 * Folds every entry between the opening one and the newest kept into one carried entry whose
 * fields derive to the same thread. The folded entries stay in the journal's earlier versions of
 * the record (threadHistory reads them back); the digest keeps their outline in the record itself.
 */
export const fold = (entries: Entry[]): Entry[] => {
  const [first, ...rest] = entries
  if (!first) return entries
  let keep = 0
  let bytes = 0
  for (let i = rest.length - 1; i >= 0 && keep < KEEP_ENTRIES; i--) {
    if (rest[i]!.verb === 'carried') break
    bytes += JSON.stringify(rest[i]).length
    if (keep && bytes > KEEP_BYTES) break
    keep++
  }
  const folded = rest.slice(0, rest.length - keep)
  if (!folded.length || (folded.length === 1 && folded[0]!.verb === 'carried')) return entries
  const kept = rest.slice(rest.length - keep)
  const prior = folded[0]!.carried
  const own = prior ? folded.slice(1) : folded
  const state = derive('', '', [first, ...folded])
  const last = folded[folded.length - 1]!
  const digest = [...(prior?.digest ?? []), ...own.map(digestLine)]
  let dropped = prior?.digestDropped ?? 0
  while (digest.length > 1 && Buffer.byteLength(digest.join('\n')) > DIGEST_BYTES) {
    digest.shift()
    dropped++
  }
  const carried: Entry = {
    at: last.at,
    by: last.by,
    verb: 'carried',
    status: state.status,
    next: state.nextStep,
    pin: state.pinned,
    ...(state.deliverables.length ? { deliverables: state.deliverables } : {}),
    ...(state.waitingOn ? { waitingOn: { member: state.waitingOn.member, topic: state.waitingOn.topic } } : {}),
    carried: {
      count: (prior?.count ?? 0) + own.length,
      from: prior?.from ?? own[0]!.at,
      to: last.at,
      nextAt: state.nextStepAt,
      ...(state.waitingOn ? { waitingSince: state.waitingOn.since } : {}),
      results: state.results,
      digest,
      digestDropped: dropped,
    },
  }
  return [first, carried, ...kept]
}

const entryLine = (e: Entry): string => {
  const parts = [`${iso(e.at)} ${writerOf(e)} ${e.verb}`]
  if (e.status) parts.push(`status ${e.status}`)
  if (e.next !== undefined) parts.push(`next: ${oneLine(e.next)}`)
  if (e.result !== undefined) parts.push(`result: ${oneLine(e.result)}`)
  if (e.waitingOn) parts.push(`waiting on ${e.waitingOn.member} about ${oneLine(e.waitingOn.topic)}`)
  if (e.deliverables?.length) parts.push(`deliverables: ${e.deliverables.join(', ')}`)
  return `- ${parts.join('; ')}`
}

const carriedLines = (t: Thread, e: Entry): string[] => {
  const c = e.carried!
  return [
    `- ${c.count} earlier entries, ${iso(c.from)} to ${iso(c.to)}, folded into this one to keep the record small. ` +
      `Every one is kept in the journal: cortex-memory thread show ${t.name} --project ${t.project} --all prints them in full.`,
    ...(c.digestDropped ? [`  (${c.digestDropped} oldest not outlined here)`] : []),
    ...c.digest.map((l) => `  ${l}`),
  ]
}

const render = (t: Thread): string => {
  const head = [
    '---',
    `name: ${t.name}`,
    `description: thread ${t.status}; next: ${oneLine(t.nextStep) || '(none)'}`,
    'type: thread',
    '---',
    '',
    `Thread ${t.name}, project ${t.project}, owned by ${t.owner}${t.pinned ? ', pinned' : ''}.`,
    `Status: ${t.status}. Next step: ${t.nextStep || '(none)'}`,
  ]
  if (t.waitingOn) head.push(`Waiting on ${t.waitingOn.member} about ${t.waitingOn.topic}, since ${iso(t.waitingOn.since)}.`)
  if (t.deliverables.length) head.push(`Deliverables: ${t.deliverables.join(', ')}`)
  const log = t.entries.flatMap((e) => {
    if (e.carried) return carriedLines(t, e)
    return entryLine(e)
  })
  return [
    ...head,
    '',
    'History, oldest first:',
    ...log,
    '',
    // The machine-readable copy the fields are derived from; the list above is for people.
    HISTORY_OPEN,
    ...t.entries.map((e) => JSON.stringify(e)),
    HISTORY_CLOSE,
    '',
  ].join('\n')
}

const fromMemory = (m: Memory): Thread => derive(m.name, m.scope, entriesOf(m.content))

/**
 * Every entry ever written to a thread, oldest first, read back from all its versions in the
 * journal (own segments and peers): what a carried entry folded is here in full.
 */
export const threadHistory = (journal: Pick<Journal, 'recordsContaining'>, project: string, name: string): Entry[] => {
  const own = threadSource(project, name)
  const byKey = new Map<string, Entry>()
  // The source as it sits in a record's JSON line, a peer's prefixed copy included.
  for (const r of journal.recordsContaining(`${JSON.stringify(own).slice(1)}`)) {
    if (r.kind !== 'memory' || r.slug !== name || r.scope !== project) continue
    if (r.source !== own && !r.source.endsWith(`:${own}`)) continue
    for (const e of entriesOf(r.content)) {
      if (e.verb === 'carried') continue
      byKey.set(JSON.stringify([e.at, e.by, e.verb, e.next ?? '', e.status ?? '', e.result ?? '']), e)
    }
  }
  return [...byKey.values()].sort((x, y) => x.at - y.at)
}


/** Every live thread record, one per project and name (the newest, where a peer's copy is also held). */
export const allThreads = (store: MemoryStore): Thread[] => {
  const newest = new Map<string, Memory>()
  for (const m of store.threadRecords()) {
    const key = `${m.scope}\n${m.name}`
    const seen = newest.get(key)
    if (!seen || m.authoredAt > seen.authoredAt) newest.set(key, m)
  }
  return [...newest.values()].map(fromMemory).filter((t) => t.entries.length)
}

const STATUS_ORDER: Record<ThreadStatus, number> = { 'in-progress': 0, waiting: 1, blocked: 2, parked: 3, 'done-proposed': 4, done: 5 }
/** A stable order, so the same records always print the same bytes. */
export const byStatusThenName = (a: Thread, b: Thread) =>
  STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || a.name.localeCompare(b.name) || a.project.localeCompare(b.project)

export type ListOptions = { owner?: string; project?: string; all?: boolean; done?: boolean }

export const listThreads = (store: MemoryStore, o: ListOptions): Thread[] =>
  allThreads(store)
    .filter((t) => (o.owner === undefined || t.owner === o.owner) && (o.all || t.project === o.project) && (o.done || t.status !== 'done'))
    .sort(byStatusThenName)

export const toJson = (t: Thread): ThreadJson => ({
  name: t.name,
  status: t.status,
  next_step: t.nextStep,
  next_step_at: t.nextStepAt,
  waiting_on: t.waitingOn,
  owner: t.owner,
  project: t.project,
  pinned: t.pinned,
  deliverables: t.deliverables,
  updated_at: t.updatedAt,
})

export type ThreadDeps = Pick<IngestDeps, 'store' | 'journal' | 'onIngested' | 'now'> & { machine: string; sessionId?: string; indexDir?: string }


const writeIndex = (dir: string, store: MemoryStore, member: string) => {
  const file = threadIndexPath(dir, member)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(listThreads(store, { owner: member, all: true }).map(toJson)))
  fs.renameSync(tmp, file)
}


/**
 * Find a thread by name. With no project given, a name held in one project is enough; one held
 * in several is narrowed to the caller's project, then to the writer's own, or refused.
 */
const locate = (store: MemoryStore, name: string, writer: Writer, project?: string, here?: string): Thread => {
  const named = allThreads(store).filter((t) => t.name === name && (project === undefined || t.project === project))
  if (named.length === 1) return named[0]!
  if (!named.length) return refuse(`no thread named ${name}${project ? ` in project ${project}` : ''}`)
  const narrowed = [(ts: Thread[]) => ts.filter((t) => t.project === here), (ts: Thread[]) => ts.filter((t) => t.owner === writer.member)]
  let pool = named
  for (const step of narrowed) {
    const next = step(pool)
    if (next.length === 1) return next[0]!
    if (next.length) pool = next
  }
  return refuse(`thread ${name} is in ${named.length} projects (${named.map((t) => t.project).join(', ')}); name one with --project`)
}

const write = (deps: ThreadDeps, t: Thread, entry: Omit<Entry, 'at'>): Thread => {
  const now = deps.now ?? Date.now
  // Never earlier than the last entry: ingest keeps a row over a version older than it.
  const at = Math.max(now(), t.updatedAt)
  const next = derive(t.name, t.project, fold([...t.entries, { at, ...entry }]))
  const content = render(next)
  const body = bodyOf(content)
  const r = ingest(
    {
      content,
      body,
      slug: t.name,
      scope: t.project,
      source: threadSource(t.project, t.name),
      machine: deps.machine,
      authoredAt: at,
      ...(deps.sessionId ? { sessionId: deps.sessionId } : {}),
    },
    { ...deps, now: () => at },
  )
  if (r.status === 'quarantined') throw new ThreadHeld(t.name, hashContent(body), r.findings)
  return next
}

/**
 * One read-append-write as a single immediate transaction: a second writer waits for the first
 * and then appends to what the first wrote. A held update is thrown after the transaction, so
 * the gate's record of the hold is kept.
 */
const atomically = (deps: ThreadDeps, fn: () => Thread): Thread => {
  let held: ThreadHeld | undefined
  const out = deps.store.immediate(() => {
    try {
      return fn()
    } catch (err) {
      if (err instanceof ThreadHeld) {
        held = err
        return null
      }
      throw err
    }
  })
  if (held) throw held
  if (deps.indexDir) writeIndex(deps.indexDir, deps.store, out!.owner)
  return out!
}

const viaOf = (w: Writer) => (w.viaSubagent ? { via: 'subagent' as const } : {})

const checkStatus = (s: string | undefined): WorkingStatus | undefined => {
  if (s === undefined) return undefined
  if (!(WORKING_STATUSES as readonly string[]).includes(s)) refuse(`status must be one of ${WORKING_STATUSES.join(', ')} (done-proposed comes from propose-done, done from confirm)`)
  return s as WorkingStatus
}

const waitingFields = (status: WorkingStatus | undefined, current: Thread | null, w?: { member?: string; topic?: string }) => {
  if (w?.member !== undefined && !w.topic) refuse('--waiting-on needs --topic')
  if (w?.topic !== undefined && w.member === undefined) refuse('--topic needs --waiting-on')
  const waitingOn = w?.member ? { member: w.member, topic: w.topic! } : undefined
  const effective = status ?? (waitingOn ? 'waiting' : undefined)
  if (waitingOn && effective !== 'waiting') refuse(`--waiting-on goes with status waiting, not ${effective}`)
  if (effective === 'waiting' && !waitingOn && !(current?.status === 'waiting' && current.waitingOn)) {
    refuse('a waiting thread names who it waits on: add --waiting-on <member> --topic "<text>"')
  }
  return { ...(effective ? { status: effective } : {}), ...(waitingOn ? { waitingOn } : {}) }
}

export type OpenInput = {
  name: string
  project: string
  next: string
  status?: string
  pin?: boolean
  waitingOn?: { member?: string; topic?: string }
}

export const openThread = (deps: ThreadDeps, i: OpenInput, writer: Writer): Thread =>
  atomically(deps, () => {
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(i.name)) refuse('a thread name is letters, digits, dot, dash and underscore')
    if (!i.next.trim()) refuse('open needs --next "<text>"')
    const existing = allThreads(deps.store).find((t) => t.name === i.name && t.project === i.project)
    if (existing) refuse(`thread ${i.name} already exists in project ${i.project} (${existing.status}, owned by ${existing.owner}); note it, or open another name`)
    const fields = waitingFields(checkStatus(i.status), null, i.waitingOn)
    return write(deps, derive(i.name, i.project, []), {
      by: writer.member,
      ...viaOf(writer),
      verb: 'open',
      project: i.project,
      next: i.next,
      pin: !!i.pin,
      ...fields,
      status: fields.status ?? 'in-progress',
    })
  })

export type NoteInput = {
  name: string
  project?: string
  /** The caller's own project, to tell apart threads of one name in several. */
  here?: string
  next?: string
  status?: string
  result?: string
  deliverables?: string[]
  waitingOn?: { member?: string; topic?: string }
}

const unlessDone = (t: Thread) => {
  if (t.status === 'done') refuse(`thread ${t.name} is done; open a new thread for new work`)
}

export const noteThread = (deps: ThreadDeps, i: NoteInput, writer: Writer): Thread =>
  atomically(deps, () => {
    const t = locate(deps.store, i.name, writer, i.project, i.here)
    unlessDone(t)
    const fields = waitingFields(checkStatus(i.status), t, i.waitingOn)
    const deliverables = i.deliverables?.filter(Boolean) ?? []
    if (i.next === undefined && i.result === undefined && !deliverables.length && !Object.keys(fields).length) {
      refuse('nothing to note: give --next, --status, --result, --deliverable or --waiting-on')
    }
    return write(deps, t, {
      by: writer.member,
      ...viaOf(writer),
      verb: 'note',
      ...fields,
      ...(i.next !== undefined ? { next: i.next } : {}),
      ...(i.result !== undefined ? { result: i.result } : {}),
      ...(deliverables.length ? { deliverables } : {}),
    })
  })

export const proposeDone = (deps: ThreadDeps, i: { name: string; project?: string; here?: string; result: string; deliverables?: string[] }, writer: Writer): Thread =>
  atomically(deps, () => {
    if (!i.result.trim()) refuse('propose-done needs --result "<text>"')
    const t = locate(deps.store, i.name, writer, i.project, i.here)
    unlessDone(t)
    const deliverables = i.deliverables?.filter(Boolean) ?? []
    return write(deps, t, {
      by: writer.member,
      ...viaOf(writer),
      verb: 'propose-done',
      status: 'done-proposed',
      result: i.result,
      ...(deliverables.length ? { deliverables } : {}),
    })
  })

export const confirmThread = (deps: ThreadDeps, i: { name: string; project?: string; here?: string }, writer: Writer): Thread =>
  atomically(deps, () => {
    if (writer.viaSubagent) refuse('a subagent may not confirm a thread; it proposes done and the owner confirms')
    const t = locate(deps.store, i.name, writer, i.project, i.here)
    if (t.owner !== writer.member) refuse(`only the owner (${t.owner}) confirms thread ${t.name}`)
    if (t.status !== 'done-proposed') refuse(`thread ${t.name} is ${t.status}; only a done-proposed thread is confirmed (propose-done first)`)
    return write(deps, t, { by: writer.member, verb: 'confirm', status: 'done' })
  })

/** A thread as `thread show` prints it: the record, or with `all` every entry ever written. */
export const showThread = (deps: Pick<ThreadDeps, 'store' | 'journal'>, i: { name: string; project?: string; here?: string; all?: boolean }, writer: Writer): string[] => {
  const t = locate(deps.store, i.name, writer, i.project, i.here)
  const head = `thread ${t.name} (${t.project}), owned by ${t.owner}: ${t.status}; next: ${t.nextStep || '(none)'}`
  if (!i.all) return [head, ...t.entries.flatMap((e) => (e.carried ? carriedLines(t, e) : [entryLine(e)]))]
  const every = threadHistory(deps.journal, t.project, t.name)
  return [head, `every entry, oldest first (${every.length}):`, ...every.map(entryLine)]
}

export const THREADS_HEADING = '## Cortex: your open threads'

/** The session days a thread may sit untouched and still be in the session-start block. */
export const RECENT_SESSION_DAYS = 7

/**
 * One line per recent open thread, for SessionStart. The same records give the same bytes.
 * `since` is the start of the window: older threads stay open and are counted in one line, so the
 * model can offer them; pinned and done-proposed threads show at any age. No `since`: all show.
 */
export const renderThreads = (store: MemoryStore, member: string, project: string | undefined, since?: number): string => {
  const mine = listThreads(store, { owner: member, all: true })
  if (!mine.length) return ''
  const here = mine.filter((t) => t.project === project)
  const elsewhere = mine.length - here.length
  const recent = here.filter((t) => since === undefined || t.updatedAt >= since || t.pinned || t.status === 'done-proposed')
  const older = here.length - recent.length
  const short = (s: string) => (s.length > 160 ? `${s.slice(0, 159)}…` : s)
  const lines = recent.map((t) => {
    const parts = [`- ${t.name} [${t.status}${t.pinned ? ', pinned' : ''}]`]
    if (t.waitingOn) parts.push(`on ${t.waitingOn.member} about "${short(oneLine(t.waitingOn.topic))}" since ${iso(t.waitingOn.since)}`)
    if (t.status === 'done-proposed') parts.push(`result: ${short(oneLine(t.results.at(-1) ?? ''))}; confirm: cortex-memory thread confirm ${t.name}`)
    else parts.push(`next: ${short(oneLine(t.nextStep)) || '(none)'}`)
    return parts.join(' ')
  })
  if (older) {
    lines.push(
      `(${older} older open thread${older === 1 ? '' : 's'}, no activity in the last ${RECENT_SESSION_DAYS} session days: ` +
        'cortex-memory thread list shows every open thread here; offer them when asked about open threads)',
    )
  }
  if (elsewhere) lines.push(`(${elsewhere} more in other projects: cortex-memory thread list --all)`)
  return `${THREADS_HEADING} (${member}${project ? `, project ${project}` : ''})\n${lines.join('\n')}`
}
