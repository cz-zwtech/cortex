/** SessionStart for a configured session: open claims with their text, and replies beside the threads waiting on them. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { claimsText, MAX_CLAIMS, STALE_CLAIM_MS } from '../server/carryover.js'
import type { InboxItem } from '../server/comms.js'
import { handle } from '../server/hooks.js'
import { setSetting } from '../server/sessionMode.js'
import { threadIndexPath } from '../../memory/server/api.js'
import { ctx, fresh, rig, tmp } from './modesRig.js'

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

test("by default the threads come from memory's index file beside comms' data, and a missing index is no threads", async () => {
  const r = await rig()
  const root = tmp()
  const commsDir = path.join(root, 'comms')
  setSetting(commsDir, 'crew1', 'context', 'fresh')
  const start = async () =>
    ((await handle({ session_id: 's1', session_title: 'crew1', source: 'startup' }, ctx(commsDir), 'SessionStart', r.open, {})) as Out)!.additionalContext!

  await r.pm.send('pm1', 'crew1', 'the review: fine')
  const reply = (await r.comms.inbox('crew1')).at(-1)!
  r.comms.markSeen('crew1', [reply.id])
  const before = await start()
  assert.doesNotMatch(before, /thread records not read/)
  assert.doesNotMatch(before, /replies beside/)

  const index = threadIndexPath(path.join(root, 'memory'), 'crew1')
  fs.mkdirSync(path.dirname(index), { recursive: true })
  fs.writeFileSync(index, JSON.stringify([fresh('review-wait', { status: 'waiting', waiting_on: { member: 'pm1', topic: 'review', since: reply.stamp - 1_000 } })]))
  assert.match(await start(), new RegExp(`- thread review-wait, waiting on pm1 \\(review\\):\\n  pm/pm1 \\(id ${reply.id}\\): the review: fine`))
})

test('stale claims are counted, not listed; only the newest are shown, and the cut is said', () => {
  const now = 1_800_000_000_000
  const claim = (n: number, age: number): InboxItem =>
    ({ id: `m${n}`, from: 'pm/pm1', to: 'crew', body: `task ${n}`, stamp: now - age, notify: false, via: 'crew', ownership: { state: 'claimed', owner: 'crew1', claimId: `c${n}` } }) as InboxItem
  const old = Array.from({ length: 60 }, (_, i) => claim(i, STALE_CLAIM_MS + (i + 1) * 60_000))
  const recent = Array.from({ length: 14 }, (_, i) => claim(100 + i, (i + 1) * 60_000))
  const out = claimsText([...old, ...recent], 'cr', now)!
  const listed = out.split('\n').filter((l) => l.startsWith('- '))
  assert.equal(listed.length, MAX_CLAIMS)
  assert.match(listed[0]!, /^- m100 from/, 'newest first')
  assert.match(out, /^Cortex comms: your open claims \(74, newest 10 shown\):/)
  assert.match(out, /\(64 not listed: 4 beyond the newest 10, 60 older than 7 days; cr show <role> lists them\)/)
  assert.match(out, /Mark each finished claim done with cr done <id>/)

  const few = claimsText(recent.slice(0, 2), 'cr', now)!
  assert.match(few, /^Cortex comms: your open claims \(2\):/)
  assert.doesNotMatch(few, /not listed/)
})
