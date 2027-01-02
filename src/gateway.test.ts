import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChannelGatewayContext } from "openclaw/plugin-sdk/channel-contract";
import type { PluginRuntime } from "openclaw/plugin-sdk/runtime-store";
import { resolveCommandAuthorization } from "openclaw/plugin-sdk/command-auth-native";
import type { OpenClawConfig } from "openclaw/plugin-sdk/core";
import { zulipGatewayAdapter } from "./gateway.js";
import { getZulipBindingStore, type ZulipTopicBinding } from "./bindings.js";
import { clearZulipRuntime, setZulipRuntime } from "./runtime.js";
import { ZulipClient, type ZulipMessage } from "./zulip-client.js";
import { resolveZulipAccount } from "./config.js";
import { zulipPlugin } from "./plugin.js";
import type { CoreConfig, ZulipResolvedAccount } from "./types.js";

afterEach(() => {
  vi.restoreAllMocks();
  clearZulipRuntime();
});

describe("gateway channel turn dispatch", () => {
  it("prefixes account-scoped ingress and lifecycle logs", async () => {
    const abort = new AbortController();
    const account: ZulipResolvedAccount = {
      accountId: "default", mode: "bot", serverUrl: "https://zulip.example.com",
      email: "bot@example.com", apiKey: "test-key", enabled: true, configured: true,
      dmPolicy: "pairing", allowFrom: [], groupAllowFrom: [], replyToMode: "all",
      streams: { blocked: { enabled: false } },
    };
    const message: ZulipMessage = {
      id: 7, type: "stream", stream_id: 42, display_recipient: "blocked",
      sender_id: 200, sender_email: "sender@example.com", sender_full_name: "Sender",
      content: "hello", subject: "topic", timestamp: 1_700_000_000,
    };
    vi.spyOn(ZulipClient.prototype, "getOwnUser").mockResolvedValue({
      user_id: 100, email: account.email, full_name: "Bot",
    });
    vi.spyOn(ZulipClient.prototype, "getStreams").mockResolvedValue([]);
    vi.spyOn(ZulipClient.prototype, "registerEventQueue").mockResolvedValue({ queue_id: "queue", last_event_id: -1 });
    vi.spyOn(ZulipClient.prototype, "getEvents")
      .mockResolvedValueOnce([{ id: 1, type: "message", message }])
      .mockImplementation(async () => { abort.abort(); return []; });
    vi.spyOn(ZulipClient.prototype, "deleteEventQueue").mockResolvedValue(undefined);
    const addReaction = vi.spyOn(ZulipClient.prototype, "addReaction").mockResolvedValue(undefined);
    setZulipRuntime({ channel: {} } as unknown as PluginRuntime);
    const info = vi.fn();
    const ctx = {
      accountId: "default", account,
      cfg: { channels: { zulip: { reactions: { enabled: true, onStart: "eyes" } } } },
      abortSignal: abort.signal,
      setStatus: vi.fn(), getStatus: vi.fn(), runtime: { log: vi.fn(), error: vi.fn() },
      log: { info, warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    } as unknown as ChannelGatewayContext<ZulipResolvedAccount>;

    await zulipGatewayAdapter.startAccount!(ctx);

    expect(info).toHaveBeenCalledWith(expect.stringContaining("[default] Dropping message 7:"));
    expect(info.mock.calls.every(([line]) => String(line).startsWith("[default] "))).toBe(true);
    expect(addReaction).not.toHaveBeenCalled();
  });

  it("fails startup before network access when the plugin runtime is missing", async () => {
    clearZulipRuntime();
    const getOwnUser = vi.spyOn(ZulipClient.prototype, "getOwnUser");
    const abort = new AbortController();
    const account: ZulipResolvedAccount = {
      accountId: "default", mode: "bot", serverUrl: "https://zulip.example.com",
      email: "bot@example.com", apiKey: "test-key", enabled: true, configured: true,
      dmPolicy: "allowlist", allowFrom: [200], groupAllowFrom: [], replyToMode: "all", streams: {},
    };
    const ctx = {
      accountId: "default", account, cfg: {}, abortSignal: abort.signal,
      setStatus: vi.fn(), getStatus: vi.fn(), runtime: { log: vi.fn(), error: vi.fn() },
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    } as unknown as ChannelGatewayContext<ZulipResolvedAccount>;

    await expect(zulipGatewayAdapter.startAccount!(ctx)).rejects.toThrow(
      "Zulip runtime has not been initialized",
    );
    expect(getOwnUser).not.toHaveBeenCalled();
  });

  it.each([
    { label: "stream", type: "stream", topic: "topic/with/slash", subject: "topic/with/slash" },
    { label: "empty-topic stream", type: "stream", topic: "", subject: "" },
    { label: "private message with an empty subject", type: "private", topic: undefined, subject: "" },
  ] as const)("preserves $label routing, delivery and typing", async ({ type, topic, subject }) => {
    const abort = new AbortController();
    const account: ZulipResolvedAccount = {
      accountId: "default", mode: "bot", serverUrl: "https://zulip.example.com",
      email: "bot@example.com", apiKey: "test-key", enabled: true, configured: true,
      dmPolicy: "allowlist", allowFrom: [200], groupAllowFrom: [], replyToMode: "all", streams: {},
    };
    const message: ZulipMessage = {
      id: 7, type, sender_id: 200, sender_email: "sender@example.com",
      sender_full_name: "Sender", content: "/status", timestamp: 1_700_000_000,
      subject,
      ...(type === "stream" ? { stream_id: 42 } : {}),
    };
    vi.spyOn(ZulipClient.prototype, "getOwnUser").mockResolvedValue({
      user_id: 100, email: account.email, full_name: "Bot",
    });
    vi.spyOn(ZulipClient.prototype, "getStreams").mockResolvedValue([]);
    vi.spyOn(ZulipClient.prototype, "registerEventQueue").mockResolvedValue({ queue_id: "queue", last_event_id: -1 });
    vi.spyOn(ZulipClient.prototype, "getEvents")
      .mockResolvedValueOnce([{ id: 1, type: "message", message }])
      .mockImplementation(async () => { abort.abort(); return []; });
    const deleteQueue = vi.spyOn(ZulipClient.prototype, "deleteEventQueue").mockResolvedValue(undefined);
    const send = vi.spyOn(ZulipClient.prototype, "sendMessage").mockResolvedValue({ id: 8 });
    const typing = vi.spyOn(ZulipClient.prototype, "sendTypingNotification").mockResolvedValue(undefined);
    const sessionKey = `agent:main:zulip:${type === "stream" ? `group:42/${topic}` : "direct:200"}`;
    const resolveAgentRoute = vi.fn(() => ({ agentId: "main", accountId: "default", sessionKey }));
    const dispatch = vi.fn(async (turn: Parameters<PluginRuntime["channel"]["inbound"]["dispatch"]>[0]) => {
      expect(turn.ctxPayload).toMatchObject({
        Body: "/status", BodyForAgent: "/status", SessionKey: sessionKey,
        SenderId: "sender@example.com", CommandAuthorized: true, MessageSid: "7",
        To: type === "stream" ? "stream:42" : "user:200",
        OriginatingTo: type === "stream" ? "stream:42" : "user:200",
        ...(type === "stream" ? { MessageThreadId: topic, ThreadParentId: "42" } : {}),
      });
      if (type === "private") expect(turn.ctxPayload.MessageThreadId).toBeUndefined();
      await turn.replyPipeline?.typing?.start();
      await turn.delivery.deliver!({ text: "reply" }, { kind: "final" });
      await turn.replyPipeline?.typing?.stop?.();
      abort.abort();
      return { dispatched: true };
    });
    // Only the host runtime boundary is stubbed; SDK context and binding helpers run normally.
    setZulipRuntime({ channel: {
      routing: { resolveAgentRoute },
      commands: { shouldComputeCommandAuthorized: () => true },
      pairing: { readAllowFromStore: async () => [] },
      inbound: { dispatch },
    } } as unknown as PluginRuntime);
    const ctx = {
      accountId: "default", account, cfg: {}, abortSignal: abort.signal,
      setStatus: vi.fn(), getStatus: vi.fn(), runtime: { log: vi.fn(), error: vi.fn() },
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    } as unknown as ChannelGatewayContext<ZulipResolvedAccount>;

    await zulipGatewayAdapter.startAccount!(ctx);

    expect(dispatch).toHaveBeenCalledOnce();
    expect(resolveAgentRoute).toHaveBeenCalledWith(expect.objectContaining({
      peer: { kind: type === "stream" ? "group" : "direct", id: type === "stream" ? `42/${topic}` : "200" },
      parentPeer: type === "stream" ? { kind: "group", id: "42" } : undefined,
    }));
    expect(send).toHaveBeenCalledWith(type === "stream"
      ? { type: "stream", to: "42", topic, content: "reply" }
      : { type: "direct", to: [200], content: "reply" });
    expect(typing.mock.calls.map(([params]) => params.type)).toEqual([type === "stream" ? "stream" : "direct", type === "stream" ? "stream" : "direct"]);
    if (type === "stream") {
      expect(typing.mock.calls.map(([params]) => params.topic)).toEqual([topic, topic]);
    }
    expect(typing.mock.calls.map(([params]) => params.op)).toEqual(["start", "stop"]);
    expect(deleteQueue).toHaveBeenCalledWith("queue");
    expect(getZulipBindingStore(account.accountId).size).toBe(0);
    expect(ctx.log?.error).not.toHaveBeenCalled();
  });
});

describe("gateway working-state reactions", () => {
  type Turn = Parameters<PluginRuntime["channel"]["inbound"]["dispatch"]>[0];

  async function runTurn(
    dispatchTurn: (turn: Turn) => Promise<unknown>,
    reactions: { enabled?: boolean; onStart: string; onSuccess: string; onError: string } | null = {
      enabled: true, onStart: "eyes", onSuccess: "check", onError: "cross_mark",
    },
  ) {
    const abort = new AbortController();
    const account: ZulipResolvedAccount = {
      accountId: "default", mode: "bot", serverUrl: "https://zulip.example.com",
      email: "bot@example.com", apiKey: "test-key", enabled: true, configured: true,
      dmPolicy: "allowlist", allowFrom: [200], groupAllowFrom: [], replyToMode: "all", streams: {},
    };
    const message: ZulipMessage = {
      id: 7, type: "stream", stream_id: 42, display_recipient: "sandbox",
      sender_id: 200, sender_email: "sender@example.com", sender_full_name: "Sender",
      content: "hello", subject: "topic", timestamp: 1_700_000_000,
    };
    vi.spyOn(ZulipClient.prototype, "getOwnUser").mockResolvedValue({
      user_id: 100, email: account.email, full_name: "Bot",
    });
    vi.spyOn(ZulipClient.prototype, "getStreams").mockResolvedValue([]);
    vi.spyOn(ZulipClient.prototype, "registerEventQueue").mockResolvedValue({ queue_id: "queue", last_event_id: -1 });
    vi.spyOn(ZulipClient.prototype, "getEvents")
      .mockResolvedValueOnce([{ id: 1, type: "message", message }])
      .mockImplementation(async () => { abort.abort(); return []; });
    vi.spyOn(ZulipClient.prototype, "deleteEventQueue").mockResolvedValue(undefined);

    const events: string[] = [];
    vi.spyOn(ZulipClient.prototype, "addReaction").mockImplementation(async (_id, emoji) => {
      events.push(`add:${emoji}`);
    });
    vi.spyOn(ZulipClient.prototype, "removeReaction").mockImplementation(async (_id, emoji) => {
      events.push(`remove:${emoji}`);
    });
    vi.spyOn(ZulipClient.prototype, "sendMessage").mockImplementation(async () => {
      events.push("send");
      return { id: 8 };
    });
    const dispatch = vi.fn(dispatchTurn);
    setZulipRuntime({ channel: {
      routing: { resolveAgentRoute: () => ({ agentId: "main", accountId: "default", sessionKey: "agent:main:zulip:group:42/topic" }) },
      commands: { shouldComputeCommandAuthorized: () => true },
      pairing: { readAllowFromStore: async () => [] },
      inbound: { dispatch },
    } } as unknown as PluginRuntime);
    const error = vi.fn();
    const ctx = {
      accountId: "default", account,
      cfg: { channels: { zulip: reactions ? { reactions } : {} } },
      abortSignal: abort.signal,
      setStatus: vi.fn(), getStatus: vi.fn(), runtime: { log: vi.fn(), error: vi.fn() },
      log: { info: vi.fn(), warn: vi.fn(), error, debug: vi.fn() },
    } as unknown as ChannelGatewayContext<ZulipResolvedAccount>;

    await zulipGatewayAdapter.startAccount!(ctx);
    expect(dispatch).toHaveBeenCalledOnce();
    return { events, error };
  }

  it("removes working state and marks success after a delivered reply", async () => {
    const { events } = await runTurn(async (turn) => {
      await turn.delivery.deliver!({ text: "reply" }, { kind: "final" });
      return { dispatched: true };
    });

    expect(events).toEqual(["add:eyes", "send", "remove:eyes", "add:check"]);
  });

  it("removes working state without a success reaction when no reply is delivered", async () => {
    const { events } = await runTurn(async () => ({ dispatched: true }));

    expect(events).toEqual(["add:eyes", "remove:eyes"]);
  });

  it("removes working state and marks a thrown dispatch as failed", async () => {
    const { events, error } = await runTurn(async () => { throw new Error("dispatch failed"); });

    expect(events).toEqual(["add:eyes", "remove:eyes", "add:cross_mark"]);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("Error handling message 7: Error: dispatch failed"));
  });

  it("marks a reported delivery failure as an error", async () => {
    const { events } = await runTurn(async (turn) => {
      turn.delivery.onError?.(new Error("send failed"), { kind: "final" });
      return { dispatched: true };
    });

    expect(events).toEqual(["add:eyes", "remove:eyes", "add:cross_mark"]);
  });

  it("does not react when working-state signalling is not configured", async () => {
    const { events } = await runTurn(async (turn) => {
      await turn.delivery.deliver!({ text: "reply" }, { kind: "final" });
      return { dispatched: true };
    }, null);

    expect(events).toEqual(["send"]);
  });
});

type PolicyTurn = Parameters<PluginRuntime["channel"]["inbound"]["dispatch"]>[0];

function dmEventMessage(overrides: Partial<ZulipMessage> = {}): ZulipMessage {
  return {
    id: 10,
    type: "private",
    sender_id: 200,
    sender_email: "someone@example.com",
    sender_full_name: "Someone",
    content: "hello",
    subject: "",
    display_recipient: [
      { id: 200, email: "someone@example.com", full_name: "Someone" },
      { id: 100, email: "bot@example.com", full_name: "Bot" },
    ],
    timestamp: 1_700_000_000,
    ...overrides,
  };
}

async function runPolicyGateway(opts: {
  account: ZulipResolvedAccount;
  messages: ZulipMessage[];
  store?: string[];
  sharedStore?: Map<string, Set<string>>;
  cfg?: CoreConfig;
  storeReadError?: boolean;
  pairingSendError?: boolean;
  onDispatch?: (turn: PolicyTurn, index: number) => void | Promise<void>;
}) {
  const { account, messages } = opts;
  vi.restoreAllMocks();
  const abort = new AbortController();
  vi.spyOn(ZulipClient.prototype, "getOwnUser").mockResolvedValue({
    user_id: 100, email: account.email, full_name: "Bot",
  });
  vi.spyOn(ZulipClient.prototype, "getStreams").mockResolvedValue([]);
  vi.spyOn(ZulipClient.prototype, "registerEventQueue").mockResolvedValue({ queue_id: "queue", last_event_id: -1 });
  vi.spyOn(ZulipClient.prototype, "getEvents")
    .mockResolvedValueOnce(messages.map((message, index) => ({ id: index + 1, type: "message" as const, message })))
    .mockImplementation(async () => { abort.abort(); return []; });
  vi.spyOn(ZulipClient.prototype, "deleteEventQueue").mockResolvedValue(undefined);

  let nextSendId = 500;
  const sendMessage = vi.spyOn(ZulipClient.prototype, "sendMessage").mockImplementation(async (params) => {
    if (opts.pairingSendError && params.type === "direct") throw new Error("simulated pairing transport failure");
    return { id: ++nextSendId };
  });
  const addReaction = vi.spyOn(ZulipClient.prototype, "addReaction").mockResolvedValue(undefined);
  const removeReaction = vi.spyOn(ZulipClient.prototype, "removeReaction").mockResolvedValue(undefined);
  const typing = vi.spyOn(ZulipClient.prototype, "sendTypingNotification").mockResolvedValue(undefined);

  // Seed a binding record matching the first message so a touch is observable
  // even after gateway cleanup clears the registry map.
  const first = messages[0];
  const conversationId = first && first.type === "stream"
    ? `${first.stream_id}/${first.subject ?? ""}`
    : String(first?.sender_id ?? 200);
  const bindingRecord: ZulipTopicBinding = {
    bindingId: "seed-binding",
    accountId: account.accountId,
    conversationId,
    targetSessionKey: "agent:main:zulip:seed",
    targetKind: "session",
    boundAt: 1,
    lastActivityAt: 1,
  };
  getZulipBindingStore(account.accountId).set(bindingRecord.bindingId, bindingRecord);

  const storeSet = new Set(opts.store ?? []);
  const readAllowFromStore = vi.fn(async ({ accountId }: { accountId?: string }) => {
    if (opts.storeReadError) throw new Error("simulated pairing store read failure");
    if (opts.sharedStore) {
      return [...(opts.sharedStore.get(accountId ?? "<missing-account>") ?? [])];
    }
    if (accountId && accountId !== account.accountId) return [];
    return [...storeSet];
  });
  const pending = new Map<string, string>();
  const upsertPairingRequest = vi.fn(async ({ id, accountId }: { id: string; accountId?: string }) => {
    const key = `${accountId ?? "<missing-account>"}:${String(id)}`;
    const existing = pending.get(key);
    if (existing) return { code: existing, created: false };
    const code = "PAIR2345";
    pending.set(key, code);
    return { code, created: true };
  });

  const dispatched: PolicyTurn[] = [];
  // Allow multiple messages in one poll batch to dispatch without aborting early.
  const dispatch = vi.fn(async (turn: PolicyTurn) => {
    const index = dispatched.length;
    dispatched.push(turn);
    await opts.onDispatch?.(turn, index);
    await turn.replyPipeline?.typing?.start();
    await turn.delivery.deliver!({ text: "agent answer" }, { kind: "final" });
    await turn.replyPipeline?.typing?.stop?.();
    if (index === messages.length - 1) abort.abort();
    return { dispatched: true };
  });
  const resolveAgentRoute = vi.fn(() => ({
    agentId: "main", accountId: account.accountId, sessionKey: "agent:main:zulip:direct:200",
  }));
  setZulipRuntime({ channel: {
    routing: { resolveAgentRoute },
    commands: { shouldComputeCommandAuthorized: (content: string) => content.startsWith("/") },
    pairing: { readAllowFromStore, upsertPairingRequest },
    inbound: { dispatch },
  } } as unknown as PluginRuntime);

  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const ctx = {
    accountId: account.accountId,
    account,
    cfg: opts.cfg
      ? opts.cfg
      : { channels: { zulip: { reactions: { enabled: true, onStart: "eyes", onSuccess: "check", onError: "cross_mark" } } } },
    abortSignal: abort.signal,
    setStatus: vi.fn(), getStatus: vi.fn(),
    runtime: { log: vi.fn(), error: vi.fn() },
    log,
  } as unknown as ChannelGatewayContext<ZulipResolvedAccount>;

  await zulipGatewayAdapter.startAccount!(ctx);
  return { sendMessage, addReaction, removeReaction, typing, readAllowFromStore, upsertPairingRequest, dispatched, resolveAgentRoute, bindingRecord, log, storeSet };
}

function makePolicyAccount(overrides: Partial<ZulipResolvedAccount> = {}): ZulipResolvedAccount {
  return {
    accountId: "work",
    mode: "bot",
    serverUrl: "https://zulip.example.com",
    email: "bot@example.com",
    apiKey: "test-key",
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

describe("gateway DM policy enforcement", () => {
  it.each([
    { policy: "pairing", allowFrom: [], outcome: "pair" },
    { policy: "allowlist", allowFrom: [201], outcome: "drop" },
    { policy: "disabled", allowFrom: [200], outcome: "drop" },
    { policy: "open", allowFrom: [201], outcome: "dispatch" },
  ] as const)("handles an unknown-sender ordinary DM under $policy", async ({ policy, allowFrom, outcome }) => {
    const account = makePolicyAccount({ dmPolicy: policy, allowFrom: [...allowFrom] });
    const result = await runPolicyGateway({ account, messages: [dmEventMessage()] });

    expect(result.dispatched).toHaveLength(outcome === "dispatch" ? 1 : 0);
    if (outcome === "pair") {
      expect(result.sendMessage).toHaveBeenCalledTimes(1);
      expect(result.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
        type: "direct", to: [200], content: expect.stringMatching(/pairing code/i),
      }));
    } else if (outcome === "drop") {
      expect(result.sendMessage).not.toHaveBeenCalled();
      if (policy === "allowlist") expect(result.readAllowFromStore).not.toHaveBeenCalled();
    }

    if (outcome === "dispatch") {
      expect(result.bindingRecord.lastActivityAt).toBeGreaterThan(1);
      expect(result.typing).toHaveBeenCalledTimes(2);
    } else {
      expect(result.bindingRecord.lastActivityAt).toBe(1);
      expect(result.typing).not.toHaveBeenCalled();
      expect(result.addReaction).not.toHaveBeenCalled();
      expect(result.removeReaction).not.toHaveBeenCalled();
      expect(result.log.info).toHaveBeenCalledWith(expect.stringMatching(/^\[work\] /));
      expect(result.log.info.mock.calls.every(([line]) => String(line).startsWith("[work] "))).toBe(true);
    }
    expect(result.log.error).not.toHaveBeenCalled();
  });

  it.each([
    { policy: "pairing", allowFrom: [], outcome: "pair", commandAuthorized: false },
    { policy: "allowlist", allowFrom: [201], outcome: "drop", commandAuthorized: false },
    { policy: "disabled", allowFrom: [200], outcome: "drop", commandAuthorized: false },
    { policy: "open", allowFrom: [201], outcome: "dispatch", commandAuthorized: false },
    { policy: "open", allowFrom: [200], outcome: "dispatch", commandAuthorized: true },
  ] as const)("handles an unknown or unauthorized DM command under $policy (allowFrom=$allowFrom)", async ({ policy, allowFrom, outcome, commandAuthorized }) => {
    const account = makePolicyAccount({ dmPolicy: policy, allowFrom: [...allowFrom] });
    const result = await runPolicyGateway({
      account,
      messages: [dmEventMessage({ content: "/status" })],
    });

    expect(result.dispatched).toHaveLength(outcome === "dispatch" ? 1 : 0);
    if (outcome === "dispatch") {
      expect(result.dispatched[0]?.ctxPayload.CommandAuthorized).toBe(commandAuthorized);
      expect(result.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ content: "agent answer" }));
    } else if (outcome === "pair") {
      expect(result.sendMessage).toHaveBeenCalledTimes(1);
      expect(result.sendMessage.mock.calls[0]?.[0]).toMatchObject({ type: "direct", to: [200] });
      expect(result.addReaction).not.toHaveBeenCalled();
      expect(result.typing).not.toHaveBeenCalled();
      expect(result.bindingRecord.lastActivityAt).toBe(1);
    } else {
      expect(result.sendMessage).not.toHaveBeenCalled();
      expect(result.addReaction).not.toHaveBeenCalled();
      expect(result.typing).not.toHaveBeenCalled();
      expect(result.bindingRecord.lastActivityAt).toBe(1);
    }
  });

  it("allowlist never reads or honors pairing-store approvals", async () => {
    const result = await runPolicyGateway({
      account: makePolicyAccount({ dmPolicy: "allowlist", allowFrom: [] }),
      messages: [dmEventMessage()],
      store: ["200"],
    });
    expect(result.dispatched).toHaveLength(0);
    expect(result.sendMessage).not.toHaveBeenCalled();
    expect(result.readAllowFromStore).not.toHaveBeenCalled();
  });

  it("pairing admits store-approved senders and honors case-insensitive email/numeric allowFrom entries", async () => {
    const approved = await runPolicyGateway({
      account: makePolicyAccount({ dmPolicy: "pairing" }),
      messages: [dmEventMessage()],
      store: ["200"],
    });
    expect(approved.dispatched).toHaveLength(1);
    expect(approved.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ content: "agent answer" }));

    for (const entry of ["SOMEONE@example.com", 200, "200"]) {
      const listed = await runPolicyGateway({
        account: makePolicyAccount({ dmPolicy: "allowlist", allowFrom: [entry] }),
        messages: [dmEventMessage()],
      });
      expect(listed.dispatched).toHaveLength(1);
    }
  });

  it("does not send another pairing code while a request is pending", async () => {
    const result = await runPolicyGateway({
      account: makePolicyAccount({ dmPolicy: "pairing" }),
      messages: [dmEventMessage({ id: 11 }), dmEventMessage({ id: 12 })],
    });
    expect(result.upsertPairingRequest).toHaveBeenCalledTimes(2);
    expect(result.sendMessage).toHaveBeenCalledTimes(1);
    expect(result.dispatched).toHaveLength(0);
  });

  it("sends a group DM pairing challenge only to the sender, never the group or other recipients", async () => {
    const groupDm = dmEventMessage({
      sender_id: 200,
      display_recipient: [
        { id: 200, email: "someone@example.com", full_name: "Someone" },
        { id: 201, email: "third@example.com", full_name: "Third" },
        { id: 100, email: "bot@example.com", full_name: "Bot" },
      ],
    });
    const result = await runPolicyGateway({ account: makePolicyAccount({ dmPolicy: "pairing" }), messages: [groupDm] });
    expect(result.sendMessage).toHaveBeenCalledTimes(1);
    expect(result.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "direct", to: [200] }));
    expect(result.dispatched).toHaveLength(0);
  });

  it("logs pairing send failures as account-prefixed errors without dispatching or leaking the code", async () => {
    const result = await runPolicyGateway({
      account: makePolicyAccount({ dmPolicy: "pairing" }),
      messages: [dmEventMessage()],
      pairingSendError: true,
    });
    expect(result.dispatched).toHaveLength(0);
    expect(result.addReaction).not.toHaveBeenCalled();
    expect(result.typing).not.toHaveBeenCalled();
    expect(result.bindingRecord.lastActivityAt).toBe(1);
    expect(result.log.error).toHaveBeenCalledWith(expect.stringMatching(/^\[work\] Failed to send pairing reply/));
    for (const [line] of result.log.error.mock.calls) {
      expect(String(line)).not.toContain("PAIR2345");
      expect(String(line)).not.toContain("simulated pairing transport failure");
    }
  });

  it("handles pairing-store read failures: allowFrom admitted, others dropped with an account-prefixed error and no challenge", async () => {
    const listed = await runPolicyGateway({
      account: makePolicyAccount({ dmPolicy: "pairing", allowFrom: ["SOMEONE@example.com"] }),
      messages: [dmEventMessage()],
      storeReadError: true,
    });
    expect(listed.dispatched).toHaveLength(1);

    const unlisted = await runPolicyGateway({
      account: makePolicyAccount({ dmPolicy: "pairing", allowFrom: [] }),
      messages: [dmEventMessage({ content: "super-secret-body /status" })],
      storeReadError: true,
    });
    expect(unlisted.dispatched).toHaveLength(0);
    expect(unlisted.sendMessage).not.toHaveBeenCalled();
    expect(unlisted.addReaction).not.toHaveBeenCalled();
    expect(unlisted.bindingRecord.lastActivityAt).toBe(1);
    expect(unlisted.log.error).toHaveBeenCalledWith(expect.stringMatching(/^\[work\] Dropping message 10: .*pairing store read failed/));
    for (const [line] of [...unlisted.log.error.mock.calls, ...unlisted.log.info.mock.calls]) {
      expect(String(line)).not.toContain("super-secret-body");
    }
  });

  it("isolates pairing store reads and request upserts per account in one shared store", async () => {
    const sharedStore = new Map<string, Set<string>>();
    sharedStore.set("account-a", new Set(["200"]));

    // Account A admits via its own store entry.
    const a = await runPolicyGateway({
      account: makePolicyAccount({ accountId: "account-a" }),
      messages: [dmEventMessage()],
      sharedStore,
    });
    expect(a.dispatched).toHaveLength(1);
    expect(a.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ content: "agent answer" }));
    expect(a.upsertPairingRequest).not.toHaveBeenCalled();
    expect(a.readAllowFromStore).toHaveBeenCalledWith({ channel: "zulip", accountId: "account-a" });
    for (const [args] of a.readAllowFromStore.mock.calls) {
      expect(args).toMatchObject({ channel: "zulip", accountId: "account-a" });
    }
    expect(a.upsertPairingRequest).not.toHaveBeenCalled();

    // Account B shares the same store object: A's approval does not admit on B.
    // B instead upserts a pairing request, and must pass account-b on both store calls.
    const b = await runPolicyGateway({
      account: makePolicyAccount({ accountId: "account-b" }),
      messages: [dmEventMessage()],
      sharedStore,
    });
    expect(b.dispatched).toHaveLength(0);
    expect(b.sendMessage).toHaveBeenCalledTimes(1);
    expect(b.readAllowFromStore).toHaveBeenCalledWith({ channel: "zulip", accountId: "account-b" });
    expect(b.upsertPairingRequest).toHaveBeenCalledWith(expect.objectContaining({
      channel: "zulip",
      accountId: "account-b",
      id: "200",
    }));
    for (const [args] of b.readAllowFromStore.mock.calls) {
      expect(args).toMatchObject({ channel: "zulip", accountId: "account-b" });
    }
    for (const [args] of b.upsertPairingRequest.mock.calls) {
      expect(args).toMatchObject({ channel: "zulip", accountId: "account-b" });
    }
    expect(sharedStore.get("account-b") ?? new Set()).not.toContain("200");

    // After approving into account-b's slot of the shared store, account B admits.
    sharedStore.set("account-b", new Set(["200"]));
    const bApproved = await runPolicyGateway({
      account: makePolicyAccount({ accountId: "account-b" }),
      messages: [dmEventMessage()],
      sharedStore,
    });
    expect(bApproved.dispatched).toHaveLength(1);
    expect(bApproved.upsertPairingRequest).not.toHaveBeenCalled();
    expect(bApproved.readAllowFromStore).toHaveBeenCalledWith({ channel: "zulip", accountId: "account-b" });
  });

  it("re-checks store revocation during a single running gateway", async () => {
    // Revoke after the first turn; the second queued DM must be refused without restart.
    const account = makePolicyAccount({ accountId: "revoke-account" });
    const abort = new AbortController();
    vi.spyOn(ZulipClient.prototype, "getOwnUser").mockResolvedValue({ user_id: 100, email: account.email, full_name: "Bot" });
    vi.spyOn(ZulipClient.prototype, "getStreams").mockResolvedValue([]);
    vi.spyOn(ZulipClient.prototype, "registerEventQueue").mockResolvedValue({ queue_id: "q2", last_event_id: -1 });
    vi.spyOn(ZulipClient.prototype, "getEvents")
      .mockResolvedValueOnce([
        { id: 1, type: "message", message: dmEventMessage({ id: 31 }) },
        { id: 2, type: "message", message: dmEventMessage({ id: 32 }) },
      ])
      .mockImplementation(async () => { abort.abort(); return []; });
    vi.spyOn(ZulipClient.prototype, "deleteEventQueue").mockResolvedValue(undefined);
    const sendMessage = vi.spyOn(ZulipClient.prototype, "sendMessage").mockResolvedValue({ id: 99 });
    vi.spyOn(ZulipClient.prototype, "addReaction").mockResolvedValue(undefined);
    vi.spyOn(ZulipClient.prototype, "removeReaction").mockResolvedValue(undefined);
    vi.spyOn(ZulipClient.prototype, "sendTypingNotification").mockResolvedValue(undefined);

    const store = new Set(["200"]);
    const pendingIds = new Set<string>();
    let count = 0;
    const dispatch = vi.fn(async (turn: PolicyTurn) => {
      count++;
      if (count === 1) store.delete("200");
      await turn.delivery.deliver!({ text: "agent answer" }, { kind: "final" });
      return { dispatched: true };
    });
    setZulipRuntime({ channel: {
      routing: { resolveAgentRoute: () => ({ agentId: "main", accountId: account.accountId, sessionKey: "s" }) },
      commands: { shouldComputeCommandAuthorized: () => false },
      pairing: {
        readAllowFromStore: async () => [...store],
        upsertPairingRequest: async ({ id }: { id: string }) => {
          const created = !pendingIds.has(id);
          pendingIds.add(id);
          return { code: "PAIR2345", created };
        },
      },
      inbound: { dispatch },
    } } as unknown as PluginRuntime);
    const ctx = {
      accountId: account.accountId, account, cfg: {}, abortSignal: abort.signal,
      setStatus: vi.fn(), getStatus: vi.fn(), runtime: { log: vi.fn(), error: vi.fn() },
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    } as unknown as ChannelGatewayContext<ZulipResolvedAccount>;

    await zulipGatewayAdapter.startAccount!(ctx);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(sendMessage).toHaveBeenNthCalledWith(1, expect.objectContaining({ content: "agent answer" }));
    expect(sendMessage).toHaveBeenNthCalledWith(2, expect.objectContaining({ to: [200], content: expect.stringMatching(/pairing code/i) }));
  });

  it("preserves #80 stream command rules at the gateway boundary", async () => {
    const streamMsg: ZulipMessage = {
      id: 40, type: "stream", stream_id: 42, subject: "topic", display_recipient: "general",
      sender_id: 200, sender_email: "someone@example.com", sender_full_name: "Someone",
      content: "/status", timestamp: 1_700_000_000,
    };
    const groupOnly = await runPolicyGateway({
      account: makePolicyAccount({ dmPolicy: "allowlist", allowFrom: [], groupAllowFrom: ["200"] }),
      messages: [streamMsg],
      store: ["200"],
    });
    expect(groupOnly.dispatched).toHaveLength(1);
    expect(groupOnly.dispatched[0]?.ctxPayload.CommandAuthorized).toBe(false);

    const openDespiteDisabledDm = await runPolicyGateway({
      account: makePolicyAccount({ dmPolicy: "disabled", allowFrom: [], groupAllowFrom: [] }),
      messages: [streamMsg],
    });
    expect(openDespiteDisabledDm.dispatched).toHaveLength(1);
    expect(openDespiteDisabledDm.dispatched[0]?.ctxPayload.CommandAuthorized).toBe(false);
  });

  it.each([
    { label: "allowlist listed command", account: makePolicyAccount({ dmPolicy: "allowlist", allowFrom: ["SOMEONE@Example.com"] }), authorized: true },
    { label: "pairing listed command", account: makePolicyAccount({ dmPolicy: "pairing", allowFrom: [200] }), authorized: true },
    { label: "open wildcard command", account: makePolicyAccount({ dmPolicy: "open", allowFrom: ["*"] }), authorized: true },
    { label: "open non-owner command", account: makePolicyAccount({ dmPolicy: "open", allowFrom: [201] }), authorized: false },
  ])("checks admitted DM command authorization: $label", async ({ account, authorized }) => {
    const result = await runPolicyGateway({
      account,
      messages: [dmEventMessage({ content: "/status" })],
    });
    expect(result.dispatched).toHaveLength(1);
    expect(result.dispatched[0]?.ctxPayload.CommandAuthorized).toBe(authorized);
  });

  it("dispatches a resolved dm.enabled:false account as disabled with zero side effects", async () => {
    const account = resolveZulipAccount({
      channels: { zulip: { dmPolicy: "pairing", dm: { enabled: false, allowFrom: [200] } } },
    } as CoreConfig);
    const result = await runPolicyGateway({ account, messages: [dmEventMessage()] });
    expect(result.dispatched).toHaveLength(0);
    expect(result.sendMessage).not.toHaveBeenCalled();
    expect(result.addReaction).not.toHaveBeenCalled();
    expect(result.typing).not.toHaveBeenCalled();
    expect(result.bindingRecord.lastActivityAt).toBe(1);
  });

  it("resolves dm.enabled from account and root config before reporting policies or gating DMs", async () => {
    const cfg = {
      channels: { zulip: {
        dm: { enabled: false, policy: "open" },
        accounts: { work: { dm: { enabled: true, policy: "allowlist", allowFrom: [200] } } },
      } },
    } as CoreConfig;
    expect(resolveZulipAccount(cfg, "work").dmPolicy).toBe("allowlist");
    expect(resolveZulipAccount(cfg, "other").dmPolicy).toBe("disabled");
  });
});

describe("gateway reported SenderId for numeric command owners", () => {
  const REGISTRY_STATE = Symbol.for("openclaw.pluginRegistryState");
  let savedRegistryState: unknown;

  beforeEach(() => {
    const record = globalThis as unknown as Record<symbol, unknown>;
    savedRegistryState = record[REGISTRY_STATE];
    record[REGISTRY_STATE] = { activeRegistry: { channels: [{ plugin: zulipPlugin }] }, activeVersion: 1 };
  });

  afterEach(() => {
    const record = globalThis as unknown as Record<symbol, unknown>;
    if (savedRegistryState === undefined) delete record[REGISTRY_STATE];
    else record[REGISTRY_STATE] = savedRegistryState;
  });

  it("reports numeric SenderId for a numeric owner while keeping From, username and admission/commandAuthorized", async () => {
    const cfg: CoreConfig = {
      channels: { zulip: { allowFrom: ["someone@example.com"] } },
      commands: { ownerAllowFrom: ["zulip:200"] },
    };
    const result = await runPolicyGateway({
      account: makePolicyAccount({ dmPolicy: "allowlist", allowFrom: ["someone@example.com"] }),
      messages: [dmEventMessage({ content: "/status" })],
      cfg,
    });
    expect(result.dispatched).toHaveLength(1);
    const ctxPayload = result.dispatched[0]!.ctxPayload;
    expect(ctxPayload.SenderId).toBe("200");
    expect(ctxPayload.From).toBe("someone@example.com");
    expect(ctxPayload.SenderUsername).toBe("someone@example.com");
    expect(ctxPayload.CommandAuthorized).toBe(true);

    const auth = resolveCommandAuthorization({
      cfg: cfg as OpenClawConfig,
      ctx: ctxPayload,
      commandAuthorized: true,
    });
    expect(auth.senderIsOwner).toBe(true);
    expect(auth.isAuthorizedSender).toBe(true);
  });

  it("keeps email SenderId for an email owner and still recognizes them in host command auth", async () => {
    const cfg: CoreConfig = {
      channels: { zulip: { allowFrom: ["someone@example.com"] } },
      commands: { ownerAllowFrom: ["zulip:someone@example.com"] },
    };
    const result = await runPolicyGateway({
      account: makePolicyAccount({ dmPolicy: "allowlist", allowFrom: ["someone@example.com"] }),
      messages: [dmEventMessage({ content: "/status" })],
      cfg,
    });
    const ctxPayload = result.dispatched[0]!.ctxPayload;
    expect(ctxPayload.SenderId).toBe("someone@example.com");
    expect(ctxPayload.SenderUsername).toBe("someone@example.com");
    const auth = resolveCommandAuthorization({
      cfg: cfg as OpenClawConfig,
      ctx: ctxPayload,
      commandAuthorized: true,
    });
    expect(auth.senderIsOwner).toBe(true);
    expect(auth.isAuthorizedSender).toBe(true);
  });

  it("does not change admission or CommandAuthorized for an open non-owner even when reported ID is numeric", async () => {
    const cfg: CoreConfig = {
      channels: { zulip: { dmPolicy: "open", allowFrom: ["other@example.com"] } },
      commands: { ownerAllowFrom: ["zulip:200"] },
    };
    const result = await runPolicyGateway({
      account: makePolicyAccount({ dmPolicy: "open", allowFrom: ["other@example.com"] }),
      messages: [dmEventMessage({ content: "/status" })],
      cfg,
    });
    expect(result.dispatched).toHaveLength(1);
    const ctxPayload = result.dispatched[0]!.ctxPayload;
    expect(ctxPayload.SenderId).toBe("200");
    expect(ctxPayload.From).toBe("someone@example.com");
    expect(ctxPayload.SenderUsername).toBe("someone@example.com");
    expect(ctxPayload.CommandAuthorized).toBe(false);
  });
});
