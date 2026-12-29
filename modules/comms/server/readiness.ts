/**
 * Is this session at a point where its context can go (a compact, or a recycle into a fresh session)?
 *
 * Only if nothing in it is the only copy of something. The gaps it checks:
 *   records  every open thread has a status and a next_step written in this turn's window;
 *            a waiting thread names its member, topic and since
 *   bus      no message read and left unanswered (replied to or acked); every claim in progress has a thread
 *   repo     no uncommitted tracked change and nothing unpushed, in the cwd's repo and in each repo
 *            holding a deliverable of an open thread
 *   agents   the caller says no background subagent runs (the CLI cannot see them)
 *
 * The turn's window starts at the later of the member's last recorded prompt and READY_WINDOW_MS
 * ago. The prompt bounds a turn a person started; a turn woken by a watcher event records no
 * prompt, so the age bounds that one.
 */
import { execFile, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { tsxBin } from '../../../core/paths.js'
import { readThreadIndex } from '../../memory/server/api.js'
import type { Comms, InboxItem } from './comms.js'
import type { LocalIdentity } from './identity.js'
import { clearHold, HOLD_MS, readHold, readSettings, recordHold, type Hold } from './sessionMode.js'
import { lastPromptAt, recordStandDown } from './watchState.js'

export type Thread = {
  name: string
  status: string
  next_step?: string
  next_step_at?: number
  waiting_on?: { member?: string; topic?: string; since?: number | string } | null
  owner?: string
  project?: string
  pinned?: boolean
  deliverables?: string[]
  updated_at?: number
}

export type ThreadSource = (member: string) => Promise<Thread[]>

export const READY_WINDOW_MS = 15 * 60_000
/** Read messages older than this are history, not work this context still owes. */
export const READ_WINDOW_MS = 24 * 60 * 60_000

const STATUSES = new Set(['in-progress', 'waiting', 'blocked', 'parked', 'done-proposed', 'done'])

const REPO = path.resolve(import.meta.dirname, '..', '..', '..')

/**
 * The member's thread records in every project, from the memory module's CLI. `--all`, because a
 * thread opened with --project is not in the cwd's project, and a compact loses its context too.
 */
export const threadsFromCli = (timeoutMs = 10_000, opts: { env?: NodeJS.ProcessEnv; cwd?: string } = {}): ThreadSource => (member) =>
  new Promise((resolve, reject) => {
    execFile(
      tsxBin(REPO),
      [path.join(REPO, 'bin', 'cortex-memory.ts'), 'thread', 'list', '--owner', member, '--all', '--json'],
      { timeout: timeoutMs, encoding: 'utf-8', maxBuffer: 8 * 1024 * 1024, ...opts },
      (err, stdout, stderr) => {
        if (err) return reject(new Error(`cortex-memory thread list failed: ${(stderr || err.message).trim().split('\n').pop()}`))
        try {
          resolve(JSON.parse(stdout) as Thread[])
        } catch {
          reject(new Error('cortex-memory thread list did not return JSON'))
        }
      },
    )
  })

/**
 * The member's open threads from the index file memory keeps beside its data (every thread write
 * rewrites it), so a hook reads them without spawning the CLI. No index means no thread was ever
 * written for the member, which is no threads, not an error.
 */
export const threadsFromIndex = (memoryDir: string): ThreadSource => async (member) => readThreadIndex(memoryDir, member) ?? []

export const isOpen = (t: Thread) => t.status !== 'done'

export const toMs = (v: number | string | undefined): number | undefined => {
  if (v === undefined) return undefined
  const n = typeof v === 'number' ? v : Date.parse(v)
  return Number.isFinite(n) ? n : undefined
}

const memberOf = (from: string) => from.split('/').pop()!.split(':').pop()!

/** Does `from` (role/member, maybe node-qualified) come from this member or role? */
export const fromAwaited = (from: string, awaited: string): boolean => {
  const bare = from.includes(':') ? from.slice(from.lastIndexOf(':') + 1) : from
  return memberOf(bare) === awaited || bare.split('/')[0] === awaited || bare === awaited
}

/** A thread carries a claim when its record names the message id (in its name, next_step or links). */
export const mentions = (t: Thread, id: string): boolean => new RegExp(`(^|[^\\w.])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w])`).test(JSON.stringify(t))

const hhmm = (t: number) => new Date(t).toISOString().slice(0, 16).replace('T', ' ') + 'Z'

export const threadGaps = (threads: Thread[], windowStart: number): string[] => {
  const gaps: string[] = []
  for (const t of threads.filter(isOpen).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!STATUSES.has(t.status)) gaps.push(`thread ${t.name}: no valid status (has "${t.status ?? ''}")`)
    const at = toMs(t.next_step_at)
    if (!t.next_step?.trim()) gaps.push(`thread ${t.name}: no next_step`)
    else if (at === undefined || at < windowStart) gaps.push(`thread ${t.name}: next_step not written this turn (${at === undefined ? 'no time' : `written ${hhmm(at)}`}, needs ${hhmm(windowStart)} or later)`)
    if (t.status === 'waiting') {
      const w = t.waiting_on
      const missing = (['member', 'topic', 'since'] as const).filter((k) => !w?.[k])
      if (missing.length) gaps.push(`thread ${t.name}: waiting with no ${missing.join(', ')}`)
    }
  }
  return gaps
}

/** Read messages nobody has answered: unclaimed work, a direct message with no reply or ack, an expected answer not given. */
export const busGaps = async (comms: Comms, local: LocalIdentity, member: string, threads: Thread[], now: number): Promise<string[]> => {
  const gaps: string[] = []
  const seen = local.seen(member)
  const replied = local.replied(member)
  const answered = local.awaits(member)
  const read = (await comms.inbox(member, { includeSeen: true })).filter((i) => seen.has(i.id) && now - i.stamp <= READ_WINDOW_MS && !i.notify)
  const unanswered = (i: InboxItem): string | undefined => {
    if (i.awaits && answered[i.awaits.key] !== 'answered') return `an answer is expected (${i.awaits.how})`
    if (replied.has(i.id)) return undefined
    if (i.ownership?.state === 'unclaimed') return 'work read, neither claimed nor answered'
    if (!i.ownership && !i.ref && !i.foreign) return 'read, not replied to (cortex-role ack <id> if it needs no reply)'
    return undefined
  }
  for (const i of read) {
    const why = unanswered(i)
    if (why) gaps.push(`message ${i.id} from ${i.from}: ${why}`)
  }
  const open = threads.filter(isOpen)
  for (const c of await comms.openClaims(member)) {
    if (!open.some((t) => mentions(t, c.id))) gaps.push(`claim ${c.id} from ${c.from}: no open thread names it`)
  }
  return gaps
}

type Run = (args: string[], cwd: string) => { status: number | null; stdout: string }
const git: Run = (args, cwd) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf-8', timeout: 10_000 })
  return { status: r.status, stdout: r.stdout ?? '' }
}

const repoRoot = (dir: string, run: Run): string | undefined => {
  const top = run(['rev-parse', '--show-toplevel'], dir)
  return top.status === 0 ? top.stdout.trim() : undefined
}

const dirOf = (p: string): string => (fs.statSync(p, { throwIfNoEntry: false })?.isDirectory() ? p : path.dirname(p))

/** The cwd's repo and every repo holding a deliverable of an open thread, once each. */
export const repoRoots = (cwd: string, threads: Thread[], run: Run = git): string[] => {
  const dirs = [cwd, ...threads.filter(isOpen).flatMap((t) => t.deliverables ?? []).map((d) => dirOf(path.resolve(cwd, d)))]
  const roots = dirs.map((d) => repoRoot(d, run)).filter((r): r is string => r !== undefined)
  return [...new Set(roots)]
}

/** Uncommitted tracked changes, or commits not on the upstream. A repo with no remote has nowhere to push. */
export const rootGaps = (root: string, run: Run = git): string[] => {
  const gaps: string[] = []
  const dirty = run(['status', '--porcelain', '--untracked-files=no'], root).stdout.trim()
  if (dirty) gaps.push(`repo ${root}: uncommitted changes to ${dirty.split('\n').length} tracked file(s)`)
  const upstream = run(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], root)
  if (upstream.status !== 0) {
    if (run(['remote'], root).stdout.trim()) gaps.push(`repo ${root}: the branch has no upstream, so its work is not pushed`)
    return gaps
  }
  const ahead = Number(run(['rev-list', '--count', '@{u}..HEAD'], root).stdout.trim() || 0)
  if (ahead > 0) gaps.push(`repo ${root}: ${ahead} commit(s) not pushed to ${upstream.stdout.trim()}`)
  return gaps
}

export const repoGaps = (cwd: string, threads: Thread[] = [], run: Run = git): string[] =>
  repoRoots(cwd, threads, run).flatMap((root) => rootGaps(root, run))

export type ReadyDeps = {
  comms: Comms
  local: LocalIdentity
  dir: string
  member: string
  threads: ThreadSource
  cwd: string
  noBackground: boolean
  now?: number
  run?: Run
}

export const readiness = async (d: ReadyDeps): Promise<{ gaps: string[]; threads: Thread[] }> => {
  const now = d.now ?? Date.now()
  const gaps: string[] = []
  let threads: Thread[] = []
  try {
    threads = await d.threads(d.member)
  } catch (err) {
    gaps.push(`thread records unreadable: ${err instanceof Error ? err.message : String(err)}`)
  }
  const windowStart = Math.max(lastPromptAt(d.dir, d.member) ?? 0, now - READY_WINDOW_MS)
  gaps.push(...threadGaps(threads, windowStart))
  gaps.push(...(await busGaps(d.comms, d.local, d.member, threads, now)))
  gaps.push(...repoGaps(d.cwd, threads, d.run))
  if (!d.noBackground) gaps.push('no background subagent may be running: once none is, say so with --no-background')
  return { gaps, threads }
}

export type ReadyEnv = { node: string; tmux?: string }

/** Where a person finds this session: the node, and the tmux pane when it runs in one. */
export const readyEnv = (env: NodeJS.ProcessEnv = process.env): ReadyEnv => {
  const node = env.CKN_MACHINE ?? os.hostname()
  if (!env.TMUX && !env.TMUX_PANE) return { node }
  const pane = env.TMUX_PANE
  const r = spawnSync('tmux', ['display-message', '-p', ...(pane ? ['-t', pane] : []), '#{session_name}:#{window_index}.#{pane_index}'], { encoding: 'utf-8', timeout: 2_000 })
  const target = r.status === 0 ? r.stdout.trim() : ''
  return { node, tmux: target || pane || 'this tmux session' }
}

export const readyText = (member: string, where: ReadyEnv): string =>
  `${member} on ${where.node} is ready to compact${where.tmux ? ` (tmux ${where.tmux})` : ''}`

export type Outcome = { ok: true; lines: string[] } | { ok: false; lines: string[] }

export const readyCompact = async (d: ReadyDeps & { where: ReadyEnv }): Promise<Outcome> => {
  const s = readSettings(d.dir, d.member)
  if (s.mode !== 'agent') return { ok: false, lines: [`ready-compact is for agent mode; ${d.member} is in ${s.mode} mode (cortex-role session mode agent)`] }
  if (!s.orchestrator) return { ok: false, lines: ['no orchestrator to tell: cortex-role session orchestrator <role>'] }
  const held = readHold(d.dir, d.member)
  const now = d.now ?? Date.now()
  if (held && now - held.at < HOLD_MS) return { ok: false, lines: [`already sent to ${held.orchestrator} at ${hhmm(held.at)}; the compact is pending`] }
  const { gaps } = await readiness(d)
  if (gaps.length) return { ok: false, lines: ['not ready to compact; nothing was sent:', ...gaps.map((g) => `  - ${g}`)] }
  const r = await d.comms.send(d.member, s.orchestrator, readyText(d.member, d.where))
  if (!r.ok) return { ok: false, lines: [`the ready message did not go: ${r.outcome}`] }
  const hold: Hold = { at: now, orchestrator: s.orchestrator }
  recordHold(d.dir, d.member, hold)
  return { ok: true, lines: [`sent ${r.id} to ${s.orchestrator}. Compact pending: answer any new event with one line and start no new work until it lands.`] }
}

/**
 * The recycle flag the launcher reads. The launcher names it in CKN_RECYCLE_FLAG; without that it
 * is the member's own, $XDG_STATE_HOME/ckn/recycle.<member> (else under ~/.local/state), so two
 * sessions in one container never restart each other.
 */
export const recycleFlagPath = (member: string, env: NodeJS.ProcessEnv = process.env): string =>
  env.CKN_RECYCLE_FLAG ||
  path.join(env.XDG_STATE_HOME || path.join(env.HOME || os.homedir(), '.local', 'state'), 'ckn', `recycle.${member.replace(/[^\w.-]/g, '_')}`)

export type Terminator = { find: () => number | undefined; kill: (pid: number) => void }

type Proc = { ppid: number; comm: string; args: string }
const psInfo = (pid: number): Proc | undefined => {
  const r = spawnSync('ps', ['-o', 'ppid=', '-o', 'comm=', '-p', String(pid)], { encoding: 'utf-8' })
  const a = spawnSync('ps', ['-o', 'args=', '-p', String(pid)], { encoding: 'utf-8' })
  const m = /^\s*(\d+)\s+(.*)$/.exec(r.stdout.trim())
  return m ? { ppid: Number(m[1]), comm: m[2]!.trim(), args: a.stdout.trim() } : undefined
}

const isClaude = (p: Proc) =>
  path.basename(p.comm) === 'claude' || p.args.split(/\s+/).slice(0, 2).some((w) => path.basename(w) === 'claude')

/** The nearest claude process above this one. */
export const claudeAncestor = (start = process.ppid, info: (pid: number) => Proc | undefined = psInfo): number | undefined => {
  for (let pid = start, hops = 0; pid > 1 && hops < 32; hops++) {
    const p = info(pid)
    if (!p) return undefined
    if (isClaude(p)) return pid
    pid = p.ppid
  }
  return undefined
}

export const sigterm: Terminator = { find: () => claudeAncestor(), kill: (pid) => process.kill(pid, 'SIGTERM') }

export const recycle = async (
  d: ReadyDeps & { reason: string; sessionId?: string; env?: NodeJS.ProcessEnv; terminator: Terminator },
): Promise<Outcome> => {
  const s = readSettings(d.dir, d.member)
  if (s.context !== 'fresh') return { ok: false, lines: [`recycle is for context fresh; ${d.member} keeps its context (cortex-role session context fresh)`] }
  const { gaps, threads } = await readiness(d)
  for (const t of threads.filter((t) => t.pinned && t.status === 'in-progress')) gaps.push(`thread ${t.name} is pinned and in progress: it needs this session's context`)
  if (gaps.length) return { ok: false, lines: ['not recycling; nothing was changed:', ...gaps.map((g) => `  - ${g}`)] }
  const pid = d.terminator.find()
  if (!pid) return { ok: false, lines: ['no claude process above this command, so there is nothing to end; nothing was changed'] }
  const now = d.now ?? Date.now()
  recordStandDown(d.dir, { member: d.member, ...(d.sessionId ? { sessionId: d.sessionId } : {}), at: now })
  clearHold(d.dir, d.member)
  const flag = recycleFlagPath(d.member, d.env)
  fs.mkdirSync(path.dirname(flag), { recursive: true })
  fs.writeFileSync(flag, `member=${d.member}\nreason=${d.reason.replace(/\s+/g, ' ').trim()}\n`)
  d.terminator.kill(pid)
  return { ok: true, lines: [`recycling ${d.member}: flag at ${flag}; ending claude (pid ${pid}) for a fresh start`] }
}
