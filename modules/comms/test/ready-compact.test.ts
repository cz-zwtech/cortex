/** ready-compact: refuses on each gap and sends nothing; when all pass, one message to the orchestrator and a hold. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { mentions, readyCompact, readyText, repoGaps } from '../server/readiness.js'
import { readHold, setSetting } from '../server/sessionMode.js'
import { cleanRepo, fresh, rig, tmp } from './modesRig.js'

const agentRig = async () => {
  const r = await rig()
  setSetting(r.dir, 'crew1', 'mode', 'agent')
  setSetting(r.dir, 'crew1', 'orchestrator', 'pm')
  r.prompt()
  const cwd = tmp()
  const ready = (extra: { cwd?: string; noBackground?: boolean } = {}) =>
    readyCompact({
      comms: r.comms, local: r.local, dir: r.dir, member: 'crew1', threads: r.source,
      cwd, noBackground: true, where: { node: 'node-a', tmux: 'main:0.0' }, ...extra,
    })
  const toPm = async () => (await r.pm.inbox('pm1', { includeSeen: true })).map((i) => i.body)
  return { ...r, ready, toPm }
}

test('a stale next_step is named and nothing is sent', async () => {
  const r = await agentRig()
  r.setThreads([fresh('ok-thread'), fresh('old-thread', { next_step_at: Date.now() - 2 * 60 * 60_000 })])
  const out = await r.ready()
  assert.equal(out.ok, false)
  assert.match(out.lines.join('\n'), /thread old-thread: next_step not written this turn/)
  assert.doesNotMatch(out.lines.join('\n'), /ok-thread/)
  assert.deepEqual(await r.toPm(), [])
  assert.equal(readHold(r.dir, 'crew1'), null)
})

test('a next_step written before the last prompt is stale too; a waiting thread needs member, topic and since', async () => {
  const r = await agentRig()
  r.prompt(Date.now() - 1_000)
  r.setThreads([fresh('a', { next_step_at: Date.now() - 5_000 }), fresh('b', { status: 'waiting', waiting_on: { member: 'pm1' } })])
  const text = (await r.ready()).lines.join('\n')
  assert.match(text, /thread a: next_step not written this turn/)
  assert.match(text, /thread b: waiting with no topic, since/)
})

test('a claim with no thread and read work left unanswered are named and nothing is sent', async () => {
  const r = await agentRig()
  await r.pm.send('pm1', 'crew', 'claimed item')
  await r.pm.send('pm1', 'crew', 'read and left')
  await r.pm.send('pm1', 'crew1', 'a direct question')
  const items = await r.comms.inbox('crew1')
  r.comms.markSeen('crew1', items.map((i) => i.id))
  await r.comms.claim('crew1', items[0]!.id)

  const text = (await r.ready()).lines.join('\n')
  assert.match(text, new RegExp(`claim ${items[0]!.id} from pm/pm1: no open thread names it`))
  assert.match(text, new RegExp(`message ${items[1]!.id} from pm/pm1: work read, neither claimed nor answered`))
  assert.match(text, new RegExp(`message ${items[2]!.id} from pm/pm1: read, not replied to`))
  assert.deepEqual(await r.toPm(), [])

  // A thread naming the claim, and replies to the other two, close every bus gap.
  r.setThreads([fresh(`work ${items[0]!.id}`)])
  await r.comms.reply('crew1', items[1]!.id, 'not mine, passing back')
  await r.comms.reply('crew1', items[2]!.id, 'answered')
  assert.equal((await r.ready()).ok, true)
})

test('a dirty or unpushed repo is named and nothing is sent', async () => {
  const r = await agentRig()
  const repo = cleanRepo()
  assert.deepEqual(repoGaps(repo.work), [])
  fs.writeFileSync(path.join(repo.work, 'a.txt'), 'two\n')
  const dirty = await r.ready({ cwd: repo.work })
  assert.equal(dirty.ok, false)
  assert.match(dirty.lines.join('\n'), /uncommitted changes to 1 tracked file/)

  repo.run('commit', '-am', 'two')
  assert.match(repoGaps(repo.work).join('\n'), /1 commit\(s\) not pushed to origin\/main/)
  assert.deepEqual(await r.toPm(), [])
  fs.writeFileSync(path.join(repo.work, 'new.txt'), 'untracked is not a gap\n')
  repo.run('push')
  assert.deepEqual(repoGaps(repo.work), [])
})

test('without --no-background it refuses: the CLI cannot see subagents', async () => {
  const r = await agentRig()
  const out = await r.ready({ noBackground: false })
  assert.match(out.lines.join('\n'), /no background subagent may be running/)
})

test('when everything passes, exactly one message goes to the orchestrator and the hold starts', async () => {
  const r = await agentRig()
  const repo = cleanRepo()
  r.setThreads([fresh('t1'), fresh('t2', { status: 'waiting', waiting_on: { member: 'pm1', topic: 'review', since: Date.now() - 60_000 } }), { name: 'old', status: 'done' }])
  const out = await r.ready({ cwd: repo.work })
  assert.equal(out.ok, true, out.lines.join('\n'))
  assert.deepEqual(await r.toPm(), ['crew1 on node-a is ready to compact (tmux main:0.0)'])
  assert.equal(readHold(r.dir, 'crew1')?.orchestrator, 'pm')

  const again = await r.ready({ cwd: repo.work })
  assert.equal(again.ok, false)
  assert.match(again.lines[0]!, /already sent to pm/)
  assert.equal((await r.toPm()).length, 1, 'still one message')
})

test('only in agent mode, and only with an orchestrator', async () => {
  const r = await rig()
  const go = () => readyCompact({ comms: r.comms, local: r.local, dir: r.dir, member: 'crew1', threads: r.source, cwd: tmp(), noBackground: true, where: { node: 'n' } })
  assert.match((await go()).lines[0]!, /ready-compact is for agent mode; crew1 is in interactive mode/)
  setSetting(r.dir, 'crew1', 'mode', 'agent')
  assert.match((await go()).lines[0]!, /no orchestrator to tell/)
})

test('the message is the plain notice, with the tmux target only when there is one', () => {
  assert.equal(readyText('crew1', { node: 'node-a' }), 'crew1 on node-a is ready to compact')
  assert.ok(mentions({ name: 'x', status: 'waiting', next_step: 'answer node.12 then stop' }, 'node.12'))
  assert.ok(!mentions({ name: 'x', status: 'waiting', next_step: 'answer node.123' }, 'node.12'))
})
