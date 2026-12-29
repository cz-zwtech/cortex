import path from 'node:path'

import type { ModuleCtx } from '../../../core/ctx.js'
import { SESSION_START_SHARE_BYTES, clipToBytes, type SubscriberResponse } from '../../../core/aggregate.js'
import { addReminder, dropReminder, takeReminderNote } from '../../../core/pendingReminders.js'
import { LISTENER_TEXT, listenerInstalled } from './waker.js'
import { cliPath, deliveryText, metaFor, notMemberText, openComms, resolveMember, type HookPayload } from './session.js'
import { completeHeld, heldRenames } from './renames.js'
import type { Comms } from './comms.js'
import type { LocalIdentity } from './identity.js'
import {
  isHeadless,
  lapseText,
  lastPromptAt,
  recordPrompt,
  STAND_DOWN_MS,
  standDown,
  stopShouldHold,
  takeReminder,
  takeStopBlock,
  watchStatus,
  type WatchStatus,
} from './watchState.js'
import { isVerbose } from './verbose.js'
import { carryover } from './carryover.js'
import { threadsFromIndex, type ThreadSource } from './readiness.js'
import { clearHold, holdNote, isDefault, readSettings, seedFromEnv, settingsLine, type SessionSettings } from './sessionMode.js'

/**
 * Shared body of the two hook handlers. Both events carry `session_title`, and
 * both can set it, so both resolve identity the same way; they differ only in
 * what they say.
 *
 * Fails open: if the bus is unreachable the session runs normally and the
 * reason goes to stderr through ctx.log. A messaging feature that can break a
 * coding session is worse than no messaging feature.
 */
export const handle = async (
  payload: unknown,
  ctx: ModuleCtx,
  event: 'SessionStart' | 'UserPromptSubmit',
  open: (dataDir: string) => { local: LocalIdentity; comms: Comms } = openComms,
  env: NodeJS.ProcessEnv = process.env,
  // Memory's data dir is the sibling of this module's: both sit under the one data root.
  threads: ThreadSource = threadsFromIndex(path.join(path.dirname(ctx.dataDir), 'memory')),
): Promise<SubscriberResponse> => {
  const p = (payload ?? {}) as HookPayload
  // Subagents and headless runs (claude -p, the SDK) cannot keep a watcher and
  // must not be told to: a one-turn judgement that reaches for Monitor fails.
  if (p.agent_id || isHeadless(env)) return undefined
  const { local, comms } = open(ctx.dataDir)

  try {
    const r = await resolveMember(p, local, comms, env)
    const pending = local.takePendingTitle(p.session_id)
    if (!r.member) {
      const response: Record<string, string> = {}
      if (event === 'SessionStart') response.additionalContext = notMemberText(cliPath(), r.joinError)
      if (pending) response.sessionTitle = pending
      return Object.keys(response).length ? (response as SubscriberResponse) : undefined
    }

    if (event === 'UserPromptSubmit') recordPrompt(ctx.dataDir, r.member)
    const done = await completeHeld(ctx.dataDir, local, comms, r.member, metaFor(p, env)).catch(() => undefined)
    if (done) r.member = local.sessionMember(p.session_id) ?? r.member
    // A held rename: the title is already the new name and the member keeps the old one until its
    // claims are released, so comms must not set the title back.
    const held = heldRenames(ctx.dataDir)[r.member]
    if (r.setTitle && held && held.to === p.session_title?.trim()) r.setTitle = undefined
    await comms.beat(r.member).catch(() => undefined)
    const items = await comms.inbox(r.member)
    comms.markSeen(r.member, items.slice(0, 10).map((i) => i.id))

    const lines: string[] = done ? [done] : []
    const verbose = isVerbose(ctx.dataDir, env)
    if (event === 'SessionStart') {
      const { reg } = await comms.state()
      const roles = [...(reg.members.get(r.member)?.roles ?? [])].sort()
      lines.push(
        verbose
          ? `Cortex comms: this session is member ${r.member} in role${roles.length === 1 ? '' : 's'} ${roles.join(', ') || '(none)'}.` +
              (r.note ? ` (${r.note})` : '') +
              ` Address others as role or role/member; see ${cliPath()} whoami.`
          : `Cortex comms: you are ${r.member} (${roles.join(', ') || 'no role'}).`,
      )
    } else if (r.note) {
      lines.push(`Cortex comms: ${r.note}; this session is ${r.member}.`)
    }
    // Message and claim text can run long; the other lines are short and always kept.
    const bulky = new Set<string>()
    if (items.length) {
      const delivered = deliveryText(r.member, items, cliPath(), verbose)
      lines.push(delivered)
      bulky.add(delivered)
    }
    if (event === 'SessionStart') {
      const session = await sessionLines(ctx.dataDir, local, comms, r.member, p, env, threads, new Set(items.map((i) => i.id)))
      lines.push(...session.lines)
      for (const c of session.carried) bulky.add(c)
    } else {
      const hold = holdNote(ctx.dataDir, r.member)
      if (hold) lines.push(hold)
    }
    // A watcher re-armed since the Stop that noted its lapse: the note no longer holds.
    if (event === 'UserPromptSubmit' && p.session_id && watchStatus(ctx.dataDir, r.member).kind === 'live') dropReminder(ctx.dataDir, p.session_id, WATCH_NOTE_KEY)
    const note = event === 'UserPromptSubmit' && p.session_id ? takeReminderNote(ctx.dataDir, p.session_id) : undefined
    if (note) lines.push(note)

    const watch = watchStatus(ctx.dataDir, r.member)
    if (listenerInstalled(env)) {
      if (event === 'SessionStart') lines.push(LISTENER_TEXT)
    } else if (event === 'SessionStart' && watch.kind !== 'live') {
      // Telling the session at start counts as its reminder, so the first
      // prompt does not repeat it; only a later lapse is mentioned again.
      takeReminder(ctx.dataDir, r.member, p.session_id, watch)
      const how = watch.kind === 'lapsed' ? `Cortex comms: ${lapseText(ctx.dataDir, r.member, watch)}. ` : ''
      lines.push(how + watchInstruction(cliPath()))
    } else if (event === 'UserPromptSubmit' && takeReminder(ctx.dataDir, r.member, p.session_id, watch)) {
      lines.push(
        watch.kind === 'lapsed'
          ? `Cortex comms: ${lapseText(ctx.dataDir, r.member, watch)}, so messages arrive only at prompts. ${watchInstruction(cliPath())}`
          : `Cortex comms: no watcher is running, so messages arrive only at prompts. ${watchInstruction(cliPath())}`,
      )
    }

    const response: Record<string, string> = {}
    if (lines.length) response.additionalContext = (event === 'SessionStart' ? fitShare(lines, bulky, SESSION_START_SHARE_BYTES.comms) : lines).join('\n\n')
    if (r.setTitle) response.sessionTitle = r.setTitle
    return Object.keys(response).length ? (response as SubscriberResponse) : undefined
  } catch (err) {
    ctx.log(`comms unavailable (${err instanceof Error ? err.message : String(err)}); session continues without it`)
    return undefined
  }
}

/**
 * The session settings at SessionStart. The launcher's variables apply when the process starts
 * (startup, resume), not on a compact or clear inside it, which also ends a ready-compact hold.
 * Default settings add nothing, so a session nobody configured reads as it always did.
 */
const sessionLines = async (
  dir: string,
  local: LocalIdentity,
  comms: Comms,
  member: string,
  p: HookPayload,
  env: NodeJS.ProcessEnv,
  threads: ThreadSource,
  delivered: Set<string>,
): Promise<{ lines: string[]; carried: string[] }> => {
  const inProcess = p.source === 'compact' || p.source === 'clear'
  if (inProcess) clearHold(dir, member)
  const { settings, errors } = inProcess ? { settings: readSettings(dir, member), errors: [] } : seedFromEnv(dir, member, env)
  const lines = errors.map((e) => `Cortex session: ignored ${e}.`)
  if (isDefault(settings)) return { lines, carried: [] }
  lines.push(`Cortex session: ${settingsLine(settings)}.${modeHint(settings)}`)
  if (!inProcess) {
    const hold = holdNote(dir, member)
    if (hold) lines.push(hold)
  }
  const carried = await carryover(comms, local, member, threads, delivered, cliPath())
  return { lines: [...lines, ...carried], carried }
}

const FIT_NOTE = '(cut to fit the session start; cortex-role inbox --all for the full text)'

/** `lines` within `share` bytes: the short lines whole, the bulky ones sharing what is left in order. */
export const fitShare = (lines: string[], bulky: Set<string>, share: number): string[] => {
  const bytes = (t: string) => Buffer.byteLength(t, 'utf-8') + 2
  let room = share - lines.filter((l) => !bulky.has(l)).reduce((n, l) => n + bytes(l), 0)
  return lines
    .map((l) => {
      if (!bulky.has(l)) return l
      const fitted = clipToBytes(l, Math.max(0, room - 2), FIT_NOTE)
      room -= fitted ? bytes(fitted) : 0
      return fitted
    })
    .filter(Boolean)
}

export const NEXT_STEP_HINT = "Write the next step of each thread you worked on this session as your last action, then run it; a thread carrying a claim names the claim id in next_step or links."

const modeHint = (s: SessionSettings): string => {
  const cli = cliPath()
  const hints: string[] = []
  if (s.mode === 'agent') hints.push(`at a natural compact point, with no background subagent running, run ${cli} ready-compact --no-background; the human compacts`)
  if (s.context === 'fresh') hints.push(`at a completion boundary, with no background subagent running, run ${cli} recycle --no-background for a fresh session`)
  if (!hints.length) return ''
  const text = hints.join('; ')
  return ` ${text[0]!.toUpperCase()}${text.slice(1)}. ${NEXT_STEP_HINT}`
}

/** The pending-reminder key for a watcher lapse noted at Stop. */
export const WATCH_NOTE_KEY = 'comms-watch'

/**
 * Stop: a comms member that ends a turn deaf after being told (19 Oct 2026: "pause means no new
 * work, never unreachable") gets the re-arm instruction again at its next prompt.
 *
 * The turn is NOT held open. Holding it was how this began (a session woken by its watcher's expiry
 * notice once left it off), but Claude Code shows every hold as "Stop hook reported a problem", and a
 * routine lapse overnight then read as a Cortex failure the next morning (9 Dec 2026, the maintainer: "We
 * cant announce v2 with these bugs"). So the note waits in the pending reminders, model-only context
 * at the next prompt, once per lapse, and is dropped if the watcher is live again by then. A
 * Monitor-ended notice or an incoming message is a prompt too, so an agent is told at its next event.
 * Which lapses are noted is stopShouldHold's rule. A recent `cortex-role standdown` means the stop
 * was chosen: nothing is noted.
 *
 * A Monitor started late in the turn may not have written its state yet, so a
 * watcher that is not live is given a short grace before the verdict.
 */
export const handleStop = async (
  payload: unknown,
  ctx: ModuleCtx,
  open: (dataDir: string) => { local: LocalIdentity; comms?: Comms } = openComms,
  env: NodeJS.ProcessEnv = process.env,
  // Under the dispatcher's per-module budget (1750 ms), or the hold is cut off and the turn ends anyway.
  graceMs = 1_000,
): Promise<SubscriberResponse> => {
  const p = (payload ?? {}) as HookPayload
  if (p.agent_id || isHeadless(env)) return undefined
  try {
    const { local, comms } = open(ctx.dataDir)
    const title = p.session_title?.trim()
    const member = title && local.member(title) ? title : local.sessionMember(p.session_id)
    if (!member || !local.member(member)) return undefined
    const sd = standDown(ctx.dataDir, member)
    if (sd && Date.now() - sd.at < STAND_DOWN_MS) return undefined
    // The listener hook re-arms itself at this very Stop: there is no lapse for the model to fix.
    if (listenerInstalled(env)) {
      if (comms && p.session_id) await noteAwaits(ctx.dataDir, p.session_id, local, comms, member)
      return undefined
    }

    const promptAt = lastPromptAt(ctx.dataDir, member)
    let watch: WatchStatus = watchStatus(ctx.dataDir, member)
    if (stopShouldHold(watch, promptAt)) {
      for (const until = Date.now() + graceMs; watch.kind !== 'live' && Date.now() < until; ) {
        await new Promise((r) => setTimeout(r, 250))
        watch = watchStatus(ctx.dataDir, member)
      }
    }
    if (p.session_id && stopShouldHold(watch, promptAt) && takeStopBlock(ctx.dataDir, member, p.session_id, watch)) {
      const since = watch.kind === 'lapsed' ? ` since ${new Date(watch.at).toISOString().slice(11, 16)}Z` : ''
      addReminder(
        ctx.dataDir,
        p.session_id,
        WATCH_NOTE_KEY,
        `Cortex comms: re-arm your watcher. ${member} has had no live watcher${since}, so messages to it wait unseen. ` +
          `A pause means no new work, never unreachable. ${watchInstruction(cliPath())}`,
      )
    }
    if (comms && p.session_id) await noteAwaits(ctx.dataDir, p.session_id, local, comms, member)
    return undefined
  } catch (err) {
    ctx.log(`comms stop check skipped (${err instanceof Error ? err.message : String(err)})`)
    return undefined
  }
}

/**
 * Once per key: a message this member has seen says someone expects an answer
 * elsewhere, and no answer is marked. The next prompt carries the how, not a
 * held Stop (Claude Code shows a hold as a hook error); after that it is the
 * member's call.
 */
const noteAwaits = async (dataDir: string, session: string, local: LocalIdentity, comms: Comms, member: string) => {
  const done = local.awaits(member)
  const seen = local.seen(member)
  const owed = (await comms.inbox(member, { includeSeen: true })).filter((i) => i.awaits && seen.has(i.id) && !done[i.awaits.key])
  for (const i of owed) {
    local.markAwait(member, i.awaits!.key, 'reminded')
    addReminder(dataDir, session, `awaits:${i.awaits!.key}`, `Cortex comms: an answer is still expected for a message from ${i.from} (reminded once, not again): ${i.awaits!.how}`)
  }
}

/** How to listen live: nothing to do with the listener hook installed, else the Monitor watcher. */
export const listenInstruction = (cli: string, env: NodeJS.ProcessEnv = process.env): string =>
  listenerInstalled(env) ? LISTENER_TEXT.replace(/^Cortex comms: /, '') : watchInstruction(cli)

/** One line: how to listen with a Monitor (installs without the listener hook). Monitor caps a watch at 30 minutes, so it is re-armed. */
export const watchInstruction = (cli: string): string =>
  `To receive messages as they arrive, start a Monitor with command "${cli} watch" and timeout_ms 1800000; when it prints "watch window ended", start it again.`
