/**
 * How a member's session runs, and the hold after it says it is ready to compact.
 *
 *   mode          interactive (default) | agent: an agent tells its orchestrator when it is ready to compact
 *   context       keep (default) | fresh: a fresh session may recycle itself at a completion boundary
 *   orchestrator  the role that relays "ready to compact" to the human (default none)
 *
 * Kept per member in <dataDir>/session/<member>.json, so a recycled or resumed session keeps them.
 * The launcher passes them as CKN_MODE, CKN_CONTEXT and CKN_ORCHESTRATOR, which SessionStart writes
 * here; `cortex-role session` changes them later. With none of them set nothing differs from before.
 *
 * The hold (<member>.hold.json beside it) starts when `cortex-role ready-compact` has sent its message.
 * Until the compact lands (SessionStart with source compact or clear) or HOLD_MS passes, every prompt
 * says to answer events with one line and start nothing new. After the timeout it says, once, to carry on.
 */
import fs from 'node:fs'
import path from 'node:path'

export const MODES = ['interactive', 'agent'] as const
export const CONTEXTS = ['keep', 'fresh'] as const
export type Mode = (typeof MODES)[number]
export type Context = (typeof CONTEXTS)[number]
export type SessionSettings = { mode: Mode; context: Context; orchestrator?: string }

export const DEFAULT_SETTINGS: SessionSettings = { mode: 'interactive', context: 'keep' }

export const HOLD_MS = 30 * 60_000

export type Hold = { at: number; orchestrator: string }

const file = (dir: string, member: string, suffix = '') => path.join(dir, 'session', `${member}${suffix}.json`)

const read = <T>(f: string): T | null => {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf-8')) as T
  } catch {
    return null
  }
}

const write = (f: string, v: unknown) => {
  fs.mkdirSync(path.dirname(f), { recursive: true })
  fs.writeFileSync(f, JSON.stringify(v))
}

export const readSettings = (dir: string, member: string): SessionSettings => ({ ...DEFAULT_SETTINGS, ...read<Partial<SessionSettings>>(file(dir, member)) })

export const isDefault = (s: SessionSettings): boolean => s.mode === 'interactive' && s.context === 'keep' && !s.orchestrator

const NONE = new Set(['', 'none'])

/** Change one setting; the error says what is accepted. */
export const setSetting = (dir: string, member: string, key: string, value: string): SessionSettings | { error: string } => {
  const s = readSettings(dir, member)
  if (key === 'mode') {
    if (!(MODES as readonly string[]).includes(value)) return { error: `mode is ${MODES.join(' or ')}, not "${value}"` }
    s.mode = value as Mode
  } else if (key === 'context') {
    if (!(CONTEXTS as readonly string[]).includes(value)) return { error: `context is ${CONTEXTS.join(' or ')}, not "${value}"` }
    s.context = value as Context
  } else if (key === 'orchestrator') {
    if (NONE.has(value.trim())) delete s.orchestrator
    else s.orchestrator = value.trim()
  } else {
    return { error: `no session setting "${key}": mode, context or orchestrator` }
  }
  write(file(dir, member), s)
  return s
}

const ENV_KEYS = { mode: 'CKN_MODE', context: 'CKN_CONTEXT', orchestrator: 'CKN_ORCHESTRATOR' } as const

/** The launcher's settings, written for this member. Unset variables leave the stored value alone. */
export const seedFromEnv = (dir: string, member: string, env: NodeJS.ProcessEnv): { settings: SessionSettings; errors: string[] } => {
  const errors: string[] = []
  for (const [key, name] of Object.entries(ENV_KEYS)) {
    const value = env[name]
    if (value === undefined) continue
    const r = setSetting(dir, member, key, value.trim())
    if ('error' in r) errors.push(`${name}: ${r.error}`)
  }
  return { settings: readSettings(dir, member), errors }
}

export const settingsLine = (s: SessionSettings): string => `mode ${s.mode}, context ${s.context}, orchestrator ${s.orchestrator ?? 'none'}`

export const recordHold = (dir: string, member: string, hold: Hold) => write(file(dir, member, '.hold'), hold)
export const readHold = (dir: string, member: string): Hold | null => read<Hold>(file(dir, member, '.hold'))
export const clearHold = (dir: string, member: string) => fs.rmSync(file(dir, member, '.hold'), { force: true })

const hhmm = (t: number) => `${new Date(t).toISOString().slice(11, 16)}Z`

/** What the session hears while a hold stands; past HOLD_MS, the carry-on note once, and the hold is gone. */
export const holdNote = (dir: string, member: string, now = Date.now()): string | undefined => {
  const hold = readHold(dir, member)
  if (!hold) return undefined
  if (now - hold.at >= HOLD_MS) {
    clearHold(dir, member)
    return `Cortex comms: no compact came within ${HOLD_MS / 60_000} minutes of your ready message at ${hhmm(hold.at)}; the hold is over. Carry on, and run ready-compact again at your next natural point.`
  }
  return `Cortex comms: compact pending (ready sent to ${hold.orchestrator} at ${hhmm(hold.at)}): answer any new event with one line, start no new work.`
}
