/**
 * What a fresh start or a compact would otherwise drop, said at SessionStart: the work this member
 * holds, with each message's text (read before, so not delivered again), and replies from whoever a
 * waiting thread waits on that are not yet answered, shown beside that thread. Replies seldom come
 * threaded to the awaited message, so a reply is paired by who sent it and when.
 *
 * Claims newest first, threads by name, so an unchanged state gives byte-identical text.
 */
import type { Comms, InboxItem } from './comms.js'
import type { LocalIdentity } from './identity.js'
import { fromAwaited, toMs, type Thread, type ThreadSource } from './readiness.js'

const CLAIM_CHARS = 1_000
const REPLY_CHARS = 400
/** The newest open claims listed with their text; the rest are counted. */
export const MAX_CLAIMS = 10
/** A claim held this long is likely finished work never marked done: counted, not listed. */
export const STALE_CLAIM_MS = 7 * 24 * 60 * 60_000

const clip = (s: string, n: number) => {
  const flat = s.replace(/\s+/g, ' ').trim()
  return flat.length > n ? `${flat.slice(0, n)}…` : flat
}

export const claimsText = (claims: InboxItem[], cli: string, now = Date.now()): string | undefined => {
  if (!claims.length) return undefined
  const stale = claims.filter((c) => now - c.stamp > STALE_CLAIM_MS)
  const recent = claims.filter((c) => now - c.stamp <= STALE_CLAIM_MS).sort((a, b) => b.stamp - a.stamp || (a.id < b.id ? -1 : 1))
  const shown = recent.slice(0, MAX_CLAIMS)
  const why = [
    ...(recent.length > shown.length ? [`${recent.length - shown.length} beyond the newest ${MAX_CLAIMS}`] : []),
    ...(stale.length ? [`${stale.length} older than ${STALE_CLAIM_MS / 86_400_000} days`] : []),
  ]
  return [
    `Cortex comms: your open claims (${claims.length}${shown.length < claims.length ? `, newest ${shown.length} shown` : ''}):`,
    ...shown.map((c) => `- ${c.id} from ${c.from} (${c.ownership?.state ?? 'claimed'}): ${clip(c.body, CLAIM_CHARS)}`),
    ...(why.length ? [`(${claims.length - shown.length} not listed: ${why.join(', ')}; ${cli} show <role> lists them)`] : []),
    `Mark each finished claim done with ${cli} done <id>, so it stops loading here.`,
  ].join('\n')
}

/** Work somebody holds is paired with its claim, not with a wait. */
const owned = (i: InboxItem) => !!i.ownership && i.ownership.state !== 'unclaimed'

export const waitingText = (threads: Thread[], items: InboxItem[], replied: Set<string>, delivered: Set<string>): string | undefined => {
  const blocks: string[] = []
  for (const t of threads.filter((x) => x.status === 'waiting' && x.waiting_on?.member).sort((a, b) => a.name.localeCompare(b.name))) {
    const w = t.waiting_on!
    const since = toMs(w.since) ?? 0
    const replies = items.filter((i) => i.stamp >= since && !replied.has(i.id) && !owned(i) && fromAwaited(i.from, w.member!))
    if (!replies.length) continue
    blocks.push(
      [
        `- thread ${t.name}, waiting on ${w.member}${w.topic ? ` (${w.topic})` : ''}:`,
        ...replies.map((i) => (delivered.has(i.id) ? `  ${i.from} (id ${i.id}, in the messages above)` : `  ${i.from} (id ${i.id}): ${clip(i.body, REPLY_CHARS)}`)),
      ].join('\n'),
    )
  }
  return blocks.length ? ['Cortex comms: replies beside your waiting threads:', ...blocks].join('\n') : undefined
}

/** Both blocks; thread records that cannot be read cost only the pairing, and say so. */
export const carryover = async (
  comms: Comms,
  local: LocalIdentity,
  member: string,
  threads: ThreadSource,
  delivered: Set<string>,
  cli: string,
): Promise<string[]> => {
  const out: string[] = []
  const claims = claimsText(await comms.openClaims(member), cli)
  if (claims) out.push(claims)
  let records: Thread[]
  try {
    records = await threads(member)
  } catch (err) {
    out.push(`Cortex comms: thread records not read (${err instanceof Error ? err.message : String(err)}), so replies are not paired with waiting threads.`)
    return out
  }
  const waiting = waitingText(records, await comms.inbox(member, { includeSeen: true }), local.replied(member), delivered)
  if (waiting) out.push(waiting)
  return out
}
