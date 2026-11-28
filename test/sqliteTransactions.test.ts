/**
 * Every SQLite transaction in shipped code is IMMEDIATE. In WAL, a deferred transaction that reads
 * and then writes gets SQLITE_BUSY at once when another connection holds the write lock, and
 * busy_timeout never applies; one such throw in the mesh daemon's socket handler ended the daemon.
 * Read from the source: a `.transaction(fn)` is called as `.immediate(...)` directly, or bound to
 * a const that is only ever called that way.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

const REPO = path.resolve(import.meta.dirname, '..')

const sources = (dir: string): string[] =>
  fs.existsSync(dir)
    ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        const p = path.join(dir, e.name)
        return e.isDirectory() ? (e.name === 'node_modules' ? [] : sources(p)) : /\.ts$/.test(e.name) ? [p] : []
      })
    : []

const shipped = () => [
  ...['core', 'bin'].flatMap((d) => sources(path.join(REPO, d))),
  ...fs.readdirSync(path.join(REPO, 'modules')).flatMap((m) => ['server', 'bin'].flatMap((d) => sources(path.join(REPO, 'modules', m, d)))),
]

/** Index just past the paren that closes the one opened before `from`. */
const closeOf = (s: string, from: number): number => {
  let depth = 1
  let i = from
  for (; i < s.length && depth; i++) {
    if (s[i] === '(') depth++
    else if (s[i] === ')') depth--
  }
  return i
}

const deferredTransactions = (file: string, s: string): string[] => {
  const found: string[] = []
  for (const m of s.matchAll(/\.transaction\(/g)) {
    const end = closeOf(s, m.index! + m[0].length)
    const line = s.slice(0, m.index).split('\n').length
    const where = `${path.relative(REPO, file)}:${line}`
    if (/^\s*\.immediate\(/.test(s.slice(end))) continue
    const bound = /const (\w+)\s*=\s*[\w.#]*$/.exec(s.slice(s.lastIndexOf('\n', m.index) + 1, m.index))?.[1]
    if (!bound) {
      found.push(`${where}: not run with .immediate()`)
      continue
    }
    const calls = [...s.slice(end).matchAll(new RegExp(`\\b${bound}(\\.\\w+)?\\(`, 'g'))]
    if (!calls.length || calls.some((c) => c[1] !== '.immediate')) found.push(`${where}: ${bound} is called without .immediate()`)
  }
  return found
}

test('every SQLite transaction in shipped code is immediate', () => {
  assert.deepEqual(shipped().flatMap((f) => deferredTransactions(f, fs.readFileSync(f, 'utf-8'))), [])
})

test('the check catches a deferred call, direct or bound', () => {
  assert.deepEqual(deferredTransactions('x.ts', 'db.transaction(() => { a() }).immediate()\nconst t = db.transaction((x) => f(x))\nt.immediate(1)'), [])
  assert.equal(deferredTransactions('x.ts', 'db.transaction(() => { a(b()) })()').length, 1)
  assert.equal(deferredTransactions('x.ts', 'const tx = this.#db.transaction(() => g())\ntx()').length, 1)
})
