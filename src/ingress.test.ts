import { describe, it, expect, vi } from "vitest";
import { resolveIngressDecision, resolveStreamName, type IngressDecision } from "./ingress.js";
import { resolveZulipAccount } from "./config.js";
import { zulipConfigSchema } from "./config-schema.js";
import type { CoreConfig, ZulipResolvedAccount, ZulipStreamConfig } from "./types.js";
import type { ZulipMessage } from "./zulip-client.js";

const SELF_ID = 100;

function makeAccount(
  overrides: Partial<ZulipResolvedAccount> = {},
): ZulipResolvedAccount {
  return {
    accountId: "default",
    mode: "bot",
    serverUrl: "https://zulip.example.com",
    email: "bot@example.com",
    apiKey: "secret-key",
    enabled: true,
    configured: true,
    dmPolicy: "pairing",
    allowFrom: [],
    groupAllowFrom: [],
    replyToMode: "all",
    streams: {},
    ...overrides,
  };
}

function streamMessage(overrides: Partial<ZulipMessage> = {}): ZulipMessage {
  return {
    id: 1,
    sender_id: 200,
    sender_email: "someone@example.com",
    sender_full_name: "Someone",
    type: "stream",
    stream_id: 42,
    subject: "a topic",
    display_recipient: "Claudestial Planetarium",
    content: "hello",
    timestamp: 1_700_000_000,
    ...overrides,
  };
}

function dmMessage(overrides: Partial<ZulipMessage> = {}): ZulipMessage {
  return {
    id: 2,
    sender_id: 200,
    sender_email: "someone@example.com",
    sender_full_name: "Someone",
    type: "private",
    display_recipient: [
      { id: 200, email: "someone@example.com", full_name: "Someone" },
      { id: SELF_ID, email: "bot@example.com", full_name: "Bot" },
    ],
    content: "hello",
    timestamp: 1_700_000_000,
    ...overrides,
  };
}

async function decide(
  account: ZulipResolvedAccount,
  message: ZulipMessage,
  opts: {
    shouldComputeAuth?: boolean;
    store?: string[];
    storeError?: boolean;
    readStore?: () => Promise<string[]>;
  } = {},
): Promise<{ decision: IngressDecision; readStore: ReturnType<typeof vi.fn> }> {
  const readStore = vi.fn(opts.readStore ?? (async () => {
    if (opts.storeError) throw new Error("store unavailable");
    return opts.store ?? [];
  }));
  const decision = await resolveIngressDecision({
    account,
    selfUserId: SELF_ID,
    message,
    shouldComputeAuth: opts.shouldComputeAuth ?? false,
    readStoreAllowFrom: readStore,
  });
  return { decision, readStore };
}

function withStream(name: string, config: ZulipStreamConfig) {
  return makeAccount({ streams: { [name]: config } });
}

describe("resolveIngressDecision — stream gating (#80)", () => {
  it("drops a message in a stream configured with enabled: false", async () => {
    const { decision } = await decide(withStream("Claudestial Planetarium", { enabled: false }), streamMessage());
    expect(decision).toMatchObject({ action: "drop", reason: "stream-disabled" });
  });

  it.each([
    { enabled: true },
    {},
    { requireMention: true },
  ] as ZulipStreamConfig[])("processes an enabled or unconfigured stream config %j", async (config) => {
    const { decision } = await decide(withStream("Claudestial Planetarium", config), streamMessage());
    expect(decision.action).toBe("process");
  });

  it("processes an unconfigured stream", async () => {
    const { decision } = await decide(makeAccount(), streamMessage());
    expect(decision.action).toBe("process");
  });

  it("matches config keys that differ in case and surrounding whitespace and by stream id", async () => {
    const byName = withStream("  claudestial planetarium  ", { enabled: false });
    expect((await decide(byName, streamMessage())).decision).toMatchObject({ reason: "stream-disabled" });
    const byId = withStream("42", { enabled: false });
    expect((await decide(byId, streamMessage({ display_recipient: "Renamed" }))).decision)
      .toMatchObject({ reason: "stream-disabled" });
  });

  it("does not confuse a different stream with a disabled one", async () => {
    const account = withStream("Claudestial Planetarium", { enabled: false });
    expect((await decide(account, streamMessage({ stream_id: 43, display_recipient: "Homelab" }))).decision.action)
      .toBe("process");
  });

  it("decides per account and prefers an explicitly supplied stream name", async () => {
    const passive = withStream("Claudestial Planetarium", { enabled: false });
    expect((await decide(passive, streamMessage())).decision.action).toBe("drop");
    expect((await decide(makeAccount({ accountId: "active" }), streamMessage())).decision.action).toBe("process");
    const explicit = await resolveIngressDecision({
      account: withStream("Resolved Name", { enabled: false }),
      selfUserId: SELF_ID,
      message: streamMessage({ display_recipient: "Stale Name" }),
      streamName: "Resolved Name",
    });
    expect(explicit).toMatchObject({ reason: "stream-disabled" });
  });

  it("never gates DMs on stream config or stream gates on DM policy", async () => {
    expect((await decide(withStream("Claudestial Planetarium", { enabled: false }), dmMessage())).decision.action)
      .toBe("pair");
    expect((await decide(makeAccount({ dmPolicy: "disabled", allowFrom: [] }), streamMessage())).decision.action)
      .toBe("process");
  });

  it("drops unlisted stream senders when groupAllowFrom is nonempty and leaves empty lists open", async () => {
    const restricted = makeAccount({ groupAllowFrom: ["other@example.com"] });
    expect((await decide(restricted, streamMessage())).decision).toMatchObject({ reason: "group-not-allowed" });
    expect((await decide(makeAccount({ groupAllowFrom: [] }), streamMessage())).decision.action).toBe("process");
  });

  it.each([
    ["email", ["someone@example.com"]],
    ["mixed-case email", ["  Someone@Example.com "]],
    ["numeric user id number", [200]],
    ["numeric user id string", ["200"]],
    ["wildcard", ["*"]],
  ] as const)("allows a stream sender listed in groupAllowFrom by %s", async (_label, entries) => {
    expect((await decide(makeAccount({ groupAllowFrom: [...entries] }), streamMessage())).decision.action).toBe("process");
  });

  it("requires a user ID when Zulip hides the sender's real email", async () => {
    const message = streamMessage({ sender_email: "user200@zulip.example.com" });
    expect((await decide(makeAccount({ groupAllowFrom: ["someone@example.com"] }), message)).decision)
      .toMatchObject({ reason: "group-not-allowed" });
    expect((await decide(makeAccount({ groupAllowFrom: [200] }), message)).decision.action).toBe("process");
  });

  it("enforces validated nested config sender lists", async () => {
    const parsed = zulipConfigSchema.runtime.safeParse({
      accounts: { work: {
        dm: { policy: "allowlist", allowFrom: [201] },
        groupAllowFrom: [201],
      } },
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const account = resolveZulipAccount({ channels: { zulip: parsed.data } } as CoreConfig, "work");
    expect((await decide(account, dmMessage())).decision.action).toBe("drop");
    expect((await decide(account, streamMessage())).decision).toMatchObject({ reason: "group-not-allowed" });
  });

  it("drops self messages and disabled streams without reading the pairing store", async () => {
    const self = await decide(makeAccount(), dmMessage({ sender_id: SELF_ID }));
    expect(self.decision).toMatchObject({ action: "drop", reason: "self" });
    const disabledStream = await decide(withStream("Claudestial Planetarium", { enabled: false }), streamMessage());
    expect(disabledStream.decision).toMatchObject({ action: "drop", reason: "stream-disabled" });
    expect(self.readStore).not.toHaveBeenCalled();
    expect(disabledStream.readStore).not.toHaveBeenCalled();
  });

  it("uses only allowFrom for stream command authorization, never groupAllowFrom or the pairing store", async () => {
    const groupOnly = await decide(
      makeAccount({ allowFrom: ["owner@example.com"], groupAllowFrom: ["Someone@Example.com"] }),
      streamMessage({ content: "/status" }),
      { shouldComputeAuth: true, store: ["200"] },
    );
    expect(groupOnly.decision).toEqual({ action: "process", commandAuthorized: false });

    const wildcardGroupOnly = await decide(
      makeAccount({ allowFrom: [], groupAllowFrom: ["*"] }),
      streamMessage({ content: "/status" }),
      { shouldComputeAuth: true, store: ["200"] },
    );
    expect(wildcardGroupOnly.decision).toEqual({ action: "process", commandAuthorized: false });
    expect(wildcardGroupOnly.readStore).not.toHaveBeenCalled();

    for (const allowFrom of [[200], ["200"], ["SOMEONE@example.com"], ["*"]]) {
      const owner = await decide(
        makeAccount({ dmPolicy: "pairing", allowFrom, groupAllowFrom: [] }),
        streamMessage({ content: "/status" }),
        { shouldComputeAuth: true, store: [] },
      );
      expect(owner.decision).toEqual({ action: "process", commandAuthorized: true });
    }

    const storeOnly = await decide(
      makeAccount({ allowFrom: [], groupAllowFrom: [] }),
      streamMessage({ content: "/status" }),
      { shouldComputeAuth: true, store: ["200"] },
    );
    expect(storeOnly.decision).toEqual({ action: "process", commandAuthorized: false });
    expect(storeOnly.readStore).not.toHaveBeenCalled();
  });

  it("dispatches stream commands from non-command messages or shouldComputeAuth false with auth false", async () => {
    const { decision } = await decide(
      makeAccount({ allowFrom: [200] }),
      streamMessage({ content: "hello" }),
      { shouldComputeAuth: false },
    );
    expect(decision).toEqual({ action: "process", commandAuthorized: false });
  });
});

describe("resolveIngressDecision — DM policies", () => {
  it("pairing sends unknown senders to pairing for ordinary messages and commands, not agent turns", async () => {
    const account = makeAccount({ dmPolicy: "pairing" });
    const ordinary = await decide(account, dmMessage());
    expect(ordinary.decision.action).toBe("pair");
    const command = await decide(account, dmMessage({ content: "/status" }), { shouldComputeAuth: true });
    expect(command.decision.action).toBe("pair");
  });

  it("replaces the old soft pairing behavior", async () => {
    const { decision } = await decide(makeAccount({ dmPolicy: "pairing", allowFrom: [] }), dmMessage());
    expect(decision.action).not.toBe("process");
    expect(decision.action).toBe("pair");
  });

  it("pairing admits configured allowFrom senders by numeric ID (number or string), case-insensitive email and wildcard", async () => {
    for (const entry of [200, "200", "  Someone@Example.com  ", "*"]) {
      const account = makeAccount({ dmPolicy: "pairing", allowFrom: [entry] });
      expect((await decide(account, dmMessage())).decision).toEqual({ action: "process", commandAuthorized: false });
      expect((await decide(account, dmMessage({ content: "/status" }), { shouldComputeAuth: true })).decision)
        .toEqual({ action: "process", commandAuthorized: true });
    }
  });

  it("pairing admits pairing-store approvals for DMs and consults only this account's store", async () => {
    const account = makeAccount({ accountId: "work", dmPolicy: "pairing" });
    const approved = await decide(account, dmMessage(), { store: ["200"] });
    expect(approved.decision.action).toBe("process");
    expect(approved.readStore).toHaveBeenCalledTimes(1);
    expect((await decide(account, dmMessage(), { store: ["201"] })).decision.action).toBe("pair");
  });

  it("allowlist admits only allowFrom and never consults the pairing store", async () => {
    const account = makeAccount({ dmPolicy: "allowlist", allowFrom: ["Someone@Example.com"] });
    const unknown = await decide(account, dmMessage({ sender_email: "other@example.com" }), { store: ["200"] });
    expect(unknown.decision).toMatchObject({ action: "drop", reason: "dm-not-allowed" });
    expect(unknown.readStore).not.toHaveBeenCalled();
    const command = await decide(account, dmMessage({ content: "/status", sender_email: "other@example.com" }), { shouldComputeAuth: true, store: ["200"] });
    expect(command.decision).toMatchObject({ action: "drop" });
    expect(command.readStore).not.toHaveBeenCalled();

    for (const entry of [200, "200", "someone@example.com", "SOMEONE@EXAMPLE.COM", "*"]) {
      const listed = makeAccount({ dmPolicy: "allowlist", allowFrom: [entry] });
      expect((await decide(listed, dmMessage())).decision).toEqual({ action: "process", commandAuthorized: false });
      expect((await decide(listed, dmMessage({ content: "/status" }), { shouldComputeAuth: true })).decision)
        .toEqual({ action: "process", commandAuthorized: true });
    }
  });

  it("allowlist drops store-approved senders who are not in allowFrom", async () => {
    const { decision } = await decide(
      makeAccount({ dmPolicy: "allowlist", allowFrom: [] }),
      dmMessage(),
      { store: ["200"] },
    );
    expect(decision).toMatchObject({ action: "drop", reason: "dm-not-allowed" });
  });

  it("disabled drops everyone including allowFrom, wildcard and store-approved senders", async () => {
    for (const allowFrom of [[], [200], ["*"]]) {
      for (const content of ["hello", "/status"]) {
        const { decision } = await decide(
          makeAccount({ dmPolicy: "disabled", allowFrom }),
          dmMessage({ content }),
          { shouldComputeAuth: content.startsWith("/"), store: ["200"] },
        );
        expect(decision).toMatchObject({ action: "drop", reason: "dm-not-allowed" });
      }
    }
  });

  it("open lets everyone chat but authorizes commands only for configured allowFrom", async () => {
    for (const content of ["hello", "/status"]) {
      const stranger = await decide(
        makeAccount({ dmPolicy: "open", allowFrom: ["owner@example.com"] }),
        dmMessage({ content }),
        { shouldComputeAuth: true, store: ["200"] },
      );
      expect(stranger.decision).toEqual({ action: "process", commandAuthorized: false });
      expect(stranger.readStore).not.toHaveBeenCalled();
    }

    for (const entry of [200, "200", "  SOMEONE@Example.com ", "*"]) {
      const owner = await decide(
        makeAccount({ dmPolicy: "open", allowFrom: [entry] }),
        dmMessage({ content: "/status" }),
        { shouldComputeAuth: true },
      );
      expect(owner.decision).toEqual({ action: "process", commandAuthorized: true });
    }

    const ownerOrdinary = await decide(
      makeAccount({ dmPolicy: "open", allowFrom: [200] }),
      dmMessage(),
      { shouldComputeAuth: false },
    );
    expect(ownerOrdinary.decision).toEqual({ action: "process", commandAuthorized: false });
  });

  it("passes an admitted sender's unauthorized command through with commandAuthorized false", async () => {
    const { decision } = await decide(
      makeAccount({ dmPolicy: "open", allowFrom: [201] }),
      dmMessage({ content: "/status" }),
      { shouldComputeAuth: true },
    );
    expect(decision).toEqual({ action: "process", commandAuthorized: false });
  });

  it("keeps flat/nested dm.enabled and policy precedence at the ingress gate", async () => {
    const rootDisabled = {
      channels: { zulip: {
        dmPolicy: "open",
        dm: { enabled: false },
        accounts: { work: { dm: { enabled: true, policy: "open" } }, other: {} },
      } },
    } as CoreConfig;
    expect((await decide(resolveZulipAccount(rootDisabled, "other"), dmMessage())).decision.action).toBe("drop");
    expect((await decide(resolveZulipAccount(rootDisabled, "work"), dmMessage())).decision.action).toBe("process");
  });
});

describe("resolveIngressDecision — pairing-store read failures", () => {
  it("still admits senders in allowFrom on store read failure, including commands and mixed-case emails", async () => {
    for (const entry of [200, "200", "Someone@Example.com"]) {
      const { decision, readStore } = await decide(
        makeAccount({ dmPolicy: "pairing", allowFrom: [entry] }),
        dmMessage({ content: "/status" }),
        { shouldComputeAuth: true, storeError: true },
      );
      expect(decision).toEqual({ action: "process", commandAuthorized: true });
      expect(readStore).toHaveBeenCalledTimes(1);
    }
  });

  it("drops anyone else on store read failure rather than sending a pairing challenge or admitting", async () => {
    const { decision } = await decide(
      makeAccount({ dmPolicy: "pairing", allowFrom: ["owner@example.com"] }),
      dmMessage({ content: "/status" }),
      { shouldComputeAuth: true, storeError: true },
    );
    expect(decision).toMatchObject({ action: "drop", reason: "dm-store-read-error" });
  });
});

describe("resolveStreamName", () => {
  it("returns stream names only for stream messages", () => {
    expect(resolveStreamName(streamMessage())).toBe("Claudestial Planetarium");
    expect(resolveStreamName(dmMessage())).toBeUndefined();
  });
});
