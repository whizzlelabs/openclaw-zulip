import { normalizeAccountId } from "openclaw/plugin-sdk/account-resolution";
import type { CoreConfig } from "./types.js";

const CHANNEL_ID = "zulip";

export interface ReportedSenderIdParams {
  cfg: CoreConfig;
  accountId?: string;
  senderUserId: number | string;
  senderEmail: string;
}

/**
 * Unwraps an owner-style entry to its sender ID for this Zulip account, mirroring
 * the host's resolveCommandOwnerEntryForAccount + resolveOwnerAllowFromList rules:
 * - `<id>` (bare sender ID or email)
 * - `zulip:<id>` (other `<channel>:` prefixes do not apply to Zulip)
 * - `account:zulip:<accountId>:<id>` (only when both channel and account match)
 * Wildcards are ignored. Returns undefined when the entry does not apply here.
 */
function unwrapZulipCommandEntry(value: unknown, accountId: string): string | undefined {
  const raw = String(value ?? "").trim();
  if (!raw || raw === "*") return undefined;

  if (/^account:/i.test(raw)) {
    const match = /^account:([^:]+):([^:]+):(.+)$/.exec(raw);
    const channelPart = match?.[1];
    const accountPart = match?.[2];
    const idPart = match?.[3]?.trim();
    if (!channelPart || !accountPart || !idPart || idPart === "*") return undefined;
    if (channelPart.trim().toLowerCase() !== CHANNEL_ID) return undefined;
    if (normalizeAccountId(accountPart) !== normalizeAccountId(accountId)) return undefined;
    return idPart;
  }

  const separatorIndex = raw.indexOf(":");
  if (separatorIndex > 0) {
    const prefix = raw.slice(0, separatorIndex).trim().toLowerCase();
    const remainder = raw.slice(separatorIndex + 1).trim();
    if (prefix === CHANNEL_ID) return remainder && remainder !== "*" ? remainder : undefined;
    // Another channel's prefix (e.g. telegram:200): never applies to Zulip.
    if (/^[a-z][a-z0-9_-]*$/.test(prefix)) return undefined;
  }

  return raw;
}

/**
 * Applicable `commands.allowFrom` entries: the `zulip` list when it is an array,
 * otherwise the `*` list (matching host resolveCommandsAllowFromList).
 */
function resolveApplicableCommandsAllowFrom(cfg: CoreConfig): unknown[] {
  const allowFrom: unknown = cfg.commands?.allowFrom;
  if (!allowFrom || typeof allowFrom !== "object" || Array.isArray(allowFrom)) return [];
  const record = allowFrom as Record<string, unknown>;
  if (Array.isArray(record[CHANNEL_ID])) return record[CHANNEL_ID] as unknown[];
  if (Array.isArray(record["*"])) return record["*"] as unknown[];
  return [];
}

/**
 * Chooses ctxPayload.SenderId reported to the host for a message.
 *
 * Defaults to the sender's email so existing email-based config is unchanged.
 * Reports the numeric Zulip user ID only when commands.ownerAllowFrom or the
 * applicable commands.allowFrom list names that numeric ID for this channel and
 * account, and no applicable entry names the sender's email (email wins).
 * This never changes command admission or the ingress commandAuthorized result.
 */
export function resolveZulipReportedSenderId(params: ReportedSenderIdParams): string {
  const email = params.senderEmail?.trim() ?? "";
  const numericId = String(params.senderUserId).trim();
  if (!numericId) return email;

  const accountId = params.accountId ?? "default";
  const rawEntries: unknown[] = [
    ...(Array.isArray(params.cfg.commands?.ownerAllowFrom) ? params.cfg.commands.ownerAllowFrom : []),
    ...resolveApplicableCommandsAllowFrom(params.cfg),
  ];

  let namesNumeric = false;
  let namesEmail = false;
  for (const rawEntry of rawEntries) {
    const entry = unwrapZulipCommandEntry(rawEntry, accountId);
    if (!entry) continue;
    if (entry === numericId) namesNumeric = true;
    if (email && entry.toLowerCase() === email.toLowerCase()) namesEmail = true;
  }

  return namesNumeric && !namesEmail && numericId ? numericId : email;
}
