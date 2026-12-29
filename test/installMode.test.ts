/**
 * An update reruns the install in the account's own mode. Before this, it reran the user install
 * everywhere, which linked every module and wrote hooks into gateway and service accounts (2 Dec 2026).
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

import { installArgs, installModeFile, readInstallMode, resolveInstallMode, userInstallRefusal, writeInstallMode } from '../core/installMode.js'
import { isolatedEnv } from './isolatedEnv.js'

const REPO = path.resolve(import.meta.dirname, '..')
const dirs: string[] = []
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })))

const scratch = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'install-mode-'))
  dirs.push(root)
  const d = { stateDir: path.join(root, 'state'), meshDir: path.join(root, 'state', 'data', 'mesh'), dataRoot: path.join(root, 'state', 'data'), hooked: false }
  fs.mkdirSync(d.meshDir, { recursive: true })
  return d
}
const put = (file: string, v: unknown) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, typeof v === 'string' ? v : JSON.stringify(v))
}

test('the record round-trips, is versioned, keeps the last good copy and fields it does not know', () => {
  const d = scratch()
  assert.deepEqual(readInstallMode(d.stateDir), { missing: true })
  writeInstallMode(d.stateDir, { mode: 'gateway', domain: 'home', alias: 'home-gw', port: 3021 })
  const disk = JSON.parse(fs.readFileSync(installModeFile(d.stateDir), 'utf-8'))
  assert.deepEqual(disk, { version: 1, mode: 'gateway', options: { domain: 'home', alias: 'home-gw', port: 3021 } })
  put(installModeFile(d.stateDir), { ...disk, installed: ['comms', 'gateway'] })
  writeInstallMode(d.stateDir, { mode: 'gateway', domain: 'home', alias: 'home-gw', port: 3031 })
  assert.equal(JSON.parse(fs.readFileSync(`${installModeFile(d.stateDir)}.last-good`, 'utf-8')).options.port, 3021)
  assert.deepEqual(JSON.parse(fs.readFileSync(installModeFile(d.stateDir), 'utf-8')).installed, ['comms', 'gateway'], 'a later field is kept')
  assert.deepEqual(readInstallMode(d.stateDir), { record: { mode: 'gateway', domain: 'home', alias: 'home-gw', port: 3031 } })
})

test('a corrupt or newer record is refused, never read as the user install', () => {
  const d = scratch()
  put(installModeFile(d.stateDir), '{not json')
  assert.ok('corrupt' in readInstallMode(d.stateDir))
  assert.ok('error' in resolveInstallMode(d))
  assert.match(userInstallRefusal(d)!, /cannot be read/)
  put(installModeFile(d.stateDir), { version: 99, mode: 'user' })
  assert.match(JSON.stringify(readInstallMode(d.stateDir)), /newer Cortex/)
})

test('without a record: hooks or nothing else mean a user account; gateway files mean a gateway; a service or half gateway is refused', () => {
  const user = scratch()
  assert.deepEqual(resolveInstallMode({ ...user, hooked: true }), { mode: { mode: 'user' }, inferred: true })

  const gw = scratch()
  put(path.join(gw.meshDir, 'node.json'), { alias: 'pi-gw', port: 3021, host: '0.0.0.0', intent: 'gateway', listen: true })
  put(path.join(gw.dataRoot, 'gateway', 'gateway.json'), { domain: 'home', peers: [] })
  assert.deepEqual(resolveInstallMode(gw), { mode: { mode: 'gateway', domain: 'home', alias: 'pi-gw', port: 3021 }, inferred: true })

  const svc = scratch()
  put(path.join(svc.meshDir, 'node.json'), { alias: 'box-svc', port: 3022, host: '127.0.0.1', listen: false })
  assert.match((resolveInstallMode(svc) as { error: string }).error, /looks like a service install/)

  assert.deepEqual(resolveInstallMode(scratch()), { mode: { mode: 'user' }, inferred: true }, 'nothing of a gateway or service: a user account, as the installer treats it')
  const halfGw = scratch()
  put(path.join(halfGw.meshDir, 'node.json'), { intent: 'gateway' })
  assert.match((resolveInstallMode(halfGw) as { error: string }).error, /gateway install, but its domain/)
})

test('the update reruns each mode with its own options', () => {
  assert.deepEqual(installArgs({ mode: 'user' }), ['install', '--no-mesh-start'])
  assert.deepEqual(installArgs({ mode: 'gateway', domain: 'home', alias: 'pi-gw', port: 3021 }), [
    'install', '--gateway', '--domain', 'home', '--alias', 'pi-gw', '--port', '3021', '--no-mesh-start',
  ])
  assert.deepEqual(installArgs({ mode: 'service', alias: 'box-svc', port: 3022, peer: '127.0.0.1:3021', role: 'service', with: ['telegram'] }), [
    'install', '--service', '--alias', 'box-svc', '--port', '3022', '--peer', '127.0.0.1:3021', '--role', 'service', '--with', 'telegram', '--no-mesh-start',
  ])
})

test('the plain install refuses a gateway or service account, and a fresh account may install', () => {
  assert.equal(userInstallRefusal(scratch()), undefined, 'fresh')
  const gw = scratch()
  put(path.join(gw.meshDir, 'node.json'), { intent: 'gateway' })
  assert.match(userInstallRefusal(gw)!, /gateway install/)
  const svc = scratch()
  put(path.join(svc.meshDir, 'node.json'), { host: '127.0.0.1', listen: false })
  assert.match(userInstallRefusal(svc)!, /service install/)
  const rec = scratch()
  writeInstallMode(rec.stateDir, { mode: 'service', alias: 'box-svc', port: 3022, peer: '127.0.0.1:3021', role: 'service', with: [] })
  assert.match(userInstallRefusal({ ...rec, hooked: true })!, /recorded as a service install/)
  const damaged = scratch()
  put(path.join(damaged.meshDir, 'node.json'), { alias: 'box-svc', port: 3022, host: '127.0.0.1', listen: false })
  assert.match(userInstallRefusal({ ...damaged, hooked: true })!, /hooks and a --service style node config/, 'hooks on a service account: a conflict, not a user')
  assert.match((resolveInstallMode({ ...damaged, hooked: true }) as { error: string }).error, /hooks and a --service style node config/)
  const damagedGw = scratch()
  put(path.join(damagedGw.meshDir, 'node.json'), { alias: 'pi-gw', port: 3021, host: '0.0.0.0', intent: 'gateway', listen: true })
  put(path.join(damagedGw.dataRoot, 'gateway', 'gateway.json'), { domain: 'home', peers: [] })
  assert.match(userInstallRefusal({ ...damagedGw, hooked: true })!, /hooks and a gateway node config/, 'hooks on a gateway: a conflict, not a user')
  assert.match((resolveInstallMode({ ...damagedGw, hooked: true }) as { error: string }).error, /hooks and a gateway node config/)
})

test('end to end: a gateway install records its mode, and a plain install over it is refused with no hooks written', () => {
  const { env, root } = isolatedEnv({ CKN_MESH_AUTOSTART: '0' })
  dirs.push(root)
  const run = (...args: string[]) =>
    spawnSync(path.join(REPO, 'node_modules', '.bin', 'tsx'), [path.join(REPO, 'bin', 'cortex-install.ts'), ...args], { env, cwd: REPO, encoding: 'utf-8' })
  const gw = run('--gateway', '--domain', 'home', '--alias', 'test-gw', '--port', '3099', '--no-mesh-start', '--single-user')
  assert.equal(gw.status, 0, gw.stderr || gw.stdout)
  const record = JSON.parse(fs.readFileSync(path.join(env.CKN_STATE_DIR!, 'install.json'), 'utf-8'))
  assert.deepEqual(record, { version: 1, mode: 'gateway', options: { domain: 'home', alias: 'test-gw', port: 3099 } })

  const plain = run('install', '--no-mesh-start', '--single-user')
  assert.equal(plain.status, 1)
  assert.match(plain.stderr, /recorded as a gateway install/)
  const settings = path.join(env.CLAUDE_CONFIG_DIR!, 'settings.json')
  assert.ok(!fs.existsSync(settings) || !/cortex-hook\.(ts|mjs)/.test(fs.readFileSync(settings, 'utf-8')), 'no hooks written')
})

test('end to end: a service install records its mode, and running it again keeps the same record', () => {
  const { env, root } = isolatedEnv({ CKN_MESH_AUTOSTART: '0' })
  dirs.push(root)
  const run = (...args: string[]) =>
    spawnSync(path.join(REPO, 'node_modules', '.bin', 'tsx'), [path.join(REPO, 'bin', 'cortex-install.ts'), ...args], { env, cwd: REPO, encoding: 'utf-8' })
  const args = ['--service', '--alias', 'box-svc', '--port', '3098', '--role', 'tracker', '--no-mesh-start', '--single-user']
  const first = run(...args)
  assert.equal(first.status, 0, first.stderr || first.stdout)
  const file = path.join(env.CKN_STATE_DIR!, 'install.json')
  const record = fs.readFileSync(file, 'utf-8')
  assert.deepEqual(JSON.parse(record), { version: 1, mode: 'service', options: { alias: 'box-svc', port: 3098, peer: '127.0.0.1:3021', role: 'tracker', with: [] } })
  const second = run(...args)
  assert.equal(second.status, 0, `a rerun joins members that already exist: ${second.stderr || second.stdout}`)
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf-8')), JSON.parse(record))
  assert.equal(run('install', '--no-mesh-start', '--single-user').status, 1, 'the plain install is refused on a service account')
})
