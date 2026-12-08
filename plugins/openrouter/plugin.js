(function () {
  const CREDITS_URL = "https://openrouter.ai/api/v1/credits";
  const KEY_URL = "https://openrouter.ai/api/v1/key";
  const KEYS_URL = "https://openrouter.ai/api/v1/keys";
  const ACTIVITY_URL = "https://openrouter.ai/api/v1/activity";
  const ACTIVITY_CACHE_TTL_MS = 60 * 60 * 1000;
  const KEYS_PAGE_SIZE = 100;
  const MAX_KEYS_PAGES = 50;
  const DAY_MS = 24 * 60 * 60 * 1000;
  const WEEK_MS = 7 * DAY_MS;
  let activityCache = null;
  const CONFIG_PATHS = [
    "~/.config/openusage/openrouter.json",
    "~/.config/openrouter/key.json",
  ];
  const ENV_NAMES = ["OPENROUTER_API_KEY", "OPENROUTER_KEY"];

  function readString(value) {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    return trimmed || null;
  }

  function readNumber(value) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim()) {
      const n = Number(value);
      return Number.isFinite(n) ? n : null;
    }
    return null;
  }

  function loadApiKeyFromConfig(ctx) {
    for (let i = 0; i < CONFIG_PATHS.length; i++) {
      const path = CONFIG_PATHS[i];
      try {
        if (!ctx.host.fs.exists(path)) continue;
        const text = ctx.host.fs.readText(path);
        if (!text) continue;
        const trimmed = text.trim();
        if (!trimmed) continue;
        if (trimmed.charAt(0) === "{") {
          const parsed = ctx.util.tryParseJson(trimmed);
          if (parsed && typeof parsed === "object") {
            const key =
              readString(parsed.apiKey) ||
              readString(parsed.api_key) ||
              readString(parsed.key);
            if (key) return key;
          }
        } else {
          return trimmed;
        }
      } catch (e) {
        ctx.host.log.warn("config read failed for " + path + ": " + String(e));
      }
    }
    return null;
  }

  function loadApiKeyFromEnv(ctx) {
    for (let i = 0; i < ENV_NAMES.length; i++) {
      const name = ENV_NAMES[i];
      let value = null;
      try {
        value = ctx.host.env.get(name);
      } catch (e) {
        ctx.host.log.warn("env read failed for " + name + ": " + String(e));
      }
      const key = readString(value);
      if (key) return key;
    }
    return null;
  }

  function loadApiKey(ctx) {
    const providerKey = ctx.util.providerApiKey && ctx.util.providerApiKey()
    if (providerKey) {
      ctx.host.log.info("api key loaded from provider account")
      return providerKey
    }
    return loadApiKeyFromConfig(ctx) || loadApiKeyFromEnv(ctx);
  }

  function requestJson(ctx, url, apiKey) {
    return ctx.util.request({
      method: "GET",
      url: url,
      headers: {
        Authorization: "Bearer " + apiKey,
        Accept: "application/json",
      },
      timeoutMs: 15000,
    });
  }

  function dataObject(ctx, resp) {
    if (!resp || resp.status < 200 || resp.status >= 300) return null;
    const json = ctx.util.tryParseJson(resp.bodyText);
    if (!json || typeof json !== "object") return null;
    const data = json.data;
    return data && typeof data === "object" ? data : null;
  }

  function formatUsd(ctx, dollars) {
    return "$" + String(ctx.fmt.dollars(Math.round(Math.max(0, dollars) * 100)));
  }

  function creditsLines(ctx, data) {
    const totalUsage = readNumber(data.total_usage);
    if (totalUsage === null) return [];
    const used = Math.max(0, totalUsage);
    const totalCredits = Math.max(0, readNumber(data.total_credits) || 0);
    const lines = [];
    if (totalCredits > 0) {
      lines.push(
        ctx.line.progress({
          label: "Credits",
          used: used,
          limit: totalCredits,
          format: { kind: "dollars" },
        }),
      );
    }
    lines.push(
      ctx.line.text({
        label: "Balance",
        value: formatUsd(ctx, Math.max(0, totalCredits - used)),
      }),
    );
    return lines;
  }

  function utcResetWindow(period, nowIso) {
    if (typeof period !== "string") return null;
    const nowMs = Date.parse(nowIso);
    const baseMs = Number.isFinite(nowMs) ? nowMs : Date.now();
    const d = new Date(baseMs);
    const y = d.getUTCFullYear();
    const m = d.getUTCMonth();
    const day = d.getUTCDate();

    if (period === "daily") {
      const start = Date.UTC(y, m, day);
      const end = start + DAY_MS;
      return { resetsAt: new Date(end).toISOString(), periodDurationMs: DAY_MS };
    }
    if (period === "weekly") {
      // OpenRouter weeks start on Monday UTC (ISO 8601).
      const dow = (d.getUTCDay() + 6) % 7;
      const start = Date.UTC(y, m, day - dow);
      const end = start + WEEK_MS;
      return { resetsAt: new Date(end).toISOString(), periodDurationMs: WEEK_MS };
    }
    if (period === "monthly") {
      const start = Date.UTC(y, m, 1);
      const end = Date.UTC(y, m + 1, 1);
      return { resetsAt: new Date(end).toISOString(), periodDurationMs: end - start };
    }
    return null;
  }

  function appendSpend(ctx, value, byokValue, label, lines) {
    const amount = readNumber(value);
    if (amount === null) return;
    const byok = readNumber(byokValue);
    let formatted = formatUsd(ctx, amount);
    if (byok !== null && byok > 0) {
      formatted += " · " + formatUsd(ctx, byok) + " BYOK";
    }
    lines.push(
      ctx.line.text({
        label: label,
        value: formatted,
      }),
    );
  }

  function makeProgressLine(ctx, label, used, limit, format, resetPeriod, explicitResetIso) {
    const opts = {
      label: label,
      used: Math.max(0, used),
      limit: limit,
      format: format,
    };
    const win = utcResetWindow(resetPeriod, ctx.nowIso);
    if (explicitResetIso && Number.isFinite(Date.parse(explicitResetIso))) {
      opts.resetsAt = explicitResetIso;
      if (win) opts.periodDurationMs = win.periodDurationMs;
    } else if (win) {
      opts.resetsAt = win.resetsAt;
      opts.periodDurationMs = win.periodDurationMs;
    }
    return ctx.line.progress(opts);
  }

  function fetchWorkspaceKeysSpend(ctx, apiKey) {
    let daily = 0;
    let weekly = 0;
    let monthly = 0;
    let byokDaily = 0;
    let byokWeekly = 0;
    let byokMonthly = 0;
    let sawAny = false;

    for (let page = 0; page < MAX_KEYS_PAGES; page++) {
      const offset = page * KEYS_PAGE_SIZE;
      const url =
        KEYS_URL +
        "?include_disabled=true&include_expired=true&offset=" +
        String(offset);
      let resp = null;
      try {
        resp = requestJson(ctx, url, apiKey);
      } catch (e) {
        ctx.host.log.warn("keys page request failed: " + String(e));
        return null;
      }
      if (!resp || resp.status < 200 || resp.status >= 300) return null;
      const json = ctx.util.tryParseJson(resp.bodyText);
      const list = json && Array.isArray(json.data) ? json.data : null;
      if (!list) return null;
      sawAny = true;

      for (let i = 0; i < list.length; i++) {
        const entry = list[i];
        if (!entry || typeof entry !== "object") continue;
        const d = readNumber(entry.usage_daily);
        const w = readNumber(entry.usage_weekly);
        const m = readNumber(entry.usage_monthly);
        if (d !== null && d > 0) daily += d;
        if (w !== null && w > 0) weekly += w;
        if (m !== null && m > 0) monthly += m;
        const bd = readNumber(entry.byok_usage_daily);
        const bw = readNumber(entry.byok_usage_weekly);
        const bm = readNumber(entry.byok_usage_monthly);
        if (bd !== null && bd > 0) byokDaily += bd;
        if (bw !== null && bw > 0) byokWeekly += bw;
        if (bm !== null && bm > 0) byokMonthly += bm;
      }

      if (list.length < KEYS_PAGE_SIZE) break;
    }

    if (!sawAny) return null;
    return {
      usage_daily: daily,
      usage_weekly: weekly,
      usage_monthly: monthly,
      byok_usage_daily: byokDaily,
      byok_usage_weekly: byokWeekly,
      byok_usage_monthly: byokMonthly,
    };
  }

  function formatCompactTokens(tokens) {
    if (!Number.isFinite(tokens) || tokens <= 0) return "0 tokens";
    if (tokens >= 1e9) return (tokens / 1e9).toFixed(1).replace(/\.0$/, "") + "B tokens";
    if (tokens >= 1e6) return (tokens / 1e6).toFixed(1).replace(/\.0$/, "") + "M tokens";
    if (tokens >= 1e3) return (tokens / 1e3).toFixed(1).replace(/\.0$/, "") + "K tokens";
    return Math.round(tokens) + " tokens";
  }

  function parseActivityDateKey(raw) {
    if (typeof raw !== "string") return null;
    const match = /^(\d{4}-\d{2}-\d{2})(?: (?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)?$/.exec(raw.trim());
    return match ? match[1] : null;
  }

  function parseActivityDays(json) {
    if (!json || typeof json !== "object" || !Array.isArray(json.data)) return null;
    const days = {};
    for (let i = 0; i < json.data.length; i++) {
      const row = json.data[i];
      if (!row || typeof row !== "object") return null;
      const dateKey = parseActivityDateKey(row.date);
      const model = readString(row.model);
      const spend = readNumber(row.usage);
      const promptTokens = readNumber(row.prompt_tokens);
      const completionTokens = readNumber(row.completion_tokens);
      if (
        !dateKey ||
        !model ||
        spend === null ||
        spend < 0 ||
        promptTokens === null ||
        promptTokens < 0 ||
        completionTokens === null ||
        completionTokens < 0
      ) {
        return null;
      }
      const byok = row.byok_usage_inference == null ? 0 : readNumber(row.byok_usage_inference);
      if (byok === null || byok < 0) return null;
      const reqs = row.requests == null ? 0 : readNumber(row.requests);
      if (reqs === null || reqs < 0) return null;

      const tokens = promptTokens + completionTokens;
      if (!days[dateKey]) {
        days[dateKey] = { spend: 0, byok: 0, tokens: 0, requests: 0, byModel: {} };
      }
      const bucket = days[dateKey];
      bucket.spend += spend;
      bucket.byok += byok;
      bucket.tokens += tokens;
      bucket.requests += reqs;
      if (!bucket.byModel[model]) {
        bucket.byModel[model] = { spend: 0, tokens: 0 };
      }
      bucket.byModel[model].spend += spend;
      bucket.byModel[model].tokens += tokens;
    }
    return days;
  }

  function fetchActivityDays(ctx, apiKey) {
    const nowMs = Date.parse(ctx.nowIso);
    const effectiveNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
    if (
      activityCache &&
      activityCache.apiKey === apiKey &&
      activityCache.days &&
      effectiveNowMs - activityCache.fetchedAtMs >= 0 &&
      effectiveNowMs - activityCache.fetchedAtMs < ACTIVITY_CACHE_TTL_MS
    ) {
      return activityCache.days;
    }

    try {
      const resp = requestJson(ctx, ACTIVITY_URL, apiKey);
      if (!resp || resp.status < 200 || resp.status >= 300) return null;
      const parsed = parseActivityDays(ctx.util.tryParseJson(resp.bodyText));
      if (!parsed) return null;
      activityCache = { apiKey: apiKey, fetchedAtMs: effectiveNowMs, days: parsed };
      return parsed;
    } catch (e) {
      ctx.host.log.warn("activity request failed: " + String(e));
      return null;
    }
  }

  function buildModelBreakdown(byModel, totalSpend, totalTokens) {
    const entries = Object.keys(byModel)
      .map(function (model) {
        return {
          model: model,
          tokens: Math.round(byModel[model].tokens),
          costUsd: byModel[model].spend > 0 ? Math.round(byModel[model].spend * 10000) / 10000 : undefined,
        };
      })
      .filter(function (entry) {
        return entry.tokens > 0 || (entry.costUsd && entry.costUsd > 0);
      });
    if (entries.length === 0) return undefined;
    entries.sort(function (a, b) {
      const costDiff = (b.costUsd || 0) - (a.costUsd || 0);
      if (costDiff !== 0) return costDiff;
      return b.tokens - a.tokens;
    });
    return entries.slice(0, 8).map(function (entry) {
      const pct =
        totalSpend > 0 && entry.costUsd
          ? (entry.costUsd / totalSpend) * 100
          : totalTokens > 0
            ? (entry.tokens / totalTokens) * 100
            : 0;
      return {
        model: entry.model,
        tokens: entry.tokens,
        costUsd: entry.costUsd,
        percent: Math.round(pct * 10) / 10,
      };
    });
  }

  function formatActivitySummary(ctx, spend, byok, tokens) {
    const parts = [formatUsd(ctx, spend)];
    if (byok > 0) parts.push(formatUsd(ctx, byok) + " BYOK");
    if (tokens > 0) parts.push(formatCompactTokens(tokens));
    return parts.join(" · ");
  }

  function appendActivityHistoryLines(ctx, activityDays, lines) {
    if (!activityDays || typeof activityDays !== "object") return;
    const nowMs = Date.parse(ctx.nowIso);
    const effectiveNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
    const todayDate = new Date(effectiveNowMs);
    const todayUtcMs = Date.UTC(
      todayDate.getUTCFullYear(),
      todayDate.getUTCMonth(),
      todayDate.getUTCDate(),
    );
    const yesterdayKey = new Date(todayUtcMs - DAY_MS).toISOString().slice(0, 10);
    const cutoffMs = todayUtcMs - 30 * DAY_MS;

    const yesterday = activityDays[yesterdayKey];
    if (yesterday && (yesterday.spend > 0 || yesterday.byok > 0 || yesterday.tokens > 0)) {
      lines.push(
        ctx.line.text({
          label: "Yesterday",
          value: formatActivitySummary(ctx, yesterday.spend, yesterday.byok, yesterday.tokens),
          modelBreakdown: buildModelBreakdown(yesterday.byModel, yesterday.spend, yesterday.tokens),
        }),
      );
    }

    let totalSpend = 0;
    let totalByok = 0;
    let totalTokens = 0;
    let totalRequests = 0;
    const mergedModels = {};
    const keys = Object.keys(activityDays);
    for (let i = 0; i < keys.length; i++) {
      const dateKey = keys[i];
      const dayMs = Date.parse(dateKey + "T00:00:00Z");
      if (!Number.isFinite(dayMs) || dayMs >= todayUtcMs || dayMs < cutoffMs) continue;
      const bucket = activityDays[dateKey];
      totalSpend += bucket.spend;
      totalByok += bucket.byok;
      totalTokens += bucket.tokens;
      totalRequests += bucket.requests;
      const models = Object.keys(bucket.byModel);
      for (let j = 0; j < models.length; j++) {
        const m = models[j];
        if (!mergedModels[m]) mergedModels[m] = { spend: 0, tokens: 0 };
        mergedModels[m].spend += bucket.byModel[m].spend;
        mergedModels[m].tokens += bucket.byModel[m].tokens;
      }
    }

    if (totalSpend > 0 || totalByok > 0 || totalTokens > 0) {
      lines.push(
        ctx.line.text({
          label: "Prior 30 Days",
          value: formatActivitySummary(ctx, totalSpend, totalByok, totalTokens),
          modelBreakdown: buildModelBreakdown(mergedModels, totalSpend, totalTokens),
        }),
      );
    }
    if (totalRequests > 0) {
      lines.push(
        ctx.line.text({
          label: "Requests",
          value: Math.round(totalRequests).toLocaleString("en-US") + " (30d)",
        }),
      );
    }
  }

  function keyMetrics(ctx, data, workspaceSpend) {
    const lines = [];
    const spendSource = workspaceSpend || data;
    appendSpend(ctx, spendSource.usage_daily, spendSource.byok_usage_daily, "Today", lines);
    appendSpend(ctx, spendSource.usage_weekly, spendSource.byok_usage_weekly, "This Week", lines);
    appendSpend(ctx, spendSource.usage_monthly, spendSource.byok_usage_monthly, "This Month", lines);
    const limit = readNumber(data.limit);
    if (limit !== null && limit > 0) {
      const remaining = Math.max(0, readNumber(data.limit_remaining) || 0);
      lines.push(
        makeProgressLine(
          ctx,
          "Key Limit",
          Math.max(0, limit - remaining),
          limit,
          { kind: "dollars" },
          data.limit_reset,
          null,
        ),
      );
    }
    const budget =
      data.effective_budget && typeof data.effective_budget === "object"
        ? data.effective_budget
        : null;
    if (budget) {
      const budgetLimit = readNumber(budget.limit_usd);
      const budgetSpend = readNumber(budget.spend_usd);
      if (budgetLimit !== null && budgetLimit > 0 && budgetSpend !== null) {
        lines.push(
          makeProgressLine(
            ctx,
            "Budget",
            budgetSpend,
            budgetLimit,
            { kind: "dollars" },
            budget.reset_interval,
            readString(budget.resets_at),
          ),
        );
      }
    }
    const freeReqs =
      data.free_model_daily_requests &&
      typeof data.free_model_daily_requests === "object"
        ? data.free_model_daily_requests
        : null;
    if (freeReqs) {
      const freeLimit = readNumber(freeReqs.limit);
      const freeUsed = readNumber(freeReqs.used);
      if (freeLimit !== null && freeLimit > 0 && freeUsed !== null) {
        lines.push(
          makeProgressLine(
            ctx,
            "Free Requests",
            freeUsed,
            freeLimit,
            { kind: "count", suffix: "requests" },
            "daily",
            null,
          ),
        );
      }
    }
    let plan = null;
    if (typeof data.is_free_tier === "boolean") {
      plan = data.is_free_tier ? "Free tier" : "Pay as you go";
    }
    return { plan: plan, lines: lines };
  }

  function probe(ctx) {
    const apiKey = loadApiKey(ctx);
    if (!apiKey) {
      throw "No OpenRouter API key. Set OPENROUTER_API_KEY or add ~/.config/openusage/openrouter.json.";
    }

    let creditsResp = null;
    let keyResp = null;
    try {
      creditsResp = requestJson(ctx, CREDITS_URL, apiKey);
    } catch (e) {
      ctx.host.log.warn("credits request failed: " + String(e));
    }
    try {
      keyResp = requestJson(ctx, KEY_URL, apiKey);
    } catch (e) {
      ctx.host.log.warn("key request failed: " + String(e));
    }

    const creditsAuthFail =
      creditsResp && ctx.util.isAuthStatus(creditsResp.status);
    const keyAuthFail = keyResp && ctx.util.isAuthStatus(keyResp.status);
    if (creditsAuthFail && keyAuthFail) {
      throw "OpenRouter API key invalid. Check your key at openrouter.ai/keys.";
    }

    const lines = [];
    let plan = null;

    const creditsData = creditsResp ? dataObject(ctx, creditsResp) : null;
    if (creditsData) {
      lines.push.apply(lines, creditsLines(ctx, creditsData));
    }

    const keyData = keyResp ? dataObject(ctx, keyResp) : null;
    if (keyData) {
      const isManagement = keyData.is_management_key === true;
      const workspaceSpend = isManagement
        ? fetchWorkspaceKeysSpend(ctx, apiKey)
        : null;
      const mapped = keyMetrics(ctx, keyData, workspaceSpend);
      if (mapped.plan) plan = mapped.plan;
      lines.push.apply(lines, mapped.lines);
      if (isManagement) {
        const activityDays = fetchActivityDays(ctx, apiKey);
        appendActivityHistoryLines(ctx, activityDays, lines);
      }
    }

    if (lines.length === 0) {
      throw "OpenRouter usage data unavailable. Try again later.";
    }

    return { plan: plan, lines: lines };
  }

  function _resetState() {
    activityCache = null;
  }

  globalThis.__openusage_plugin = { id: "openrouter", probe, _resetState };
})();
