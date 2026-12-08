(function () {
  const BASE_URL = "https://api.z.ai"
  const SUBSCRIPTION_URL = BASE_URL + "/api/biz/subscription/list"
  const QUOTA_URL = BASE_URL + "/api/monitor/usage/quota/limit"
  const RESET_LIST_URL = BASE_URL + "/api/biz/customer-package-reset/list?targetType=PERSONAL"
  const USE_RESET_URL = BASE_URL + "/api/biz/customer-package-reset/use"
  const PERIOD_MS = 5 * 60 * 60 * 1000
  const WEEK_MS = 7 * 24 * 60 * 60 * 1000
  const MONTH_MS = 30 * 24 * 60 * 60 * 1000
  const RESET_CACHE_TTL_MS = 60 * 60 * 1000
  const ERR_INVALID_RESPONSE = "Usage response invalid. Try again later."
  const ERR_NO_CODING_PLAN = "No active GLM Coding Plan. Subscribe at z.ai/subscribe to see usage."

  let resetCache = null

  function loadApiKey(ctx) {
    const providerKey = ctx.util.providerApiKey && ctx.util.providerApiKey()
    if (providerKey) {
      ctx.host.log.info("api key loaded from provider account")
      return providerKey
    }
    const zai = ctx.host.env.get("ZAI_API_KEY")
    if (typeof zai === "string" && zai.trim()) return zai.trim()

    const glm = ctx.host.env.get("GLM_API_KEY")
    if (typeof glm === "string" && glm.trim()) return glm.trim()

    return null
  }

  function fetchSubscription(ctx, apiKey) {
    try {
      const resp = ctx.util.request({
        method: "GET",
        url: SUBSCRIPTION_URL,
        headers: {
          Authorization: "Bearer " + apiKey,
          Accept: "application/json",
        },
        timeoutMs: 10000,
      })
      if (resp.status < 200 || resp.status >= 300) {
        ctx.host.log.warn("subscription request failed: HTTP " + resp.status)
        return null
      }
      const data = ctx.util.tryParseJson(resp.bodyText)
      if (!data) return null
      const list = data.data
      if (!Array.isArray(list) || list.length === 0) return null
      return {
        productName: list[0].productName || null,
        nextRenewTime: list[0].nextRenewTime || null,
      }
    } catch (e) {
      ctx.host.log.warn("subscription request exception: " + String(e))
      return null
    }
  }

  function fetchQuota(ctx, apiKey) {
    let resp
    try {
      resp = ctx.util.request({
        method: "GET",
        url: QUOTA_URL,
        headers: {
          Authorization: "Bearer " + apiKey,
          Accept: "application/json",
        },
        timeoutMs: 10000,
      })
    } catch (e) {
      ctx.host.log.error("usage request exception: " + String(e))
      throw "Usage request failed. Check your connection."
    }

    if (ctx.util.isAuthStatus(resp.status)) {
      throw "API key invalid. Check your Z.ai API key."
    }

    if (resp.status < 200 || resp.status >= 300) {
      throw "Usage request failed (HTTP " + String(resp.status) + "). Try again later."
    }

    const data = ctx.util.tryParseJson(resp.bodyText)
    if (!data) {
      throw ERR_INVALID_RESPONSE
    }

    return data
  }

  /// Accept JSON numbers and numeric strings; reject booleans and non-finite values (#951).
  function parseNumber(value) {
    if (typeof value === "boolean") return null
    if (typeof value === "number") {
      return Number.isFinite(value) ? value : null
    }
    if (typeof value === "string") {
      const trimmed = value.trim()
      if (!trimmed) return null
      const n = Number(trimmed)
      return Number.isFinite(n) ? n : null
    }
    return null
  }

  function clampPercent(value) {
    if (!Number.isFinite(value)) return 0
    return Math.min(100, Math.max(0, value))
  }

  function findLimit(limits, type, unit) {
    let fallback = null
    for (let i = 0; i < limits.length; i++) {
      const item = limits[i]
      if (item.type === type || item.name === type) {
        if (unit === undefined) {
          return item
        }
        if (item.unit === unit) {
          return item
        }
        // Store first entry without unit as fallback
        if (fallback === null && item.unit === undefined) {
          fallback = item
        }
      }
    }
    return fallback
  }

  function mapTokenProgress(ctx, entry, label, periodMs) {
    const rawPercentage = parseNumber(entry.percentage)
    if (rawPercentage === null) throw ERR_INVALID_RESPONSE
    const used = clampPercent(rawPercentage)
    const resetsAt = entry.nextResetTime != null
      ? (parseNumber(entry.nextResetTime) != null ? ctx.util.toIso(parseNumber(entry.nextResetTime)) : undefined)
      : undefined

    const progressOpts = {
      label: label,
      used: used,
      limit: 100,
      format: { kind: "percent" },
      periodDurationMs: periodMs,
    }
    if (resetsAt) progressOpts.resetsAt = resetsAt
    return ctx.line.progress(progressOpts)
  }

  function mapWebSearches(ctx, entry) {
    const used = parseNumber(entry.currentValue)
    const limit = parseNumber(entry.usage)
    if (used === null || limit === null || used < 0 || limit < 0) {
      throw ERR_INVALID_RESPONSE
    }
    const now = new Date()
    const nextMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1))
    let webResetsAt = nextMonth.toISOString()
    if (entry.nextResetTime != null) {
      const resetMs = parseNumber(entry.nextResetTime)
      if (resetMs !== null) webResetsAt = ctx.util.toIso(resetMs)
    }

    return ctx.line.progress({
      label: "Web Searches",
      used: used,
      limit: limit,
      format: { kind: "count", suffix: "/ " + limit },
      periodDurationMs: MONTH_MS,
      resetsAt: webResetsAt,
    })
  }

  function extractLimits(quota) {
    if (!quota || typeof quota !== "object") return null
    if (quota.success === false) {
      if (typeof quota.msg === "string" && quota.msg.toLowerCase().indexOf("coding plan") !== -1) {
        throw ERR_NO_CODING_PLAN
      }
      if (Number(quota.code) === 401) {
        throw "API key invalid. Check your Z.ai API key."
      }
      return null
    }
    // Legacy: some payloads used a bare limits array at the root.
    if (Array.isArray(quota)) return quota
    if (quota.data !== undefined) {
      if (Array.isArray(quota.data)) return null // must be object envelope
      if (!quota.data || typeof quota.data !== "object") return null
      if (quota.data.limits === undefined) return null
      if (!Array.isArray(quota.data.limits)) return null
      return quota.data.limits
    }
    if (quota.limits === undefined) return null
    if (!Array.isArray(quota.limits)) return null
    return quota.limits
  }

  // Z.ai writes reset expiries as `YYYY-MM-DD HH:mm:ss` in UTC+8.
  function parseUtcPlus8ExpiryMs(text) {
    if (typeof text !== "string") return null
    const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(text)
    if (!m) return null
    const year = Number(m[1])
    const month = Number(m[2])
    const day = Number(m[3])
    const hour = Number(m[4])
    const minute = Number(m[5])
    const second = Number(m[6])
    const utcPlus8Ms = Date.UTC(year, month - 1, day, hour, minute, second)
    const check = new Date(utcPlus8Ms)
    if (
      check.getUTCFullYear() !== year ||
      check.getUTCMonth() + 1 !== month ||
      check.getUTCDate() !== day ||
      check.getUTCHours() !== hour ||
      check.getUTCMinutes() !== minute ||
      check.getUTCSeconds() !== second
    ) {
      return null
    }
    return utcPlus8Ms - 8 * 60 * 60 * 1000
  }

  function parseResetList(data) {
    if (!data || typeof data !== "object" || data.success === false) return null
    if (!data.data || typeof data.data !== "object" || Array.isArray(data.data)) return null
    const keys = [
      { key: "fiveHourResets", window: "session", resetType: "FIVE_HOUR" },
      { key: "weekResets", window: "weekly", resetType: "WEEK" },
    ]
    const resets = []
    for (let i = 0; i < keys.length; i += 1) {
      const records = data.data[keys[i].key]
      if (records === undefined) continue
      if (!Array.isArray(records)) return null
      for (let j = 0; j < records.length; j += 1) {
        const record = records[j]
        if (!record || typeof record !== "object") return null
        if (record.available !== true) continue
        const expiresAtMs = parseUtcPlus8ExpiryMs(record.expireTime)
        const recordId = typeof record.recordId === "number" && Number.isFinite(record.recordId) ? record.recordId : null
        const grantType = typeof record.grantType === "string" && record.grantType ? record.grantType : null
        if (expiresAtMs === null || recordId === null || !grantType) return null
        resets.push({
          window: keys[i].window,
          resetType: keys[i].resetType,
          recordId: recordId,
          grantType: grantType,
          expiresAtMs: expiresAtMs,
        })
      }
    }
    resets.sort(function (a, b) {
      return a.expiresAtMs - b.expiresAtMs || a.recordId - b.recordId
    })
    return resets
  }

  function buildResetItems(resets) {
    const seenWindows = {}
    return resets.map(function (r) {
      const isEarliestForWindow = !seenWindows[r.resetType]
      seenWindows[r.resetType] = true
      return {
        expiresAt: new Date(r.expiresAtMs).toISOString(),
        kind: r.window,
        claimId: String(r.recordId),
        resetType: r.resetType,
        grantType: r.grantType,
        usable: isEarliestForWindow,
        confirmDetail:
          r.window === "session"
            ? "Refills your session limit now. This can't be undone."
            : "Refills your weekly limit now. This can't be undone.",
      }
    })
  }

  function fetchRateLimitResets(ctx, apiKey, bypassCache) {
    const nowMs = Date.parse(ctx.nowIso)
    const effectiveNowMs = Number.isFinite(nowMs) ? nowMs : Date.now()
    if (
      !bypassCache &&
      resetCache &&
      resetCache.apiKey === apiKey &&
      Array.isArray(resetCache.resets) &&
      effectiveNowMs - resetCache.fetchedAtMs >= 0 &&
      effectiveNowMs - resetCache.fetchedAtMs < RESET_CACHE_TTL_MS
    ) {
      return resetCache.resets.filter(function (r) { return r.expiresAtMs > effectiveNowMs })
    }

    let resets = null
    try {
      const resp = ctx.util.request({
        method: "GET",
        url: RESET_LIST_URL,
        headers: {
          Authorization: "Bearer " + apiKey,
          Accept: "application/json",
        },
        timeoutMs: 10000,
      })
      if (resp && resp.status >= 200 && resp.status < 300) {
        resets = parseResetList(ctx.util.tryParseJson(resp.bodyText))
      }
    } catch (e) {
      ctx.host.log.warn("reset list request exception: " + String(e))
    }

    if (resets !== null) {
      resetCache = { apiKey: apiKey, fetchedAtMs: effectiveNowMs, resets: resets }
      return resets.filter(function (r) { return r.expiresAtMs > effectiveNowMs })
    }
    return null
  }

  function claimResetCredit(ctx, args) {
    const apiKey = loadApiKey(ctx)
    if (!apiKey) {
      ctx.host.log.error("reset claim: no Z.ai API key")
      return "failed"
    }

    const redeemRequestId =
      args && typeof args.redeemRequestId === "string" ? args.redeemRequestId.trim() : ""
    const claimIdRaw = args && args.claimId != null ? String(args.claimId).trim() : ""
    const recordId = claimIdRaw ? Number(claimIdRaw) : NaN
    const resetType =
      args && typeof args.resetType === "string" ? args.resetType.trim() : ""
    const grantType =
      args && typeof args.grantType === "string" ? args.grantType.trim() : ""

    if (
      !redeemRequestId ||
      !Number.isInteger(recordId) ||
      (resetType !== "FIVE_HOUR" && resetType !== "WEEK") ||
      !grantType
    ) {
      ctx.host.log.error("reset claim: invalid Z.ai claim arguments")
      return "failed"
    }

    const freshResets = fetchRateLimitResets(ctx, apiKey, true)
    if (freshResets === null) {
      ctx.host.log.error("reset claim: failed to fetch fresh Z.ai reset list")
      return "failed"
    }

    // Z.ai spends a window's resets earliest first — confirm the chosen record is still earliest.
    let earliestForWindow = null
    for (let i = 0; i < freshResets.length; i += 1) {
      if (freshResets[i].resetType === resetType) {
        earliestForWindow = freshResets[i]
        break
      }
    }
    if (
      !earliestForWindow ||
      earliestForWindow.recordId !== recordId ||
      earliestForWindow.grantType !== grantType
    ) {
      ctx.host.log.warn("reset claim: confirmed Z.ai reset is no longer its window's earliest")
      resetCache = null
      return "no_credit"
    }

    let resp
    try {
      resp = ctx.util.request({
        method: "POST",
        url: USE_RESET_URL,
        headers: {
          Authorization: "Bearer " + apiKey,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        bodyText: JSON.stringify({
          targetType: "PERSONAL",
          resetType: resetType,
          recordId: recordId,
          requestId: redeemRequestId,
          grantType: grantType,
        }),
        timeoutMs: 25000,
      })
    } catch (e) {
      ctx.host.log.error("reset claim: Z.ai use request failed: " + String(e))
      return "failed"
    }

    if (!resp || resp.status < 200 || resp.status >= 300) {
      ctx.host.log.error("reset claim: Z.ai use failed (HTTP " + String(resp && resp.status) + ")")
      return "failed"
    }

    const parsed = ctx.util.tryParseJson(resp.bodyText)
    if (parsed && parsed.success === true) {
      resetCache = null
      return "success"
    }
    ctx.host.log.error("reset claim: Z.ai use returned non-success payload")
    return "failed"
  }

  function probe(ctx) {
    const apiKey = loadApiKey(ctx)
    if (!apiKey) {
      throw "No ZAI_API_KEY found. Set up environment variable first."
    }

    const sub = fetchSubscription(ctx, apiKey)
    const plan = sub && sub.productName ? ctx.fmt.planLabel(sub.productName) : null

    const quota = fetchQuota(ctx, apiKey)
    const lines = []

    const limits = extractLimits(quota)
    if (limits === null) {
      throw ERR_INVALID_RESPONSE
    }
    if (limits.length === 0) {
      lines.push(ctx.line.badge({ label: "Status", text: "No usage data", color: "#a3a3a3" }))
      return { plan, lines }
    }

    const tokenLimit = findLimit(limits, "TOKENS_LIMIT", 3) || findLimit(limits, "CREDIT_LIMIT", 3)
    if (tokenLimit) {
      lines.push(mapTokenProgress(ctx, tokenLimit, "Session", PERIOD_MS))
    }

    const weeklyTokenLimit = findLimit(limits, "TOKENS_LIMIT", 6) || findLimit(limits, "CREDIT_LIMIT", 6)
    if (weeklyTokenLimit) {
      lines.push(mapTokenProgress(ctx, weeklyTokenLimit, "Weekly", WEEK_MS))
    }

    const timeLimit = findLimit(limits, "TIME_LIMIT")
    if (timeLimit) {
      lines.push(mapWebSearches(ctx, timeLimit))
    }

    const rateLimitResets = fetchRateLimitResets(ctx, apiKey)
    if (rateLimitResets && rateLimitResets.length > 0) {
      let sessionCount = 0
      let weeklyCount = 0
      for (let i = 0; i < rateLimitResets.length; i += 1) {
        if (rateLimitResets[i].window === "session") sessionCount += 1
        else if (rateLimitResets[i].window === "weekly") weeklyCount += 1
      }
      const parts = []
      if (sessionCount > 0) parts.push(sessionCount + " Session")
      if (weeklyCount > 0) parts.push(weeklyCount + " Weekly")
      lines.push(ctx.line.text({
        label: "Rate Limit Resets",
        value: rateLimitResets.length + " available",
        subtitle: parts.length > 0 ? parts.join(" · ") : undefined,
        resetCreditExpiries: rateLimitResets.map(function (r) { return new Date(r.expiresAtMs).toISOString() }),
        resetCreditItems: buildResetItems(rateLimitResets),
      }))
    }

    if (lines.length === 0) {
      lines.push(ctx.line.badge({ label: "Status", text: "No usage data", color: "#a3a3a3" }))
    }

    return { plan, lines }
  }

  function _resetState() {
    resetCache = null
  }

  globalThis.__openusage_plugin = { id: "zai", probe, claimResetCredit, _resetState }
})()
