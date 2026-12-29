/**
 * bin/cortex-session.sh, run for real with stub `claude` and `bash` on PATH.
 * Each stub appends one line to a log, so a test reads the sequence of starts.
 */

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { promisify } from 'node:util'

const run = promisify(execFile)
const SCRIPT = path.resolve(import.meta.dirname, '..', 'bin', 'cortex-session.sh')

const dirs: string[] = []
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })))

type Rig = { home: string; work: string; log: string; flag: string; env: Record<string, string> }

type RigOptions = { recycle?: number; member?: string; state?: string }

/** `recycle`: how many times the stub claude leaves the recycle flag it was handed before exiting. */
const rig = ({ recycle = 0, member = 'tester1', state }: RigOptions = {}): Rig => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-session-'))
  dirs.push(root)
  const home = path.join(root, 'home')
  const work = path.join(root, 'work')
  const stubs = path.join(root, 'stubs')
  state ??= path.join(root, 'state')
  for (const d of [home, work, stubs]) fs.mkdirSync(d, { recursive: true })
  const log = path.join(root, 'log')
  const flag = path.join(state, 'ckn', `recycle.${member}`)
  const count = path.join(root, 'recycles')

  fs.writeFileSync(
    path.join(stubs, 'claude'),
    `#!/bin/sh
echo "claude mode=$CKN_MODE context=$CKN_CONTEXT orchestrator=\${CKN_ORCHESTRATOR-unset} args=$* argv=$(for a in "$@"; do printf '[%s]' "$a"; done) cwd=$(pwd) flag=$CKN_RECYCLE_FLAG" >> "${log}"
n=$(cat "${count}" 2>/dev/null || echo 0)
if [ "$n" -lt ${recycle} ]; then
  echo $((n + 1)) > "${count}"
  mkdir -p "$(dirname "$CKN_RECYCLE_FLAG")" && touch "$CKN_RECYCLE_FLAG"
fi
`,
    { mode: 0o755 },
  )
  fs.writeFileSync(path.join(stubs, 'bash'), `#!/bin/sh\necho "shell $*" >> "${log}"\n`, { mode: 0o755 })

  const env = {
    PATH: `${stubs}:${process.env.PATH}`,
    HOME: home,
    XDG_STATE_HOME: state,
    CKN_ROLE: 'tester',
    CKN_MEMBER: member,
  }
  return { home, work, log, flag, env }
}

const launch = (r: Rig, args: string[] = []) =>
  run('/bin/bash', [SCRIPT, ...args, r.work], { env: r.env, timeout: 20_000 })

const lines = (r: Rig) => fs.readFileSync(r.log, 'utf-8').trim().split('\n')

test('with a transcript for the dir, it resumes with --continue and then opens a login shell', async () => {
  const r = rig()
  const project = path.join(r.home, '.claude', 'projects', r.work.replace(/[/.]/g, '-'))
  fs.mkdirSync(project, { recursive: true })
  fs.writeFileSync(path.join(project, 'abc.jsonl'), '{}\n')
  await launch(r)
  const [claude = '', shell, ...rest] = lines(r)
  assert.match(claude, /args=--continue Resumed after a container restart\. You are the tester agent\./)
  assert.equal(shell, 'shell -l')
  assert.deepEqual(rest, [])
})

test('without a transcript, it starts fresh with the defaults exported and no orchestrator', async () => {
  const r = rig()
  await launch(r)
  const [claude = '', shell] = lines(r)
  assert.match(claude, /^claude mode=interactive context=keep orchestrator=unset args=You are the tester agent, running in your own Incus container\./)
  assert.equal(shell, 'shell -l')
})

test('the flags are exported as CKN_MODE, CKN_CONTEXT and CKN_ORCHESTRATOR', async () => {
  const r = rig()
  await launch(r, ['--mode', 'agent', '--context', 'fresh', '--orchestrator', 'pm'])
  assert.match(lines(r)[0] ?? '', /^claude mode=agent context=fresh orchestrator=pm /)
})

test('a bad flag value is refused before claude starts', async () => {
  const r = rig()
  await assert.rejects(launch(r, ['--mode', 'batch']), (err: { code: number; stderr: string }) => {
    assert.equal(err.code, 2)
    assert.match(err.stderr, /--mode must be interactive or agent/)
    return true
  })
  assert.equal(fs.existsSync(r.log), false)
})

test('the recycle flag causes exactly one fresh start, then the shell', async () => {
  const r = rig({ recycle: 1 })
  const project = path.join(r.home, '.claude', 'projects', r.work.replace(/[/.]/g, '-'))
  fs.mkdirSync(project, { recursive: true })
  fs.writeFileSync(path.join(project, 'abc.jsonl'), '{}\n')
  await launch(r)
  const [resumed = '', fresh = '', ...rest] = lines(r)
  assert.match(resumed, /args=--continue /)
  assert.match(fresh, /args=You are the tester agent, running/)
  assert.ok(!fresh.includes('--continue'))
  assert.deepEqual(rest, ['shell -l'])
  assert.equal(fs.existsSync(r.flag), false, 'the flag is consumed')
})

test('a second recycle within 60 s stops the loop with a message', async () => {
  const r = rig({ recycle: 5 })
  const { stderr } = await launch(r)
  const out = lines(r)
  assert.equal(out.filter((l) => l.startsWith('claude')).length, 2, out.join('\n'))
  assert.equal(out.at(-1), 'shell -l')
  assert.match(stderr, /recycle asked again within 60 s/)
})

test('a recycle flag left before launch is not taken as a request', async () => {
  const r = rig()
  fs.mkdirSync(path.dirname(r.flag), { recursive: true })
  fs.writeFileSync(r.flag, '')
  await launch(r)
  assert.equal(lines(r).filter((l) => l.startsWith('claude')).length, 1)
})

test('the recycle flag is per member: one session recycling does not restart another in the same container', async () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-session-state-'))
  dirs.push(state)
  const a = rig({ recycle: 1, member: 'crew1', state })
  const b = rig({ member: 'crew2', state })
  await Promise.all([launch(a), launch(b)])
  assert.equal(lines(a).filter((l) => l.startsWith('claude')).length, 2, 'crew1 recycled once')
  assert.equal(lines(b).filter((l) => l.startsWith('claude')).length, 1, 'crew2 was not restarted')
  assert.ok(lines(a)[0]!.endsWith(` flag=${a.flag}`), 'the launcher hands claude its own flag path')
  assert.ok(lines(b)[0]!.endsWith(` flag=${b.flag}`))
  assert.notEqual(a.flag, b.flag)
})

test('--prompt, --cwd and everything after -- reach claude, each argument intact', async () => {
  const r = rig({ recycle: 1 })
  const other = path.join(r.work, 'sub dir')
  fs.mkdirSync(other)
  await run('/bin/bash', [SCRIPT, '--prompt', 'do the thing', '--cwd', other, '--', '--model', 'opus', '--append-system-prompt', 'be brief'], { env: r.env, timeout: 20_000 })
  const [first = '', recycled = ''] = lines(r)
  assert.match(first, / argv=\[--model\]\[opus\]\[--append-system-prompt\]\[be brief\]\[do the thing\] cwd=/)
  assert.ok(first.includes(` cwd=${other} `), first)
  assert.match(recycled, / argv=\[--model\]\[opus\]\[--append-system-prompt\]\[be brief\]\[You are the tester agent, running/, 'a recycled start keeps the args and the standard prompt')
})

test('with a transcript, --continue comes first; an empty --prompt sends none', async () => {
  const r = rig()
  const project = path.join(r.home, '.claude', 'projects', r.work.replace(/[/.]/g, '-'))
  fs.mkdirSync(project, { recursive: true })
  fs.writeFileSync(path.join(project, 'abc.jsonl'), '{}\n')
  await run('/bin/bash', [SCRIPT, '--prompt', '', r.work, '--', '--verbose'], { env: r.env, timeout: 20_000 })
  assert.match(lines(r)[0]!, / argv=\[--continue\]\[--verbose\] cwd=/)
})

test('a second positional dir is refused, and --help names the new options', async () => {
  const r = rig()
  await assert.rejects(launch(r, [r.home]), (err: { code: number; stderr: string }) => {
    assert.equal(err.code, 2)
    assert.match(err.stderr, /one dir only .* claude arguments go after --/)
    return true
  })
  const { stdout } = await run('/bin/bash', [SCRIPT, '--help'], { env: r.env })
  for (const flag of ['--prompt <text>', '--cwd <dir>', '-- <claude args>']) assert.ok(stdout.includes(flag), flag)
})
