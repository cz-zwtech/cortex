/**
 * The watcher's word on the mesh daemon. One failed check is not enough to say it is down: a daemon
 * under systemd restarts within seconds, and a check that lands in that gap reported "not running"
 * on a node whose daemon was back a moment later (2 Dec 2026). And daemon.log is written only by a
 * manual start or a session-start note, never by the daemon under systemd, so its last line can be
 * weeks old: it is quoted only when recent, with its age.
 */
import fs from 'node:fs'
import path from 'node:path'

/** How long after a first failed check the watcher looks again before saying the daemon is down. */
export const DOWN_CONFIRM_MS = 10_000
/** daemon.log lines older than this say nothing about the current state. */
export const LOG_FRESH_MS = 10 * 60_000

export type DaemonWatch = { down: boolean; suspectSince?: number }

/**
 * One check. Returns the next state, what to say (if anything), and when to check again (ms from now,
 * or undefined for the usual interval). Down is said only on a second failed check at least
 * DOWN_CONFIRM_MS after the first; back up is said at once.
 */
export const daemonCheck = (s: DaemonWatch, downNow: boolean, now: number): { next: DaemonWatch; say?: 'down' | 'up'; recheckInMs?: number } => {
  if (!downNow) return s.down ? { next: { down: false }, say: 'up' } : { next: { down: false } }
  if (s.down) return { next: s }
  if (s.suspectSince === undefined) return { next: { down: false, suspectSince: now }, recheckInMs: DOWN_CONFIRM_MS }
  if (now - s.suspectSince < DOWN_CONFIRM_MS) return { next: s, recheckInMs: DOWN_CONFIRM_MS - (now - s.suspectSince) }
  return { next: { down: true }, say: 'down' }
}

/** The last daemon.log line, only when the file was written recently, with its age; else where to look. */
export const recentLogNote = (dir: string, now: number = Date.now()): string => {
  const file = path.join(dir, 'daemon.log')
  try {
    const age = now - fs.statSync(file).mtimeMs
    if (age > LOG_FRESH_MS) return '; see journalctl --user -u cortex-mesh for its log'
    const last = fs.readFileSync(file, 'utf-8').trimEnd().split('\n').pop()
    return last ? `; daemon.log (${Math.round(age / 60_000)} min ago) ends: ${last.slice(0, 200)}` : ''
  } catch {
    return '; see journalctl --user -u cortex-mesh for its log'
  }
}
