/**
 * The prebuilt hook (core/prebuilt.mjs, core/build.ts, bin/cortex-hook.mjs): it answers as the
 * TypeScript does, and a stale or missing build falls back to the TypeScript without losing a deny.
 * Built in a copy of the checkout, so the real one's dist/ and sources are never touched.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'

import { buildPrebuilt } from '../core/build.js'
import { dispatcherCommand } from '../core/harness.js'
import { fileSig, freshness } from '../core/prebuilt.mjs'
import { isCortexHook } from '../core/settings.js'
import { isolatedEnv } from './isolatedEnv.js'

const REPO = path.resolve(import.meta.dirname, '..')
const dirs: string[] = []
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })))

const copyCheckout = (): string => {
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-prebuilt-'))
  dirs.push(copy)
  for (const part of ['bin', 'core', 'modules', 'package.json']) {
    fs.cpSync(path.join(REPO, part), path.join(copy, part), { recursive: true, filter: (src) => !src.includes(`${path.sep}node_modules`) })
  }
  fs.symlinkSync(fs.realpathSync(path.join(REPO, 'node_modules')), path.join(copy, 'node_modules'))
  return copy
}

const RULE = `---
name: no-artifacts-deny-at-tool
kind: rule
category: clients-and-docs
why: deliverables go to the docs folder as local files
source: [[no-artifacts]]
scope: user
valid: always
when: tool:Artifact
do: Never publish an Artifact unless directed
check: manual
enforce: deny
---
Deliverables go to the docs folder.
`

let checkout: string
let env: NodeJS.ProcessEnv
const ARTIFACT = { session_id: 's1', hook_event_name: 'PreToolUse', tool_name: 'Artifact', tool_input: { title: 'x' }, cwd: os.tmpdir() }

const run = (command: string[], event: string, payload: object) =>
  spawnSync(command[0]!, [...command.slice(1), event], { input: JSON.stringify(payload), env, encoding: 'utf-8' })
const launcher = (event: string, payload: object) => run(['node', path.join(checkout, 'bin', 'cortex-hook.mjs')], event, payload)
const viaTsx = (event: string, payload: object) =>
  run([path.join(checkout, 'node_modules', '.bin', 'tsx'), path.join(checkout, 'bin', 'cortex-hook.ts')], event, payload)
const lastRun = () => {
  const lines = fs.readFileSync(path.join(env.CKN_STATE_DIR!, 'hook-trace.ndjson'), 'utf-8').trim().split('\n')
  return (JSON.parse(lines.at(-1)!) as { runner?: string }).runner
}
const denied = (stdout: string) => JSON.parse(stdout).hookSpecificOutput as { permissionDecision?: string; permissionDecisionReason?: string }

before(async () => {
  checkout = copyCheckout()
  await buildPrebuilt(checkout)
  const iso = isolatedEnv({ CKN_MODULES_DIR: path.join(checkout, 'modules'), CLAUDE_CODE_ENTRYPOINT: 'cli' })
  dirs.push(iso.root)
  env = iso.env
  fs.writeFileSync(path.join(env.CKN_MEMORY_DIRS!, 'no-artifacts-deny-at-tool.md'), RULE)
  assert.equal(launcher('SessionStart', { session_id: 's1', source: 'startup', cwd: iso.root }).status, 0)
})

test('the prebuilt hook denies an Artifact call exactly as the TypeScript does', () => {
  assert.equal(freshness(checkout, env.CKN_MODULES_DIR!).fresh, true)
  const prebuilt = launcher('PreToolUse', ARTIFACT)
  assert.equal(lastRun(), 'prebuilt')
  const ts = viaTsx('PreToolUse', ARTIFACT)
  assert.equal(denied(prebuilt.stdout).permissionDecision, 'deny')
  assert.match(denied(prebuilt.stdout).permissionDecisionReason!, /no-artifacts-deny-at-tool/)
  assert.deepEqual(JSON.parse(prebuilt.stdout), JSON.parse(ts.stdout))
})

test('the hook command is the node launcher only while the build matches; both forms are ours', () => {
  const paths = { claudeDir: env.CLAUDE_CONFIG_DIR!, repoRoot: checkout, modulesDir: env.CKN_MODULES_DIR! }
  const command = dispatcherCommand(paths, 'PreToolUse')
  assert.match(command, /^node \S+\/bin\/cortex-hook\.mjs PreToolUse$/)
  assert.ok(isCortexHook({ type: 'command', command }), 'an unmarked node-form entry is still recognised as ours')
  assert.match(dispatcherCommand({ ...paths, modulesDir: path.join(checkout, 'none') }, 'Stop'), /cortex-hook\.mjs/)

  const foreign = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-prebuilt-mods-'))
  dirs.push(foreign)
  fs.cpSync(path.join(checkout, 'modules', 'gateway'), path.join(foreign, 'gateway'), { recursive: true })
  assert.deepEqual(freshness(checkout, foreign), { fresh: false, why: 'module gateway is not in the build' })
  assert.match(dispatcherCommand({ ...paths, modulesDir: foreign }, 'Stop'), /\/tsx'? '?\S+\/bin\/cortex-hook\.ts'? Stop$/)
})

const truncate = (file: string) => fs.writeFileSync(file, fs.readFileSync(file).subarray(0, 2_000))
const builtRoot = () => freshness(checkout, env.CKN_MODULES_DIR!) as { fresh: true; root: string }

test('a damaged build file falls back to the TypeScript, and the deny holds', async () => {
  await buildPrebuilt(checkout)
  const { root } = builtRoot()
  const outputs = Object.keys(JSON.parse(fs.readFileSync(path.join(checkout, 'dist', 'build.json'), 'utf-8')).outputs as Record<string, string>)
  const chunk = outputs.find((f) => f.endsWith('.mjs') && !f.startsWith('bin/') && fs.statSync(path.join(root, f)).size > 4_000)!
  truncate(path.join(root, chunk))
  assert.match((freshness(checkout, env.CKN_MODULES_DIR!) as { why: string }).why, /changed since the build/)
  const r = launcher('PreToolUse', ARTIFACT)
  assert.match(lastRun()!, /^tsx: dist\/.* changed since the build$/)
  assert.equal(denied(r.stdout).permissionDecision, 'deny')
})

test('a prebuilt dispatcher that fails to load falls back to the TypeScript, and the deny holds', async () => {
  await buildPrebuilt(checkout)
  const { root } = builtRoot()
  // A build the stamp still vouches for but that cannot load: the launcher's own fallback, not the check.
  const dispatcher = path.join(root, 'bin', 'cortex-hook.mjs')
  truncate(dispatcher)
  const stampFile = path.join(checkout, 'dist', 'build.json')
  const stamp = JSON.parse(fs.readFileSync(stampFile, 'utf-8'))
  stamp.outputs['bin/cortex-hook.mjs'] = fileSig(dispatcher)
  fs.writeFileSync(stampFile, JSON.stringify(stamp))
  assert.equal(freshness(checkout, env.CKN_MODULES_DIR!).fresh, true)
  const r = launcher('PreToolUse', ARTIFACT)
  assert.match(lastRun()!, /^tsx: prebuilt dispatcher failed to load/)
  assert.equal(denied(r.stdout).permissionDecision, 'deny')
  await buildPrebuilt(checkout)
})

test('a source changed since the build falls back to the TypeScript, and the deny holds', () => {
  const file = path.join(checkout, 'modules', 'memory', 'server', 'rules.ts')
  const later = new Date(fs.statSync(file).mtimeMs + 5_000)
  fs.utimesSync(file, later, later)
  assert.deepEqual(freshness(checkout, env.CKN_MODULES_DIR!), { fresh: false, why: 'modules/memory/server/rules.ts changed since the build' })
  const r = launcher('PreToolUse', ARTIFACT)
  assert.equal(lastRun(), 'tsx: modules/memory/server/rules.ts changed since the build')
  assert.equal(denied(r.stdout).permissionDecision, 'deny')
})

test('a missing build falls back to the TypeScript, and the deny holds', () => {
  fs.rmSync(path.join(checkout, 'dist'), { recursive: true, force: true })
  assert.deepEqual(freshness(checkout, env.CKN_MODULES_DIR!), { fresh: false, why: 'no build' })
  const r = launcher('PreToolUse', ARTIFACT)
  assert.equal(lastRun(), 'tsx: no build')
  assert.equal(denied(r.stdout).permissionDecision, 'deny')
})
