(function () {
  const SETTINGS_URL = "https://ollama.com/settings"
  const BALANCE_URL = "https://ollama.com/api/balance"
  const ACCOUNT_ME_URL = "https://ollama.com/api/me"
  const USAGE_30D_URL = "https://ollama.com/api/usage?range=30d&group_by=model"
  const ACCOUNT_USAGE_URL = "https://ollama.com/api/account/usage"
  const SESSION_COOKIE_NAME = "__Secure-session"
  const SESSION_MS = 5 * 60 * 60 * 1000
  const WEEK_MS = 7 * 24 * 60 * 60 * 1000
  const MONTH_MS = 30 * 24 * 60 * 60 * 1000
  const KEYCHAIN_SESSION_SERVICE = "OpenUsage Ollama Session"
  const KEYCHAIN_COOKIE_SERVICE = "OpenUsage Ollama Cookie"
  const FIREFOX_PROFILE_ROOTS = [
    "~/.mozilla/firefox",
    "~/.librewolf",
    "~/snap/firefox/common/.mozilla/firefox",
    "~/Library/Application Support/Firefox/Profiles",
    "~/Library/Application Support/LibreWolf/Profiles",
  ]

  function readString(value) {
    if (typeof value !== "string") return null
    const trimmed = value.trim()
    return trimmed ? trimmed : null
  }

  function readNumber(value) {
    if (typeof value === "number") return Number.isFinite(value) ? value : null
    if (typeof value !== "string") return null
    const trimmed = value.trim()
    if (!trimmed) return null
    const n = Number(trimmed)
    return Number.isFinite(n) ? n : null
  }

  function clampPercent(value) {
    const n = readNumber(value)
    if (n === null) return null
    if (n < 0) return 0
    if (n > 100) return 100
    return n
  }

  function getEnv(ctx, name) {
    try {
      return readString(ctx.host.env.get(name))
    } catch (e) {
      ctx.host.log.warn("env read failed for " + name + ": " + String(e))
      return null
    }
  }

  function loadApiKey(ctx) {
    const providerKey = ctx.util.providerApiKey && ctx.util.providerApiKey()
    if (providerKey) {
      ctx.host.log.info("api key loaded from provider account")
      return providerKey
    }
    return getEnv(ctx, "OLLAMA_API_KEY")
  }

  function extractSessionCookie(raw) {
    const text = readString(raw)
    if (!text) return null
    const header = text.replace(/^Cookie:\s*/i, "")
    const parts = header.split(";")
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i].trim()
      const eq = part.indexOf("=")
      if (eq === -1) continue
      if (part.slice(0, eq).trim() === SESSION_COOKIE_NAME) {
        return readString(part.slice(eq + 1))
      }
    }
    return header.indexOf(";") === -1 ? header : null
  }

  function readKeychain(ctx, service) {
    try {
      return readString(ctx.host.keychain.readGenericPasswordForCurrentUser(service))
    } catch (e) {
      return null
    }
  }

  function readFirefoxCookie(ctx) {
    for (let r = 0; r < FIREFOX_PROFILE_ROOTS.length; r += 1) {
      const root = FIREFOX_PROFILE_ROOTS[r]
      let profiles = []
      try {
        if (!ctx.host.fs.exists(root)) continue
        profiles = ctx.host.fs.listDir(root)
      } catch (e) {
        continue
      }

      profiles = profiles.slice().sort(function (a, b) {
        const ar = /default-release|default/i.test(a) ? 0 : 1
        const br = /default-release|default/i.test(b) ? 0 : 1
        return ar - br || String(a).localeCompare(String(b))
      })

      for (let i = 0; i < profiles.length; i += 1) {
        const db = root + "/" + profiles[i] + "/cookies.sqlite"
        try {
          if (!ctx.host.fs.exists(db)) continue
          const rowsJson = ctx.host.sqlite.query(
            db,
            "SELECT value FROM moz_cookies " +
              "WHERE host IN ('.ollama.com', 'ollama.com') " +
              "AND name = '__Secure-session' " +
              "ORDER BY expiry DESC LIMIT 1;"
          )
          const rows = ctx.util.tryParseJson(rowsJson)
          if (Array.isArray(rows) && rows.length > 0) {
            const value = extractSessionCookie(rows[0] && rows[0].value)
            if (value) return { value: value, source: "Firefox" }
          }
        } catch (e) {
          ctx.host.log.warn("firefox cookie read failed: " + String(e))
        }
      }
    }
    return null
  }

  function loadSessionCookie(ctx) {
    const envSession = extractSessionCookie(getEnv(ctx, "OLLAMA_SESSION_COOKIE"))
    if (envSession) return { value: envSession, source: "OLLAMA_SESSION_COOKIE" }

    const envCookie = extractSessionCookie(getEnv(ctx, "OLLAMA_COOKIE"))
    if (envCookie) return { value: envCookie, source: "OLLAMA_COOKIE" }

    const keychainSession = extractSessionCookie(readKeychain(ctx, KEYCHAIN_SESSION_SERVICE))
    if (keychainSession) return { value: keychainSession, source: "keychain" }

    const keychainCookie = extractSessionCookie(readKeychain(ctx, KEYCHAIN_COOKIE_SERVICE))
    if (keychainCookie) return { value: keychainCookie, source: "keychain" }

    return readFirefoxCookie(ctx)
  }

  function requestJson(ctx, url, headers) {
    let resp
    try {
      resp = ctx.util.request({ method: "GET", url: url, headers: headers, timeoutMs: 10000 })
    } catch (e) {
      ctx.host.log.warn("request failed (" + url + "): " + String(e))
      return null
    }
    if (resp.status === 404) return null
    if (ctx.util.isAuthStatus(resp.status)) {
      throw "Ollama API key invalid. Check OLLAMA_API_KEY."
    }
    if (resp.status < 200 || resp.status >= 300) return null
    const json = ctx.util.tryParseJson(resp.bodyText)
    return json && typeof json === "object" ? json : null
  }

  function fractionPercent(value) {
    const n = Number(value)
    if (!Number.isFinite(n)) return null
    return n <= 1 ? n * 100 : n
  }

  function findNestedObject(root, keys) {
    if (!root || typeof root !== "object") return null
    for (let i = 0; i < keys.length; i += 1) {
      const value = root[keys[i]]
      if (value && typeof value === "object") return value
    }
    return null
  }

  function readWindowPercent(windowObj, fallbackRaw) {
    if (windowObj) {
      const used = clampPercent(
        windowObj.used_percent ??
          windowObj.usedPercent ??
          windowObj.percent ??
          windowObj.percentage ??
          fractionPercent(windowObj.usage)
      )
      if (used !== null) return used
      const remaining = readNumber(
        windowObj.remaining_percent ?? windowObj.remainingPercent
      )
      if (remaining !== null && remaining >= 0 && remaining <= 100) {
        return clampPercent(Math.round((100 - remaining) * 10000) / 10000)
      }
      return null
    }
    return clampPercent(fallbackRaw)
  }

  function parseIncludedAllowance(included) {
    if (!included || typeof included !== "object") return null
    const allowance = readNumber(included.allowance_usd ?? included.allowanceUsd)
    const balance = readNumber(included.balance_usd ?? included.balanceUsd)
    if (allowance === null || allowance <= 0 || balance === null || balance < 0) return null
    const used = Math.min(allowance, Math.max(0, Math.round((allowance - balance) * 10000) / 10000))
    const period = included.period && typeof included.period === "object" ? included.period : null
    const fromIso = readString(period && period.from)
    const untilIso = readString(
      (period && (period.until || period.resets_at || period.resetsAt)) ||
        included.resets_at ||
        included.resetsAt
    )
    const fromMs = fromIso ? Date.parse(fromIso) : NaN
    const untilMs = untilIso ? Date.parse(untilIso) : NaN
    const periodDurationMs =
      Number.isFinite(fromMs) && Number.isFinite(untilMs) && untilMs > fromMs
        ? untilMs - fromMs
        : MONTH_MS
    return {
      usedDollars: used,
      limitDollars: allowance,
      resetsAt: untilIso,
      periodDurationMs: periodDurationMs,
    }
  }

  function parsePurchasedCredits(purchased) {
    if (!purchased || typeof purchased !== "object") return null
    const balance = readNumber(purchased.balance_usd ?? purchased.balanceUsd)
    if (balance === null) return null
    return "$" + Math.max(0, balance).toFixed(2) + " remaining"
  }

  function parseApiUsage(data) {
    const body = data && typeof data.data === "object" ? data.data : data
    if (!body || typeof body !== "object") return null

    const included = body.included && typeof body.included === "object" ? body.included : null
    const allowance = parseIncludedAllowance(included)
    const purchasedCredits = parsePurchasedCredits(body.purchased)

    const limits =
      included ||
      (body.limits && typeof body.limits === "object" ? body.limits : body)
    const session = findNestedObject(limits, ["session", "session_usage", "sessionUsage"])
    const weekly = findNestedObject(limits, ["weekly", "weekly_usage", "weeklyUsage"])
    const monthly = findNestedObject(limits, ["monthly", "monthly_usage", "monthlyUsage"])
    const sessionPercent = readWindowPercent(session, body.session_percent ?? body.sessionPercent)
    const weeklyPercent = readWindowPercent(weekly, body.weekly_percent ?? body.weeklyPercent)
    const monthlyPercent = monthly ? readWindowPercent(monthly, null) : null
    const hasLegacyWindows = sessionPercent !== null || weeklyPercent !== null || monthlyPercent !== null
    const hasFreePlanBalance = Boolean(included && purchasedCredits)

    if (!allowance && !hasLegacyWindows && !hasFreePlanBalance) return null

    return {
      plan: readString(body.plan || body.tier || body.subscription),
      sessionPercent: sessionPercent,
      weeklyPercent: weeklyPercent,
      monthlyPercent: monthlyPercent,
      monthlyAllowance: allowance,
      sessionResetsAt: session ? session.resets_at || session.resetsAt || null : body.session_resets_at || null,
      weeklyResetsAt: weekly ? weekly.resets_at || weekly.resetsAt || null : body.weekly_resets_at || null,
      purchasedCredits: purchasedCredits,
      source: "API",
    }
  }

  function fetchAccountPlan(ctx, headers) {
    let resp
    try {
      resp = ctx.util.request({ method: "POST", url: ACCOUNT_ME_URL, headers: headers, timeoutMs: 10000 })
    } catch (e) {
      return null
    }
    if (!resp || resp.status < 200 || resp.status >= 300) return null
    const data = ctx.util.tryParseJson(resp.bodyText)
    if (!data || typeof data !== "object") return null
    return readString(data.Plan || data.plan || data.tier || data.subscription)
  }

  function formatCompactTokens(tokens) {
    const n = Math.max(0, Math.round(Number(tokens) || 0))
    if (n >= 1000000000) return (n / 1000000000).toFixed(1).replace(/\.0$/, "") + "B"
    if (n >= 1000000) return (n / 1000000).toFixed(1).replace(/\.0$/, "") + "M"
    if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, "") + "K"
    return String(n)
  }

  function formatUsageSummary(costUsd, tokens) {
    const usd = "$" + Math.max(0, Number(costUsd) || 0).toFixed(2)
    return usd + " · " + formatCompactTokens(tokens) + " tokens"
  }

  function parseUsageTotals(obj) {
    if (!obj || typeof obj !== "object") return null
    const requests = readNumber(obj.request_count)
    if (requests === null || requests < 0) return null
    const costUsd = readNumber(obj.usage_usd)
    if (costUsd !== null && costUsd < 0) return null
    const input = readNumber(obj.input_tokens)
    const output = readNumber(obj.output_tokens)
    if ((input !== null && input < 0) || (output !== null && output < 0)) return null
    return {
      requests: requests,
      costUsd: costUsd || 0,
      tokens: input !== null && output !== null ? input + output : 0,
    }
  }

  function buildModelBreakdown(byModel) {
    if (!byModel || typeof byModel !== "object") return undefined
    const names = Object.keys(byModel)
    if (names.length === 0) return undefined
    const rows = []
    let totalTokens = 0
    for (let i = 0; i < names.length; i += 1) {
      const name = names[i]
      const entry = byModel[name]
      if (!entry || entry.tokens <= 0) continue
      totalTokens += entry.tokens
      rows.push({
        model: name,
        tokens: entry.tokens,
        costUsd: entry.costUsd > 0 ? entry.costUsd : undefined,
      })
    }
    if (totalTokens <= 0 || rows.length === 0) return undefined
    rows.sort(function (a, b) {
      return b.tokens - a.tokens || a.model.localeCompare(b.model)
    })
    let sumPct = 0
    for (let i = 0; i < rows.length; i += 1) {
      const pct = (rows[i].tokens / totalTokens) * 100
      rows[i].percent = i === rows.length - 1 ? Math.max(0, 100 - sumPct) : Math.round(pct * 10) / 10
      sumPct += rows[i].percent
    }
    return rows
  }

  function parseUsageHistory(data, nowIso) {
    if (!data || typeof data !== "object" || data.granularity !== "day" || !Array.isArray(data.buckets)) {
      return null
    }
    const nowMs = Date.parse(nowIso)
    if (!Number.isFinite(nowMs)) return null
    const nowDate = new Date(nowMs)
    const todayUtcMs = Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), nowDate.getUTCDate())
    const dayMs = 24 * 60 * 60 * 1000
    const yesterdayUtcMs = todayUtcMs - dayMs
    const start30UtcMs = todayUtcMs - 29 * dayMs

    const byDayMs = {}
    for (let i = 0; i < data.buckets.length; i += 1) {
      const bucket = data.buckets[i]
      if (!bucket || typeof bucket !== "object") return null
      const fromMs = Date.parse(bucket.from)
      const untilMs = Date.parse(bucket.until)
      if (!Number.isFinite(fromMs) || !Number.isFinite(untilMs)) return null
      if (fromMs % dayMs !== 0 || untilMs <= fromMs || untilMs > fromMs + dayMs) return null
      if (byDayMs[fromMs]) return null
      const totals = parseUsageTotals(bucket)
      if (!totals) return null

      let byModel = null
      if (bucket.groups !== undefined) {
        if (!Array.isArray(bucket.groups)) return null
        const models = {}
        for (let j = 0; j < bucket.groups.length; j += 1) {
          const group = bucket.groups[j]
          const modelName = readString(group && group.model)
          if (!modelName || models[modelName]) return null
          const modelTotals = parseUsageTotals(group)
          if (!modelTotals) return null
          models[modelName] = modelTotals
        }
        byModel = bucket.remainder == null ? models : null
      }
      byDayMs[fromMs] = { totals: totals, byModel: byModel }
    }

    const today = byDayMs[todayUtcMs] || null
    const yesterday = byDayMs[yesterdayUtcMs] || null

    let last30Count = 0
    let last30Cost = 0
    let last30Tokens = 0
    let last30Requests = 0
    let allSplit = true
    const last30Models = {}
    for (let d = start30UtcMs; d <= todayUtcMs; d += dayMs) {
      const entry = byDayMs[d]
      if (!entry) continue
      last30Count += 1
      last30Cost += entry.totals.costUsd
      last30Tokens += entry.totals.tokens
      last30Requests += entry.totals.requests
      if (!entry.byModel) {
        allSplit = false
      } else {
        const names = Object.keys(entry.byModel)
        for (let k = 0; k < names.length; k += 1) {
          const name = names[k]
          const m = entry.byModel[name]
          if (!last30Models[name]) last30Models[name] = { tokens: 0, costUsd: 0 }
          last30Models[name].tokens += m.tokens
          last30Models[name].costUsd += m.costUsd
        }
      }
    }

    if (!today && !yesterday && last30Count === 0) return null

    return {
      today: today ? { costUsd: today.totals.costUsd, tokens: today.totals.tokens, modelBreakdown: buildModelBreakdown(today.byModel) } : null,
      yesterday: yesterday ? { costUsd: yesterday.totals.costUsd, tokens: yesterday.totals.tokens, modelBreakdown: buildModelBreakdown(yesterday.byModel) } : null,
      last30: last30Count > 0 ? {
        costUsd: last30Cost,
        tokens: last30Tokens,
        requests: Math.round(last30Requests),
        modelBreakdown: allSplit ? buildModelBreakdown(last30Models) : undefined,
      } : null,
    }
  }

  function fetchUsageHistory(ctx, headers) {
    let resp
    try {
      resp = ctx.util.request({ method: "GET", url: USAGE_30D_URL, headers: headers, timeoutMs: 10000 })
    } catch (e) {
      return null
    }
    if (!resp || resp.status < 200 || resp.status >= 300) return null
    const data = ctx.util.tryParseJson(resp.bodyText)
    return parseUsageHistory(data, ctx.nowIso)
  }

  function decodeHtml(text) {
    return String(text || "")
      .replace(/&nbsp;/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&#(\d+);/g, function (_, n) {
        return String.fromCharCode(Number(n))
      })
      .replace(/&#x([0-9a-f]+);/gi, function (_, n) {
        return String.fromCharCode(parseInt(n, 16))
      })
  }

  function textFromHtml(html) {
    return decodeHtml(
      String(html || "")
        .replace(/<script[\s\S]*?<\/script>/gi, " ")
        .replace(/<style[\s\S]*?<\/style>/gi, " ")
        .replace(/<[^>]+>/g, " ")
    ).replace(/\s+/g, " ").trim()
  }

  function addDuration(nowMs, amount, unit) {
    const n = Number(amount)
    if (!Number.isFinite(n) || n < 0) return null
    const u = String(unit || "").toLowerCase()
    let factor = 1000
    if (u.indexOf("minute") === 0 || u === "min" || u === "m") factor = 60 * 1000
    else if (u.indexOf("hour") === 0 || u === "h") factor = 60 * 60 * 1000
    else if (u.indexOf("day") === 0 || u === "d") factor = 24 * 60 * 60 * 1000
    else if (u.indexOf("week") === 0 || u === "w") factor = 7 * 24 * 60 * 60 * 1000
    return new Date(nowMs + n * factor).toISOString()
  }

  function relativeResetIso(section, nowIso) {
    const nowMs = Date.parse(nowIso)
    if (!Number.isFinite(nowMs)) return null
    const m = /Resets in\s+(?:less than\s+)?(\d+(?:\.\d+)?)\s*(second|seconds|minute|minutes|min|m|hour|hours|h|day|days|d|week|weeks|w)/i.exec(section)
    return m ? addDuration(nowMs, m[1], m[2]) : null
  }

  function sectionBetween(text, startLabel, endLabel) {
    const start = text.toLowerCase().indexOf(startLabel.toLowerCase())
    if (start === -1) return ""
    const after = text.slice(start)
    const end = endLabel ? after.toLowerCase().indexOf(endLabel.toLowerCase(), startLabel.length) : -1
    return end === -1 ? after : after.slice(0, end)
  }

  function parseSettingsHtml(html, nowIso) {
    if (String(html || "").indexOf("Cloud Usage") === -1) return null
    const text = textFromHtml(html)
    const percentages = []
    const re = /(\d+(?:\.\d+)?)%\s*used/gi
    let match
    while ((match = re.exec(text)) && percentages.length < 3) {
      percentages.push(clampPercent(match[1]))
    }
    if (percentages.length < 2 || percentages[0] === null || percentages[1] === null) return null

    const resetMatches = String(html).match(/data-time="([^"]+)"/g) || []
    const resetValues = resetMatches.map(function (s) {
      const m = /data-time="([^"]+)"/.exec(s)
      return m && m[1] ? m[1] : null
    })

    const planMatch = /Cloud Usage\s+(Free|Pro|Max|Team)\b/i.exec(text)
    const sessionSection = sectionBetween(text, "Session usage", "Weekly usage")
    const weeklySection = sectionBetween(text, "Weekly usage", "Notify me")
    return {
      plan: planMatch ? planMatch[1] : null,
      sessionPercent: percentages[0],
      weeklyPercent: percentages[1],
      monthlyPercent: percentages.length > 2 ? percentages[2] : null,
      sessionResetsAt: resetValues[0] || relativeResetIso(sessionSection, nowIso),
      weeklyResetsAt: resetValues[1] || relativeResetIso(weeklySection, nowIso),
      source: "settings",
    }
  }

  function fetchSettingsUsage(ctx, cookie) {
    let resp
    try {
      resp = ctx.util.request({
        method: "GET",
        url: SETTINGS_URL,
        headers: {
          Accept: "text/html",
          Cookie: SESSION_COOKIE_NAME + "=" + cookie.value,
          "User-Agent": "OpenUsage",
        },
        timeoutMs: 10000,
      })
    } catch (e) {
      throw "Could not reach ollama.com. Check your connection."
    }

    if (resp.status === 302 || resp.status === 303 || resp.status === 307 || resp.status === 308) {
      throw "Ollama session expired. Update your session cookie."
    }
    if (ctx.util.isAuthStatus(resp.status)) throw "Ollama session expired. Update your session cookie."
    if (resp.status < 200 || resp.status >= 300) throw "Ollama settings request failed (HTTP " + resp.status + ")."

    const usage = parseSettingsHtml(resp.bodyText, ctx.nowIso)
    if (!usage) throw "Could not parse Ollama Cloud usage from settings."
    usage.source = cookie.source
    return usage
  }

  function formatPlan(value) {
    const plan = readString(value)
    if (!plan) return null
    return plan.charAt(0).toUpperCase() + plan.slice(1).toLowerCase()
  }

  function probe(ctx) {
    const cookie = loadSessionCookie(ctx)
    if (cookie) {
      return buildResult(ctx, fetchSettingsUsage(ctx, cookie))
    }

    const apiKey = loadApiKey(ctx)
    if (apiKey) {
      const headers = { Authorization: "Bearer " + apiKey, Accept: "application/json" }
      const apiUsage =
        parseApiUsage(requestJson(ctx, BALANCE_URL, headers)) ||
        parseApiUsage(requestJson(ctx, ACCOUNT_USAGE_URL, headers))
      if (apiUsage) {
        if (!apiUsage.plan) {
          apiUsage.plan = fetchAccountPlan(ctx, headers)
        }
        apiUsage.history = fetchUsageHistory(ctx, headers)
        return buildResult(ctx, apiUsage)
      }
    }

    throw "Ollama auth missing. Set OLLAMA_SESSION_COOKIE or sign in with Firefox."
  }

  function buildResult(ctx, usage) {
    const lines = []
    if (usage.sessionPercent != null) {
      const sessionOpts = {
        label: "Session",
        used: usage.sessionPercent,
        limit: 100,
        format: { kind: "percent" },
        periodDurationMs: SESSION_MS,
      }
      if (usage.sessionResetsAt) sessionOpts.resetsAt = usage.sessionResetsAt
      lines.push(ctx.line.progress(sessionOpts))
    }
    if (usage.weeklyPercent != null) {
      const weeklyOpts = {
        label: "Weekly",
        used: usage.weeklyPercent,
        limit: 100,
        format: { kind: "percent" },
        periodDurationMs: WEEK_MS,
      }
      if (usage.weeklyResetsAt) weeklyOpts.resetsAt = usage.weeklyResetsAt
      lines.push(ctx.line.progress(weeklyOpts))
    }
    if (usage.monthlyAllowance) {
      const monthlyOpts = {
        label: "Monthly",
        used: usage.monthlyAllowance.usedDollars,
        limit: usage.monthlyAllowance.limitDollars,
        format: { kind: "dollars" },
        periodDurationMs: usage.monthlyAllowance.periodDurationMs,
      }
      if (usage.monthlyAllowance.resetsAt) {
        monthlyOpts.resetsAt = usage.monthlyAllowance.resetsAt
      }
      lines.push(ctx.line.progress(monthlyOpts))
    } else if (usage.monthlyPercent != null) {
      lines.push(ctx.line.progress({
        label: "Monthly",
        used: usage.monthlyPercent,
        limit: 100,
        format: { kind: "percent" },
      }))
    }

    if (usage.purchasedCredits) {
      lines.push(ctx.line.text({ label: "Purchased Credits", value: usage.purchasedCredits }))
    }

    if (usage.history) {
      if (usage.history.today) {
        const opts = {
          label: "Today",
          value: formatUsageSummary(usage.history.today.costUsd, usage.history.today.tokens),
        }
        if (usage.history.today.modelBreakdown) opts.modelBreakdown = usage.history.today.modelBreakdown
        lines.push(ctx.line.text(opts))
      }
      if (usage.history.yesterday) {
        const opts = {
          label: "Yesterday",
          value: formatUsageSummary(usage.history.yesterday.costUsd, usage.history.yesterday.tokens),
        }
        if (usage.history.yesterday.modelBreakdown) opts.modelBreakdown = usage.history.yesterday.modelBreakdown
        lines.push(ctx.line.text(opts))
      }
      if (usage.history.last30) {
        const opts = {
          label: "Last 30 Days",
          value: formatUsageSummary(usage.history.last30.costUsd, usage.history.last30.tokens),
        }
        if (usage.history.last30.modelBreakdown) opts.modelBreakdown = usage.history.last30.modelBreakdown
        lines.push(ctx.line.text(opts))
        lines.push(ctx.line.text({
          label: "Requests",
          value: usage.history.last30.requests + " in 30 days",
        }))
      }
    }

    lines.push(ctx.line.text({ label: "Source", value: usage.source === "API" ? "Ollama API" : "Settings page" }))
    return {
      plan: formatPlan(usage.plan),
      lines,
    }
  }

  globalThis.__openusage_plugin = { id: "ollama", probe }
})()
