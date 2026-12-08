import { beforeEach, describe, expect, it, vi } from "vitest";
import { makePluginTestContext } from "../test-helpers.js";

const loadPlugin = async () => {
  await import("./plugin.js");
  return globalThis.__openusage_plugin;
};

function makeUsageResponse(overrides = {}) {
  return {
    copilot_plan: "pro",
    quota_reset_date: "2099-01-15T00:00:00Z",
    quota_snapshots: {
      premium_interactions: {
        percent_remaining: 80,
        entitlement: 300,
        remaining: 240,
        quota_id: "premium",
      },
      chat: {
        percent_remaining: 95,
        entitlement: 1000,
        remaining: 950,
        quota_id: "chat",
      },
    },
    ...overrides,
  };
}

function setKeychainToken(ctx, token) {
  ctx.host.keychain.readGenericPassword.mockImplementation((service) => {
    if (service === "OpenUsage-copilot") return JSON.stringify({ token });
    return null;
  });
}

function setGhCliKeychain(ctx, value) {
  ctx.host.keychain.readGenericPassword.mockImplementation((service) => {
    if (service === "gh:github.com") return value;
    return null;
  });
}

function setStateFileToken(ctx, token) {
  ctx.host.fs.writeText(
    ctx.app.pluginDataDir + "/auth.json",
    JSON.stringify({ token }),
  );
}

function mockUsageOk(ctx, body) {
  ctx.host.http.request.mockReturnValue({
    status: 200,
    bodyText: JSON.stringify(body || makeUsageResponse()),
  });
}

describe("copilot plugin", () => {
  beforeEach(() => {
    delete globalThis.__openusage_plugin;
    if (vi.resetModules) vi.resetModules();
  });

  it("throws when no token found", async () => {
    const ctx = makePluginTestContext();
    const plugin = await loadPlugin();
    expect(() => plugin.probe(ctx)).toThrow("Not logged in. Run `gh auth login` first.");
  });

  it("loads token from OpenUsage keychain", async () => {
    const ctx = makePluginTestContext();
    setKeychainToken(ctx, "ghu_keychain");
    mockUsageOk(ctx);
    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);
    expect(result.lines.find((l) => l.label === "Credits")).toBeTruthy();
    const call = ctx.host.http.request.mock.calls[0][0];
    expect(call.headers.Authorization).toBe("token ghu_keychain");
  });

  it("loads token from gh CLI keychain (plain)", async () => {
    const ctx = makePluginTestContext();
    setGhCliKeychain(ctx, "gho_plain_token");
    mockUsageOk(ctx);
    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);
    expect(result.lines.find((l) => l.label === "Credits")).toBeTruthy();
    const call = ctx.host.http.request.mock.calls[0][0];
    expect(call.headers.Authorization).toBe("token gho_plain_token");
  });

  it("loads token from gh CLI keychain (base64-encoded)", async () => {
    const ctx = makePluginTestContext();
    const encoded = ctx.base64.encode("gho_encoded_token");
    setGhCliKeychain(ctx, "go-keyring-base64:" + encoded);
    mockUsageOk(ctx);
    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);
    expect(result.lines.find((l) => l.label === "Credits")).toBeTruthy();
    const call = ctx.host.http.request.mock.calls[0][0];
    expect(call.headers.Authorization).toBe("token gho_encoded_token");
  });

  it("loads token from state file", async () => {
    const ctx = makePluginTestContext();
    setStateFileToken(ctx, "ghu_state");
    mockUsageOk(ctx);
    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);
    expect(result.lines.find((l) => l.label === "Credits")).toBeTruthy();
    const call = ctx.host.http.request.mock.calls[0][0];
    expect(call.headers.Authorization).toBe("token ghu_state");
  });

  it("prefers keychain over gh-cli", async () => {
    const ctx = makePluginTestContext();
    ctx.host.keychain.readGenericPassword.mockImplementation((service) => {
      if (service === "OpenUsage-copilot")
        return JSON.stringify({ token: "ghu_keychain" });
      if (service === "gh:github.com") return "gho_ghcli";
      return null;
    });
    mockUsageOk(ctx);
    const plugin = await loadPlugin();
    plugin.probe(ctx);
    const call = ctx.host.http.request.mock.calls[0][0];
    expect(call.headers.Authorization).toBe("token ghu_keychain");
  });

  it("prefers keychain over state file", async () => {
    const ctx = makePluginTestContext();
    setKeychainToken(ctx, "ghu_keychain");
    setStateFileToken(ctx, "ghu_state");
    mockUsageOk(ctx);
    const plugin = await loadPlugin();
    plugin.probe(ctx);
    const call = ctx.host.http.request.mock.calls[0][0];
    expect(call.headers.Authorization).toBe("token ghu_keychain");
  });

  it("persists token from gh-cli to keychain and state file", async () => {
    const ctx = makePluginTestContext();
    setGhCliKeychain(ctx, "gho_persist");
    mockUsageOk(ctx);
    const plugin = await loadPlugin();
    plugin.probe(ctx);
    expect(ctx.host.keychain.writeGenericPassword).toHaveBeenCalledWith(
      "OpenUsage-copilot",
      JSON.stringify({ token: "gho_persist" }),
    );
    const stateFile = ctx.host.fs.readText(
      ctx.app.pluginDataDir + "/auth.json",
    );
    expect(JSON.parse(stateFile).token).toBe("gho_persist");
  });

  it("does not persist token loaded from OpenUsage keychain", async () => {
    const ctx = makePluginTestContext();
    setKeychainToken(ctx, "ghu_already");
    mockUsageOk(ctx);
    const plugin = await loadPlugin();
    plugin.probe(ctx);
    expect(ctx.host.keychain.writeGenericPassword).not.toHaveBeenCalled();
  });

  it("renders both Credits and Chat lines for paid tier", async () => {
    const ctx = makePluginTestContext();
    setKeychainToken(ctx, "tok");
    mockUsageOk(ctx);
    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);
    const premium = result.lines.find((l) => l.label === "Credits");
    const chat = result.lines.find((l) => l.label === "Chat");
    expect(premium).toBeTruthy();
    expect(premium.used).toBe(20); // 100 - 80
    expect(premium.limit).toBe(100);
    expect(chat).toBeTruthy();
    expect(chat.used).toBe(5); // 100 - 95
  });

  it("renders only Credits when Chat is missing", async () => {
    const ctx = makePluginTestContext();
    setKeychainToken(ctx, "tok");
    ctx.host.http.request.mockReturnValue({
      status: 200,
      bodyText: JSON.stringify(
        makeUsageResponse({
          quota_snapshots: {
            premium_interactions: {
              percent_remaining: 50,
              entitlement: 300,
              remaining: 150,
              quota_id: "premium",
            },
          },
        }),
      ),
    });
    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);
    expect(result.lines.find((l) => l.label === "Credits")).toBeTruthy();
    expect(result.lines.find((l) => l.label === "Chat")).toBeFalsy();
  });

  it("throws when paid snapshots missing and not token-based billing", async () => {
    const ctx = makePluginTestContext();
    setKeychainToken(ctx, "tok");
    ctx.host.http.request.mockReturnValue({
      status: 200,
      bodyText: JSON.stringify({ copilot_plan: "free" }),
    });
    const plugin = await loadPlugin();
    expect(() => plugin.probe(ctx)).toThrow(
      "Copilot usage data is unavailable for this account.",
    );
  });

  it("returns empty lines for token-based billing seats", async () => {
    const ctx = makePluginTestContext();
    setKeychainToken(ctx, "tok");
    ctx.host.http.request.mockReturnValue({
      status: 200,
      bodyText: JSON.stringify({
        copilot_plan: "business",
        token_based_billing: true,
        quota_snapshots: {
          premium_interactions: { entitlement: 0, remaining: 0, percent_remaining: 100 },
        },
      }),
    });
    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);
    expect(result.plan).toBe("Business");
    expect(result.lines).toHaveLength(0);
  });

  it("shows personal credits on org-managed seats", async () => {
    const ctx = makePluginTestContext();
    setKeychainToken(ctx, "tok");
    ctx.host.http.request.mockReturnValue({
      status: 200,
      bodyText: JSON.stringify({
        copilot_plan: "business",
        token_based_billing: true,
        quota_snapshots: {
          premium_interactions: {
            entitlement: 0,
            remaining: 0,
            percent_remaining: 100,
            credits_used: 42,
          },
        },
      }),
    });
    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);
    expect(result.lines.find((l) => l.label === "Credits")).toMatchObject({
      type: "text",
      value: "42",
    });
  });

  it("returns plan label from copilot_plan", async () => {
    const ctx = makePluginTestContext();
    setKeychainToken(ctx, "tok");
    mockUsageOk(ctx);
    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);
    expect(result.plan).toBe("Pro");
  });

  it("capitalizes multi-word plan labels", async () => {
    const ctx = makePluginTestContext();
    setKeychainToken(ctx, "tok");
    ctx.host.http.request.mockReturnValue({
      status: 200,
      bodyText: JSON.stringify(
        makeUsageResponse({ copilot_plan: "business plus" }),
      ),
    });
    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);
    expect(result.plan).toBe("Business Plus");
  });

  it("propagates resetsAt from quota_reset_date", async () => {
    const ctx = makePluginTestContext();
    setKeychainToken(ctx, "tok");
    mockUsageOk(ctx);
    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);
    const premium = result.lines.find((l) => l.label === "Credits");
    expect(premium.resetsAt).toBe("2099-01-15T00:00:00.000Z");
  });

  it("clamps usedPercent to 0 when percent_remaining > 100", async () => {
    const ctx = makePluginTestContext();
    setKeychainToken(ctx, "tok");
    ctx.host.http.request.mockReturnValue({
      status: 200,
      bodyText: JSON.stringify(
        makeUsageResponse({
          quota_snapshots: {
            premium_interactions: {
              percent_remaining: 120,
              entitlement: 300,
              remaining: 360,
              quota_id: "premium",
            },
          },
        }),
      ),
    });
    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);
    expect(result.lines.find((l) => l.label === "Credits").used).toBe(0);
  });

  it("throws on 401", async () => {
    const ctx = makePluginTestContext();
    setKeychainToken(ctx, "tok");
    ctx.host.http.request.mockReturnValue({ status: 401, bodyText: "" });
    const plugin = await loadPlugin();
    expect(() => plugin.probe(ctx)).toThrow("Token invalid. Run `gh auth login` to re-authenticate.");
  });

  it("throws on 403", async () => {
    const ctx = makePluginTestContext();
    setKeychainToken(ctx, "tok");
    ctx.host.http.request.mockReturnValue({ status: 403, bodyText: "" });
    const plugin = await loadPlugin();
    expect(() => plugin.probe(ctx)).toThrow("Token invalid. Run `gh auth login` to re-authenticate.");
  });

  it("throws on HTTP 500", async () => {
    const ctx = makePluginTestContext();
    setKeychainToken(ctx, "tok");
    ctx.host.http.request.mockReturnValue({ status: 500, bodyText: "" });
    const plugin = await loadPlugin();
    expect(() => plugin.probe(ctx)).toThrow(
      "Usage request failed (HTTP 500). Try again later.",
    );
  });

  it("throws on network error", async () => {
    const ctx = makePluginTestContext();
    setKeychainToken(ctx, "tok");
    ctx.host.http.request.mockImplementation(() => {
      throw new Error("ECONNREFUSED");
    });
    const plugin = await loadPlugin();
    expect(() => plugin.probe(ctx)).toThrow(
      "Usage request failed. Check your connection.",
    );
  });

  it("throws on invalid JSON response", async () => {
    const ctx = makePluginTestContext();
    setKeychainToken(ctx, "tok");
    ctx.host.http.request.mockReturnValue({
      status: 200,
      bodyText: "not-json",
    });
    const plugin = await loadPlugin();
    expect(() => plugin.probe(ctx)).toThrow(
      "Usage response invalid. Try again later.",
    );
  });

  it("uses 'token' auth header format (not 'Bearer')", async () => {
    const ctx = makePluginTestContext();
    setKeychainToken(ctx, "ghu_format");
    mockUsageOk(ctx);
    const plugin = await loadPlugin();
    plugin.probe(ctx);
    const call = ctx.host.http.request.mock.calls[0][0];
    expect(call.headers.Authorization).toMatch(/^token /);
    expect(call.headers.Authorization).not.toMatch(/^Bearer /);
  });

  it("includes correct User-Agent and editor headers", async () => {
    const ctx = makePluginTestContext();
    setKeychainToken(ctx, "tok");
    mockUsageOk(ctx);
    const plugin = await loadPlugin();
    plugin.probe(ctx);
    const call = ctx.host.http.request.mock.calls[0][0];
    expect(call.headers["User-Agent"]).toBe("GitHubCopilotChat/0.26.7");
    expect(call.headers["Editor-Version"]).toBe("vscode/1.96.2");
    expect(call.headers["X-Github-Api-Version"]).toBe("2025-04-01");
  });

  it("includes periodDurationMs on paid tier progress lines", async () => {
    const ctx = makePluginTestContext();
    setKeychainToken(ctx, "tok");
    mockUsageOk(ctx);
    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);
    const premium = result.lines.find((l) => l.label === "Credits");
    const chat = result.lines.find((l) => l.label === "Chat");
    expect(premium.periodDurationMs).toBe(30 * 24 * 60 * 60 * 1000);
    expect(chat.periodDurationMs).toBe(30 * 24 * 60 * 60 * 1000);
  });

  it("renders Chat and Completions for free tier (limited_user_quotas)", async () => {
    const ctx = makePluginTestContext();
    setKeychainToken(ctx, "tok");
    ctx.host.http.request.mockReturnValue({
      status: 200,
      bodyText: JSON.stringify({
        copilot_plan: "individual",
        access_type_sku: "free_limited_copilot",
        limited_user_quotas: { chat: 410, completions: 4000 },
        monthly_quotas: { chat: 500, completions: 4000 },
        limited_user_reset_date: "2026-02-11",
      }),
    });
    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);
    const chat = result.lines.find((l) => l.label === "Chat");
    const completions = result.lines.find((l) => l.label === "Completions");
    expect(chat).toBeTruthy();
    expect(chat.used).toBe(18); // (500 - 410) / 500 * 100 = 18%
    expect(completions).toBeTruthy();
    expect(completions.used).toBe(0); // (4000 - 4000) / 4000 * 100 = 0%
  });

  it("includes periodDurationMs on free tier progress lines", async () => {
    const ctx = makePluginTestContext();
    setKeychainToken(ctx, "tok");
    ctx.host.http.request.mockReturnValue({
      status: 200,
      bodyText: JSON.stringify({
        copilot_plan: "individual",
        limited_user_quotas: { chat: 400, completions: 3000 },
        monthly_quotas: { chat: 500, completions: 4000 },
        limited_user_reset_date: "2026-02-11",
      }),
    });
    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);
    const chat = result.lines.find((l) => l.label === "Chat");
    const completions = result.lines.find((l) => l.label === "Completions");
    expect(chat.periodDurationMs).toBe(30 * 24 * 60 * 60 * 1000);
    expect(completions.periodDurationMs).toBe(30 * 24 * 60 * 60 * 1000);
  });

  it("propagates resetsAt from limited_user_reset_date for free tier", async () => {
    const ctx = makePluginTestContext();
    setKeychainToken(ctx, "tok");
    ctx.host.http.request.mockReturnValue({
      status: 200,
      bodyText: JSON.stringify({
        copilot_plan: "individual",
        limited_user_quotas: { chat: 450, completions: 3500 },
        monthly_quotas: { chat: 500, completions: 4000 },
        limited_user_reset_date: "2026-02-11",
      }),
    });
    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);
    const chat = result.lines.find((l) => l.label === "Chat");
    expect(chat.resetsAt).toBe("2026-02-11T00:00:00.000Z");
  });

  it("handles free tier with partially used quotas", async () => {
    const ctx = makePluginTestContext();
    setKeychainToken(ctx, "tok");
    ctx.host.http.request.mockReturnValue({
      status: 200,
      bodyText: JSON.stringify({
        copilot_plan: "individual",
        limited_user_quotas: { chat: 250, completions: 2000 },
        monthly_quotas: { chat: 500, completions: 4000 },
        limited_user_reset_date: "2026-02-15",
      }),
    });
    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);
    const chat = result.lines.find((l) => l.label === "Chat");
    const completions = result.lines.find((l) => l.label === "Completions");
    expect(chat.used).toBe(50); // 50% used
    expect(completions.used).toBe(50); // 50% used
  });

  it("handles graceful keychain write failure", async () => {
    const ctx = makePluginTestContext();
    setGhCliKeychain(ctx, "gho_tok");
    mockUsageOk(ctx);
    ctx.host.keychain.writeGenericPassword.mockImplementation(() => {
      throw new Error("keychain locked");
    });
    const plugin = await loadPlugin();
    expect(() => plugin.probe(ctx)).not.toThrow();
    expect(ctx.host.log.warn).toHaveBeenCalled();
  });

  it("retries with gh-cli token when cached keychain token is stale", async () => {
    const ctx = makePluginTestContext();
    let callCount = 0;
    // First call returns stale keychain token, second call returns fresh gh-cli token
    ctx.host.keychain.readGenericPassword.mockImplementation((service) => {
      if (service === "OpenUsage-copilot") {
        return JSON.stringify({ token: "stale_token" });
      }
      if (service === "gh:github.com") {
        return "fresh_gh_token";
      }
      return null;
    });
    // First request with stale token returns 401, second with fresh token succeeds
    ctx.host.http.request.mockImplementation((opts) => {
      callCount++;
      if (opts.headers.Authorization === "token stale_token") {
        return { status: 401, bodyText: "" };
      }
      return { status: 200, bodyText: JSON.stringify(makeUsageResponse()) };
    });
    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);
    expect(result.lines.find((l) => l.label === "Credits")).toBeTruthy();
    expect(callCount).toBe(2);
    // Should have cleared the stale token
    expect(ctx.host.keychain.deleteGenericPassword).toHaveBeenCalledWith("OpenUsage-copilot");
    // Should have saved the fresh token
    expect(ctx.host.keychain.writeGenericPassword).toHaveBeenCalled();
  });

  it("throws when stale keychain token and no fallback available", async () => {
    const ctx = makePluginTestContext();
    ctx.host.keychain.readGenericPassword.mockImplementation((service) => {
      if (service === "OpenUsage-copilot") {
        return JSON.stringify({ token: "stale_token" });
      }
      return null; // No gh-cli fallback
    });
    ctx.host.http.request.mockReturnValue({ status: 401, bodyText: "" });
    const plugin = await loadPlugin();
    expect(() => plugin.probe(ctx)).toThrow("Token invalid");
  });

  it("falls back when OpenUsage keychain payload lacks token field", async () => {
    const ctx = makePluginTestContext();
    ctx.host.keychain.readGenericPassword.mockImplementation((service) => {
      if (service === "OpenUsage-copilot") return JSON.stringify({ notToken: "x" });
      if (service === "gh:github.com") return "gho_fallback";
      return null;
    });
    mockUsageOk(ctx, makeUsageResponse({ copilot_plan: null }));

    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);
    expect(result.plan).toBeNull();
    expect(result.lines.find((l) => l.label === "Credits")).toBeTruthy();
  });

  it("shows status badge when free-tier quotas are present but invalid", async () => {
    const ctx = makePluginTestContext();
    setKeychainToken(ctx, "tok");
    ctx.host.http.request.mockReturnValue({
      status: 200,
      bodyText: JSON.stringify({
        limited_user_quotas: { chat: 10, completions: "x" },
        monthly_quotas: { chat: 0, completions: 0 },
        limited_user_reset_date: "2026-02-11",
      }),
    });

    const plugin = await loadPlugin();
    expect(() => plugin.probe(ctx)).toThrow(
      "Copilot usage data is unavailable for this account.",
    );
  });

  it("renders Extra Usage when overage is permitted", async () => {
    const ctx = makePluginTestContext();
    setKeychainToken(ctx, "tok");
    ctx.host.http.request.mockReturnValue({
      status: 200,
      bodyText: JSON.stringify(
        makeUsageResponse({
          quota_snapshots: {
            premium_interactions: {
              percent_remaining: 80,
              entitlement: 300,
              remaining: 240,
              quota_id: "premium",
              overage_permitted: true,
              overage_count: 12,
            },
          },
        }),
      ),
    });
    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);
    const extra = result.lines.find((l) => l.label === "Extra Usage");
    expect(extra).toBeTruthy();
    expect(extra.value).toBe("12");
  });

  it("supports GitHub Enterprise on GHE.com via GH_HOST and gh:<host> keychain", async () => {
    const ctx = makePluginTestContext();
    ctx.host.env.get.mockImplementation((name) =>
      name === "GH_HOST" ? "https://octocorp.ghe.com/settings" : null,
    );
    ctx.host.keychain.readGenericPassword.mockImplementation((service) => {
      if (service === "gh:octocorp.ghe.com") return "ghu_enterprise";
      return null;
    });
    mockUsageOk(ctx);

    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);
    expect(result.lines.find((l) => l.label === "Credits")).toBeTruthy();
    const call = ctx.host.http.request.mock.calls[0][0];
    expect(call.url).toBe("https://api.octocorp.ghe.com/copilot_internal/user");
    expect(call.headers.Authorization).toBe("token ghu_enterprise");
  });

  it("expands bare company name in GH_HOST to <name>.ghe.com and routes org billing there", async () => {
    const ctx = makePluginTestContext();
    ctx.host.env.get.mockImplementation((name) =>
      name === "GH_HOST" ? "octocorp" : null,
    );
    ctx.host.keychain.readGenericPassword.mockImplementation((service) => {
      if (service === "gh:octocorp.ghe.com") return "ghu_ent_org";
      return null;
    });
    ctx.host.http.request
      .mockReturnValueOnce({
        status: 200,
        bodyText: JSON.stringify({
          copilot_plan: "enterprise",
          token_based_billing: true,
          quota_snapshots: {},
        }),
      })
      .mockReturnValueOnce({
        status: 200,
        bodyText: JSON.stringify([{ login: "octo-org" }]),
      })
      .mockReturnValueOnce({
        status: 200,
        bodyText: JSON.stringify({
          usageItems: [
            { product: "copilot", unitType: "ai-credits", grossQuantity: 250, netAmount: 12.5 },
          ],
        }),
      });

    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);
    expect(ctx.host.http.request.mock.calls[0][0].url).toBe(
      "https://api.octocorp.ghe.com/copilot_internal/user",
    );
    expect(ctx.host.http.request.mock.calls[1][0].url).toBe(
      "https://api.octocorp.ghe.com/user/orgs?per_page=100",
    );
    expect(ctx.host.http.request.mock.calls[2][0].url).toBe(
      "https://api.octocorp.ghe.com/orgs/octo-org/settings/billing/usage/summary",
    );
    expect(result.lines.find((l) => l.label === "Org Credits")?.value).toBe("250 credits");
  });

  it("rejects non-GHE.com custom hosts in GH_HOST", async () => {
    const ctx = makePluginTestContext();
    ctx.host.env.get.mockImplementation((name) =>
      name === "GH_HOST" ? "github.example.com" : null,
    );
    const plugin = await loadPlugin();
    expect(() => plugin.probe(ctx)).toThrow(
      "OpenUsage works with GitHub Enterprise on GHE.com. Enter an address like octocorp.ghe.com.",
    );
  });

  it("prefers gh:<host> enterprise login over untagged provider-account token when GH_HOST is set", async () => {
    const ctx = makePluginTestContext();
    ctx.util.readProviderCredential = () => ({ accessToken: "gho_personal_github_com" });
    ctx.host.env.get.mockImplementation((name) =>
      name === "GH_HOST" ? "octocorp.ghe.com" : null,
    );
    ctx.host.keychain.readGenericPassword.mockImplementation((service) => {
      if (service === "gh:octocorp.ghe.com") return "ghu_enterprise";
      return null;
    });
    mockUsageOk(ctx);

    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);
    expect(result.lines.find((l) => l.label === "Credits")).toBeTruthy();
    expect(ctx.host.http.request).toHaveBeenCalledTimes(1);
    const call = ctx.host.http.request.mock.calls[0][0];
    expect(call.url).toBe("https://api.octocorp.ghe.com/copilot_internal/user");
    expect(call.headers.Authorization).toBe("token ghu_enterprise");
  });

  it("uses untagged provider-account token for GHE.com when no host-scoped login exists", async () => {
    const ctx = makePluginTestContext();
    ctx.util.readProviderCredential = () => ({ accessToken: "ghu_pasted_enterprise" });
    ctx.host.env.get.mockImplementation((name) =>
      name === "GH_HOST" ? "octocorp.ghe.com" : null,
    );
    ctx.host.keychain.readGenericPassword.mockImplementation((service) => {
      if (service === "OpenUsage-copilot") {
        return JSON.stringify({ token: "gho_cached_github_com" });
      }
      return null;
    });
    mockUsageOk(ctx);

    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);
    expect(result.lines.find((l) => l.label === "Credits")).toBeTruthy();
    expect(ctx.host.http.request).toHaveBeenCalledTimes(1);
    const call = ctx.host.http.request.mock.calls[0][0];
    expect(call.url).toBe("https://api.octocorp.ghe.com/copilot_internal/user");
    expect(call.headers.Authorization).toBe("token ghu_pasted_enterprise");
    expect(ctx.host.keychain.writeGenericPassword).not.toHaveBeenCalled();
  });

  it("falls back to provider-account token on GHE.com when gh:<host> token is invalid", async () => {
    const ctx = makePluginTestContext();
    ctx.util.readProviderCredential = () => ({ accessToken: "ghu_pasted_enterprise" });
    ctx.host.env.get.mockImplementation((name) =>
      name === "GH_HOST" ? "octocorp.ghe.com" : null,
    );
    ctx.host.keychain.readGenericPassword.mockImplementation((service) => {
      if (service === "gh:octocorp.ghe.com") return "ghu_stale_enterprise";
      return null;
    });
    ctx.host.http.request.mockImplementation((opts) => {
      if (opts.headers.Authorization === "token ghu_stale_enterprise") {
        return { status: 401, bodyText: "" };
      }
      return { status: 200, bodyText: JSON.stringify(makeUsageResponse()) };
    });

    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);
    expect(result.lines.find((l) => l.label === "Credits")).toBeTruthy();
    expect(ctx.host.http.request).toHaveBeenCalledTimes(2);
    expect(ctx.host.http.request.mock.calls[1][0].headers.Authorization).toBe(
      "token ghu_pasted_enterprise",
    );
  });

  it("falls back to gh CLI keychain when base provider-account token returns 401/403", async () => {
    const ctx = makePluginTestContext();
    ctx.util.readProviderCredential = () => ({ accessToken: "gho_stale_provider" });
    setGhCliKeychain(ctx, "gho_fresh_gh");
    ctx.host.http.request.mockImplementation((opts) => {
      if (opts.headers.Authorization === "token gho_stale_provider") {
        return { status: 401, bodyText: "" };
      }
      return { status: 200, bodyText: JSON.stringify(makeUsageResponse()) };
    });

    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);
    expect(result.lines.find((l) => l.label === "Credits")).toBeTruthy();
    expect(ctx.host.http.request).toHaveBeenCalledTimes(2);
    expect(ctx.host.http.request.mock.calls[1][0].headers.Authorization).toBe(
      "token gho_fresh_gh",
    );
  });

  it("does not fall back to global gh keychain for extra account instances", async () => {
    const ctx = makePluginTestContext();
    ctx.account = {
      instanceId: "copilot:work",
      baseProviderId: "copilot",
      label: "Work",
    };
    ctx.util.readProviderCredential = () => ({ accessToken: "gho_bad_work" });
    ctx.host.env.get.mockImplementation((name) =>
      name === "GH_HOST" ? "octocorp.ghe.com" : null,
    );
    ctx.host.keychain.readGenericPassword.mockImplementation((service) => {
      if (service === "gh:octocorp.ghe.com") return "ghu_enterprise";
      return null;
    });
    ctx.host.http.request.mockReturnValue({ status: 401, bodyText: "" });

    const plugin = await loadPlugin();
    expect(() => plugin.probe(ctx)).toThrow(
      "Token invalid. Run `gh auth login` to re-authenticate.",
    );
    expect(ctx.host.http.request).toHaveBeenCalledTimes(1);
    expect(ctx.host.http.request.mock.calls[0][0].headers.Authorization).toBe(
      "token gho_bad_work",
    );
  });

  it("falls back to provider-account token on GHE.com when gh:<host> returns non-auth error (404/429)", async () => {
    const ctx = makePluginTestContext();
    ctx.util.readProviderCredential = () => ({ accessToken: "ghu_pasted_enterprise" });
    ctx.host.env.get.mockImplementation((name) =>
      name === "GH_HOST" ? "octocorp.ghe.com" : null,
    );
    ctx.host.keychain.readGenericPassword.mockImplementation((service) => {
      if (service === "OpenUsage-copilot") {
        return JSON.stringify({ token: "ghu_cached_rate_limited", domain: "octocorp.ghe.com" });
      }
      if (service === "gh:octocorp.ghe.com") return "ghu_no_copilot";
      return null;
    });
    ctx.host.http.request.mockImplementation((opts) => {
      if (opts.headers.Authorization === "token ghu_cached_rate_limited") {
        return { status: 429, bodyText: "" };
      }
      if (opts.headers.Authorization === "token ghu_no_copilot") {
        return { status: 404, bodyText: "" };
      }
      return { status: 200, bodyText: JSON.stringify(makeUsageResponse()) };
    });

    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);
    expect(result.lines.find((l) => l.label === "Credits")).toBeTruthy();
    expect(ctx.host.http.request).toHaveBeenCalledTimes(3);
    expect(ctx.host.http.request.mock.calls[2][0].headers.Authorization).toBe(
      "token ghu_pasted_enterprise",
    );
    expect(ctx.host.keychain.deleteGenericPassword).not.toHaveBeenCalled();
  });

  it("falls back to provider-account token on GHE.com when gh:<host> throws a request error", async () => {
    const ctx = makePluginTestContext();
    ctx.util.readProviderCredential = () => ({ accessToken: "ghu_pasted_enterprise" });
    ctx.host.env.get.mockImplementation((name) =>
      name === "GH_HOST" ? "octocorp.ghe.com" : null,
    );
    ctx.host.keychain.readGenericPassword.mockImplementation((service) => {
      if (service === "gh:octocorp.ghe.com") return "ghu_timeout_enterprise";
      return null;
    });
    ctx.host.http.request.mockImplementation((opts) => {
      if (opts.headers.Authorization === "token ghu_timeout_enterprise") {
        throw new Error("ETIMEDOUT");
      }
      return { status: 200, bodyText: JSON.stringify(makeUsageResponse()) };
    });

    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);
    expect(result.lines.find((l) => l.label === "Credits")).toBeTruthy();
    expect(ctx.host.http.request).toHaveBeenCalledTimes(2);
    expect(ctx.host.http.request.mock.calls[1][0].headers.Authorization).toBe(
      "token ghu_pasted_enterprise",
    );
  });

  it("preserves non-auth failure when fallback provider token fails with 401", async () => {
    const ctx = makePluginTestContext();
    ctx.util.readProviderCredential = () => ({ accessToken: "gho_personal_github_com" });
    ctx.host.env.get.mockImplementation((name) =>
      name === "GH_HOST" ? "octocorp.ghe.com" : null,
    );
    ctx.host.keychain.readGenericPassword.mockImplementation((service) => {
      if (service === "gh:octocorp.ghe.com") return "ghu_enterprise";
      return null;
    });
    ctx.host.http.request.mockImplementation((opts) => {
      if (opts.headers.Authorization === "token ghu_enterprise") {
        return { status: 429, bodyText: "" };
      }
      return { status: 401, bodyText: "" };
    });

    const plugin = await loadPlugin();
    expect(() => plugin.probe(ctx)).toThrow(
      "Usage request failed (HTTP 429). Try again later.",
    );
    expect(ctx.host.http.request).toHaveBeenCalledTimes(2);
  });

  it("does not clear cached keychain token when same token fails with non-auth error", async () => {
    const ctx = makePluginTestContext();
    ctx.util.readProviderCredential = () => ({ accessToken: "gho_same_token" });
    setKeychainToken(ctx, "gho_same_token");
    ctx.host.http.request.mockReturnValue({ status: 500, bodyText: "" });

    const plugin = await loadPlugin();
    expect(() => plugin.probe(ctx)).toThrow(
      "Usage request failed (HTTP 500). Try again later.",
    );
    expect(ctx.host.http.request).toHaveBeenCalledTimes(1);
    expect(ctx.host.keychain.deleteGenericPassword).not.toHaveBeenCalled();
  });

  it("does not overwrite cached keychain token when gh-cli succeeds after a non-auth fallback", async () => {
    const ctx = makePluginTestContext();
    ctx.host.keychain.readGenericPassword.mockImplementation((service) => {
      if (service === "OpenUsage-copilot") return JSON.stringify({ token: "ghu_cached_429" });
      if (service === "gh:github.com") return "ghu_gh_cli_fallback";
      return null;
    });
    ctx.host.http.request.mockImplementation((opts) => {
      if (opts.headers.Authorization === "token ghu_cached_429") {
        return { status: 429, bodyText: "" };
      }
      return { status: 200, bodyText: JSON.stringify(makeUsageResponse()) };
    });

    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);
    expect(result.lines.find((l) => l.label === "Credits")).toBeTruthy();
    expect(ctx.host.keychain.writeGenericPassword).not.toHaveBeenCalled();
    expect(ctx.host.keychain.deleteGenericPassword).not.toHaveBeenCalled();
  });

  it("does not overwrite cached token when fallback gh-cli succeeds after network error", async () => {
    const ctx = makePluginTestContext();
    setStateFileToken(ctx, "ghu_cached");
    ctx.host.keychain.readGenericPassword.mockImplementation((service) => {
      if (service === "OpenUsage-copilot") {
        return JSON.stringify({ token: "ghu_cached" });
      }
      if (service === "gh:github.com") return "gho_other_account";
      return null;
    });
    ctx.host.http.request.mockImplementation((opts) => {
      if (opts.headers.Authorization === "token ghu_cached") {
        throw new Error("ETIMEDOUT");
      }
      return { status: 200, bodyText: JSON.stringify(makeUsageResponse()) };
    });

    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);
    expect(result.lines.find((l) => l.label === "Credits")).toBeTruthy();
    expect(ctx.host.keychain.writeGenericPassword).not.toHaveBeenCalled();
    expect(
      JSON.parse(ctx.host.fs.readText(ctx.app.pluginDataDir + "/auth.json")).token,
    ).toBe("ghu_cached");
  });

  it("does not fall through to github.com tokens when provider credential specifies a GHE.com domain", async () => {
    const ctx = makePluginTestContext();
    ctx.util.readProviderCredential = () => ({
      accessToken: "ghu_enterprise",
      domain: "octocorp.ghe.com",
    });
    ctx.host.keychain.readGenericPassword.mockImplementation((service) => {
      if (service === "OpenUsage-copilot") {
        return JSON.stringify({ token: "gho_cached_public" });
      }
      if (service === "gh:github.com") return "gho_public_gh_cli";
      return null;
    });
    ctx.host.http.request.mockImplementation((opts) => {
      if (opts.url.indexOf("api.octocorp.ghe.com") !== -1) {
        return { status: 500, bodyText: "" };
      }
      return { status: 200, bodyText: JSON.stringify(makeUsageResponse()) };
    });

    const plugin = await loadPlugin();
    expect(() => plugin.probe(ctx)).toThrow(
      "Usage request failed (HTTP 500). Try again later.",
    );
    expect(ctx.host.http.request).toHaveBeenCalledTimes(1);
    expect(ctx.host.http.request.mock.calls[0][0].url).toBe(
      "https://api.octocorp.ghe.com/copilot_internal/user",
    );
    expect(ctx.host.keychain.writeGenericPassword).not.toHaveBeenCalled();
  });

  it("scopes fallback loaders to provider credential GHE.com domain without overwriting cache on non-auth failure", async () => {
    const ctx = makePluginTestContext();
    ctx.util.readProviderCredential = () => ({
      accessToken: "ghu_enterprise_rate_limited",
      domain: "octocorp.ghe.com",
    });
    ctx.host.keychain.readGenericPassword.mockImplementation((service) => {
      if (service === "gh:github.com") return "gho_public_gh_cli";
      if (service === "gh:octocorp.ghe.com") return "ghu_enterprise_cli";
      return null;
    });
    ctx.host.http.request.mockImplementation((opts) => {
      if (opts.headers.Authorization === "token ghu_enterprise_rate_limited") {
        return { status: 429, bodyText: "" };
      }
      return { status: 200, bodyText: JSON.stringify(makeUsageResponse()) };
    });

    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);
    expect(result.lines.find((l) => l.label === "Credits")).toBeTruthy();
    expect(ctx.host.http.request).toHaveBeenCalledTimes(2);
    expect(ctx.host.http.request.mock.calls[1][0].url).toBe(
      "https://api.octocorp.ghe.com/copilot_internal/user",
    );
    expect(ctx.host.http.request.mock.calls[1][0].headers.Authorization).toBe(
      "token ghu_enterprise_cli",
    );
    expect(ctx.host.keychain.writeGenericPassword).not.toHaveBeenCalled();
  });
});
