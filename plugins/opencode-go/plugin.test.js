import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeCtx } from "../test-helpers.js";

const AUTH_PATH = "~/.local/share/opencode/auth.json";

const loadPlugin = async () => {
  await import("./plugin.js");
  return globalThis.__openusage_plugin;
};

function setAuth(ctx, value = "go-key") {
  ctx.host.fs.writeText(
    AUTH_PATH,
    JSON.stringify({
      "opencode-go": { type: "api-key", key: value },
    }),
  );
}

function setHistoryQuery(ctx, rows, options = {}) {
  const list = Array.isArray(rows) ? rows : [];
  ctx.host.sqlite.query.mockImplementation((dbPath, sql) => {
    expect(dbPath).toBe("~/.local/share/opencode/opencode.db");

    if (String(sql).includes("SELECT 1 AS present")) {
      if (options.assertFilters !== false) {
        expect(String(sql)).toContain(
          "json_extract(data, '$.providerID') = 'opencode-go'",
        );
        expect(String(sql)).toContain(
          "json_extract(data, '$.role') = 'assistant'",
        );
        expect(String(sql)).toContain(
          "json_type(data, '$.cost') IN ('integer', 'real')",
        );
      }
      return JSON.stringify(list.length > 0 ? [{ present: 1 }] : []);
    }

    if (options.assertFilters !== false) {
      expect(String(sql)).toContain(
        "json_extract(data, '$.providerID') = 'opencode-go'",
      );
      expect(String(sql)).toContain(
        "json_extract(data, '$.role') = 'assistant'",
      );
      expect(String(sql)).toContain(
        "json_type(data, '$.cost') IN ('integer', 'real')",
      );
      expect(String(sql)).toContain(
        "COALESCE(json_extract(data, '$.time.created'), time_created)",
      );
    }

    return JSON.stringify(list);
  });
}

function setUsageApi(ctx, { status = 200, headers = {}, body } = {}) {
  ctx.host.http.request.mockImplementation((opts) => {
    expect(opts.method).toBe("GET");
    expect(opts.url).toBe("https://opencode.ai/zen/go/v1/usage");
    expect(opts.headers.Authorization).toBe("Bearer go-key");
    return {
      status,
      headers,
      bodyText: typeof body === "string" ? body : JSON.stringify(body),
    };
  });
}

const API_USAGE = {
  usage: {
    rolling: { percent: 12.5, resetsAt: "2026-03-06T17:00:00.000Z" },
    weekly: { percent: 40, resetsAt: "2026-03-09T00:00:00.000Z" },
    monthly: { percent: 8, resetsAt: "2026-04-01T00:00:00.000Z" },
  },
};

describe("opencode-go plugin", () => {
  beforeEach(() => {
    delete globalThis.__openusage_plugin;
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("ships plugin metadata with links and expected line layout", () => {
    const manifest = JSON.parse(
      readFileSync("plugins/opencode-go/plugin.json", "utf8"),
    );

    expect(manifest.id).toBe("opencode-go");
    expect(manifest.name).toBe("OpenCode Go");
    expect(manifest.brandColor).toBe("#000000");
    expect(manifest.links).toEqual([
      { label: "Console", url: "https://opencode.ai/auth" },
      { label: "Docs", url: "https://opencode.ai/docs/go/" },
    ]);
    expect(manifest.lines).toEqual([
      { type: "progress", label: "Session", scope: "overview", primaryOrder: 1 },
      { type: "progress", label: "Weekly", scope: "overview" },
      { type: "progress", label: "Monthly", scope: "detail" },
    ]);
  });

  it("throws when neither auth nor local history is present", async () => {
    const ctx = makeCtx();
    setHistoryQuery(ctx, []);

    const plugin = await loadPlugin();
    expect(() => plugin.probe(ctx)).toThrow(
      "OpenCode Go not detected. Log in with OpenCode Go or use it locally first.",
    );
  });

  it("enables with auth only and uses the official usage API", async () => {
    const ctx = makeCtx();
    setAuth(ctx);
    setUsageApi(ctx, { body: API_USAGE });

    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);

    expect(result.plan).toBe("Go");
    expect(result.lines.map((line) => line.label)).toEqual([
      "Session",
      "Weekly",
      "Monthly",
    ]);
    expect(result.lines[0].used).toBe(12.5);
    expect(result.lines[1].used).toBe(40);
    expect(result.lines[2].used).toBe(8);
    expect(result.lines[0].resetsAt).toBe("2026-03-06T17:00:00.000Z");
    expect(ctx.host.sqlite.query).not.toHaveBeenCalled();
  });

  it("enables with history only when auth is absent", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-06T12:00:00.000Z"));

    const ctx = makeCtx();
    setHistoryQuery(ctx, [
      { createdMs: Date.parse("2026-03-06T11:00:00.000Z"), cost: 3 },
    ]);

    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);

    expect(result.plan).toBe("Go");
    expect(result.lines[0].used).toBe(25);
  });

  it("uses row timestamp fallback when JSON timestamp is missing", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-06T12:00:00.000Z"));

    const ctx = makeCtx();
    setHistoryQuery(ctx, [
      { createdMs: Date.parse("2026-03-06T09:30:00.000Z"), cost: 1.2 },
    ]);

    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);

    expect(result.lines[0].used).toBe(10);
    expect(result.lines[0].resetsAt).toBe("2026-03-06T14:30:00.000Z");
  });

  it("counts only the rolling 5h window", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-06T12:00:00.000Z"));

    const ctx = makeCtx();
    setHistoryQuery(ctx, [
      { createdMs: Date.parse("2026-03-06T06:30:00.000Z"), cost: 9 },
      { createdMs: Date.parse("2026-03-06T08:00:00.000Z"), cost: 2.4 },
      { createdMs: Date.parse("2026-03-06T10:00:00.000Z"), cost: 1.2 },
    ]);

    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);

    expect(result.lines[0].used).toBe(30);
    expect(result.lines[0].resetsAt).toBe("2026-03-06T13:00:00.000Z");
  });

  it("uses UTC Monday boundaries for weekly aggregation", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-06T12:00:00.000Z"));

    const ctx = makeCtx();
    setHistoryQuery(ctx, [
      { createdMs: Date.parse("2026-03-01T23:59:59.000Z"), cost: 10 },
      { createdMs: Date.parse("2026-03-02T00:00:00.000Z"), cost: 6 },
      { createdMs: Date.parse("2026-03-05T09:00:00.000Z"), cost: 3 },
    ]);

    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);
    const weeklyLine = result.lines.find((line) => line.label === "Weekly");

    expect(weeklyLine.used).toBe(30);
    expect(weeklyLine.resetsAt).toBe("2026-03-09T00:00:00.000Z");
  });

  it("uses the earliest local usage timestamp as the monthly anchor", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-06T12:00:00.000Z"));

    const ctx = makeCtx();
    setHistoryQuery(ctx, [
      { createdMs: Date.parse("2026-02-25T07:53:16.000Z"), cost: 2.181 },
      { createdMs: Date.parse("2026-03-01T00:00:00.000Z"), cost: 0.2 },
      { createdMs: Date.parse("2026-03-04T12:00:00.000Z"), cost: 0.2904 },
    ]);

    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);
    const monthlyLine = result.lines.find((line) => line.label === "Monthly");

    expect(monthlyLine.used).toBe(4.5);
    expect(monthlyLine.resetsAt).toBe("2026-03-25T07:53:16.000Z");
    expect(monthlyLine.periodDurationMs).toBe(28 * 24 * 60 * 60 * 1000);
  });

  it("clamps percentages at 100", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-06T12:00:00.000Z"));

    const ctx = makeCtx();
    setHistoryQuery(ctx, [
      { createdMs: Date.parse("2026-03-06T11:00:00.000Z"), cost: 40 },
    ]);

    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);

    expect(result.lines[0].used).toBe(100);
  });

  it("throws when the Go key is rejected", async () => {
    const ctx = makeCtx();
    setAuth(ctx);
    setUsageApi(ctx, { status: 401, body: { error: { type: "AuthError" } } });

    const plugin = await loadPlugin();
    expect(() => plugin.probe(ctx)).toThrow(
      "OpenCode Go key was rejected. Log into OpenCode Go again.",
    );
  });

  it("throws when the key has no Go subscription", async () => {
    const ctx = makeCtx();
    setAuth(ctx);
    setUsageApi(ctx, { status: 403, body: { error: { type: "EntitlementError" } } });

    const plugin = await loadPlugin();
    expect(() => plugin.probe(ctx)).toThrow("No OpenCode Go subscription on this key.");
  });

  it("drops untouched 5h placeholder reset on Session while keeping sub-1% active reset (#1340)", async () => {
    const serverDateMs = Date.parse("2026-07-12T12:00:00.000Z");
    const placeholderIso = new Date(serverDateMs + 5 * 3600 * 1000 + 800).toISOString();
    const ctx = makeCtx();
    setAuth(ctx);
    setUsageApi(ctx, {
      headers: { date: "Sun, 12 Jul 2026 12:00:00 GMT" },
      body: {
        usage: {
          rolling: { percent: 0, resetsAt: placeholderIso },
          weekly: { percent: 0, resetsAt: new Date(serverDateMs + 7 * 86400 * 1000).toISOString() },
          monthly: { percent: 0, resetsAt: new Date(serverDateMs + 30 * 86400 * 1000).toISOString() },
        },
      },
    });

    const plugin = await loadPlugin();
    const untouched = plugin.probe(ctx);
    expect(untouched.lines[0].used).toBe(0);
    expect(untouched.lines[0].resetsAt).toBeUndefined();
    expect(untouched.lines[0].sessionStartSignal).toBe("missingResetDate");
    expect(untouched.lines[1].resetsAt).toBeTruthy();
    expect(untouched.lines[2].resetsAt).toBeTruthy();

    const activeResetIso = new Date(serverDateMs + (5 * 3600 - 30) * 1000).toISOString();
    setUsageApi(ctx, {
      headers: { date: "Sun, 12 Jul 2026 12:00:00 GMT" },
      body: {
        usage: {
          rolling: { percent: 0, resetsAt: activeResetIso },
          weekly: { percent: 1, resetsAt: "2026-07-13T00:00:00.000Z" },
          monthly: { percent: 0, resetsAt: "2026-08-04T11:18:32.000Z" },
        },
      },
    });
    const active = plugin.probe(ctx);
    expect(active.lines[0].used).toBe(0);
    expect(active.lines[0].resetsAt).toBe(activeResetIso);
    expect(active.lines[0].sessionStartSignal).toBe("missingResetDate");
  });

  it("falls back to auth.json when credential table exists before legacy migration (#1358)", async () => {
    const ctx = makeCtx();
    ctx.host.fs.writeText("~/.local/share/opencode/opencode.db", "db");
    setAuth(ctx, "go-key");
    ctx.host.sqlite.query.mockImplementation((_dbPath, sql) => {
      if (String(sql).includes("FROM migration")) return JSON.stringify([]);
      if (String(sql).includes("FROM credential")) return JSON.stringify([]);
      return JSON.stringify([]);
    });
    setUsageApi(ctx, { body: API_USAGE });

    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);
    expect(result.plan).toBe("Go");
    expect(result.lines[0].used).toBe(12.5);
  });

  it("treats empty credential table as authoritative after legacy import migration (#1358)", async () => {
    const ctx = makeCtx();
    ctx.host.fs.writeText("~/.local/share/opencode/opencode.db", "db");
    setAuth(ctx, "stale-go-key");
    ctx.host.sqlite.query.mockImplementation((_dbPath, sql) => {
      if (String(sql).includes("FROM migration")) return JSON.stringify([{ present: 1 }]);
      if (String(sql).includes("FROM credential")) return JSON.stringify([]);
      return JSON.stringify([]);
    });

    const plugin = await loadPlugin();
    expect(() => plugin.probe(ctx)).toThrow(
      "OpenCode Go not detected. Log in with OpenCode Go or use it locally first.",
    );
  });

  it("resolves real plan (Go / Go Plus / Go Teams) for Console OAuth tokens with org header (#1650)", async () => {
    const ctx = makeCtx();
    ctx.host.fs.writeText(
      AUTH_PATH,
      JSON.stringify({
        opencode: { type: "oauth", access: "console-token", orgId: "org_123" },
      }),
    );
    let statusCalls = 0;
    ctx.host.http.request.mockImplementation((opts) => {
      if (opts.url === "https://opencode.ai/zen/go/v1/usage") {
        expect(opts.headers.Authorization).toBe("Bearer console-token");
        expect(opts.headers["x-opencode-org-id"]).toBe("org_123");
        return { status: 200, headers: {}, bodyText: JSON.stringify(API_USAGE) };
      }
      if (opts.url === "https://opencode.ai/console/api/go/status") {
        statusCalls += 1;
        expect(opts.headers.Authorization).toBe("Bearer console-token");
        expect(opts.headers["x-org-id"]).toBe("org_123");
        return { status: 200, headers: {}, bodyText: JSON.stringify({ product: "go-plus" }) };
      }
      throw new Error("unexpected url: " + opts.url);
    });

    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);
    expect(result.plan).toBe("Go Plus");
    expect(result.lines[0].used).toBe(12.5);
    expect(statusCalls).toBe(1);
  });

  it("supports OPENCODE_API_KEY env var fallback alongside Console sign-in (#1780)", async () => {
    const ctx = makeCtx();
    ctx.host.env.get.mockImplementation((k) => (k === "OPENCODE_API_KEY" ? "env-go-key" : null));
    ctx.host.http.request.mockImplementation((opts) => {
      expect(opts.url).toBe("https://opencode.ai/zen/go/v1/usage");
      expect(opts.headers.Authorization).toBe("Bearer env-go-key");
      return { status: 200, headers: {}, bodyText: JSON.stringify(API_USAGE) };
    });

    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);
    expect(result.plan).toBe("Go");
    expect(result.lines[0].used).toBe(12.5);
  });

  it("still falls back to OPENCODE_API_KEY when legacy import migration exists with empty DB", async () => {
    const ctx = makeCtx();
    ctx.host.fs.writeText("~/.local/share/opencode/opencode.db", "db");
    setAuth(ctx, "stale-auth-key");
    ctx.host.sqlite.query.mockImplementation((_dbPath, sql) => {
      if (String(sql).includes("FROM migration")) return JSON.stringify([{ present: 1 }]);
      if (String(sql).includes("FROM credential")) return JSON.stringify([]);
      return JSON.stringify([]);
    });
    ctx.host.env.get.mockImplementation((k) => (k === "OPENCODE_API_KEY" ? "env-after-migration" : null));
    ctx.host.http.request.mockImplementation((opts) => {
      expect(opts.headers.Authorization).toBe("Bearer env-after-migration");
      return { status: 200, headers: {}, bodyText: JSON.stringify(API_USAGE) };
    });

    const plugin = await loadPlugin();
    const result = plugin.probe(ctx);
    expect(result.plan).toBe("Go");
    expect(result.lines[0].used).toBe(12.5);
  });
});
