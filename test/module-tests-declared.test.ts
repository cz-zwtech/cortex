/**
 * Every test file a module ships is declared in its manifest. The runner runs only declared tests,
 * so an undeclared file never runs and nobody notices: start-shares.test.ts sat unrun from 30 Nov
 * until 8 Dec 2026.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

const MODULES = path.resolve(import.meta.dirname, '..', 'modules')

test('every test/*.test.ts under a module is declared in its module.json', () => {
  const missing: string[] = []
  for (const name of fs.readdirSync(MODULES)) {
    const manifest = path.join(MODULES, name, 'module.json')
    if (!fs.existsSync(manifest)) continue
    const declared = new Set<string>((JSON.parse(fs.readFileSync(manifest, 'utf-8')) as { tests?: string[] }).tests ?? [])
    const dir = path.join(MODULES, name, 'test')
    if (!fs.existsSync(dir)) continue
    for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.test.ts'))) if (!declared.has(`test/${f}`)) missing.push(`${name}/test/${f}`)
  }
  assert.deepEqual(missing, [], `not declared, so never run: ${missing.join(', ')}`)
})
