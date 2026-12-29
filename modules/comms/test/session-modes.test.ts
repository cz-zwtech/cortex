/** Session settings (mode, context, orchestrator): defaults, the launcher's variables, the CLI, and the ready-compact hold. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { handle } from '../server/hooks.js'
import { DEFAULT_SETTINGS, HOLD_MS, readHold, readSettings, recordHold } from '../server/sessionMode.js'
import { isolatedEnv } from '../../../test/isolatedEnv.js'
import { ctx, rig } from './modesRig.js'

const REPO = path.resolve(import.meta.dirname, '..', '..', '..')
const TSX = path.join(REPO, 'node_modules', '.bin', 'tsx')
const ROLE = path.join(REPO, 'bin', 'cortex-role.ts')

type Out = { additionalContext?: string } | undefined

const start = (r: Awaited<ReturnType<typeof rig>>, env: NodeJS.ProcessEnv = {}, source = 'startup') =>
  handle({ session_id: 's1', session_title: 'crew1', source }, ctx(r.dir), 'SessionStart', r.open, env, r.source) as Promise<Out>
const prompt = (r: Awaited<ReturnType<typeof rig>>) =>
  handle({ session_id: 's1', session_title: 'crew1' }, ctx(r.dir), 'UserPromptSubmit', r.open, {}, r.source) as Promise<Out>

test('defaults: no variables and no settings is interactive, keep, no orchestrator, and SessionStart says what it always did', async () => {
  const r = await rig()
  await r.pm.send('pm1', 'crew', 'work item')
  const [item] = await r.comms.inbox('crew1')
  r.comms.markSeen('crew1', [item!.id])
  await r.comms.claim('crew1', item!.id)

  const out = await start(r)
  assert.deepEqual(readSettings(r.dir, 'crew1'), DEFAULT_SETTINGS)
  const blocks = out!.additionalContext!.split('\n\n')
  assert.equal(blocks[0], 'Cortex comms: you are crew1 (crew).')
  assert.equal(blocks.length, 2, 'the name and the watch instruction, nothing more')
  assert.match(blocks[1]!, /^To receive messages as they arrive/)
  assert.deepEqual(r.calls, [], 'thread records are not read for a default session')
  assert.equal((await prompt(r))?.additionalContext, undefined, 'no hold note, nothing new')
})

test('the launcher variables are written for the member at startup; a compact inside the process does not re-apply them', async () => {
  const r = await rig()
  const out = await start(r, { CKN_MODE: 'agent', CKN_CONTEXT: 'fresh', CKN_ORCHESTRATOR: 'pm' })
  assert.deepEqual(readSettings(r.dir, 'crew1'), { mode: 'agent', context: 'fresh', orchestrator: 'pm' })
  assert.match(out!.additionalContext!, /Cortex session: mode agent, context fresh, orchestrator pm\. At a natural compact point, with no background subagent running, run .* ready-compact --no-background/)

  await start(r, { CKN_MODE: 'interactive' }, 'compact')
  assert.equal(readSettings(r.dir, 'crew1').mode, 'agent')
})

test('a mistyped launcher value is named and ignored', async () => {
  const r = await rig()
  const out = await start(r, { CKN_MODE: 'agnet' })
  assert.match(out!.additionalContext!, /Cortex session: ignored CKN_MODE: mode is interactive or agent, not "agnet"\./)
  assert.equal(readSettings(r.dir, 'crew1').mode, 'interactive')
})

test('an event during the hold gets the hold note; the hold clears on a compact', async () => {
  const r = await rig()
  await start(r, { CKN_MODE: 'agent', CKN_ORCHESTRATOR: 'pm' })
  recordHold(r.dir, 'crew1', { at: Date.now() - 60_000, orchestrator: 'pm' })
  await r.pm.send('pm1', 'crew1', 'are you there?')

  const out = (await prompt(r))!.additionalContext!
  assert.match(out, /pm\/pm1 \(id \S+\): are you there\?/)
  assert.match(out, /compact pending \(ready sent to pm at \d\d:\d\dZ\): answer any new event with one line, start no new work\./)

  await start(r, {}, 'compact')
  assert.equal(readHold(r.dir, 'crew1'), null)
  assert.doesNotMatch((await prompt(r))?.additionalContext ?? '', /compact pending/)
})

test('after 30 minutes the hold clears and the note says, once, to carry on', async () => {
  const r = await rig()
  await start(r, { CKN_MODE: 'agent', CKN_ORCHESTRATOR: 'pm' })
  recordHold(r.dir, 'crew1', { at: Date.now() - HOLD_MS - 1_000, orchestrator: 'pm' })
  assert.match((await prompt(r))!.additionalContext!, /no compact came within 30 minutes .*the hold is over\. Carry on, and run ready-compact again/)
  assert.equal(readHold(r.dir, 'crew1'), null)
  assert.equal((await prompt(r))?.additionalContext, undefined)
})

test('cortex-role session shows and changes the settings; set still declares metadata', () => {
  const { env } = isolatedEnv()
  const role = (...a: string[]) => spawnSync(TSX, [ROLE, ...a, '--as', 'crew1'], { env, encoding: 'utf-8' })
  assert.equal(role('session').stdout.trim(), 'crew1: mode interactive, context keep, orchestrator none')
  assert.equal(role('session', 'mode', 'agent').stdout.trim(), 'crew1: mode agent, context keep, orchestrator none')
  assert.equal(role('session', 'orchestrator', 'pm').stdout.trim(), 'crew1: mode agent, context keep, orchestrator pm')
  assert.equal(role('session', 'orchestrator', 'none').stdout.trim(), 'crew1: mode agent, context keep, orchestrator none')
  const bad = role('session', 'context', 'trim')
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /context is keep or fresh, not "trim"/)

  const ready = role('ready-compact', '--no-background')
  assert.equal(ready.status, 1)
  assert.match(ready.stderr, /no orchestrator to tell/)
  assert.match(role('set', 'about=tests').stdout, /metadata updated/)
  const rec = role('recycle', '--no-background')
  assert.equal(rec.status, 1)
  assert.match(rec.stderr, /recycle is for context fresh; crew1 keeps its context/)
})

test('cortex-role delete --archive and leave --archive say where the queue went and send no notice', () => {
  const { env, root } = isolatedEnv()
  const role = (as: string, ...a: string[]) => spawnSync(TSX, [ROLE, ...a, '--as', as], { env, encoding: 'utf-8' })
  role('boss1', 'join', 'boss', '--create')
  role('crew1', 'join', 'crew', '--create')
  role('boss1', 'send', 'crew', 'do it')
  const left = role('crew1', 'leave', 'crew', '--archive').stdout
  const file = /archived to (\S+), no notices sent/.exec(left)?.[1]
  assert.ok(file, left)
  assert.equal(path.dirname(file!), path.join(root, 'state', 'data', 'comms', 'archive'))
  assert.match(fs.readFileSync(file!, 'utf-8'), /"body": "do it"/)
  assert.match(role('boss1', 'inbox').stdout, /no new messages/)

  role('crew1', 'join', 'crew', '--create')
  role('boss1', 'send', 'crew', 'again')
  assert.match(role('boss1', 'delete', 'crew', '--archive').stdout, /^role crew deleted; 1 unhandled message\(s\) archived to \S+crew\.\S+\.json, no notices sent$/m)
  assert.match(role('crew1', 'leave', 'boss', '--keep', '--archive').stderr, /--archive does not apply/)
})
