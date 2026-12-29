/**
 * The harness settings file.
 *
 * This is the single most dangerous thing Cortex writes: it is the user's own
 * Claude Code configuration, it contains things we did not put there, and
 * corrupting it breaks their tooling rather than ours.
 *
 * Three rules, each earned from V1:
 *
 *  1. NEVER partial-write. Write a temp file next to the target, fsync, then
 *     rename. Rename is atomic within a filesystem, so a crash mid-write leaves
 *     the old file intact rather than a truncated one.
 *  2. ALWAYS back up before the first modification of a run.
 *  3. MERGE, never replace. Everything we did not put there survives untouched.
 *     Our own entries carry an explicit marker. A hook that runs our dispatcher
 *     is ours too, marked or not: a tool that rewrites settings.json can drop
 *     the unknown marker key, and the unmarked copy then piled up beside ours
 *     at every install (30 Nov 2026: every event registered twice on one node).
 *
 * Read failures return an empty object rather than throwing: a missing settings
 * file is a fresh install, not an error.
 */

import fs from 'node:fs/promises'
import path from 'node:path'

/** Identifies entries this tool owns. Never match on anything else. */
export const CORTEX_MARKER = 'cortex:managed'

export type HookEntry = {
  type: 'command'
  command: string
  timeout?: number
  /** Runs in the background and wakes Claude when it exits 2 (Claude Code hooks reference). */
  asyncRewake?: boolean
  /** Our ownership marker. Its presence is what makes an entry ours to touch. */
  _marker?: string
}

export type HookMatcher = {
  matcher?: string
  hooks: HookEntry[]
}

export type Settings = {
  env?: Record<string, string>
  hooks?: Record<string, HookMatcher[]>
  [key: string]: unknown
}

/**
 * The dispatcher command, from any checkout: `<tsx> <repo>/bin/cortex-hook.ts <Event>`, or
 * `node <repo>/bin/cortex-hook.mjs <Event>` with a prebuilt hook; either path shell-quoted.
 */
const DISPATCHER = /^(?:'[^']*'|\S+) (?:'[^']*\/bin\/cortex-hook\.(?:ts|mjs)'|\S*\/bin\/cortex-hook\.(?:ts|mjs)) [A-Za-z]+$/

/** Whether a command, or a settings file's text, names the dispatcher in either form. */
export const namesDispatcher = (text: string): boolean => /\/bin\/cortex-hook\.(?:ts|mjs)\b/.test(text)

export const isCortexHook = (h: HookEntry): boolean => h._marker === CORTEX_MARKER || DISPATCHER.test(h.command ?? '')

const withoutOurs = (groups: HookMatcher[]): HookMatcher[] =>
  groups
    .map((group) => ({ ...group, hooks: group.hooks.filter((h) => !isCortexHook(h)) }))
    .filter((group) => group.hooks.length > 0)

/** The background listener entry (comms' `wake-wait`): ours, and the one Cortex entry that is not the dispatcher. */
export const isWakeHook = (h: HookEntry): boolean => isCortexHook(h) && h.asyncRewake === true

/** Whether the background listener is installed: then no session is told to arm a watcher Monitor. */
export const hasWakeHook = (settings: Settings): boolean =>
  Object.values(settings.hooks ?? {}).some((groups) => groups.some((g) => g.hooks.some(isWakeHook)))

/** Dispatcher hooks beyond one per event: what an install will remove. The listener entry is not one. */
export const duplicateHooks = (settings: Settings): number =>
  Object.values(settings.hooks ?? {}).reduce((sum, groups) => {
    const ours = groups.flatMap((g) => g.hooks).filter((h) => isCortexHook(h) && !isWakeHook(h)).length
    return sum + Math.max(0, ours - 1)
  }, 0)

export const readSettings = async (file: string): Promise<Settings> => {
  try {
    return JSON.parse(await fs.readFile(file, 'utf-8')) as Settings
  } catch {
    return {}
  }
}

/**
 * Atomic write with a one-per-run backup.
 *
 * The temp file is created in the SAME directory as the target on purpose:
 * rename() is only atomic within a filesystem, and /tmp is frequently a
 * different one.
 */
export const writeSettings = async (file: string, settings: Settings): Promise<void> => {
  await fs.mkdir(path.dirname(file), { recursive: true })

  try {
    const existing = await fs.readFile(file, 'utf-8')
    await fs.writeFile(`${file}.bak-cortex`, existing, 'utf-8')
  } catch {
    // No existing file to back up — a fresh install.
  }

  const tmp = `${file}.tmp-cortex-${process.pid}`
  const handle = await fs.open(tmp, 'w')
  try {
    await handle.writeFile(`${JSON.stringify(settings, null, 2)}\n`, 'utf-8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  await fs.rename(tmp, file)
}

/**
 * Install exactly one hook registration per lifecycle event.
 *
 * This is the coordination model in code: core registers ONE entry per event
 * and dispatches in-process to subscribers. Module installs do not come through
 * here at all, which is what makes settings.json stable across them.
 *
 * Idempotent — running it twice with the same inputs produces a byte-identical
 * file. That property is what the UAT's stage-2 assertion depends on, so it is
 * a requirement, not a nicety.
 */
export const registerHooks = (
  settings: Settings,
  events: readonly string[],
  command: (event: string) => string,
  timeout: number,
  /** More Cortex entries for an event, beside the dispatcher (the background listener). */
  extra: (event: string) => HookEntry[] = () => [],
): Settings => {
  const next: Settings = { ...settings, hooks: { ...(settings.hooks ?? {}) } }

  for (const event of events) {
    // Drop only OUR entries; anything the user added survives untouched.
    const foreign = withoutOurs(next.hooks![event] ?? [])

    next.hooks![event] = [
      ...foreign,
      {
        matcher: '*',
        hooks: [
          { type: 'command', command: command(event), timeout, _marker: CORTEX_MARKER },
          ...extra(event).map((h) => ({ ...h, _marker: CORTEX_MARKER })),
        ],
      },
    ]
  }

  return next
}

/** Remove every hook this tool owns, leaving user entries in place. */
export const unregisterHooks = (settings: Settings): Settings => {
  if (!settings.hooks) return settings
  const next: Settings = { ...settings, hooks: { ...settings.hooks } }

  for (const [event, groups] of Object.entries(next.hooks!)) {
    const foreign = withoutOurs(groups)

    if (foreign.length === 0) delete next.hooks![event]
    else next.hooks![event] = foreign
  }

  if (Object.keys(next.hooks!).length === 0) delete next.hooks
  return next
}

/**
 * Allow rules core owns. A permissions entry is a bare string, so it cannot
 * carry the marker hooks do: ownership is the rule's own shape, matched by
 * `ours`, which must recognise every rule core has ever written (a checkout
 * that moved leaves the old path behind) and nothing a user wrote.
 */
export const registerAllow = (settings: Settings, rules: readonly string[], ours: (rule: string) => boolean): Settings => {
  const permissions = (settings.permissions ?? {}) as { allow?: string[]; [key: string]: unknown }
  const foreign = (permissions.allow ?? []).filter((r) => !ours(r))
  return { ...settings, permissions: { ...permissions, allow: [...foreign, ...rules] } }
}

export const unregisterAllow = (settings: Settings, ours: (rule: string) => boolean): Settings => {
  const permissions = settings.permissions as { allow?: string[]; [key: string]: unknown } | undefined
  if (!permissions?.allow) return settings
  const allow = permissions.allow.filter((r) => !ours(r))
  if (allow.length === permissions.allow.length) return settings
  const { allow: _, ...rest } = permissions
  const next: Settings = { ...settings, permissions: allow.length ? { ...rest, allow } : rest }
  if (Object.keys(next.permissions as object).length === 0) delete next.permissions
  return next
}
