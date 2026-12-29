#!/usr/bin/env tsx
/**
 * cortex-build: compile the hook to plain JavaScript in dist/ (core/build.ts). cortex-install runs it;
 * run it by hand after a git pull to bring the build back in step with the sources.
 */
import path from 'node:path'

import { buildPrebuilt } from '../core/build.js'
import { exitOnHelp } from '../core/help.js'

exitOnHelp('usage: cortex-build   compile the hook dispatcher and module handlers to dist/ for plain node')

const repo = path.resolve(import.meta.dirname, '..')
try {
  const r = await buildPrebuilt(repo)
  console.log(`prebuilt hook: ${r.entries} entries from ${r.inputs} sources in ${r.ms} ms, ${r.dir}`)
} catch (err) {
  console.error(`prebuilt hook not built, hooks run through tsx: ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
}
