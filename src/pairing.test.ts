import { afterEach, describe, expect, it, vi } from "vitest";
import { PAIRING_APPROVED_MESSAGE } from "openclaw/plugin-sdk/channel-plugin-common";
import { zulipPairingAdapter } from "./pairing.js";
import { zulipPlugin } from "./plugin.js";
import type { CoreConfig } from "./types.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("zulipPairingAdapter", () => {
  it("is wired into the plugin and normalizes allow entries consistently", () => {
    expect(zulipPlugin.pairing).toBe(zulipPairingAdapter);
    expect(zulipPairingAdapter.idLabel).toBe("Zulip user ID");
    expect(zulipPairingAdapter.normalizeAllowEntry?.("  12345  ")).toBe("12345");
    expect(zulipPairingAdapter.normalizeAllowEntry?.("  User@Example.COM ")).toBe("user@example.com");
  });

  it("notifies the approved user by DM using the approving account's bot identity", async () => {
    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({ result: "success", id: 77 }),
      { status: 200, headers: { "content-type": "application/json" } },
    ));
    vi.stubGlobal("fetch", fetchMock);

    const cfg = {
      channels: { zulip: {
        serverUrl: "https://root.example.test",
        email: "root-bot@example.test",
        apiKey: "root-key",
        accounts: {
          a: { serverUrl: "https://a.example.test", email: "bot-a@example.test", apiKey: "key-a" },
          b: { serverUrl: "https://b.example.test", email: "bot-b@example.test", apiKey: "key-b" },
        },
      } },
    } as CoreConfig;

    await zulipPairingAdapter.notifyApproval?.({ cfg, id: " 321 ", accountId: "b" });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [URL, RequestInit];
    expect(String(url)).toBe("https://b.example.test/api/v1/messages");
    const expectedAuth = `Basic ${Buffer.from("bot-b@example.test:key-b").toString("base64")}`;
    expect((init.headers as Record<string, string>).Authorization).toBe(expectedAuth);
    const body = new URLSearchParams(String(init.body));
    expect(body.get("type")).toBe("direct");
    expect(JSON.parse(body.get("to") ?? "[]")).toEqual([321]);
    expect(body.get("content")).toBe(PAIRING_APPROVED_MESSAGE);
  });

  it("rejects non-numeric pairing IDs without sending a message", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(zulipPairingAdapter.notifyApproval?.({
      cfg: {}, id: "not-a-user-id", accountId: "default",
    })).rejects.toThrow("numeric Zulip user ID");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
