import { describe, expect, it } from "vitest";
import { zulipAllowlistAdapter } from "./allowlist.js";
import { zulipSecurityAdapter } from "./security.js";
import { resolveZulipAccount } from "./config.js";
import type { CoreConfig } from "./types.js";

describe("Zulip allowlist adapter", () => {
  const cfg = {
    channels: { zulip: {
      dm: { policy: "allowlist", allowFrom: [200] },
      groupAllowFrom: [300],
      accounts: { work: {} },
    } },
  } as CoreConfig;

  it("reports effective nested DM and group sender lists", async () => {
    expect(await zulipAllowlistAdapter.readConfig?.({ cfg, accountId: "work" })).toMatchObject({
      dmPolicy: "allowlist",
      dmAllowFrom: [200],
      groupAllowFrom: [300],
    });
  });

  it("reports the effective disabled policy from dm.enabled in both security and allowlist adapters", async () => {
    const disabledCfg = {
      channels: { zulip: {
        dm: { policy: "open", allowFrom: [200], enabled: false },
        accounts: { work: {} },
      } },
    } as CoreConfig;
    const account = resolveZulipAccount(disabledCfg, "work");
    expect(account.dmPolicy).toBe("disabled");
    expect(await zulipAllowlistAdapter.readConfig?.({ cfg: disabledCfg, accountId: "work" })).toMatchObject({
      dmPolicy: "disabled",
    });
    expect(zulipSecurityAdapter.resolveDmPolicy?.({ cfg: disabledCfg, accountId: "work", account })).toMatchObject({
      policy: "disabled",
    });
  });

  it("preserves nested DM entries when editing the canonical flat list", async () => {
    const parsedConfig: Record<string, unknown> = { accounts: { work: {} } };
    const result = await zulipAllowlistAdapter.applyConfigEdit?.({
      cfg, parsedConfig, accountId: "work", scope: "dm", action: "add", entry: "201",
    });
    expect(result).toMatchObject({ kind: "ok", changed: true });
    expect(parsedConfig.accounts).toEqual({ work: { allowFrom: [200, "201"] } });
  });

  it("removes a numeric nested sender ID entered as text", async () => {
    const parsedConfig: Record<string, unknown> = { accounts: { work: {} } };
    const result = await zulipAllowlistAdapter.applyConfigEdit?.({
      cfg, parsedConfig, accountId: "work", scope: "dm", action: "remove", entry: "200",
    });
    expect(result).toMatchObject({ kind: "ok", changed: true });
    expect(parsedConfig.accounts).toEqual({ work: { allowFrom: [] } });
  });
});
