/**
 * The per-member thread index file: where it lives and how it is read. Kept apart from thread.ts
 * so a reader outside the module (comms at SessionStart) loads no store or ingest code.
 */
import fs from 'node:fs'
import path from 'node:path'

import type { ThreadJson } from './thread.js'

export const threadIndexPath = (dir: string, member: string) => path.join(dir, 'threads', `${member.replace(/[^\w.-]/g, '_')}.json`)

/** The member's open threads from its index file; undefined when no write has made one. */
export const readThreadIndex = (dir: string, member: string): ThreadJson[] | undefined => {
  try {
    return JSON.parse(fs.readFileSync(threadIndexPath(dir, member), 'utf-8')) as ThreadJson[]
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw err
  }
}
