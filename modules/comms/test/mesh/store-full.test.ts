/**
 * A full disk never ends the daemon (10 Dec 2026: SQLITE_FULL in the route pump killed every mesh
 * daemon on a full storage pool). A peer's records wait and land once there is room; a timer skips
 * its tick and counts the error; health names it. A bug that is not a storage error still throws.
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import type WebSocket from 'ws'

import { renderHealth, reasons, type Health } from '../../server/mesh/health.js'
import { Link } from '../../server/mesh/link.js'
import { guardStorage, MeshLog, registerKind, storageErrorCode, type MeshRecord, type StoreErrors } from '../../server/mesh/log.js'
import { tmp, until } from './harness.js'

registerKind('full-test', { never: [] })
const fakeSocket = () => {
  const s = Object.assign(new EventEmitter(), { OPEN: 1, readyState: 1, paused: false, send: () => {}, close: () => {}, ping: () => {} })
  return Object.assign(s, { pause: () => void (s.paused = true), resume: () => void (s.paused = false) })
}
const record = (seq: number): MeshRecord => ({ origin: 'sender', seq, kind: 'full-test', address: 'x', key: '', payload: 'p'.repeat(20_000) + seq, stamp: Date.now(), purged: 0 })

test('a peer\'s records that hit a full disk wait, in order, and land once there is room', async () => {
  const dir = tmp()
  const log = new MeshLog(dir, 'receiver')
  const ws = fakeSocket()
  const link = new Link(ws as unknown as WebSocket, 'in', log, {
    self: () => ({ node: 'receiver', addresses: [], intent: 'relay', roles: [] }),
    onHello: () => {},
    onRecords: () => {},
    onRoute: () => {},
    onClose: () => {},
  })
  const frame = (f: object) => ws.emit('message', JSON.stringify(f))
  frame({ t: 'hello', v: 1, node: 'sender', addresses: [], intent: 'relay', roles: [] })
  frame({ t: 'have', origins: [] })

  // The database may not grow: a real SQLITE_FULL, as on a full disk.
  const pages = log.db.pragma('page_count', { simple: true }) as number
  log.db.pragma(`max_page_count = ${pages}`)
  const errors: string[] = []
  const error = console.error
  console.error = (m: string) => void errors.push(m)
  try {
    assert.doesNotThrow(() => frame({ t: 'records', records: [record(1)] }))
    assert.doesNotThrow(() => frame({ t: 'records', records: [record(2)] }))
    assert.deepEqual(log.since('sender', 0, 10), [])
    assert.match(errors[0] ?? '', /log error SQLITE_FULL in records/)
    assert.equal(ws.paused, true, 'backpressure: the socket is paused while the store fails')
    assert.equal(link.holding, true, 'the heartbeat leaves a holding link alone')
  } finally {
    console.error = error
  }
  log.db.pragma('max_page_count = 1073741823')
  await until('both records stored once there is room', () => log.since('sender', 0, 10).length === 2)
  assert.deepEqual(log.since('sender', 0, 10).map((r) => r.seq), [1, 2])
  assert.equal(ws.paused, false, 'resumed once the frames landed')
  assert.equal(link.holding, false)
  assert.ok(Date.now() - link.lastPongAt < 5_000, 'the dead-link clock restarts at the resume')
  log.db.close()
})

test('a timer that hits a storage error skips the tick and counts it; the next tick runs; a bug still throws', () => {
  const errors: StoreErrors = {}
  let calls = 0
  let fail: Error | undefined = Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' })
  const said: string[] = []
  const error = console.error
  console.error = (m: string) => void said.push(m)
  try {
    const tick = guardStorage(errors, 'the watch tick', () => {
      calls++
      if (fail) throw fail
    }, () => 42)
    tick()
    tick()
    assert.deepEqual(errors, { SQLITE_FULL: { count: 2, lastAt: 42 } })
    assert.equal(said.length, 1, 'said once, not every tick')
    assert.match(said[0]!, /SQLITE_FULL in the watch tick \(1 so far\); skipped, retrying next tick/)
    fail = undefined
    tick()
    assert.equal(calls, 3)
    fail = new TypeError('a real bug')
    assert.throws(() => tick(), /a real bug/)
  } finally {
    console.error = error
  }
  assert.equal(storageErrorCode(Object.assign(new Error(), { code: 'ENOSPC' })), 'ENOSPC', 'the status file on a full disk too')
  assert.equal(storageErrorCode(Object.assign(new Error(), { code: 'SQLITE_CONSTRAINT' })), undefined, 'a constraint is a bug, not the disk')
})

test('health names the store errors the daemon lived through', () => {
  const h: Health = {
    since: 0,
    install: { commit: 'abc', branch: 'staging' },
    daemon: { running: true, connects: true },
    journal: { ok: false, why: 'test' },
    logs: [],
    links: { live: ['hub'], down: [] },
    store: { SQLITE_FULL: { count: 3, lastAt: Date.UTC(2026, 11, 10, 14, 44) } },
  }
  assert.ok(reasons(h).includes('store errors: SQLITE_FULL x3 (last 2026-12-10T14:44Z)'))
  assert.ok(renderHealth(h).some((l) => /^store: {3}SQLITE_FULL x3/.test(l)))
})
