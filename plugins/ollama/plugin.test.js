import { beforeEach, describe, expect, it, vi } from "vitest"
import { makeCtx } from "../test-helpers.js"

const loadPlugin = async () => {
  await import("./plugin.js")
  return globalThis.__openusage_plugin
}

const SETTINGS_HTML = `
  <main>
    <h1>Cloud Usage <span>Pro</span></h1>
    <section>
      <h2>Session usage</h2>
      <span class="text-sm">0.6% used</span>
      <time data-time="2026-05-16T14:55:00Z">Resets in 55 minutes</time>
    </section>
    <section>
      <h2>Weekly usage</h2>
      <span class="text-sm">17.9% used</span>
      <time data-time="2026-05-17T13:00:00Z">Resets in 1 day</time>
    </section>
  </main>
`

const RELATIVE_HTML = `
  <main>
    <h1>Cloud Usage <span>Max</span></h1>
    <section>
      <h2>Session usage</h2>
      <span>2.5% used</span>
      <p>Resets in 30 minutes</p>
    </section>
    <section>
      <h2>Weekly usage</h2>
      <span>10% used</span>
      <p>Resets in 2 days</p>
    </section>
  </main>
`

const mockEnv = (ctx, values) => {
  ctx.host.env.get.mockImplementation((name) => values[name] || null)
}

const mockSettings = (ctx, html = SETTINGS_HTML) => {
  ctx.host.http.request.mockImplementation((opts) => {
    expect(opts.url).toBe("https://ollama.com/settings")
    expect(opts.headers.Cookie).toBe("__Secure-session=session-value")
    return { status: 200, bodyText: html }
  })
}

describe("ollama plugin", () => {
  beforeEach(() => {
    delete globalThis.__openusage_plugin
    vi.resetModules()
  })

  it("throws when no auth is available", async () => {
    const ctx = makeCtx()
    const plugin = await loadPlugin()

    expect(() => plugin.probe(ctx)).toThrow("Ollama auth missing")
  })

  it("reads settings usage from OLLAMA_SESSION_COOKIE", async () => {
    const ctx = makeCtx()
    mockEnv(ctx, { OLLAMA_SESSION_COOKIE: "session-value" })
    mockSettings(ctx)

    const plugin = await loadPlugin()
    const result = plugin.probe(ctx)

    expect(result.plan).toBe("Pro")
    const session = result.lines.find((line) => line.label === "Session")
    const weekly = result.lines.find((line) => line.label === "Weekly")
    expect(session.used).toBe(0.6)
    expect(session.limit).toBe(100)
    expect(session.resetsAt).toBe("2026-05-16T14:55:00Z")
    expect(weekly.used).toBe(17.9)
    expect(weekly.resetsAt).toBe("2026-05-17T13:00:00Z")
  })

  it("accepts a raw padded session cookie value", async () => {
    const ctx = makeCtx()
    mockEnv(ctx, { OLLAMA_SESSION_COOKIE: "YWdlLWVuY3J5cHRpb24ub3JnL3Yx.test==" })
    ctx.host.http.request.mockImplementation((opts) => {
      expect(opts.headers.Cookie).toBe("__Secure-session=YWdlLWVuY3J5cHRpb24ub3JnL3Yx.test==")
      return { status: 200, bodyText: SETTINGS_HTML }
    })

    const plugin = await loadPlugin()
    const result = plugin.probe(ctx)

    expect(result.lines.find((line) => line.label === "Session").used).toBe(0.6)
  })

  it("accepts a full cookie header from OLLAMA_COOKIE", async () => {
    const ctx = makeCtx()
    mockEnv(ctx, { OLLAMA_COOKIE: "aid=abc; __Secure-session=session-value; other=1" })
    mockSettings(ctx)

    const plugin = await loadPlugin()
    const result = plugin.probe(ctx)

    expect(result.lines.find((line) => line.label === "Session").used).toBe(0.6)
  })

  it("falls back to relative reset text", async () => {
    const ctx = makeCtx()
    ctx.nowIso = "2026-05-16T13:00:00.000Z"
    mockEnv(ctx, { OLLAMA_SESSION_COOKIE: "session-value" })
    mockSettings(ctx, RELATIVE_HTML)

    const plugin = await loadPlugin()
    const result = plugin.probe(ctx)
    const session = result.lines.find((line) => line.label === "Session")
    const weekly = result.lines.find((line) => line.label === "Weekly")

    expect(result.plan).toBe("Max")
    expect(session.resetsAt).toBe("2026-05-16T13:30:00.000Z")
    expect(weekly.resetsAt).toBe("2026-05-18T13:00:00.000Z")
  })

  it("uses settings scrape before future API usage when cookie exists", async () => {
    const ctx = makeCtx()
    mockEnv(ctx, { OLLAMA_API_KEY: "api-key", OLLAMA_SESSION_COOKIE: "session-value" })
    ctx.host.http.request.mockImplementation((opts) => {
      if (opts.url.includes("/api/balance") || opts.url.includes("/api/account/usage")) {
        throw new Error("API should not be fetched when settings auth exists")
      }
      return { status: 200, bodyText: SETTINGS_HTML }
    })

    const plugin = await loadPlugin()
    const result = plugin.probe(ctx)

    expect(result.plan).toBe("Pro")
    expect(result.lines.find((line) => line.label === "Session").used).toBe(0.6)
    expect(result.lines.find((line) => line.label === "Source").value).toBe("Settings page")
  })

  it("falls back to future API usage when no cookie exists", async () => {
    const ctx = makeCtx()
    mockEnv(ctx, { OLLAMA_API_KEY: "api-key" })
    ctx.host.http.request.mockImplementation((opts) => {
      expect(opts.url).toBe("https://ollama.com/api/balance")
      return {
        status: 200,
        bodyText: JSON.stringify({
          plan: "pro",
          session: { used_percent: 3, resets_at: "2026-05-16T15:00:00Z" },
          weekly: { used_percent: 12, resets_at: "2026-05-18T00:00:00Z" },
        }),
      }
    })

    const plugin = await loadPlugin()
    const result = plugin.probe(ctx)

    expect(result.plan).toBe("Pro")
    expect(result.lines.find((line) => line.label === "Session").used).toBe(3)
    expect(result.lines.find((line) => line.label === "Source").value).toBe("Ollama API")
  })

  it("reads /api/balance monthly dollar allowance and purchased credits (#1357)", async () => {
    const ctx = makeCtx()
    mockEnv(ctx, { OLLAMA_API_KEY: "api-key" })
    ctx.host.http.request.mockImplementation((opts) => {
      expect(opts.url).toBe("https://ollama.com/api/balance")
      return {
        status: 200,
        bodyText: JSON.stringify({
          plan: "pro",
          included: {
            balance_usd: 15.6,
            allowance_usd: 20,
            period: {
              from: "2026-07-01T00:00:00Z",
              until: "2026-08-01T00:00:00Z",
            },
          },
          purchased: {
            balance_usd: 12.5,
          },
        }),
      }
    })

    const plugin = await loadPlugin()
    const result = plugin.probe(ctx)

    expect(result.plan).toBe("Pro")
    const monthly = result.lines.find((line) => line.label === "Monthly")
    expect(monthly.used).toBeCloseTo(4.4, 5)
    expect(monthly.limit).toBe(20)
    expect(monthly.format).toEqual({ kind: "dollars" })
    expect(monthly.resetsAt).toBe("2026-08-01T00:00:00Z")
    expect(monthly.periodDurationMs).toBe(31 * 24 * 60 * 60 * 1000)
    const credits = result.lines.find((line) => line.label === "Purchased Credits")
    expect(credits.value).toBe("$12.50 remaining")
  })

  it("reads legacy /api/balance remaining_percent windows (#1357)", async () => {
    const ctx = makeCtx()
    mockEnv(ctx, { OLLAMA_API_KEY: "api-key" })
    ctx.host.http.request.mockImplementation(() => ({
      status: 200,
      bodyText: JSON.stringify({
        plan: "pro",
        included: {
          session: { remaining_percent: 99.4, resets_at: "2026-05-16T15:00:00Z" },
          weekly: { remaining_percent: 82.1, resets_at: "2026-05-18T00:00:00Z" },
        },
      }),
    }))

    const plugin = await loadPlugin()
    const result = plugin.probe(ctx)

    expect(result.lines.find((line) => line.label === "Session").used).toBeCloseTo(0.6, 5)
    expect(result.lines.find((line) => line.label === "Weekly").used).toBeCloseTo(17.9, 5)
  })

  it("uses Firefox cookie when env and keychain are missing", async () => {
    const ctx = makeCtx()
    ctx.host.fs.writeText("~/Library/Application Support/Firefox/Profiles/abc.default-release/cookies.sqlite", "db")
    ctx.host.sqlite.query.mockReturnValue(JSON.stringify([{ value: "session-value" }]))
    mockSettings(ctx)

    const plugin = await loadPlugin()
    const result = plugin.probe(ctx)

    expect(result.lines.find((line) => line.label === "Session").used).toBe(0.6)
    expect(ctx.host.sqlite.query).toHaveBeenCalledWith(
      "~/Library/Application Support/Firefox/Profiles/abc.default-release/cookies.sqlite",
      expect.stringContaining("__Secure-session")
    )
  })

  it("throws session expired on redirect", async () => {
    const ctx = makeCtx()
    mockEnv(ctx, { OLLAMA_SESSION_COOKIE: "session-value" })
    ctx.host.http.request.mockReturnValue({ status: 302, bodyText: "" })

    const plugin = await loadPlugin()
    expect(() => plugin.probe(ctx)).toThrow("Ollama session expired")
  })

  it("accepts free-plan accounts with zero allowance and reads plan + 30d usage (#1689, #1520)", async () => {
    const ctx = makeCtx()
    ctx.nowIso = "2026-10-30T15:30:00.000Z"
    mockEnv(ctx, { OLLAMA_API_KEY: "free-key" })
    ctx.host.http.request.mockImplementation((opts) => {
      if (opts.url.includes("/api/balance")) {
        return {
          status: 200,
          bodyText: JSON.stringify({
            included: {
              balance_usd: 0,
              allowance_usd: 0,
              period: { from: "2026-10-14T00:00:00Z", until: "2026-11-14T00:00:00Z" },
            },
            purchased: { balance_usd: 0 },
          }),
        }
      }
      if (opts.url.includes("/api/me")) {
        return {
          status: 200,
          bodyText: JSON.stringify({ ID: "u1", Email: "free@example.com", Plan: "free" }),
        }
      }
      if (opts.url.includes("/api/usage")) {
        return {
          status: 200,
          bodyText: JSON.stringify({
            range: "30d",
            granularity: "day",
            group_by: "model",
            buckets: [
              {
                from: "2026-10-29T00:00:00Z",
                until: "2026-10-30T00:00:00Z",
                request_count: 3,
                usage_usd: 0.45,
                input_tokens: 1000,
                output_tokens: 500,
                groups: [
                  {
                    model: "qwen3:32b",
                    request_count: 3,
                    usage_usd: 0.45,
                    input_tokens: 1000,
                    output_tokens: 500,
                  },
                ],
              },
              {
                from: "2026-10-30T00:00:00Z",
                until: "2026-10-30T15:30:00Z",
                request_count: 2,
                usage_usd: 0.15,
                input_tokens: 400,
                output_tokens: 100,
                groups: [
                  {
                    model: "llama3.3:70b",
                    request_count: 2,
                    usage_usd: 0.15,
                    input_tokens: 400,
                    output_tokens: 100,
                  },
                ],
              },
            ],
          }),
        }
      }
      return { status: 404, bodyText: "" }
    })

    const plugin = await loadPlugin()
    const result = plugin.probe(ctx)
    expect(result.plan).toBe("Free")
    expect(result.lines.find((l) => l.label === "Monthly")).toBeUndefined()
    expect(result.lines.find((l) => l.label === "Purchased Credits")).toMatchObject({
      value: "$0.00 remaining",
    })
    expect(result.lines.find((l) => l.label === "Today")).toMatchObject({
      value: "$0.15 · 500 tokens",
      modelBreakdown: [{ model: "llama3.3:70b", tokens: 500, costUsd: 0.15, percent: 100 }],
    })
    expect(result.lines.find((l) => l.label === "Yesterday")).toMatchObject({
      value: "$0.45 · 1.5K tokens",
    })
    expect(result.lines.find((l) => l.label === "Last 30 Days")).toMatchObject({
      value: "$0.60 · 2K tokens",
    })
    expect(result.lines.find((l) => l.label === "Requests")).toMatchObject({
      value: "5 in 30 days",
    })
  })

  it("still rejects balance bodies without an included object (#1689)", async () => {
    const ctx = makeCtx()
    mockEnv(ctx, { OLLAMA_API_KEY: "api-key" })
    ctx.host.http.request.mockReturnValue({
      status: 200,
      bodyText: JSON.stringify({ purchased: { balance_usd: 0 } }),
    })

    const plugin = await loadPlugin()
    expect(() => plugin.probe(ctx)).toThrow("Ollama auth missing")
  })
})
