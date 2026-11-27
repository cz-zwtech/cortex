/**
 * PreCompact: tell the compaction summary which open threads to keep.
 *
 * Claude Code uses a PreCompact hook's stdout as instructions for the summary, on
 * a manual /compact and on auto-compact alike, so the human can type a bare
 * /compact. Only this session's member's threads are listed: in-process through
 * the memory.thread capability when the module runs here, else from the member's
 * index file that every thread write keeps (member from CKN_MEMBER).
 */

import type { ModuleCtx } from '../../../core/ctx.js'
import { scopeOfCwd } from './constraints.js'
import { readThreadIndex } from './thread.js'

export type Thread = { name: string; status: string; next_step?: string; project?: string }

const TAIL = 'drop finished tool output; rules and resume state reload at session start.'

export const keepList = (threads: Thread[]): string => {
  const open = threads.filter((t) => t.status !== 'done')
  if (!open.length) return `No open threads to keep; ${TAIL}`
  const items = open.map((t) => `${t.name}: ${t.status}, ${t.next_step ?? 'no next step recorded'}`)
  return `Keep the open threads: ${items.join('; ')}; ${TAIL}`
}

/** The member's index rows for the cwd's project; undefined when no index exists. */
export const fromIndex = (dir: string, member: string, cwd?: string): Thread[] | undefined => {
  const rows = readThreadIndex(dir, member)
  if (!rows) return undefined
  const project = cwd ? scopeOfCwd(cwd) : undefined
  return rows.filter((t) => project === undefined || t.project === project)
}

type ListJson = (o: { owner: string; cwd?: string }) => Thread[]

export const onPreCompact = async (payload: unknown, ctx?: ModuleCtx, env: NodeJS.ProcessEnv = process.env) => {
  const skip = (why: string) => {
    // Without the member's own list, a keep-list would be a guess or someone else's.
    ctx?.log(`no keep-list for the compaction: ${why}`)
    return undefined
  }
  try {
    const p = (payload ?? {}) as { cwd?: string; session_id?: string }
    const listJson = ctx?.capabilities?.get<{ listJson?: ListJson }>('memory.thread')?.listJson
    if (listJson) {
      const roles = ctx?.capabilities?.get<(s: string) => Promise<{ member?: string }>>('comms.sessionRoles')
      const owner = p.session_id && roles ? (await roles(p.session_id)).member : undefined
      if (!owner) return skip(`this session's member is unknown (${!p.session_id ? 'no session id' : !roles ? 'comms not loaded' : 'session in no role'})`)
      return { additionalContext: keepList(listJson({ owner, ...(p.cwd ? { cwd: p.cwd } : {}) })) }
    }
    const member = env.CKN_MEMBER?.trim()
    if (!member) return skip('the thread capability is not loaded and CKN_MEMBER is unset')
    if (!ctx?.dataDir) return skip('no memory data dir for the thread index')
    const threads = fromIndex(ctx.dataDir, member, p.cwd)
    if (!threads) return skip(`no thread index for ${member}`)
    return { additionalContext: keepList(threads) }
  } catch (err) {
    return skip(err instanceof Error ? err.message : String(err))
  }
}

export default onPreCompact
