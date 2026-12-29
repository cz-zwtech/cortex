/**
 * A cap on hook processes running at once on this install. Every tool call of every subagent starts
 * a hook, and on 19 Dec 2026 twenty-two at once ran an 8 GB container out of memory. A hook takes one
 * of a few slots before it loads any module; past the cap it waits, briefly.
 *
 * A slot is a file made with O_EXCL holding its owner's pid. A slot whose owner is gone, or older
 * than any hook may live, is taken over, so a killed hook never holds one.
 */
import fs from 'node:fs'
import path from 'node:path'

export const DEFAULT_HOOK_SLOTS = 4
/** Longer than the harness gives any hook (settings.json timeout 10 s), so a live owner is never robbed. */
const STALE_MS = 30_000
const POLL_MS = 25

export const slotsDir = (stateDir: string) => path.join(stateDir, 'hook-slots')

/** CKN_HOOK_SLOTS when it is a positive integer, else the default. */
export const hookSlots = (env: NodeJS.ProcessEnv = process.env): number => {
  const n = Number(env.CKN_HOOK_SLOTS)
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_HOOK_SLOTS
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

const abandoned = (file: string, now: number): boolean => {
  try {
    const pid = Number(fs.readFileSync(file, 'utf-8'))
    return !Number.isInteger(pid) || pid <= 0 || !alive(pid) || now - fs.statSync(file).mtimeMs > STALE_MS
  } catch {
    return false // gone or being written: not ours to judge this round
  }
}

const tryTake = (file: string): boolean => {
  try {
    fs.writeFileSync(file, String(process.pid), { flag: 'wx' })
    return true
  } catch {
    return false
  }
}

export type Slot = { release: () => void; waitedMs: number }

/**
 * A free slot, or undefined when none came free within `waitMs`. Release it when the hook is done;
 * a process that exits without releasing leaves a slot the next taker reclaims.
 */
export const acquireSlot = async (stateDir: string, o: { slots?: number; waitMs: number }): Promise<Slot | undefined> => {
  const dir = slotsDir(stateDir)
  fs.mkdirSync(dir, { recursive: true })
  const files = Array.from({ length: o.slots ?? hookSlots() }, (_, i) => path.join(dir, `${i}.slot`))
  const started = Date.now()
  for (;;) {
    for (const file of files) {
      if (!tryTake(file)) {
        if (!abandoned(file, Date.now())) continue
        fs.rmSync(file, { force: true })
        if (!tryTake(file)) continue
      }
      return {
        waitedMs: Date.now() - started,
        release: () => {
          try {
            if (fs.readFileSync(file, 'utf-8') === String(process.pid)) fs.rmSync(file, { force: true })
          } catch {
            /* already reclaimed */
          }
        },
      }
    }
    if (Date.now() - started >= o.waitMs) return undefined
    await new Promise((r) => setTimeout(r, POLL_MS))
  }
}
