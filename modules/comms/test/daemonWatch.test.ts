import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { DOWN_CONFIRM_MS, LOG_FRESH_MS, daemonCheck, recentLogNote, type DaemonWatch } from '../server/mesh/daemonWatch.js'

test('one failed check inside a restart gap says nothing; the daemon back by the recheck stays unsaid', () => {
  const t0 = 1_000_000
  const first = daemonCheck({ down: false }, true, t0)
  assert.equal(first.say, undefined)
  assert.equal(first.recheckInMs, DOWN_CONFIRM_MS)
  const back = daemonCheck(first.next, false, t0 + DOWN_CONFIRM_MS)
  assert.equal(back.say, undefined, 'it was never said to be down, so no "running again" either')
  assert.deepEqual(back.next, { down: false })
})

test('down on two checks at least the confirm interval apart is said once, and back up is said', () => {
  const t0 = 1_000_000
  let s: DaemonWatch = daemonCheck({ down: false }, true, t0).next
  const early = daemonCheck(s, true, t0 + 3_000)
  assert.equal(early.say, undefined, 'a second check too soon does not confirm')
  const confirmed = daemonCheck(early.next, true, t0 + DOWN_CONFIRM_MS)
  assert.equal(confirmed.say, 'down')
  s = confirmed.next
  assert.equal(daemonCheck(s, true, t0 + 70_000).say, undefined, 'said once')
  assert.equal(daemonCheck(s, false, t0 + 130_000).say, 'up')
})

test('daemon.log is quoted only when recent, with its age; a stale one points to the journal', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'daemon-watch-'))
  try {
    const file = path.join(dir, 'daemon.log')
    fs.writeFileSync(file, 'old line\nanother instance of node-a is live on hub\n')
    const now = Date.now()
    assert.match(recentLogNote(dir, now + 2 * 60_000), /daemon\.log \(2 min ago\) ends: another instance/)
    const stale = recentLogNote(dir, now + LOG_FRESH_MS + 60_000)
    assert.doesNotMatch(stale, /another instance/)
    assert.match(stale, /journalctl --user -u cortex-mesh/)
    assert.match(recentLogNote(path.join(dir, 'none')), /journalctl/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
