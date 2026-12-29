/**
 * Updating a Cortex checkout in place, without breaking the sessions using it.
 *
 * Every Cortex hook runs `<checkout>/bin/cortex-hook.ts` (through tsx, or prebuilt in dist/), so the
 * checkout IS the running system. Two moments in an update would break a hook
 * that fires during them: files changing under `git merge`, and node_modules
 * disappearing under `npm ci`. Both are handled:
 *
 *   - THE LOCK. The update writes <state>/update.lock. The dispatcher checks it
 *     first and, while the updating process is alive, exits without output:
 *     a skipped hook is a missed injection, never a broken session. A stale
 *     lock (its pid gone) is ignored and removed.
 *   - DEPENDENCIES ARE BUILT ASIDE. Only when the lockfile changed: `npm ci`
 *     runs in a staging directory, then node_modules is swapped by rename.
 *     The window with no node_modules is two renames, not the whole install.
 *
 * A dirty checkout is refused: an update must never merge over local edits.
 * If any step after the merge fails, the checkout is reset to where it was,
 * so the next hook runs the old, working code.
 */
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export type Mode = 'off' | 'ask' | 'auto'
export { lockPath, updateInProgress } from './updateLock.js'
import { lockPath, updateInProgress } from './updateLock.js'
import { backupMemory } from './backup.js'
import { claudeConfigDir, dataRoot, meshDir, modulesDir, stateDir } from './paths.js'
import { installArgs, resolveInstallMode } from './installMode.js'
import { hookedSettings } from './serviceInstall.js'

const git = (repo: string, ...args: string[]) => {
  const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf-8', timeout: 60_000 })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${(r.stderr || r.stdout).trim()}`)
  return r.stdout.trim()
}

const hashFile = (f: string) => {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex')
  } catch {
    return ''
  }
}

export type Check = { branch: string; upstream: string; local: string; remote: string; behind: number; checkedAt: number }

const tryGit = (repo: string, ...args: string[]): string | undefined => {
  try {
    return git(repo, ...args)
  } catch {
    return undefined
  }
}

/**
 * Where this branch updates from: its configured upstream (a node switched to a staging branch
 * tracks that remote), or `origin/<branch>` when none is set, as every install did before.
 */
export const upstreamOf = (repo: string, branch: string): { remote: string; remoteBranch: string; ref: string } => {
  const remote = tryGit(repo, 'config', `branch.${branch}.remote`)
  const merge = tryGit(repo, 'config', `branch.${branch}.merge`)
  if (!remote || !merge) return { remote: 'origin', remoteBranch: branch, ref: `origin/${branch}` }
  const remoteBranch = merge.replace(/^refs\/heads\//, '')
  // Before the first fetch the tracking ref may not exist yet, so @{upstream} cannot resolve.
  const ref = tryGit(repo, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}') ?? `${remote}/${remoteBranch}`
  return { remote, remoteBranch, ref }
}

export const check = (repo: string, now = Date.now()): Check => {
  const branch = git(repo, 'rev-parse', '--abbrev-ref', 'HEAD')
  const up = upstreamOf(repo, branch)
  git(repo, 'fetch', '--quiet', up.remote, up.remoteBranch)
  const local = git(repo, 'rev-parse', 'HEAD')
  const remote = git(repo, 'rev-parse', up.ref)
  const behind = Number(git(repo, 'rev-list', '--count', `HEAD..${up.ref}`))
  return { branch, upstream: up.ref, local, remote, behind, checkedAt: now }
}

export type ModuleStep = { module: string; dir: string; command: string }

/** The installed modules' `update.before` or `update.after` commands, read straight from their manifests (sync). */
export const moduleSteps = (dir: string, when: 'before' | 'after'): ModuleStep[] => {
  const out: ModuleStep[] = []
  for (const name of (fs.existsSync(dir) ? fs.readdirSync(dir) : []).sort()) {
    try {
      const m = JSON.parse(fs.readFileSync(path.join(dir, name, 'module.json'), 'utf-8')) as { name: string; update?: { before?: string; after?: string } }
      const command = m.update?.[when]
      if (command) out.push({ module: m.name, dir: fs.realpathSync(path.join(dir, name)), command })
    } catch {
      /* not a module, or a broken link: nothing to run */
    }
  }
  return out
}

export type Steps = {
  /** Before anything changes; throwing refuses the update. */
  backup: (repo: string) => { file: string }
  /** Install dependencies for the new lockfile into `dir` (default: npm ci there). */
  installDeps: (dir: string) => void
  /** After the code is in place: cortex-install, then any data migration. Returns lines worth showing the user. */
  postUpdate: (repo: string) => string[] | void
}

/**
 * npm ci in the staging dir. Our own preinstall, the V1 check for a V1 updater pulling V2, is told to
 * stand down: this updater is V2. Dependencies' own install scripts still run.
 */
export const installDepsAside = (dir: string): void => {
  const r = spawnSync('npm', ['ci', '--no-audit', '--no-fund'], { cwd: dir, encoding: 'utf-8', timeout: 600_000, env: { ...process.env, CORTEX_SKIP_V1_CHECK: '1' } })
  if (r.status !== 0) throw new Error(`npm ci: ${(r.stderr || r.stdout).trim().slice(-400)}`)
}

const defaultSteps: Steps = {
  backup: (repo) => backupMemory('update', repo),
  installDeps: installDepsAside,
  postUpdate: (repo) => {
    // Core names no module: each installed module says what it needs around an update (`update` in its
    // manifest): comms pauses and resumes its mesh daemon, memory reindexes.
    const tsx = path.join(repo, 'node_modules', '.bin', 'tsx')
    const run = (step: ModuleStep) => {
      const [script, ...args] = step.command.split(/\s+/)
      const file = script!.startsWith('core:') ? path.join(repo, script!.slice('core:'.length)) : path.join(step.dir, script!)
      const r = spawnSync(tsx, [file, ...args], { cwd: repo, encoding: 'utf-8', timeout: 300_000 })
      if (r.status !== 0) throw new Error(`${step.module} ${step.command}: ${(r.stderr || r.stdout).trim().slice(-400)}`)
    }
    // The install in this account's own mode (a gateway or service account must not get the user install);
    // settled before any module step, so a refusal leaves the mesh daemon as it was.
    const how = resolveInstallMode({ stateDir: stateDir(), meshDir: meshDir(), dataRoot: dataRoot(), hooked: !!hookedSettings(claudeConfigDir()) })
    if ('error' in how) throw new Error(`cortex-install not run: ${how.error}`)
    for (const step of moduleSteps(modulesDir(), 'before')) run(step)
    const r = spawnSync(tsx, ['bin/cortex-install.ts', ...installArgs(how.mode)], { cwd: repo, encoding: 'utf-8', timeout: 300_000 })
    if (r.status !== 0) throw new Error(`cortex-install: ${(r.stderr || r.stdout).trim().slice(-400)}`)
    for (const step of moduleSteps(modulesDir(), 'after')) run(step)
    return r.stdout.split('\n').filter((l) => /duplicate Cortex hook/.test(l)).map((l) => l.trim().replace(/^hooks:\s*removed/, 'Removed'))
  },
}

export type News = { heading: string; summary: string }

/** The CHANGELOG.md sections in `after` whose headings `before` lacks, each with its first paragraph. */
export const newEntries = (before: string, after: string): News[] => {
  const sections = (text: string) =>
    text.split(/^(?=## )/m).filter((s) => s.startsWith('## ')).map((s) => {
      const [head, ...body] = s.split('\n')
      const summary = body.join('\n').trim().split(/\n\s*\n/)[0] ?? ''
      const flat = summary.replace(/\s+/g, ' ').trim()
      return { heading: head!.slice(3).trim(), summary: flat.length > 400 ? `${flat.slice(0, 399)}…` : flat }
    })
  const known = new Set(sections(before).map((s) => s.heading))
  return sections(after).filter((s) => !known.has(s.heading))
}

const showChangelog = (repo: string, rev: string): string => {
  const r = spawnSync('git', ['-C', repo, 'show', `${rev}:CHANGELOG.md`], { encoding: 'utf-8', timeout: 10_000 })
  return r.status === 0 ? r.stdout : ''
}

/** What the update brought, from the changelog; a missing or unreadable one says nothing. */
export const changelogNews = (repo: string, from: string, to: string): News[] => newEntries(showChangelog(repo, from), showChangelog(repo, to))

export type UpdateResult =
  | { status: 'up-to-date'; at: string }
  | { status: 'updated'; from: string; to: string; commits: string[]; depsReinstalled: boolean; news: News[]; notes: string[] }
  | { status: 'refused'; reason: string }

export const update = (repo: string, stateDir: string, steps: Steps = defaultSteps): UpdateResult => {
  if (git(repo, 'status', '--porcelain')) return { status: 'refused', reason: `${repo} has local changes; commit or stash them first` }
  const nm = path.join(repo, 'node_modules')
  if (fs.existsSync(nm) && fs.statSync(nm).dev !== fs.statSync(repo).dev) {
    return { status: 'refused', reason: `${nm} is a mount point (a container's volume); this is not a deploy checkout` }
  }
  const c = check(repo)
  if (c.behind === 0) return { status: 'up-to-date', at: c.local.slice(0, 7) }
  if (updateInProgress(stateDir)) return { status: 'refused', reason: 'another update is running' }
  try {
    steps.backup(repo)
  } catch (err) {
    return { status: 'refused', reason: `no update without a backup: ${err instanceof Error ? err.message : String(err)}` }
  }

  fs.mkdirSync(stateDir, { recursive: true })
  fs.writeFileSync(lockPath(stateDir), JSON.stringify({ pid: process.pid, startedAt: Date.now() }))
  const lockfile = path.join(repo, 'package-lock.json')
  const before = hashFile(lockfile)
  try {
    const commits = git(repo, 'log', '--oneline', `HEAD..${c.upstream}`).split('\n').filter(Boolean)
    git(repo, 'merge', '--ff-only', '--quiet', c.upstream)
    try {
      const depsChanged = hashFile(lockfile) !== before
      if (depsChanged) {
        const stage = fs.mkdtempSync(path.join(repo, '.deps-staging-'))
        try {
          for (const f of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(repo, f), path.join(stage, f))
          // npm runs package.json's own lifecycle scripts too, and they live in scripts/
          if (fs.existsSync(path.join(repo, 'scripts'))) fs.cpSync(path.join(repo, 'scripts'), path.join(stage, 'scripts'), { recursive: true })
          steps.installDeps(stage)
          const old = `${nm}.old-${process.pid}`
          if (fs.existsSync(nm)) fs.renameSync(nm, old)
          fs.renameSync(path.join(stage, 'node_modules'), nm)
          fs.rmSync(old, { recursive: true, force: true })
        } finally {
          fs.rmSync(stage, { recursive: true, force: true })
        }
      }
      const notes = steps.postUpdate(repo) ?? []
      return { status: 'updated', from: c.local.slice(0, 7), to: c.remote.slice(0, 7), commits, depsReinstalled: depsChanged, news: changelogNews(repo, c.local, c.remote), notes }
    } catch (err) {
      git(repo, 'reset', '--hard', '--quiet', c.local)
      throw new Error(`${err instanceof Error ? err.message : String(err)}; the checkout was reset to ${c.local.slice(0, 7)}`)
    }
  } finally {
    fs.rmSync(lockPath(stateDir), { force: true })
  }
}

// ── the session-start offer ─────────────────────────────────────────────────

type Prefs = { mode?: Mode; skipped?: string; last?: Check }
const prefsFile = (dataDir: string) => path.join(dataDir, 'update.json')

export const readPrefs = (dataDir: string): Prefs => {
  try {
    return JSON.parse(fs.readFileSync(prefsFile(dataDir), 'utf-8')) as Prefs
  } catch {
    return {}
  }
}

export const writePrefs = (dataDir: string, patch: Prefs): void => {
  fs.mkdirSync(dataDir, { recursive: true })
  fs.writeFileSync(prefsFile(dataDir), JSON.stringify({ ...readPrefs(dataDir), ...patch }))
}

export const CHECK_EVERY_MS = 6 * 60 * 60 * 1000
