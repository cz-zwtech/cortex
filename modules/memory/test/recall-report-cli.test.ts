/**
 * `cortex-memory recall-report` end to end, in an isolated state dir: the flags,
 * and that the verb writes nothing, not even a database or a data dir.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { after, test } from 'node:test'

import { isolatedEnv } from '../../../test/isolatedEnv.js'

const REPO = path.resolve(import.meta.dirname, '..', '..', '..')
const dirs: string[] = []
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })))

const run = (env: NodeJS.ProcessEnv, ...args: string[]) =>
  spawnSync(path.join(REPO, 'node_modules', '.bin', 'tsx'), [path.join(REPO, 'bin', 'cortex-memory.ts'), ...args], { env, encoding: 'utf-8' })

const listing = (dir: string) => (fs.existsSync(dir) ? (fs.readdirSync(dir, { recursive: true }) as string[]).sort() : [])

test('recall-report on an empty state prints zeros and writes nothing', () => {
  const { env, root } = isolatedEnv({ CKN_MODULES_DIR: path.join(REPO, 'modules') })
  dirs.push(root)
  const state = env.CKN_STATE_DIR!
  const before = listing(state)

  const r = run(env, 'recall-report')
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /prompt\s+shown 0\s+used 0\s+0\.0%/)
  assert.match(r.stdout, /LOWER BOUND/)
  assert.deepEqual(listing(state), before)

  const json = run(env, 'recall-report', '--json', '--since', '2026-01-01T00:00:00Z', '--top', '3')
  assert.equal(json.status, 0, json.stderr)
  const parsed = JSON.parse(json.stdout) as { since: number; overall: { shown: number }; note: string }
  assert.equal(parsed.since, Date.parse('2026-01-01T00:00:00Z'))
  assert.equal(parsed.overall.shown, 0)
  assert.match(parsed.note, /LOWER BOUND/)
})

test('recall-report counts a logged prompt showing, and refuses a bad --since or --top', () => {
  const { env, root } = isolatedEnv({ CKN_MODULES_DIR: path.join(REPO, 'modules') })
  dirs.push(root)
  const dataDir = path.join(env.CKN_STATE_DIR!, 'data', 'memory')
  fs.mkdirSync(dataDir, { recursive: true })
  const row = { at: Date.now() - 1000, session: 's1', event: 'prompt', via: 'lexical', terms: 1, expanded: 0, hits: [], shown: ['m1', 'm2'], trimmed: [], suppressed: [], belowMinSim: 0, droppedForSize: 0, droppedByFloor: 0, constraints: [] }
  fs.writeFileSync(path.join(dataDir, 'recall.jsonl'), `${JSON.stringify(row)}\n`)
  const log = fs.readFileSync(path.join(dataDir, 'recall.jsonl'))

  const r = run(env, 'recall-report', '--since', '1d')
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /prompt\s+shown 2\s+used 0\s+0\.0%/)
  assert.match(r.stdout, /no memory database/)
  assert.deepEqual(fs.readFileSync(path.join(dataDir, 'recall.jsonl')), log)

  const bad = run(env, 'recall-report', '--since', 'soon')
  assert.notEqual(bad.status, 0)
  assert.match(bad.stderr, /--since takes 7d, 12h or an ISO time/)
  const badTop = run(env, 'recall-report', '--top', '0')
  assert.notEqual(badTop.status, 0)
})
