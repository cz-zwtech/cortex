/**
 * The cap on hooks at once (core/hookSlots.ts): slots are taken and freed, an abandoned slot is
 * reclaimed, and past the cap only PostToolUse gives up; PreToolUse, which carries the deny rules,
 * waits and runs.
 */
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

import { acquireSlot, hookSlots, slotsDir } from '../core/hookSlots.js'

const REPO = path.resolve(import.meta.dirname, '..')
const dirs: string[] = []
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })))
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-slots-'))
  dirs.push(d)
  return d
}

test('slots up to the cap are granted at once; the next waits, then gets none', async () => {
  const state = tmp()
  const held = [await acquireSlot(state, { slots: 2, waitMs: 0 }), await acquireSlot(state, { slots: 2, waitMs: 0 })]
  assert.ok(held.every(Boolean))
  const t = Date.now()
  assert.equal(await acquireSlot(state, { slots: 2, waitMs: 150 }), undefined)
  assert.ok(Date.now() - t >= 150, 'it waited before giving up')
  held[0]!.release()
  const next = await acquireSlot(state, { slots: 2, waitMs: 0 })
  assert.ok(next, 'a released slot is free again')
})

test('a waiter gets the slot as soon as it is released', async () => {
  const state = tmp()
  const first = (await acquireSlot(state, { slots: 1, waitMs: 0 }))!
  setTimeout(() => first.release(), 100)
  const second = await acquireSlot(state, { slots: 1, waitMs: 2_000 })
  assert.ok(second)
  assert.ok(second.waitedMs >= 90 && second.waitedMs < 1_000, `waited ${second.waitedMs} ms`)
})

test('a slot whose owner is gone is reclaimed, and a release never frees another owner\'s slot', async () => {
  const state = tmp()
  const dead = spawn(process.execPath, ['-e', '0'])
  await new Promise((r) => dead.on('exit', r))
  fs.mkdirSync(slotsDir(state), { recursive: true })
  fs.writeFileSync(path.join(slotsDir(state), '0.slot'), String(dead.pid))
  const mine = await acquireSlot(state, { slots: 1, waitMs: 0 })
  assert.ok(mine, 'the dead owner\'s slot was taken over')

  fs.writeFileSync(path.join(slotsDir(state), '0.slot'), '1')
  mine.release()
  assert.equal(fs.readFileSync(path.join(slotsDir(state), '0.slot'), 'utf-8'), '1')
})

test('CKN_HOOK_SLOTS sets the cap; anything but a positive integer keeps the default', () => {
  assert.equal(hookSlots({ CKN_HOOK_SLOTS: '2' }), 2)
  assert.equal(hookSlots({ CKN_HOOK_SLOTS: '0' }), hookSlots({}))
  assert.equal(hookSlots({ CKN_HOOK_SLOTS: 'many' }), hookSlots({}))
})

const dispatch = (state: string, event: string): Promise<number> =>
  new Promise((resolve) => {
    const started = Date.now()
    const child = execFile(path.join(REPO, 'node_modules', '.bin', 'tsx'), [path.join(REPO, 'bin', 'cortex-hook.ts'), event], {
      cwd: REPO,
      env: { ...process.env, CKN_STATE_DIR: state, CKN_MODULES_DIR: path.join(state, 'modules'), CKN_DB_PATH: path.join(state, 'cortex.sqlite'), CKN_HOOK_SLOTS: '1', CORTEX_TRACE: 'on' },
    })
    child.stdin?.end(JSON.stringify({ session_id: 's1', tool_name: 'Bash', tool_input: { command: 'ls' } }))
    child.on('close', () => resolve(Date.now() - started))
  })

const traced = (state: string) =>
  fs.readFileSync(path.join(state, 'hook-trace.ndjson'), 'utf-8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)

test('with every slot held, PostToolUse is skipped and traced, and PreToolUse waits and still runs', async () => {
  const state = tmp()
  fs.mkdirSync(slotsDir(state), { recursive: true })
  fs.writeFileSync(path.join(slotsDir(state), '0.slot'), String(process.pid))

  await dispatch(state, 'PostToolUse')
  const post = traced(state).filter((e) => e.event === 'PostToolUse')
  assert.deepEqual(post.map((e) => e.skipped), ['hook cap: no slot free'])

  await dispatch(state, 'PreToolUse')
  const pre = traced(state).filter((e) => e.event === 'PreToolUse')
  assert.ok(pre.some((e) => e.phase === 'start'), 'PreToolUse ran')
  const end = pre.find((e) => e.phase === undefined)
  assert.ok(end && Number(end.waitedMs) >= 4_000, `waited for a slot first: ${JSON.stringify(end)}`)
})
