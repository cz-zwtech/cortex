/**
 * The prebuilt hook: core and the bundled modules compiled to plain JavaScript in <checkout>/dist,
 * so a hook runs under node without the tsx runner. Plain JavaScript on purpose: the hook launcher
 * (bin/cortex-hook.mjs) imports this before it knows whether there is a build, and must run without tsx.
 *
 * dist/build.json is the stamp. It is written last and names the build directory, every source the
 * build read and every file it wrote, each with its mtime and size. A build is used only when all of them
 * still match; otherwise the hook runs the TypeScript as before, so a stale or missing build costs
 * time, never a hook.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const STAMP = 'build.json'
const KEY = Symbol.for('cortex.prebuilt')

export const distDir = (repo) => path.join(repo, 'dist')

/** Where the hook finds its modules, as core/paths.ts says, read here without importing TypeScript. */
export const hookModulesDir = (env = process.env) =>
  env.CKN_MODULES_DIR ?? path.join(env.CKN_STATE_DIR ?? path.join(os.homedir(), '.config', 'ckn'), 'modules')

export const fileSig = (file) => {
  const s = fs.statSync(file)
  return `${s.mtimeMs}:${s.size}`
}

const sameSig = (file, sig) => {
  try {
    return fileSig(file) === sig
  } catch {
    return false
  }
}

export const readStamp = (repo) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(distDir(repo), STAMP), 'utf-8'))
  } catch {
    return undefined
  }
}

/**
 * Whether the build in `repo` can run the hook for the modules in `modulesDir`: `{ fresh: true, root }`,
 * or `{ fresh: false, why }`. Every installed module must be one of this checkout's, built from the
 * manifest it has now, or the TypeScript runs. Never throws: a check that fails is a stale build.
 */
export const freshness = (repo, modulesDir) => {
  try {
    return check(repo, modulesDir)
  } catch (err) {
    return { fresh: false, why: `build check failed: ${err instanceof Error ? err.message : String(err)}` }
  }
}

const check = (repo, modulesDir) => {
  const stamp = readStamp(repo)
  if (!stamp) return { fresh: false, why: 'no build' }
  if (stamp.repo !== repo) return { fresh: false, why: `built for ${stamp.repo}` }
  for (const [rel, sig] of Object.entries(stamp.inputs ?? {})) {
    if (!sameSig(path.join(repo, rel), sig)) return { fresh: false, why: `${rel} changed since the build` }
  }
  const root = path.join(distDir(repo), stamp.dir)
  // Outputs are sized as well as named: a truncated chunk would otherwise load and fail inside the dispatcher.
  if (!stamp.outputs || Array.isArray(stamp.outputs)) return { fresh: false, why: 'build stamp from an older format' }
  for (const [rel, sig] of Object.entries(stamp.outputs)) {
    if (!sameSig(path.join(root, rel), sig)) return { fresh: false, why: `dist/${stamp.dir}/${rel} changed since the build` }
  }
  let entries = []
  try {
    entries = fs.readdirSync(modulesDir, { withFileTypes: true }).filter((d) => d.isDirectory() || d.isSymbolicLink())
  } catch {
    /* no modules dir: no modules to cover */
  }
  for (const d of entries) {
    const manifest = path.join(modulesDir, d.name, 'module.json')
    if (!fs.existsSync(manifest)) continue
    const rel = path.relative(repo, fs.realpathSync(manifest))
    if (!(rel in (stamp.inputs ?? {}))) return { fresh: false, why: `module ${d.name} is not in the build` }
  }
  return { fresh: true, root }
}

/** Called by the launcher before it imports the prebuilt dispatcher: module files then load from `root`. */
export const usePrebuilt = (repo, root) => {
  globalThis[KEY] = { repo, root }
}

/** Called by the launcher when it runs the TypeScript instead, so the trace can say why. */
export const noteFallback = (why) => {
  globalThis[KEY] = { fallback: why }
}

/** Under the prebuilt dispatcher, the built file for a source file of this checkout; otherwise the file itself. */
export const runnableFile = (file) => {
  const p = globalThis[KEY]
  if (!p?.root) return file
  let real
  try {
    real = fs.realpathSync(file)
  } catch {
    return file
  }
  const rel = path.relative(p.repo, real)
  if (rel.startsWith('..') || path.isAbsolute(rel)) return file
  return path.join(p.root, rel.replace(/\.ts$/, '.mjs'))
}

/** How the launcher ran this hook, for the trace: 'prebuilt', 'tsx: <why>', or undefined without the launcher. */
export const runner = () => {
  const p = globalThis[KEY]
  if (!p) return undefined
  return p.root ? 'prebuilt' : `tsx: ${p.fallback}`
}
