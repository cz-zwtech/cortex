/**
 * Strict mode, the publish gates' rules: what it must catch (the misses found in review), what it
 * must still pass for reasons that hold everywhere, and that the default rules memory
 * ingest uses are unchanged. Every fake value is built at run time, so this file holds none.
 */
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import test from 'node:test'

import { isMinified, scanFile, scanForSecrets } from '../core/secrets.js'

const strict = (text: string, path?: string) => scanForSecrets(text, { strict: true, ...(path ? { path } : {}) })
const kinds = (text: string, path?: string) => strict(text, path).map((f) => f.kind)

const BASE62 = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
const base62 = (n: number) => {
  // Mixed classes guaranteed, so a short draw is never all one case by chance.
  const body = [...randomBytes(n)].map((b) => BASE62[b % 62]).join('')
  return `a${'Z'}7${body}`.slice(0, n)
}
const hex = (n: number) => randomBytes(Math.ceil(n / 2)).toString('hex').slice(0, n)
const slashedBase64 = () => {
  for (;;) {
    const v = randomBytes(33).toString('base64')
    if (v.includes('/') && v.split('/').some((p) => p.length >= 16 && /[a-z]/.test(p) && /[A-Z]/.test(p) && /[0-9]/.test(p))) return v
  }
}
const ghToken = () => `gh${'p'}_${base62(36)}`
const jwt = () => `ey${'J'}${base62(20)}.${base62(30)}.${base62(30)}`
const armour = (edge: 'BEGIN' | 'END') => `-----${edge} OPENSSH PRIVATE ${'KEY'}-----`

// ── what strict mode catches that the default rules miss ────────────────────

test('a literal value after a credential name flags, short passwords and JSON included', () => {
  const pw = base62(10)
  for (const text of [`DB_PASSWORD=${pw}`, `{"password":"${pw}"}`, `password: "${pw}"`, `client_secret = '${pw}'`, `ApiKey := "${pw}"`]) {
    assert.deepEqual(kinds(text), ['named-value'], text.replace(pw, '<pw>'))
    assert.deepEqual(scanForSecrets(text), [], `the default rules are unchanged for ${text.replace(pw, '<pw>')}`)
  }
})

test('hex keys and UUIDs after a key name flag; bare hex stays a hash', () => {
  for (const n of [32, 40, 64]) assert.deepEqual(kinds(`API_KEY=${hex(n)}`), ['named-value'], `${n} hex`)
  assert.deepEqual(kinds(`HUB_TOKEN=${hex(64)}`), ['named-value'])
  for (const text of [`api_key: ${randomUUID()}`, `API_KEY=${randomUUID()}`, `"token": "${randomUUID()}"`]) assert.deepEqual(kinds(text), ['named-value'])
  assert.deepEqual(kinds(`commit ${hex(40)} and integrity sha256 ${hex(64)}`), [])
  assert.deepEqual(kinds(`request ${randomUUID()}`), [], 'a bare UUID is an id')
})

test('a key name alone needs a generated-looking value', () => {
  assert.deepEqual(kinds(`cacheKey = "${base62(24)}"`), ['named-value'])
  assert.deepEqual(kinds(`key: "user-settings"`), [])
  assert.deepEqual(kinds(`primary_key: id`), [])
})

test('webhook URLs flag', () => {
  const discord = `https://discord.com/api/webhooks/${'1'.repeat(1)}${hex(17).replace(/[a-f]/g, '7')}/${base62(60)}`
  const slack = `https://hooks.slack.com/services/T${base62(8).toUpperCase()}/B${base62(8).toUpperCase()}/${base62(24)}`
  assert.deepEqual(kinds(`post to ${discord}`), ['url-credential'])
  assert.deepEqual(kinds(slack), ['url-credential'])
  assert.deepEqual(kinds('see https://discord.com/developers/docs/resources/webhook'), [], 'a docs link is not a webhook')
})

test('base64 with a slash flags; a path does not', () => {
  assert.deepEqual(kinds(`value ${slashedBase64()}`), ['high-entropy'])
  assert.deepEqual(kinds('see src/servers/publisherCore.ts and /usr/local/lib/node_modules'), [])
})

test('only the exact published examples are exempt, not every value ending in EXAMPLE', () => {
  const real = `${ghToken()}EXAMPLE`
  assert.deepEqual(scanForSecrets(real), [], 'the default rule exempts it')
  assert.deepEqual(kinds(real), ['provider-prefix'])
  assert.deepEqual(kinds(`AWS documents ${'AKIAIOSFODNN7'}EXAMPLE`), [])
})

test('every match on a line is reported', () => {
  assert.equal(kinds(`${jwt()} ${jwt()}`).filter((k) => k === 'jwt').length, 2)
  assert.equal(scanForSecrets(`${jwt()} ${jwt()}`).filter((f) => f.kind === 'jwt').length, 1, 'the default rules report one per line')
})

test('a key block with no END line says so', () => {
  const key = (x: string) => strict(x).find((f) => f.kind === 'private-key')!
  assert.equal(key([armour('BEGIN'), base62(64), armour('END')].join('\n')).hint, 'private key block')
  assert.match(key([armour('BEGIN'), base62(64)].join('\n')).hint, /no END line/)
})

// ── what strict mode passes, for reasons that hold everywhere ───────────────

test('Claude Code ids are ids, exactly; the same shape after a key name is a value', () => {
  const id = () => base62(24)
  assert.deepEqual(kinds(`msg_${id()} toolu_${id()} srvtoolu_${id()} ${randomUUID()}:toolu_${id()}`), [])
  assert.deepEqual(kinds(`API_KEY=msg_${id()}`), ['named-value'])
  assert.deepEqual(kinds(`msg_${base62(30)}`), ['high-entropy'], 'a longer tail is not the id shape')
  assert.deepEqual(kinds(`msg_${ghToken()}`), ['high-entropy'], 'a provider token after msg_ still flags')
})

test('an alphabet written out in order is not a key', () => {
  assert.deepEqual(kinds('const JOIN_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"'), [])
  assert.deepEqual(kinds('const ALPHABET = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ0123456789"'), [])
})

test('format strings and single-character fills are placeholders; a run inside a value is not', () => {
  assert.deepEqual(kinds('const uri = format!("otpauth://totp/{}?secret={}&issuer={}", label, secret, issuer)'), [])
  assert.deepEqual(kinds('fmt.Sprintf("otpauth://totp/%s?secret=%s", label, secret)'), [])
  assert.deepEqual(kinds(`const TEST_SECRET = "${'0'.repeat(32)}"`), [])
  assert.deepEqual(kinds(`secret: "${'A'.repeat(32)}"`), [])
  assert.deepEqual(kinds(`sk${'_'}test_${'0'.repeat(24)}`), [], 'a fill after a known prefix')
  assert.deepEqual(kinds(`gh${'p'}_${base62(14)}${'A'.repeat(10)}${base62(12)}`), ['provider-prefix'])
})

test('references, types and code are not values', () => {
  const code = [
    'interface Login { password: string; token?: string; apiKey: Secret }',
    'const token = getToken(scope)',
    'password: opts.password,',
    "secret: process.env['HUB_SECRET'],",
    'api_key = os.environ["API_KEY"]',
    'DB_PASSWORD=$DB_PASSWORD',
    'author: Jane Doe',
    'tokenizer: "WordPieceTokenizer"',
    'password: <your password>',
    'token: ${{ secrets.GITHUB_TOKEN }}',
  ].join('\n')
  assert.deepEqual(strict(code), [])
})

test('a minified script judges no entropy, but name rules and fixed formats still flag, and the file is reported', () => {
  const minifiedLine = Array.from({ length: 60 }, () => `var ${base62(30)}=function(e){return e.${base62(28)}};`).join('')
  assert.ok(isMinified(minifiedLine, 'pages/vendor/gridstack/gridstack-all.js'))
  assert.ok(isMinified('x', 'vendor/gridstack.min.js'))
  assert.ok(!isMinified(minifiedLine), 'never by line length without a script, style or map file')
  assert.ok(!isMinified(minifiedLine, 'config/settings.json'))
  const r = scanFile(minifiedLine, { strict: true, path: 'vendor/x.js' })
  assert.deepEqual(r, { findings: [], entropySkipped: true })
  assert.deepEqual(kinds(`${minifiedLine}var t="${ghToken()}";`, 'vendor/x.min.js'), ['provider-prefix'])
  assert.deepEqual(kinds(`${minifiedLine}var c={password:"${base62(12)}"};`, 'vendor/x.min.js'), ['named-value'])
  const gridstack = 'this.engine.skipCacheUpdate=this._ignoreLayoutsNodeChange=!0 o=this._ignoreLayoutsNodeChange=!0'
  assert.deepEqual(kinds(`${minifiedLine}${gridstack}`, 'pages/vendor/gridstack/gridstack-all.js'), [])
})

test('a one-line JSON config with a password flags in full', () => {
  const config = `{"name":"svc",${Array.from({ length: 20 }, (_, i) => `"opt${i}":"${'v'.repeat(20)}"`).join(',')},"password":"${base62(14)}"}`
  assert.deepEqual(kinds(config, 'config/service.json'), ['named-value'])
})

// ── name rules by file kind (code judges only quoted values) ────────────────

test('in code only a quoted literal is a value; in config files an unquoted one is too', () => {
  const pw = `pw${base62(10)}`
  assert.deepEqual(kinds('let token = next_token;\nlet password = read_pw()?;', 'src/auth.rs'), [])
  assert.deepEqual(kinds(`password = ${pw}`, 'src/settings.py'), [])
  assert.deepEqual(kinds(`password = "${pw}"`, 'src/settings.py'), ['named-value'])
  assert.deepEqual(kinds(`password: ${pw}`, 'deploy/values.yaml'), ['named-value'])
  assert.deepEqual(kinds(`DB_PASSWORD=${pw}`, '.env'), ['named-value'])
  assert.deepEqual(kinds(`export API_TOKEN=${pw}`, 'scripts/run.sh'), ['named-value'])
  assert.deepEqual(kinds(`password = "${pw}"`, 'conf/app.toml'), ['named-value'])
  assert.deepEqual(kinds('password: hunter', 'deploy/values.yaml'), [], 'a bare word is a value only with a digit or symbol')
})

test('whole name parts, and the values that are never values', () => {
  const lines = [
    'author: Jane Doe',
    '"author": "jdoe2024x"',
    'authority = "https-only"',
    'max_tokens = 200000',
    'dailyTokenCap: 600_000',
    `PWD=${['', 'home', 'example', 'project'].join('/')}`,
    '"password": "Password"',
    'token: true',
    'tokenizer = "WordPiece2Tokenizer"',
  ]
  for (const l of lines) assert.deepEqual(kinds(l, 'settings.yaml'), [], l)
})

test('passphrase, Bearer, XML, secret_id and a literal inside a call flag', () => {
  assert.deepEqual(kinds(`passphrase: "${base62(20)}"`, 'a.yaml'), ['named-value'])
  assert.deepEqual(kinds(`curl -H "Authorization: Bearer ${base62(40)}"`, 'run.sh'), ['named-value'])
  assert.deepEqual(kinds(`<password>${base62(12)}</password>`, 'conf.xml'), ['named-value'])
  assert.deepEqual(kinds(`secret_id: ${randomUUID()}`, 'role.yaml'), ['named-value'])
  assert.deepEqual(kinds(`const apiKey = decode("${base62(20)}")`, 'src/a.ts'), ['named-value'])
})

test('OpenBao service tokens and Telegram bot tokens flag', () => {
  assert.deepEqual(kinds(`token hv${'s'}.${base62(90)}`), ['provider-prefix'])
  const bot = `${'1'}${'2345678'}9:${base62(35)}`
  assert.deepEqual(kinds(`bot ${bot}`), ['provider-prefix'])
})

test('base64 keys with slashes are caught across thousands of random keys; paths pass', () => {
  let keys = 0
  let caught = 0
  while (keys < 3000) {
    const v = randomBytes(30).toString('base64')
    if (!v.includes('/')) continue
    keys++
    if (strict(`value ${v}`).length) caught++
  }
  assert.ok(caught / keys >= 0.99, `${caught} of ${keys}`)
  for (const p of ['src/servers/publisherCore', 'usr/local/lib/node2', 'docs/cortex/v2/Readme', 'api/v1/Users/Profile'])
    assert.deepEqual(kinds(`see ${p}`), [], p)
})

// ── game-dev's hand-checked samples (Hardpoint 188c6ce, CIC 00cd7ea): none is a secret ──

test("game-dev's false positives pass in strict mode with no allow entry", () => {
  const samples: [string, string][] = [
    ['crates/fleet-proto/src/invite.rs', '    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";'],
    ['crates/sc-capture/src/win/mod.rs', 'use windows::Graphics::Capture::Direct3D11CaptureFramePool;'],
    ['crates/sc-capture/src/win/mod.rs', '    let pool = Direct3D11CaptureFramePool::CreateFreeThreaded('],
    ['crates/sc-capture/src/win/win32.rs', 'use windows::Win32::System::WinRT::Direct3D11::CreateDirect3D11DeviceFromDXGIDevice;'],
    ['crates/sc-capture/src/win/win32.rs', '    let device: IDirect3DDevice = unsafe { CreateDirect3D11DeviceFromDXGIDevice(&dxgi) }?.cast()?;'],
    ['crates/sc-service/src/fleet/cic.rs', '            with("https%3A%2F%2F%5B%3A%3A1%5D%3A8443").as_deref(),'],
    ['crates/sc-service/src/fleet/cic.rs', '            "https%3A%2F%2Fuser%3Apass%40cic.example.org",'],
    ['crates/sc-service/src/fleet/cic.rs', '        let twice = format!("{BASE}&portal=https%3A%2F%2Fa.org&portal=https%3A%2F%2Fb.org");'],
    ['crates/cic-relay/src/totp.rs', '        "otpauth://totp/{}:{}?secret={}&issuer={}&algorithm=SHA1&digits={DIGITS}&period={}",'],
    ['crates/cic-relay/src/totp.rs', '        assert!(uri.starts_with("otpauth://totp/Test%20CIC:ops?secret=AAAA"));'],
  ]
  for (const [path, line] of samples) assert.deepEqual(strict(line, path), [], `${path}: ${line.trim()}`)
})

test('the exemptions switch off entropy only: the same shapes after a credential name, or with a real credential, still flag', () => {
  assert.deepEqual(kinds(`password = "${'Direct3D11'}CaptureFramePool"`, 'a.toml'), ['named-value'])
  assert.deepEqual(kinds(`secret: "${BASE62.slice(26, 52)}"`, 'a.yaml'), ['named-value'])
  assert.deepEqual(kinds(`"https%3A%2F%2Fuser%3A${base62(14)}%40db.internal.lan"`, 'src/a.rs'), ['url-credential'])
  assert.deepEqual(kinds(`otpauth://totp/x?secret=${base62(16)}`), ['url-credential'])
  assert.deepEqual(kinds(`otpauth://totp/x?secret=${base62(16)}%s`), ['url-credential'], 'a literal with %s on the end is a literal')
  assert.deepEqual(kinds(['Alpha1', 'Bravo2', 'Charlie3', 'Delta4', 'Echo5'].join('')), ['high-entropy'], 'joined words with digits stay random')
})

test('private addresses flag; documentation ranges, loopback and the Docker bridge gateway pass', () => {
  const ip = (...p: number[]) => p.join('.')
  const anyPrivate = ip(10, 117, 3, 9)
  for (const a of [anyPrivate, ip(172, 16, 5, 4), ip(172, 31, 255, 1), ip(192, 168, 1, 50), ip(100, 101, 102, 103), `${ip(10, 0, 0, 0)}/8`, ['fd12', '3456', '789a', '', '1'].join(':')])
    assert.deepEqual(kinds(`host ${a}`, 'docs/setup.md'), ['private-address'], a)
  assert.deepEqual(kinds(`service at http://${anyPrivate}:9000/x`, 'docs/setup.md'), ['private-address'], 'inside a URL too')
  for (const a of ['192.0.2.10', '198.51.100.7', '203.0.113.0/24', '2001:db8::1', '127.0.0.1', '0.0.0.0', '8.8.8.8', '172.32.0.1', '100.128.0.1'])
    assert.deepEqual(kinds(`host ${a}`, 'docs/setup.md'), [], a)
  assert.deepEqual(kinds('   -e CIC_BEHIND_TLS_PROXY=true -e CIC_TRUSTED_PROXY=172.17.0.1 \\', 'docs/wiki/Hosting-and-deployment.md'), [])
  assert.deepEqual(kinds('version 1.10.0.3.2 and build 10.1.2.3.4'), [], 'a dotted run inside a longer one is a version')
  assert.deepEqual(scanForSecrets(`host ${anyPrivate}`), [], 'the default rules do not judge addresses')
  assert.deepEqual(kinds('unique-local (fc00::/7) addresses', 'docs/a.md'), [], "the range's own name")
  assert.deepEqual(kinds('const u = `https://login.vendor-x.io/cb?token=${token}`', 'src/a.ts'), [], 'interpolation in a URL')
})

test('lookup ids and paths that read as words are not keys; a passphrase of words still is', () => {
  for (const l of ['"key": "items_commodities_agriculturalGoods"', '"string_key": "Pyro5c_Outpost_col_s_drlct_otpst_occ_001"', "const DRAWING_KEY = 'hp.fileWidget.drawing'", 'key = ChaCha20-Poly1305(W, nonce)'])
    assert.deepEqual(kinds(l, 'data/a.json'), [], l)
  assert.deepEqual(kinds('let profile = folder.join("LIVE/USER/Client/0/Profiles/default");', 'src/a.rs'), [])
  assert.deepEqual(kinds(`cacheKey = "${base62(24)}"`, 'src/a.ts'), ['named-value'], 'a generated value after a key name')
  assert.deepEqual(kinds(`"passphrase": "${'alpha'}-bravo"`, 'src/a.rs'), ['named-value'], 'words after a strong name are a value')
})

// ── review probes (22 Dec), every value built here ─

const word = (n: number) => [...randomBytes(n)].map((b) => 'abcdefghijklmnopqrstuvwxyz'[b % 26]).join('')
const pw = () => `${base62(10)}!`
const pascal = (w: string) => w[0]!.toUpperCase() + w.slice(1)

test('every way of writing a password in the gate probes flags', () => {
  const p = pw()
  const cases: [string, string][] = [
    [`DB_PASSWORD=${p}`, '.env'],
    [`{"password":"${p}"}`, 'c.json'],
    [`HUB_KEY=${hex(64)}`, '.env'],
    [`const password: string = "${p}"`, 'a.ts'],
    [`password: str = "${p}"`, 'a.py'],
    [`const TOKEN: &str = "${p}";`, 'a.rs'],
    [`password = "${word(7)} ${word(5)} ${word(7)} 9"`, 'a.py'],
    [`password = "${base62(4)}(9x,${base62(3)}!2"`, 'a.py'],
    [`password = "$${base62(10)}"`, 'a.py'],
    [`password = "@${base62(9)}!"`, 'a.py'],
    [`password = "&${base62(9)}"`, 'a.ts'],
    [`DB_PASSWORD=*${base62(9)}`, '.env'],
    [`password = "~${base62(9)}"`, 'a.py'],
    [`DB_PASS=${p}`, '.env'],
    [`smtp_pw: ${p}`, 'c.yaml'],
    [`API_TOKEN_PROD=${p}`, '.env'],
    [`password1 = "${p}"`, 'a.py'],
    [`SECRET_KEY_BASE=${p}`, '.env'],
    [`tokens = ["${p}"]`, 'a.py'],
    [`DB_PASSWORD=${word(14)}`, '.env'],
    [`DB_PASSWORD=${base62(6)}.${word(8)}`, '.env'],
    [`DB_PASSWORD=${word(6).toUpperCase()}_2024`, '.env'],
    [`DB_PASSWORD=${word(6).toUpperCase()}_${word(4).toUpperCase()}_2024`, '.env'],
    [`password = "${base62(4)}-my-token"`, 'a.py'],
    [`password = "My${pascal(word(5))}SecretToken"`, 'a.py'],
    [`const s = "{\\"password\\":\\"${p}\\"}"`, 'a.ts'],
    [`Authorization: Basic ${Buffer.from(`admin:${p}`).toString('base64')}`, 'a.md'],
    [`curl -u admin:${p} https://api.example.net/x`, 'a.md'],
    [`const token = process.env.TOKEN || "${p}"`, 'a.ts'],
    [`TOKEN=\${TOKEN:-${p}}`, 'a.sh'],
    [`token = os.getenv("TOKEN", "${p}")`, 'a.py'],
    [JSON.stringify({ note: 'x '.repeat(300), password: p }), 'c.json'],
    [`password: ${p}`, 'Dockerfile'],
    [`pin_password = "${String((randomBytes(4).readUInt32BE() % 90000000) + 10000000)}"`, 'a.py'],
    [`https://login.vendor-x.io/oauth?client_secret=${base62(24)}`, 'a.md'],
    [`https://login.vendor-x.io/oauth?refresh_token=${base62(24)}`, 'a.md'],
    [`HUB_SHARED=${hex(64)}`, '.env'],
    [`shared: ${hex(64)}`, 'c.yaml'],
  ]
  for (const [text, path] of cases) assert.ok(kinds(text, path).length >= 1, `${path}: ${text.replace(p, '<pw>')}`)
})

test('the name rule still passes references, counts, field names and hashes', () => {
  const cases: [string, string][] = [
    ['password: $DB_PASSWORD', 'c.yaml'],
    ['DB_PASSWORD=${DB_PASSWORD}', '.env'],
    ['token: next_token', 'a.ts'],
    ['max_tokens = 200000', 'a.py'],
    ['password_min_length: 12', 'c.yaml'],
    ['"apiKey": "api-key"', 'c.json'],
    ['password: /run/secrets/db_password', 'c.yaml'],
    ['password: ~/.config/app/password', 'c.yaml'],
    ['TOKEN_VAR: API_TOKEN', 'c.yaml'],
    [`checksum = "${hex(64)}"`, 'Cargo.lock.toml'],
    [`rev: ${hex(40)}`, 'pre-commit.yaml'],
    ['version = "10.2.0.1"', 'Cargo.toml'],
    ['Authorization: Basic', 'a.md'],
    ['sort -u a:b', 'a.sh'],
  ]
  for (const [text, path] of cases) assert.deepEqual(kinds(text, path), [], `${path}: ${text}`)
})

test('URL-safe random keys flag whole; ids that read as words do not', () => {
  let missed = 0
  for (let i = 0; i < 2000; i++) if (kinds(`x: ${randomBytes(24).toString('base64url')}`, 'a.md').length === 0) missed++
  assert.ok(missed <= 40, `${missed} of 2000 URL-safe keys missed`)
  for (const id of ['precompact-5cd9b882-2026-10-13T12-30-37-732Z', 'Pyro5c_Outpost_col_s_drlct_otpst_occ_001', 'my-long_function-name2-v3'])
    assert.deepEqual(kinds(`x: ${id}`, 'a.md'), [], id)
})

test('one line of 1 MB is read in linear time', () => {
  const lines = ['a'.repeat(1 << 20), `a${' '.repeat(1 << 20)}`, `x="data:image/png;base64,${randomBytes(768 * 1024).toString('base64')}"`, `${'ab_'.repeat(350000)}=x`]
  for (const line of lines) {
    const t = performance.now()
    strict(line, 'a.svg')
    const ms = performance.now() - t
    assert.ok(ms < 2000, `${line.slice(0, 12)}… took ${Math.round(ms)} ms`)
  }
})

test('the stricter name rule passes what the four trees hold that is not a value', () => {
  const cases: [string, string][] = [
    ['"key": "items_commodities_ammocrate,P"', 'data/c.json'],
    ['pub const UNKNOWN_KEY: &str = "is not a key of widget format 1";', 'src/keys.rs'],
    ['WrongPassphrase => "The game refused the passphrase, or none is set. Copy it from the game.",', 'src/g.rs'],
    ['"secrets": "Secrets are refused; set bao: true for the shared login.",', 'policy.py'],
    ['"@inquirer/password": "^4.0.23",', 'package-lock.json'],
    ['pw: "W - 2 * pad - rowsW - (small ? 0 : 8)",', 'tools/body.js'],
    ['"authorization_credentials": "$GF_ALERT_RELAY_TOKEN",', 'gen.py'],
    ['BAO_SECRETS = ("bao_role_id", "bao_secret_id")', 'policy.py'],
    ['- Passwords: argon2id, 12 characters or more', 'docs/a.md'],
    ["S.token = html.match(/const TOKEN = '([0-9a-f]{64})'/)?.[1];", 'a.test.mjs'],
    [`const GENERAL_TOKEN: &str = "${'TEST'.repeat(10)}TEQ";`, 'examples/relay.rs'],
    ['"ANVL_C8X_Pisces_Expedition": {', 'data/grids.json'],
    ['/// `cic-backup-20261122T203000Z`: UTC to the second', 'src/backup.rs'],
    ['"M12 2a10 10 0 1 0 0 20zm0 4a6 6 0 1 1 0 12zm-1 2v3H8v2h3v3h2v-3h3v-2h-3V8z"', 'src/html.rs'],
    ['z.wrapping_mul(0xBF58_476D_1CE4_E5B9);', 'src/lib.rs'],
    ['"pattern": "^[MLHVCSQTAZmlhvcsqtaz0-9eE .,+-]+$"', 'schema.json'],
  ]
  for (const [text, path] of cases) assert.deepEqual(kinds(text, path), [], `${path}: ${text}`)
  assert.deepEqual(kinds(`password = "${word(7)} ${word(6)} ${word(7)} ${word(5)}"`, 'a.py'), ['named-value'], 'a passphrase of words is not prose')
})

test('trailing words, symbol starts, letters only, short Bearer, a value on the next line, weak names', () => {
  const v = base62(20)
  for (const n of ['DB_PASSWORD_PROD', 'GITHUB_TOKEN_2', 'secretValue', 'apiKeyProd', 'TOKEN_STAGING', 'password_old', 'client_secret_dev', 'authTokenValue', 'API_KEY_BACKUP']) {
    assert.deepEqual(kinds(`${n}=${v}`, '.env'), ['named-value'], `${n} in .env`)
    assert.deepEqual(kinds(`const ${n} = "${v}"`, 'a.ts'), ['named-value'], `${n} in code`)
  }
  for (const start of ['$', '%', '@', '&', '*', '/', '~', '?', '-a', './'])
    assert.ok(kinds(`password = "${start}${base62(12)}"`, 'a.py').length >= 1, `starts with ${start}`)
  assert.deepEqual(kinds(`db_password: ${word(15)}`, 'c.yaml'), ['named-value'], 'letters only, unquoted')
  assert.deepEqual(kinds('db_password: required', 'c.yaml'), [], 'a not-a-value word')
  assert.deepEqual(kinds('There is no per-event token: Hardpoint is the client', 'PROTOCOL.md'), [], 'prose in Markdown')
  assert.deepEqual(kinds(`Authorization: Bearer ${base62(10)}`, 'a.md'), ['named-value'])
  assert.deepEqual(kinds(`password: >-\n  ${v}`, 'c.yaml'), ['named-value'], 'YAML block scalar')
  assert.deepEqual(kinds(`password = (\n    "${v}"\n)`, 'a.py'), ['named-value'], 'Python parenthesis')
  assert.deepEqual(kinds('password: >-\n  ${DB_PASSWORD}', 'c.yaml'), [], 'a reference on the next line')
  for (const n of ['session', 'cookie', 'signature', 'salt']) assert.deepEqual(kinds(`${n}: ${hex(32)}`, 'c.yaml'), ['named-value'], n)
  assert.deepEqual(kinds('run with --verbose and -v', 'a.md'), [])
})

test('one line of 200,000 characters, in five shapes, is read in linear time', () => {
  const shapes = [hex(200000), randomBytes(150000).toString('base64url'), 'abc.def.'.repeat(25000), 'a'.repeat(200000), base62(200000), 'a-'.repeat(100000), 'a.'.repeat(100000), 'curl '.repeat(40000), 'ab1.cd2.'.repeat(25000), 'abc-def-'.repeat(25000)]
  for (const line of shapes) {
    const t = performance.now()
    strict(line, 'data/a.json')
    const ms = performance.now() - t
    assert.ok(ms < 1500, `${line.slice(0, 8)}… took ${Math.round(ms)} ms`)
  }
})

test('the second delta: 0x keys, the env rule first, sentences, and the should list', () => {
  const p = pw()
  const key = `0x${hex(64)}`
  assert.deepEqual(kinds(`PRIVATE_KEY=${key}`, '.env'), ['named-value'])
  assert.deepEqual(kinds(`const k = "${key}"`, 'a.ts'), ['high-entropy'], 'unnamed 0x key')
  assert.deepEqual(kinds(`{"signer": "${key}"}`, 'c.json'), ['high-entropy'])
  assert.deepEqual(kinds(`const MASK = 0x${hex(16)}; const ADDR = "0x${hex(40)}"`, 'a.ts'), [], 'masks and 160-bit addresses')
  for (const v of [`$${word(9)}`, `'$${word(9)}'`, `${base62(3)}[${base62(4)}]*024`, `${base62(3)}{{${base62(7)}`, `"the cat is on my roof 42"`])
    assert.deepEqual(kinds(`DB_PASSWORD=${v}`, '.env'), ['named-value'], `.env: ${v}`)
  assert.deepEqual(kinds('DB_PASSWORD=$DB_PASSWORD_FROM_VAULT', '.env'), [], 'an exact reference')
  for (const v of ['mary had a little lamb in the snow 1987', 'this is our house and the dog barks'])
    assert.deepEqual(kinds(`wifi_password: "${v}"`, 'c.yaml'), ['named-value'], v)
  assert.deepEqual(kinds('password_help: "Enter the password for your account"', 'i18n/en.yaml'), [], 'help text')
  assert.deepEqual(kinds(`password = "1.2.3-${base62(10)}"`, 'a.py'), ['named-value'], 'a version prefix')
  assert.deepEqual(kinds(`password = "${base62(3)}[${base62(4)}]*${base62(3)}"`, 'a.py'), ['named-value'], 'brackets inside')
  assert.deepEqual(kinds('version = "1.2.0-rc.1"', 'a.toml'), [])
  for (const [t, f] of [[`PGPASSWORD=${p}`, '.env'], [`TOKEN_V2=${p}`, '.env'], [`export DB_PASSWORD=${word(14)}`, '.envrc'], [`cfg["password"] = "${p}"`, 'a.ts'], [`if (password === "${p}")`, 'a.ts'], [`POSTGRES_PASSWORD: ${word(7)}`, 'compose.yaml']] as [string, string][])
    assert.deepEqual(kinds(t, f), ['named-value'], `${f}: ${t.replace(p, '<pw>')}`)
  for (const v of ['changeme', 'your-api-key-here']) assert.deepEqual(kinds(`API_KEY=${v}`, '.env.example'), [], v)
  assert.deepEqual(kinds('password: !vault |', 'vars.yaml'), [])
  assert.deepEqual(kinds(`password = "${base62(3)} + ${base62(3)} - ${base62(3)}"`, 'a.py'), ['named-value'], 'operators but no number')
  assert.deepEqual(kinds(`password = "Hun\${${base62(9)}"`, 'a.py'), ['named-value'], 'an unclosed interpolation')
  assert.deepEqual(kinds(`password = "$${word(6).toUpperCase()}2024"`, 'a.ts'), ['named-value'], 'capitals and digits after $')
})

test('the next line in code takes only a quoted literal; Bearer as a word is prose', () => {
  assert.deepEqual(kinds('const token = (\n  await getToken()\n)', 'a.ts'), [])
  assert.deepEqual(kinds('const token = (\n  props.user.session ?? null\n)', 'a.ts'), [])
  assert.deepEqual(kinds(`const password =\n  "${base62(14)}";`, 'a.ts'), ['named-value'], 'a formatter-broken line')
  assert.deepEqual(kinds(`let password =\n    "${base62(14)}".to_owned();`.replace('.to_owned()', ''), 'a.rs'), ['named-value'])
  assert.deepEqual(kinds(`password: |2-\n  ${base62(14)}`, 'c.yaml'), ['named-value'])
  assert.deepEqual(kinds(`password: |  # the db login\n  ${base62(14)}`, 'c.yaml'), ['named-value'])
  assert.deepEqual(kinds('password:\n  user: admin', 'c.yaml'), [], 'a mapping is not a value')
  assert.deepEqual(kinds('Use Bearer Authentication for the API.', 'docs/a.md'), [])
})

test('code on the next line, counts, parsers, labels, YAML and JSON next lines', () => {
  assert.deepEqual(kinds('const token = (\n  await getToken()\n)', 'a.ts'), [])
  assert.deepEqual(kinds('password = \\\n    getpass.getpass()', 'a.py'), [])
  assert.deepEqual(kinds(`password = \\\n    "${base62(14)}"`, 'a.py'), ['named-value'])
  assert.deepEqual(kinds('MAX_TOKENS=200000', '.env'), [])
  assert.deepEqual(kinds('if (token === "return") {', 'parser.ts'), [])
  assert.deepEqual(kinds(`if (password === "${pw()}") {`, 'a.ts'), ['named-value'])
  assert.deepEqual(kinds('label_password: Passwort eingeben', 'locales/de.yaml'), [])
  assert.deepEqual(kinds('passwordHint: "Mindestens zwölf Zeichen"', 'locales/de.json'), [])
  assert.deepEqual(kinds(`password:\n  ${base62(14)}`, 'c.yaml'), ['named-value'], 'YAML plain scalar on the next line')
  assert.deepEqual(kinds('password:\n  user: admin\n  file: /run/secrets/db', 'c.yaml'), [], 'a mapping')
  assert.deepEqual(kinds('passwords:\n  - admin', 'c.yaml'), [], 'a list')
  assert.deepEqual(kinds(`{\n  "password":\n    "${base62(14)}"\n}`, 'c.json'), ['named-value'], 'JSON on the next line')
  assert.deepEqual(kinds(`password: ${word(7)} ${word(6)} ${word(8)} ${word(5)}`, 'c.yaml'), ['named-value'], 'an unquoted passphrase in YAML')
  assert.deepEqual(kinds('password: required # set at deploy', 'c.yaml'), [])
  assert.deepEqual(kinds('"email.invalid_or_expired_reset_token": "Der Link ist abgelaufen."', 'locales/de.json'), [], 'a message id')
  assert.deepEqual(kinds('"profile_badge.operator_pass": "Αν η {name} δεν ισχύει."', 'locales/el.json'), [], 'a translated message')
  assert.deepEqual(kinds(`new_password = "${word(7)} ${word(5)} ${word(6)}"`, 'a.py'), ['named-value'], 'words with no end mark')
  assert.deepEqual(kinds('msgstr "Error: {errorAsErrorMessageI18nMsgUnknownError}"', 'locales/ar/messages.po'), [], 'a placeholder name')
  assert.deepEqual(kinds('\tVoiceEngineV2OperationId,', 'src/events.ts'), [], 'an identifier of words')
  assert.deepEqual(kinds(`example.dev/mod v0.32.0 h1:${randomBytes(32).toString('base64')}`, 'go.sum'), [], "go.sum's h1: hash")
  assert.deepEqual(kinds(`msgstr "Error: {${base62(38)}}"`, 'locales/ar/messages.po'), ['high-entropy'], 'a random value in braces')
  assert.deepEqual(kinds('"profile_badge.operator_pass": "Operator",', 'locales/en.json'), [], 'a label from the name')
  assert.deepEqual(kinds('formatter-broken `password =` lines included), YAML block headers and `x`', 'CHANGELOG.md'), [], 'between two code spans')
  assert.deepEqual(kinds(`"profile_badge.operator_pass": "${'\u0410'}\u043f\u0435\u0440\u0430\u0442\u0430\u0440",`, 'locales/be.json'), [], 'a translated word')
  assert.deepEqual(kinds('msgstr "\u901a\u8a71\u4e2d\u306eiPhone15Pro\u5168\u54e1\u304c\u3001\u6700\u5927\u30bd\u30fc\u30b9\u89e3\u50cf\u5ea6"', 'locales/ja/messages.po'), [], 'Japanese with no spaces')
  assert.deepEqual(kinds(`msgstr "\u901a\u8a71${base62(30)}\u5168\u54e1"`, 'locales/ja/messages.po'), ['high-entropy'], 'a key inside Japanese text')
})

test('a long run of spaces around a next-line value is read in linear time', () => {
  const run = ' '.repeat(200000)
  for (const text of [`password =${run}x`, `password =\n""${run}x`, `password =\n${run}x`, `password:${run}x`, `password: |${run}x`]) {
    const t = performance.now()
    strict(text, 'a.ts')
    strict(text, 'c.yaml')
    const ms = performance.now() - t
    assert.ok(ms < 1500, `${JSON.stringify(text.slice(0, 14))}… took ${Math.round(ms)} ms`)
  }
})

test('text words only at the end of a name, comparisons and labels narrowed', () => {
  const w = word(12)
  for (const n of ['HELP_DESK_PASSWORD', 'MESSAGE_BUS_PASSWORD', 'TEXT_GATEWAY_PASSWORD']) assert.deepEqual(kinds(`${n}=${w}`, 'app.env'), ['named-value'], n)
  assert.deepEqual(kinds(`message_bus_password: ${w}`, 'c.yaml'), ['named-value'])
  assert.deepEqual(kinds(`const helpDeskPassword = "${w}"`, 'a.ts'), ['named-value'])
  assert.deepEqual(kinds('PASSWORD_HINT=Twelve letters or more', 'app.env'), [])
  assert.deepEqual(kinds(`if (password === "${w}") {`, 'a.ts'), ['named-value'], 'a one-word comparison under a password name')
  assert.deepEqual(kinds('postgres_password: postgres', 'c.yaml'), ['named-value'], 'a default equal to a word of the name')
  assert.deepEqual(kinds('"password": "Password"', 'c.json'), [], 'a capitalised label')
})

test('a repeated YAML block opener ending in a carriage return or U+2028 is read in linear time', () => {
  for (const end of ['\r', '\u2028', '\u2029']) {
    const text = `${'a: | # '.repeat(30000)}${end}`
    const t = performance.now()
    strict(text, 'c.yaml')
    strict(`${text}\nb: 1`, 'c.yaml')
    const ms = performance.now() - t
    assert.ok(ms < 1500, `${JSON.stringify(end)} took ${Math.round(ms)} ms`)
  }
  assert.deepEqual(kinds(`password: |\r\n  ${base62(14)}\r\n`, 'c.yaml'), ['named-value'], 'Windows line ends')
})

test('a long run of carriage returns, line separators or closing marks is read in linear time', () => {
  const runs = ['\r'.repeat(200000) + 'x', '\u2028'.repeat(200000) + 'x', `https://x.io/${')'.repeat(200000)}x`, `password = "a${'!'.repeat(200000)}x"`]
  for (const text of runs) {
    const t = performance.now()
    strict(text, 'c.yaml')
    strict(text, 'a.ts')
    const ms = performance.now() - t
    assert.ok(ms < 1500, `${JSON.stringify(text.slice(0, 6))}… took ${Math.round(ms)} ms`)
  }
})
