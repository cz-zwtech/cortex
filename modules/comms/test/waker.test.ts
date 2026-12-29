/**
 * The background listener (waker.ts, `cortex-role wake-wait`): wakes on the next message with exit 2,
 * one per member, a quiet end on a stop or a stand-down, a "still listening" wake before the hook's
 * deadline; and once it is installed, no session is told to arm a watcher Monitor or noted for a lapse.
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

import { takeReminders } from '../../../core/pendingReminders.js'
import { isolatedEnv } from '../../../test/isolatedEnv.js'
import { Comms } from '../server/comms.js'
import { handle, handleStop, listenInstruction } from '../server/hooks.js'
import { LocalIdentity } from '../server/identity.js'
import { MemoryTransport } from '../server/transport.js'
import { LISTENER_TEXT, listenerInstalled, QUIET, runWaker, takeListenerSlot, WAKE, WAKE_NOTE, type WakeItem } from '../server/waker.js'
import { recordPrompt, recordWatch, watchStatus } from '../server/watchState.js'

const REPO = path.resolve(import.meta.dirname, '..', '..', '..')
const TSX = path.join(REPO, 'node_modules', '.bin', 'tsx')
const ROLE = path.join(REPO, 'bin', 'cortex-role.ts')
const dirs: string[] = []
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })))
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'comms-waker-'))
  dirs.push(d)
  return d
}

/** A clock the waker's sleep advances, so a week-long wait runs in no time. */
const clock = (start = 1_000_000) => {
  let t = start
  return { now: () => t, sleep: async (ms: number) => void (t += ms) }
}

test('a message wakes: exit 2, the message lines on stderr, marked seen, the slot freed', async () => {
  const dir = tmp()
  const c = clock()
  let polls = 0
  const seen: string[] = []
  const inbox = async (): Promise<WakeItem[]> => (++polls < 3 ? [] : [{ id: 'm1', line: '[comms] pm: hello' }])
  const r = await runWaker({ dir, member: 'crew1', inbox, markSeen: (ids) => seen.push(...ids), deadlineAt: c.now() + 3600_000, ...c, pid: 4242 })
  assert.deepEqual(r, { code: WAKE, stderr: `${WAKE_NOTE} New messages:\n[comms] pm: hello` }, 'a wake says first that it is a delivery, not an error')
  assert.deepEqual(seen, ['m1'])
  assert.equal(takeListenerSlot(dir, 'crew1', 99, () => true), true, 'the slot was freed')
})

test('one listener per member: a second start while the first lives exits quietly; a dead holder is replaced', async () => {
  const dir = tmp()
  assert.equal(takeListenerSlot(dir, 'crew1', 1001, () => true), true)
  const r = await runWaker({ dir, member: 'crew1', inbox: async () => [], markSeen: () => {}, deadlineAt: 0, pid: 1002, alive: () => true })
  assert.deepEqual(r, { code: QUIET, stderr: '' })
  assert.equal(takeListenerSlot(dir, 'crew1', 1003, () => false), true, 'a holder that died is replaced')
})

test('after a reboot: a slot whose pid is now some other live process, but stale, is taken', () => {
  const dir = tmp()
  const t0 = 5_000_000
  assert.equal(takeListenerSlot(dir, 'crew1', 77, () => true, t0), true)
  assert.equal(takeListenerSlot(dir, 'crew1', 78, () => true, t0 + 30_000), false, 'fresh: still held')
  assert.equal(takeListenerSlot(dir, 'crew1', 78, () => true, t0 + 61_000), true, 'stale: taken though pid 77 lives')
})

test('a waiting listener keeps its slot fresh with each beat, so a later start stays out', async () => {
  const dir = tmp()
  const c = clock()
  let polls = 0
  let blocked: boolean | undefined
  await runWaker({
    dir,
    member: 'crew1',
    pid: 501,
    alive: () => true,
    inbox: async () => {
      // About 5 minutes in, well past the slot's first stamp: a second start must still be refused.
      if (++polls === 100) blocked = !takeListenerSlot(dir, 'crew1', 502, () => true, c.now())
      return polls > 100 ? [{ id: 'x', line: 'x' }] : []
    },
    markSeen: () => {},
    deadlineAt: c.now() + 3600_000,
    ...c,
  })
  assert.equal(blocked, true)
})

test('two starts at the same moment: exactly one takes the slot', () => {
  const dir = tmp()
  const wins = [11, 12, 13].map((pid) => takeListenerSlot(dir, 'crew1', pid, () => true, 9_000_000)).filter(Boolean)
  assert.equal(wins.length, 1)
})

test('before the hook deadline it wakes once with "still listening", so the next Stop re-arms it', async () => {
  const dir = tmp()
  const c = clock()
  const r = await runWaker({ dir, member: 'crew1', inbox: async () => [], markSeen: () => {}, deadlineAt: c.now() + 7 * 24 * 3600_000, ...c })
  assert.equal(r.code, WAKE)
  assert.match(r.stderr, /still listening as crew1/)
  assert.ok(r.stderr.startsWith(WAKE_NOTE))
})

test('while waiting the member shows as listening; a stop ends it quietly with a signal end', async () => {
  const dir = tmp()
  let liveSeen = false
  let n = 0
  const r = await runWaker({
    dir,
    member: 'crew1',
    inbox: async () => {
      liveSeen ||= watchStatus(dir, 'crew1').kind === 'live'
      return []
    },
    markSeen: () => {},
    deadlineAt: Date.now() + 3600_000,
    stopped: () => ++n > 5,
    now: Date.now,
    sleep: async () => {},
  })
  assert.ok(liveSeen)
  assert.deepEqual(r, { code: QUIET, stderr: '' })
  const s = watchStatus(dir, 'crew1')
  assert.equal(s.kind, 'lapsed')
  assert.equal(s.kind === 'lapsed' && s.endedBy, 'signal')
})

test('a bus error does not end the wait', async () => {
  const dir = tmp()
  const c = clock()
  let polls = 0
  const r = await runWaker({
    dir,
    member: 'crew1',
    inbox: async () => {
      if (++polls < 3) throw new Error('bus down')
      return [{ id: 'm2', line: 'later' }]
    },
    markSeen: () => {},
    deadlineAt: c.now() + 3600_000,
    ...c,
  })
  assert.deepEqual(r, { code: WAKE, stderr: `${WAKE_NOTE} New messages:\nlater` })
})

const withListener = () => {
  const { env, root } = isolatedEnv()
  dirs.push(root)
  fs.writeFileSync(
    path.join(env.CLAUDE_CONFIG_DIR!, 'settings.json'),
    JSON.stringify({ hooks: { Stop: [{ matcher: '*', hooks: [{ type: 'command', command: 'x wake-wait', asyncRewake: true, _marker: 'cortex:managed' }] }] } }),
  )
  return env
}

test('installed listener: nothing says to arm a Monitor, and a down watcher is never noted at Stop', async () => {
  const env = withListener()
  assert.equal(listenerInstalled(env), true)
  assert.equal(listenerInstalled(isolatedEnv().env), false)
  assert.doesNotMatch(listenInstruction('cli', env), /Monitor/)

  const dir = tmp()
  const local = new LocalIdentity(dir)
  const comms = new Comms(new MemoryTransport(), local)
  await comms.join('crew', { create: true, as: 'crew1' })
  local.bindSession('s1', 'crew1')
  const ctx = { name: 'comms', dir, dataDir: dir, log: () => {} } as never
  const now = Date.now()
  recordWatch(dir, { member: 'crew1', pid: 1, startedAt: now - 60_000, beatAt: now - 20_000, endedAt: now - 20_000, endedBy: 'window' })
  recordPrompt(dir, 'crew1', now - 10_000)
  assert.equal(await handleStop({ session_id: 's1' }, ctx, () => ({ local, comms }), env, 0), undefined)
  assert.deepEqual(takeReminders(dir, 's1'), [], 'no re-arm note')

  const start = (await handle({ session_id: 's1', session_title: 'crew1' }, ctx, 'SessionStart', () => ({ local, comms }), { ...env, CKN_MEMBER: 'crew1' })) as { additionalContext: string }
  assert.ok(start.additionalContext.includes(LISTENER_TEXT))
  assert.doesNotMatch(start.additionalContext, /start a Monitor/)
  const prompt = (await handle({ session_id: 's1', session_title: 'crew1' }, ctx, 'UserPromptSubmit', () => ({ local, comms }), { ...env, CKN_MEMBER: 'crew1' })) as
    | { additionalContext?: string }
    | undefined
  assert.doesNotMatch(prompt?.additionalContext ?? '', /watcher|Monitor/)
})

test('wake-wait end to end: a message sent from another session wakes the listener with exit 2', async () => {
  const { env, root } = isolatedEnv({ CKN_COMMS_TRANSPORT: 'mesh' })
  dirs.push(root)
  const envFor = (sid: string) => ({ ...env, CLAUDE_CODE_SESSION_ID: sid, CKN_STATE_DIR: path.join(root, sid), CKN_MESH_DIR: path.join(root, 'mesh'), CKN_MACHINE: 'one-node' })
  const run = (sid: string, ...args: string[]) => spawnSync(TSX, [ROLE, ...args], { env: envFor(sid), encoding: 'utf-8' })
  assert.equal(run('s1', 'join', 'crew', '--as', 'crew1', '--create').status, 0)
  assert.equal(run('s2', 'join', 'boss', '--as', 'boss1', '--create').status, 0)

  // Not a member: a quiet exit at once.
  const stranger = spawnSync(TSX, [ROLE, 'wake-wait'], { env: { ...envFor('s9'), CLAUDE_CODE_SESSION_ID: '' }, input: JSON.stringify({ session_id: 's9' }), encoding: 'utf-8' })
  assert.equal(stranger.status, 0, stranger.stderr)

  // The hook's stdin names the session; the environment does not have to.
  const child = spawn(TSX, [ROLE, 'wake-wait'], { env: { ...envFor('s1'), CLAUDE_CODE_SESSION_ID: '' }, stdio: ['pipe', 'ignore', 'pipe'] })
  child.stdin.end(JSON.stringify({ session_id: 's1', hook_event_name: 'Stop' }))
  let stderr = ''
  child.stderr.on('data', (b) => (stderr += b))
  const exited = new Promise<number | null>((r) => child.on('exit', r))
  const commsDir = path.join(root, 's1', 'data', 'comms')
  for (const until = Date.now() + 20_000; watchStatus(commsDir, 'crew1').kind !== 'live' && Date.now() < until; ) await new Promise((r) => setTimeout(r, 100))
  assert.equal(run('s2', 'send', 'crew1', 'wake up please').status, 0)
  assert.equal(await exited, 2, stderr)
  assert.match(stderr, /wake up please/)
  assert.ok(stderr.startsWith(WAKE_NOTE), 'the real command leads with the note too')

  // Deadline: the "still listening" wake.
  const late = spawnSync(TSX, [ROLE, 'wake-wait'], { env: { ...envFor('s1'), CKN_WAKE_WINDOW_MS: '300' }, input: '{"session_id":"s1"}', encoding: 'utf-8', timeout: 30_000 })
  assert.equal(late.status, 2)
  assert.match(late.stderr, /still listening as crew1/)

  // This session stood down: quiet. A later session listens again.
  assert.equal(run('s1', 'standdown').status, 0)
  const quiet = spawnSync(TSX, [ROLE, 'wake-wait'], { env: envFor('s1'), input: '{"session_id":"s1"}', encoding: 'utf-8', timeout: 30_000 })
  assert.equal(quiet.status, 0, quiet.stderr)
})

test('a Monitor watcher still running at the switch says not to re-arm when its window ends', () => {
  const env = withListener()
  const w = spawnSync(TSX, [ROLE, 'watch', '--as', 'crew1'], { env: { ...env, CKN_WATCH_WINDOW_MS: '300' }, encoding: 'utf-8', timeout: 30_000 })
  assert.match(w.stdout, /watch window ended; do not re-arm: the listener hook now wakes this session/)
})

test('wake-wait never exits with anything but 0 or 2: a setup failure is logged and quiet', () => {
  const { env, root } = isolatedEnv()
  dirs.push(root)
  const blocker = path.join(root, 'not-a-dir')
  fs.writeFileSync(blocker, '')
  const r = spawnSync(TSX, [ROLE, 'wake-wait', '--as', 'crew1'], { env: { ...env, CKN_STATE_DIR: path.join(blocker, 'state') }, input: '{}', encoding: 'utf-8', timeout: 30_000 })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stderr, '')
})

test('a partial env (a hook\'s or a test\'s) is read over the process env, never instead of it', () => {
  const env = withListener()
  const before = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = env.CLAUDE_CONFIG_DIR
  try {
    // Before 10 Dec this read the real ~/.claude, so the suite failed on any machine with the listener installed.
    assert.equal(listenerInstalled({ CKN_MEMBER: 'crew1' }), true)
  } finally {
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = before
  }
  assert.equal(listenerInstalled({ CKN_MEMBER: 'crew1' }), false, 'the sandbox has none')
})
