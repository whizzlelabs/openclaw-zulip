import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { readChannelAllowFromStore } from "openclaw/plugin-sdk/channel-pairing";
import { TestZulipClient, type Message, type User } from "./zulip.js";

const execFileAsync = promisify(execFile);

interface PairingE2EConfig {
  url: string;
  email: string;
  apiKey: string;
  botName: string;
  accountId: string;
  timeoutMs: number;
}

interface PendingRequest {
  id: string;
  code: string;
  requestId: string;
  metaSenderId?: string;
  topSenderId?: string;
}

function requestBelongsToSender(request: PendingRequest, senderId: string): boolean {
  return request.id === senderId
    || request.metaSenderId === senderId
    || request.topSenderId === senderId;
}

type RemoveStoreEntryFn = (params: {
  channel: string;
  accountId: string;
  entry: string;
}) => Promise<{ changed: boolean; allowFrom: string[] }>;

type DismissRequestFn = (params: {
  channel: string;
  accountId?: string;
  requestId: string;
}) => Promise<unknown>;

function loadPairingE2EConfig(): PairingE2EConfig {
  const required = [
    "PAIRING_E2E_ZULIP_URL",
    "PAIRING_E2E_SENDER_EMAIL",
    "PAIRING_E2E_SENDER_API_KEY",
    "PAIRING_E2E_BOT_NAME",
    "PAIRING_E2E_ACCOUNT_ID",
  ] as const;
  const missing = required.filter((name) => !process.env[name]?.trim());
  if (missing.length > 0) {
    throw new Error(`Missing pairing E2E configuration: ${missing.join(", ")}`);
  }

  let parsed: URL;
  try {
    parsed = new URL(process.env.PAIRING_E2E_ZULIP_URL!);
  } catch {
    throw new Error("PAIRING_E2E_ZULIP_URL must be a valid HTTP(S) origin");
  }
  if (!(["http:", "https:"].includes(parsed.protocol)) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("PAIRING_E2E_ZULIP_URL must be an HTTP(S) origin without credentials or a query");
  }

  const timeoutMs = Number(process.env.PAIRING_E2E_REPLY_TIMEOUT_MS ?? "120000");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 120000) {
    throw new Error("PAIRING_E2E_REPLY_TIMEOUT_MS must be an integer from 1000 to 120000");
  }

  return {
    url: parsed.origin,
    email: process.env.PAIRING_E2E_SENDER_EMAIL!,
    apiKey: process.env.PAIRING_E2E_SENDER_API_KEY!,
    botName: process.env.PAIRING_E2E_BOT_NAME!,
    accountId: process.env.PAIRING_E2E_ACCOUNT_ID!,
    timeoutMs,
  };
}

/**
 * 2026.9.1 `pairing approve` auto-bootstraps commands.ownerAllowFrom to a numeric
 * zulip:<id> owner when none is set, which locks out other senders. Require an
 * already-configured owner via the CLI before sending anything, without printing
 * or editing config values.
 */
async function assertCommandOwnerConfigured(): Promise<void> {
  let stdout: string;
  try {
    stdout = await runOpenClaw(["config", "get", "commands.ownerAllowFrom", "--json"]);
  } catch {
    throw new Error("Pairing E2E requires an existing command owner: commands.ownerAllowFrom could not be read");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error("Pairing E2E could not parse commands.ownerAllowFrom JSON from the CLI");
  }
  const entries = Array.isArray(parsed)
    ? parsed.map((entry) => String(entry ?? "").trim())
      .filter((entry) => entry.length > 0 && entry !== "*" && !entry.endsWith(":*"))
    : [];
  if (entries.length === 0) {
    throw new Error("Pairing E2E requires commands.ownerAllowFrom to already contain a command owner (none is set)");
  }
}

async function runOpenClaw(args: string[]): Promise<string> {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key === "VITEST" || key.startsWith("VITEST_") || key.startsWith("OPENCLAW_VITEST_")) delete env[key];
  }
  if (env.NODE_ENV === "test") delete env.NODE_ENV;

  try {
    const { stdout } = await execFileAsync("openclaw", args, {
      env,
      timeout: 30_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    return stdout;
  } catch {
    // Never include raw args, stdout or stderr: args/stdout can contain pairing codes.
    throw new Error(`openclaw ${args[0] ?? ""} ${args[1] ?? ""} command failed`);
  }
}

function parsePendingRequests(raw: string): PendingRequest[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("openclaw pairing list returned invalid JSON");
  }
  const rows: unknown[] = Array.isArray(parsed)
    ? parsed
    : (typeof parsed === "object" && parsed !== null && Array.isArray((parsed as { requests?: unknown }).requests)
        ? (parsed as { requests: unknown[] }).requests
        : []);
  const result: PendingRequest[] = [];
  for (const row of rows) {
    if (typeof row !== "object" || row === null) continue;
    const record = row as { id?: unknown; code?: unknown; requestId?: unknown; createdAt?: unknown; senderId?: unknown; meta?: unknown };
    if (typeof record.id !== "string" || typeof record.code !== "string") continue;
    const meta = typeof record.meta === "object" && record.meta !== null
      ? (record.meta as { senderId?: unknown; accountId?: unknown })
      : undefined;

    // The store CLI list returns stored records; dismissChannelPairingRequest expects
    // resolveChannelPairingRequestId(channel, request), not the sender id in record.id.
    let requestId: string;
    if (typeof record.requestId === "string" && record.requestId.trim()) {
      requestId = record.requestId;
    } else if (typeof record.createdAt === "string" && record.createdAt) {
      const metaAccountId = typeof meta?.accountId === "string" ? meta.accountId.trim().toLowerCase() : "";
      const requestAccountId = metaAccountId || "default";
      requestId = createHash("sha256")
        .update(`zulip\0${requestAccountId}\0${record.id}\0${record.createdAt}`)
        .digest("base64url")
        .slice(0, 32);
    } else {
      throw new Error("openclaw pairing list returned an entry without a requestId or createdAt");
    }

    result.push({
      id: record.id,
      code: record.code,
      requestId,
      ...(typeof meta?.senderId === "string" ? { metaSenderId: meta.senderId } : {}),
      ...(typeof record.senderId === "string" ? { topSenderId: record.senderId } : {}),
    });
  }
  return result;
}

async function listPendingRequests(accountId: string): Promise<PendingRequest[]> {
  const stdout = await runOpenClaw([
    "pairing", "list", "--channel", "zulip", "--account", accountId, "--json",
  ]);
  return parsePendingRequests(stdout);
}

/**
 * The installed `openclaw pairing` CLI supports list and approve only. Remove
 * approved entries and stale pending requests through the host pairing-store
 * functions (the same functions behind `runtime.channel.pairing`).
 */
async function loadStoreMutationTools(): Promise<{
  removeEntry: RemoveStoreEntryFn;
  dismissRequest: DismissRequestFn;
}> {
  const resolvedSdkEntry = import.meta.resolve("openclaw/plugin-sdk/channel-pairing");
  const sdkEntryPath = resolvedSdkEntry.startsWith("file:")
    ? fileURLToPath(resolvedSdkEntry)
    : path.resolve(resolvedSdkEntry);
  const distDir = path.resolve(path.dirname(sdkEntryPath), "..");
  const files = (await readdir(distDir)).filter((name) =>
    /^pairing-store-(?!keys|model|sqlite)[A-Za-z0-9_-]+\.(?:mjs|js)$/.test(name)).sort();

  let removeEntry: RemoveStoreEntryFn | undefined;
  let dismissRequest: DismissRequestFn | undefined;
  for (const file of files) {
    try {
      const loaded: unknown = await import(/* @vite-ignore */ pathToFileURL(path.join(distDir, file)).href);
      if (typeof loaded !== "object" || loaded === null) continue;
      for (const value of Object.values(loaded)) {
        if (typeof value !== "function") continue;
        if (value.name === "removeChannelAllowFromStoreEntry") {
          removeEntry = value as RemoveStoreEntryFn;
        } else if (value.name === "dismissChannelPairingRequest") {
          dismissRequest = value as DismissRequestFn;
        }
      }
    } catch {
      // Try another host build chunk; if none exports the store functions we throw below.
    }
    if (removeEntry && dismissRequest) break;
  }

  if (!removeEntry || !dismissRequest) {
    throw new Error("Unable to load the host pairing-store mutation functions for cleanup");
  }
  return { removeEntry, dismissRequest };
}

async function revokeStoreAccess(config: PairingE2EConfig, senderUserId: number): Promise<void> {
  const senderId = String(senderUserId);
  const tools = await loadStoreMutationTools();
  await tools.removeEntry({ channel: "zulip", accountId: config.accountId, entry: senderId });

  const remaining = await readChannelAllowFromStore("zulip", process.env, config.accountId);
  if (remaining.map(String).includes(senderId)) {
    throw new Error("Pairing-store revocation did not remove the sender entry");
  }
}

async function dismissPendingForSender(config: PairingE2EConfig, senderUserId: number): Promise<void> {
  const senderId = String(senderUserId);
  const pending = (await listPendingRequests(config.accountId))
    .filter((request) => requestBelongsToSender(request, senderId));
  if (pending.length === 0) return;
  const tools = await loadStoreMutationTools();
  for (const request of pending) {
    await tools.dismissRequest({ channel: "zulip", accountId: config.accountId, requestId: request.requestId });
  }

  const remaining = (await listPendingRequests(config.accountId))
    .filter((request) => requestBelongsToSender(request, senderId));
  if (remaining.length > 0) {
    throw new Error("Pending pairing requests for the sender remained after dismissal");
  }
}

function containsMarker(message: Message, marker: string): boolean {
  return message.content.toLowerCase().includes(marker.toLowerCase());
}

function isPairingReply(message: Message, botId: number, afterId: number): boolean {
  return message.id > afterId && message.sender_id === botId && /pairing code/i.test(message.content);
}

async function waitForPairingReply(
  client: TestZulipClient,
  bot: User,
  afterId: number,
  timeoutMs: number,
): Promise<Message[]> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const messages = await client.getDirectMessages(bot.user_id, afterId);
    if (messages.some((message) => isPairingReply(message, bot.user_id, afterId))) return messages;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error("Timed out waiting for a DM pairing challenge from the bot");
}

async function waitForStoreEntry(accountId: string, senderUserId: number, timeoutMs = 20_000): Promise<void> {
  const senderId = String(senderUserId);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const entries = await readChannelAllowFromStore("zulip", process.env, accountId);
    if (entries.map(String).includes(senderId)) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("Approved sender did not appear in the account's pairing store");
}

describe("DM pairing end-to-end flow", () => {
  it("challenges an unpaired sender, admits after CLI approval, and refuses after store revocation", async () => {
    const config = loadPairingE2EConfig();
    await assertCommandOwnerConfigured();
    const client = new TestZulipClient(config);
    const sender = await client.getSelf();
    const bot = await client.findUser(config.botName);
    if (sender.user_id === bot.user_id) throw new Error("The pairing E2E sender must differ from the bot user");

    const initialMarker = `pairing-e2e-initial-${randomUUID().slice(0, 8)}`;
    let primaryFailure: unknown;
    try {
      // 1. Unpaired DM gets a pairing challenge, never an agent turn.
      const firstSentId = await client.sendDirectMessage(
        bot.user_id,
        `Reply with this exact test marker: ${initialMarker}`,
      );
      await waitForPairingReply(client, bot, firstSentId, config.timeoutMs);
      const quietMs = Math.min(5000, Math.max(1000, Math.floor(config.timeoutMs / 4)));
      await new Promise((resolve) => setTimeout(resolve, quietMs));
      const afterQuiet = await client.getDirectMessages(bot.user_id, firstSentId);
      expect(afterQuiet.some((message) => containsMarker(message, initialMarker))).toBe(false);

      // 2. Find and approve the pending request through the openclaw CLI for this account.
      const pending = await listPendingRequests(config.accountId);
      const senderId = String(sender.user_id);
      const request = pending.find((entry) => requestBelongsToSender(entry, senderId));
      if (!request) throw new Error("Pending pairing request for the sender was not listed by the CLI");
      await runOpenClaw([
        "pairing", "approve", "--channel", "zulip", request.code, "--account", config.accountId,
      ]);
      await waitForStoreEntry(config.accountId, sender.user_id);

      // 3. Once approved, the same sender gets a real agent reply carrying the marker.
      const approvedMarker = `pairing-e2e-approved-${randomUUID().slice(0, 8)}`;
      const secondSentId = await client.sendDirectMessage(
        bot.user_id,
        `Reply with this exact test marker: ${approvedMarker}`,
      );
      const approvedReply = await waitForBotMarker(client, bot.user_id, secondSentId, approvedMarker, config.timeoutMs);
      expect(approvedReply).toBe(true);

      // 4. Revoke through the host store API; the next message must not reach the agent.
      await revokeStoreAccess(config, sender.user_id);
      const revokedMarker = `pairing-e2e-revoked-${randomUUID().slice(0, 8)}`;
      const thirdSentId = await client.sendDirectMessage(
        bot.user_id,
        `Reply with this exact test marker: ${revokedMarker}`,
      );
      const sawChallengeAfterRevoke = await waitForRefusalAfterRevocation(
        client, bot.user_id, thirdSentId, revokedMarker, Math.min(config.timeoutMs, 30_000),
      );
      expect(sawChallengeAfterRevoke).toBe(true);
    } catch (error) {
      primaryFailure = error;
      throw error;
    } finally {
      const cleanupErrors: unknown[] = [];
      try {
        await revokeStoreAccess(config, sender.user_id);
      } catch (error) {
        cleanupErrors.push(error);
      }
      try {
        await dismissPendingForSender(config, sender.user_id);
      } catch (error) {
        cleanupErrors.push(error);
      }
      if (cleanupErrors.length > 0) {
        const causes = primaryFailure !== undefined ? [primaryFailure] : [];
        throw new AggregateError([...causes, ...cleanupErrors], "Pairing E2E cleanup failed");
      }
    }
  });
});

async function waitForBotMarker(
  client: TestZulipClient,
  botId: number,
  afterId: number,
  marker: string,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const messages = await client.getDirectMessages(botId, afterId);
    if (messages.some((message) => message.id > afterId && message.sender_id === botId && containsMarker(message, marker))) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error("Timed out waiting for an agent reply with the expected marker");
}

async function waitForRefusalAfterRevocation(
  client: TestZulipClient,
  botId: number,
  afterId: number,
  marker: string,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  let sawPairingChallenge = false;
  let challengeSeenAt = 0;
  while (Date.now() < deadline) {
    const messages = await client.getDirectMessages(botId, afterId);
    if (messages.some((message) => message.id > afterId && message.sender_id === botId && containsMarker(message, marker))) {
      throw new Error("Revoked sender received an agent reply containing the test marker");
    }
    if (messages.some((message) => isPairingReply(message, botId, afterId))) {
      sawPairingChallenge = true;
      if (challengeSeenAt === 0) challengeSeenAt = Date.now();
    }
    if (sawPairingChallenge && Date.now() - challengeSeenAt >= 5000) return true;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error("Timed out confirming pairing challenge after revocation");
}
