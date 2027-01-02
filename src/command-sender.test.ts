import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import { resolveCommandAuthorization } from "openclaw/plugin-sdk/command-auth-native";
import type { OpenClawConfig } from "openclaw/plugin-sdk/core";
import type { CoreConfig } from "./types.js";
import { resolveZulipReportedSenderId } from "./command-sender.js";
import { zulipPlugin } from "./plugin.js";

const REGISTRY_STATE = Symbol.for("openclaw.pluginRegistryState");

function setRegistryState(value: unknown): void {
  (globalThis as unknown as Record<symbol, unknown>)[REGISTRY_STATE] = value;
}

function buildContext(senderId: string, accountId = "work") {
  return buildChannelInboundEventContext({
    channel: "zulip",
    accountId,
    messageId: "1",
    timestamp: 1000,
    from: "alice@example.com",
    sender: { id: senderId, name: "Alice", username: "alice@example.com" },
    conversation: { kind: "direct", id: "200" },
    route: { agentId: "main", sessionKey: "s", routeSessionKey: "s" },
    reply: { to: "user:200", messageThreadId: "topic" },
    message: { rawBody: "/status" },
    access: { commands: { authorized: true } },
    extra: {},
  });
}

function hostAuth(cfg: CoreConfig, senderId: string, commandAuthorized = true) {
  return resolveCommandAuthorization({
    cfg: cfg as OpenClawConfig,
    ctx: buildContext(senderId),
    commandAuthorized,
  });
}

describe("resolveZulipReportedSenderId", () => {
  it("defaults to email when no owner or commands.allowFrom entry names the numeric ID", () => {
    const cases: CoreConfig[] = [
      {},
      { channels: { zulip: { allowFrom: [200] } } },
      { commands: { ownerAllowFrom: ["zulip:999", "telegram:200", "account:zulip:other:200"] } },
    ];
    for (const cfg of cases) {
      expect(resolveZulipReportedSenderId({ cfg, accountId: "work", senderUserId: 200, senderEmail: "Alice@Example.com" }))
        .toBe("Alice@Example.com");
    }
    // Unrelated numeric allowFrom entry (300), not 200.
    expect(resolveZulipReportedSenderId({
      cfg: { commands: { allowFrom: { zulip: ["300"] } } },
      accountId: "work",
      senderUserId: 200,
      senderEmail: "alice@example.com",
    })).toBe("alice@example.com");
  });

  it("reports numeric user ID for ownerAllowFrom bare, prefixed, and account-qualified forms on this account", () => {
    for (const entry of ["200", "zulip:200", "account:zulip:work:200", "account:zulip:WORK:200"]) {
      expect(resolveZulipReportedSenderId({
        cfg: { commands: { ownerAllowFrom: [entry] } },
        accountId: "work",
        senderUserId: 200,
        senderEmail: "alice@example.com",
      })).toBe("200");
    }
  });

  it("uses applicable commands.allowFrom (zulip list, otherwise *) and ignores non-applicable lists", () => {
    expect(resolveZulipReportedSenderId({
      cfg: { commands: { allowFrom: { zulip: ["zulip:200"] } } },
      accountId: "work", senderUserId: 200, senderEmail: "alice@example.com",
    })).toBe("200");
    expect(resolveZulipReportedSenderId({
      cfg: { commands: { allowFrom: { "*": ["200"] } } },
      accountId: "work", senderUserId: 200, senderEmail: "alice@example.com",
    })).toBe("200");
    // zulip list overrides * list.
    expect(resolveZulipReportedSenderId({
      cfg: { commands: { allowFrom: { "*": ["200"], zulip: ["alice@example.com"] } } },
      accountId: "work", senderUserId: 200, senderEmail: "alice@example.com",
    })).toBe("alice@example.com");
    // Entries for another channel or account do not apply.
    for (const entry of ["telegram:200", "account:telegram:work:200", "account:zulip:other:200", "account:discord:work:200"]) {
      expect(resolveZulipReportedSenderId({
        cfg: { commands: { ownerAllowFrom: [entry] } },
        accountId: "work", senderUserId: 200, senderEmail: "alice@example.com",
      })).toBe("alice@example.com");
    }
  });

  it("prefers email whenever any applicable entry names the sender's email case-insensitively", () => {
    for (const cfg of [
      { commands: { ownerAllowFrom: ["zulip:200", "ALICE@example.com"] } },
      { commands: { ownerAllowFrom: ["200"], allowFrom: { zulip: ["zulip:alice@example.com"] } } },
      { commands: { ownerAllowFrom: ["account:zulip:work:200"], allowFrom: { "*": ["Alice@Example.com"] } } },
    ]) {
      expect(resolveZulipReportedSenderId({
        cfg: cfg as CoreConfig, accountId: "work", senderUserId: 200, senderEmail: "alice@example.com",
      })).toBe("alice@example.com");
    }
  });
});

describe("host resolveCommandAuthorization with reported SenderId", () => {
  let savedRegistryState: unknown;

  beforeEach(() => {
    savedRegistryState = (globalThis as unknown as Record<symbol, unknown>)[REGISTRY_STATE];
    setRegistryState({ activeRegistry: { channels: [{ plugin: zulipPlugin }] }, activeVersion: 1 });
  });

  afterEach(() => {
    if (savedRegistryState === undefined) {
      delete (globalThis as unknown as Record<symbol, unknown>)[REGISTRY_STATE];
    } else {
      setRegistryState(savedRegistryState);
    }
  });

  it("(a) locks commands before the fix when ownerAllowFrom has a numeric ID and SenderId is email", () => {
    const cfg: CoreConfig = {
      channels: { zulip: { allowFrom: ["alice@example.com"] } },
      commands: { ownerAllowFrom: ["zulip:200"] },
    };
    const auth = hostAuth(cfg, "alice@example.com");
    expect(auth.ownerList).toEqual(["200"]);
    expect(auth.senderIsOwner).toBe(false);
    expect(auth.isAuthorizedSender).toBe(false);
  });

  it("(b) recognizes a numeric owner (bare and zulip: on both hosts, account-qualified on newer hosts) once SenderId is numeric", () => {
    for (const ownerEntry of ["200", "zulip:200"]) {
      const cfg: CoreConfig = {
        channels: { zulip: { allowFrom: ["alice@example.com"] } },
        commands: { ownerAllowFrom: [ownerEntry] },
      };
      const reported = resolveZulipReportedSenderId({
        cfg, accountId: "work", senderUserId: 200, senderEmail: "alice@example.com",
      });
      const auth = hostAuth(cfg, reported);
      expect(auth.senderIsOwner).toBe(true);
      expect(auth.isAuthorizedSender).toBe(true);
      expect(auth.ownerList).toEqual(["200"]);
    }

    // account: selectors are unwrapped by 2026.12.27's host owner parser, whereas
    // 2026.9.1's host parser treats them literally (so it only recognizes bare/zulip:).
    const accountCfg: CoreConfig = {
      channels: { zulip: { allowFrom: ["alice@example.com"] } },
      commands: { ownerAllowFrom: ["account:zulip:work:200"] },
    };
    const reported = resolveZulipReportedSenderId({
      cfg: accountCfg, accountId: "work", senderUserId: 200, senderEmail: "alice@example.com",
    });
    expect(reported).toBe("200");
    const accountAuth = hostAuth(accountCfg, reported);
    if (accountAuth.ownerList.includes("200")) {
      expect(accountAuth.senderIsOwner).toBe(true);
      expect(accountAuth.isAuthorizedSender).toBe(true);
      expect(accountAuth.ownerList).toEqual(["200"]);
    } else {
      expect(accountAuth.ownerList).toEqual(["account:zulip:work:200"]);
      expect(accountAuth.senderIsOwner).toBe(false);
    }
  });

  it("(c) keeps email owners working (bare and zulip:-prefixed, case-insensitive)", () => {
    for (const ownerEntry of ["alice@example.com", "zulip:alice@example.com"]) {
      const cfg: CoreConfig = {
        channels: { zulip: { allowFrom: ["alice@example.com"] } },
        commands: { ownerAllowFrom: [ownerEntry] },
      };
      const reported = resolveZulipReportedSenderId({
        cfg, accountId: "work", senderUserId: 200, senderEmail: "alice@example.com",
      });
      expect(reported).toBe("alice@example.com");
      const auth = hostAuth(cfg, reported);
      expect(auth.senderIsOwner).toBe(true);
      expect(auth.isAuthorizedSender).toBe(true);
    }
  });

  it("(d) does not match another channel's or another account's numeric owner entry", () => {
    const otherChannel: CoreConfig = {
      channels: { zulip: { allowFrom: ["alice@example.com"] } },
      commands: { ownerAllowFrom: ["telegram:200"] },
    };
    const otherAccount: CoreConfig = {
      channels: { zulip: { allowFrom: ["alice@example.com"] } },
      commands: { ownerAllowFrom: ["account:zulip:other:200"] },
    };
    for (const cfg of [otherChannel, otherAccount]) {
      const reported = resolveZulipReportedSenderId({
        cfg, accountId: "work", senderUserId: 200, senderEmail: "alice@example.com",
      });
      expect(reported).toBe("alice@example.com");
      // Also verify the host never treats this sender as owner of a foreign numeric entry.
      for (const candidateSenderId of [reported, "200"]) {
        const auth = hostAuth(cfg, candidateSenderId);
        expect(auth.senderIsOwner).toBe(false);
      }
    }
  });

  it("(e) authorizes via commands.allowFrom without promoting a listed non-owner to owner", () => {
    const cfg: CoreConfig = {
      channels: { zulip: { allowFrom: ["alice@example.com"] } },
      commands: {
        ownerAllowFrom: ["zulip:999"],
        allowFrom: { zulip: ["200"] },
      },
    };
    const reported = resolveZulipReportedSenderId({
      cfg, accountId: "work", senderUserId: 200, senderEmail: "alice@example.com",
    });
    expect(reported).toBe("200");
    const auth = hostAuth(cfg, reported);
    expect(auth.senderIsOwner).toBe(false);
    expect(auth.isAuthorizedSender).toBe(true);

    // A sender listed only in groupAllowFrom or pairing store is not in commands.allowFrom.
    const strangerCfg: CoreConfig = {
      channels: { zulip: { groupAllowFrom: ["300"] } },
      commands: { ownerAllowFrom: ["zulip:999"], allowFrom: { zulip: ["200"] } },
    };
    const strangerAuth = hostAuth(strangerCfg, "300");
    expect(strangerAuth.senderIsOwner).toBe(false);
    expect(strangerAuth.isAuthorizedSender).toBe(false);
  });
});
