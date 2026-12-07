(function () {
  const CREDITS_URL = "https://openrouter.ai/api/v1/credits";
  const KEY_URL = "https://openrouter.ai/api/v1/key";
  const KEYS_URL = "https://openrouter.ai/api/v1/keys";
  const KEYS_PAGE_SIZE = 100;
  const MAX_KEYS_PAGES = 50;
  const DAY_MS = 24 * 60 * 60 * 1000;
  const WEEK_MS = 7 * DAY_MS;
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
      const workspaceSpend =
        keyData.is_management_key === true
          ? fetchWorkspaceKeysSpend(ctx, apiKey)
          : null;
      const mapped = keyMetrics(ctx, keyData, workspaceSpend);
      if (mapped.plan) plan = mapped.plan;
      lines.push.apply(lines, mapped.lines);
    }

    if (lines.length === 0) {
      throw "OpenRouter usage data unavailable. Try again later.";
    }

    return { plan: plan, lines: lines };
  }

  globalThis.__openusage_plugin = { id: "openrouter", probe };
})();
