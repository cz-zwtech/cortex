#!/usr/bin/env tsx
/**
 * Replays recent human prompts through prompt-time recall under the old and the
 * new floor settings, to choose the prompt-time bar from data.
 *
 * Read-only: both databases open with `readonly`, and nothing else is touched.
 * The hook's side effects (subject indexing, the recall log, surfacing marks,
 * repeat suppression, the size budget) are not run: this shows what recall
 * returns, not what a session was shown.
 */
import path from 'node:path'

import Database from 'better-sqlite3'

import { exitOnHelp } from '../core/help.js'
import { dataRoot, dbPath } from '../core/paths.js'
import { contextStorePath } from '../modules/memory/server/context/hooks.js'
import { MIN_QUERY_LENGTH, PROMPT_K, promptRecall, userText, type PromptRecallSettings } from '../modules/memory/server/on-user-prompt.js'
import type { RecallResult } from '../modules/memory/server/recall.js'
import { clearsFloor } from '../modules/memory/server/relevance.js'
import { MemoryStore } from '../modules/memory/server/store.js'

const USAGE = `recall-replay: replay recent user prompts through prompt-time recall, old floor against new

  npx tsx scripts/recall-replay.ts [--last N] [--names-only]

  --last N       how many user prompts to replay (default 200)
  --names-only   counts and memory names only, never prompt text

Reads the memory graph (CKN_DB_PATH, else <state>/cortex.sqlite) and the context
store (<state>/data/memory/context.sqlite), where <state> is CKN_STATE_DIR or
~/.config/ckn. Both open read-only; nothing is written.`

const OLD_BAR = 0.2
const RELATIVE = 0.5
const BAND: [number, number] = [0.2, 0.3]

type Setting = { label: string; bar: number; settings: PromptRecallSettings }

const OLD: Setting = { label: 'OLD', bar: OLD_BAR, settings: { minSimilarity: OLD_BAR } }
const NEW: Setting[] = [0.2, 0.25, 0.3].map((bar) => ({
  label: `NEW ${bar.toFixed(2)}`,
  bar,
  settings: { minSimilarity: bar, strictFloor: true, relativeSimilarity: RELATIVE },
}))

type Rule = 'half-bar' | 'bar' | 'relative' | 'other'
const RULES: Rule[] = ['half-bar', 'bar', 'relative', 'other']

type Hit = RecallResult['hits'][number]

const sim = (h: Hit) => h.signals.similarity ?? 0
const nameOf = (h: Hit) => h.memory.name || h.memory.id
const clears = (h: Hit, bar: number, strict: boolean) => {
  const m = h.signals.matched
  return !!m && clearsFloor({ score: sim(h), matched: m.terms, inHead: m.inHead, topical: m.topical }, bar, { strict })
}

/**
 * Why a hit the old setting kept is gone under a new one, judged on its old
 * signals. 'other' is a difference the floor does not explain: k, the score
 * floor, or a second pass the stricter first pass set off.
 */
const ruleFor = (h: Hit, s: Setting, top: number): Rule => {
  if (!clears(h, OLD_BAR, true)) return 'half-bar'
  if (!clears(h, s.bar, true)) return 'bar'
  if (sim(h) < top * RELATIVE) return 'relative'
  return 'other'
}

type Prompt = { id: number; session: string; at: number; text: string; cwd: string | null }

const args = process.argv.slice(2)
exitOnHelp(USAGE, args)
const namesOnly = args.includes('--names-only')
const lastAt = args.indexOf('--last')
const last = lastAt >= 0 ? Number(args[lastAt + 1]) : 200
if (!Number.isInteger(last) || last <= 0) {
  console.error('recall-replay: --last needs a positive whole number')
  process.exit(2)
}

const open = (file: string) => new Database(file, { readonly: true, fileMustExist: true })
const graphFile = dbPath()
const contextFile = contextStorePath(path.join(dataRoot(), 'memory'))
const graph = open(graphFile)
const context = open(contextFile)

const skipped = { interrupted: 0, short: 0 }
const prompts: Prompt[] = []
const rows = context
  .prepare(
    `SELECT b.id, b.session, b.at, b.text, s.cwd FROM blocks b
     LEFT JOIN sessions s ON s.machine = b.machine AND s.session = b.session
     WHERE b.speaker = 'user' AND b.source = 'transcript' ORDER BY b.at DESC, b.id DESC`,
  )
  .iterate() as IterableIterator<Prompt>
for (const r of rows) {
  if (prompts.length >= last) break
  const text = userText(r.text)
  if (/^\[Request interrupted/.test(text)) skipped.interrupted++
  else if (text.length < MIN_QUERY_LENGTH) skipped.short++
  else prompts.push({ ...r, text })
}
context.close()
prompts.reverse()

const store = new MemoryStore(graph)
const asOf = Date.now()

const totals = new Map<string, { kept: number; empty: number; added: number; belowMinSim: number; belowRelativeSim: number; dropped: Record<Rule, number> }>()
for (const s of [OLD, ...NEW]) totals.set(s.label, { kept: 0, empty: 0, added: 0, belowMinSim: 0, belowRelativeSim: 0, dropped: { 'half-bar': 0, bar: 0, relative: 0, other: 0 } })
const band: { prompt: number; name: string; sim: number; droppedBy: string[] }[] = []
const out: string[] = []
const fmt = (h: Hit) => `${nameOf(h)} ${sim(h).toFixed(2)}`

prompts.forEach((p, i) => {
  const run = (s: Setting) => promptRecall(store, p.text, { cwd: p.cwd ?? undefined, settings: s.settings, asOf }).out
  const old = run(OLD)
  const oldIds = new Set(old.hits.map((h) => h.memory.id))
  out.push('', `#${i + 1} block ${p.id} ${new Date(p.at).toISOString().slice(0, 16)}${namesOnly ? '' : `  ${p.text.replace(/\s+/g, ' ').slice(0, 160)}`}`)
  const record = (s: Setting, r: RecallResult) => {
    const t = totals.get(s.label)!
    t.kept += r.hits.length
    if (!r.hits.length) t.empty++
    t.belowMinSim += r.cut.belowMinSim
    t.belowRelativeSim += r.cut.belowRelativeSim
  }
  record(OLD, old)
  out.push(`  ${OLD.label.padEnd(9)} kept ${old.hits.length}${namesOnly || !old.hits.length ? '' : `: ${old.hits.map(fmt).join(', ')}`}`)

  const droppedBy = new Map<string, string[]>()
  for (const s of NEW) {
    const r = run(s)
    record(s, r)
    const t = totals.get(s.label)!
    const ids = new Set(r.hits.map((h) => h.memory.id))
    const top = Math.max(0, ...r.hits.map(sim), ...old.hits.filter((h) => clears(h, s.bar, true)).map(sim))
    const dropped = old.hits.filter((h) => !ids.has(h.memory.id)).map((h) => ({ h, rule: ruleFor(h, s, top) }))
    const added = r.hits.filter((h) => !oldIds.has(h.memory.id))
    t.added += added.length
    for (const d of dropped) {
      t.dropped[d.rule]++
      droppedBy.set(d.h.memory.id, [...(droppedBy.get(d.h.memory.id) ?? []), s.label])
    }
    const parts = [`kept ${r.hits.length}${namesOnly || !r.hits.length ? '' : `: ${r.hits.map(fmt).join(', ')}`}`]
    if (dropped.length) parts.push(`dropped ${dropped.length}: ${dropped.map((d) => `${fmt(d.h)} (${d.rule})`).join(', ')}`)
    if (added.length) parts.push(`added ${added.length}: ${added.map(fmt).join(', ')}`)
    out.push(`  ${s.label.padEnd(9)} ${parts.join('; ')}`)
  }
  process.stderr.write(`\rreplayed ${i + 1}/${prompts.length}`)
  for (const h of old.hits) {
    if (sim(h) >= BAND[0] && sim(h) < BAND[1]) band.push({ prompt: i + 1, name: nameOf(h), sim: sim(h), droppedBy: droppedBy.get(h.memory.id) ?? [] })
  }
})
graph.close()
process.stderr.write('\n')

const header = [
  `recall replay: ${prompts.length} user prompts (asked for the last ${last}), recall at ${new Date(asOf).toISOString()}`,
  `reads ${graphFile} and ${contextFile}, both read-only; writes nothing`,
  "prompts: context-store blocks with speaker 'user' from transcripts (harness plumbing, hook output and peer or bus messages are not stored as user blocks).",
  `filtered: ${skipped.interrupted} "[Request interrupted" markers, ${skipped.short} shorter than ${MIN_QUERY_LENGTH} characters once harness tags are stripped.`,
  "old prompts run against today's corpus, so a memory written after a prompt can appear.",
  `kept = what recall returns (up to ${PROMPT_K * 2}), before repeat suppression and the size budget (the hook shows at most ${PROMPT_K}).`,
  `OLD: bar ${OLD_BAR.toFixed(2)} with the half-bar path, no relative cut. NEW: strict floor, relative cut at ${RELATIVE} of the top hit's similarity.`,
  "dropped = kept by OLD and not by the setting, by rule: half-bar (only the half-bar path admitted it), bar (under the setting's bar),",
  '  relative (under the relative cut), other (k, the score floor, or a second pass). added = kept by the setting and not by OLD.',
]
console.log(header.join('\n'))
console.log(out.join('\n'))

console.log('\ntotals')
for (const [label, t] of totals) {
  const drops = label === OLD.label ? '' : `  dropped ${RULES.map((r) => `${r} ${t.dropped[r]}`).join(', ')}  added ${t.added}`
  console.log(`  ${label.padEnd(9)} kept ${t.kept}  prompts with none ${t.empty}  recall cut: belowMinSim ${t.belowMinSim}, belowRelativeSim ${t.belowRelativeSim}${drops}`)
}

console.log(`\nband [${BAND[0].toFixed(2)}, ${BAND[1].toFixed(2)}): ${band.length} hits kept by OLD`)
for (const s of NEW) console.log(`  ${s.label.padEnd(9)} drops ${band.filter((b) => b.droppedBy.includes(s.label)).length}`)
for (const b of band) console.log(`  #${b.prompt} ${b.name} ${b.sim.toFixed(2)}: ${b.droppedBy.length ? `dropped by ${b.droppedBy.join(', ')}` : 'kept by all'}`)
