/** A routed message whose delivery hits a busy log is stored once when the link takes the frame again. */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { outbox, pair, until } from './harness.js'

test('a routed message whose delivery hits a busy log is stored once when the frame is taken again', async () => {
  const { nodeA, lap, z, l } = await pair()
  const sent = await l.send('pm-1', 'node-a:web-dev', 'busy once')
  await until('delivered', () => outbox(lap)[0]?.delivered_at != null)
  const body = JSON.parse(lap.log.read('mesh:outbox')[0]!.payload) as { address: string; body: string }
  const frame = { t: 'route', kind: 'msg', id: `${(sent as { id: string }).id}-again`, from: 'lap-node', to: 'node-a-node', hops: 1, address: body.address, body: body.body } as const

  const db = nodeA.daemon.router.db
  const prepare = db.prepare.bind(db)
  let failed = false
  db.prepare = ((sql: string) => {
    if (!failed && sql.startsWith('INSERT INTO routed_in')) {
      failed = true
      throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' })
    }
    return prepare(sql)
  }) as typeof db.prepare
  try {
    assert.throws(() => nodeA.daemon.router.receive(frame), /database is locked/)
  } finally {
    db.prepare = prepare as typeof db.prepare
  }
  nodeA.daemon.router.receive(frame)
  // Counted in the log: the inbox collapses identical envelopes, so it would hide a second copy.
  assert.equal(nodeA.log.read(body.address).length, 2, 'the first message and this one, each stored once')
  assert.equal((await z.inbox('web-dev-1')).length, 2)
})
