# Manual deployment E2E suite

`npm run test:e2e` runs Vitest against an already deployed OpenClaw plugin and a real Zulip organization. The driver uses Zulip's REST API directly, with a separate test sender, so it does not share the plugin's client implementation. Each run checks a topic reply, isolation between two topics, a direct reply carrying a unique prompt marker, and the acknowledgement reaction sequence (start added, start removed, success added) on a topic message. A separate fixture checks failed outbound delivery: the sender can post in its channel, but the configured agent cannot. It must produce no reply and change the acknowledgement from start to error. The suite also calls the running OpenClaw Gateway's `conversations.list` and `conversations.send` methods through the installed `openclaw` CLI to verify bot-user discovery, discovered DM delivery, and existing-topic discovery/delivery. Those checks use exact conversation references and verify the resulting messages independently through Zulip's REST API; no model behavior is involved. It leaves test messages and terminal reactions in Zulip for diagnosis.

Set `E2E_ZULIP_URL`, `E2E_SENDER_EMAIL`, `E2E_SENDER_API_KEY`, `E2E_BOT_NAME`, `E2E_STREAM`, `E2E_ACK_START`, `E2E_ACK_SUCCESS`, `E2E_ACK_ERROR`, `E2E_FAILURE_AGENT_NAME`, `E2E_FAILURE_STREAM`, `E2E_AGENT_ID`, `E2E_ACCOUNT_ID`, and `E2E_DIRECTORY_BOT_NAME`. The `openclaw` CLI must be available and authenticated to call the local running Gateway; `E2E_AGENT_ID` and `E2E_ACCOUNT_ID` must identify the same configured Zulip route. `E2E_DIRECTORY_BOT_NAME` names a bot user visible to that account. The deployed plugin must have section-level acknowledgement reactions enabled with those emoji names; the sender must be able to receive reaction events for its messages. The failure channel must let the sender post while denying the failure agent permission to post, and no other configured agent should process that channel. The same failure fixture may be used when the success tests target different accounts. `E2E_REPLY_TIMEOUT_MS` is optional (default 120000). For a private CA, set Node's `NODE_EXTRA_CA_CERTS` to its certificate path before starting npm. Keep credentials outside the repository and test logs. Missing configuration fails the suite; tests never silently skip. Vitest may print the test VM's working directory; its output may be shared after checking for credentials and details of unrelated infrastructure.

The unique marker verifies that the DM content reaches the model and returns in its answer; it is not a general assessment of model quality. The failure fixture covers a Zulip delivery error, not a model/provider error that OpenClaw may turn into a delivered error message. Run it only against a dedicated test organization. It does not install or choose a plugin build; record the installed plugin and OpenClaw versions alongside the result. Keep surrounding infrastructure and access instructions in operator-specific documentation. Future CI can execute the same `npm run test:e2e` command after installing the exact package artifact into an isolated environment.

## Scripted model (optional, deterministic replies)

`npm run test:e2e` works unchanged with a real model or with the scripted model. The scripted model is a small, dependency-free OpenAI-compatible chat completions server (`e2e/scripted-model.ts`, Node built-ins only) for a **dedicated test installation** — never point a shared or production gateway at it, because its replies are canned and never use tools.

It binds `127.0.0.1` only. Start it on the same host as the gateway (requires Node >=24, which runs the erasable TypeScript file natively):

```bash
npm run e2e:model
```

It listens on port `4319` by default; set `E2E_MODEL_PORT` to override it. The OpenAI base URL is `http://127.0.0.1:<port>/v1`. It exits cleanly on `SIGINT` and `SIGTERM`, including while delayed replies are pending. The existing prompt markers (`Include this exact marker in your reply: <marker>`, `Reply with this exact test marker: <marker>`, and bare `e2e-...-<8 hex>` markers) are echoed in the reply; otherwise a short fixed string is returned. Only the latest `role: "user"` message (string or text-part array) is used for markers and directives — earlier messages and system messages are ignored — but an envelope or quoted/queued text inside that same user message can contain earlier markers or directives. Within the latest user message the **last** instructed marker wins (falling back to the last bare `e2e-...-<8 hex>` token only if no instructed marker is present), and the **last** occurrence of each directive wins (if that last occurrence is invalid, the directive is ignored rather than falling back to an earlier one).

Directives (in the latest user message):

- `[[e2e:delay=<ms>]]` — waits before the first response token (or whole non-streaming response) without blocking other requests. Non-negative integers only, capped at `90000` ms (below the default 120 s reply timeout). Last occurrence wins.
- `[[e2e:media=<reference>]]` — appends a standalone `MEDIA:<reference>` line (OpenClaw's legacy final-reply attachment syntax; see `docs/reference/rich-output-protocol.md` in OpenClaw). References must match `[A-Za-z0-9._~:/+-]+` (max 2048 chars, no `..` segments) and start with `/`, `./`, `~/` or `https://`; invalid or line-injecting references are ignored. Use an existing local path on the gateway host or a public `https:` URL — OpenClaw rejects non-HTTPS remote media URLs. Last occurrence wins.

`GET /requests?marker=<text>` returns `{ count, requests }`, matching entries whose latest user message contained `<marker>` as an `e2e-...` marker token. It matches every marker token in the latest user message — not just the one that won the reply — and that can include a topic name (`uniqueTopic` topics are themselves `e2e-...` tokens). Tests that count requests per topic should therefore use a per-message marker that differs from the topic. Each entry contains only `startTime` and `endTime` (epoch milliseconds; `endTime` is `null` while pending) and recognised `directives` (`{ delayMs?, media? }`). It keeps at most the last 500 chat requests and never stores or returns full prompts, system messages or headers. Oversized bodies (>1 MiB) return `413`, malformed JSON `400`, and unknown routes `404`, all as JSON errors.

Generic OpenClaw custom-provider configuration (used with OpenClaw 2026.12.27; keys verified against the `openclaw@2026.9.1` types `ModelProviderConfig`/`ModelDefinitionConfig` and `docs/concepts/model-providers.md`):

```json5
{
  agents: {
    defaults: {
      model: { primary: "e2e-scripted/scripted-e2e" },
    },
  },
  models: {
    providers: {
      "e2e-scripted": {
        baseUrl: "http://127.0.0.1:4319/v1",
        apiKey: "e2e-scripted", // placeholder; the server does not check auth
        api: "openai-completions",
        timeoutSeconds: 120,
        models: [
          {
            id: "scripted-e2e",
            name: "Scripted E2E model",
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 200000,
            maxTokens: 8192,
          },
        ],
      },
    },
  },
}
```

Point `E2E_AGENT_ID` at the agent configured to use this model (or set its primary model accordingly). OpenClaw trusts the exact configured loopback `baseUrl` origin for model requests; other private/loopback origins require `models.providers.<id>.request.allowPrivateNetwork: true`.

## DM pairing suite (`npm run test:e2e:pairing`)

`npm run test:e2e:pairing` is a separate opt-in live suite (`vitest.e2e-pairing.config.ts`, file
`e2e/pairing.test.ts`). It is excluded from `npm run test:e2e`, and `test:e2e` never loads it; both
scripts type-check `e2e/tsconfig.json` (which covers both suites). It requires a running Gateway
with the plugin under test installed, a Zulip bot account with `dmPolicy: pairing` (the default)
and `dm.enabled` not `false`, and a **dedicated unpaired Zulip sender identity** that is not in that
account's `allowFrom` and has no existing pairing approval on it. Do not point this at a shared
production bot account. The target account must also have fewer than 3 pending pairing requests.

**Precondition — a command owner must already be configured:** before sending any DM, the test runs
`openclaw config get commands.ownerAllowFrom --json` and checks in memory that at least one non-wildcard
owner entry exists. It refuses to run (fails, never skips) if none is configured, and never prints the
values or edits operator config. This matters on OpenClaw 2026.9.1, whose `pairing approve` otherwise
auto-writes `commands.ownerAllowFrom: ["zulip:<numericId>"]` for the approved sender and locks other
senders out of non-reset commands. Set `commands.ownerAllowFrom` and restart the Gateway before running.

Required environment variables (missing or blank values fail immediately — tests never skip):

- `PAIRING_E2E_ZULIP_URL` — Zulip HTTP(S) origin without credentials, query or fragment.
- `PAIRING_E2E_SENDER_EMAIL` and `PAIRING_E2E_SENDER_API_KEY` — credentials of the dedicated
  unpaired sender user (not the bot).
- `PAIRING_E2E_BOT_NAME` — full name of the bot user, used to resolve its user ID.
- `PAIRING_E2E_ACCOUNT_ID` — Zulip plugin account ID on the Gateway to pair against.

Optional: `PAIRING_E2E_REPLY_TIMEOUT_MS` (1000–120000, default 120000). The `openclaw` CLI must be
on `PATH` and able to run `config get` / `pairing list` / `pairing approve` against the Gateway. For a non-default
Gateway state directory or config path, export the same `OPENCLAW_STATE_DIR` and/or
`OPENCLAW_CONFIG_PATH` used by the Gateway so the CLI and the host pairing-store calls operate on
the same state. The account's agent must answer a direct message containing
`Reply with this exact test marker: <marker>` with `<marker>` (a real model or the scripted model
above both work).

What it checks, in one flow:

1. The unpaired sender DMs the bot a prompt with a unique marker. It observes a pairing challenge
   DM from the bot and verifies that no bot message contains the marker (no agent answer).
2. It finds that sender's pending request with
   `openclaw pairing list --channel zulip --account <accountId> --json` and approves it with
   `openclaw pairing approve --channel zulip <code> --account <accountId>`, then confirms the
   account's pairing store contains the sender's numeric Zulip user ID.
3. The sender DMs again with a fresh marker and observes an agent reply containing that marker.
4. Because the verified `openclaw pairing` CLI has no `revoke` subcommand, it revokes the approval
   through the host pairing-store mutation function (`removeChannelAllowFromStoreEntry` for this
   channel and account), confirms the store entry is gone, and sends a third marked DM. It verifies
   that a new pairing challenge arrives instead of an agent reply with the marker — no restart.

The `finally` cleanup always attempts store revocation **and** dismissal of any pending pairing
requests for that sender on that account as independent steps: even if revocation throws, dismissal
still runs, and all failures (plus any test failure) are reported together. Dismissal uses the opaque
pairing request ID (computed as `resolveChannelPairingRequestId` from channel, account, stored `id`
and `createdAt`), then re-lists via the CLI and fails if any request for that sender is still pending.
Pairing codes, message contents and credentials are never printed to stdout/stderr by the test. CI
does not run live E2E tests; run the suite manually:

```bash
npm run test:e2e:pairing
```
