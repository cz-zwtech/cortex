/**
 * scripts/recall-replay.ts against a temp state dir: it replays, hides prompt
 * text under --names-only, and leaves both databases byte for byte as they were.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { after, test } from 'node:test'

import Database from 'better-sqlite3'

import { isolatedEnv } from '../../../test/isolatedEnv.js'
import { ContextStore } from '../server/context/store.js'
import { MemoryStore, hashContent } from '../server/store.js'
import type { Memory } from '../server/types.js'

const REPO = path.resolve(import.meta.dirname, '..', '..', '..')
const dirs: string[] = []
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })))

const fingerprint = (file: string) => {
  const st = fs.statSync(file)
  return { size: st.size, mtime: st.mtimeMs, sha: createHash('sha256').update(fs.readFileSync(file)).digest('hex') }
}

test('recall-replay reads both stores and changes neither', () => {
  const { env, root } = isolatedEnv()
  dirs.push(root)
  const state = env.CKN_STATE_DIR!
  const memDir = path.join(state, 'data', 'memory')
  fs.mkdirSync(memDir, { recursive: true })

  const graphFile = path.join(state, 'cortex.sqlite')
  const db = new Database(graphFile)
  MemoryStore.applySchema(db)
  const store = new MemoryStore(db)
  const now = Date.now()
  store.upsert({
    id: 'm1', source: '/mem/m1.md', name: 'zorbex-deploy', description: 'how to deploy zorbex', content: 'run the zorbex release script then check health',
    shape: 'reference', authorship: 'authored', scope: 'user', pinned: false, protected: false, machine: 'node-a',
    authoredAt: now, outcome: '', outcomeText: '', contentHash: hashContent('zorbex-deploy', 'how to deploy zorbex', 'run the zorbex release script then check health'),
  } as Omit<Memory, 'ingestedAt'>)
  db.close()

  const contextFile = path.join(memDir, 'context.sqlite')
  const ctx = new ContextStore(contextFile)
  ctx.apply('node-a', 's1', { key: 'k1', uuid: 'u1', speaker: 'user', at: now, text: 'how do I deploy zorbex to the release host' })
  ctx.apply('node-a', 's1', { key: 'k2', uuid: 'u2', speaker: 'user', at: now + 1, text: '[Request interrupted by user]' })
  ctx.apply('node-a', 's1', { key: 'k3', uuid: 'u3', speaker: 'assistant', at: now + 2, text: 'not a prompt' })
  ctx.close()

  const before = [fingerprint(graphFile), fingerprint(contextFile)]
  const r = spawnSync(path.join(REPO, 'node_modules', '.bin', 'tsx'), [path.join(REPO, 'scripts', 'recall-replay.ts'), '--names-only'], { env, encoding: 'utf-8' })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /recall replay: 1 user prompts/)
  assert.match(r.stdout, /filtered: 1 "\[Request interrupted" markers/)
  assert.match(r.stdout, /OLD\s+kept 1/)
  assert.doesNotMatch(r.stdout, /release host/, '--names-only never prints prompt text')
  assert.deepEqual([fingerprint(graphFile), fingerprint(contextFile)], before)
  assert.ok(!fs.existsSync(path.join(memDir, 'recall.jsonl')), 'no recall log')
})
