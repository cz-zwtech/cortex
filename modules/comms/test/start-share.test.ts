import assert from 'node:assert/strict'
import { test } from 'node:test'

import { SESSION_START_SHARE_BYTES } from '../../../core/aggregate.js'
import { fitShare } from '../server/hooks.js'

test("comms' session start keeps the short lines and cuts long claims to its share", () => {
  const who = 'Cortex comms: you are dev-1 (dev).'
  const watch = 'Then start a Monitor with command "x watch" and timeout_ms 1800000.'
  const claims = `Cortex comms: your open claims (3):\n${Array.from({ length: 3 }, (_, i) => `- dev.${i} from pm: ${'word '.repeat(220)}`).join('\n')}`
  const out = fitShare([who, claims, watch], new Set([claims]), SESSION_START_SHARE_BYTES.comms)
  assert.equal(out[0], who)
  assert.equal(out.at(-1), watch)
  assert.match(out[1]!, /cortex-role inbox --all for the full text\)$/)
  assert.ok(Buffer.byteLength(out.join('\n\n'), 'utf-8') <= SESSION_START_SHARE_BYTES.comms)
  assert.deepEqual(fitShare([who, watch], new Set(), 2_500), [who, watch])
})
