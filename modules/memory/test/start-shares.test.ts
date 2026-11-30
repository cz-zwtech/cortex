import assert from 'node:assert/strict'
import { test } from 'node:test'

import { SESSION_START_SHARE_BYTES } from '../../../core/aggregate.js'
import { startShares } from '../server/on-session.js'

const bytes = (t: string) => Buffer.byteLength(t, 'utf-8')

test("memory's session start keeps threads first and fits its share", () => {
  const threads = `## Cortex: your open threads\n${'- t next: step\n'.repeat(20)}`
  const restored = `## restored\n${'- wrote something long\n'.repeat(400)}`
  const active = `## active\n${'- never do that\n'.repeat(300)}`
  const f = startShares(threads, restored, active)
  assert.equal(f.threads, threads, 'threads are kept whole')
  assert.ok(bytes(f.restored) <= 2_500 && f.restored.endsWith('for more)'))
  assert.ok(bytes(f.active) <= 1_200)
  const used = [f.threads, f.restored, f.active].reduce((n, t) => n + bytes(t) + 2, 0) + f.standingBytes + f.memoriesBytes
  assert.ok(used + 400 <= SESSION_START_SHARE_BYTES.memory, `used ${used}`)
})

test('small blocks are untouched and leave the rest to memories', () => {
  const f = startShares('## threads\n- a', '', '')
  assert.equal(f.threads, '## threads\n- a')
  assert.equal(f.restored, '')
  assert.ok(f.memoriesBytes > 3_000)
})
