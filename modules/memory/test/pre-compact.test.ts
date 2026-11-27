import assert from 'node:assert/strict'
import test from 'node:test'

import type { ModuleCtx } from '../../../core/ctx.js'
import { keepList, onPreCompact, type Thread } from '../server/on-pre-compact.js'

const payload = { session_id: 's1', hook_event_name: 'PreCompact', trigger: 'auto', custom_instructions: null }

const ctxWith = (caps: Record<string, unknown>, logs: string[] = []) =>
  ({ dataDir: '/nonexistent', log: (m: string) => logs.push(m), capabilities: { get: (k: string) => caps[k] } }) as unknown as ModuleCtx

test('the keep-list names each open thread of the session member with its status and next step, and skips done ones', async () => {
  const threads: Thread[] = [
    { name: 'launcher', status: 'in-progress', next_step: 'run the tests' },
    { name: 'review-reply', status: 'waiting', next_step: 'act on the reply' },
    { name: 'old-fix', status: 'done', next_step: 'none' },
  ]
  const asked: string[] = []
  const ctx = ctxWith({
    'memory.thread': { listJson: (o: { owner: string }) => (asked.push(o.owner), threads) },
    'comms.sessionRoles': async () => ({ member: 'dev-1' }),
  })
  const out = await onPreCompact(payload, ctx, {})
  assert.deepEqual(asked, ['dev-1'])
  assert.deepEqual(out, {
    additionalContext:
      'Keep the open threads: launcher: in-progress, run the tests; review-reply: waiting, act on the reply; ' +
      'drop finished tool output; rules and resume state reload at session start.',
  })
})

test('when the in-process path cannot resolve the member, no keep-list and a log line; no other member is listed', async () => {
  const logs: string[] = []
  let listed = false
  const ctx = ctxWith(
    { 'memory.thread': { listJson: () => ((listed = true), []) }, 'comms.sessionRoles': async () => ({}) },
    logs,
  )
  assert.equal(await onPreCompact(payload, ctx, { CKN_MEMBER: 'dev-1' }), undefined)
  assert.equal(listed, false)
  assert.match(logs.join('\n'), /no keep-list for the compaction: this session's member is unknown/)
})

test('with no open threads it still says what to drop', () => {
  assert.equal(keepList([]), 'No open threads to keep; drop finished tool output; rules and resume state reload at session start.')
})

test('a thread with no next step says so rather than inventing one', () => {
  assert.match(keepList([{ name: 'x', status: 'blocked' }]), /x: blocked, no next step recorded;/)
})

test('when the thread list cannot be read, it contributes nothing and logs why', async () => {
  const logs: string[] = []
  const ctx = ctxWith(
    {
      'memory.thread': {
        listJson: () => {
          throw new Error('store closed')
        },
      },
      'comms.sessionRoles': async () => ({ member: 'dev-1' }),
    },
    logs,
  )
  assert.equal(await onPreCompact(payload, ctx, {}), undefined)
  assert.match(logs.join('\n'), /no keep-list for the compaction: store closed/)
})
