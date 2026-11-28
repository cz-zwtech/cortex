import fs from 'node:fs'
import path from 'node:path'

import type { MemoryStore } from './store.js'

/**
 * The recallable count, for the status line, which must not open the database on every render.
 * Written after anything that changes it in bulk: a session's sweep, a CLI sweep, an adopted bundle.
 */
export const writeCountFile = (dataDir: string, store: MemoryStore): void => {
  try {
    fs.writeFileSync(path.join(dataDir, 'count'), String(store.countRecallable()))
  } catch {
    /* a missing count shows as "?", never as a failure */
  }
}
