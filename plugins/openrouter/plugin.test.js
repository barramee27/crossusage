import { beforeEach, describe, expect, it, vi } from "vitest";
import { makePluginTestContext } from "../test-helpers.js";

const loadPlugin = async () => {
  await import("./plugin.js");
  return globalThis.__openusage_plugin;
};

function mockEnvKey(ctx, key) {
  ctx.host.env.get.mockImplementation((name) => {
    if (name === "OPENROUTER_API_KEY") return key;
    return null;
  });
}

describe("openrouter plugin", () => {
  beforeEach(() => {
    delete globalThis.__openusage_plugin;
    if (vi.resetModules) vi.resetModules();
  });

  it("throws when no API key is configured", async () => {
    const ctx = makePluginTestContext();
    const plugin = await loadPlugin();
    expect(() => plugin.probe(ctx)).toThrow("No OpenRouter API key");
  });

  it("maps credits and key endpoints independently", async () => {
    const ctx = makePluginTestContext();
    mockEnvKey(ctx, "sk-or-test");
    ctx.host.http.request.mockImplementation((req) => {
      if (req.url.includes("/credits")) {
        return {
          status: 200,
          bodyText: JSON.stringify({ data: { total_usage: 4.5, total_credits: 10 } }),
        };
      }
      if (req.url.includes("/key")) {
        return {
          status: 200,
          bodyText: JSON.stringify({
            data: {
              is_free_tier: false,
              usage_daily: 1.25,
              usage_weekly: 3.5,
              usage_monthly: 8,
              limit: 20,
              limit_remaining: 15,
              usage: 99,
            },
          }),
        };
      }
      return { status: 404, bodyText: "" };
    });

    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);
    expect(result.plan).toBe("Pay as you go");
    expect(result.lines.find((l) => l.label === "Credits")).toBeTruthy();
    expect(result.lines.find((l) => l.label === "Balance")).toBeTruthy();
    expect(result.lines.find((l) => l.label === "Today")).toBeTruthy();
    expect(result.lines.find((l) => l.label === "Key Limit")).toMatchObject({
      used: 5,
      limit: 20,
    });
  });

  it("throws invalid key only when both endpoints reject auth", async () => {
    const ctx = makePluginTestContext();
    mockEnvKey(ctx, "sk-or-bad");
    ctx.host.http.request.mockReturnValue({ status: 403, bodyText: "" });
    const plugin = await loadPlugin();
    expect(() => plugin.probe(ctx)).toThrow("OpenRouter API key invalid");
  });

  it("still returns key metrics when credits endpoint is forbidden", async () => {
    const ctx = makePluginTestContext();
    mockEnvKey(ctx, "sk-or-test");
    ctx.host.http.request.mockImplementation((req) => {
      if (req.url.includes("/credits")) return { status: 403, bodyText: "" };
      return {
        status: 200,
        bodyText: JSON.stringify({ data: { usage_daily: 0.5, is_free_tier: true } }),
      };
    });
    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);
    expect(result.plan).toBe("Free tier");
    expect(result.lines.find((l) => l.label === "Today")).toBeTruthy();
  });

  it("supports workspace-scoped management keys with 403 credits and paginated /api/v1/keys (#1512)", async () => {
    const ctx = makePluginTestContext();
    mockEnvKey(ctx, "sk-or-mgmt-ws");
    const page1 = Array.from({ length: 100 }, () => ({
      usage_daily: 0.25,
      usage_weekly: 0.5,
      usage_monthly: 1,
    }));
    const page2 = [{ usage_daily: 1.5, usage_weekly: 4, usage_monthly: 12 }];
    ctx.host.http.request.mockImplementation((req) => {
      if (req.url.includes("/api/v1/credits")) return { status: 403, bodyText: "" };
      if (req.url.includes("/api/v1/key?")) return { status: 404, bodyText: "" };
      if (req.url.endsWith("/api/v1/key")) {
        return {
          status: 200,
          bodyText: JSON.stringify({ data: { is_management_key: true, is_free_tier: false } }),
        };
      }
      if (req.url.includes("/api/v1/keys") && req.url.includes("offset=0")) {
        return { status: 200, bodyText: JSON.stringify({ data: page1 }) };
      }
      if (req.url.includes("/api/v1/keys") && req.url.includes("offset=100")) {
        return { status: 200, bodyText: JSON.stringify({ data: page2 }) };
      }
      return { status: 404, bodyText: "" };
    });

    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);
    expect(result.lines.find((l) => l.label === "Credits")).toBeUndefined();
    expect(result.lines.find((l) => l.label === "Balance")).toBeUndefined();
    expect(result.lines.find((l) => l.label === "Today")?.value).toBe("$26.5");
    expect(result.lines.find((l) => l.label === "This Week")?.value).toBe("$54");
    expect(result.lines.find((l) => l.label === "This Month")?.value).toBe("$112");
  });

  it("renders Budget, Free Requests, BYOK spend, and UTC reset windows on standard keys (#1523)", async () => {
    const ctx = makePluginTestContext();
    ctx.nowIso = "2026-10-28T12:00:00.000Z";
    mockEnvKey(ctx, "sk-or-std");
    ctx.host.http.request.mockImplementation((req) => {
      if (req.url.includes("/api/v1/credits")) return { status: 403, bodyText: "" };
      return {
        status: 200,
        bodyText: JSON.stringify({
          data: {
            usage_daily: 1.5,
            byok_usage_daily: 17.38,
            usage_weekly: 4,
            usage_monthly: 12,
            limit: 100,
            limit_remaining: 74.5,
            limit_reset: "monthly",
            is_free_tier: false,
            effective_budget: {
              limit_usd: 50,
              spend_usd: 32.5,
              reset_interval: "weekly",
              resets_at: "2026-11-02T00:00:00.000Z",
            },
            free_model_daily_requests: {
              used: 12,
              limit: 50,
            },
          },
        }),
      };
    });

    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);
    expect(result.lines.find((l) => l.label === "Today")?.value).toBe("$1.5 · $17.38 BYOK");
    expect(result.lines.find((l) => l.label === "Key Limit")).toMatchObject({
      used: 25.5,
      limit: 100,
      resetsAt: "2026-11-01T00:00:00.000Z",
    });
    expect(result.lines.find((l) => l.label === "Budget")).toMatchObject({
      used: 32.5,
      limit: 50,
      resetsAt: "2026-11-02T00:00:00.000Z",
    });
    expect(result.lines.find((l) => l.label === "Free Requests")).toMatchObject({
      used: 12,
      limit: 50,
      resetsAt: "2026-10-29T00:00:00.000Z",
    });
  });

  it("loads /api/v1/activity history for Management keys with model breakdown and hourly cache (#1523)", async () => {
    const ctx = makePluginTestContext();
    ctx.nowIso = "2026-10-28T12:00:00.000Z";
    mockEnvKey(ctx, "sk-or-mgmt-activity");
    let activityCalls = 0;
    ctx.host.http.request.mockImplementation((req) => {
      if (req.url.includes("/api/v1/credits")) return { status: 403, bodyText: "" };
      if (req.url.includes("/api/v1/keys")) {
        return {
          status: 200,
          bodyText: JSON.stringify({
            data: [{ usage_daily: 1, usage_weekly: 5, usage_monthly: 20 }],
          }),
        };
      }
      if (req.url.includes("/api/v1/activity")) {
        activityCalls += 1;
        return {
          status: 200,
          bodyText: JSON.stringify({
            data: [
              {
                date: "2026-10-27 00:00:00",
                model: "anthropic/claude-sonnet-4",
                usage: 3.5,
                byok_usage_inference: 0.5,
                prompt_tokens: 100000,
                completion_tokens: 20000,
                requests: 42,
              },
              {
                date: "2026-10-20",
                model: "openai/gpt-5",
                usage: 1.5,
                prompt_tokens: 50000,
                completion_tokens: 10000,
                requests: 18,
              },
            ],
          }),
        };
      }
      return {
        status: 200,
        bodyText: JSON.stringify({
          data: { is_management_key: true, is_free_tier: false },
        }),
      };
    });

    const plugin = await loadPlugin();
    const first = plugin.probe(ctx);
    expect(activityCalls).toBe(1);
    const yesterday = first.lines.find((l) => l.label === "Yesterday");
    expect(yesterday).toMatchObject({
      type: "text",
      value: "$3.5 · $0.5 BYOK · 120K tokens",
    });
    expect(yesterday.modelBreakdown[0]).toMatchObject({
      model: "anthropic/claude-sonnet-4",
      tokens: 120000,
    });
    const prior30 = first.lines.find((l) => l.label === "Prior 30 Days");
    expect(prior30.value).toBe("$5 · $0.5 BYOK · 180K tokens");
    expect(prior30.modelBreakdown).toHaveLength(2);
    expect(first.lines.find((l) => l.label === "Requests")?.value).toBe("60 (30d)");

    // Second probe 10m later reuses hourly activity cache
    ctx.nowIso = "2026-10-28T12:10:00.000Z";
    plugin.probe(ctx);
    expect(activityCalls).toBe(1);
  });
});
