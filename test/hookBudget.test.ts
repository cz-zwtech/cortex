/**
 * The hook's memory and time budget, held: each event run warm as its own process through the prebuilt
 * launcher on a synthetic state of 2,000 and 5,000 memories, and ten PreToolUse at once under a 3 GB
 * limit. On 19 Dec 2026 hooks took 1 to 3 s and over 500 MB each, and bursts of them ran containers
 * out of memory. Slow, so run only with CKN_BUDGET_TESTS=1 (npm run test:budget).
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, before, describe, test } from 'node:test'

import Database from 'better-sqlite3'

import { buildPrebuilt } from '../core/build.js'
import { MemoryStore } from '../modules/memory/server/store.js'
import { isolatedEnv } from './isolatedEnv.js'
import { generateState, MACHINE } from './hookBudget/state.js'

const REPO = path.resolve(import.meta.dirname, '..')
const PRELOAD = path.join(import.meta.dirname, 'hookBudget', 'maxrss.mjs')
const BURST = path.join(import.meta.dirname, 'hookBudget', 'burst.mjs')
const skip = process.env.CKN_BUDGET_TESTS === '1' ? false : 'slow: runs only with CKN_BUDGET_TESTS=1 (npm run test:budget)'

/** How much more the full boot check must cost than a warm PreToolUse for the state to count as heavy. */
const CONTROL_RATIO = 1.6

const BUDGET = {
  PreToolUse: { mb: 150, ms: 1_500 },
  PostToolUse: { mb: 150, ms: 1_500 },
  UserPromptSubmit: { mb: 200, ms: 2_500 },
} as const
type Event = keyof typeof BUDGET

const dirs: string[] = []
const measured: string[] = []
after(() => {
  dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true }))
  if (measured.length) console.log(['hook budget, warm runs:', ...measured].join('\n  '))
})

const copyCheckout = (): string => {
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-budget-'))
  dirs.push(copy)
  for (const part of ['bin', 'core', 'modules', 'package.json']) {
    fs.cpSync(path.join(REPO, part), path.join(copy, part), { recursive: true, filter: (src) => !src.includes(`${path.sep}node_modules`) })
  }
  fs.symlinkSync(fs.realpathSync(path.join(REPO, 'node_modules')), path.join(copy, 'node_modules'))
  return copy
}

type Run = { status: number | null; signal: string | null; stdout: string; ms: number; peakMb: number }

const decision = (stdout: string) =>
  stdout.trim() ? (JSON.parse(stdout) as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision : undefined

/** An isolated state of `memories` memories, booted once by a session start, and a way to run hooks on it. */
const rig = (checkout: string, memories: number) => {
  const iso = isolatedEnv({
    CKN_MODULES_DIR: path.join(checkout, 'modules'),
    CKN_MACHINE: MACHINE,
    CLAUDE_CODE_ENTRYPOINT: 'cli',
    NODE_OPTIONS: `--import=${pathToFileURL(PRELOAD).href}`,
  })
  dirs.push(iso.root)
  const stateDir = iso.env.CKN_STATE_DIR!
  fs.mkdirSync(stateDir, { recursive: true })
  const cwd = path.join(iso.root, 'project')
  fs.mkdirSync(cwd)
  const { probe } = generateState({ stateDir, memoryDir: iso.env.CKN_MEMORY_DIRS!, cwd }, { memories, notes: 300 })
  const command = ['node', path.join(checkout, 'bin', 'cortex-hook.mjs')]
  const rssFile = path.join(iso.root, 'maxrss')

  const hook = (event: string, payload: object): Run => {
    fs.rmSync(rssFile, { force: true })
    const started = performance.now()
    const r = spawnSync(command[0]!, [...command.slice(1), event], {
      input: JSON.stringify({ session_id: 's1', hook_event_name: event, cwd, ...payload }),
      env: { ...iso.env, CKN_MAXRSS_FILE: rssFile },
      encoding: 'utf-8',
    })
    const ms = performance.now() - started
    return { status: r.status, signal: r.signal, stdout: r.stdout, ms, peakMb: Number(fs.readFileSync(rssFile, 'utf-8')) / 1024 }
  }
  const lastRunner = () => {
    const lines = fs.readFileSync(path.join(stateDir, 'hook-trace.ndjson'), 'utf-8').trim().split('\n')
    return (JSON.parse(lines.at(-1)!) as { runner?: string }).runner
  }
  return { iso, cwd, probe, command, hook, lastRunner, journalDir: path.join(stateDir, 'data', 'memory', 'journal') }
}

const journalRecords = (dir: string) =>
  fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.ndjson'))
    .reduce((n, f) => n + fs.readFileSync(path.join(dir, f), 'utf-8').split('\n').filter(Boolean).length, 0)

const ARTIFACT = { tool_name: 'Artifact', tool_input: { title: 'x' } }
const BASH = { tool_name: 'Bash', tool_input: { command: 'git status' } }

describe('hook budget', { skip }, () => {
  let checkout: string
  before(async () => {
    checkout = copyCheckout()
    await buildPrebuilt(checkout)
  })

  for (const memories of [2_000, 5_000]) {
    describe(`${memories} memories`, () => {
      let r: ReturnType<typeof rig>
      let warmPreToolUseMb = 0
      before(() => {
        r = rig(checkout, memories)
        assert.equal(r.hook('SessionStart', { source: 'startup' }).status, 0)
      })

      const payloads = (): Record<Event, object> => ({
        PreToolUse: BASH,
        PostToolUse: { ...BASH, tool_response: { stdout: 'On branch main\nnothing to commit', stderr: '', interrupted: false } },
        UserPromptSubmit: { prompt: `where did we leave this: ${r.probe}?` },
      })

      for (const event of Object.keys(BUDGET) as Event[]) {
        test(`${event} stays within ${BUDGET[event].mb} MB and ${BUDGET[event].ms} ms, warm`, () => {
          const payload = payloads()[event]
          assert.equal(r.hook(event, payload).status, 0)
          const run = r.hook(event, payload)
          measured.push(`${memories} memories ${event}: ${run.peakMb.toFixed(0)} MB, ${run.ms.toFixed(0)} ms`)
          if (event === 'PreToolUse') warmPreToolUseMb = run.peakMb
          assert.equal(run.status, 0)
          assert.equal(r.lastRunner(), 'prebuilt')
          assert.ok(run.peakMb < BUDGET[event].mb, `peak ${run.peakMb.toFixed(0)} MB`)
          assert.ok(run.ms < BUDGET[event].ms, `${run.ms.toFixed(0)} ms`)
        })
      }

      test('an Artifact call is still denied, within the PreToolUse budget', () => {
        r.hook('PreToolUse', ARTIFACT)
        const run = r.hook('PreToolUse', ARTIFACT)
        measured.push(`${memories} memories PreToolUse (Artifact deny): ${run.peakMb.toFixed(0)} MB, ${run.ms.toFixed(0)} ms`)
        assert.equal(decision(run.stdout), 'deny')
        assert.ok(run.peakMb < BUDGET.PreToolUse.mb, `peak ${run.peakMb.toFixed(0)} MB`)
        assert.ok(run.ms < BUDGET.PreToolUse.ms, `${run.ms.toFixed(0)} ms`)
      })

      if (memories === 5_000) {
        test('the state is heavy enough that the old per-call boot check breaks the PreToolUse budget', () => {
          const db = new Database(path.join(r.iso.env.CKN_STATE_DIR!, 'cortex.sqlite'))
          new MemoryStore(db).setReconciledJournalStamp('stale')
          db.close()
          const run = r.hook('PreToolUse', BASH)
          measured.push(`${memories} memories PreToolUse with the full boot check (${journalRecords(r.journalDir)} journal records): ${run.peakMb.toFixed(0)} MB, ${run.ms.toFixed(0)} ms`)
          // Relative, not the 150 MB bar: a lighter machine or a later saving in the boot path must not
          // read as a state too light to matter.
          assert.ok(warmPreToolUseMb > 0, 'the warm PreToolUse test did not run first')
          assert.ok(
            run.peakMb >= CONTROL_RATIO * warmPreToolUseMb,
            `full check ${run.peakMb.toFixed(0)} MB against warm ${warmPreToolUseMb.toFixed(0)} MB: the synthetic state no longer exercises the boot check`,
          )
        })

        const scoped = !skip && spawnSync('systemd-run', ['--user', '--scope', '-q', '-p', 'MemoryMax=100M', 'true']).status === 0
        test('ten PreToolUse at once under a 3 GB limit all exit, and every Artifact call is denied', { skip: scoped ? false : 'systemd-run --user --scope is not available here' }, () => {
          const work = path.join(r.iso.root, 'burst')
          fs.mkdirSync(work)
          const jobs = Array.from({ length: 10 }, (_, i) => ({
            command: [...r.command, 'PreToolUse'],
            payload: { session_id: `s${i}`, hook_event_name: 'PreToolUse', cwd: r.cwd, ...(i % 2 ? BASH : ARTIFACT) },
            env: { CKN_MAXRSS_FILE: path.join(work, `maxrss-${i}`) },
          }))
          fs.writeFileSync(path.join(work, 'jobs.json'), JSON.stringify(jobs))
          const resultsFile = path.join(work, 'results.json')
          const started = performance.now()
          const scope = spawnSync('systemd-run', ['--user', '--scope', '-q', '-p', 'MemoryMax=3G', '--', process.execPath, BURST, path.join(work, 'jobs.json'), resultsFile], { env: r.iso.env, encoding: 'utf-8' })
          const ms = performance.now() - started
          assert.equal(scope.status, 0, scope.stderr)
          const { results, scope: memory } = JSON.parse(fs.readFileSync(resultsFile, 'utf-8')) as {
            results: { code: number | null; signal: string | null; stdout: string; ms: number; peakMb: number | null }[]
            scope: { peakMb: number; oomKills: number } | null
          }
          const peaks = results.map((x) => x.peakMb?.toFixed(0) ?? '?').join(', ')
          measured.push(
            `10 at once, ${memories} memories: ${ms.toFixed(0)} ms in all, slowest ${Math.max(...results.map((x) => x.ms))} ms, peaks ${peaks} MB` +
              (memory ? `, scope peak ${memory.peakMb.toFixed(0)} MB, OOM kills ${memory.oomKills}` : ', scope figures not readable'),
          )
          results.forEach((x, i) => {
            assert.equal(x.signal, null, `hook ${i} was killed by ${x.signal}`)
            assert.equal(x.code, 0, `hook ${i} exited ${x.code}`)
            assert.equal(decision(x.stdout), i % 2 ? undefined : 'deny', `hook ${i}`)
          })
          if (memory) assert.equal(memory.oomKills, 0)
        })
      }
    })
  }
})
