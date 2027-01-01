# openclaw-zulip

[![CI](https://github.com/whizzlelabs/openclaw-zulip/actions/workflows/ci.yml/badge.svg)](https://github.com/whizzlelabs/openclaw-zulip/actions/workflows/ci.yml)

A clean-room [OpenClaw](https://github.com/openclaw/openclaw) channel plugin for [Zulip](https://zulip.com), built from scratch with the OpenClaw Plugin SDK.

## Features

- **Full Zulip messaging** — Streams, topics, DMs, reactions, media, edits, unsend
- **ACP topic bindings** — Bind ACP agent sessions to specific Zulip topics
- **Dual account modes** — Run as a bot or impersonate a user account
- **Stream-level controls** — Per-stream config (require mention, enable/disable)
- **Security** — DM policy enforcement, allow-from lists
- **Actions** — Channel list, channel info, member info queries

## Installation

Releases after openclaw-zulip **0.3.0** support OpenClaw **`>=2026.9.1 <2028.0.0`**.
They were tested on OpenClaw **2026.9.1**, **2026.12.27** and **2027.1.1-beta.1**; no
stable 2027 release was available to test. Version 0.3.0 itself declares support for
2026 hosts only (`>=2026.9.1 <2027.0.0`). Install openclaw-zulip 0.2.6 when using an
older OpenClaw host.

Node.js must meet your OpenClaw host's requirement: OpenClaw **2026.9.1** declares
`>=22.22.3 <23 || >=24.15.0 <25 || >=25.9.0`; OpenClaw **2026.12.27** and
**2027.1.1-beta.1** declare `>=24.16.0 <25 || >=26.1.0`.

ACP topic bindings still use the public `conversation-runtime` SDK export.
Although deprecated, its suggested thread-binding replacements are private
host facades, not supported third-party SDK exports. Removing this last import
requires a public binding registration API from OpenClaw; progress is tracked
in [#69](https://github.com/whizzlelabs/openclaw-zulip/issues/69).

```bash
openclaw plugins install openclaw-zulip
```

## Configuration

Add a `channels.zulip` section to your OpenClaw config:

```yaml
channels:
  zulip:
    serverUrl: https://your-org.zulipchat.com
    email: bot@your-org.zulipchat.com
    apiKey: your-bot-api-key
    mode: bot  # or "user"

    # Optional: per-stream overrides
    streams:
      general:
        requireMention: true   # only respond when mentioned
      private-ops:
        enabled: false         # ignore inbound messages entirely

    # Optional: working-state reactions for accepted messages
    reactions:
      enabled: true
      onStart: eyes
      onSuccess: check
      onError: cross_mark

    # Optional: multi-account setup
    accounts:
      work-bot:
        serverUrl: https://work.zulipchat.com
        email: bot@work.zulipchat.com
        apiKey: ...
```

### Account modes

| Mode | Description |
|------|-------------|
| `bot` | Connects as a Zulip bot (default). Messages appear from the bot identity. |
| `user` | Connects as a regular Zulip user. Messages appear from that user's identity. |

### Configuration fields

| Field | Required | Description |
|-------|----------|-------------|
| `serverUrl` | Yes | Zulip server URL |
| `email` | Yes | Bot or user email address |
| `apiKey` | Yes | Zulip API key |
| `mode` | No | `bot` (default) or `user` |
| `name` | No | Display label for the account |
| `enabled` | No | Set `false` to keep the account configured but inactive |
| `streams` | No | Per-stream config overrides — see [Per-stream config](#per-stream-config) |
| `dmPolicy` | No | DM handling policy — `pairing` (default), `allowlist`, `open`, `disabled` |
| `allowFrom` | No | Sender user IDs (number or string) or case-insensitive emails allowed for DM policies and command authorization |
| `dm` | No | Nested DM settings: `policy`, `allowFrom`, and `enabled` |
| `groupAllowFrom` | No | If nonempty, only listed sender user IDs or emails are processed in streams; `*` allows all |
| `replyToMode` | No | Reply targeting — `all` (default), `first`, `off` |
| `accounts` | No | Named sub-accounts, each taking the fields above |
| `defaultAccount` | No | Which named account to use when none is specified |

The equivalent nested `dm.policy` and `dm.allowFrom` fields also work. When both forms are set
at the same account level, the flat field wins; an account's settings override root defaults.
`groupAllowFrom` controls stream-message admission independently of DM `allowFrom`. An empty list
on a named account inherits the root list; without a root restriction, streams remain open. Use
`["*"]` to explicitly allow all stream senders on an account with a restricted root list. Stream
command authorization still uses `allowFrom`.

Numeric Zulip user IDs are the most reliable allowlist entries (numbers and numeric strings both
work). Email matching ignores case and surrounding whitespace for both message admission and
command authorization, but Zulip may report a placeholder API email when the sender's real address
is hidden, and addresses can change. See [Zulip's user API documentation](https://zulip.com/api/get-user-by-email).

### DM access policies and pairing

Message admission and command permission are decided once per message through the host ingress
resolver, before binding touches, reactions, typing indicators, session records or agent dispatch.
`dm.enabled` is resolved in account config: an account's `dm.enabled` overrides root `dm.enabled`,
and when it is unset the root value applies. `dm.enabled: false` forces the effective DM policy to
`disabled` regardless of `dmPolicy` / `dm.policy`, and security and allowlist adapters report that
same effective policy. Flat `dmPolicy` / `allowFrom` beat nested `dm.policy` / `dm.allowFrom` at the
same level, and account values beat root values.

| `dmPolicy` | Verified behavior |
|------------|-------------------|
| `pairing` (default) | Senders in `allowFrom` or in this account's pairing store are admitted. Unknown senders receive the host SDK pairing challenge by a 1:1 DM to the sender only — even if they wrote from a group DM — using their numeric Zulip user ID as the pairing ID. Their message (including commands) gets no agent turn and no other side effects. Repeat messages while a request is pending do not send another code. |
| `allowlist` | Only senders matching `allowFrom` are admitted. The pairing store is never consulted, and unknown senders are dropped without a reply or pairing code. |
| `disabled` | All DMs are dropped, including senders in `allowFrom` or the pairing store. No reply or pairing code is sent. |
| `open` | Everyone can chat, even when `allowFrom` is empty or lacks `"*"`. Commands are authorized only for senders matching the configured `allowFrom` (`"*"` authorizes everyone for commands too); pairing-store approvals do not authorize commands under `open`. |

> **Warning:** `dmPolicy: open` lets anyone who can DM the account talk to your agent, which may use
> its configured tools on their behalf. Restricting commands does not restrict those tools. Prefer
> `pairing` or `allowlist` unless every user on the Zulip server should have that access.

Additional rules:

- Under `pairing`, a sender in `allowFrom` is still admitted if reading the pairing store fails.
  Any other sender is dropped with an account-prefixed error log — no pairing code and no agent turn.
- An admitted sender whose command is not authorized (for example an `open` stranger running a
  command when `allowFrom` is someone else) is still dispatched as a message with
  `CommandAuthorized: false`, not dropped by admission. Streams keep their own rules: `groupAllowFrom`
  restricts stream admission only, never stream commands, and pairing approvals never grant stream
  commands. DM policy settings never restrict streams.
- Pairing challenges and drops are logged with the account prefix. Message content, pairing codes
  and credentials are never logged by the plugin.

#### Listing, approving and revoking DM access

Use an explicit `--account` for named accounts (or omit it on `pairing list` to list all accounts).
The verified `openclaw pairing` commands on OpenClaw 2026.9.1 and 2026.12.27 are `list` and
`approve`; that CLI has **no** `revoke` subcommand.

```bash
# List pending pairing requests (pending requests only, not already-approved senders).
# Treat --json output as sensitive: it contains pairing codes.
openclaw pairing list zulip --account <accountId>
openclaw pairing list --channel zulip --account <accountId> --json

# Approve a pending code for one account and optionally DM the requester.
openclaw pairing approve zulip <CODE> --account <accountId> --notify
```

Approvals are stored per Zulip account in the host pairing store; approving a sender on account A
does not admit them on account B. Approved senders are notified by DM from the bot identity of the
account on which they were approved.

#### Command ownership and pairing approvals (version differences)

Pairing approval and command ownership are separate, except for automatic first-owner bootstrap:

- **OpenClaw 2026.9.1:** `openclaw pairing approve` has **no `--owner` flag** and always attempts
  first-owner bootstrap. If `commands.ownerAllowFrom` has no configured owner yet, approval writes
  `commands.ownerAllowFrom: ["zulip:<numericUserId>"]` to config automatically.
- **OpenClaw 2026.12.27:** `openclaw pairing approve` does **not** change command ownership by
  default. Passing `--owner` (`openclaw pairing approve zulip <CODE> --account <accountId> --owner`)
  sets the first command owner only when none is configured yet, using
  `account:zulip:<accountId>:<numericUserId>` when an account is specified.

**Recommendation:** set a command owner *before* the first pairing approval so you choose who the
owner is and so OpenClaw 2026.9.1 never writes an unexpected numeric owner into config:

```bash
# Bare or channel-prefixed numeric user ID (both supported hosts):
openclaw config set commands.ownerAllowFrom '["zulip:<numericUserId>"]'
# Or account-scoped (OpenClaw 2026.12.27):
openclaw config set commands.ownerAllowFrom '["account:zulip:<accountId>:<numericUserId>"]'
# Restart the Gateway after editing owner config on a running installation.
```

Owner entries may use a bare numeric ID (`"200"`), a `zulip:`-prefixed numeric ID (`"zulip:200"`), or
an account-qualified selector (`"account:zulip:<accountId>:200"`, 2026.12.27 only). The
account-qualified form restricts that owner to one Zulip account; bare and `zulip:`-prefixed entries
apply across all Zulip accounts on the Gateway. Email entries (`"<email>"` or `"zulip:<email>"`) also
work for owners; write them exactly as Zulip reports them, because 2026.9.1 compares case. Entries in
`commands.allowFrom` take a bare ID or email without a `zulip:` prefix.

> **Warning:** Do not use the account-qualified form on OpenClaw 2026.9.1. It matches nobody there, so
> as the only owner entry it leaves Zulip senders with session reset commands only.

> **Warning:** Zulip user IDs are unique only within one Zulip server. If the Gateway connects to
> more than one server, `"200"` and `"zulip:200"` also match whoever has ID 200 on the other servers
> and make that person an owner. Use email entries, or the account-qualified form on 2026.12.27. The
> first approval on 2026.9.1 writes the unscoped form, so set an owner before approving anyone.

What command ownership means and what it does to everyone else (verified on both hosts, with this
plugin's `enforceOwnerForCommands: false`):

- A command owner can run **owner-only commands** (`/diagnostics`, `/export-session`,
  `/export-trajectory`, `/config`, etc.) and **approve exec requests**. Pairing alone does not make
  someone an owner on 2026.12.27 without `--owner` (nor on 2026.9.1 once any owner exists).
- Once `commands.ownerAllowFrom` has at least one owner and `commands.allowFrom` is **not**
  configured, **other senders keep only session reset commands** (`/new`, `/reset` — host
  `reset-only` access). Their ordinary non-command DMs still reach the agent normally, and their
  admitted non-owner commands are not run.
- If `commands.allowFrom` **is** configured (an object with a `zulip` list or a `"*"` fallback list),
  command access — including reset commands — is granted only to senders matching that applicable
  list (or `"*"` inside it); everyone else gets `denied` for commands, not `reset-only`.

The plugin reports `SenderId` to the host as the numeric Zulip user ID only when `commands.ownerAllowFrom`
or the applicable `commands.allowFrom` list names that numeric ID for this channel/account and no
applicable entry names the sender's email; otherwise `SenderId` stays the sender's email (matching
bare `<id>`, `zulip:<id>` and account-qualified owner entries). This lets numeric owner entries match
the host's owner comparison without changing email-based configs. It never changes DM admission or
the plugin's `commandAuthorized` result, and `From` / `SenderUsername` remain the sender's email.

If you restrict tools per sender with `toolsBySender`, prefer `username:<email>` keys. Rules keyed by
`id:<email>` or `channel:zulip:<email>` stop matching a person once they are reported by numeric ID,
which can silently drop the restriction.

> **Pending request limit:** Pairing requests expire after 1 hour and each account holds at most
> 3 pending requests. When 3 requests are already pending, OpenClaw 2026.12.27 tells a new requester
> `"This bot is not taking new access requests right now. Try again later."`, whereas OpenClaw 2026.9.1
> drops the new request silently with no reply DM (senders with an existing pending request keep
> their current code on both versions).

To inspect config allowlists and pairing-store entries together, send these slash commands in a DM
from a sender authorized for commands (`/allowlist list` also shows the account's effective DM policy):

```text
/allowlist list dm --channel zulip --account <accountId>
```

To **revoke an approved pairing-store entry**, either:

- Send this slash command from an **owner** DM (`commands.ownerAllowFrom` must include that sender),
  with `commands.config: true` and the channel's `configWrites` not set to `false`:

  ```text
  /allowlist remove dm <numericUserId> --store --channel zulip --account <accountId>
  ```

- Or call the host store API from a plugin/gateway context:
  `runtime.channel.pairing.removeAllowFromStoreEntry({ channel: "zulip", accountId, entry: "<numericUserId>" })`
  (equivalently `createChannelPairingController({ core, channel: "zulip", accountId }).removeAllowFromStoreEntry(entry)`).

Revocation takes effect on the sender's next message without a gateway restart: under `pairing` they
receive a new pairing challenge instead of an agent turn. If the sender is also listed in config
`allowFrom`, remove them there too — config `allowFrom` independently admits them. To clear a pending
request without approving it, use **Dismiss** in **Settings → Channels → DM access requests** in the
Control UI.

> **Upgrade note:** Earlier releases documented `pairing` as the default but still gave unknown DM
> senders a full agent turn. Now that the policy is enforced, unapproved senders on `pairing` must
> complete pairing or be added to `allowFrom` before the agent processes their messages, including
> people who already chat with it. With `disabled` or `dm.enabled: false`, all DMs are dropped;
> pairing or `allowFrom` does not restore access until the policy is changed.

### Working-state reactions

Reactions are off unless configured. Set `reactions` on the `channels.zulip` section to apply the
same behavior to every account. `onStart` is added when an accepted message starts processing and
removed when dispatch settles. `onSuccess` is added only after a reply is delivered; a turn that
ends without a reply gets no terminal reaction. `onError` is added if dispatch or delivery fails.
Messages dropped at ingress, such as own-message echoes or disabled streams, get no reaction.
Set `enabled: false` to disable a configured reaction block.

### Per-stream config

Each key under `streams` is a stream name, and takes:

| Field | Description |
|-------|-------------|
| `enabled` | Set `false` to ignore inbound messages in this stream entirely |
| `requireMention` | Set `true` to only respond in this stream when the account is mentioned |

```yaml
streams:
  Homelab:
    requireMention: true
  Audit Log:
    enabled: false
```

`enabled: false` makes the stream **passive**: inbound messages are dropped before any session,
typing indicator, reaction, or agent dispatch happens, so a disabled stream costs no tokens. The
account stays subscribed and fully capable in the other direction — it can still send messages to
the stream and read or search it through agent tools. Use this for streams an account needs to
watch or write to, but shouldn't react to on its own.

The policy is per account: several accounts can subscribe to the same stream and each choose
passive or active independently.

Only an explicit `enabled: false` disables a stream. Streams that are unconfigured, or configured
without an `enabled` value, are processed as usual.

Stream names are matched ignoring case and surrounding whitespace. A key that is entirely numeric
is matched against the stream **ID** instead, which survives a stream being renamed:

```yaml
streams:
  "42":
    enabled: false
```

Numeric keys are ID selectors *only* — they are never matched against a stream's name, so a key of
`"42"` will not pick up a stream that happens to be named `42`. A stream whose name is entirely
digits can therefore only be configured by its ID.

## Finding and sending to destinations

Agents can use `conversations_list` with `channel: "zulip"` and a display-name or visible-email
`query` to find people (including bots) and streams. Zulip may mask a user's real email address;
search by name if that email finds nothing. The result includes the account ID, native user or stream ID,
and an exact `conversationRef`. Use that reference with `conversations_send` or
`conversations_turn` to address a discovered DM or topic without choosing an account or formatting
a raw target. To explore existing topics, first find the stream ID, then query `<stream_id>/` or
`<stream_id>/<topic_search>`; for example, `42/` lists accessible, named topics in stream 42.
Numeric topic selectors use stream IDs only. For a stream whose name contains `/`, an exact
name query finds the stream; use its numeric ID when exploring topics to avoid ambiguity.
A stream-only reference has no topic and cannot be used to send a stream message.

For a new topic, use the shared `message` tool when the agent's tool policy allows it. Set its
target to `stream:<name_or_id>/<topic>`, or use `stream:<name_or_id>` with a separate `threadId`.
For a new DM, use `user:<email_or_id>` (or `dm:<user_id>`). Bare numeric targets are ambiguous
between user and stream IDs. The plugin supplies these hints to agents in Zulip conversations and
in target-resolution errors; no separate Zulip skill is required for destination syntax.

In multi-account setups, use OpenClaw's agent/channel account bindings to associate each agent
with its sending account. `defaultAccount` is a channel-wide fallback, not an agent-to-account
mapping. The plugin receives the account chosen by OpenClaw for raw message sends; conversation
references carry their own account identity.

## ACP topic bindings

A binding ties an ACP agent session to a specific Zulip conversation, so messages arriving there
are routed to that session instead of starting a new one. Bindings are matched by pattern:

| Pattern | Matches |
|---------|---------|
| `<stream_id>/<topic>` | One exact topic in one stream |
| `<stream_id>/*` | Any topic in that stream |
| `*/<topic>` | That topic name in any stream |
| `<stream_id>` | The stream as a whole, or a DM conversation |

More specific patterns win: exact stream + exact topic outranks a wildcard on either side.

Bindings are created at runtime through OpenClaw's binding commands — there is no binding section
in the plugin config. **They are held in memory and do not survive a gateway restart**, so treat
them as session-scoped rather than durable configuration.

## Capabilities

| Feature | Supported |
|---------|-----------|
| Direct messages | Yes |
| Group conversations (streams) | Yes |
| Threads (topics) | Yes |
| Reactions | Yes |
| Message editing | Yes |
| Unsend | Yes |
| Reply | Yes |
| Media | Yes |
| ACP topic bindings | Yes |
| Native commands | No |
| Polls | No |

## Migrating from openclaw-channel-zulip

If you're replacing the old `openclaw-channel-zulip` plugin, note these config changes:

### Config field renames

| Old field | New field |
|-----------|-----------|
| `url` | `serverUrl` |

### Streams format change

The old plugin used an array of stream names:

```yaml
streams:
  - "AI System"
  - "Homelab"
```

The new plugin uses an object with per-stream config:

```yaml
streams:
  AI System:
    requireMention: true
  Homelab:
    enabled: true
```

To migrate, convert each stream name to a key with `{}` (empty config) or add per-stream settings as needed.

## Development

```bash
git clone https://github.com/whizzlelabs/openclaw-zulip.git
cd openclaw-zulip
npm install
npm run build
npm test
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for the full development workflow.

## License

[MIT](LICENSE)
