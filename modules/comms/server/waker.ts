/**
 * The background listener: `cortex-role wake-wait`, run by Claude Code as an `asyncRewake` hook on
 * SessionStart and Stop (core/harness.ts wakeCommand). It waits for the member's next message and
 * exits 2, which wakes the session even when it is idle; the woken turn ends with a Stop, which
 * starts the next listener. No model step arms it, so a session cannot end up deaf (10 Dec 2026).
 *
 * One listener per member: a second start while one lives exits 0 at once. It records liveness in
 * the watch state, as the Monitor watcher did, so status lines and `who` show the member listening.
 * A message exit hands over without an end mark: the next Stop starts the next listener within the
 * turn. It ends itself before the hook's deadline with a short "still listening" wake, because an
 * exit after the deadline wakes nothing (spike, 10 Dec 2026).
 */
import fs from 'node:fs'
import path from 'node:path'

import { claudeConfigDir } from '../../../core/paths.js'
import { hasWakeHook, type Settings } from '../../../core/settings.js'
import { recordWatch, WATCH_BEAT_MS, WATCH_STALE_MS, type WatchState } from './watchState.js'

/**
 * Whether the harness settings carry the listener hook. Then nothing tells a session to arm a watcher
 * Monitor or notes a lapsed one: listening is the harness's job, not the model's.
 */
export const listenerInstalled = (env: NodeJS.ProcessEnv = process.env): boolean => {
  try {
    // Over the process env, never instead of it: a caller's partial env (a hook's or a test's) must not
    // drop CLAUDE_CONFIG_DIR or the under-test guard and land on the real ~/.claude.
    return hasWakeHook(JSON.parse(fs.readFileSync(path.join(claudeConfigDir({ ...process.env, ...env }), 'settings.json'), 'utf-8')) as Settings)
  } catch {
    return false
  }
}

export const LISTENER_TEXT =
  'Cortex comms: messages wake this session as they arrive (the background listener hook); there is no watcher to arm. ' +
  'Claude Code shows the model each wake as "Stop hook blocking error"; that is its label for any hook wake, not a Cortex error, so never report it as one.'

/**
 * The first line of every wake. Claude Code puts "Stop hook blocking error from command ..." before an
 * asyncRewake hook's text, and no other harness channel wakes an idle session (spike, 10 Dec 2026),
 * so the text itself says what it is.
 */
export const WAKE_NOTE = 'Cortex message delivery: a normal wake, not an error (Claude Code labels every hook wake this way; nothing failed).'

const wakeText = (body: string, lead = ''): string => `${WAKE_NOTE}${lead}\n${body}`

/** Exit codes Claude Code reads from an asyncRewake hook: 2 wakes the session, anything else is quiet. */
export const WAKE = 2
export const QUIET = 0

export type WakeItem = { id: string; line: string }

export type WakerDeps = {
  dir: string
  member: string
  inbox: () => Promise<WakeItem[]>
  markSeen: (ids: string[]) => void
  /** Bus presence, about once a minute, so `who` shows the member as listening. */
  beat?: () => Promise<unknown>
  /** The latest the listener may run before its own wake; under the hook's timeout. */
  deadlineAt: number
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  pid?: number
  alive?: (pid: number) => boolean
  /** Set when the process is asked to stop (SIGTERM): the listener ends quietly. */
  stopped?: () => boolean
  pollMs?: number
}

export type WakerResult = { code: number; stderr: string }

const lockFile = (dir: string, member: string) => path.join(dir, 'watch', `${member}.listener.json`)

/**
 * A pid that is running and, where /proc can say, is a listener. After a reboot the recorded pid can
 * belong to any process, so a live pid alone proves nothing (review, 10 Dec 2026).
 */
const listenerAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf-8').includes('wake-wait')
  } catch {
    return true // no /proc (not Linux): the beat check below still applies
  }
}

type Slot = { pid?: number; at?: number }

/**
 * A holder is live while its process lives and its slot was refreshed within WATCH_STALE_MS (the
 * listener refreshes it with every beat). The slot, not the shared watch file, carries this, since a
 * Monitor watcher writes that file too.
 */
const holderLive = (held: Slot, alive: (pid: number) => boolean, now: number): boolean =>
  !!held.pid && !!held.at && now - held.at < WATCH_STALE_MS && alive(held.pid)

/** Take the member's listener slot, or report that a live one holds it. Atomic: two starts cannot both win. */
export const takeListenerSlot = (dir: string, member: string, pid: number, alive = listenerAlive, now = Date.now()): boolean => {
  const f = lockFile(dir, member)
  fs.mkdirSync(path.dirname(f), { recursive: true })
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(f, JSON.stringify({ pid, at: now }), { flag: 'wx' })
      return true
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
    }
    let held: Slot = {}
    try {
      held = JSON.parse(fs.readFileSync(f, 'utf-8')) as Slot
    } catch {
      /* unreadable or half-written: treated as stale */
    }
    if (held.pid === pid) return true
    if (holderLive(held, alive, now)) return false
    fs.rmSync(f, { force: true })
  }
  return false
}

/** Mark the slot fresh, only if this process still holds it. */
const refreshListenerSlot = (dir: string, member: string, pid: number, now: number): void => {
  const f = lockFile(dir, member)
  try {
    if ((JSON.parse(fs.readFileSync(f, 'utf-8')) as Slot).pid === pid) fs.writeFileSync(f, JSON.stringify({ pid, at: now }))
  } catch {
    /* lost or unreadable: the next start takes a fresh slot */
  }
}

/** Free the slot, only if this process holds it. */
export const releaseListenerSlot = (dir: string, member: string, pid: number): void => {
  const f = lockFile(dir, member)
  try {
    if ((JSON.parse(fs.readFileSync(f, 'utf-8')) as { pid?: number }).pid === pid) fs.rmSync(f, { force: true })
  } catch {
    /* gone already */
  }
}

export const runWaker = async (d: WakerDeps): Promise<WakerResult> => {
  const now = d.now ?? Date.now
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const pid = d.pid ?? process.pid
  const stopped = d.stopped ?? (() => false)
  if (!takeListenerSlot(d.dir, d.member, pid, d.alive, now())) return { code: QUIET, stderr: '' }

  const state: WatchState = { member: d.member, pid, startedAt: now(), beatAt: now(), via: 'wake' }
  recordWatch(d.dir, state)
  let lastBeat = now()
  let lastPresence = 0
  try {
    for (;;) {
      if (stopped()) {
        recordWatch(d.dir, { ...state, beatAt: now(), endedAt: now(), endedBy: 'signal' })
        return { code: QUIET, stderr: '' }
      }
      if (now() - lastBeat >= WATCH_BEAT_MS) {
        recordWatch(d.dir, { ...state, beatAt: now() })
        refreshListenerSlot(d.dir, d.member, pid, now())
        lastBeat = now()
      }
      if (d.beat && now() - lastPresence >= 60_000) {
        await d.beat().catch(() => undefined)
        lastPresence = now()
      }
      let items: WakeItem[] = []
      try {
        items = await d.inbox()
      } catch {
        /* the bus being down is not a reason to stop listening: try again */
      }
      if (items.length) {
        d.markSeen(items.map((i) => i.id))
        // A hand-over, not an end: the woken turn's Stop starts the next listener.
        recordWatch(d.dir, { ...state, beatAt: now() })
        return { code: WAKE, stderr: wakeText(items.map((i) => i.line).join('\n'), ' New messages:') }
      }
      if (now() >= d.deadlineAt) {
        return { code: WAKE, stderr: wakeText(`[comms] still listening as ${d.member} (the listener's weekly restart); nothing to do.`) }
      }
      await sleep(d.pollMs ?? 3_000)
    }
  } finally {
    releaseListenerSlot(d.dir, d.member, pid)
  }
}
