import type { ChannelPlugin } from "openclaw/plugin-sdk/core";
import { createTextPairingAdapter } from "openclaw/plugin-sdk/channel-pairing";
import { PAIRING_APPROVED_MESSAGE } from "openclaw/plugin-sdk/channel-plugin-common";
import { resolveZulipAccount } from "./config.js";
import { ZulipClient } from "./zulip-client.js";
import type { CoreConfig } from "./types.js";

export function normalizeZulipPairingEntry(entry: string): string {
  return entry.trim().toLowerCase();
}

export const zulipPairingAdapter: NonNullable<ChannelPlugin["pairing"]> = createTextPairingAdapter({
  idLabel: "Zulip user ID",
  message: PAIRING_APPROVED_MESSAGE,
  normalizeAllowEntry: normalizeZulipPairingEntry,
  notify: async ({ cfg, id, accountId, message }) => {
    const trimmedId = id.trim();
    const userId = Number(trimmedId);
    if (!/^\d+$/.test(trimmedId) || !Number.isSafeInteger(userId) || userId <= 0) {
      throw new Error("Pairing approval ID must be a positive numeric Zulip user ID");
    }

    const account = resolveZulipAccount(cfg as CoreConfig, accountId);
    const client = new ZulipClient({
      serverUrl: account.serverUrl,
      email: account.email,
      apiKey: account.apiKey,
    });
    await client.sendMessage({ type: "direct", to: [userId], content: message });
  },
});
