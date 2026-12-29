/** A role kept empty on one node (leave --keep, zero members) never takes a bare send meant for the same role with members elsewhere. */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { meshView } from '../../server/mesh/view.js'
import { commsOn, node, pair, until } from './harness.js'

/** node-a has web-dev with a member; the laptop has web-dev with none. */
const split = async () => {
  const p = await pair()
  await p.l.createRole('web-dev', 'pm-1')
  return p
}

test('an empty role is not announced, so a third node and the node with members both reach the members', async () => {
  const { nodeA, z, l } = await split()
  const c = await node('c-node', { comms: true, alias: 'node-c', peers: [nodeA.url] })
  const cc = commsOn(c, 'c-node')
  await cc.join('ops', { create: true, as: 'ops-1' })
  await until('node-c sees node-a and the laptop', () => {
    const nodes = meshView(c.dir, 'c-node').nodes
    return nodes.some((n) => n.alias === 'node-a' && n.reachable && n.roles.some((r) => r.role === 'web-dev')) && nodes.some((n) => n.alias === 'laptop' && n.reachable)
  }, 10_000)
  assert.ok(!meshView(c.dir, 'c-node').nodes.find((n) => n.alias === 'laptop')!.roles.some((r) => r.role === 'web-dev'))

  const fromC = await cc.send('ops-1', 'web-dev', 'from a third node')
  assert.ok(fromC.ok, fromC.outcome)
  assert.match(fromC.outcome, /sent to node-a:web-dev \(routed/)

  const fromA = await z.send('web-dev-1', 'web-dev', 'from the node with members')
  assert.ok(fromA.ok, fromA.outcome)
  assert.doesNotMatch(fromA.outcome, /routed|Which node/)
  void l
})

test('on the node with the empty role, a bare send goes to the members elsewhere, and an explicit node still reaches the empty one', async () => {
  const { nodeA, lap, z, l } = await split()
  const local = await l.send('pm-1', 'laptop:web-dev', 'an earlier note about the web-dev build')
  assert.ok(local.ok, local.outcome)
  assert.doesNotMatch(local.outcome, /routed/)

  const sent = await l.send('pm-1', 'web-dev', 'build the web-dev page')
  assert.ok(sent.ok, sent.outcome)
  assert.match(sent.outcome, /sent to node-a:web-dev \(routed/)
  let items: Awaited<ReturnType<typeof z.inbox>> = []
  await until('delivered on node-a', () => {
    void z.inbox('web-dev-1').then((x) => (items = x))
    return items.some((i) => i.body === 'build the web-dev page')
  })

  await nodeA.close()
  await until('the laptop sees node-a unreachable', () => meshView(lap.dir, 'lap-node').nodes.some((n) => n.alias === 'node-a' && !n.reachable), 10_000)
  const away = await l.send('pm-1', 'web-dev', 'while node-a is away')
  assert.equal(away.ok, false, 'not dropped into the empty role here')
  assert.match(away.outcome, /"web-dev" is only on node-a:web-dev, unreachable now/)
})
