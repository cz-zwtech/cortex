/**
 * `cortex-memory thread` end to end, in an isolated state dir: the flags, the JSON shape other
 * modules read, and the exit codes a subagent's caller relies on.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { after, test } from 'node:test'

import { isolatedEnv } from '../../../test/isolatedEnv.js'

const REPO = path.resolve(import.meta.dirname, '..', '..', '..')
const dirs: string[] = []
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })))

test('thread open, note, propose-done, confirm and list from the command line', () => {
  const { env, root } = isolatedEnv({ CKN_MODULES_DIR: path.join(REPO, 'modules'), CKN_MEMBER: 'dev-1', CLAUDE_CODE_SESSION_ID: '' })
  dirs.push(root)
  const cwd = path.join(root, 'work')
  fs.mkdirSync(cwd)
  const run = (...args: string[]) =>
    spawnSync(path.join(REPO, 'node_modules', '.bin', 'tsx'), [path.join(REPO, 'bin', 'cortex-memory.ts'), 'thread', ...args], { env, cwd, encoding: 'utf-8' })
  const list = () => JSON.parse(run('list', '--json').stdout) as Record<string, unknown>[]

  const opened = run('open', 'report', '--next', 'draft the outline', '--pin')
  assert.equal(opened.status, 0, opened.stderr)
  assert.match(opened.stdout, /thread report \(.*\): in-progress; next: draft the outline/)

  const noted = run('note', 'report', '--waiting-on', 'pm', '--topic', 'outline review', '--deliverable', 'docs/outline.md', '--via-subagent')
  assert.equal(noted.status, 0, noted.stderr)

  const [t] = list()
  assert.deepEqual(Object.keys(t!).sort(), ['deliverables', 'name', 'next_step', 'next_step_at', 'owner', 'pinned', 'project', 'status', 'updated_at', 'waiting_on'])
  assert.equal(t!.status, 'waiting')
  assert.equal(t!.owner, 'dev-1')
  assert.equal(t!.pinned, true)
  assert.deepEqual(t!.deliverables, ['docs/outline.md'])
  assert.equal((t!.waiting_on as { member: string }).member, 'pm')
  assert.equal(typeof t!.next_step_at, 'number')

  const credential = ['sk', 'ant', 'api03', 'B'.repeat(32)].join('-')
  const held = run('note', 'report', '--result', `token ${credential}`)
  assert.notEqual(held.status, 0)
  assert.match(held.stderr, /held by the secret gate.*thread is as it was/)
  assert.deepEqual(list(), [t], 'the held update changed nothing')

  assert.equal(run('propose-done', 'report', '--result', 'outline approved', '--via-subagent').status, 0)
  const sub = run('confirm', 'report', '--via-subagent')
  assert.notEqual(sub.status, 0)
  assert.match(sub.stderr, /a subagent may not confirm/)
  assert.equal(list()[0]!.status, 'done-proposed')

  assert.equal(run('confirm', 'report').status, 0)
  assert.deepEqual(list(), [])
  assert.match(run('list').stdout, /no open threads for dev-1 in project/)
  assert.notEqual(run('note', 'report', '--status', 'done').status, 0)
})
