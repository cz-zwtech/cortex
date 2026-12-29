#!/usr/bin/env tsx
/**
 * cortex-role: roles and role-addressed messages from a terminal or a session.
 *
 *   whoami                              my member name, roles, metadata, waiting count
 *   join <role> [--create] [--as <name>] [--meta k=v,k=v]
 *   leave <role> [--keep | --archive]
 *   create <role> | delete <role> [--archive]
 *                          --archive (delete, and leave or move when it empties the role): the role's
 *                          unhandled messages go to a file in the comms data dir's archive/, no notices
 *   list | show <role>
 *   set k=v [k=v ...]                   declare my metadata (never a permission)
 *   send <to> <text...> [--notify] [--queue-anyway] [--body-file <path> | -] [--file <path>]...
 *                          --file sends a file or folder with the message (repeatable); it lands in the
 *                          receiving mailbox's inbox folder, on this node or another
 *   reply <msg-id> <text...> [--body-file <path> | -]
 *   ack <msg-id>                        record a message as answered and send nothing (a note that needs no reply)
 *   close-return <domain>:<role>        an external role may no longer reply to my role (until I write to it again)
 *   inbox [--all]
 *   claim <msg-id> | check <msg-id> | done <msg-id>
 *   move <from> <to> [--create] [--keep | --archive] change role, keep the name; an emptied role is deleted unless --keep
 *   watch                               one line per new message, for a Monitor
 *   wake-wait                           the background listener hook (asyncRewake): exits 2 on the next message
 *   standdown                           record a deliberate watcher stop (before exit), then stop the Monitor
 *   who [words...]                      no words: everyone on the bus; words: who should handle them
 *   who --mesh [--live] [--json]        every role on every node, with its address; --live: reachable with a live member
 *   debug [on|off]                      verbose output: delivery status, liveness, recipients, claims
 *   session [mode interactive|agent | context keep|fresh | orchestrator <role>|none]
 *                                       how this member's session runs (no args: show)
 *   ready-compact --no-background       agent mode: if nothing would be lost, tell the orchestrator this
 *                                       session is ready to compact, then hold new work until it lands
 *   recycle --no-background [--reason <text>]
 *                                       context fresh: if nothing would be lost, end this claude process so
 *                                       the launcher starts a fresh one
 *                          --no-background asserts no background subagent is running: the CLI cannot see them
 *                          for both: write every open thread's next step as your last action, then run it;
 *                          a thread carrying a claim names the claim id in next_step or links
 *
 * Normal output is the message and its sender. --verbose or CKN_COMMS_VERBOSE=1
 * turns on the detail for one command or one environment.
 *
 * WHO AM I. `--as <name>` wins. Otherwise the session this runs inside is
 * resolved through the adapter's id-to-name cache, using the
 * CLAUDE_CODE_SESSION_ID that Claude Code sets in Bash-tool subprocesses. That
 * cache is the only place a harness session id is used, and only to answer
 * "which member is running me".
 *
 * BODIES. `--body-file` or `-` (stdin) never pass through a shell, which is the
 * fix for V1's BUS-11: text with backticks or dollar signs arrives intact.
 */

import fs from 'node:fs'
import path from 'node:path'

import { dataRoot, meshDir } from '../core/paths.js'
import { machineId } from '../core/machineId.js'
import { MeshLog } from '../modules/comms/server/mesh/log.js'
import { connects } from '../modules/comms/server/mesh/connect.js'
import { isRunning } from '../modules/comms/server/mesh/control.js'
import { daemonCheck, recentLogNote, type DaemonWatch } from '../modules/comms/server/mesh/daemonWatch.js'
import { meshView } from '../modules/comms/server/mesh/view.js'
import { localRoles } from '../modules/comms/server/meshBridge.js'
import { heldOutbound, rolelessHoldNote } from '../modules/comms/server/mesh/router.js'
import { meshRoleLine, meshRoles } from '../modules/comms/server/meshWho.js'
import type { RoleEnd } from '../modules/comms/server/comms.js'
import { metaFor, openComms } from '../modules/comms/server/session.js'
import type { Metadata } from '../modules/comms/server/types.js'
import {
  clearStandDown,
  standDown,
  STAND_DOWN_MS,
  recordStandDown,
  recordWatch,
  takeReminder,
  watchStatus,
  WATCH_BEAT_MS,
  type WatchState,
} from '../modules/comms/server/watchState.js'
import { listenInstruction } from '../modules/comms/server/hooks.js'
import { listenerInstalled } from '../modules/comms/server/waker.js'
import { cliPath } from '../modules/comms/server/session.js'
import { isVerbose, setVerbose } from '../modules/comms/server/verbose.js'
import { clipBody, messageLine, messageTag } from '../modules/comms/server/session.js'
import { presence, resolve } from '../modules/comms/server/directory.js'
import { exitOnHelp } from '../core/help.js'
import { readSettings, setSetting, settingsLine, holdNote } from '../modules/comms/server/sessionMode.js'
import { readyCompact, readyEnv, recycle, sigterm, threadsFromCli } from '../modules/comms/server/readiness.js'
import { runWaker } from '../modules/comms/server/waker.js'
import { WAKE_HOOK_TIMEOUT_S } from '../core/harness.js'

// send and reply carry message text: only the arguments before it can ask for help.
exitOnHelp(
  `usage: cortex-role <command>
  whoami | who [words...] | who --mesh [--live] [--json] | list | show <role> | inbox [--all] | watch | standdown
  join <role> [--create] [--as <name>] [--meta k=v,k=v] | leave <role> [--keep | --archive]
  move <from> <to> [--create] [--keep | --archive] | create <role> | delete <role> [--archive] | set k=v [k=v ...]
  send <to> <text...> [--notify] [--queue-anyway] [--body-file <path> | -] [--file <path>]...
  reply <msg-id> <text...> [--body-file <path> | -] | ack <msg-id> | close-return <domain>:<role>
  claim <msg-id> | check <msg-id> | done <msg-id> | debug [on|off]
  session [mode interactive|agent | context keep|fresh | orchestrator <role>|none]
  ready-compact --no-background | recycle --no-background [--reason <text>]
  (see the header of bin/cortex-role.ts)`,
  ['send', 'reply'].includes(process.argv[2] ?? '') ? process.argv.slice(2, 4) : process.argv.slice(2),
)

const args = process.argv.slice(2)

/**
 * wake-wait runs as an asyncRewake hook: exit 2 wakes the session, and anything but 0 or 2 may surface
 * as a hook error (review, 10 Dec 2026). Every failure, from setup on, is logged and ends with exit 0.
 */
const hookQuiet = args[0] === 'wake-wait'
const quietFail = (err: unknown): never => {
  try {
    const f = path.join(dataRoot(), 'comms', 'wake-wait.log')
    fs.mkdirSync(path.dirname(f), { recursive: true })
    fs.appendFileSync(f, `${new Date().toISOString()} ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`)
  } catch {
    /* nowhere to log: still a quiet end */
  }
  process.exit(0)
}
if (hookQuiet) {
  process.on('uncaughtException', quietFail)
  process.on('unhandledRejection', quietFail)
}
const flag = (name: string) => {
  const i = args.indexOf(name)
  if (i < 0) return undefined
  const v = args[i + 1]
  args.splice(i, 2)
  return v
}
const bool = (name: string) => {
  const i = args.indexOf(name)
  if (i < 0) return false
  args.splice(i, 1)
  return true
}
const die = (msg: string, code = 1): never => {
  if (hookQuiet) quietFail(new Error(msg))
  console.error(`cortex-role: ${msg}`)
  process.exit(code)
}

const parseMeta = (pairs: string[]): Metadata => {
  const meta: Metadata = {}
  for (const pair of pairs.flatMap((p) => p.split(','))) {
    const eq = pair.indexOf('=')
    if (eq <= 0) die(`bad metadata "${pair}": expected key=value`)
    meta[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim()
  }
  return meta
}

/** Every value of a repeatable flag. */
const flags = (name: string): string[] => {
  const out: string[] = []
  for (let v = flag(name); v !== undefined; v = flag(name)) out.push(v)
  return out
}

const files = flags('--file')
const asName = flag('--as')
const bodyFile = flag('--body-file')
const metaFlag = flag('--meta')
const notify = bool('--notify')
const verbose = bool('--verbose') || isVerbose(path.join(dataRoot(), 'comms'))
const queueAnyway = bool('--queue-anyway')
const create = bool('--create')
const all = bool('--all')
const keep = bool('--keep')
const archive = bool('--archive')
const force = bool('--force')
const mesh = bool('--mesh')
const liveOnly = bool('--live')
const json = bool('--json')
const noBackground = bool('--no-background')
const reason = flag('--reason')
const [cmd = 'whoami', ...rest] = args

const { local, comms } = openComms(path.join(dataRoot(), 'comms'))
const sessionId = process.env.CLAUDE_CODE_SESSION_ID

const me = (): string => {
  const name = asName ?? local.sessionMember(sessionId)
  if (!name) die('this session is not a member of any role. Join one: cortex-role join <role> [--create]')
  return name!
}

const readBody = (from: string[]): string => {
  if (bodyFile === '-' || (from.length === 1 && from[0] === '-')) return fs.readFileSync(0, 'utf-8')
  if (bodyFile) return fs.readFileSync(bodyFile, 'utf-8')
  const text = from.join(' ').trim()
  if (!text) die('empty message body')
  return text
}

/**
 * What a sender needs back. Normally just the id; a queue with nobody live and
 * every failure are always shown, because they change what the sender does.
 */
/** What leaving did to the role: an emptied role is deleted unless --keep. */
/** The daemon log's last line, which says why a daemon that died stopped. */

/** Where --archive writes a deleted role's unhandled messages. */
const archiveDir = () => path.join(dataRoot(), 'comms', 'archive')

const handledNote = (r: RoleEnd): string =>
  r.archived
    ? `${r.archived.count} unhandled message(s) archived to ${r.archived.file}, no notices sent`
    : `${r.returned} unhandled message(s) returned to their senders`

const endNote = (role: string, r: { deleted: boolean } & RoleEnd): string =>
  r.deleted
    ? `; ${role} had no members left and was deleted${r.returned || r.archived ? `, ${handledNote(r)}` : ''}${rolelessNote()}`
    : ''

/** The last role here just went: say what that holds back, rather than let it wait unseen. */
const rolelessNote = (): string => {
  const log = new MeshLog(meshDir(), machineId())
  try {
    if (localRoles(log)().length) return ''
    const held = heldOutbound(log)
    return held ? `. This node has no role now, so ${rolelessHoldNote(held)}` : ''
  } finally {
    log.close()
  }
}

/**
 * Joining mid-session (join, rename, move) must say how to listen in the same
 * turn: the next prompt usually brings a task, and a session acts on that first
 * (laptop step 6, session 2). Counts as that session's reminder.
 */
const armHint = (name: string) => {
  const dir = path.join(dataRoot(), 'comms')
  const st = watchStatus(dir, name)
  if (st.kind === 'live') return
  takeReminder(dir, name, sessionId, st)
  console.log(listenerInstalled() ? listenInstruction(cliPath()) : `Do this now: ${listenInstruction(cliPath())}`)
}

/** A role that does not exist is created by join, rename and move. Say which, so a typo shows. */
const roleExists = async (role: string) => (await comms.roles()).some((r) => r.role === role)
const joinedLine = (role: string, name: string, existed: boolean) =>
  existed ? `joined role ${role} as ${name}` : `created role ${role} (it did not exist) and joined as ${name}`

const sentLine = (r: { ok: true; id: string; outcome: string } | { ok: false; outcome: string }): string => {
  if (!r.ok) return r.outcome
  if (verbose) return `sent ${r.id}: ${r.outcome}`
  return /^queued|gone/.test(r.outcome) ? `sent ${r.id}: ${r.outcome}` : `sent ${r.id}`
}

const fmtTime = (t: number) => (t ? new Date(t).toISOString().replace('T', ' ').slice(0, 19) : 'never')

try {
  switch (cmd) {
    case 'whoami': {
      const name = asName ?? local.sessionMember(sessionId)
      if (!name) {
        console.log('This session is not a member of any role.')
        console.log('Join one with: cortex-role join <role>   (add --create for a new role)')
        break
      }
      const { reg } = await comms.state()
      const m = reg.members.get(name)
      const waiting = await comms.inbox(name)
      console.log(`member:  ${name}`)
      console.log(`roles:   ${[...(m?.roles ?? [])].sort().join(', ') || '(none)'}`)
      console.log(`meta:    ${Object.entries(m?.meta ?? {}).map(([k, v]) => `${k}=${v}`).join(' ') || '(none)'}`)
      console.log(`waiting: ${waiting.length} message(s)${waiting.length ? ' (cortex-role inbox)' : ''}`)
      // Return paths are the gateway's; it publishes them with each external domain it serves.
      const mine = new Set(m?.roles ?? [])
      const paths = (comms.meshView()?.external ?? []).flatMap((e) => e.paths.filter((p) => mine.has(p.role)).map((p) => ({ ...p, domain: e.domain })))
      if (paths.length) {
        console.log('return paths (an external role that may reply to your role; close with cortex-role close-return <domain>:<role>):')
        for (const p of paths) console.log(`  ${p.domain}:${p.from} -> ${p.role}`)
      }
      break
    }
    case 'join': {
      const role = rest[0] ?? die('usage: join <role> [--create] [--as <name>]')
      const existed = await roleExists(role)
      const name = await comms.join(role, {
        as: asName,
        create: true,
        meta: { ...metaFor({ cwd: process.cwd() }), ...(metaFlag ? parseMeta([metaFlag]) : {}) },
      })
      local.bindSession(sessionId, name)
      console.log(joinedLine(role, name, existed))
      if (sessionId) console.log(`this session's title becomes ${name} at your next prompt, so the name survives resume`)
      armHint(name)
      break
    }
    case 'leave': {
      const role = rest[0] ?? die('usage: leave <role> [--keep | --archive]')
      if (keep && archive) die('leave: --keep keeps the role and its queue, so --archive does not apply')
      const r = await comms.leaveRole(role, me(), { keep, ...(archive ? { archiveDir: archiveDir() } : {}) })
      console.log(`left role ${role}${endNote(role, r)}`)
      break
    }
    case 'move': {
      const [from, to] = rest
      if (!from || !to) die('usage: move <from-role> <to-role> [--create] [--keep | --archive]')
      if (keep && archive) die('move: --keep keeps the role and its queue, so --archive does not apply')
      const name = me()
      const existed = await roleExists(to!)
      const r = await comms.move(name, from!, to!, { create: true, keep, ...(archive ? { archiveDir: archiveDir() } : {}) })
      console.log(`${name} moved from ${from} to ${to}${existed ? '' : ` (created role ${to}: it did not exist)`}${endNote(from!, r)}`)
      armHint(name)
      if (r.claimsLeft.length) {
        console.log(`you still own ${r.claimsLeft.length} item(s) claimed in ${from} (${r.claimsLeft.join(', ')}); they stay yours by name`)
      }
      break
    }
    case 'create': {
      const role = rest[0] ?? die('usage: create <role>')
      await comms.createRole(role, asName ?? local.sessionMember(sessionId) ?? 'cli')
      console.log(`role ${role} exists`)
      break
    }
    case 'delete': {
      const role = rest[0] ?? die('usage: delete <role> [--archive]')
      const r = await comms.deleteRole(role, asName ?? local.sessionMember(sessionId) ?? 'cli', archive ? { archiveDir: archiveDir() } : {})
      console.log(`role ${role} deleted; ${handledNote(r)}`)
      break
    }
    case 'list': {
      const roles = await comms.roles()
      if (!roles.length) console.log('(no roles)')
      for (const r of roles) console.log(`${r.role.padEnd(24)} ${r.live}/${r.members} live`)
      break
    }
    case 'show': {
      const role = rest[0] ?? die('usage: show <role>')
      const m = await comms.manifest(role)
      if (!m) die(`no such role: ${role}`)
      console.log(`role ${m!.role}  epoch ${m!.epoch}  retention ${m!.retention}  queue ${m!.queueDepth}${m!.oldestUnclaimed ? ` (oldest ${m!.oldestUnclaimed})` : ''}`)
      for (const x of m!.members) {
        const meta = Object.entries(x.meta).filter(([k]) => k !== 'cwd').map(([k, v]) => `${k}=${v}`).join(' ')
        console.log(`  ${presence(x).padEnd(7)} ${x.name.padEnd(20)} last seen ${fmtTime(x.lastSeen)}  ${meta}${x.claims.length ? `  claims ${x.claims.join(',')}` : ''}`)
      }
      break
    }
    case 'set': {
      if (!rest.length) die('usage: set key=value [key=value ...]')
      await comms.set(me(), parseMeta(rest))
      console.log('metadata updated (declared only; it never grants a permission)')
      break
    }
    case 'send': {
      const to = rest[0] ?? die('usage: send <to> <text...>')
      const r = await comms.send(me(), to, readBody(rest.slice(1)), { notify, queueAnyway, ...(files.length ? { files } : {}) })
      console.log(sentLine(r))
      if (!r.ok) process.exit(1)
      break
    }
    case 'reply': {
      const id = rest[0] ?? die('usage: reply <msg-id> <text...>')
      const r = await comms.reply(me(), id, readBody(rest.slice(1)))
      console.log(sentLine(r))
      if (!r.ok) process.exit(1)
      break
    }
    case 'ack': {
      const id = rest[0] ?? die('usage: ack <msg-id>')
      if (!(await comms.ack(me(), id))) die(`no message ${id} in your mailboxes`)
      console.log(`acked ${id}: recorded as answered; nothing was sent`)
      break
    }
    case 'close-return': {
      const target = rest[0] ?? die('usage: close-return <domain>:<role>')
      const r = await comms.closeReturn(me(), target)
      console.log(sentLine(r))
      if (!r.ok) process.exit(1)
      break
    }
    case 'inbox': {
      const name = me()
      const items = await comms.inbox(name, { includeSeen: all })
      if (!items.length) console.log('(no new messages)')
      for (const i of items) {
        if (!verbose) {
          console.log(`${i.from}${messageTag(i)} (id ${i.id}):\n  ${i.body.replace(/\n/g, '\n  ')}`)
          continue
        }
        const tag = i.service ? `service: ${i.service}` : i.notify ? 'notify' : i.ownership ? (i.ownership.state === 'unclaimed' ? 'work, unclaimed' : `work, ${i.ownership.state} by ${i.ownership.owner}`) : 'direct'
        console.log(`[${i.id}] ${fmtTime(i.stamp)} ${i.from} -> ${i.to} (${tag})\n  ${i.body.replace(/\n/g, '\n  ')}`)
      }
      comms.markSeen(name, items.map((i) => i.id))
      break
    }
    case 'claim': {
      const id = rest[0] ?? die('usage: claim <msg-id>')
      const r = await comms.claim(me(), id)
      if (r.won) console.log(`WON ${id}: it is yours${r.waited ? '' : ' (only live member, no wait)'}. Run cortex-role check ${id} before any irreversible step.`)
      else console.log(`LOST ${id}: ${r.owner || 'nobody'} owns it. Stand down.`)
      if (!r.won) process.exit(3)
      break
    }
    case 'done': {
      const id = rest[0] ?? die('usage: done <msg-id>')
      await comms.done(me(), id!)
      console.log(`done ${id}: it is no longer your claim`)
      break
    }
    case 'check': {
      const id = rest[0] ?? die('usage: check <msg-id>')
      const ok = await comms.check(me(), id)
      console.log(ok ? `still yours: ${id}` : `NOT yours: ${id}. Stop before any irreversible step.`)
      if (!ok) process.exit(3)
      break
    }
    case 'who': {
      if (mesh) {
        // Every role on every node this one knows, from its announcements; --live: reachable, with a live member.
        if (!fs.existsSync(path.join(meshDir(), 'mesh.sqlite'))) die('no mesh on this machine: who --mesh needs the mesh module')
        const log = new MeshLog(meshDir(), machineId())
        const rows = meshRoles(meshView(meshDir(), machineId()), localRoles(log)(), { live: liveOnly })
        log.close()
        if (json) console.log(JSON.stringify(rows))
        else if (!rows.length) console.log(liveOnly ? '(no role on the mesh has a live member)' : '(no roles on the mesh)')
        else for (const r of rows) console.log(meshRoleLine(r))
        break
      }
      // No words: the directory. Words: who should handle them.
      const entries = await comms.directory()
      const ago = (t: number) => (t ? `${Math.max(0, Math.round((Date.now() - t) / 60_000))}m ago` : 'never')
      if (!rest.length) {
        if (!entries.length) console.log('(no one on the bus yet)')
        for (const e of entries) {
          const about = e.meta.about ? `  ${e.meta.about}` : ''
          console.log(`${presence(e).padEnd(7)} ${e.member.padEnd(22)} ${e.roles.join(',').padEnd(18)} ${String(e.meta.machine ?? '').padEnd(18)} ${ago(e.lastSeen)}${about}`)
        }
        break
      }
      const { verdict, candidates } = resolve(rest.join(' '), entries)
      const line = (c: (typeof candidates)[number], i: number) =>
        `  ${i + 1}. ${c.address}  (${presence(c.entry)}${c.entry.meta.machine ? `, ${c.entry.meta.machine}` : ''})  ${c.reasons.join('; ')}`
      if (verdict === 'clear') {
        console.log(`clear: ${candidates[0]!.address}`)
        console.log(line(candidates[0]!, 0))
        console.log(`send with: /cortex-role send ${candidates[0]!.address} "<message>"   (or to the role ${candidates[0]!.entry.roles[0]} for any of its members)`)
      } else if (verdict === 'ask') {
        console.log('ask the user: no single clear owner. Show these and confirm before sending anything:')
        candidates.forEach((c, i) => console.log(line(c, i)))
      } else {
        console.log('no one on the bus matches. Ask the user who should handle it, or create a role for it.')
      }
      break
    }
    case 'debug': {
      const dir = path.join(dataRoot(), 'comms')
      const want = rest[0]
      if (want === 'on' || want === 'off') setVerbose(dir, want === 'on')
      console.log(`comms output: ${isVerbose(dir) ? 'verbose (delivery status, liveness, recipients, claim detail)' : 'normal'}`)
      break
    }
    case 'standdown': {
      // A Bash subprocess cannot stop the session's Monitor, so this records the choice and the session stops it.
      const name = me()
      recordStandDown(path.join(dataRoot(), 'comms'), { member: name, ...(sessionId ? { sessionId } : {}), at: Date.now() })
      console.log(listenerInstalled() ? "stood down; this session's listener goes quiet (stop a watcher Monitor too, if one runs)" : 'stood down; stop your watcher Monitor now (TaskStop)')
      break
    }
    case 'session': {
      const name = me()
      const dir = path.join(dataRoot(), 'comms')
      if (rest.length && rest.length !== 2) die('usage: session [mode interactive|agent | context keep|fresh | orchestrator <role>|none]')
      const r = rest.length ? setSetting(dir, name, rest[0]!, rest[1]!) : readSettings(dir, name)
      if ('error' in r) die(r.error)
      else console.log(`${name}: ${settingsLine(r)}`)
      break
    }
    case 'ready-compact':
    case 'recycle': {
      const name = me()
      const deps = {
        comms,
        local,
        dir: path.join(dataRoot(), 'comms'),
        member: name,
        threads: threadsFromCli(),
        cwd: process.cwd(),
        noBackground,
      }
      const r = cmd === 'ready-compact'
        ? await readyCompact({ ...deps, where: readyEnv() })
        : await recycle({ ...deps, reason: reason ?? 'completion boundary', ...(sessionId ? { sessionId } : {}), terminator: sigterm })
      for (const l of r.lines) (r.ok ? console.log : console.error)(l)
      if (!r.ok) process.exit(1)
      break
    }
    case 'watch': {
      const name = me()
      // Under the Monitor's 30-minute cap, so the window, not the cap's kill, is the routine end.
      const deadline = Date.now() + (Number(process.env.CKN_WATCH_WINDOW_MS) || 29 * 60_000)
      let lastBeat = 0
      // Liveness for the hooks, keyed by member: they remind only when this
      // has actually stopped, and know a lapse from never having started.
      const commsDir = path.join(dataRoot(), 'comms')
      const state: WatchState = { member: name, pid: process.pid, startedAt: Date.now(), beatAt: Date.now() }
      recordWatch(commsDir, state)
      clearStandDown(commsDir, name)
      const end = (endedBy: WatchState['endedBy']) => recordWatch(commsDir, { ...state, beatAt: Date.now(), endedAt: Date.now(), endedBy })
      for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
        process.on(sig, () => {
          end('signal')
          process.exit(0)
        })
      }
      let lastWatchBeat = Date.now()
      // A connected node whose daemon is down hears nothing from other nodes: say so, once per change,
      // rather than look idle (17 Nov: a powered-on machine's daemon stayed down for hours unseen).
      // First check after about 15 s: a session arms its watcher seconds after the hook spawned the daemon.
      // Down is said only after a second failed check (daemonWatch.ts): one check can land in a restart gap.
      let nextDaemonCheck = Date.now() + 15_000
      let daemon: DaemonWatch = { down: false }
      for (;;) {
        if (Date.now() >= nextDaemonCheck) {
          const r = daemonCheck(daemon, connects(meshDir()) && !isRunning(meshDir()), Date.now())
          daemon = r.next
          nextDaemonCheck = Date.now() + (r.recheckInMs ?? 60_000)
          if (r.say === 'down')
            console.log(`[comms] mesh daemon not running: messages from other nodes are not arriving. Run cortex-mesh start and report it${recentLogNote(meshDir())}`)
          if (r.say === 'up') console.log('[comms] mesh daemon running again: messages from other nodes arrive')
        }
        if (Date.now() - lastWatchBeat >= WATCH_BEAT_MS) {
          recordWatch(commsDir, { ...state, beatAt: Date.now() })
          lastWatchBeat = Date.now()
        }
        if (Date.now() - lastBeat > 60_000) {
          await comms.beat(name).catch(() => undefined)
          lastBeat = Date.now()
        }
        try {
          const items = await comms.inbox(name)
          for (const i of items) {
            console.log(
              verbose
                ? `[comms] (id ${i.id}) ${i.from} -> ${i.to}${i.service ? ` [service: ${i.service}]` : i.notify ? ' [notify]' : ''}: ${clipBody(i.body)}`
                : `[comms] ${messageLine(i).slice(2)}`,
            )
          }
          comms.markSeen(name, items.map((i) => i.id))
          const hold = items.length ? holdNote(commsDir, name) : undefined
          if (hold) console.log(`[comms] ${hold.replace(/^Cortex comms: /, '')}`)
        } catch (err) {
          // The bus being down is not a reason to exit: wait and retry. Exiting
          // here is how a V1 session went deaf without noticing (BUS-08).
          console.error(`cortex-role watch: ${err instanceof Error ? err.message : String(err)}; retrying`)
        }
        if (Date.now() > deadline) {
          end('window')
          console.log(
            listenerInstalled()
              ? '[comms] watch window ended; do not re-arm: the listener hook now wakes this session on each message'
              : '[comms] watch window ended; re-arm now: watchers stay on while paused or idle',
          )
          break
        }
        await new Promise((r) => setTimeout(r, 3_000))
      }
      break
    }
    case 'wake-wait': {
      // Run by Claude Code as an asyncRewake hook (core/harness.ts wakeCommand), never by hand.
      // Every way out other than a message or the deadline is exit 0: a quiet end, never an error line.
      let hookSession: string | undefined
      try {
        if (!process.stdin.isTTY) hookSession = (JSON.parse(fs.readFileSync(0, 'utf-8')) as { session_id?: string }).session_id
      } catch {
        /* no hook input: fall back to the environment */
      }
      const sid = hookSession ?? sessionId
      const name = asName ?? (sid ? local.sessionMember(sid) : undefined)
      if (!name) process.exit(0)
      const commsDir = path.join(dataRoot(), 'comms')
      // A stand-down is this session going quiet on purpose before it exits; a later session listens again.
      // One without a session id holds for its ten minutes only, or it would silence every later session.
      const stoodDown = () => {
        const sd = standDown(commsDir, name!)
        return !!sd && (sd.sessionId ? sd.sessionId === sid : Date.now() - sd.at < STAND_DOWN_MS)
      }
      if (stoodDown()) process.exit(0)
      if (standDown(commsDir, name!)) clearStandDown(commsDir, name!)
      let stop = false
      for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(sig, () => (stop = true))
      const r = await runWaker({
        dir: commsDir,
        member: name!,
        inbox: async () =>
          (await comms.inbox(name!)).map((i) => ({ id: i.id, line: `[comms] ${messageLine(i).slice(2)}` })),
        markSeen: (ids) => comms.markSeen(name!, ids),
        beat: () => comms.beat(name!),
        deadlineAt: Date.now() + (Number(process.env.CKN_WAKE_WINDOW_MS) || (WAKE_HOOK_TIMEOUT_S - 3600) * 1000),
        stopped: () => stop || stoodDown(),
      })
      if (r.stderr) process.stderr.write(`${r.stderr}\n`)
      process.exit(r.code)
    }
    default:
      die(`unknown command "${cmd}". See the header of bin/cortex-role.ts`, 2)
  }
} catch (err) {
  const msg = err instanceof Error ? err.message : String(err)
  die(msg)
}
