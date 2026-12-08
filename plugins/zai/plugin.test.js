import { beforeEach, describe, expect, it, vi } from "vitest"
import { makeCtx } from "../test-helpers.js"

const loadPlugin = async () => {
  await import("./plugin.js")
  return globalThis.__openusage_plugin
}

const mockEnvWithKey = (ctx, key, varName = "ZAI_API_KEY") => {
  ctx.host.env.get.mockImplementation((name) => (name === varName ? key : null))
}

const QUOTA_RESPONSE = {
  code: 200,
  data: {
    limits: [
      {
        type: "TOKENS_LIMIT",
        usage: 800000000,
        currentValue: 1900000,
        percentage: 10,
        nextResetTime: 1738368000000,
        unit: 3,
        number: 5,
      },
      {
        type: "TIME_LIMIT",
        usage: 4000,
        currentValue: 1095,
        percentage: 27,
        remaining: 2905,
        usageDetails: [
          { modelCode: "search-prime", usage: 951 },
          { modelCode: "web-reader", usage: 211 },
          { modelCode: "zread", usage: 0 },
        ],
        unit: 5,
        number: 1,
      },
    ],
  },
}

const QUOTA_RESPONSE_WITH_WEEKLY = {
  code: 200,
  data: {
    limits: [
      {
        type: "TOKENS_LIMIT",
        usage: 800000000,
        currentValue: 1900000,
        percentage: 10,
        nextResetTime: 1738368000000,
        unit: 3,
        number: 5,
      },
      {
        type: "TOKENS_LIMIT",
        usage: 1600000000,
        currentValue: 4800000,
        percentage: 10,
        nextResetTime: 1738972800000,
        unit: 6,
        number: 7,
      },
      {
        type: "TIME_LIMIT",
        usage: 4000,
        currentValue: 1095,
        percentage: 27,
        remaining: 2905,
        usageDetails: [
          { modelCode: "search-prime", usage: 951 },
          { modelCode: "web-reader", usage: 211 },
          { modelCode: "zread", usage: 0 },
        ],
        unit: 5,
        number: 1,
      },
    ],
  },
}

const QUOTA_RESPONSE_NO_TIME_LIMIT = {
  code: 200,
  data: {
    limits: [
      {
        type: "TOKENS_LIMIT",
        usage: 800000000,
        currentValue: 1900000,
        percentage: 10,
        nextResetTime: 1738368000000,
        unit: 3,
        number: 5,
      },
    ],
  },
}

const QUOTA_RESPONSE_CREDIT_LIMIT = {
  code: 200,
  data: {
    level: "lite",
    limits: [
      {
        type: "CREDIT_LIMIT",
        unit: 3,
        number: 5,
        usage: 2000,
        currentValue: 8,
        remaining: 1991,
        percentage: 1,
        nextResetTime: 1790069319040,
      },
      {
        type: "CREDIT_LIMIT",
        unit: 6,
        number: 1,
        usage: 10000,
        currentValue: 7031,
        remaining: 2968,
        percentage: 70,
        nextResetTime: 1790234556979,
      },
    ],
  },
}

const SUBSCRIPTION_RESPONSE = {
  data: [{ productName: "GLM Coding Max", nextRenewTime: "2026-03-12" }],
}

const mockHttp = (ctx) => {
  ctx.host.http.request.mockImplementation((opts) => {
    if (opts.url.includes("subscription")) {
      return { status: 200, bodyText: JSON.stringify(SUBSCRIPTION_RESPONSE) }
    }
    return { status: 200, bodyText: JSON.stringify(QUOTA_RESPONSE) }
  })
}

describe("zai plugin", () => {
  beforeEach(() => {
    delete globalThis.__openusage_plugin
    vi.resetModules()
  })

  it("throws when no env vars set", async () => {
    const ctx = makeCtx()
    const plugin = await loadPlugin()
    expect(() => plugin.probe(ctx)).toThrow("No ZAI_API_KEY found. Set up environment variable first.")
  })

  it("uses ZAI_API_KEY when set", async () => {
    const ctx = makeCtx()
    mockEnvWithKey(ctx, "test-key")
    mockHttp(ctx)

    const plugin = await loadPlugin()
    const result = plugin.probe(ctx)
    expect(result.lines.find((l) => l.label === "Session")).toBeTruthy()
  })

  it("falls back to GLM_API_KEY when ZAI_API_KEY is missing", async () => {
    const ctx = makeCtx()
    mockEnvWithKey(ctx, "glm-key", "GLM_API_KEY")
    mockHttp(ctx)

    const plugin = await loadPlugin()
    const result = plugin.probe(ctx)
    expect(result.lines.find((l) => l.label === "Session")).toBeTruthy()
  })

  it("prefers ZAI_API_KEY over GLM_API_KEY", async () => {
    const ctx = makeCtx()
    ctx.host.env.get.mockImplementation((name) => {
      if (name === "ZAI_API_KEY") return "zai-key"
      if (name === "GLM_API_KEY") return "glm-key"
      return null
    })
    mockHttp(ctx)

    const plugin = await loadPlugin()
    const result = plugin.probe(ctx)
    expect(result.lines.find((l) => l.label === "Session")).toBeTruthy()
    const authHeader = ctx.host.http.request.mock.calls[0][0].headers.Authorization
    expect(authHeader).toBe("Bearer zai-key")
  })

  it("renders session usage as percent from quota response", async () => {
    const ctx = makeCtx()
    mockEnvWithKey(ctx, "test-key")
    mockHttp(ctx)

    const plugin = await loadPlugin()
    const result = plugin.probe(ctx)
    const line = result.lines.find((l) => l.label === "Session")
    expect(line).toBeTruthy()
    expect(line.type).toBe("progress")
    expect(line.used).toBe(10)
    expect(line.limit).toBe(100)
    expect(line.format).toEqual({ kind: "percent" })
    expect(line.periodDurationMs).toBe(5 * 60 * 60 * 1000)
  })

  it("extracts plan name from subscription response", async () => {
    const ctx = makeCtx()
    mockEnvWithKey(ctx, "test-key")
    mockHttp(ctx)

    const plugin = await loadPlugin()
    const result = plugin.probe(ctx)
    expect(result.plan).toBe("GLM Coding Max")
  })

  it("handles subscription fetch failure gracefully", async () => {
    const ctx = makeCtx()
    mockEnvWithKey(ctx, "test-key")
    ctx.host.http.request.mockImplementation((opts) => {
      if (opts.url.includes("subscription")) {
        return { status: 500, bodyText: "" }
      }
      return { status: 200, bodyText: JSON.stringify(QUOTA_RESPONSE) }
    })

    const plugin = await loadPlugin()
    const result = plugin.probe(ctx)
    expect(result.plan).toBeNull()
    expect(result.lines.find((l) => l.label === "Session")).toBeTruthy()
  })

  it("throws on 401 from quota endpoint", async () => {
    const ctx = makeCtx()
    mockEnvWithKey(ctx, "test-key")
    ctx.host.http.request.mockImplementation((opts) => {
      if (opts.url.includes("subscription")) {
        return { status: 200, bodyText: JSON.stringify(SUBSCRIPTION_RESPONSE) }
      }
      return { status: 401, bodyText: "" }
    })

    const plugin = await loadPlugin()
    expect(() => plugin.probe(ctx)).toThrow("API key invalid")
  })

  it("throws on HTTP 500 from quota endpoint", async () => {
    const ctx = makeCtx()
    mockEnvWithKey(ctx, "test-key")
    ctx.host.http.request.mockImplementation((opts) => {
      if (opts.url.includes("subscription")) {
        return { status: 200, bodyText: JSON.stringify(SUBSCRIPTION_RESPONSE) }
      }
      return { status: 500, bodyText: "" }
    })

    const plugin = await loadPlugin()
    expect(() => plugin.probe(ctx)).toThrow("HTTP 500")
  })

  it("throws on network exception", async () => {
    const ctx = makeCtx()
    mockEnvWithKey(ctx, "test-key")
    ctx.host.http.request.mockImplementation((opts) => {
      if (opts.url.includes("subscription")) {
        return { status: 200, bodyText: JSON.stringify(SUBSCRIPTION_RESPONSE) }
      }
      throw new Error("ECONNREFUSED")
    })

    const plugin = await loadPlugin()
    expect(() => plugin.probe(ctx)).toThrow("Usage request failed. Check your connection.")
  })

  it("throws on invalid JSON from quota endpoint", async () => {
    const ctx = makeCtx()
    mockEnvWithKey(ctx, "test-key")
    ctx.host.http.request.mockImplementation((opts) => {
      if (opts.url.includes("subscription")) {
        return { status: 200, bodyText: JSON.stringify(SUBSCRIPTION_RESPONSE) }
      }
      return { status: 200, bodyText: "not-json" }
    })

    const plugin = await loadPlugin()
    expect(() => plugin.probe(ctx)).toThrow("Usage response invalid")
  })

  it("shows badge when limits array is empty", async () => {
    const ctx = makeCtx()
    mockEnvWithKey(ctx, "test-key")
    ctx.host.http.request.mockImplementation((opts) => {
      if (opts.url.includes("subscription")) {
        return { status: 200, bodyText: JSON.stringify(SUBSCRIPTION_RESPONSE) }
      }
      return { status: 200, bodyText: JSON.stringify({ data: { limits: [] } }) }
    })

    const plugin = await loadPlugin()
    const result = plugin.probe(ctx)
    expect(result.lines[0].text).toBe("No usage data")
  })

  it("passes resetsAt from nextResetTime (epoch ms to ISO)", async () => {
    const ctx = makeCtx()
    mockEnvWithKey(ctx, "test-key")
    mockHttp(ctx)

    const plugin = await loadPlugin()
    const result = plugin.probe(ctx)
    const line = result.lines.find((l) => l.label === "Session")
    expect(line.resetsAt).toBe(new Date(1738368000000).toISOString())
  })

  it("renders Web Searches line with count format and 1st-of-month reset", async () => {
    const ctx = makeCtx()
    mockEnvWithKey(ctx, "test-key")
    mockHttp(ctx)

    const plugin = await loadPlugin()
    const result = plugin.probe(ctx)
    const line = result.lines.find((l) => l.label === "Web Searches")
    expect(line).toBeTruthy()
    expect(line.type).toBe("progress")
    expect(line.used).toBe(1095)
    expect(line.limit).toBe(4000)
    expect(line.format).toEqual({ kind: "count", suffix: "/ 4000" })
    expect(line.periodDurationMs).toBe(30 * 24 * 60 * 60 * 1000)
    const now = new Date()
    const expected1st = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1))
    expect(line.resetsAt).toBe(expected1st.toISOString())
  })

  it("skips Web Searches when TIME_LIMIT is absent", async () => {
    const ctx = makeCtx()
    mockEnvWithKey(ctx, "test-key")
    ctx.host.http.request.mockImplementation((opts) => {
      if (opts.url.includes("subscription")) {
        return { status: 200, bodyText: JSON.stringify(SUBSCRIPTION_RESPONSE) }
      }
      return { status: 200, bodyText: JSON.stringify(QUOTA_RESPONSE_NO_TIME_LIMIT) }
    })

    const plugin = await loadPlugin()
    const result = plugin.probe(ctx)
    expect(result.lines.find((l) => l.label === "Web Searches")).toBeUndefined()
    expect(result.lines.find((l) => l.label === "Session")).toBeTruthy()
  })

  it("Web Searches still has resetsAt (1st of month) even when subscription fails", async () => {
    const ctx = makeCtx()
    mockEnvWithKey(ctx, "test-key")
    ctx.host.http.request.mockImplementation((opts) => {
      if (opts.url.includes("subscription")) {
        return { status: 500, bodyText: "" }
      }
      return { status: 200, bodyText: JSON.stringify(QUOTA_RESPONSE) }
    })

    const plugin = await loadPlugin()
    const result = plugin.probe(ctx)
    const line = result.lines.find((l) => l.label === "Web Searches")
    expect(line).toBeTruthy()
    const now = new Date()
    const expected1st = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1))
    expect(line.resetsAt).toBe(expected1st.toISOString())
  })

  it("handles missing nextResetTime gracefully", async () => {
    const ctx = makeCtx()
    mockEnvWithKey(ctx, "test-key")
    const quotaNoReset = {
      data: {
        limits: [
          { type: "TOKENS_LIMIT", percentage: 10 },
        ],
      },
    }
    ctx.host.http.request.mockImplementation((opts) => {
      if (opts.url.includes("subscription")) {
        return { status: 200, bodyText: JSON.stringify(SUBSCRIPTION_RESPONSE) }
      }
      return { status: 200, bodyText: JSON.stringify(quotaNoReset) }
    })

    const plugin = await loadPlugin()
    const result = plugin.probe(ctx)
    const line = result.lines.find((l) => l.label === "Session")
    expect(line).toBeTruthy()
    expect(line.resetsAt).toBeUndefined()
  })

  it("handles invalid subscription JSON without failing quota rendering", async () => {
    const ctx = makeCtx()
    mockEnvWithKey(ctx, "test-key")
    ctx.host.http.request.mockImplementation((opts) => {
      if (opts.url.includes("subscription")) {
        return { status: 200, bodyText: "not-json" }
      }
      return { status: 200, bodyText: JSON.stringify(QUOTA_RESPONSE) }
    })

    const plugin = await loadPlugin()
    const result = plugin.probe(ctx)
    expect(result.plan).toBeNull()
    expect(result.lines.find((l) => l.label === "Session")).toBeTruthy()
  })

  it("handles subscription payload with empty list", async () => {
    const ctx = makeCtx()
    mockEnvWithKey(ctx, "test-key")
    ctx.host.http.request.mockImplementation((opts) => {
      if (opts.url.includes("subscription")) {
        return { status: 200, bodyText: JSON.stringify({ data: [] }) }
      }
      return { status: 200, bodyText: JSON.stringify(QUOTA_RESPONSE) }
    })

    const plugin = await loadPlugin()
    const result = plugin.probe(ctx)
    expect(result.plan).toBeNull()
    expect(result.lines.find((l) => l.label === "Session")).toBeTruthy()
  })

  it("supports quota payloads where limits are top-level and numeric strings are accepted", async () => {
    const ctx = makeCtx()
    mockEnvWithKey(ctx, "test-key")
    ctx.host.http.request.mockImplementation((opts) => {
      if (opts.url.includes("subscription")) {
        return { status: 200, bodyText: JSON.stringify(SUBSCRIPTION_RESPONSE) }
      }
      return {
        status: 200,
        bodyText: JSON.stringify([
          { type: "TOKENS_LIMIT", percentage: "10", nextResetTime: 1738368000000, unit: 3 },
          { type: "TIME_LIMIT", currentValue: "1095", usage: "4000" },
        ]),
      }
    })

    const plugin = await loadPlugin()
    const result = plugin.probe(ctx)
    const session = result.lines.find((l) => l.label === "Session")
    const web = result.lines.find((l) => l.label === "Web Searches")
    expect(session.used).toBe(10)
    expect(web.used).toBe(1095)
    expect(web.limit).toBe(4000)
  })

  it("rejects malformed quota values instead of coercing to zero", async () => {
    const cases = [
      { data: { limits: [{ type: "TOKENS_LIMIT", unit: 3, number: 5 }] } },
      { data: { limits: [{ type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: true }] } },
      { data: { limits: [{ type: "TIME_LIMIT", usage: 1000 }] } },
      { data: { limits: [{ type: "TIME_LIMIT", currentValue: 10 }] } },
      { data: { limits: [{ type: "TIME_LIMIT", currentValue: -1, usage: 1000 }] } },
    ]

    for (const body of cases) {
      const ctx = makeCtx()
      mockEnvWithKey(ctx, "test-key")
      ctx.host.http.request.mockImplementation((opts) => {
        if (opts.url.includes("subscription")) {
          return { status: 200, bodyText: JSON.stringify(SUBSCRIPTION_RESPONSE) }
        }
        return { status: 200, bodyText: JSON.stringify(body) }
      })
      const plugin = await loadPlugin()
      expect(() => plugin.probe(ctx)).toThrow("Usage response invalid")
    }
  })

  it("rejects malformed quota envelopes but allows explicit empty limits", async () => {
    for (const body of [{ data: [] }, { data: {} }, { data: { limits: {} } }]) {
      const ctx = makeCtx()
      mockEnvWithKey(ctx, "test-key")
      ctx.host.http.request.mockImplementation((opts) => {
        if (opts.url.includes("subscription")) {
          return { status: 200, bodyText: JSON.stringify(SUBSCRIPTION_RESPONSE) }
        }
        return { status: 200, bodyText: JSON.stringify(body) }
      })
      const plugin = await loadPlugin()
      expect(() => plugin.probe(ctx)).toThrow("Usage response invalid")
    }

    const ctx = makeCtx()
    mockEnvWithKey(ctx, "test-key")
    ctx.host.http.request.mockImplementation((opts) => {
      if (opts.url.includes("subscription")) {
        return { status: 200, bodyText: JSON.stringify(SUBSCRIPTION_RESPONSE) }
      }
      return { status: 200, bodyText: JSON.stringify({ data: { limits: [] } }) }
    })
    const plugin = await loadPlugin()
    const result = plugin.probe(ctx)
    expect(result.lines[0].text).toBe("No usage data")
  })

  it("shows no-usage badge when token limit entry is missing", async () => {
    const ctx = makeCtx()
    mockEnvWithKey(ctx, "test-key")
    ctx.host.http.request.mockImplementation((opts) => {
      if (opts.url.includes("subscription")) {
        return { status: 200, bodyText: JSON.stringify(SUBSCRIPTION_RESPONSE) }
      }
      return {
        status: 200,
        bodyText: JSON.stringify({
          data: { limits: [{ type: "FUTURE_LIMIT" }, { type: "TOKENS_LIMIT", unit: 99, number: 1, percentage: 70 }] },
        }),
      }
    })

    const plugin = await loadPlugin()
    const result = plugin.probe(ctx)
    expect(result.lines).toHaveLength(1)
    expect(result.lines[0].text).toBe("No usage data")
  })

  it("renders Weekly line with percent format and 7-day reset", async () => {
    const ctx = makeCtx()
    mockEnvWithKey(ctx, "test-key")
    ctx.host.http.request.mockImplementation((opts) => {
      if (opts.url.includes("subscription")) {
        return { status: 200, bodyText: JSON.stringify(SUBSCRIPTION_RESPONSE) }
      }
      return { status: 200, bodyText: JSON.stringify(QUOTA_RESPONSE_WITH_WEEKLY) }
    })

    const plugin = await loadPlugin()
    const result = plugin.probe(ctx)
    const line = result.lines.find((l) => l.label === "Weekly")
    expect(line).toBeTruthy()
    expect(line.type).toBe("progress")
    expect(line.used).toBe(10)
    expect(line.limit).toBe(100)
    expect(line.format).toEqual({ kind: "percent" })
    expect(line.periodDurationMs).toBe(7 * 24 * 60 * 60 * 1000)
  })

  it("Weekly line has correct percentage, resetsAt, and periodDurationMs values", async () => {
    const ctx = makeCtx()
    mockEnvWithKey(ctx, "test-key")
    ctx.host.http.request.mockImplementation((opts) => {
      if (opts.url.includes("subscription")) {
        return { status: 200, bodyText: JSON.stringify(SUBSCRIPTION_RESPONSE) }
      }
      return { status: 200, bodyText: JSON.stringify(QUOTA_RESPONSE_WITH_WEEKLY) }
    })

    const plugin = await loadPlugin()
    const result = plugin.probe(ctx)
    const line = result.lines.find((l) => l.label === "Weekly")
    expect(line).toBeTruthy()
    expect(line.resetsAt).toBe(new Date(1738972800000).toISOString())
    expect(line.periodDurationMs).toBe(7 * 24 * 60 * 60 * 1000)
  })

  it("correctly binds Session to unit 3 and Weekly to unit 6 when weekly appears first", async () => {
    const ctx = makeCtx()
    mockEnvWithKey(ctx, "test-key")
    const quotaReversed = {
      code: 200,
      data: {
        limits: [
          {
            type: "TOKENS_LIMIT",
            usage: 1600000000,
            currentValue: 4800000,
            percentage: 75,
            nextResetTime: 1738972800000,
            unit: 6,
            number: 7,
          },
          {
            type: "TOKENS_LIMIT",
            usage: 800000000,
            currentValue: 1900000,
            percentage: 10,
            nextResetTime: 1738368000000,
            unit: 3,
            number: 5,
          },
          {
            type: "TIME_LIMIT",
            usage: 4000,
            currentValue: 1095,
            percentage: 27,
            remaining: 2905,
            unit: 5,
            number: 1,
          },
        ],
      },
    }
    ctx.host.http.request.mockImplementation((opts) => {
      if (opts.url.includes("subscription")) {
        return { status: 200, bodyText: JSON.stringify(SUBSCRIPTION_RESPONSE) }
      }
      return { status: 200, bodyText: JSON.stringify(quotaReversed) }
    })

    const plugin = await loadPlugin()
    const result = plugin.probe(ctx)
    const session = result.lines.find((l) => l.label === "Session")
    const weekly = result.lines.find((l) => l.label === "Weekly")
    expect(session).toBeTruthy()
    expect(session.used).toBe(10)
    expect(session.resetsAt).toBe(new Date(1738368000000).toISOString())
    expect(weekly).toBeTruthy()
    expect(weekly.used).toBe(75)
    expect(weekly.resetsAt).toBe(new Date(1738972800000).toISOString())
  })
  it("renders Session and Weekly from CREDIT_LIMIT entries when TOKENS_LIMIT is absent", async () => {
    const ctx = makeCtx()
    mockEnvWithKey(ctx, "test-key")
    ctx.host.http.request.mockImplementation((opts) => {
      if (opts.url.includes("subscription")) {
        return { status: 200, bodyText: JSON.stringify(SUBSCRIPTION_RESPONSE) }
      }
      return { status: 200, bodyText: JSON.stringify(QUOTA_RESPONSE_CREDIT_LIMIT) }
    })

    const plugin = await loadPlugin()
    const result = plugin.probe(ctx)
    const session = result.lines.find((l) => l.label === "Session")
    const weekly = result.lines.find((l) => l.label === "Weekly")
    expect(session).toBeTruthy()
    expect(session.type).toBe("progress")
    expect(session.used).toBe(1)
    expect(session.limit).toBe(100)
    expect(session.format).toEqual({ kind: "percent" })
    expect(session.periodDurationMs).toBe(5 * 60 * 60 * 1000)
    expect(session.resetsAt).toBe(new Date(1790069319040).toISOString())
    expect(weekly).toBeTruthy()
    expect(weekly.used).toBe(70)
    expect(weekly.periodDurationMs).toBe(7 * 24 * 60 * 60 * 1000)
    expect(weekly.resetsAt).toBe(new Date(1790234556979).toISOString())
  })

  it("prefers TOKENS_LIMIT over CREDIT_LIMIT when both types are present", async () => {
    const ctx = makeCtx()
    mockEnvWithKey(ctx, "test-key")
    ctx.host.http.request.mockImplementation((opts) => {
      if (opts.url.includes("subscription")) {
        return { status: 200, bodyText: JSON.stringify(SUBSCRIPTION_RESPONSE) }
      }
      return {
        status: 200,
        bodyText: JSON.stringify({
          code: 200,
          data: {
            limits: [
              QUOTA_RESPONSE_CREDIT_LIMIT.data.limits[0],
              QUOTA_RESPONSE_CREDIT_LIMIT.data.limits[1],
              {
                type: "TOKENS_LIMIT",
                usage: 800000000,
                currentValue: 1900000,
                percentage: 42,
                nextResetTime: 1738368000000,
                unit: 3,
                number: 5,
              },
            ],
          },
        }),
      }
    })

    const plugin = await loadPlugin()
    const result = plugin.probe(ctx)
    const session = result.lines.find((l) => l.label === "Session")
    expect(session).toBeTruthy()
    expect(session.used).toBe(42)
    expect(session.resetsAt).toBe(new Date(1738368000000).toISOString())
  })

  it("treats success:false with code 401 inside HTTP 200 as invalid API key (#1543)", async () => {
    const ctx = makeCtx()
    mockEnvWithKey(ctx, "expired-key")
    ctx.host.http.request.mockImplementation((opts) => {
      if (opts.url.includes("subscription")) return { status: 200, bodyText: "{}" }
      return {
        status: 200,
        bodyText: JSON.stringify({ code: 401, msg: "token expired or incorrect", success: false }),
      }
    })

    const plugin = await loadPlugin()
    expect(() => plugin.probe(ctx)).toThrow("API key invalid. Check your Z.ai API key.")
  })

  it("surfaces missing GLM Coding Plan notice when quota reports no coding plan (#1451)", async () => {
    const ctx = makeCtx()
    mockEnvWithKey(ctx, "no-plan-key")
    ctx.host.http.request.mockImplementation((opts) => {
      if (opts.url.includes("subscription")) return { status: 200, bodyText: "{}" }
      return {
        status: 200,
        bodyText: JSON.stringify({
          code: 500,
          msg: "当前用户不存在coding plan",
          success: false,
        }),
      }
    })

    const plugin = await loadPlugin()
    expect(() => plugin.probe(ctx)).toThrow(
      "No active GLM Coding Plan. Subscribe at z.ai/subscribe to see usage."
    )
  })

  it("renders unexpired Rate Limit Resets parsed as UTC+8 earliest-first and caches hourly (#1576)", async () => {
    const ctx = makeCtx()
    ctx.nowIso = "2026-12-07T10:00:00.000Z" // 18:00:00 UTC+8
    mockEnvWithKey(ctx, "test-key")
    let resetCalls = 0
    ctx.host.http.request.mockImplementation((opts) => {
      if (opts.url.includes("subscription")) {
        return { status: 200, bodyText: JSON.stringify(SUBSCRIPTION_RESPONSE) }
      }
      if (opts.url.includes("customer-package-reset/list")) {
        resetCalls += 1
        return {
          status: 200,
          bodyText: JSON.stringify({
            success: true,
            data: {
              fiveHourResets: [
                {
                  recordId: 10,
                  available: true,
                  expireTime: "2026-12-07 17:00:00", // 09:00 UTC -> expired
                  grantType: "MONTHLY",
                },
                {
                  recordId: 11,
                  available: true,
                  expireTime: "2026-12-08 02:00:00", // 2026-12-07T18:00:00Z
                  grantType: "MONTHLY",
                },
                {
                  recordId: 12,
                  available: false,
                  expireTime: "2026-12-09 00:00:00",
                  grantType: "MONTHLY",
                },
              ],
              weekResets: [
                {
                  recordId: 20,
                  available: true,
                  expireTime: "2026-12-07 20:00:00", // 2026-12-07T12:00:00Z (earliest)
                  grantType: "BONUS",
                },
              ],
            },
          }),
        }
      }
      return { status: 200, bodyText: JSON.stringify(QUOTA_RESPONSE) }
    })

    const plugin = await loadPlugin()
    const first = plugin.probe(ctx)
    expect(resetCalls).toBe(1)
    const resetsLine = first.lines.find((l) => l.label === "Rate Limit Resets")
    expect(resetsLine).toMatchObject({
      type: "text",
      value: "2 available",
      subtitle: "1 Session · 1 Weekly",
      resetCreditExpiries: [
        "2026-12-07T12:00:00.000Z",
        "2026-12-07T18:00:00.000Z",
      ],
    })

    // 15 minutes later -> uses hourly cache without hitting endpoint again
    ctx.nowIso = "2026-12-07T10:15:00.000Z"
    const second = plugin.probe(ctx)
    expect(resetCalls).toBe(1)
    expect(second.lines.find((l) => l.label === "Rate Limit Resets")?.value).toBe("2 available")

    // After earliest reset expires (still inside 1h cache) -> prunes locally to 1 available
    ctx.nowIso = "2026-12-07T12:30:00.000Z"
    const third = plugin.probe(ctx)
    expect(resetCalls).toBe(2) // >1h elapsed, refetched and filtered to 1
    expect(third.lines.find((l) => l.label === "Rate Limit Resets")).toMatchObject({
      value: "1 available",
      subtitle: "1 Session",
    })
  })

  it("does not cache failed reset list responses for an hour", async () => {
    const ctx = makeCtx()
    ctx.nowIso = "2026-12-07T10:00:00.000Z"
    mockEnvWithKey(ctx, "test-key")
    let resetCalls = 0
    ctx.host.http.request.mockImplementation((opts) => {
      if (opts.url.includes("subscription")) {
        return { status: 200, bodyText: JSON.stringify(SUBSCRIPTION_RESPONSE) }
      }
      if (opts.url.includes("customer-package-reset/list")) {
        resetCalls += 1
        if (resetCalls === 1) {
          return { status: 503, bodyText: "unavailable" }
        }
        return {
          status: 200,
          bodyText: JSON.stringify({
            success: true,
            data: {
              fiveHourResets: [
                {
                  recordId: 11,
                  available: true,
                  expireTime: "2026-12-08 02:00:00",
                  grantType: "MONTHLY",
                },
              ],
            },
          }),
        }
      }
      return { status: 200, bodyText: JSON.stringify(QUOTA_RESPONSE) }
    })

    const plugin = await loadPlugin()
    const first = plugin.probe(ctx)
    expect(resetCalls).toBe(1)
    expect(first.lines.find((l) => l.label === "Rate Limit Resets")).toBeUndefined()

    // 5 minutes later -> retries instead of serving cached failure
    ctx.nowIso = "2026-12-07T10:05:00.000Z"
    const second = plugin.probe(ctx)
    expect(resetCalls).toBe(2)
    expect(second.lines.find((l) => l.label === "Rate Limit Resets")).toMatchObject({
      value: "1 available",
      subtitle: "1 Session",
    })
  })

  it("emits resetCreditItems with earliest-per-window usable flag and claims exact record (#1576, #1642)", async () => {
    const ctx = makeCtx()
    ctx.nowIso = "2026-12-07T10:00:00.000Z"
    mockEnvWithKey(ctx, "test-key")
    let useBody = null
    ctx.host.http.request.mockImplementation((opts) => {
      if (opts.url.includes("subscription")) {
        return { status: 200, bodyText: JSON.stringify(SUBSCRIPTION_RESPONSE) }
      }
      if (opts.url.includes("customer-package-reset/list")) {
        return {
          status: 200,
          bodyText: JSON.stringify({
            success: true,
            data: {
              fiveHourResets: [
                { recordId: 101, available: true, expireTime: "2026-12-08 02:00:00", grantType: "MONTHLY" },
                { recordId: 102, available: true, expireTime: "2026-12-09 02:00:00", grantType: "MONTHLY" },
              ],
              weekResets: [
                { recordId: 201, available: true, expireTime: "2026-12-07 20:00:00", grantType: "BONUS" },
              ],
            },
          }),
        }
      }
      if (opts.url.includes("customer-package-reset/use")) {
        useBody = JSON.parse(opts.bodyText)
        return { status: 200, bodyText: JSON.stringify({ success: true }) }
      }
      return { status: 200, bodyText: JSON.stringify(QUOTA_RESPONSE) }
    })

    const plugin = await loadPlugin()
    const result = plugin.probe(ctx)
    const resets = result.lines.find((l) => l.label === "Rate Limit Resets")
    expect(resets.resetCreditItems).toEqual([
      {
        expiresAt: "2026-12-07T12:00:00.000Z",
        kind: "weekly",
        claimId: "201",
        resetType: "WEEK",
        grantType: "BONUS",
        usable: true,
        confirmDetail: "Refills your weekly limit now. This can't be undone.",
      },
      {
        expiresAt: "2026-12-07T18:00:00.000Z",
        kind: "session",
        claimId: "101",
        resetType: "FIVE_HOUR",
        grantType: "MONTHLY",
        usable: true,
        confirmDetail: "Refills your session limit now. This can't be undone.",
      },
      {
        expiresAt: "2026-12-08T18:00:00.000Z",
        kind: "session",
        claimId: "102",
        resetType: "FIVE_HOUR",
        grantType: "MONTHLY",
        usable: false,
        confirmDetail: "Refills your session limit now. This can't be undone.",
      },
    ])

    // Claiming non-earliest record returns no_credit without calling /use
    expect(
      plugin.claimResetCredit(ctx, {
        claimId: "102",
        resetType: "FIVE_HOUR",
        grantType: "MONTHLY",
        redeemRequestId: "req-1",
      })
    ).toBe("no_credit")
    expect(useBody).toBeNull()

    // Claiming earliest session record succeeds with exact payload
    expect(
      plugin.claimResetCredit(ctx, {
        claimId: "101",
        resetType: "FIVE_HOUR",
        grantType: "MONTHLY",
        redeemRequestId: "req-2",
      })
    ).toBe("success")
    expect(useBody).toEqual({
      targetType: "PERSONAL",
      resetType: "FIVE_HOUR",
      recordId: 101,
      requestId: "req-2",
      grantType: "MONTHLY",
    })
  })
})

