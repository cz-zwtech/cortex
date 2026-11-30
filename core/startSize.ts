/**
 * The size of the last session start's context, kept so status can show it
 * against the harness cap: a start over the cap reaches the model only as a preview.
 */
import fs from 'node:fs'
import path from 'node:path'

import { HARNESS_CONTEXT_CAP_CHARS } from './aggregate.js'

export type StartSize = { at: string; chars: number; dropped: string[] }

const file = (stateDir: string) => path.join(stateDir, 'last-session-start.json')

export const recordStartSize = (stateDir: string, text: string, dropped: string[], at = new Date()): void => {
  try {
    fs.mkdirSync(stateDir, { recursive: true })
    fs.writeFileSync(file(stateDir), JSON.stringify({ at: at.toISOString(), chars: [...text].length, dropped } satisfies StartSize))
  } catch {
    // A diagnostic; a session start never fails over it.
  }
}

export const readStartSize = (stateDir: string): StartSize | undefined => {
  try {
    return JSON.parse(fs.readFileSync(file(stateDir), 'utf-8')) as StartSize
  } catch {
    return undefined
  }
}

/** The status line, and a warning when the start was over the cap or a module's part was dropped. */
export const startSizeReport = (s: StartSize | undefined): { line?: string; warning?: string } => {
  if (!s) return {}
  const line = `Last session start: ${s.chars.toLocaleString('en-US')} of ${HARNESS_CONTEXT_CAP_CHARS.toLocaleString('en-US')} characters (${s.at})`
  const problems = [
    ...(s.chars > HARNESS_CONTEXT_CAP_CHARS ? ['over the harness cap, so the session saw only a 2,000-character preview'] : []),
    ...(s.dropped.length ? [`dropped to fit: ${s.dropped.join(', ')}`] : []),
  ]
  return { line, ...(problems.length ? { warning: `last session start ${problems.join('; ')}` } : {}) }
}
