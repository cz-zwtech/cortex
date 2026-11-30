/**
 * A session start must reach the model whole: Claude Code shows a hook's context
 * over 10,000 characters only as a 2,000-character preview (30 Nov 2026).
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { DEFAULT_CONTEXT_BUDGET_BYTES, HARNESS_CONTEXT_CAP_CHARS, SESSION_START_SHARE_BYTES, aggregateContext, clipToBytes } from '../core/aggregate.js'
import { readStartSize, recordStartSize, startSizeReport } from '../core/startSize.js'

test('the injection budget is under the harness cap, and the module shares fit in it', () => {
  assert.ok(DEFAULT_CONTEXT_BUDGET_BYTES < HARNESS_CONTEXT_CAP_CHARS)
  const shares = Object.values(SESSION_START_SHARE_BYTES)
  assert.ok(shares.reduce((a, b) => a + b, 0) + 2 * shares.length <= DEFAULT_CONTEXT_BUDGET_BYTES)
})

test('a start of two full shares is not dropped and stays under the cap', () => {
  const block = (n: number) => 'x'.repeat(n)
  const ctx = aggregateContext([
    { module: 'comms', response: { additionalContext: block(SESSION_START_SHARE_BYTES.comms) } },
    { module: 'memory', response: { additionalContext: block(SESSION_START_SHARE_BYTES.memory) } },
  ])
  assert.deepEqual(ctx.truncated, [])
  assert.ok([...ctx.additionalContext].length < HARNESS_CONTEXT_CAP_CHARS)
})

test('clipToBytes cuts at a line break, ends with the note, and stays in the limit', () => {
  const text = Array.from({ length: 50 }, (_, i) => `line ${i} ${'é'.repeat(20)}`).join('\n')
  const out = clipToBytes(text, 500, '(cut)')
  assert.ok(Buffer.byteLength(out, 'utf-8') <= 500)
  assert.match(out, /\n\(cut\)$/)
  assert.doesNotMatch(out, /�/)
  assert.match(out.split('\n').at(-2)!, /^line \d+ é{20}$/, 'the last kept line is whole')
  assert.equal(clipToBytes('short', 500, '(cut)'), 'short')
  assert.equal(clipToBytes('x'.repeat(100), 6, '(cut)'), '(cut)', 'no room for text: the note alone')
  assert.equal(clipToBytes('x'.repeat(100), 3, '(cut)'), '')
})

test('the last start size is recorded, shown, and warned about when over the cap or cut', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'start-size-'))
  try {
    recordStartSize(dir, 'a'.repeat(9_000), [])
    const ok = startSizeReport(readStartSize(dir))
    assert.match(ok.line!, /^Last session start: 9,000 of 10,000 characters/)
    assert.equal(ok.warning, undefined)
    recordStartSize(dir, 'a'.repeat(10_500), ['memory'])
    assert.match(startSizeReport(readStartSize(dir)).warning!, /over the harness cap.*dropped to fit: memory/)
    assert.deepEqual(startSizeReport(undefined), {})
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
