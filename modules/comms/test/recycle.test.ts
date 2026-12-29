/** recycle: refused unless context is fresh and nothing would be lost; on success a stand-down, the flag, one SIGTERM. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { claudeAncestor, recycle, recycleFlagPath } from '../server/readiness.js'
import { setSetting } from '../server/sessionMode.js'
import { standDown } from '../server/watchState.js'
import { fresh, rig, tmp } from './modesRig.js'

const recycleRig = async (context: 'keep' | 'fresh' = 'fresh') => {
  const r = await rig()
  setSetting(r.dir, 'crew1', 'context', context)
  r.prompt()
  const state = tmp()
  const env = { XDG_STATE_HOME: state }
  const killed: number[] = []
  const go = (find: () => number | undefined = () => 4242) =>
    recycle({
      comms: r.comms, local: r.local, dir: r.dir, member: 'crew1', threads: r.source, cwd: tmp(), noBackground: true,
      reason: 'task done', sessionId: 's1', env, terminator: { find, kill: (pid) => void killed.push(pid) },
    })
  return { ...r, go, killed, flag: recycleFlagPath('crew1', env) }
}

test('refused under context keep, and nothing is touched', async () => {
  const r = await recycleRig('keep')
  const out = await r.go()
  assert.equal(out.ok, false)
  assert.match(out.lines[0]!, /recycle is for context fresh/)
  assert.deepEqual(r.killed, [])
  assert.equal(fs.existsSync(r.flag), false)
  assert.equal(standDown(r.dir, 'crew1'), null)
})

test('refused with a pinned in-progress thread', async () => {
  const r = await recycleRig()
  r.setThreads([fresh('long-run', { pinned: true }), fresh('parked-pin', { status: 'parked', pinned: true })])
  const out = await r.go()
  assert.equal(out.ok, false)
  assert.match(out.lines.join('\n'), /thread long-run is pinned and in progress/)
  assert.doesNotMatch(out.lines.join('\n'), /parked-pin/)
  assert.deepEqual(r.killed, [])
  assert.equal(fs.existsSync(r.flag), false)
})

test('refused with a stale next_step', async () => {
  const r = await recycleRig()
  r.setThreads([fresh('t', { next_step_at: Date.now() - 3 * 60 * 60_000 })])
  const out = await r.go()
  assert.match(out.lines.join('\n'), /thread t: next_step not written this turn/)
  assert.deepEqual(r.killed, [])
  assert.equal(fs.existsSync(r.flag), false)
})

test('refused, with nothing changed, when no claude process is found above it', async () => {
  const r = await recycleRig()
  const out = await r.go(() => undefined)
  assert.match(out.lines[0]!, /no claude process above this command/)
  assert.equal(fs.existsSync(r.flag), false)
  assert.equal(standDown(r.dir, 'crew1'), null)
})

test('on success: a stand-down, the flag with member and reason, and the terminator called once', async () => {
  const r = await recycleRig()
  r.setThreads([fresh('t', { status: 'waiting', waiting_on: { member: 'pm1', topic: 'review', since: Date.now() } })])
  const out = await r.go()
  assert.equal(out.ok, true, out.lines.join('\n'))
  assert.deepEqual(r.killed, [4242])
  assert.equal(fs.readFileSync(r.flag, 'utf-8'), 'member=crew1\nreason=task done\n')
  assert.equal(path.relative(path.dirname(path.dirname(r.flag)), r.flag), path.join('ckn', 'recycle.crew1'))
  assert.equal(standDown(r.dir, 'crew1')?.sessionId, 's1')
})

test('the flag path is per member, falls back to ~/.local/state, and yields to the launcher\'s; the claude ancestor is the nearest claude above', () => {
  assert.equal(recycleFlagPath('crew1', { HOME: '/home/x' }), '/home/x/.local/state/ckn/recycle.crew1')
  assert.notEqual(recycleFlagPath('crew1', { HOME: '/home/x' }), recycleFlagPath('crew2', { HOME: '/home/x' }))
  assert.equal(recycleFlagPath('crew1', { HOME: '/home/x', CKN_RECYCLE_FLAG: '/run/flag' }), '/run/flag')
  const procs: Record<number, { ppid: number; comm: string; args: string }> = {
    30: { ppid: 20, comm: 'node', args: 'node cortex-role.ts recycle' },
    20: { ppid: 10, comm: 'bash', args: 'bash -c x' },
    10: { ppid: 5, comm: 'node', args: 'node /usr/local/bin/claude --continue' },
    5: { ppid: 1, comm: 'bash', args: 'bash agent-launcher' },
  }
  assert.equal(claudeAncestor(30, (pid) => procs[pid]), 10)
  assert.equal(claudeAncestor(20, (pid) => (pid === 10 ? undefined : procs[pid])), undefined)
})
