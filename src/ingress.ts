import { resolveChannelMessageIngress } from "openclaw/plugin-sdk/channel-ingress-runtime";
import type { ZulipResolvedAccount } from "./types.js";
import type { ZulipMessage } from "./zulip-client.js";
import { resolveStreamConfig } from "./stream-registry.js";

// ---------------------------------------------------------------------------
// Ingress policy — which inbound messages are accepted for processing
//
// Every reason to ignore a message lives here, and the gateway consults it
// once, before anything observable happens. The host ingress resolver makes
// the DM policy decision (including pairing-store and command checks); stream
// admission keeps the explicit #80 rules because group policy is separate.
// ---------------------------------------------------------------------------

export type IngressDropReason =
  | "self"
  | "stream-disabled"
  | "group-not-allowed"
  | "dm-not-allowed"
  | "dm-store-read-error";

export type IngressDecision =
  | { action: "process"; commandAuthorized: boolean }
  | { action: "pair"; detail: string }
  | { action: "drop"; reason: IngressDropReason; detail: string };

export type IngressInput = {
  account: ZulipResolvedAccount;
  selfUserId: number;
  message: ZulipMessage;
  /**
   * Stream name, when the caller resolved it from somewhere other than the
   * message itself. Defaults to `display_recipient`, which Zulip populates
   * with the stream name on stream messages.
   */
  streamName?: string;
  shouldComputeAuth?: boolean | (() => boolean);
  readStoreAllowFrom?: () => Promise<readonly (string | number)[]>;
};

const normalizeEmail = (value: string): string => value.trim().toLowerCase();

const ZULIP_INGRESS_IDENTITY = {
  primary: { key: "userId", kind: "stable-id" as const },
  aliases: [{
    key: "email",
    kind: "email" as const,
    normalizeEntry: normalizeEmail,
    normalizeSubject: normalizeEmail,
  }],
};

export function resolveStreamName(message: ZulipMessage): string | undefined {
  return typeof message.display_recipient === "string"
    ? message.display_recipient
    : undefined;
}

export async function resolveIngressDecision(input: IngressInput): Promise<IngressDecision> {
  const { account, selfUserId, message } = input;

  // Our own messages, echoed back through the event queue.
  if (message.sender_id === selfUserId) {
    return { action: "drop", reason: "self", detail: "message sent by this account" };
  }

  const isStream = message.type === "stream";

  if (isStream) {
    const streamName = input.streamName ?? resolveStreamName(message);
    const streamConfig = resolveStreamConfig(account, {
      streamId: message.stream_id,
      streamName,
    });

    // Only an explicit `enabled: false` drops. Unconfigured streams and
    // streams without an explicit value keep the historical behavior.
    if (streamConfig?.enabled === false) {
      const label = streamName ? `#${streamName}` : `stream ${message.stream_id}`;
      return {
        action: "drop",
        reason: "stream-disabled",
        detail: `${label} is configured with enabled: false`,
      };
    }

    // groupAllowFrom gates stream admission locally; it is intentionally not
    // passed to the resolver so it never grants stream commands (#80).
    if (account.groupAllowFrom.length > 0 && !senderMatchesAllowFrom(message, account.groupAllowFrom)) {
      return {
        action: "drop",
        reason: "group-not-allowed",
        detail: `Stream message from sender id ${message.sender_id} not in groupAllowFrom`,
      };
    }
  }

  const shouldComputeAuth = typeof input.shouldComputeAuth === "function"
    ? input.shouldComputeAuth()
    : (input.shouldComputeAuth ?? false);

  // Under `open`, admission allowFrom must contain "*" for the resolver to
  // admit strangers. Command authorization separately uses configured allowFrom.
  const isOpenDm = !isStream && account.dmPolicy === "open";
  const admissionAllowFrom = isOpenDm ? ["*"] : account.allowFrom;
  const restrictCommandsToConfig = isStream || isOpenDm;

  let storeReadFailed = false;
  const readStoreAllowFrom = async (): Promise<readonly (string | number)[]> => {
    try {
      return await (input.readStoreAllowFrom?.() ?? Promise.resolve([]));
    } catch {
      // Normalize the host-version difference (throw vs. empty/pairing fallback)
      // into one explicit non-allowFrom drop below, never into a pairing code.
      storeReadFailed = true;
      return [];
    }
  };

  const result = await resolveChannelMessageIngress({
    channelId: "zulip",
    accountId: account.accountId,
    identity: ZULIP_INGRESS_IDENTITY,
    subject: {
      stableId: String(message.sender_id),
      aliases: { email: message.sender_email },
    },
    conversation: {
      kind: isStream ? "group" : "direct",
      id: isStream ? String(message.stream_id ?? message.sender_id) : String(message.sender_id),
    },
    event: {
      kind: "message",
      authMode: "inbound",
      mayPair: !isStream && account.dmPolicy === "pairing",
    },
    policy: { dmPolicy: account.dmPolicy, groupPolicy: "open" },
    allowFrom: admissionAllowFrom,
    readStoreAllowFrom,
    command: shouldComputeAuth
      ? {
          useAccessGroups: true,
          allowTextCommands: true,
          hasControlCommand: true,
          ...(restrictCommandsToConfig ? { commandOwnerAllowFrom: account.allowFrom } : {}),
        }
      : undefined,
  });

  const commandAuthorized = shouldComputeAuth ? result.commandAccess.authorized : false;

  if (isStream) {
    if (!result.senderAccess.allowed) {
      return {
        action: "drop",
        reason: "group-not-allowed",
        detail: `Stream sender id ${message.sender_id} blocked by sender policy`,
      };
    }
    return { action: "process", commandAuthorized };
  }

  if (storeReadFailed && result.senderAccess.decision !== "allow") {
    return {
      action: "drop",
      reason: "dm-store-read-error",
      detail: `DM from sender id ${message.sender_id} dropped because the pairing store read failed`,
    };
  }

  // Message admission uses senderAccess only: an unauthorized control command
  // from an admitted sender still dispatches, with commandAuthorized=false.
  if (result.senderAccess.allowed && result.senderAccess.decision === "allow") {
    return { action: "process", commandAuthorized };
  }

  if (result.senderAccess.decision === "pairing" && account.dmPolicy === "pairing") {
    return {
      action: "pair",
      detail: `DM from sender id ${message.sender_id} requires pairing approval`,
    };
  }

  return {
    action: "drop",
    reason: "dm-not-allowed",
    detail: `DM from sender id ${message.sender_id} blocked by dmPolicy=${account.dmPolicy}`,
  };
}

function senderMatchesAllowFrom(message: ZulipMessage, entries: Array<string | number>): boolean {
  const senderId = String(message.sender_id);
  const senderEmail = normalizeEmail(message.sender_email);
  return entries.some((entry) => {
    const value = String(entry).trim();
    return value === "*" || value === senderId || normalizeEmail(value) === senderEmail;
  });
}
