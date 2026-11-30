/**
 * ready-compact, recycle and the session-start carryover read the member's threads through
 * threadsFromCli. A thread opened with --project lives in that project, not in the folder the
 * session stands in, and must still be read (external report, 30 Nov 2026).
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { after, test } from 'node:test'

import { isolatedEnv } from '../../../test/isolatedEnv.js'
import { threadsFromCli } from '../server/readiness.js'

const REPO = path.resolve(import.meta.dirname, '..', '..', '..')
const dirs: string[] = []
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })))

test("threadsFromCli reads the member's threads in every project, not only the cwd's", async () => {
  const { env, root } = isolatedEnv({ CKN_MODULES_DIR: path.join(REPO, 'modules'), CKN_MEMBER: 'dev-1', CLAUDE_CODE_SESSION_ID: '' })
  dirs.push(root)
  const launch = path.join(root, 'launch')
  const elsewhere = path.join(root, 'elsewhere')
  fs.mkdirSync(launch)
  fs.mkdirSync(elsewhere)
  const run = (cwd: string, ...args: string[]) =>
    spawnSync(path.join(REPO, 'node_modules', '.bin', 'tsx'), [path.join(REPO, 'bin', 'cortex-memory.ts'), 'thread', ...args], { env, cwd, encoding: 'utf-8' })

  assert.equal(run(launch, 'open', 'here', '--next', 'local step').status, 0)
  const scoped = run(launch, 'open', 'scoped', '--project', 'client-app', '--next', 'answer claim dev-1.42')
  assert.equal(scoped.status, 0, scoped.stderr)
  assert.equal(run(elsewhere, 'open', 'other', '--next', 'other folder').status, 0)

  const threads = await threadsFromCli(30_000, { env, cwd: launch })('dev-1')
  assert.deepEqual(threads.map((t) => t.name).sort(), ['here', 'other', 'scoped'])
  assert.equal(threads.find((t) => t.name === 'scoped')!.project, 'client-app')
})
