#!/usr/bin/env node
/**
 * The hook command settings.json runs when the checkout has a prebuilt hook: `node bin/cortex-hook.mjs <Event>`.
 *
 * It runs the dispatcher prebuilt in dist/ (core/prebuilt.mjs) when that build matches the sources and
 * the installed modules, and otherwise bin/cortex-hook.ts through tsx in this process, so a stale or
 * missing build never loses a hook or a deny rule.
 */
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { freshness, hookModulesDir, noteFallback, usePrebuilt } from '../core/prebuilt.mjs'

const repo = path.resolve(import.meta.dirname, '..')
const build = freshness(repo, hookModulesDir())

const runTypeScript = async (why) => {
  noteFallback(why)
  try {
    const { register } = await import('tsx/esm/api')
    register()
    await import(pathToFileURL(path.join(repo, 'bin', 'cortex-hook.ts')).href)
  } catch (err) {
    // The dispatcher exits 0 whatever happens once it runs; this covers a failure to load it at all.
    console.error('[cortex-hook] could not load the dispatcher:', err)
    process.exit(0)
  }
}

if (build.fresh) {
  usePrebuilt(repo, build.root)
  try {
    await import(pathToFileURL(path.join(build.root, 'bin', 'cortex-hook.mjs')).href)
  } catch (err) {
    // A build that fails to load has not read stdin yet, so the TypeScript still gets the whole payload.
    await runTypeScript(`prebuilt dispatcher failed to load: ${err instanceof Error ? err.message : String(err)}`)
  }
} else {
  await runTypeScript(build.why)
}
