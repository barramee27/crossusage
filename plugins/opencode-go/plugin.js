(function () {
  const PROVIDER_ID = "opencode-go";
  const AUTH_PATH = "~/.local/share/opencode/auth.json";
  const DB_PATH = "~/.local/share/opencode/opencode.db";
  const USAGE_URL = "https://opencode.ai/zen/go/v1/usage";
  const GO_STATUS_URL = "https://opencode.ai/console/api/go/status";
  const PLAN_CACHE_TTL_MS = 60 * 60 * 1000;
  const LEGACY_CREDENTIALS_IMPORT_MIGRATION_ID = "20260805200742_import_legacy_credentials";
  const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
  const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
  const MONTH_MS = 30 * 24 * 60 * 60 * 1000;
  const PLACEHOLDER_RESET_TOLERANCE_MS = 2000;
  const LIMITS = {
    session: 12,
    weekly: 30,
    monthly: 60,
  };
  let planCache = null;

  const HISTORY_EXISTS_SQL = `
    SELECT 1 AS present
    FROM message
    WHERE json_valid(data)
      AND json_extract(data, '$.providerID') = 'opencode-go'
      AND json_extract(data, '$.role') = 'assistant'
      AND json_type(data, '$.cost') IN ('integer', 'real')
    LIMIT 1
  `;

  const HISTORY_ROWS_SQL = `
    SELECT
      CAST(COALESCE(json_extract(data, '$.time.created'), time_created) AS INTEGER) AS createdMs,
      CAST(json_extract(data, '$.cost') AS REAL) AS cost
    FROM message
    WHERE json_valid(data)
      AND json_extract(data, '$.providerID') = 'opencode-go'
      AND json_extract(data, '$.role') = 'assistant'
      AND json_type(data, '$.cost') IN ('integer', 'real')
  `;

  function readNumber(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  function readNowMs() {
    return Date.now();
  }

  function clampPercent(used, limit) {
    if (!Number.isFinite(used) || !Number.isFinite(limit) || limit <= 0)
      return 0;
    const percent = (used / limit) * 100;
    if (!Number.isFinite(percent)) return 0;
    return Math.round(Math.max(0, Math.min(100, percent)) * 10) / 10;
  }

  function toIso(ms) {
    if (!Number.isFinite(ms)) return null;
    return new Date(ms).toISOString();
  }

  function startOfUtcWeek(nowMs) {
    const date = new Date(nowMs);
    const offset = (date.getUTCDay() + 6) % 7;
    date.setUTCDate(date.getUTCDate() - offset);
    date.setUTCHours(0, 0, 0, 0);
    return date.getTime();
  }

  function startOfUtcMonth(nowMs) {
    const date = new Date(nowMs);
    return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1, 0, 0, 0, 0);
  }

  function startOfNextUtcMonth(nowMs) {
    const date = new Date(nowMs);
    return Date.UTC(
      date.getUTCFullYear(),
      date.getUTCMonth() + 1,
      1,
      0,
      0,
      0,
      0,
    );
  }

  function shiftMonth(year, month, delta) {
    const total = year * 12 + month + delta;
    return [Math.floor(total / 12), ((total % 12) + 12) % 12];
  }

  function anchorMonth(year, month, anchorDate) {
    const maxDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    return Date.UTC(
      year,
      month,
      Math.min(anchorDate.getUTCDate(), maxDay),
      anchorDate.getUTCHours(),
      anchorDate.getUTCMinutes(),
      anchorDate.getUTCSeconds(),
      anchorDate.getUTCMilliseconds(),
    );
  }

  function anchoredMonthBounds(nowMs, anchorMs) {
    if (!Number.isFinite(anchorMs)) {
      const startMs = startOfUtcMonth(nowMs);
      return { startMs, endMs: startOfNextUtcMonth(nowMs) };
    }

    const nowDate = new Date(nowMs);
    const anchorDate = new Date(anchorMs);
    let year = nowDate.getUTCFullYear();
    let month = nowDate.getUTCMonth();
    let startMs = anchorMonth(year, month, anchorDate);

    if (startMs > nowMs) {
      const previous = shiftMonth(year, month, -1);
      year = previous[0];
      month = previous[1];
      startMs = anchorMonth(year, month, anchorDate);
    }

    const next = shiftMonth(year, month, 1);
    return {
      startMs,
      endMs: anchorMonth(next[0], next[1], anchorDate),
    };
  }

  function sumRange(rows, startMs, endMs) {
    let total = 0;
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (row.createdMs < startMs || row.createdMs >= endMs) continue;
      total += row.cost;
    }
    return Math.round(total * 10000) / 10000;
  }

  function nextRollingReset(rows, nowMs) {
    const startMs = nowMs - FIVE_HOURS_MS;
    let oldest = null;
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (row.createdMs < startMs || row.createdMs >= nowMs) continue;
      if (oldest === null || row.createdMs < oldest) oldest = row.createdMs;
    }
    return toIso((oldest === null ? nowMs : oldest) + FIVE_HOURS_MS);
  }

  function queryRows(ctx, sql, dbPath) {
    try {
      const raw = ctx.host.sqlite.query(dbPath || DB_PATH, sql);
      const rows = Array.isArray(raw) ? raw : ctx.util.tryParseJson(raw);
      if (!Array.isArray(rows)) {
        ctx.host.log.warn("sqlite query returned non-array result");
        return { ok: false, rows: [] };
      }
      return { ok: true, rows };
    } catch (e) {
      ctx.host.log.warn("sqlite query failed: " + String(e));
      return { ok: false, rows: [] };
    }
  }

  function readNonEmptyString(value) {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    return trimmed || null;
  }

  function parseAuthEntry(entry) {
    if (!entry || typeof entry !== "object") return null;
    const apiKey = readNonEmptyString(entry.key);
    if (apiKey) {
      return { token: apiKey, kind: "apiKey", orgId: null };
    }
    const accessToken =
      readNonEmptyString(entry.access) ||
      readNonEmptyString(entry.accessToken) ||
      readNonEmptyString(entry.access_token);
    if (accessToken) {
      const orgId =
        readNonEmptyString(entry.orgId) ||
        readNonEmptyString(entry.org_id) ||
        readNonEmptyString(entry.organizationId) ||
        null;
      return { token: accessToken, kind: "oauth", orgId };
    }
    return null;
  }

  function loadAuthCredential(ctx) {
    const providerKey = ctx.util.providerApiKey && ctx.util.providerApiKey();
    if (providerKey) {
      ctx.host.log.info("api key loaded from provider account");
      return { token: providerKey, kind: "apiKey", orgId: null };
    }
    const dbResult = loadGoKeyFromDatabases(ctx);
    if (dbResult.credential) return dbResult.credential;
    if (dbResult.imported) return null;

    if (ctx.host.fs.exists(AUTH_PATH)) {
      try {
        const text = ctx.host.fs.readText(AUTH_PATH);
        const parsed = ctx.util.tryParseJson(text);
        if (!parsed || typeof parsed !== "object") {
          ctx.host.log.warn("opencode auth file is not valid json");
        } else {
          const goEntry = parseAuthEntry(parsed[PROVIDER_ID]);
          if (goEntry) return goEntry;
          const consoleEntry = parseAuthEntry(parsed.opencode);
          if (consoleEntry && consoleEntry.kind === "oauth") return consoleEntry;
        }
      } catch (e) {
        ctx.host.log.warn("opencode auth read failed: " + String(e));
      }
    }

    try {
      const envKey = readNonEmptyString(ctx.host.env && ctx.host.env.get("OPENCODE_API_KEY"));
      if (envKey) return { token: envKey, kind: "apiKey", orgId: null };
    } catch (e) {
      ctx.host.log.warn("opencode env read failed: " + String(e));
    }

    return null;
  }

  function loadGoKeyFromDatabases(ctx) {
    const migrationSql =
      "SELECT 1 AS present FROM migration WHERE id = '" +
      LEGACY_CREDENTIALS_IMPORT_MIGRATION_ID +
      "' LIMIT 1";
    const sql =
      "SELECT json_extract(value,'$.key') AS key, json_extract(value,'$.access') AS access, COALESCE(json_extract(value,'$.orgId'), json_extract(value,'$.org_id')) AS orgId FROM credential WHERE integration_id IN ('opencode-go', 'opencode') AND (active IS NULL OR active = 1) ORDER BY CASE WHEN integration_id = 'opencode-go' THEN 0 ELSE 1 END, active DESC, time_updated DESC, id DESC LIMIT 1";
    const paths = [DB_PATH, DB_PATH.replace(/opencode\.db$/, "opencode-next.db")];
    let anyImported = false;
    for (let i = 0; i < paths.length; i += 1) {
      if (!ctx.host.fs.exists(paths[i])) continue;
      const migrationResult = queryRows(ctx, migrationSql, paths[i]);
      const imported = migrationResult.ok && migrationResult.rows.length > 0;
      if (imported) anyImported = true;
      const result = queryRows(ctx, sql, paths[i]);
      const row = result.ok && result.rows[0];
      if (!row || typeof row !== "object") continue;
      const key = readNonEmptyString(row.key || row["json_extract(value,'$.key')"]);
      if (key) {
        return { imported, credential: { token: key, kind: "apiKey", orgId: null } };
      }
      const access = readNonEmptyString(row.access || row["json_extract(value,'$.access')"]);
      if (access) {
        const orgId = readNonEmptyString(row.orgId) || null;
        return { imported, credential: { token: access, kind: "oauth", orgId } };
      }
    }
    return { imported: anyImported, credential: null };
  }

  function hasHistory(ctx) {
    const result = queryRows(ctx, HISTORY_EXISTS_SQL);
    if (!result.ok) return { ok: false, present: false };
    return { ok: true, present: result.rows.length > 0 };
  }

  function loadHistory(ctx) {
    const result = queryRows(ctx, HISTORY_ROWS_SQL);
    if (!result.ok) return result;

    const rows = [];
    for (let i = 0; i < result.rows.length; i += 1) {
      const row = result.rows[i];
      if (!row || typeof row !== "object") continue;
      const createdMs = readNumber(row.createdMs);
      const cost = readNumber(row.cost);
      if (createdMs === null || createdMs <= 0) continue;
      if (cost === null || cost < 0) continue;
      rows.push({ createdMs, cost });
    }

    return { ok: true, rows };
  }

  function buildProgressLines(ctx, rows, nowMs) {
    const sessionStartMs = nowMs - FIVE_HOURS_MS;
    const weeklyStartMs = startOfUtcWeek(nowMs);
    const weeklyEndMs = weeklyStartMs + WEEK_MS;
    let earliestMs = null;
    for (let i = 0; i < rows.length; i += 1) {
      const createdMs = rows[i].createdMs;
      if (!Number.isFinite(createdMs)) continue;
      if (earliestMs === null || createdMs < earliestMs) earliestMs = createdMs;
    }
    const monthBounds = anchoredMonthBounds(nowMs, earliestMs);
    const monthlyStartMs = monthBounds.startMs;
    const monthlyEndMs = monthBounds.endMs;

    const sessionCost = sumRange(rows, sessionStartMs, nowMs);
    const weeklyCost = sumRange(rows, weeklyStartMs, weeklyEndMs);
    const monthlyCost = sumRange(rows, monthlyStartMs, monthlyEndMs);

    return [
      ctx.line.progress({
        label: "Session",
        used: clampPercent(sessionCost, LIMITS.session),
        limit: 100,
        format: { kind: "percent" },
        resetsAt: nextRollingReset(rows, nowMs),
        periodDurationMs: FIVE_HOURS_MS,
      }),
      ctx.line.progress({
        label: "Weekly",
        used: clampPercent(weeklyCost, LIMITS.weekly),
        limit: 100,
        format: { kind: "percent" },
        resetsAt: toIso(weeklyEndMs),
        periodDurationMs: WEEK_MS,
      }),
      ctx.line.progress({
        label: "Monthly",
        used: clampPercent(monthlyCost, LIMITS.monthly),
        limit: 100,
        format: { kind: "percent" },
        resetsAt: toIso(monthlyEndMs),
        periodDurationMs: monthlyEndMs - monthlyStartMs,
      }),
    ];
  }

  function buildSoftEmptyLines(ctx) {
    return [
      ctx.line.badge({
        label: "Status",
        text: "No usage data",
        color: "#a3a3a3",
      }),
    ];
  }

  function clampReportedPercent(value) {
    const n = readNumber(value);
    if (n === null) return null;
    return Math.round(Math.max(0, Math.min(100, n)) * 10) / 10;
  }

  function readHeaderValue(headers, name) {
    if (!headers || typeof headers !== "object") return null;
    const target = name.toLowerCase();
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === target && typeof headers[key] === "string") {
        return headers[key];
      }
    }
    return null;
  }

  function parseReferenceTimeMs(resp, fallbackMs) {
    const dateHeader = readHeaderValue(resp && resp.headers, "date");
    if (dateHeader) {
      const parsed = Date.parse(dateHeader.trim());
      if (Number.isFinite(parsed)) return parsed;
    }
    return fallbackMs;
  }

  function mapGoPlanName(product) {
    switch (product) {
      case "go":
        return "Go";
      case "go-plus":
        return "Go Plus";
      case "go-teams":
        return "Go Teams";
      default:
        return null;
    }
  }

  function fetchGoPlan(ctx, credential) {
    if (!credential || credential.kind !== "oauth") return "Go";
    const nowMs = readNowMs();
    const cacheKey = credential.token + "|" + String(credential.orgId || "");
    if (
      planCache &&
      planCache.key === cacheKey &&
      nowMs - planCache.fetchedAtMs >= 0 &&
      nowMs - planCache.fetchedAtMs < PLAN_CACHE_TTL_MS
    ) {
      return planCache.plan || "Go";
    }

    let plan = null;
    try {
      const headers = {
        Authorization: "Bearer " + credential.token,
        Accept: "application/json",
      };
      if (credential.orgId) {
        headers["x-org-id"] = credential.orgId;
      }
      const resp = ctx.host.http.request({
        method: "GET",
        url: GO_STATUS_URL,
        headers,
        timeoutMs: 10000,
      });
      if (resp && resp.status >= 200 && resp.status < 300) {
        const parsed = ctx.util.tryParseJson(resp.bodyText);
        plan = mapGoPlanName(parsed && parsed.product);
      }
    } catch (e) {
      ctx.host.log.warn("OpenCode Go plan lookup failed: " + String(e));
    }
    if (plan !== null) {
      planCache = { key: cacheKey, fetchedAtMs: nowMs, plan };
      return plan;
    }
    return "Go";
  }

  function fetchGoMeters(ctx, credential) {
    const capturedAtMs = readNowMs();
    const headers = {
      Authorization: "Bearer " + credential.token,
      Accept: "application/json",
    };
    if (credential.orgId) {
      headers["x-opencode-org-id"] = credential.orgId;
    }
    let resp;
    try {
      resp = ctx.host.http.request({
        method: "GET",
        url: USAGE_URL,
        headers,
        timeoutMs: 15000,
      });
    } catch (e) {
      ctx.host.log.error("Go usage API unreachable: " + String(e));
      throw "OpenCode Go usage API unreachable. Check your connection.";
    }

    const status = readNumber(resp && resp.status);
    const bodyText = resp && typeof resp.bodyText === "string" ? resp.bodyText : "";
    const parsed = ctx.util.tryParseJson(bodyText);
    const errorType =
      parsed && parsed.error && typeof parsed.error.type === "string"
        ? parsed.error.type.trim()
        : "";

    if (status === 401) {
      throw "OpenCode Go key was rejected. Log into OpenCode Go again.";
    }
    if (status === 403 && errorType === "EntitlementError") {
      throw credential.kind === "oauth"
        ? "No OpenCode Go subscription on this account."
        : "No OpenCode Go subscription on this key.";
    }
    if (status === null || status < 200 || status >= 300) {
      throw "OpenCode Go usage API failed (HTTP " + String(status) + ").";
    }
    if (!parsed || typeof parsed !== "object" || !parsed.usage || typeof parsed.usage !== "object") {
      throw "OpenCode Go usage API returned an invalid response.";
    }

    const referenceTimeMs = parseReferenceTimeMs(resp, capturedAtMs);
    const windows = [
      { key: "rolling", label: "Session", periodMs: FIVE_HOURS_MS, dropsPlaceholderReset: true },
      { key: "weekly", label: "Weekly", periodMs: WEEK_MS, dropsPlaceholderReset: false },
      { key: "monthly", label: "Monthly", periodMs: MONTH_MS, dropsPlaceholderReset: false },
    ];
    const lines = [];
    for (let i = 0; i < windows.length; i += 1) {
      const spec = windows[i];
      const raw = parsed.usage[spec.key];
      if (!raw || typeof raw !== "object") {
        throw "OpenCode Go usage API returned an invalid response.";
      }
      const percent = clampReportedPercent(raw.percent);
      if (percent === null) {
        throw "OpenCode Go usage API returned an invalid response.";
      }
      const rawResetsAt =
        typeof raw.resetsAt === "string" && raw.resetsAt.trim() ? raw.resetsAt.trim() : null;
      const reportedResetMs = rawResetsAt ? Date.parse(rawResetsAt) : NaN;
      if (!rawResetsAt || !Number.isFinite(reportedResetMs)) {
        throw "OpenCode Go usage API returned an invalid response.";
      }
      let resetsAt = new Date(reportedResetMs).toISOString();
      if (spec.dropsPlaceholderReset && percent === 0) {
        const distanceFromFullPeriodMs = Math.abs(
          reportedResetMs - referenceTimeMs - spec.periodMs,
        );
        if (distanceFromFullPeriodMs <= PLACEHOLDER_RESET_TOLERANCE_MS) {
          resetsAt = null;
        }
      }
      const progressOpts = {
        label: spec.label,
        used: percent,
        limit: 100,
        format: { kind: "percent" },
        resetsAt,
        periodDurationMs: spec.periodMs,
      };
      if (spec.dropsPlaceholderReset) {
        progressOpts.sessionStartSignal = "missingResetDate";
      }
      lines.push(ctx.line.progress(progressOpts));
    }
    return lines;
  }

  function probe(ctx) {
    const credential = loadAuthCredential(ctx);
    if (credential) {
      const lines = fetchGoMeters(ctx, credential);
      const plan = fetchGoPlan(ctx, credential);
      return { plan, lines };
    }

    const history = hasHistory(ctx);
    if (!history.ok || !history.present) {
      throw "OpenCode Go not detected. Log in with OpenCode Go or use it locally first.";
    }

    const rowsResult = loadHistory(ctx);
    if (!rowsResult.ok) {
      return { plan: "Go", lines: buildSoftEmptyLines(ctx) };
    }

    return {
      plan: "Go",
      lines: buildProgressLines(ctx, rowsResult.rows, readNowMs()),
    };
  }

  function _resetState() {
    planCache = null;
  }

  globalThis.__openusage_plugin = { id: PROVIDER_ID, probe, _resetState };
})();
