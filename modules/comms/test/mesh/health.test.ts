import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { cortexLogFiles, countLockErrors, linksOf, parseSince, reasons, renderHealth, scanLog, summarizeJournal, type Health } from '../../server/mesh/health.js'
import type { Status } from '../../server/mesh/daemon.js'
import { tmp } from './harness.js'

const NOW = Date.parse('2026-01-02T12:00:00Z')

test('--since takes a relative span or an ISO time, and nothing else', () => {
  assert.equal(parseSince('24h', NOW), NOW - 24 * 3_600_000)
  assert.equal(parseSince('30m', NOW), NOW - 30 * 60_000)
  assert.equal(parseSince('7d', NOW), NOW - 7 * 86_400_000)
  assert.equal(parseSince('2026-01-01T08:00:00Z', NOW), Date.parse('2026-01-01T08:00:00Z'))
  for (const bad of ['', 'yesterday', '24', '123', '5w']) assert.equal(parseSince(bad, NOW), undefined, bad)
})

const JOURNAL = `2026-01-02T10:00:01+00:00 node-a tsx[274]: SqliteError: database is locked
2026-01-02T10:00:01+00:00 node-a tsx[274]:   code: 'SQLITE_BUSY'
2026-01-02T10:00:01+00:00 node-a systemd[227]: cortex-mesh.service: Main process exited, code=exited, status=1/FAILURE
2026-01-02T10:00:01+00:00 node-a systemd[227]: cortex-mesh.service: Failed with result 'exit-code'.
2026-01-02T10:00:06+00:00 node-a systemd[227]: cortex-mesh.service: Scheduled restart job, restart counter is at 1.
2026-01-02T10:00:06+00:00 node-a systemd[227]: Started cortex-mesh.service - Cortex mesh daemon.
2026-01-02T11:00:00+00:00 node-a tsx[300]: SqliteError: database is locked
`

test('the journal gives exits and restarts with their times, and one count per lock error', () => {
  assert.deepEqual(summarizeJournal(JOURNAL), {
    exits: ['2026-01-02T10:00:01+00:00'],
    restarts: ['2026-01-02T10:00:06+00:00'],
    lockErrors: 2,
  })
  assert.deepEqual(summarizeJournal(''), { exits: [], restarts: [], lockErrors: 0 })
})

test('log lock errors count inside the window, once per entry; unstamped lines count each', () => {
  const since = Date.parse('2026-01-02T00:00:00Z')
  const log = [
    '2026-01-01T23:00:00Z sync: SqliteError: database is locked',
    '2026-01-02T01:00:00.123Z sync: failed',
    "  SqliteError: database is locked",
    "  code: 'SQLITE_BUSY'",
    '2026-01-02T02:00:00Z sync: ok',
    '2026-01-02T03:00:00Z sync: SQLITE_BUSY again',
  ].join('\n')
  assert.deepEqual(countLockErrors(log, since), { count: 2, stamped: true })
  assert.deepEqual(countLockErrors('database is locked\nfine\nSQLITE_BUSY\n', since), { count: 2, stamped: false })
})

test('a log file is named with what was read of it', () => {
  const dir = tmp()
  const file = path.join(dir, 'sync.log')
  assert.deepEqual(scanLog(file, NOW), { file, lockErrors: 0, note: 'absent' })
  fs.writeFileSync(file, 'database is locked\n')
  assert.deepEqual(scanLog(file, Date.now() - 60_000), { file, lockErrors: 1, note: 'no timestamps: whole file' })
  fs.utimesSync(file, new Date(NOW - 86_400_000), new Date(NOW - 86_400_000))
  assert.deepEqual(scanLog(file, NOW), { file, lockErrors: 0, note: 'not written since' })
})

test('the log files are every *.log in the mesh dir and in each data dir below the root', () => {
  const root = tmp()
  for (const f of ['mesh/daemon.log', 'mod-a/sync.log', 'mod-a/state.json', 'mod-b/deep/x.log', 'top.log']) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true })
    fs.writeFileSync(path.join(root, f), '')
  }
  assert.deepEqual(cortexLogFiles(path.join(root, 'mesh'), root), [path.join(root, 'mesh', 'daemon.log'), path.join(root, 'mod-a', 'sync.log')])
  assert.deepEqual(cortexLogFiles(path.join(root, 'gone'), path.join(root, 'gone')), [])
})

const status = (s: Partial<Status>) => s as Status

test('links: live is linked and ready; down is a dropped link or a peer not linked', () => {
  const s = status({
    links: [
      { node: 'n1', direction: 'out', live: true, ready: true, since: 0 },
      { node: 'n2', direction: 'in', live: true, ready: false, since: 0 },
      { url: 'ws://192.0.2.3:3021', direction: 'out', live: false, ready: false, since: 0 },
    ],
    dials: [{ url: 'ws://192.0.2.4:3021' }] as Status['dials'],
  })
  assert.deepEqual(linksOf(s), { live: ['n1'], down: ['ws://192.0.2.3:3021', 'ws://192.0.2.4:3021'] })
  assert.deepEqual(linksOf(undefined), { live: [], down: [] })
})

const healthy = (): Health => ({
  since: NOW - 86_400_000,
  install: { commit: 'abc1234 a change', branch: 'staging', upstream: 'mirror/staging' },
  daemon: { running: true, connects: true },
  journal: { ok: true, summary: { exits: [], restarts: [], lockErrors: 0 } },
  logs: [{ file: '/x/sync.log', lockErrors: 0 }],
  links: { live: ['n1'], down: [] },
})

test('the verdict is ok only with nothing to look at, and names each reason', () => {
  const out = renderHealth(healthy())
  assert.equal(out.at(-1), 'health: ok')
  assert.ok(out.includes('branch:  staging, tracking mirror/staging'))

  const h = healthy()
  h.daemon.running = false
  h.journal = { ok: true, summary: { exits: ['t1'], restarts: ['t2', 't3'], lockErrors: 1 } }
  h.logs = [{ file: '/x/a.log', lockErrors: 2 }, { file: '/x/b.log', lockErrors: 1, note: 'last 5 MB only' }]
  h.links.down = ['n9']
  assert.deepEqual(reasons(h), ['daemon not running', '1 exit(s)', '2 restart(s)', '1 lock error(s) in the journal', '3 lock error(s) in logs', '1 link(s) down'])
  assert.match(renderHealth(h).at(-1)!, /^health: attention \(daemon not running, .*1 link\(s\) down\)$/)
  assert.ok(renderHealth(h).includes('  1 lock error(s)  /x/b.log  (last 5 MB only)'))
})

test('an unavailable journal is said, never fatal; a local-only node expects no daemon', () => {
  const h = healthy()
  h.journal = { ok: false, why: 'no cortex-mesh.service unit' }
  h.daemon = { running: false, connects: false }
  const out = renderHealth(h)
  assert.ok(out.includes('journal: unavailable (no cortex-mesh.service unit)'))
  assert.ok(out.includes('daemon:  not running (local-only: none expected)'))
  assert.equal(out.at(-1), 'health: ok')
})
