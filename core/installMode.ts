/**
 * How this account's Cortex was installed: as a user's, a service's or a gateway's, with the options
 * that install was given. The updater reruns the install the same way.
 *
 * Without this record an update reran the plain user install everywhere, and on a gateway or service
 * account that linked every module and wrote hooks into an account that must have none (2 Dec 2026).
 *
 * A file, not the database: a gateway has no cortex.sqlite, and the record must be readable before
 * dependencies are rebuilt. Written atomically, the previous copy kept as the last good one; a record
 * that cannot be read stops the update rather than falling back to the user install.
 */
import fs from 'node:fs'
import path from 'node:path'

export type InstallMode =
  | { mode: 'user' }
  | { mode: 'gateway'; domain: string; alias: string; port: number }
  | { mode: 'service'; alias: string; port: number; peer: string; role: string; with: string[] }

/**
 * On disk: { version, mode, options }. The module registry (design: module-registry-design) adds
 * installed, off and excluded to the same file later; fields this version does not know are kept.
 */
export const INSTALL_RECORD_VERSION = 1
type OnDisk = { version: number; mode: string; options?: Record<string, unknown>; [k: string]: unknown }

const toDisk = (m: InstallMode, keep: Record<string, unknown> = {}): OnDisk => {
  const { mode, ...options } = m
  return { ...keep, version: INSTALL_RECORD_VERSION, mode, options }
}
const fromDisk = (d: OnDisk): unknown => ({ mode: d.mode, ...(d.options ?? {}) })

export const installModeFile = (stateDir: string) => path.join(stateDir, 'install.json')

const valid = (m: unknown): m is InstallMode => {
  const r = m as Record<string, unknown>
  if (!r || typeof r !== 'object') return false
  if (r.mode === 'user') return true
  if (r.mode === 'gateway') return typeof r.domain === 'string' && typeof r.alias === 'string' && Number.isInteger(r.port)
  if (r.mode === 'service')
    return typeof r.alias === 'string' && Number.isInteger(r.port) && typeof r.peer === 'string' && typeof r.role === 'string' && Array.isArray(r.with)
  return false
}

export type ReadResult = { record: InstallMode } | { missing: true } | { corrupt: string }

export const readInstallMode = (stateDir: string): ReadResult => {
  let text: string
  try {
    text = fs.readFileSync(installModeFile(stateDir), 'utf-8')
  } catch {
    return { missing: true }
  }
  try {
    const parsed = JSON.parse(text) as OnDisk
    if (typeof parsed?.version !== 'number') return { corrupt: 'no version' }
    if (parsed.version > INSTALL_RECORD_VERSION) return { corrupt: `written by a newer Cortex (version ${parsed.version})` }
    const m = fromDisk(parsed)
    return valid(m) ? { record: m } : { corrupt: 'not a recognised install mode' }
  } catch (err) {
    return { corrupt: err instanceof Error ? err.message : String(err) }
  }
}

/** Atomic: a temp file renamed over the record; the previous record is kept as install.json.last-good. */
export const writeInstallMode = (stateDir: string, m: InstallMode): void => {
  const file = installModeFile(stateDir)
  fs.mkdirSync(stateDir, { recursive: true })
  const before = readInstallMode(stateDir)
  let keep: Record<string, unknown> = {}
  if ('record' in before) {
    fs.copyFileSync(file, `${file}.last-good`)
    keep = JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, unknown>
  }
  const tmp = `${file}.tmp-${process.pid}`
  fs.writeFileSync(tmp, `${JSON.stringify(toDisk(m, keep), null, 2)}\n`)
  fs.renameSync(tmp, file)
}

/** The node config a --service install writes: loopback, not listening. */
const isServiceStyle = (node: Record<string, unknown>) => node.listen === false && node.host === '127.0.0.1'
const CONFLICT =
  'this account has Cortex hooks and a --service style node config (loopback, not listening): a service install that a plain install has overwritten, or a user node set up that way; nothing is inferred. Repair a service account by hand (cortex-install uninstall, unlink the modules it does not run, then its --service line), or record a user node with cortex-install --as-user'

const GATEWAY_CONFLICT =
  'this account has Cortex hooks and a gateway node config (intent gateway): a gateway that a plain install has overwritten, or a user node set up that way; nothing is inferred. Repair a gateway by hand (cortex-install uninstall, unlink the modules it does not run, then cortex-install --gateway with its domain, alias and port), or record a user node with cortex-install --as-user'

/** Hooks are a user install's; a gateway or service node config beside them is a conflict to resolve by hand. */
const hookedConflict = (node: Record<string, unknown>): string | undefined =>
  isServiceStyle(node) ? CONFLICT : node.intent === 'gateway' ? GATEWAY_CONFLICT : undefined

const readJson = (file: string): Record<string, unknown> | undefined => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, unknown>
  } catch {
    return undefined
  }
}

export type ModeDirs = { stateDir: string; meshDir: string; dataRoot: string; hooked: boolean }

/**
 * The mode an update reruns: the record, or for an account installed before the record existed, what
 * its own files show. A gateway is known by its node config (intent gateway) and its gateway.json; an
 * account with Cortex hooks, or with nothing of a gateway or service, is a user's. A service account, or
 * a gateway whose values cannot be read, is refused with the one command that records it: an update never
 * guesses the options of an account nobody watches.
 */
export const resolveInstallMode = (d: ModeDirs): { mode: InstallMode; inferred: boolean } | { error: string } => {
  const read = readInstallMode(d.stateDir)
  if ('corrupt' in read)
    return {
      error: `${installModeFile(d.stateDir)} cannot be read (${read.corrupt}); restore ${installModeFile(d.stateDir)}.last-good, or rerun this account's install (cortex-install, --service or --gateway) once`,
    }
  if ('record' in read) return { mode: read.record, inferred: false }
  const node = readJson(path.join(d.meshDir, 'node.json')) ?? {}
  const conflict = d.hooked ? hookedConflict(node) : undefined
  if (conflict) return { error: conflict }
  if (d.hooked) return { mode: { mode: 'user' }, inferred: true }
  const gateway = readJson(path.join(d.dataRoot, 'gateway', 'gateway.json'))
  if (node.intent === 'gateway' && typeof gateway?.domain === 'string' && typeof node.alias === 'string' && Number.isInteger(node.port))
    return { mode: { mode: 'gateway', domain: gateway.domain, alias: node.alias, port: node.port as number }, inferred: true }
  if (node.intent === 'gateway')
    return { error: 'this account is a gateway install, but its domain, alias or port cannot be read; run cortex-install --gateway --domain <its domain> --alias <alias> --port <port> once to record them, then update' }
  if (isServiceStyle(node))
    return {
      error:
        'this account looks like a service install, but its role and modules are not recorded; run cortex-install --service (with its --alias, --port, --peer, --role and --with) once to record them, then update',
    }
  // No hooks and nothing of a gateway or service: a user account (as the installer itself treats it).
  return { mode: { mode: 'user' }, inferred: true }
}

/** The cortex-install arguments that reinstall an account in its own mode. */
export const installArgs = (m: InstallMode): string[] => {
  if (m.mode === 'gateway') return ['install', '--gateway', '--domain', m.domain, '--alias', m.alias, '--port', String(m.port), '--no-mesh-start']
  if (m.mode === 'service') {
    const extra = m.with.length ? ['--with', m.with.join(',')] : []
    return ['install', '--service', '--alias', m.alias, '--port', String(m.port), '--peer', m.peer, '--role', m.role, ...extra, '--no-mesh-start']
  }
  return ['install', '--no-mesh-start']
}

/**
 * Why a plain (user) install must not run on this account, or undefined when it may. It is checked by
 * the installer itself, so even an older updater that reruns the plain install cannot turn a gateway or
 * service account into a user's. A fresh account (no record, no gateway or service files) may install.
 */
export const userInstallRefusal = (d: ModeDirs): string | undefined => {
  const read = readInstallMode(d.stateDir)
  if ('corrupt' in read) return `${installModeFile(d.stateDir)} cannot be read (${read.corrupt}); restore ${installModeFile(d.stateDir)}.last-good, or delete it and rerun this account's install`
  if ('record' in read)
    return read.record.mode === 'user'
      ? undefined
      : `this account is recorded as a ${read.record.mode} install (${installModeFile(d.stateDir)}); rerun cortex-install --${read.record.mode} with its options, or pass --as-user to install it as a user's`
  const node = readJson(path.join(d.meshDir, 'node.json')) ?? {}
  if (d.hooked) return hookedConflict(node)
  if (node.intent === 'gateway')
    return 'this account is a gateway install (its mesh node config says intent gateway); rerun cortex-install --gateway --domain <its domain> --alias <alias> --port <port>, or pass --as-user to install it as a user\'s'
  if (isServiceStyle(node))
    return 'this account looks like a service install (its mesh node config is loopback and not listening); rerun cortex-install --service with its options, or pass --as-user to install it as a user\'s'
  return undefined
}
