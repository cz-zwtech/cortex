/** SessionStart for a configured session: open claims with their text, and replies beside the threads waiting on them. */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { handle } from '../server/hooks.js'
import { setSetting } from '../server/sessionMode.js'
import { ctx, fresh, rig } from './modesRig.js'

type Out = { additionalContext?: string } | undefined

const configured = async () => {
  const r = await rig()
  setSetting(r.dir, 'crew1', 'context', 'fresh')
  const start = (source = 'startup') =>
    handle({ session_id: 's1', session_title: 'crew1', source }, ctx(r.dir), 'SessionStart', r.open, {}, r.source) as Promise<Out>
  return { ...r, start }
}

test('open claims are listed with each message text, and an unthreaded reply shows beside its waiting thread', async () => {
  const r = await configured()
  await r.pm.send('pm1', 'crew', 'build the parser: tokens first')
  const [work] = await r.comms.inbox('crew1')
  r.comms.markSeen('crew1', [work!.id])
  await r.comms.claim('crew1', work!.id)

  const since = Date.now() - 1_000
  r.setThreads([
    fresh('parser'),
    fresh('review-wait', { status: 'waiting', waiting_on: { member: 'pm1', topic: 'review', since } }),
    fresh('other-wait', { status: 'waiting', waiting_on: { member: 'someone-else', topic: 'x', since } }),
  ])
  await r.pm.send('pm1', 'crew1', 'the review: looks fine, ship it')
  const reply = (await r.comms.inbox('crew1')).at(-1)!
  r.comms.markSeen('crew1', [reply.id])

  const out = (await r.start())!.additionalContext!
  assert.match(out, new RegExp(`Cortex comms: your open claims \\(1\\):\\n- ${work!.id} from pm/pm1 \\(started\\): build the parser: tokens first`))
  assert.match(out, new RegExp(`Cortex comms: replies beside your waiting threads:\\n- thread review-wait, waiting on pm1 \\(review\\):\\n  pm/pm1 \\(id ${reply.id}\\): the review: looks fine, ship it`))
  assert.doesNotMatch(out, /other-wait/)
  assert.deepEqual(r.calls, ['crew1'])

  assert.equal((await r.start())!.additionalContext, out, 'byte-identical with no change')

  await r.comms.reply('crew1', reply.id, 'shipping')
  assert.doesNotMatch((await r.start())!.additionalContext!, /replies beside/, 'a replied message is paired no more')
})

test('a reply that is also new is pointed to, not repeated; unreadable records cost only the pairing', async () => {
  const r = await configured()
  r.setThreads([fresh('w', { status: 'waiting', waiting_on: { member: 'pm1', topic: 't', since: Date.now() - 1_000 } })])
  await r.pm.send('pm1', 'crew1', 'fresh news')
  const out = (await r.start())!.additionalContext!
  assert.match(out, /- pm\/pm1 \(id \S+\): fresh news/)
  assert.match(out, /  pm\/pm1 \(id \S+, in the messages above\)/)

  const broken = await configured()
  const res = (await handle({ session_id: 's1', session_title: 'crew1', source: 'startup' }, ctx(broken.dir), 'SessionStart', broken.open, {}, async () => {
    throw new Error('no thread verb')
  })) as Out
  assert.match(res!.additionalContext!, /thread records not read \(no thread verb\), so replies are not paired/)
})
