/**
 * The secret gate — the only step permitted between arrival and the journal
 * append.
 *
 * Everything else in ingest happens strictly AFTER the append, because past
 * that point nothing can lose text. This runs BEFORE it, because the journal is
 * precisely the thing you cannot take content back out of: once a credential is
 * appended and replicated, every remaining option is damage limitation rather
 * than prevention.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * BLOCK, NEVER WARN-AND-APPEND
 *
 * Warn-and-append is the tempting design and it is wrong in a specific way: it
 * puts the bytes in the durable, replicated log while the warning waits to be
 * read. The warning is asynchronous; the exposure is not.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * MATCH VALUES, NOT KEY NAMES
 *
 * A name-matching scanner quarantines the DOCUMENTATION of a secrets system
 * while the actual secrets flow past it. This fleet's memories legitimately
 * discuss BAO_SECRET_ID, BAO_ROLE_ID, ANTHROPIC_API_KEY and token paths BY NAME
 * — that is what a memory about the secrets architecture IS.
 *
 * And the cost of a false positive is worse than annoyance. A noisy quarantine
 * stops being read; once it does, real secrets sit unsynced in scratchpads and
 * so does everything caught alongside them, so the user's memory silently stops
 * working and NOTHING REPORTS IT. A false positive converts into a silent
 * recall gap, which is the failure this architecture is least able to detect.
 * Tune conservatively, and surface the quarantine depth in `status`.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * PROVENANCE: this reuses V1's detector (server/sharedMind.ts:191-221) and
 * RE-DERIVES its exclusions. Detection logic travels across corpora; exclusions
 * encode assumptions about what the text IS, and those do not. V1's list was
 * tuned against MCP config env records, where a URL is a service endpoint — see
 * §URLs below for why that exclusion is actively backwards here.
 */

export type SecretFinding = {
  /** What kind of match. Never the matched value. */
  kind: 'provider-prefix' | 'private-key' | 'jwt' | 'url-credential' | 'high-entropy' | 'named-value' | 'private-address'
  /**
   * Only when asked for (explain): the flagged token's SHAPE, never the token: its first
   * two characters, its length and the character classes in it. Enough to tell an
   * identifier from a key without the value leaving.
   */
  shape?: string
  /** 1-indexed line, so a human can find it in their scratchpad. */
  line: number
  /**
   * A short, NON-REVEALING description. This travels into logs and status
   * output, so it must never carry the matched text — a finding that quotes the
   * secret is the leak it exists to prevent, one layer over.
   */
  hint: string
}

export type ScanOptions = {
  explain?: boolean
  /**
   * The publish gates' rules: misses cost more than noise there. Adds a literal value after a
   * credential name, webhook URLs, base64 with / or +, every match on a line, and narrows the
   * EXAMPLE exemption; skips harness ids, alphabets, format placeholders, single-character fills,
   * and entropy in minified files. Memory ingest and capture keep the default rules.
   */
  strict?: boolean
  /** The file's repo path, used only to recognise a minified file. It never exempts anything. */
  path?: string
}

/** Known credential shapes. Prefix matching is cheap and near-zero false positive. */
const PROVIDER_PREFIXES = [
  'sk-',
  'sk_live_',
  'sk_test_',
  'rk_live_',
  'xoxb-',
  'xoxp-',
  'xapp-',
  'ghp_',
  'gho_',
  'ghu_',
  'ghs_',
  'ghr_',
  'github_pat_',
  'glpat-',
  'AKIA',
  'ASIA',
  'AIza',
  'ya29.',
  'hvs.',
  'hvb.',
  'npm_',
  'dop_v1_',
  'shpat_',
]

const PRIVATE_KEY_ARMOUR = /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----/
const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/

/**
 * Placeholders and shell forms. These are how a memory legitimately TALKS about
 * a secret without containing one, and they are the single biggest source of
 * false positives in prose that documents a secrets system.
 */
/**
 * Providers' published example credentials, quoted in docs and in notes about
 * detection rules: AWS's AKIAIOSFODNN7EXAMPLE and its secret ending EXAMPLEKEY,
 * and the like. A generated key does not end in a dictionary word.
 */
const DOCUMENTED_EXAMPLE = /EXAMPLE(?:KEY)?$/

const PLACEHOLDER = /^\$\{.*\}$|^\$\(.*\)$|^<.*>$|^\.\.\.$|^x{8,}$|^\*{4,}$/i

/** Words that look high-entropy to a machine and are ordinary to a human. */
const looksLikeHash = (t: string) => /^[a-f0-9]{7,40}$/i.test(t) // git sha, md5 in prose
const looksLikePath = (t: string) => t.includes('/') || t.includes('\\')

/**
 * V1's entropy proxy: long, mixed case, contains digits, no whitespace.
 *
 * Kept as-is. It is a proxy rather than a real entropy calculation, and that is
 * fine — the point is a conservative catch, not a classifier.
 */
const isHighEntropyRun = (t: string): boolean =>
  t.length >= HIGH_ENTROPY_RUN && /[a-z]/.test(t) && /[A-Z]/.test(t) && /[0-9]/.test(t) && !/\s/.test(t)

/**
 * Entropy is judged per RUN, not per token.
 *
 * Scoring the whole token quarantined 17% of a real laptop corpus. The hits
 * were names, not values: checkpoint slugs with an ISO timestamp
 * (`precompact-5cd9b882-2026-10-13T12-30-37-732Z`), code identifiers joined by
 * `_` and `.`, dotted module paths. Each is long and mixed-case only because
 * short pieces are glued together. A credential is one long unbroken run of
 * base62, so splitting on the joiners keeps every real shape and drops the
 * glued-names class whole.
 */
const HIGH_ENTROPY_RUN = 24
const JOINERS = /[-_.:]+/
const isHighEntropy = (t: string): boolean => t.split(JOINERS).some((run) => isHighEntropyRun(run) && !isCamelIdentifier(run))

/**
 * A code identifier written in CamelCase (a cited API class, such as a vision framework request) is
 * long and mixed-case with a digit, like a credential, but it reads as whole words. Split it into
 * its pieces without backtracking: it is a name when the pieces rebuild it exactly, at least three
 * are capitalised words, and at most two are short acronyms or numbers (3D, V2, URL). A random base62
 * run breaks into one-letter lowercase pieces at once and never passes.
 */
const isCamelIdentifier = (t: string): boolean => {
  const pieces = t.match(/[A-Z][a-z]+|[a-z]+|[A-Z]+(?![a-z])|[0-9]+/g) ?? []
  if (pieces.join('') !== t) return false
  const isWord = (p: string, i: number) => /^[A-Z][a-z]{2,}$/.test(p) || (i === 0 && /^[a-z]{2,}$/.test(p))
  const isShort = (p: string) => /^[A-Z]{1,4}$/.test(p) || /^[0-9]{1,2}$/.test(p)
  const words = pieces.filter((p) => /^[A-Z][a-z]{2,}$/.test(p)).length
  // At most two acronyms or numbers: words interleaved with digits (Alpha1Bravo2Charlie3) is a passphrase.
  const shorts = pieces.filter(isShort).length
  return words >= 3 && shorts <= 2 && pieces.every((p, i) => isWord(p, i) || isShort(p))
}

/**
 * A provider prefix is a credential only when a credential FOLLOWS it.
 *
 * Bare `glpat-` or `sk-` in prose is a memory ABOUT a token type, which is
 * exactly what a memory should say instead of the value. Every listed provider
 * issues at least 16 characters after its prefix.
 */
const PREFIX_TAIL = /^[A-Za-z0-9_\-.]{16,}/
const hasProviderPrefix = (v: string): boolean =>
  PROVIDER_PREFIXES.some((p) => v.startsWith(p) && PREFIX_TAIL.test(v.slice(p.length)))

/**
 * URLs. THE ONE V1 EXCLUSION THAT MUST NOT CARRY FORWARD.
 *
 * V1 excluded `http(s)://` wholesale because in an MCP config a URL is a service
 * endpoint. In memory PROSE a URL is exactly where a credential hides:
 *
 *   postgres://user:<password>@host/db      authority userinfo
 *   https://api.example.com?api_key=...   query value
 *   https://x.com/d/AKIA.../file          credential-shaped path segment
 *
 * So the URL is exempt AS A WHOLE from entropy scoring — a long opaque path or
 * a signed-looking blob in a docs link should not trip the scanner — while its
 * credential-bearing POSITIONS are still scanned. Exempting the whole string is
 * what creates the bypass.
 */
const CREDENTIAL_QUERY_KEYS =
  /^(?:api[-_]?key|access[-_]?token|token|secret|password|passwd|pwd|sig|signature|auth|credential)$/i

type Judge = (value: string) => Pick<SecretFinding, 'shape'>

/**
 * STRICT MODE: THE ORDER OF THE RULES
 *
 * Strict mode is for the publish gates, where a miss costs more than noise. Its exemptions come in
 * two kinds, and the difference is the safety argument:
 *
 *   - NOT A VALUE: a placeholder (`<x>`, `${X}`, a format string `{}` or `%s`, a value of one
 *     repeated character after any known prefix). There is nothing for any rule to judge, exactly
 *     as today's placeholders work in the default rules.
 *   - NOT RANDOM: an alphabet written in order, an identifier with version pieces, a Claude Code
 *     id, a percent-encoded value, a minified script. These switch off the ENTROPY pass only. A
 *     name rule, a fixed format (prefixes, key blocks, JWTs, webhooks, bot tokens) and a URL
 *     credential still apply to the same text.
 */
const scanUrl = (raw: string, line: number, judge: Judge, strict: boolean): SecretFinding[] => {
  const out: SecretFinding[] = []
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return out
  }
  // Strict: the reserved documentation domains (RFC 2606) host no real service.
  const exampleHost = strict && RESERVED_HOST.test(url.hostname)

  // 1. Authority userinfo — `scheme://user:<password>@host`. A password here is a
  //    credential by construction; no entropy judgement needed.
  // The parser percent-encodes a placeholder (`<pw>` becomes `%3Cpw%3E`): judge it as written.
  const password = (() => {
    try {
      return decodeURIComponent(url.password)
    } catch {
      return url.password
    }
  })()
  if (password && !isPlaceholder(password, strict) && !exampleHost) {
    out.push({ kind: 'url-credential', line, hint: 'password embedded in a URL authority', ...judge(password) })
  }

  // 2. Query values under credential-shaped keys. Here the KEY is the signal —
  //    which is not a contradiction of "values not names": this is a structured
  //    position whose meaning is defined by the URL grammar, not a guess about
  //    prose.
  for (const [k, v] of url.searchParams) {
    if (!v || isPlaceholder(v, strict) || exampleHost || (strict && /\$\{|\{\{/.test(v))) continue // interpolation is not a value
    if (CREDENTIAL_QUERY_KEYS.test(k) || (strict && (credentialName(k) === 'strong' || (credentialName(k) === 'weak' && looksGenerated(v))))) {
      out.push({ kind: 'url-credential', line, hint: `credential-shaped query parameter "${k}"`, ...judge(v) })
    }
  }

  // 3. Path segments carrying a known provider shape. Deliberately NOT entropy
  //    on path segments: opaque ids in documentation links are common and would
  //    make this noisy, and noise is the failure mode that matters most here.
  for (const seg of url.pathname.split('/')) {
    if (hasProviderPrefix(seg) && !isDocumentedExample(seg, strict)) {
      out.push({ kind: 'url-credential', line, hint: 'credential-shaped URL path segment', ...judge(seg) })
    }
  }

  // 4. Strict: a webhook URL is its own credential.
  if (strict) {
    const hook = WEBHOOKS.find((w) => w.host.test(url.hostname) && w.path.test(url.pathname))
    if (hook) out.push({ kind: 'url-credential', line, hint: `${hook.name} webhook URL`, ...judge(url.pathname) })
  }

  return out
}

const URL_RE = /\b[a-z][a-z0-9+.-]{0,31}:\/\/\S+/gi
const RESERVED_HOST = /(?:^|\.)(?:example\.(?:com|org|net)|example|invalid)$/i

const WEBHOOKS = [
  { name: 'Discord', host: /^(?:ptb\.|canary\.)?discord(?:app)?\.com$/i, path: /^\/api\/webhooks\/\d+\/[\w-]{20,}\/?$/ },
  { name: 'Slack', host: /^hooks\.slack\.com$/i, path: /^\/services\/T\w+\/B\w+\/\w{16,}\/?$/ },
]
// Telegram's bot token: the bot's numeric id, a colon, and 35 characters.
const TELEGRAM_BOT_TOKEN = /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/g

// Only the providers' own published example values; a generated value can end in EXAMPLE too.
const PUBLISHED_EXAMPLES = new Set(['AKIAIOSFODNN7EXAMPLE', 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'])
const isDocumentedExample = (v: string, strict: boolean) => (strict ? PUBLISHED_EXAMPLES.has(v) : DOCUMENTED_EXAMPLE.test(v))

// NOT A VALUE. A format string is placeholders and separators only: a literal with `%s` on the
// end is still a literal. A fill is one character, or a unit of up to six (TESTTEST...), repeated
// over the whole value after any known prefix; a run inside a value proves nothing, real keys hold them.
const FORMAT_PLACEHOLDER = /^(?:\{\w*\}|%[sdv]|%\(\w+\)s)(?:[:/._-]?(?:\{\w*\}|%[sdv]|%\(\w+\)s))*$|^__[A-Z][A-Z0-9_]*__$|^%%[A-Z][A-Z0-9_]*%%$|^@[A-Z][A-Z0-9_]*@$/
const stripPrefix = (v: string) => PROVIDER_PREFIXES.find((p) => v.startsWith(p)) ?? ''
export const isFill = (v: string): boolean => {
  const rest = v.slice(stripPrefix(v).length)
  return rest.length >= 4 && (/^(.)\1*$/.test(rest) || /^(.{2,6}?)\1{3,}.{0,4}$/.test(rest))
}
const isPlaceholder = (v: string, strict: boolean) => PLACEHOLDER.test(v) || (strict && (FORMAT_PLACEHOLDER.test(v) || isFill(v)))

// NOT RANDOM (entropy only). Claude Code's own ids, exact and anchored: the prefix and 24 base62
// characters, optionally after a UUID and a colon.
const HARNESS_ID = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:)?(?:msg|toolu|srvtoolu)_[A-Za-z0-9]{24}$/

// NOT RANDOM (entropy only). A character set written out: at least 16 characters, no character
// twice, in at most three strictly rising runs (A-Z a-z 0-9 is two: Z rises to a).
const isAlphabet = (v: string) => {
  if (v.length < 16 || new Set(v).size !== v.length) return false
  let runs = 1
  for (let i = 1; i < v.length; i++) if (v.charCodeAt(i) <= v.charCodeAt(i - 1)) runs++
  return runs <= 3
}

// NOT RANDOM (entropy only). An identifier with version pieces (Direct3D11CaptureFramePool): a
// digit-led piece such as 3D11 counts as one short piece, so it reads as words. Joined words with
// a digit after each (Alpha1Bravo2Charlie3) still have too many short pieces and stay random.
const isVersionedIdentifier = (t: string): boolean => {
  const pieces = t.match(/[A-Z][a-z]+|[a-z]+|[0-9][A-Z0-9]*(?![a-z])|[A-Z]+(?![a-z])/g) ?? []
  if (pieces.join('') !== t) return false
  const isWord = (p: string, i: number) => /^[A-Z][a-z]{2,}$/.test(p) || (i === 0 && /^[a-z]{2,}$/.test(p))
  const isShort = (p: string) => /^[A-Z]{1,4}$/.test(p) || /^[0-9][A-Z0-9]{0,4}$/.test(p)
  const words = pieces.filter((p) => /^[A-Z][a-z]{2,}$/.test(p)).length
  return words >= 3 && pieces.filter(isShort).length <= 2 && pieces.every((p, i) => isWord(p, i) || isShort(p))
}
// An identifier made of words (VoiceEngineV2OperationId, a {placeholder} name): words of three or
// more letters cover at least three quarters of it. Random base62 never comes close.
const isPlaceholderName = (t: string): boolean => {
  const words = t.match(/[A-Z]?[a-z]{2,}/g) ?? []
  // At most two numbers (V2, I18n): a word and a digit after each (Alpha1Bravo2Charlie3) is a passphrase.
  return words.length >= 3 && (t.match(/[0-9]+/g) ?? []).length <= 2 && words.join('').length * 4 >= t.length * 3
}
const isStrictHighEntropy = (t: string): boolean =>
  t.split(JOINERS).some((run) => isHighEntropyRun(run) && !isCamelIdentifier(run) && !isVersionedIdentifier(run) && !isPlaceholderName(run))

// Base64 with / or + is a value unless it reads as a path: every piece between slashes a real
// word or name (lowercase words, a CamelCase identifier, a version), not just word characters,
// which half of random keys split by their own slashes also are.
// A piece reads as words when it splits into letter runs and numbers with at most one letter run
// under three characters (Pyro5c, ChaCha20, agriculturalGoods, LIVE, 001). A random piece of a
// key splits into many one- and two-letter runs at once (Xk9fQ2mPz7Lw).
const isWordishPiece = (p: string): boolean => {
  if (/^[0-9]+$/.test(p)) return true
  const runs = p.match(/[A-Z]?[a-z]+|[A-Z]+(?![a-z])|[0-9]+/g) ?? []
  if (runs.join('') !== p) return false
  const letters = runs.filter((r) => !/^[0-9]/.test(r))
  return letters.length > 0 && letters.filter((r) => r.length < 3).length <= 1
}
const readsAsWords = (v: string) => v.split(/[._:/,\s-]+/).filter(Boolean).every(isWordishPiece)
const isPathPiece = (p: string) => p === '' || isWordishPiece(p)
const isBase64UrlValue = (v: string) =>
  v.length >= 20 && /^[A-Za-z0-9_-]+$/.test(v) && /[-_]/.test(v) && /[a-z]/.test(v) && /[A-Z]/.test(v) && /[0-9]/.test(v) &&
  !/0-9|a-z|A-Z|a-f|A-F/.test(v) && // a character class written out (a regex or a schema pattern)
  !v.split(/[-_]+/).every(isSlugPiece)
// A slug's piece: words, a short code (C8X), no two letters together (SVG path data), a short hash,
// or at most two letters (a timestamp).
const isSlugPiece = (p: string) => p.length <= 4 || !/[A-Za-z]{2}/.test(p) || isWordishPiece(p) || /^[0-9a-f]{6,}$/.test(p) || (p.match(/[A-Za-z]/g) ?? []).length <= 2
const isBase64Value = (v: string) =>
  v.length >= 24 &&
  /[+/]/.test(v) &&
  /^[A-Za-z0-9+/]+={0,2}$/.test(v) &&
  /[a-z]/.test(v) &&
  /[A-Z]/.test(v) &&
  /[0-9]/.test(v) &&
  !(!v.includes('+') && v.replace(/=+$/, '').split('/').every(isPathPiece))

/**
 * Strict: a literal after a credential name, as `name=value`, `name: type = "value"`, `"name":
 * "value"`, a list, `<name>value</name>`, `Bearer value`, `Basic <user:password>`, `curl -u`, or an
 * env default in code (`env.TOKEN || "..."`, `getenv("TOKEN", "...")`, `${TOKEN:-...}`). The name
 * is split into whole words; the credential word must be its last, after any number or copy word
 * (`db_password`, `smtp_pw`, `API_TOKEN_PROD`, `password1`), so `dailyTokenCap` and `tokenizer`
 * are not credential names. A strong name flags a literal of 6 or more characters, a PIN of 6 or
 * more digits included; `key` or `auth` alone flags only a value that looks generated. A quoted
 * value runs to its closing quote, spaces and punctuation included.
 *
 * Which values are judged depends on the kind of file: in code only a quoted literal is a value;
 * in YAML, INI, TOML, shell and Markdown an unquoted value is one too, unless it is a bare word or
 * a reference; in an env file every value is one. Never values, in any file: exact reference forms
 * ($NAME, ${...}, %NAME%), paths whose pieces read as words, a type, a boolean, a flag, a field
 * name, a version, an arithmetic expression, a regex fragment and prose (two function words).
 */
const STRONG_WORDS = new Set(['password', 'passwd', 'pwd', 'pw', 'pass', 'passphrase', 'secret', 'token', 'credential', 'apikey', 'authorization', 'bearer'])
const WEAK_WORDS = new Set(['key', 'auth', 'session', 'cookie', 'signature', 'salt'])
const STRONG_PAIRS = new Set(['api key', 'private key', 'access key', 'secret key', 'auth key', 'signing key', 'secret id', 'client secret'])
// Words that name which copy of a credential it is, after the credential word: API_TOKEN_PROD, SECRET_KEY_BASE, password1.
const QUALIFIERS = new Set(['value', 'prod', 'production', 'dev', 'test', 'staging', 'stage', 'base', 'live', 'local', 'default', 'old', 'new', 'current', 'primary', 'secondary', 'backup'])
const PLURALS: Record<string, string> = { passwords: 'password', pws: 'pw', passphrases: 'passphrase', secrets: 'secret', tokens: 'token', credentials: 'credential', apikeys: 'apikey', keys: 'key' }
const singular = (w: string) => PLURALS[w] ?? w
const isPluralName = (name: string) => !!PLURALS[nameWords(name).pop() ?? '']
const nameWords = (name: string) =>
  name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([a-uw-zA-UW-Z]|[a-zA-Z]{2})([0-9])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
const endsInCredentialWord = (v: string) => {
  const last = singular(nameWords(v).pop() ?? '')
  return STRONG_WORDS.has(last) || WEAK_WORDS.has(last)
}
// A name for the words shown beside a credential (label_password, passwordHint) holds text, when the
// text word is its last or the one before (HELP_DESK_PASSWORD is a real one). A name that describes
// a credential's state (invalid_token, email.expired_reset_token) is a message id, wherever the word is.
const STATE_WORDS = new Set(['invalid', 'expired', 'missing', 'unknown', 'wrong', 'incorrect', 'revoked', 'forgot', 'forgotten'])
const UI_WORDS = new Set(['label', 'hint', 'placeholder', 'title', 'prompt', 'help', 'caption', 'tooltip', 'description', 'message', 'msg', 'text', 'heading', 'aria'])
const credentialName = (name: string): 'strong' | 'weak' | null => {
  const w = nameWords(name).map(singular)
  if (w.some((x) => STATE_WORDS.has(x)) || UI_WORDS.has(w[w.length - 1] ?? '') || UI_WORDS.has(w[w.length - 2] ?? '')) return null
  while (w.length > 1 && (/^v?[0-9]+$/.test(w[w.length - 1]!) || QUALIFIERS.has(w[w.length - 1]!))) w.pop()
  // One all-caps word with the credential word on the end: PGPASSWORD, GHTOKEN.
  if (w.length === 1 && /^[A-Z0-9]+$/.test(name)) {
    const tail = /(password|passwd|passphrase|token|secret|apikey)$/.exec(w[0]!)
    if (tail) return 'strong'
  }
  const last = w[w.length - 1]
  if (!last) return null
  if (STRONG_WORDS.has(last) || STRONG_PAIRS.has(w.slice(-2).join(' '))) return 'strong'
  return WEAK_WORDS.has(last) ? 'weak' : null
}
// The usual placeholders in an env sample, and a YAML tag (`!vault |`, whose value follows).
const SAMPLE_PLACEHOLDER = /^(?:change[-_]?me|replace[-_]?me|(?:your|my)[-_][\w-]*[-_]here|x{3,}|!\w+)$/i
const NOT_VALUES = new Set(['string', 'number', 'boolean', 'bool', 'str', 'bytes', 'any', 'unknown', 'never', 'null', 'none', 'nil', 'undefined', 'true', 'false', 'yes', 'no', 'on', 'off', 'required', 'optional', 'redacted', 'hidden', 'void', 'object', 'same-origin', 'include', 'omit', 'bearer', 'basic'])
// Reference forms, exactly: a real password often starts with a symbol, and a bare $ reference is
// an all-caps name ($DB_PASSWORD), so $ecretPass1 is a value.
const REFERENCE_FORM = /^(?:\$\$?[A-Z_][A-Z0-9_]*|\$\{[^}]*\}|\$\([^)]*\)|%[A-Za-z_]\w*%|@[A-Za-z_]\w*@)$/
const isPathForm = (v: string) => /^(?:~|\.{1,2})?\/[\w.@+-]*(?:\/[\w.@+-]*)*$/.test(v) && v.split('/').every((p) => p === '' || /^[.~]+$/.test(p) || readsAsWords(p))
// An all-caps value is the NAME of a variable only when it reads as one.
const ENV_NAME = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_(?:KEY|TOKEN|SECRET|PASSWORD|PASS|URL|URI|HOST|PATH|NAME|ID|FILE|DIR|PORT|USER|VAR|ENV)$/
const FIELD_NAME = /^[a-z]+(?:[_-][a-z]+)*$|^[a-z]+(?:[A-Z][a-z]+)+$/
// A version or range (^4.0.23, >=1.2.0-rc.1), a hex literal of at most 40 digits (a mask, a
// constant, a public address; 64 is a private key), a regex fragment that starts like one.
const VERSION = /^[~^<>=]*v?\d+(?:\.[\dx*]+)+(?:-[a-z0-9.]+)?(?:\+[a-z0-9.]+)?$/
const isShortHexLiteral = (v: string) => /^0x[0-9a-f_]+$/i.test(v) && v.slice(2).replace(/_/g, '').length <= 40
const REGEX_FRAGMENT = /^[\^([].*\[[^\]]+\][{*+?]/
const VERSION_OR_EXPRESSION = { test: (v: string) => VERSION.test(v) || isShortHexLiteral(v) || REGEX_FRAGMENT.test(v) }
// An expression has two spaced operators and a plain number among its operands.
const isExpression = (v: string) => /^[\w\s.()?:<>=!&|+*\/%-]+$/.test(v) && (v.match(/\s[-+*\/%?]\s/g) ?? []).length >= 2 && /(?:^|[\s(])\d+(?:[\s)]|$)/.test(v)
// Prose, not a passphrase: four or more words, two of them function words, and the shape of a
// sentence (a capital and an end mark) or of help text (enter, your, please, must). A lower-case
// run of words is a passphrase people pick.
const FUNCTION_WORDS = new Set(['the', 'a', 'an', 'is', 'are', 'was', 'be', 'of', 'to', 'and', 'or', 'not', 'for', 'in', 'on', 'with', 'from', 'by', 'as', 'it', 'this', 'that', 'none', 'no', 'if', 'any', 'your', 'you'])
const isProse = (v: string) => {
  const w = v.toLowerCase().split(/\s+/).map((x) => x.replace(/[^a-z']/g, '')).filter(Boolean)
  const sentence = /^[A-Z].*[.!?]$/.test(v.trim()) || w.some((x) => HELP_WORDS.has(x))
  if (sentence && w.length >= 4 && w.filter((x) => FUNCTION_WORDS.has(x)).length >= 2) return true
  // A translated message in any script: three or more words with an end mark or a {placeholder}.
  return v.trim().split(/\s+/).length >= 3 && (/[.!?…。！？।]$/.test(v.trim()) || /\{[^{}\s]+[,}]/.test(v))
}
const HELP_WORDS = new Set(['enter', 'your', 'please', 'must'])
type FileKind = 'code' | 'env' | 'config'
// Values files (env, INI, TOML, shell, properties) are where passwords live: no prose there.
const VALUES_FILE = /\.(?:ini|toml|sh|bash|zsh|properties|cfg|conf)$/i
const isNotAValue = (raw: string, name: string, kind: FileKind, strength: 'strong' | 'weak', single = false, path?: string) => {
  const v = kind === 'code' ? raw.replace(/(?<![!?])[!?]+$/, '') : raw // TypeScript's non-null and optional marks
  const words = nameWords(name)
  // In single quotes nothing is a reference.
  // In code a bare $NAME is handed to a shell only as a variable name ($HOME, $GF_RELAY_TOKEN), not $HUNTER2024.
  const codeText = kind === 'code' && /^\$\$?[A-Z_][A-Z0-9_]*$/.test(v) && !/^\$\$?[A-Z]+(?:_[A-Z0-9]+)*$/.test(v)
  if ((!single && REFERENCE_FORM.test(v) && !codeText) || SAMPLE_PLACEHOLDER.test(v) || NOT_VALUES.has(v.toLowerCase())) return true
  if (/^[0-9]+$/.test(v) && PLURALS[words[words.length - 1] ?? '']) return true // MAX_TOKENS=200000 counts things
  if (kind === 'env') return false // in an env file, every other value after a credential name is one
  if (!single && /\$\{[^}]*\}|\{\{.*\}\}/.test(v)) return true // interpolation, closed
  // A PIN under a password name; a plural name (max_tokens) counts things.
  if (/^[0-9]+$/.test(v)) return !(strength === 'strong' && v.length >= 6 && !PLURALS[words[words.length - 1] ?? ''])
  if (/^[\d_.,]+$/.test(v) || VERSION_OR_EXPRESSION.test(v) || isExpression(v)) return true
  if (/^\s|\s$/.test(v) && v.trim().split(/\s+/).length >= 4) return true // text between two code spans in Markdown, not a passphrase
  if (!/[\x21-\x7e]/.test(v)) return true // no ASCII at all: a translated word (\u0410\u043f\u0435\u0440\u0430\u0442\u0430\u0440), not a password
  if (!(path && VALUES_FILE.test(path)) && isProse(v)) return true
  return (
    v === name ||
    v.toLowerCase() === words.join('') ||
    (/^[A-Z]/.test(v) && words.includes(v.toLowerCase())) || // a label: "password": "Password", "operator_pass": "Operator"
    isPathForm(v) ||
    /^--[a-z][a-z0-9]*(?:-[a-z0-9]+)*$|^-[A-Za-z]$/.test(v) || // a command-line flag
    ENV_NAME.test(v) ||
    (FIELD_NAME.test(v) && endsInCredentialWord(v)) // a field name: 'secret_id', 'apiKey', 'wrong-token'
  )
}
const isReference = (v: string) =>
  /[()]/.test(v) ||
  /^[A-Za-z_$#][\w$#]*(?:\??\.[A-Za-z_$#][\w$#]*|\[[^\]]*\])+[!?]*$/.test(v) || // obj.field, this.#x, env[0]
  /^[A-Za-z_$][\w$.]*\[$/.test(v) // env['X'], cut at the quote
// For a bare `key` or `auth` name only: a lookup id (items_commodities_agriculturalGoods,
// hp.fileWidget.drawing) reads as words; a password after a strong name may too, so it is not asked.
const looksGenerated = (v: string) =>
  /^[0-9a-f]{32,}$/i.test(v) ||
  (!/[\s()]/.test(v) && !readsAsWords(v) && v.length >= 16 && [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((r) => r.test(v)).length >= 2)

// The name starts at a word start and is at most 64 characters, so one long line is read in linear
// time. An optional type sits between name and `=` (`password: string =`, `TOKEN: &str =`).
const NAME = String.raw`(["']?)(?<![A-Za-z0-9_.$]|\$\{)([A-Za-z_][\w.-]{0,63})`
const TYPE = String.raw`(?:\s*:\s*&?(?:'\w+\s+)?[A-Za-z_][\w.:]{0,40}(?:<[\w\s,<>&']{0,40}>)?(?:\[\])?(?:\s*\|\s*[A-Za-z_]\w{0,20})*\s*(?==))?`
const OP = String.raw`\s*(?::=|=>|:|=)\s*`
const QUOTED = String.raw`(["'\x60])((?:\\.|(?!\3)[^\\\n]){0,500}?)\3`
const QUOTED_ASSIGNMENT = new RegExp(String.raw`${NAME}\??["']?\]?${TYPE}${OP}(?:r#?)?${QUOTED}`, 'g')
const QUOTED_COMPARISON = new RegExp(String.raw`${NAME}["']?\]?\s*(?:===?|!==?)\s*${QUOTED}`, 'g')
const UNQUOTED_ASSIGNMENT = new RegExp(String.raw`${NAME}\??["']?${OP}([^\s"'\x60,;{}()[\]<>]+)`, 'g')
const LIST_ASSIGNMENT = new RegExp(String.raw`${NAME}["']?${TYPE}${OP}[\[(]([^\])]{1,500})[\])]`, 'g')
const CALL_LITERAL = new RegExp(String.raw`${NAME}\??["']?\s*(?::=|=>|:|=)\s*[A-Za-z_][\w.]{0,63}\(\s*(["'\x60])([^"'\x60\s]{1,500})\3`, 'g')
// Defaults in code: process.env.TOKEN || "...", os.getenv("TOKEN", "..."), ${TOKEN:-...}.
const ENV_DEFAULT = /\benv\.([A-Za-z_]\w{0,63})\s*(?:\|\||\?\?)\s*(["'`])([^"'`\n]{1,500})\2/g
const GETENV_DEFAULT = /\b(?:getenv|environ\.get|env\.get)\(\s*["']([A-Za-z_]\w{0,63})["']\s*,\s*(["'])([^"'\n]{1,500})\2/g
const SHELL_DEFAULT = /\$\{([A-Za-z_]\w{0,63}):?[-=]([^}\s]{1,500})\}/g
const YAML_LINE = /^\s*(?:-\s+)?(["']?)([A-Za-z_][\w.-]{0,63})\1\s*:\s+([^\s"'#&*!|>{[][^#]{0,499}?)\s*(?:\s#[^\n]*)?$/
const ENV_LINE = /^\s*(?:export\s+)?([A-Za-z_][\w.]{0,63})\s*=\s*([^\s"'\x60#]\S{0,499})/
const XML_VALUE = /<([A-Za-z_][\w.-]{0,63})>([^<\s]{1,500})<\/\1>/g
const BEARER = /\bBearer\s+([A-Za-z0-9._~+/-]+=*)/g
const BASIC = /\bBasic\s+([A-Za-z0-9+/]{4,}={0,2})(?![\w+/=])/g
const CURL_USER = /\s(?:-u|--user)(?:\s+|=)(["']?)([^\s"':]{1,64}):([^\s"']{1,500})\1/g
// In config files a long hex value is a generated secret under any name, except a hash's own name.
const CONFIG_HEX = new RegExp(String.raw`${NAME}["']?\s*(?:=|:)\s*(["']?)([0-9a-fA-F]{32,})\3(?![\w])`, 'g')
const HASH_NAME = /(?:^|[^a-z])(?:checksum|sha\d*|hash|digest|rev|revision|commit|integrity|etag|fingerprint|cid|uuid|guid)$/i

const CODE_FILE = /\.(?:[cm]?[jt]sx?|rs|py|go|java|kts?|cs|c|cc|cpp|h|hpp|swift|rb|php|lua|scala|dart|vue|svelte)$/i
const ENV_FILE = /(?:^|\/)\.env(?:rc|\.[\w.-]+)?$|\.env(?:\.example|\.sample|\.template)?$/i
const CONFIG_FILE = /\.(?:ini|cfg|conf|ya?ml|toml|properties|sh|bash|zsh)$/i
const fileKind = (path?: string): FileKind => (!path ? 'config' : ENV_FILE.test(path) ? 'env' : CODE_FILE.test(path) ? 'code' : 'config')

type Named = { value: string; strong: boolean }
// A strong name whose value starts on the next line: YAML `password: >-`, `|2-` or `| # note`;
// `password = (`, `password = \` or a bare `password =` that a formatter broke. In code only a
// quoted literal on the next line is a value; `await getToken()` there is code.
const OPENS_NEXT_LINE = new RegExp(String.raw`${NAME}\??["']?\s*(?::\s*[>|][-+0-9]*(?:\s+#[^\n]*|\s*)|:\s*|=\s*(?:[(\\]\s*)?)$`)
const YAML_KEY_OR_ITEM = /^\s*(?:-\s|["']?[\w.-]+["']?\s*:(?:\s|$))/
const QUOTED_LINE = /^\s*(?:\(\s*)?(["'`])([^\n]*)\1[\s),;]*$/
const nextLineValue = (name: string, line: string, kind: FileKind, opener: string, path?: string): Named[] => {
  const q = QUOTED_LINE.exec(line)
  if (kind === 'code' && (!q || /:\s*$/.test(opener))) return [] // in code, only `name = (` or `=` then a quoted literal
  const yaml = !!path && /\.ya?ml$/i.test(path)
  const blockOrPlain = /:\s*[>|]/.test(opener) || (yaml && /:\s*$/.test(opener) && !YAML_KEY_OR_ITEM.test(line) && /^\s+\S/.test(line))
  if (!q && !blockOrPlain) return [] // an unquoted next line counts only as a YAML block or plain scalar
  const v = q ? q[2]! : line.trim()
  return v.length >= 6 && !isPlaceholder(v, true) && !isNotAValue(v, name, kind === 'code' ? 'code' : 'config', 'strong', q?.[1] === "'", path) ? [{ value: v, strong: true }] : []
}
const namedValues = (rawLine: string, kind: FileKind, path: string | undefined, notValue: (v: string) => boolean): Named[] => {
  const out: Named[] = []
  const judgeValue = (name: string, value: string, quoted: boolean, single = false) => {
    const strength = credentialName(name)
    if (!strength || !value || notValue(value) || isNotAValue(value, name, kind, strength, single, path)) return
    // Letters only after a strong name count in a config file (db_password: tigerlilyorchid), not in prose.
    // An all-caps name (POSTGRES_PASSWORD: in compose) is an environment variable: no bare-word exemption.
    const envName = /^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/.test(name)
    const bareWord = /^[A-Za-z_]+$/.test(value) && !envName && !(strength === 'strong' && /^[A-Za-z]{8,}$/.test(value) && !!path && CONFIG_FILE.test(path))
    if (!quoted && kind !== 'env' && (kind === 'code' || isReference(value) || bareWord || isPluralName(name))) return
    if (strength === 'strong' ? value.length >= 6 : looksGenerated(value)) out.push({ value, strong: strength === 'strong' })
  }
  for (const m of rawLine.matchAll(QUOTED_ASSIGNMENT)) judgeValue(m[2]!, m[4]!.replace(/\\(.)/g, '$1'), true, m[3] === "'")
  for (const m of rawLine.matchAll(QUOTED_COMPARISON)) if (!/^[a-z]+$/.test(m[4]!) || !/tokens?$/i.test(m[2]!)) judgeValue(m[2]!, m[4]!, true, m[3] === "'") // token === "return" is a parser
  for (const m of rawLine.matchAll(UNQUOTED_ASSIGNMENT)) judgeValue(m[2]!, m[3]!, false)
  // YAML: an unquoted value runs to the end of the line (a passphrase of several words), less a comment.
  if (path && /\.ya?ml$/i.test(path)) {
    const m = YAML_LINE.exec(rawLine)
    if (m && /\s/.test(m[3]!)) judgeValue(m[2]!, m[3]!, true)
  }
  // An env line's value runs to the end of the word, brackets and braces included.
  if (kind === 'env') { const m = ENV_LINE.exec(rawLine); if (m) judgeValue(m[1]!, m[2]!, false) }
  for (const m of rawLine.matchAll(LIST_ASSIGNMENT)) for (const q of m[3]!.matchAll(/(["'`])([^"'`]{1,500})\1/g)) if (!/^[a-z]+(?:_[a-z]+)+$/.test(q[2]!)) judgeValue(m[2]!, q[2]!, true)
  for (const m of rawLine.matchAll(CALL_LITERAL)) judgeValue(m[2]!, m[4]!, true) // decode("...") is still judged
  for (const m of rawLine.matchAll(ENV_DEFAULT)) judgeValue(m[1]!, m[3]!, true)
  for (const m of rawLine.matchAll(GETENV_DEFAULT)) judgeValue(m[1]!, m[3]!, true)
  for (const m of rawLine.matchAll(SHELL_DEFAULT)) judgeValue(m[1]!, m[2]!, true)
  for (const m of rawLine.matchAll(XML_VALUE)) judgeValue(m[1]!, m[2]!, true)
  if (/\bcurl\b/.test(rawLine)) for (const m of rawLine.matchAll(CURL_USER)) judgeValue('password', m[3]!, true)
  for (const m of rawLine.matchAll(BEARER)) {
    const v = m[1]!
    if (v.length >= 8 && /\d|.[A-Z]|[^A-Za-z]/.test(v) && !notValue(v) && !isNotAValue(v, 'Bearer', kind, 'strong') && !isReference(v)) out.push({ value: v, strong: true })
  }
  for (const m of rawLine.matchAll(BASIC)) {
    const decoded = Buffer.from(m[1]!, 'base64').toString('utf-8')
    const pw = decoded.slice(decoded.indexOf(':') + 1)
    if (/^[\x20-\x7e]+:[\x20-\x7e]+$/.test(decoded) && !notValue(pw) && !REFERENCE_FORM.test(pw)) out.push({ value: m[1]!, strong: true })
  }
  if (kind !== 'code' && path && (ENV_FILE.test(path) || CONFIG_FILE.test(path)))
    for (const m of rawLine.matchAll(CONFIG_HEX)) if (!HASH_NAME.test(m[2]!) && !notValue(m[4]!)) out.push({ value: m[4]!, strong: true })
  return out
}

/**
 * A minified script or style sheet, where strict mode judges no entropy: by name (`.min.js`), or a
 * script, style sheet or source map whose lines run far longer than written code. Never by line
 * length alone, so a one-line JSON config is judged in full. Name rules and fixed formats still
 * apply inside it.
 */
export const isMinified = (text: string, path?: string): boolean => {
  if (!path) return false
  if (/\.min\.(?:[cm]?js|css)$/i.test(path)) return true
  if (!/\.(?:[cm]?js|css|map)$/i.test(path)) return false
  const lines = text.split('\n').filter((l) => l.trim())
  return lines.length > 0 && text.length / lines.length > 300
}

const shapeOf = (t: string): string => {
  const classes = [/[a-z]/.test(t) && 'a-z', /[A-Z]/.test(t) && 'A-Z', /[0-9]/.test(t) && '0-9', /[^A-Za-z0-9]/.test(t) && `other(${[...new Set(t.replace(/[A-Za-z0-9]/g, ''))].join('')})`].filter(Boolean)
  return `${t.slice(0, 2)}… ${t.length} chars, ${classes.join(' ')}`
}

const PRIVATE_KEY_END = /-----END (?:[A-Z ]+ )?PRIVATE KEY-----/
const JWT_ALL = new RegExp(JWT.source, 'g')
const ARMOUR_ALL = new RegExp(PRIVATE_KEY_ARMOUR.source, 'g')
const PERCENT = /%[0-9A-Fa-f]{2}/

/**
 * Strict: an address inside a private network names the network it came from. Flags RFC 1918
 * (10/8, 172.16/12, 192.168/16), shared address space (100.64/10, which mesh VPNs use) and IPv6
 * unique-local addresses (fc00::/7). Loopback, the documentation ranges (192.0.2.0/24,
 * 198.51.100.0/24, 203.0.113.0/24, 2001:db8::/32) and public addresses are not private, so docs
 * use those. One exact address is allowed by reason: 172.17.0.1, Docker's default bridge gateway,
 * the same on every Docker host. A dotted run inside a longer one (a version such as 1.10.0.3.2)
 * is not an address, nor is a four-part number under a version name. Not judged: wildcard and
 * partial forms (10.1.x.x, 10.1.2.*) and host names built from an address (ip-10-1-2-3).
 */
const IPV4 = /(?<![\w.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:\/(\d{1,2}))?(?![\w.]*\d)/g
const PUBLIC_DEFAULTS = new Set(['172.17.0.1'])
// A four-part version written under a version name (version = "10.2.0.1") is not an address.
const VERSION_NAME = /(?:version|ver|build|release)["']?\s*[:=]\s*["']?$/i
const isPrivateV4 = (o: number[]) =>
  o.every((x) => x <= 255) &&
  (o[0] === 10 || (o[0] === 172 && o[1]! >= 16 && o[1]! <= 31) || (o[0] === 192 && o[1] === 168) || (o[0] === 100 && o[1]! >= 64 && o[1]! <= 127))
const ULA = /(?<![\w:])f[cd][0-9a-f]{2}:[0-9a-f]{0,4}:[0-9a-f:]*(?:\/\d{1,3})?/gi
const privateAddresses = (line: string): string[] => {
  const out: string[] = []
  for (const m of line.matchAll(IPV4)) {
    const addr = `${m[1]}.${m[2]}.${m[3]}.${m[4]}`
    const isVersion = VERSION_NAME.test(line.slice(Math.max(0, m.index! - 80), m.index))
    if (!PUBLIC_DEFAULTS.has(addr) && !isVersion && isPrivateV4([m[1], m[2], m[3], m[4]].map(Number))) out.push(m[0])
  }
  for (const m of line.matchAll(ULA)) if (!/^f[cd]00::\/[78]$/i.test(m[0])) out.push(m[0]) // the range's own name
  return out
}
// A content hash in its usual written forms: Subresource Integrity (lockfiles), `sha256:<hex>`, go.sum's `h1:`.
const CONTENT_HASH = /^(?:sha(?:1|256|384|512)-[A-Za-z0-9+/]+={0,2}|sha(?:1|256|512):[0-9a-f]{16,}|h1:[A-Za-z0-9+/]{43}=)$/ // h1: is go.sum's

/**
 * Scan text for credential-shaped values.
 *
 * Returns findings; the caller decides the disposition. Deliberately not
 * throwing and deliberately not redacting in place: quarantine holds the ORIGINAL
 * so nothing is lost, and a scanner that silently rewrote content would be a
 * second writer of memory text.
 */
export const scanForSecrets = (text: string, opts: ScanOptions = {}): SecretFinding[] => scan(text, opts).findings

/** Strict mode's whole answer for one file: its findings, and whether its entropy pass was skipped as minified. */
export const scanFile = (text: string, opts: ScanOptions & { path: string }): { findings: SecretFinding[]; entropySkipped: boolean } => scan(text, opts)

const scan = (text: string, opts: ScanOptions): { findings: SecretFinding[]; entropySkipped: boolean } => {
  const findings: SecretFinding[] = []
  const strict = opts.strict === true
  const judge: Judge = (value) => ({
    ...(opts.explain ? { shape: shapeOf(value) } : {}),
  })
  const minified = strict && isMinified(text, opts.path)
    const lines = text.split('\n')

  let prevLine: string | undefined // the last non-empty line, for a value that starts on the next line
  lines.forEach((written, i) => {
    if (i > 0 && lines[i - 1]!.trim()) prevLine = lines[i - 1]
    const line = i + 1
    // Text inside JSON (a sync bundle's line, as the mesh's file gate reads it) carries its
    // newlines and quotes as escapes: read them as the breaks they stand for, or words glued by
    // a literal \n look like one long high-entropy run, and a URL runs on past its end.
    // Strict keeps an escaped quote as a quote, so JSON held in a code string is read as JSON.
    const rawLine = strict
      ? written.replace(/(?<![\r\u2028\u2029])[\r\u2028\u2029]+$/, '').replace(/[\u2028\u2029]/g, ' ').replace(/\\[nrt]/g, ' ').replace(/\\"/g, '"')
      : written.replace(/\\[nrt"]/g, ' ')

    const keyBlock = () => {
      if (!strict) return { hint: 'private key block' }
      return { hint: lines.slice(i).some((l) => PRIVATE_KEY_END.test(l)) ? 'private key block' : 'private key block with no END line' }
    }
    const armours = strict ? (rawLine.match(ARMOUR_ALL) ?? []).length : PRIVATE_KEY_ARMOUR.test(rawLine) ? 1 : 0
    for (let n = 0; n < armours; n++) findings.push({ kind: 'private-key', line, ...keyBlock() })
    const jwts = strict ? (rawLine.match(JWT_ALL) ?? []) : (rawLine.match(JWT) ?? []).slice(0, 1)
    for (const t of jwts) findings.push({ kind: 'jwt', line, hint: 'JWT-shaped token', ...judge(t) })
    const fixed = new Set<string>()
    if (strict)
      for (const t of rawLine.match(TELEGRAM_BOT_TOKEN) ?? []) {
        fixed.add(t)
        findings.push({ kind: 'provider-prefix', line, hint: 'Telegram bot token', ...judge(t) })
      }

    if (strict) for (const addr of privateAddresses(rawLine)) findings.push({ kind: 'private-address', line, hint: 'address in a private network', ...judge(addr) })

    // URLs first, and remove them from what the entropy pass sees — that is the
    // "exempt as a whole, scan its positions" rule in one step.
    let remainder = rawLine
    for (const m of rawLine.match(URL_RE) ?? []) {
      // Strict: a URL quoted in code ends at its closing quote, not at the next space.
      findings.push(...scanUrl(strict ? m.replace(/(?<!["'`),;\]}>])["'`),;\]}>]+$/, '') : m, line, judge, strict))
      remainder = remainder.replace(m, ' ')
    }

    // Strict: a literal after a credential name, in every file. It runs before the id and shape
    // exemptions, so API_KEY=<anything> is judged as a value whatever it looks like.
    const named = new Set<string>()
    if (strict) {
      const open = prevLine !== undefined ? OPENS_NEXT_LINE.exec(prevLine) : null
      const carried = open && credentialName(open[2]!) === 'strong' ? nextLineValue(open[2]!, rawLine, fileKind(opts.path), prevLine!, opts.path) : []
      for (const a of [...carried, ...namedValues(remainder, fileKind(opts.path), opts.path, (v) => isPlaceholder(v, true) || PUBLISHED_EXAMPLES.has(v))]) {
        if (hasProviderPrefix(a.value) || named.has(a.value)) continue // the prefix rule below reports it once
        named.add(a.value)
        findings.push({ kind: 'named-value', line, hint: a.strong ? 'literal value after a credential name' : 'generated-looking value after a key name', ...judge(a.value) })
      }
    }

    // NOT RANDOM (entropy only): a message placeholder's name in braces, {errorAsErrorMessageI18nMsgUnknownError}.
    const braced = strict ? new Set([...remainder.matchAll(/\{([a-z][A-Za-z0-9]{2,80})\}/g)].map((m) => m[1]!).filter(isPlaceholderName)) : new Set<string>()
    // Strict: a key is ASCII, so text in another script (Japanese runs with no spaces) splits there.
    for (const token of remainder.split(strict ? /[\s"'`,;()[\]{}<>\u0080-\uffff]+/ : /[\s"'`,;()[\]{}<>]+/)) {
      if (!token || isPlaceholder(token, strict)) continue

      // `KEY=value` / `KEY: value` — judge the VALUE, never the name. This is
      // what lets a memory say BAO_SECRET_ID and be indexed normally.
      // Strict: an `=` that is only base64 padding at the end does not split the token.
      const eq = strict ? token.search(/=(?!=*$)/) : token.indexOf('=')
      const value = eq >= 0 ? token.slice(eq + 1) : token
      if (!value || isPlaceholder(value, strict) || isDocumentedExample(value, strict) || named.has(value) || fixed.has(value)) continue

      if (hasProviderPrefix(value)) {
        findings.push({ kind: 'provider-prefix', line, hint: 'known credential prefix', ...judge(value) })
        continue
      }
      if (!strict) {
        if (looksLikePath(value) || looksLikeHash(value)) continue
        if (isHighEntropy(value)) findings.push({ kind: 'high-entropy', line, hint: 'long high-entropy value', ...judge(value) })
        continue
      }

      // Strict, entropy only from here: every NOT RANDOM exemption sits below this line.
      if (minified || HARNESS_ID.test(value) || isAlphabet(value) || isShortHexLiteral(value) || braced.has(value)) continue
      if (/^0x[0-9a-f]{41,}$/i.test(value)) {
        findings.push({ kind: 'high-entropy', line, hint: 'long 0x hex value (a private key has 64 digits)', ...judge(value) })
        continue
      }
      if (PERCENT.test(value)) {
        // Judge the decoded text with every rule, and the raw text with none but the fixed
        // formats above: the escapes are what made it look random.
        let decoded: string | null = null
        try {
          decoded = decodeURIComponent(value)
        } catch {
          /* not valid percent-encoding: judged as written below */
        }
        if (decoded !== null && decoded !== value) {
          for (const f of scan(decoded, { ...opts, path: undefined }).findings) findings.push({ ...f, line })
          continue
        }
      }
      if (CONTENT_HASH.test(value)) continue
      if (isBase64Value(value)) {
        findings.push({ kind: 'high-entropy', line, hint: 'base64 value', ...judge(value) })
        continue
      }
      if (looksLikePath(value) || looksLikeHash(value) || CONTENT_HASH.test(value)) continue
      // A URL-safe key split at its own - and _ hides in short runs: judge it whole too.
      if (isBase64UrlValue(value)) {
        findings.push({ kind: 'high-entropy', line, hint: 'URL-safe base64 value', ...judge(value) })
        continue
      }
      if (isStrictHighEntropy(value)) findings.push({ kind: 'high-entropy', line, hint: 'long high-entropy value', ...judge(value) })
    }
  })

  return { findings, entropySkipped: minified }
}

export const hasSecrets = (text: string): boolean => scanForSecrets(text).length > 0
