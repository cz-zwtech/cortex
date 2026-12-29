/**
 * Build the prebuilt hook (core/prebuilt.mjs): the dispatcher and every bundled module's entry and
 * handlers, compiled by esbuild (shipped with tsx) into dist/<build>/, mirroring the source tree.
 *
 * One build with code splitting, not a bundle per file: a module's handlers and its server/index share
 * state, and every module shares core's, so each source file must stay one module instance as it is
 * under tsx. Packages stay external (better-sqlite3 is native) and resolve from the checkout's node_modules.
 *
 * Each build gets its own directory and the stamp is renamed into place last, so a hook already
 * running on the previous build keeps its files. Older builds are removed once they are older than
 * any hook can run, which also spares a build another install is writing at the same moment.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import type { Plugin } from 'esbuild'

const PRUNE_AFTER_MS = 10 * 60_000

import { distDir, fileSig, readStamp, STAMP, type Stamp } from './prebuilt.mjs'

const handlerEntries = (repo: string): string[] => {
  const root = path.join(repo, 'modules')
  const out: string[] = []
  for (const name of fs.existsSync(root) ? fs.readdirSync(root).sort() : []) {
    const dir = path.join(root, name)
    const manifestFile = path.join(dir, 'module.json')
    if (!fs.existsSync(manifestFile)) continue
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf-8')) as { subscribes?: { handler: string }[] }
    const index = path.join(dir, 'server', 'index.ts')
    if (fs.existsSync(index)) out.push(index)
    for (const sub of manifest.subscribes ?? []) out.push(path.join(dir, sub.handler))
  }
  return [...new Set(out)]
}

/**
 * Code reads files beside its source through import.meta (a schema, the checkout root). In a bundle
 * import.meta is the output chunk's, so each file gets its own source location written in.
 */
const sourceLocation = (repo: string): Plugin => ({
  name: 'source-location',
  setup(build) {
    build.onLoad({ filter: /\.(ts|mjs)$/ }, (args) => {
      if (path.relative(repo, args.path).startsWith('..') || args.path.includes(`${path.sep}node_modules${path.sep}`)) return undefined
      const contents = fs
        .readFileSync(args.path, 'utf-8')
        .replaceAll('import.meta.dirname', JSON.stringify(path.dirname(args.path)))
        .replaceAll('import.meta.filename', JSON.stringify(args.path))
        .replaceAll('import.meta.url', JSON.stringify(pathToFileURL(args.path).href))
      return { contents, loader: args.path.endsWith('.ts') ? 'ts' : 'js' }
    })
  },
})

export type BuildResult = { dir: string; entries: number; inputs: number; ms: number }

export const buildPrebuilt = async (checkout: string): Promise<BuildResult> => {
  // The launcher knows its checkout by its real path, so the stamp records that one.
  const repo = fs.realpathSync(checkout)
  const started = Date.now()
  const { build } = await import('esbuild')
  const dist = distDir(repo)
  const id = `b-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`
  const out = path.join(dist, id)
  const entryPoints = [path.join(repo, 'bin', 'cortex-hook.ts'), ...handlerEntries(repo)]
  try {
    const result = await build({
      absWorkingDir: repo,
      entryPoints,
      outbase: repo,
      outdir: out,
      outExtension: { '.js': '.mjs' },
      chunkNames: 'chunks/[name]-[hash]',
      bundle: true,
      splitting: true,
      format: 'esm',
      platform: 'node',
      target: 'node20',
      packages: 'external',
      metafile: true,
      logLevel: 'silent',
      plugins: [sourceLocation(repo)],
    })
    const inputs: Record<string, string> = {}
    const manifests = fs.readdirSync(path.join(repo, 'modules')).map((m) => path.join('modules', m, 'module.json'))
    for (const rel of [...Object.keys(result.metafile.inputs), ...manifests]) {
      if (fs.existsSync(path.join(repo, rel))) inputs[rel] = fileSig(path.join(repo, rel))
    }
    const outputs: Record<string, string> = {}
    for (const f of Object.keys(result.metafile.outputs)) outputs[path.relative(out, path.resolve(repo, f))] = fileSig(path.resolve(repo, f))
    const previous = readStamp(repo)
    const stamp: Stamp = { repo, dir: id, builtAt: new Date().toISOString(), inputs, outputs }
    const tmp = path.join(dist, `${STAMP}.tmp-${process.pid}`)
    fs.writeFileSync(tmp, `${JSON.stringify(stamp, null, 2)}\n`)
    fs.renameSync(tmp, path.join(dist, STAMP))
    for (const name of fs.readdirSync(dist)) {
      const old = path.join(dist, name)
      if (!name.startsWith('b-') || name === id || name === previous?.dir) continue
      if (Date.now() - fs.statSync(old).mtimeMs > PRUNE_AFTER_MS) fs.rmSync(old, { recursive: true, force: true })
    }
    return { dir: out, entries: entryPoints.length, inputs: Object.keys(inputs).length, ms: Date.now() - started }
  } catch (err) {
    fs.rmSync(out, { recursive: true, force: true })
    throw err
  }
}
