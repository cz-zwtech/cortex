/** A log too busy to store a peer's records never ends the daemon: the frames wait, in order, and land once the lock clears. */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import path from 'node:path'
import { test } from 'node:test'
import { Worker } from 'node:worker_threads'
import Database from 'better-sqlite3'
import type WebSocket from 'ws'

import { Link } from '../../server/mesh/link.js'
import { MeshLog, registerKind, type MeshRecord } from '../../server/mesh/log.js'
import { tmp, until } from './harness.js'

registerKind('busy-test', { never: [] })
const require = createRequire(import.meta.url)

const fakeSocket = () => Object.assign(new EventEmitter(), { OPEN: 1, readyState: 1, send: () => {}, close: () => {}, ping: () => {} })

const record = (seq: number): MeshRecord => ({ origin: 'sender', seq, kind: 'busy-test', address: 'x', key: '', payload: `p${seq}`, stamp: Date.now(), purged: 0 })

test('records that arrive while another connection holds the write lock are taken again, in order, once it clears', async () => {
  const dir = tmp()
  const log = new MeshLog(dir, 'receiver')
  log.db.pragma('busy_timeout = 50')
  const ws = fakeSocket()
  const adopted: number[] = []
  new Link(ws as unknown as WebSocket, 'in', log, {
    self: () => ({ node: 'receiver', addresses: [], intent: 'relay', roles: [] }),
    onHello: () => {},
    onRecords: (_l, n) => void adopted.push(n),
    onRoute: () => {},
    onClose: () => {},
  })
  const frame = (f: object) => ws.emit('message', JSON.stringify(f))
  frame({ t: 'hello', v: 1, node: 'sender', addresses: [], intent: 'relay', roles: [] })
  frame({ t: 'have', origins: [] })

  const lock = new Database(path.join(dir, 'mesh.sqlite'))
  lock.exec('BEGIN IMMEDIATE')
  const errors: string[] = []
  const error = console.error
  console.error = (m: string) => void errors.push(m)
  try {
    assert.doesNotThrow(() => frame({ t: 'records', records: [record(1)] }))
    assert.doesNotThrow(() => frame({ t: 'records', records: [record(2)] }))
    assert.deepEqual(log.since('sender', 0, 10), [], 'nothing stored while locked, and nothing later jumps the queue')
    assert.match(errors[0] ?? '', /log busy in records \(MeshLog\.adopt\); the frame from sender waits/)
  } finally {
    console.error = error
    lock.exec('COMMIT')
    lock.close()
  }
  await until('both records stored after the lock clears', () => log.since('sender', 0, 10).length === 2)
  assert.deepEqual(log.since('sender', 0, 10).map((r) => r.payload), ['p1', 'p2'])
  assert.deepEqual(adopted, [1, 1])
  log.db.close()
})

test('adopt waits out a short write lock held by another connection instead of failing at once', async () => {
  const dir = tmp()
  const log = new MeshLog(dir, 'receiver')
  // Another thread holds the write lock for 200 ms, well inside busy_timeout, as a hook or CLI write would.
  const holder = new Worker(
    `const D = require(${JSON.stringify(require.resolve('better-sqlite3'))}); const db = new D(${JSON.stringify(path.join(dir, 'mesh.sqlite'))});
     db.exec('BEGIN IMMEDIATE'); require('worker_threads').parentPort.postMessage('held'); const end = Date.now() + 200; while (Date.now() < end); db.exec('COMMIT'); db.close()`,
    { eval: true },
  )
  await new Promise((ok) => holder.once('message', ok))
  const started = Date.now()
  assert.equal(log.adopt([record(1)]), 1)
  assert.ok(Date.now() - started >= 50, 'it waited for the lock rather than reading past it')
  await new Promise((ok) => holder.once('exit', ok))
  log.db.close()
})
