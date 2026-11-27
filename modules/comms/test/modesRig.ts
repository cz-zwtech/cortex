/** Shared rig for the session-mode tests: one node, a crew member and its pm, thread records stubbed. */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after } from 'node:test'

import { Comms } from '../server/comms.js'
import { LocalIdentity } from '../server/identity.js'
import { MemoryTransport } from '../server/transport.js'
import type { Thread } from '../server/readiness.js'
import { recordPrompt } from '../server/watchState.js'

const dirs: string[] = []
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })))
export const tmp = (prefix = 'comms-modes-') => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  dirs.push(d)
  return d
}

export const ctx = (dir: string) => ({ name: 'comms', dir, dataDir: dir, log: () => {} }) as never

export const rig = async () => {
  const dir = tmp()
  const t = new MemoryTransport()
  const local = new LocalIdentity(dir)
  const comms = new Comms(t, local, { settleMs: 0, sleep: async () => {} })
  const pm = new Comms(t, new LocalIdentity(tmp()), { settleMs: 0, sleep: async () => {} })
  await pm.join('pm', { create: true, as: 'pm1' })
  await comms.join('crew', { create: true, as: 'crew1' })
  await comms.beat('crew1')
  await pm.beat('pm1')
  local.bindSession('s1', 'crew1')
  let threads: Thread[] = []
  const calls: string[] = []
  const source = async (member: string) => {
    calls.push(member)
    return threads
  }
  return {
    dir, t, local, comms, pm, calls, source,
    open: () => ({ local, comms }),
    setThreads: (x: Thread[]) => void (threads = x),
    prompt: (at = Date.now() - 60_000) => recordPrompt(dir, 'crew1', at),
  }
}

/** A thread that passes every check: next_step written now. */
export const fresh = (name: string, extra: Partial<Thread> = {}): Thread => ({
  name, status: 'in-progress', next_step: 'carry on', next_step_at: Date.now(), owner: 'crew1', pinned: false, deliverables: [], ...extra,
})

/** A git repo whose one commit is on its upstream (a bare repo beside it). */
export const cleanRepo = () => {
  const root = tmp('comms-repo-')
  const run = (cwd: string, ...args: string[]) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf-8' })
    if (r.status !== 0) throw new Error(r.stderr)
  }
  const origin = path.join(root, 'origin.git')
  const work = path.join(root, 'work')
  fs.mkdirSync(work)
  run(root, 'init', '--bare', origin)
  run(work, 'init')
  fs.writeFileSync(path.join(work, 'a.txt'), 'one\n')
  run(work, 'add', 'a.txt')
  run(work, 'commit', '-m', 'one')
  run(work, 'remote', 'add', 'origin', origin)
  run(work, 'push', '-u', 'origin', 'main')
  return { work, run: (...args: string[]) => run(work, ...args) }
}
