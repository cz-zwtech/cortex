# telegram

Cortex's channel to the operator on Telegram: items from producers, replies
routed to roles, alerts. It runs in the Cortex host on a service node
(`cortex-install --service --with telegram`). At start it joins its member
(`member`, default `telegram-1`) to the role `telegram`, so sessions can reach
it without a service install.

## It has no built-in bot

The module refuses to run until an install names, for each bot it may use:

- **the identity Telegram must report** for the token (`identity.username`,
  checked with getMe when the service starts);
- **where the token comes from**, as a secret reference, never the value;
- **the operators' chats**, also as secret references. The bot sends only to
  these chats and answers only them.

Nothing has a default: no key name, no path, no bot. Anything missing or
mismatched refuses the bot, with the reason in `cortex-status` and the host
log:

| Case | What happens |
| --- | --- |
| no `telegram.json` | the module does not start ("not configured") |
| a token-shaped value in `telegram.json` | the file is refused |
| the old shape (`tokenEnv`, `chatEnv`) | refused; run `migrate` (below) |
| the token source gives nothing | that bot is refused, not run |
| getMe reports another username | that bot is refused, and nothing is sent through it |
| Telegram does not answer getMe | the bot waits, retrying each minute; its messages stay queued |
| `http.listen` set without `http.publishToken` | the file is refused |

## Secret references

```json
{ "from": "bao", "path": "kv/cortex/secrets", "key": "TG_MY_BOT_TOKEN" }
{ "from": "env", "name": "TG_MY_BOT_TOKEN" }
```

- `bao`: the module reads the secret from OpenBao itself when it starts,
  through `bao-run` (its AppRole login, from `BAO_ADDR`, `BAO_ROLE_ID` and
  `BAO_SECRET_ID`), and holds it in memory only. An environment variable of the
  same name is never read: there is no fallback.
- `env`: for an install without OpenBao. Write it explicitly; it is never assumed.
  The host reads these from its environment: `cortex-telegram-admin unit` prints a
  unit that loads `~/.config/ckn/telegram.env` (you create it, chmod 600, with the
  names it lists) and leaves OpenBao out unless a reference uses it.

## Setting it up

Without OpenBao, the same with env references:

```sh
cortex-telegram-admin init --bot dev --username @my_cortex_bot \
  --token env:TG_MY_BOT_TOKEN --operator alex --chat env:TG_MY_CHAT_ID
```

With OpenBao:

```sh
cortex-telegram-admin init \
  --bot dev --username @my_cortex_bot \
  --token bao:kv/cortex/secrets#TG_MY_BOT_TOKEN \
  --operator alex --chat bao:kv/cortex/secrets#TG_MY_CHAT_ID \
  --publish bao:kv/cortex/secrets#TG_PUBLISH_TOKEN
```

`--operator` names the person who talks to the bot (`alex` here); notices say
"The operator (alex) expects an answer".

`init` writes `telegram.json` only after every reference resolves and Telegram
reports the named username for the token. Then restart the Cortex host.

**Triage role.** Ask the human which role, if any, sorts out operator messages
that no role owns: an orchestrator role, or none. Pass it as
`--triage <role>` (stored as `triageRole`); leave it out, or pass
`--triage none`, for the default.

- none: every role with a live member is asked to claim the message, and the
  first claim wins. Telegram needs no orchestrator.
- a role: that role gets the message as work; the other live roles get a
  notice only. Any role may still claim it. If the triage role cannot be
  reached, every live role is asked, as with none.

- `cortex-telegram-admin check` says, for each reference, whether it resolves
  (yes or no, never the value).
- `cortex-telegram-admin migrate --secrets-path <path> --username <bot>=@name [--apply]`
  rewrites a `telegram.json` of the old shape: each environment variable name
  becomes an OpenBao reference under the path, and each bot gets its identity.
  Without `--apply` it prints the result; with it, the old file is kept beside
  the new one.
- `cortex-telegram-admin unit` prints the Cortex host's systemd unit. It passes
  no secrets: the module reads its own (OpenBao through bao-run, or the env file
  the unit names).

More bots (per role, per person) are more entries in `bots`, each with the same
required fields.

## Routing and answering

An operator message goes to a role by a prefix route, by an explicit role name
at its start, as a reply to a message a role sent, or by an item tag. The
owner is told by reference (the text never travels in comms) and answers with
`cortex-telegram send --reply-to <inbound id>`. A message nothing matches goes
to the triage role, or to every live role to claim. The notices and the answers,
with worked examples, are in [docs/agents/telegram.md](../../docs/agents/telegram.md).

**Service tag (a module-install trust concern).** On the node that runs the
module, comms shows the service member's messages as `[service: telegram]`
instead of the claim and untrusted-peer framing. The tag comes only from the
module's own registration on that node (`comms.ensureMember`): installing a
module is already full trust on the node. It is never taken from a member's
own metadata, and never given to a message from another node or through a
gateway: sessions on other nodes see the same notices as ordinary work.
