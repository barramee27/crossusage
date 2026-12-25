globalThis.__OPENUSAGE_PLUGIN_REGISTRATION_ID__ = "cursor-nightly";
(function () {
  const KEYCHAIN_ACCESS_TOKEN_SERVICE = "cursor-access-token"
  const KEYCHAIN_REFRESH_TOKEN_SERVICE = "cursor-refresh-token"
  const BASE_URL = "https://api2.cursor.sh"
  const USAGE_URL = BASE_URL + "/aiserver.v1.DashboardService/GetCurrentPeriodUsage"
  const GROK_BOT_USAGE_URL = BASE_URL + "/aiserver.v1.DashboardService/GetSandUsageStatus"
  const GROK_BOT_PERIOD_MS = 7 * 24 * 60 * 60 * 1000
  const PLAN_URL = BASE_URL + "/aiserver.v1.DashboardService/GetPlanInfo"
  const REFRESH_URL = BASE_URL + "/oauth/token"
  const CREDITS_URL = BASE_URL + "/aiserver.v1.DashboardService/GetCreditGrantsBalance"
  const COMPLAT_CREDIT_BALANCE_URL =
    BASE_URL + "/aiserver.v1.DashboardService/GetComplatCreditBalance"
  const USAGE_LIMIT_GRANTS_URL =
    BASE_URL + "/aiserver.v1.DashboardService/GetUsageLimitStatusAndActiveGrants"
  const USAGE_STATUS_URL = "https://cursor.com/api/dashboard/v2/usage-status?scope=user"
  const REST_USAGE_URL = "https://cursor.com/api/usage"
  const REST_USAGE_SUMMARY_URL = "https://cursor.com/api/usage-summary"
  const STRIPE_URL = "https://cursor.com/api/auth/stripe"
  const CLIENT_ID = "KbZUR41cY7W6zRSdpSUJ7I7mLYBKOCmB"
  /** Must match `buildDevMockProviderCredentials` when `VITE_PROVIDER_ACCOUNT_DEV_MOCK` is enabled. */
  const CROSSUSAGE_DEV_MOCK_ACCESS = "crossusage-dev-mock-access-token"
  const CROSSUSAGE_DEV_MOCK_REFRESH = "crossusage-dev-mock-refresh-token"
  const CROSSUSAGE_DEV_MOCK_SESSION_PREFIX = "crossusage-dev-mock-session:"
  const REFRESH_BUFFER_MS = 5 * 60 * 1000 // refresh 5 minutes before expiration
  const LOGIN_HINT = "Sign in via Cursor app or run `agent login`."
  /** Connect RPC (api2.cursor.sh) — short product UA. */
  const CONNECT_CLIENT_USER_AGENT = "Cursor/1.0.0"
  /** cursor.com web dashboard style (some endpoints reject non-browser UAs). */
  const CURSOR_WEB_USER_AGENT =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
  const CONNECT_USAGE_FALLBACK_FAILED_MSG =
    "Cursor Connect API rejected usage (HTTP 400/403), and cursor.com/api/usage had no usable data " +
    "(no request limits or plan usage). Open Cursor, sign in again, update the app, then retry. " +
    LOGIN_HINT

  function extractConnectUsageErrorDetail(ctx, bodyText) {
    var j = ctx.util.tryParseJson(bodyText)
    if (!j || typeof j !== "object") return null
    if (typeof j.message === "string" && j.message.length > 0 && j.message !== "Error") {
      return j.message.trim()
    }
    if (Array.isArray(j.details)) {
      for (var i = 0; i < j.details.length; i++) {
        var d = j.details[i]
        if (!d || typeof d !== "object") continue
        if (d.debug && d.debug.details && typeof d.debug.details.detail === "string") {
          return d.debug.details.detail.trim()
        }
        if (d.debug && typeof d.debug.detail === "string") return d.debug.detail.trim()
      }
    }
    return null
  }

  function buildConnectFallbackFailedMessage(connectDetail) {
    if (
      connectDetail &&
      String(connectDetail).indexOf("Usage summary is not enabled") >= 0
    ) {
      return (
        "Cursor reports \"Usage summary is not enabled\" for this account (GetCurrentPeriodUsage is gated off). " +
        "CrossUsage tried alternate APIs and cursor.com; check usage in the Cursor app (Settings → Account). " +
        LOGIN_HINT
      )
    }
    return CONNECT_USAGE_FALLBACK_FAILED_MSG
  }

  /**
   * Map undocumented GetUsageLimitStatusAndActiveGrants JSON toward GetCurrentPeriodUsage shape.
   */
  function normalizeLimitGrantsToUsageShape(raw) {
    if (!raw || typeof raw !== "object") return null
    var u = raw
    if (u.data && typeof u.data === "object") u = u.data
    if (u.result && typeof u.result === "object" && !u.planUsage && u.result.planUsage) {
      u = u.result
    }
    if (u.usage && typeof u.usage === "object") {
      if (u.usage.planUsage && !u.planUsage) {
        u = Object.assign({}, u.usage, { planUsage: u.usage.planUsage })
      } else if (!u.planUsage) {
        u = u.usage
      }
    }
    if (u.planUsage && typeof u.planUsage === "object") {
      coerceUsageNumbers(u)
      return u
    }
    if (u.limitStatus && typeof u.limitStatus === "object") {
      var ls = u.limitStatus
      var pu = {}
      if (ls.limit != null) pu.limit = ls.limit
      if (ls.remaining != null) pu.remaining = ls.remaining
      if (ls.totalSpend != null) pu.totalSpend = ls.totalSpend
      if (ls.totalPercentUsed != null) pu.totalPercentUsed = ls.totalPercentUsed
      if (Object.keys(pu).length > 0) {
        return { enabled: true, planUsage: pu }
      }
    }
    var pct = readFiniteNumber(u.totalPercentUsed)
    if (Number.isFinite(pct)) {
      return { enabled: true, planUsage: { totalPercentUsed: pct } }
    }
    return null
  }

  const CURSOR_STATE_DB_REL = "Cursor/User/globalStorage/state.vscdb"
  const CURSOR_NIGHTLY_STATE_DB_REL = "Cursor Nightly/User/globalStorage/state.vscdb"
  const CURSOR_STATE_DB_FALLBACK =
    "~/Library/Application Support/Cursor/User/globalStorage/state.vscdb"

  function cursorBaseProviderId(ctx) {
    if (ctx.account && ctx.account.baseProviderId) {
      return String(ctx.account.baseProviderId)
    }
    return globalThis.__OPENUSAGE_PLUGIN_REGISTRATION_ID__ || "cursor"
  }

  function getCursorDbPath(ctx) {
    try {
      if (
        ctx.host.cursorPaths &&
        typeof ctx.host.cursorPaths.resolveStateDb === "function"
      ) {
        var resolved = ctx.host.cursorPaths.resolveStateDb()
        if (resolved) return resolved
      }
    } catch (e) {
      ctx.host.log.warn("cursorPaths.resolveStateDb failed: " + String(e))
    }
    if (
      ctx.host.fs &&
      typeof ctx.host.fs.firstExistingAppSupport === "function"
    ) {
      var rel =
        cursorBaseProviderId(ctx) === "cursor-nightly"
          ? CURSOR_NIGHTLY_STATE_DB_REL
          : CURSOR_STATE_DB_REL
      var found = ctx.host.fs.firstExistingAppSupport(rel)
      if (found) return found
    }
    return CURSOR_STATE_DB_FALLBACK
  }

  function readStateValue(ctx, key) {
    try {
      const dbPath = getCursorDbPath(ctx)
      const sql =
        "SELECT value FROM ItemTable WHERE key = '" + key + "' LIMIT 1;"
      const json = ctx.host.sqlite.query(dbPath, sql)
      const rows = ctx.util.tryParseJson(json)
      if (!Array.isArray(rows)) {
        throw new Error("sqlite returned invalid json")
      }
      if (rows.length > 0 && rows[0].value) {
        return rows[0].value
      }
    } catch (e) {
      ctx.host.log.warn("sqlite read failed for " + key + ": " + String(e))
    }
    return null
  }

  function writeStateValue(ctx, key, value) {
    try {
      const dbPath = getCursorDbPath(ctx)
      // Escape single quotes in value for SQL
      const escaped = String(value).replace(/'/g, "''")
      const sql =
        "INSERT OR REPLACE INTO ItemTable (key, value) VALUES ('" +
        key +
        "', '" +
        escaped +
        "');"
      ctx.host.sqlite.exec(dbPath, sql)
      return true
    } catch (e) {
      ctx.host.log.warn("sqlite write failed for " + key + ": " + String(e))
      return false
    }
  }

  function readKeychainValue(ctx, service) {
    if (!ctx.host.keychain || typeof ctx.host.keychain.readGenericPassword !== "function") {
      return null
    }
    try {
      const value = ctx.host.keychain.readGenericPassword(service)
      if (typeof value !== "string") return null
      const trimmed = value.trim()
      return trimmed || null
    } catch (e) {
      ctx.host.log.info("keychain read failed for " + service + ": " + String(e))
      return null
    }
  }

  function writeKeychainValue(ctx, service, value) {
    if (!ctx.host.keychain || typeof ctx.host.keychain.writeGenericPassword !== "function") {
      ctx.host.log.warn("keychain write unsupported")
      return false
    }
    try {
      ctx.host.keychain.writeGenericPassword(service, String(value))
      return true
    } catch (e) {
      ctx.host.log.warn("keychain write failed for " + service + ": " + String(e))
      return false
    }
  }

  // Cursor 3.2x+ keeps the desktop app's own tokens encrypted in state.vscdb as
  // "cursor-safe-storage:v1:<base64>" (Electron safeStorage). That is ciphertext, not a
  // token: sent to the API it is rejected as "not logged in". `agent login` (Cursor CLI)
  // writes tokens to <app data>/Cursor/auth.json (or ~/.config/cursor/auth.json on
  // case-sensitive Linux). On Windows (Cursor CLI 2026.11.22+), auth.json holds
  // {"storedIn":"os-secret-store"} and the tokens live in sibling auth.dpapi
  // ({"version":1,"dpapi":"<base64>"}, CurrentUser DPAPI, no entropy).
  const ENCRYPTED_AUTH_PREFIX = "cursor-safe-storage:"
  const CLI_AUTH_FILES = ["Cursor/auth.json", "cursor/auth.json"]
  const ENCRYPTED_AUTH_MESSAGE =
    "Cursor keeps its sign-in encrypted, which CrossUsage cannot read. Run `agent login` (Cursor CLI), then refresh."
  const OS_SECRET_STORE_AUTH_MESSAGE =
    "Cursor CLI keeps its sign-in in the OS secret store (auth.dpapi / keyring), which CrossUsage could not decrypt. Check your OS user session or add the account manually in Settings."

  function isEncryptedAuthValue(value) {
    return typeof value === "string" && value.trim().indexOf(ENCRYPTED_AUTH_PREFIX) === 0
  }

  // The Cursor CLI login belongs to the stable app. This file is also bundled as the
  // Nightly plugin (generated from this one), so Nightly must opt out here.
  function isNightly(ctx) {
    return cursorBaseProviderId(ctx) === "cursor-nightly"
  }

  function encryptedAuthMessage(ctx) {
    return isNightly(ctx)
      ? "Cursor Nightly keeps its sign-in encrypted, which CrossUsage cannot read."
      : ENCRYPTED_AUTH_MESSAGE
  }

  function parseCliTokensObject(parsed) {
    if (!parsed || typeof parsed !== "object") return null
    const accessToken = typeof parsed.accessToken === "string" ? parsed.accessToken.trim() : ""
    const refreshToken = typeof parsed.refreshToken === "string" ? parsed.refreshToken.trim() : ""
    if (!accessToken && !refreshToken) return null
    return { accessToken: accessToken || null, refreshToken: refreshToken || null }
  }

  function stripUtf8Bom(text) {
    return typeof text === "string" ? text.replace(/^\uFEFF/, "") : ""
  }

  function readCliAuthDpapi(ctx, authJsonPath) {
    const dpapiPath = String(authJsonPath || "").replace(/auth\.json$/i, "auth.dpapi")
    if (!dpapiPath || dpapiPath === authJsonPath) return null
    if (!ctx.host.fs || typeof ctx.host.fs.exists !== "function" || !ctx.host.fs.exists(dpapiPath)) {
      return null
    }
    if (!ctx.host.crypto || typeof ctx.host.crypto.unprotectDpapi !== "function") {
      return null
    }
    try {
      const envelope = ctx.util.tryParseJson(stripUtf8Bom(ctx.host.fs.readText(dpapiPath)))
      if (!envelope || typeof envelope !== "object" || envelope.version !== 1) {
        ctx.host.log.warn("cursor cli auth.dpapi has unsupported envelope shape")
        return null
      }
      const b64 = typeof envelope.dpapi === "string" ? envelope.dpapi.trim() : ""
      if (!b64) return null
      const plaintext = ctx.host.crypto.unprotectDpapi(b64)
      const parsed = ctx.util.tryParseJson(stripUtf8Bom(plaintext))
      return parseCliTokensObject(parsed)
    } catch (e) {
      ctx.host.log.warn("cursor cli auth.dpapi decrypt failed: " + String(e))
      return null
    }
  }

  function readCliAuthFile(ctx) {
    if (isNightly(ctx)) return null
    try {
      if (!ctx.host.fs || typeof ctx.host.fs.firstExistingAppSupport !== "function") return null
      var path = null
      for (var i = 0; i < CLI_AUTH_FILES.length; i++) {
        path = ctx.host.fs.firstExistingAppSupport(CLI_AUTH_FILES[i])
        if (path) break
      }
      if (!path) return null
      const parsed = ctx.util.tryParseJson(stripUtf8Bom(ctx.host.fs.readText(path)))
      if (!parsed || typeof parsed !== "object") return null
      if (parsed.signedOut === true) return null
      const direct = parseCliTokensObject(parsed)
      if (direct) return direct
      if (typeof parsed.storedIn === "string" && parsed.storedIn.trim() === "os-secret-store") {
        const dpapiTokens = readCliAuthDpapi(ctx, path)
        if (dpapiTokens) return dpapiTokens
        return { osSecretStoreUnreadable: true }
      }
      return null
    } catch (e) {
      ctx.host.log.warn("cursor cli auth file read failed: " + String(e))
      return null
    }
  }

  function loadAuthState(ctx) {
    const injected = readInjectedCredential(ctx)
    if (injected) return injected

    let sqliteAccessToken = readStateValue(ctx, "cursorAuth/accessToken")
    let sqliteRefreshToken = readStateValue(ctx, "cursorAuth/refreshToken")
    const encryptedAtRest = isEncryptedAuthValue(sqliteAccessToken) || isEncryptedAuthValue(sqliteRefreshToken)
    if (isEncryptedAuthValue(sqliteAccessToken)) sqliteAccessToken = null
    if (isEncryptedAuthValue(sqliteRefreshToken)) sqliteRefreshToken = null
    if (encryptedAtRest) ctx.host.log.info("state.vscdb auth is encrypted at rest; ignoring it")
    const sqliteMembershipTypeRaw = readStateValue(ctx, "cursorAuth/stripeMembershipType")
    const sqliteMembershipType = typeof sqliteMembershipTypeRaw === "string"
      ? sqliteMembershipTypeRaw.trim().toLowerCase()
      : null

    const keychainAccessToken = readKeychainValue(ctx, KEYCHAIN_ACCESS_TOKEN_SERVICE)
    const keychainRefreshToken = readKeychainValue(ctx, KEYCHAIN_REFRESH_TOKEN_SERVICE)

    const sqliteSubject = getTokenSubject(ctx, sqliteAccessToken)
    const keychainSubject = getTokenSubject(ctx, keychainAccessToken)
    const hasDifferentSubjects = !!sqliteSubject && !!keychainSubject && sqliteSubject !== keychainSubject
    const sqliteLooksFree = sqliteMembershipType === "free"

    if (sqliteAccessToken || sqliteRefreshToken) {
      if ((keychainAccessToken || keychainRefreshToken) && sqliteLooksFree && hasDifferentSubjects) {
        ctx.host.log.info("sqlite auth looks free and differs from keychain account; preferring keychain token")
        return {
          accessToken: keychainAccessToken,
          refreshToken: keychainRefreshToken,
          source: "keychain",
        }
      }

      return {
        accessToken: sqliteAccessToken,
        refreshToken: sqliteRefreshToken,
        source: "sqlite",
      }
    }

    if (keychainAccessToken || keychainRefreshToken) {
      return {
        accessToken: keychainAccessToken,
        refreshToken: keychainRefreshToken,
        source: "keychain",
      }
    }

    const cliAuth = readCliAuthFile(ctx)
    if (cliAuth && (cliAuth.accessToken || cliAuth.refreshToken)) {
      return {
        accessToken: cliAuth.accessToken,
        refreshToken: cliAuth.refreshToken,
        source: "cli-file",
      }
    }

    return {
      accessToken: null,
      refreshToken: null,
      source: null,
      encryptedAtRest: encryptedAtRest,
      cliOsSecretStoreUnreadable: !!(cliAuth && cliAuth.osSecretStoreUnreadable),
    }
  }

  function readInjectedCredential(ctx) {
    try {
      if (!ctx.host.credentials || typeof ctx.host.credentials.get !== "function") return null
      const raw = ctx.host.credentials.get()
      if (!raw) return null
      const credential = ctx.util.tryParseJson(String(raw))
      if (!credential) return null
      const accessToken = String(credential.accessToken || credential.sessionKey || "").trim()
      const refreshToken = String(credential.refreshToken || "").trim()
      if (!accessToken && !refreshToken) return null
      return {
        accessToken: accessToken || null,
        refreshToken: refreshToken || null,
        source: "provider-account",
      }
    } catch (e) {
      ctx.host.log.warn("provider account credential read failed: " + String(e))
      return null
    }
  }

  function isCrossusageDevMockCredential(accessToken, refreshToken) {
    const at = accessToken ? String(accessToken).trim() : ""
    const rt = refreshToken ? String(refreshToken).trim() : ""
    if (at === CROSSUSAGE_DEV_MOCK_ACCESS) return true
    if (rt === CROSSUSAGE_DEV_MOCK_REFRESH) return true
    if (at.indexOf(CROSSUSAGE_DEV_MOCK_SESSION_PREFIX) === 0) return true
    return false
  }

  function buildCrossusageDevMockProbeOutput(ctx) {
    ctx.host.log.info("crossusage dev mock: skipping Cursor API (no network)")
    // Labels must match plugin.json manifest lines so tray + overview filters never go empty.
    return {
      plan: "Dev mock",
      lines: [
        ctx.line.text({
          label: "Data source",
          value: "Mock (CrossUsage dev)",
          subtitle: "Placeholder tokens from Settings; api2.cursor.sh is not called.",
        }),
        ctx.line.progress({
          label: "Total usage",
          used: 35,
          limit: 100,
          format: { kind: "percent" },
        }),
        ctx.line.progress({
          label: "Credits",
          used: 250,
          limit: 1000,
          format: { kind: "dollars" },
        }),
        ctx.line.progress({
          label: "Requests",
          used: 42,
          limit: 1000,
          format: { kind: "count", suffix: " req" },
        }),
        ctx.line.progress({
          label: "Build Models",
          used: 18,
          limit: 100,
          format: { kind: "percent" },
        }),
        ctx.line.progress({
          label: "Other Models",
          used: 7,
          limit: 50,
          format: { kind: "percent" },
        }),
        ctx.line.progress({
          label: "Grok Bot usage",
          used: 4,
          limit: 100,
          format: { kind: "percent" },
        }),
        ctx.line.progress({
          label: "On-demand",
          used: 1,
          limit: 10,
          format: { kind: "percent" },
        }),
      ],
    }
  }

  function getTokenSubject(ctx, token) {
    if (!token) return null
    const payload = ctx.jwt.decodePayload(token)
    if (!payload || typeof payload.sub !== "string") return null
    const subject = payload.sub.trim()
    return subject || null
  }

  function persistAccessToken(ctx, source, accessToken) {
    if (source === "provider-account") {
      try {
        if (ctx.host.credentials && typeof ctx.host.credentials.update === "function") {
          const update = { accessToken: accessToken || null }
          ctx.host.credentials.update(JSON.stringify(update))
          return true
        }
      } catch (e) {
        ctx.host.log.warn("provider account credential update failed: " + String(e))
      }
      return false
    }
    if (source === "keychain") {
      return writeKeychainValue(ctx, KEYCHAIN_ACCESS_TOKEN_SERVICE, accessToken)
    }
    if (source === "cli-file") {
      // The CLI owns this file; keep a refreshed token in memory only.
      return false
    }
    return writeStateValue(ctx, "cursorAuth/accessToken", accessToken)
  }

  function getTokenExpiration(ctx, token) {
    const payload = ctx.jwt.decodePayload(token)
    if (!payload || typeof payload.exp !== "number") return null
    return payload.exp * 1000 // Convert to milliseconds
  }

  function needsRefresh(ctx, accessToken, nowMs) {
    if (!accessToken) return true
    const expiresAt = getTokenExpiration(ctx, accessToken)
    return ctx.util.needsRefreshByExpiry({
      nowMs,
      expiresAtMs: expiresAt,
      bufferMs: REFRESH_BUFFER_MS,
    })
  }

  function refreshToken(ctx, refreshTokenValue, source) {
    if (!refreshTokenValue) {
      ctx.host.log.warn("refresh skipped: no refresh token")
      return null
    }

    ctx.host.log.info("attempting token refresh")
    try {
      const resp = ctx.util.request({
        method: "POST",
        url: REFRESH_URL,
        headers: { "Content-Type": "application/json" },
        bodyText: JSON.stringify({
          grant_type: "refresh_token",
          client_id: CLIENT_ID,
          refresh_token: refreshTokenValue,
        }),
        timeoutMs: 15000,
      })

      if (resp.status === 400 || resp.status === 401) {
        let errorInfo = null
        errorInfo = ctx.util.tryParseJson(resp.bodyText)
        const shouldLogout = errorInfo && errorInfo.shouldLogout === true
        ctx.host.log.error("refresh failed: status=" + resp.status + " shouldLogout=" + shouldLogout)
        if (shouldLogout) {
          throw "Session expired. " + LOGIN_HINT
        }
        throw "Token expired. " + LOGIN_HINT
      }

      if (resp.status < 200 || resp.status >= 300) {
        ctx.host.log.warn("refresh returned unexpected status: " + resp.status)
        return null
      }

      const body = ctx.util.tryParseJson(resp.bodyText)
      if (!body) {
        ctx.host.log.warn("refresh response not valid JSON")
        return null
      }

      // Check if server wants us to logout
      if (body.shouldLogout === true) {
        ctx.host.log.error("refresh response indicates shouldLogout=true")
        throw "Session expired. " + LOGIN_HINT
      }

      const newAccessToken = body.access_token
      if (!newAccessToken) {
        ctx.host.log.warn("refresh response missing access_token")
        return null
      }

      // Persist updated access token to source where auth was loaded from.
      persistAccessToken(ctx, source, newAccessToken)
      ctx.host.log.info("refresh succeeded, token persisted")

      // Note: Cursor refresh returns access_token which is used as both
      // access and refresh token in some flows
      return newAccessToken
    } catch (e) {
      if (typeof e === "string") throw e
      ctx.host.log.error("refresh exception: " + String(e))
      return null
    }
  }

  function connectPost(ctx, url, token) {
    return ctx.util.request({
      method: "POST",
      url: url,
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        Accept: "application/json",
        "User-Agent": CONNECT_CLIENT_USER_AGENT,
      },
      bodyText: "{}",
      timeoutMs: 10000,
    })
  }

  /** Auth0-style `sub` is often `provider|opaqueId`; use last segment so `a|b|c` maps to `c`. */
  function userIdFromJwtSub(sub) {
    if (!sub || typeof sub !== "string") return null
    var parts = String(sub).trim().split("|")
    if (parts.length >= 2) {
      var last = parts[parts.length - 1]
      return last ? last.trim() : parts[0].trim()
    }
    return parts[0] ? parts[0].trim() : null
  }

  function buildSessionToken(ctx, accessToken) {
    var payload = ctx.jwt.decodePayload(accessToken)
    if (!payload || !payload.sub) return null
    var userId = userIdFromJwtSub(payload.sub)
    if (!userId) return null
    return { userId: userId, sessionToken: userId + "%3A%3A" + accessToken }
  }

  function coerceNumericField(obj, key) {
    if (!obj || typeof obj !== "object") return
    var v = obj[key]
    if (typeof v === "string" && v.trim() !== "") {
      var n = parseFloat(v)
      if (Number.isFinite(n)) obj[key] = n
    }
  }

  function coercePlanUsageObject(pu) {
    if (!pu || typeof pu !== "object") return
    var keys = [
      "limit",
      "remaining",
      "totalSpend",
      "includedSpend",
      "bonusSpend",
      "totalPercentUsed",
      "autoPercentUsed",
      "apiPercentUsed",
    ]
    for (var i = 0; i < keys.length; i++) {
      coerceNumericField(pu, keys[i])
    }
  }

  function coerceUsageNumbers(u) {
    if (!u || typeof u !== "object") return
    coerceNumericField(u, "billingCycleStart")
    coerceNumericField(u, "billingCycleEnd")
    if (u.planUsage) coercePlanUsageObject(u.planUsage)
    if (u.spendLimitUsage && typeof u.spendLimitUsage === "object") {
      var su = u.spendLimitUsage
      coerceNumericField(su, "individualLimit")
      coerceNumericField(su, "individualUsed")
      coerceNumericField(su, "individualRemaining")
      coerceNumericField(su, "pooledLimit")
      coerceNumericField(su, "pooledUsed")
      coerceNumericField(su, "pooledRemaining")
      coerceNumericField(su, "totalSpend")
    }
  }

  /** Unwrap `{ data: ... }` / `{ usage: ... }` and coerce numeric strings from the dashboard API. */
  function normalizeRestUsagePayload(raw) {
    if (!raw || typeof raw !== "object") return null
    var u = raw
    if (u.data && typeof u.data === "object") u = u.data
    if (u.result && typeof u.result === "object" && !u.planUsage && u.result.planUsage) {
      u = u.result
    } else if (u.usage && typeof u.usage === "object" && !u.planUsage && u.usage.planUsage) {
      u = u.usage
    }
    coerceUsageNumbers(u)
    return u
  }

  function restUsageLooksPromising(u) {
    if (!u || typeof u !== "object") return false
    var g4 = u["gpt-4"]
    if (g4 && typeof g4.maxRequestUsage === "number" && g4.maxRequestUsage > 0) return true
    if (isConnectUsageRestShape(u)) return true
    return false
  }

  function fetchRequestBasedUsage(ctx, accessToken) {
    var session = buildSessionToken(ctx, accessToken)
    if (!session) {
      ctx.host.log.warn("request-based: cannot build session token")
      return null
    }
    var commonHeaders = {
      Authorization: "Bearer " + accessToken,
      Cookie: "WorkosCursorSessionToken=" + session.sessionToken,
      Accept: "application/json",
      Origin: "https://cursor.com",
      Referer: "https://cursor.com/dashboard",
      "User-Agent": CURSOR_WEB_USER_AGENT,
    }
    var urls = [
      REST_USAGE_URL + "?user=" + encodeURIComponent(session.userId),
      REST_USAGE_URL,
    ]
    var fallback = null
    for (var i = 0; i < urls.length; i++) {
      try {
        var resp = ctx.util.request({
          method: "GET",
          url: urls[i],
          headers: commonHeaders,
          timeoutMs: 15000,
        })
        if (resp.status < 200 || resp.status >= 300) {
          ctx.host.log.warn(
            "request-based usage returned status=" + resp.status + " url=" + urls[i]
          )
          continue
        }
        var parsed = ctx.util.tryParseJson(resp.bodyText)
        var norm = normalizeRestUsagePayload(parsed)
        if (norm && restUsageLooksPromising(norm)) {
          return norm
        }
        if (norm && !fallback) fallback = norm
      } catch (e) {
        ctx.host.log.warn("request-based usage fetch failed: " + String(e))
      }
    }
    return fallback
  }

  function fetchStripePayload(ctx, accessToken) {
    var session = buildSessionToken(ctx, accessToken)
    if (!session) {
      ctx.host.log.warn("optional prepaid-balance request could not be prepared from the current session")
      return null
    }
    try {
      var resp = ctx.util.request({
        method: "GET",
        url: STRIPE_URL,
        headers: {
          Authorization: "Bearer " + accessToken,
          Cookie: "WorkosCursorSessionToken=" + session.sessionToken,
          Accept: "application/json",
          Origin: "https://cursor.com",
          Referer: "https://cursor.com/dashboard",
          "User-Agent": CURSOR_WEB_USER_AGENT,
        },
        timeoutMs: 10000,
      })
      if (resp.status < 200 || resp.status >= 300) {
        ctx.host.log.warn("optional prepaid-balance request returned HTTP " + resp.status)
        return null
      }
      var parsed = ctx.util.tryParseJson(resp.bodyText)
      if (!parsed) {
        ctx.host.log.warn("optional prepaid-balance response was invalid")
        return null
      }
      return parsed
    } catch (e) {
      ctx.host.log.warn("optional prepaid-balance request failed: " + String(e))
      return null
    }
  }

  function fetchStripeBalance(ctx, accessToken) {
    var stripe = fetchStripePayload(ctx, accessToken)
    if (!stripe) return null
    var customerBalanceCents = Number(stripe.customerBalance)
    if (!Number.isFinite(customerBalanceCents)) return null
    // Stripe stores customer credits as a negative balance.
    return customerBalanceCents < 0 ? Math.abs(customerBalanceCents) : 0
  }

  function buildPartialStripeSubscriptionResult(ctx, accessToken, connectDetail) {
    var stripe = fetchStripePayload(ctx, accessToken)
    if (!stripe || typeof stripe !== "object") return null
    var mt = stripe.membershipType
    var ss = stripe.subscriptionStatus
    if (!mt && !ss) return null
    var tier = typeof mt === "string" ? mt : "unknown"
    var sub = typeof ss === "string" ? ss : "unknown"
    var msg = "Plan: " + tier + ", subscription: " + sub + ". "
    if (connectDetail && String(connectDetail).indexOf("Usage summary is not enabled") >= 0) {
      msg +=
        "Cursor does not expose usage summary for this account via API. Open Cursor → Settings → Account to see usage."
    } else {
      msg += "Usage meters unavailable from API; open Cursor → Account / Usage."
    }
    return {
      plan: null,
      lines: [
        ctx.line.text({
          label: "Account",
          value: msg,
        }),
      ],
    }
  }

  function readFiniteNumber(v) {
    if (typeof v === "number" && Number.isFinite(v)) return v
    if (typeof v === "string" && v.trim() !== "") {
      var n = parseFloat(v)
      if (Number.isFinite(n)) return n
    }
    return NaN
  }

  function getConnectUsageMetricFlags(usage) {
    const hasPlanUsage = !!usage.planUsage
    const pu = usage.planUsage
    const limitN = hasPlanUsage ? readFiniteNumber(pu.limit) : NaN
    const pctN = hasPlanUsage ? readFiniteNumber(pu.totalPercentUsed) : NaN
    const hasPlanUsageLimit = hasPlanUsage && Number.isFinite(limitN)
    const planUsageLimitMissing = hasPlanUsage && !hasPlanUsageLimit
    const hasTotalUsagePercent = hasPlanUsage && Number.isFinite(pctN)
    const autoN = hasPlanUsage ? readFiniteNumber(pu.autoPercentUsed) : NaN
    const apiN = hasPlanUsage ? readFiniteNumber(pu.apiPercentUsed) : NaN
    const totalSpendN = hasPlanUsage ? readFiniteNumber(pu.totalSpend) : NaN
    const remainingN = hasPlanUsage ? readFiniteNumber(pu.remaining) : NaN
    const defaultLimit = Number.isFinite(limitN) ? limitN : 0
    const spent = Number.isFinite(totalSpendN)
      ? totalSpendN
      : (defaultLimit - (Number.isFinite(remainingN) ? remainingN : defaultLimit))
    const hasModelPools =
      Number.isFinite(autoN) &&
      Number.isFinite(apiN) &&
      autoN >= 0 &&
      apiN >= 0 &&
      (autoN > 0 || apiN > 0 || spent === 0)
    return {
      hasPlanUsage: hasPlanUsage,
      hasPlanUsageLimit: hasPlanUsageLimit,
      planUsageLimitMissing: planUsageLimitMissing,
      hasTotalUsagePercent: hasTotalUsagePercent,
      hasModelPools: hasModelPools,
      pu: pu,
    }
  }

  function fetchComplatCreditBalance(ctx, accessToken) {
    try {
      var resp = connectPost(ctx, COMPLAT_CREDIT_BALANCE_URL, accessToken)
      if (!resp || resp.status < 200 || resp.status >= 300) {
        ctx.host.log.warn(
          "optional complat credit balance returned HTTP " + (resp ? String(resp.status) : "none")
        )
        return null
      }
      var parsed = ctx.util.tryParseJson(resp.bodyText)
      return parsed && typeof parsed === "object" ? parsed : null
    } catch (e) {
      ctx.host.log.warn("optional complat credit balance request failed: " + String(e))
      return null
    }
  }

  function fetchUsageStatus(ctx, accessToken) {
    var session = buildSessionToken(ctx, accessToken)
    if (!session) {
      ctx.host.log.warn("usage-status: cannot build session token")
      return null
    }
    try {
      var resp = ctx.util.request({
        method: "GET",
        url: USAGE_STATUS_URL,
        headers: {
          Authorization: "Bearer " + accessToken,
          Cookie: "WorkosCursorSessionToken=" + session.sessionToken,
          Accept: "application/json",
          Origin: "https://cursor.com",
          Referer: "https://cursor.com/dashboard",
          "User-Agent": CURSOR_WEB_USER_AGENT,
        },
        timeoutMs: 10000,
      })
      if (!resp || resp.status < 200 || resp.status >= 300) {
        ctx.host.log.warn(
          "optional usage-status returned HTTP " + (resp ? String(resp.status) : "none")
        )
        return null
      }
      var parsed = ctx.util.tryParseJson(resp.bodyText)
      return parsed && typeof parsed === "object" ? parsed : null
    } catch (e) {
      ctx.host.log.warn("optional usage-status request failed: " + String(e))
      return null
    }
  }

  function onDemandSpendCents(reported, limit, remaining, fallbackReported) {
    for (var i = 0; i < reported.length; i++) {
      if (reported[i] > 0) return reported[i]
    }
    if (remaining !== null) {
      return Math.max(0, limit - remaining)
    }
    if (fallbackReported) {
      for (var j = 0; j < fallbackReported.length; j++) {
        if (fallbackReported[j] > 0) return fallbackReported[j]
      }
    }
    return reported.length > 0 ? reported[0] : 0
  }

  function appendUnifiedCredits(ctx, balance, lines) {
    if (!balance || typeof balance !== "object") return
    var remainingRaw = readFiniteNumber(balance.usdRemainingCents)
    var remainingCents = Number.isFinite(remainingRaw) ? Math.max(0, remainingRaw) : 0
    lines.push(ctx.line.text({
      label: "Credits",
      value: "$" + String(ctx.fmt.dollars(remainingCents)) + " left",
    }))
  }

  function appendUnifiedAdditionalUsage(ctx, status, lines) {
    if (!status || typeof status !== "object") return
    var availability = typeof status.availability === "string" ? status.availability : "available"
    if (availability !== "available") return
    var monthly = status.monthlyUsage
    if (!monthly || typeof monthly !== "object") return
    if (monthly.additionalUsageOff === true) return
    var limitCents = readFiniteNumber(monthly.limitCents)
    if (Number.isFinite(limitCents) && limitCents === 0) return
    var usedRaw = readFiniteNumber(monthly.usedCents)
    var usedDollars = ctx.fmt.dollars(Number.isFinite(usedRaw) ? Math.max(0, usedRaw) : 0)
    if (!Number.isFinite(limitCents) || limitCents < 0) {
      lines.push(ctx.line.text({
        label: "On-demand",
        value: "$" + String(usedDollars),
      }))
      return
    }
    var resetsMs = monthly.resetsAt ? ctx.util.parseDateMs(monthly.resetsAt) : null
    var startMs = monthly.periodStart ? ctx.util.parseDateMs(monthly.periodStart) : null
    var periodMs =
      Number.isFinite(startMs) && Number.isFinite(resetsMs) && resetsMs > startMs
        ? resetsMs - startMs
        : 30 * 24 * 60 * 60 * 1000
    var opts = {
      label: "On-demand",
      used: usedDollars,
      limit: ctx.fmt.dollars(limitCents),
      format: { kind: "dollars" },
      periodDurationMs: periodMs,
    }
    if (Number.isFinite(resetsMs)) opts.resetsAt = ctx.util.toIso(resetsMs)
    lines.push(ctx.line.progress(opts))
  }

  /**
   * Build plan label + progress lines from a Connect-shaped usage object (same JSON as
   * GetCurrentPeriodUsage). Returns null when a team account needs the legacy request-based REST path.
   */
  function buildPlanAndLinesFromConnectStyleUsage(ctx, usage, planName, options) {
    options = options || {}
    const creditGrants = options.creditGrants
    const stripeBalanceCents = options.stripeBalanceCents || 0
    const unified = options.unified || null

    coerceUsageNumbers(usage)

    if (usage.enabled === false || !usage.planUsage) {
      throw "No active Grok Build subscription."
    }

    const normalizedPlanName = typeof planName === "string"
      ? planName.trim().toLowerCase()
      : ""

    const flags = getConnectUsageMetricFlags(usage)
    const hasPlanUsageLimit = flags.hasPlanUsageLimit
    const hasTotalUsagePercent = flags.hasTotalUsagePercent
    const hasModelPools = flags.hasModelPools
    const pu = flags.pu

    if (!hasPlanUsageLimit && !hasTotalUsagePercent && !hasModelPools) {
      throw "Total usage limit missing from API response."
    }

    let plan = null
    if (planName) {
      const planLabel = ctx.fmt.planLabel(planName)
      if (planLabel) {
        plan = planLabel
      }
    }

    const lines = []

    if (unified) {
      appendUnifiedCredits(ctx, unified.creditBalance, lines)
    } else {
      const hasCreditGrants = creditGrants && creditGrants.hasCreditGrants === true
      const grantTotalCents = hasCreditGrants ? parseInt(creditGrants.totalCents, 10) : 0
      const grantUsedCents = hasCreditGrants ? parseInt(creditGrants.usedCents, 10) : 0
      const hasValidGrantData = hasCreditGrants &&
        grantTotalCents > 0 &&
        !isNaN(grantTotalCents) &&
        !isNaN(grantUsedCents)
      const combinedTotalCents = (hasValidGrantData ? grantTotalCents : 0) + stripeBalanceCents

      if (combinedTotalCents > 0) {
        lines.push(ctx.line.progress({
          label: "Credits",
          used: ctx.fmt.dollars(hasValidGrantData ? grantUsedCents : 0),
          limit: ctx.fmt.dollars(combinedTotalCents),
          format: { kind: "dollars" },
        }))
      }
    }

    const planUsed = hasPlanUsageLimit
      ? (typeof pu.totalSpend === "number"
        ? pu.totalSpend
        : pu.limit - (pu.remaining ?? 0))
      : 0
    const computedPercentUsed = hasPlanUsageLimit && pu.limit > 0
      ? (planUsed / pu.limit) * 100
      : 0
    const totalUsagePercent = hasTotalUsagePercent
      ? pu.totalPercentUsed
      : computedPercentUsed

    var billingPeriodMs = 30 * 24 * 60 * 60 * 1000
    var cycleStart = Number(usage.billingCycleStart)
    var cycleEnd = Number(usage.billingCycleEnd)
    if (Number.isFinite(cycleStart) && Number.isFinite(cycleEnd) && cycleEnd > cycleStart) {
      billingPeriodMs = cycleEnd - cycleStart
    }

    const su = usage.spendLimitUsage
    const pooledLimit = su ? readFiniteNumber(su.pooledLimit) : NaN
    const isTeamByShape = (
      (su && su.limitType === "team") ||
      (Number.isFinite(pooledLimit) && pooledLimit > 0)
    )
    const isTeamAccount = normalizedPlanName === "team" || isTeamByShape

    if (isTeamAccount && hasModelPools) {
      // Modern Teams seats still report the old $20 allowance. Structured pool data wins;
      // never synthesize a total from stale dollars when Cursor omits totalPercentUsed.
      if (hasTotalUsagePercent) {
        lines.push(ctx.line.progress({
          label: "Total usage",
          used: pu.totalPercentUsed,
          limit: 100,
          format: { kind: "percent" },
          resetsAt: ctx.util.toIso(usage.billingCycleEnd),
          periodDurationMs: billingPeriodMs,
        }))
      }
    } else if (isTeamAccount) {
      if (!hasPlanUsageLimit) {
        return null
      }
      lines.push(ctx.line.progress({
        label: "Total usage",
        used: ctx.fmt.dollars(planUsed),
        limit: ctx.fmt.dollars(pu.limit),
        format: { kind: "dollars" },
        resetsAt: ctx.util.toIso(usage.billingCycleEnd),
        periodDurationMs: billingPeriodMs,
      }))
      // Dollar total usage from Connect is authoritative for team plans; still mark
      // locally-derived bonus/export spend as estimated below.

      if (typeof pu.bonusSpend === "number" && pu.bonusSpend > 0) {
        lines.push(ctx.line.text({
          label: "Bonus spend",
          value: "$" + String(ctx.fmt.dollars(pu.bonusSpend)),
        }))
      }
    } else {
      lines.push(ctx.line.progress({
        label: "Total usage",
        used: totalUsagePercent,
        limit: 100,
        format: { kind: "percent" },
        resetsAt: ctx.util.toIso(usage.billingCycleEnd),
        periodDurationMs: billingPeriodMs,
      }))
    }

    if (unified) {
      appendUnifiedAdditionalUsage(ctx, unified.usageStatus, lines)
      return { plan: plan, lines: lines }
    }

    if (typeof pu.autoPercentUsed === "number" && Number.isFinite(pu.autoPercentUsed)) {
      lines.push(ctx.line.progress({
        label: "Build Models",
        used: pu.autoPercentUsed,
        limit: 100,
        format: { kind: "percent" },
        resetsAt: ctx.util.toIso(usage.billingCycleEnd),
        periodDurationMs: billingPeriodMs,
      }))
    }

    if (typeof pu.apiPercentUsed === "number" && Number.isFinite(pu.apiPercentUsed)) {
      lines.push(ctx.line.progress({
        label: "Other Models",
        used: pu.apiPercentUsed,
        limit: 100,
        format: { kind: "percent" },
        resetsAt: ctx.util.toIso(usage.billingCycleEnd),
        periodDurationMs: billingPeriodMs,
      }))
    }

    if (su) {
      const individualLimit = readFiniteNumber(su.individualLimit)
      const pooledUsed = readFiniteNumber(su.pooledUsed)
      const hasTeamSpend = isTeamByShape || (Number.isFinite(pooledUsed) && pooledUsed > 0)
      var budgetLimit = 0
      var spentFields
      var fallbackSpentFields = []
      var remainingField = null
      if (Number.isFinite(individualLimit) && individualLimit > 0) {
        budgetLimit = individualLimit
        spentFields = ["individualUsed"]
        if (!hasTeamSpend) fallbackSpentFields = ["totalSpend"]
        remainingField = "individualRemaining"
      } else if (Number.isFinite(pooledLimit) && pooledLimit > 0) {
        budgetLimit = pooledLimit
        spentFields = ["pooledUsed"]
        remainingField = "pooledRemaining"
      } else {
        spentFields = ["individualUsed", "pooledUsed", "totalSpend"]
      }
      var reportedSpent = []
      for (var sIdx = 0; sIdx < spentFields.length; sIdx++) {
        var val = readFiniteNumber(su[spentFields[sIdx]])
        if (Number.isFinite(val)) reportedSpent.push(val)
      }
      var fallbackSpent = []
      for (var fIdx = 0; fIdx < fallbackSpentFields.length; fIdx++) {
        var fVal = readFiniteNumber(su[fallbackSpentFields[fIdx]])
        if (Number.isFinite(fVal)) fallbackSpent.push(fVal)
      }
      var remainingVal = remainingField !== null ? readFiniteNumber(su[remainingField]) : NaN
      var spent = onDemandSpendCents(
        reportedSpent,
        budgetLimit,
        Number.isFinite(remainingVal) ? remainingVal : null,
        fallbackSpent
      )
      if (budgetLimit > 0) {
        lines.push(ctx.line.progress({
          label: "On-demand",
          used: ctx.fmt.dollars(spent),
          limit: ctx.fmt.dollars(budgetLimit),
          format: { kind: "dollars" },
        }))
      }
    }

    return { plan: plan, lines: lines }
  }

  function finalizePlanResult(ctx, planName, lines) {
    var plan = null
    if (planName) {
      var planLabel = ctx.fmt.planLabel(planName)
      if (planLabel) plan = planLabel
    }
    return { plan: plan, lines: lines }
  }

  /** True when REST /api/usage JSON looks like GetCurrentPeriodUsage (not gpt-4-only enterprise payload). */
  function isConnectUsageRestShape(u) {
    if (!u || typeof u !== "object") return false
    return (
      u.planUsage != null ||
      typeof u.enabled === "boolean" ||
      u.billingCycleStart != null ||
      u.billingCycleEnd != null ||
      u.spendLimitUsage != null ||
      typeof u.displayMessage === "string" ||
      typeof u.displayThreshold === "number"
    )
  }

  function buildRequestBasedResult(ctx, accessToken, planName, unavailableMessage) {
    var requestUsage = fetchRequestBasedUsage(ctx, accessToken)
    var lines = []

    if (requestUsage) {
      var gpt4 = requestUsage["gpt-4"]
      if (gpt4 && typeof gpt4.maxRequestUsage === "number" && gpt4.maxRequestUsage > 0) {
        var used = gpt4.numRequests || 0
        var limit = gpt4.maxRequestUsage

        var billingPeriodMs = 30 * 24 * 60 * 60 * 1000
        var cycleStart = requestUsage.startOfMonth
          ? ctx.util.parseDateMs(requestUsage.startOfMonth)
          : null
        var cycleEndMs = cycleStart ? cycleStart + billingPeriodMs : null

        lines.push(ctx.line.progress({
          label: "Requests",
          used: used,
          limit: limit,
          format: { kind: "count", suffix: "requests" },
          resetsAt: ctx.util.toIso(cycleEndMs),
          periodDurationMs: billingPeriodMs,
        }))
      }
    }

    if (lines.length > 0) {
      return finalizePlanResult(ctx, planName, lines)
    }

    if (requestUsage && isConnectUsageRestShape(requestUsage)) {
      var stripeBalanceCents = fetchStripeBalance(ctx, accessToken) || 0
      var creditGrants = null
      try {
        const creditsResp = connectPost(ctx, CREDITS_URL, accessToken)
        if (creditsResp.status >= 200 && creditsResp.status < 300) {
          creditGrants = ctx.util.tryParseJson(creditsResp.bodyText)
        }
      } catch (e) {
        ctx.host.log.warn("request-based: credit grants fetch failed: " + String(e))
      }
      try {
        var connectStyle = buildPlanAndLinesFromConnectStyleUsage(ctx, requestUsage, planName, {
          creditGrants: creditGrants,
          stripeBalanceCents: stripeBalanceCents,
        })
        if (connectStyle) {
          return connectStyle
        }
      } catch (e) {
        if (typeof e === "string") {
          if (e === "No active Grok Build subscription." || e === "Total usage limit missing from API response.") {
            throw e
          }
          ctx.host.log.warn("request-based: connect-style parse failed: " + e)
        } else {
          ctx.host.log.warn("request-based: connect-style parse failed: " + String(e))
        }
      }
    }

    ctx.host.log.warn("request-based: no usage data available")
    throw unavailableMessage
  }

  function fetchUsageSummary(ctx, accessToken) {
    var session = buildSessionToken(ctx, accessToken)
    if (!session) {
      ctx.host.log.warn("usage-summary: cannot build session token")
      return null
    }
    try {
      var resp = ctx.util.request({
        method: "GET",
        url: REST_USAGE_SUMMARY_URL,
        headers: {
          Authorization: "Bearer " + accessToken,
          Cookie: "WorkosCursorSessionToken=" + session.sessionToken,
          Accept: "application/json",
          Origin: "https://cursor.com",
          Referer: "https://cursor.com/dashboard",
          "User-Agent": CURSOR_WEB_USER_AGENT,
        },
        timeoutMs: 15000,
      })
      if (resp.status < 200 || resp.status >= 300) {
        ctx.host.log.warn("usage-summary returned status=" + resp.status)
        return null
      }
      var parsed = ctx.util.tryParseJson(resp.bodyText)
      if (!parsed || typeof parsed !== "object") return null
      return parsed
    } catch (e) {
      ctx.host.log.warn("usage-summary fetch failed: " + String(e))
      return null
    }
  }

  function enterpriseBillingCycle(ctx, summary, requestUsage) {
    var defaultPeriodMs = 30 * 24 * 60 * 60 * 1000
    var startMs = summary && summary.billingCycleStart
      ? ctx.util.parseDateMs(summary.billingCycleStart)
      : null
    var endMs = summary && summary.billingCycleEnd
      ? ctx.util.parseDateMs(summary.billingCycleEnd)
      : null
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
      return {
        resetsAt: ctx.util.toIso(endMs),
        periodDurationMs: endMs - startMs,
      }
    }
    var requestStart = requestUsage && requestUsage.startOfMonth
      ? ctx.util.parseDateMs(requestUsage.startOfMonth)
      : null
    var cycleEndMs = Number.isFinite(requestStart) ? requestStart + defaultPeriodMs : null
    return {
      resetsAt: ctx.util.toIso(cycleEndMs),
      periodDurationMs: defaultPeriodMs,
    }
  }

  function enterpriseDollarMeter(bucket) {
    if (!bucket || typeof bucket !== "object" || bucket.enabled === false) return null
    var limit = readFiniteNumber(bucket.limit)
    if (!Number.isFinite(limit) || limit <= 0) return null
    var reportedUsed = readFiniteNumber(bucket.used)
    var remaining = readFiniteNumber(bucket.remaining)
    var inferredUsed = Math.max(0, limit - (Number.isFinite(remaining) ? remaining : limit))
    var used = Number.isFinite(reportedUsed) && reportedUsed > 0 ? reportedUsed : inferredUsed
    return { used: Math.max(0, used), limit: limit }
  }

  function appendEnterpriseDollarProgress(ctx, lines, meter, label, cycle) {
    lines.push(ctx.line.progress({
      label: label,
      used: ctx.fmt.dollars(meter.used),
      limit: ctx.fmt.dollars(meter.limit),
      format: { kind: "dollars" },
      resetsAt: cycle.resetsAt,
      periodDurationMs: cycle.periodDurationMs,
    }))
  }

  function appendEnterpriseRequests(ctx, requestUsage, cycle, lines) {
    var gpt4 = requestUsage && requestUsage["gpt-4"]
    if (!gpt4 || typeof gpt4 !== "object") return false
    var limit = readFiniteNumber(gpt4.maxRequestUsage)
    if (!Number.isFinite(limit) || limit <= 0) return false
    var usedRaw = readFiniteNumber(gpt4.numRequests)
    if (!Number.isFinite(usedRaw)) usedRaw = readFiniteNumber(gpt4.numRequestsTotal)
    var used = Math.max(0, Number.isFinite(usedRaw) ? usedRaw : 0)
    var labels = ["Total usage", "Requests"]
    for (var i = 0; i < labels.length; i++) {
      lines.push(ctx.line.progress({
        label: labels[i],
        used: used,
        limit: limit,
        format: { kind: "count", suffix: "requests" },
        resetsAt: cycle.resetsAt,
        periodDurationMs: cycle.periodDurationMs,
      }))
    }
    return true
  }

  function appendEnterpriseSummaryTotal(ctx, summary, cycle, lines) {
    if (!summary || typeof summary !== "object") return
    var individual = summary.individualUsage && typeof summary.individualUsage === "object"
      ? summary.individualUsage
      : null
    var team = summary.teamUsage && typeof summary.teamUsage === "object"
      ? summary.teamUsage
      : null
    var limitType = typeof summary.limitType === "string"
      ? summary.limitType.toLowerCase()
      : ""
    var pooled
    var overall
    var plan
    var percent

    if (limitType === "team") {
      pooled = enterpriseDollarMeter(team && team.pooled)
      if (pooled) {
        appendEnterpriseDollarProgress(ctx, lines, pooled, "Total usage", cycle)
        return
      }
    }

    plan = individual && individual.plan && typeof individual.plan === "object"
      ? individual.plan
      : null
    percent = plan ? readFiniteNumber(plan.totalPercentUsed) : NaN
    if (Number.isFinite(percent)) {
      lines.push(ctx.line.progress({
        label: "Total usage",
        used: percent,
        limit: 100,
        format: { kind: "percent" },
        resetsAt: cycle.resetsAt,
        periodDurationMs: cycle.periodDurationMs,
      }))
      return
    }

    overall = enterpriseDollarMeter(individual && individual.overall)
    if (overall) {
      appendEnterpriseDollarProgress(ctx, lines, overall, "Total usage", cycle)
      return
    }

    pooled = enterpriseDollarMeter(team && team.pooled)
    if (pooled) {
      appendEnterpriseDollarProgress(ctx, lines, pooled, "Total usage", cycle)
    }
  }

  function appendEnterpriseStructuredPercentages(ctx, summary, cycle, lines) {
    if (!summary || typeof summary !== "object") return
    var individual = summary.individualUsage
    var plan = individual && typeof individual === "object" && individual.plan
      && typeof individual.plan === "object"
      ? individual.plan
      : null
    if (!plan) return
    var pairs = [
      ["autoPercentUsed", "Build Models"],
      ["apiPercentUsed", "Other Models"],
    ]
    for (var i = 0; i < pairs.length; i++) {
      var percent = readFiniteNumber(plan[pairs[i][0]])
      if (!Number.isFinite(percent)) continue
      lines.push(ctx.line.progress({
        label: pairs[i][1],
        used: percent,
        limit: 100,
        format: { kind: "percent" },
        resetsAt: cycle.resetsAt,
        periodDurationMs: cycle.periodDurationMs,
      }))
    }
  }

  function appendEnterpriseOnDemandBucket(ctx, bucket, cycle, lines) {
    if (!bucket || typeof bucket !== "object" || bucket.enabled === false) return false
    var meter = enterpriseDollarMeter(bucket)
    if (meter) {
      appendEnterpriseDollarProgress(ctx, lines, meter, "On-demand", cycle)
      return true
    }
    var usedCents = readFiniteNumber(bucket.used)
    if (Number.isFinite(usedCents) && usedCents > 0) {
      lines.push(ctx.line.text({
        label: "On-demand",
        value: "$" + String(ctx.fmt.dollars(usedCents)),
      }))
      return true
    }
    return false
  }

  function appendEnterpriseOnDemand(ctx, summary, cycle, lines) {
    if (!summary || typeof summary !== "object") return
    var individual = summary.individualUsage && typeof summary.individualUsage === "object"
      ? summary.individualUsage
      : null
    var team = summary.teamUsage && typeof summary.teamUsage === "object"
      ? summary.teamUsage
      : null
    if (appendEnterpriseOnDemandBucket(ctx, individual && individual.onDemand, cycle, lines)) {
      return
    }
    appendEnterpriseOnDemandBucket(ctx, team && team.onDemand, cycle, lines)
  }

  /** Combines /api/usage (included requests) + /api/usage-summary (percents / on-demand). */
  function buildEnterpriseResult(ctx, accessToken, planName) {
    var unavailableMessage = "Enterprise usage data unavailable. Try again later."
    var requestUsage = fetchRequestBasedUsage(ctx, accessToken)
    var summary = fetchUsageSummary(ctx, accessToken)
    var cycle = enterpriseBillingCycle(ctx, summary, requestUsage)
    var lines = []

    var hasRequests = appendEnterpriseRequests(ctx, requestUsage, cycle, lines)
    if (!hasRequests) {
      appendEnterpriseSummaryTotal(ctx, summary, cycle, lines)
    }
    appendEnterpriseStructuredPercentages(ctx, summary, cycle, lines)
    appendEnterpriseOnDemand(ctx, summary, cycle, lines)

    if (lines.length === 0) {
      ctx.host.log.warn("enterprise: no usage data from /api/usage or /api/usage-summary")
      throw unavailableMessage
    }

    var plan = planName
    if (!plan && summary && typeof summary.membershipType === "string") {
      plan = summary.membershipType
    }
    return finalizePlanResult(ctx, plan, lines)
  }

  function buildTeamRequestBasedResult(ctx, accessToken, planName) {
    return buildRequestBasedResult(
      ctx,
      accessToken,
      planName,
      "Team request-based usage data unavailable. Try again later."
    )
  }

  function buildUnknownRequestBasedResult(ctx, accessToken, planName) {
    return buildRequestBasedResult(
      ctx,
      accessToken,
      planName,
      "Grok Build request-based usage data unavailable. Try again later."
    )
  }

  function cursorYyyymmdd(d) {
    var y = d.getFullYear()
    var m = String(d.getMonth() + 1).padStart(2, "0")
    var day = String(d.getDate()).padStart(2, "0")
    return String(y) + m + day
  }

  function cursorSince31DaysAgo() {
    var d = new Date()
    d.setDate(d.getDate() - 31)
    return cursorYyyymmdd(d)
  }

  function cursorUntilToday() {
    return cursorYyyymmdd(new Date())
  }

  function cursorAccountDisplayName(ctx) {
    var base = cursorBaseProviderId(ctx)
    var name = base === "cursor-nightly" ? "Cursor Nightly" : "Cursor"
    var label = ctx.account && ctx.account.label ? String(ctx.account.label).trim() : ""
    if (label) return name + " (" + label + ")"
    return name
  }

  function dayKeyFromCursorDate(rawDate) {
    if (!rawDate) return null
    var s = String(rawDate).trim()
    if (s.length >= 10 && s.charAt(4) === "-") return s.slice(0, 10)
    var digits = s.replace(/\D/g, "")
    if (digits.length >= 8) {
      return digits.slice(0, 4) + "-" + digits.slice(4, 6) + "-" + digits.slice(6, 8)
    }
    return null
  }

  function cursorActivityDayLabel(rawDate) {
    var key = dayKeyFromCursorDate(rawDate)
    if (!key) return String(rawDate || "").slice(0, 10) || "Activity"
    return Number(key.slice(5, 7)) + "/" + Number(key.slice(8, 10))
  }

  function fmtCursorTokens(n) {
    var v = Number(n)
    if (!Number.isFinite(v) || v < 0) return "0"
    if (v >= 1_000_000) return (v / 1_000_000).toFixed(1).replace(/\.0$/, "") + "M"
    if (v >= 1_000) return (v / 1_000).toFixed(1).replace(/\.0$/, "") + "k"
    return String(Math.round(v))
  }

  function queryCursorTranscriptDaily(ctx) {
    if (!ctx.host.cursorLogs || typeof ctx.host.cursorLogs.queryDaily !== "function") return null
    try {
      var resp = ctx.host.cursorLogs.queryDaily({ since: cursorSince31DaysAgo() })
      if (!resp || resp.status !== "ok" || !resp.data || !Array.isArray(resp.data.daily)) return null
      return resp.data.daily
    } catch (e) {
      ctx.host.log.warn("cursor transcript daily query failed: " + String(e))
      return null
    }
  }

  function collectCursorActivityChartPoints(daily) {
    var points = []
    for (var i = 0; i < daily.length; i++) {
      var day = daily[i]
      var tokens = Number(day && (day.totalTokens != null ? day.totalTokens : day.total_tokens))
      if (!Number.isFinite(tokens) || tokens <= 0) continue
      var key = dayKeyFromCursorDate(day.date)
      if (!key) continue
      points.push({
        key: key,
        label: cursorActivityDayLabel(day.date),
        value: tokens,
        valueLabel: fmtCursorTokens(tokens) + " tok (est.)",
      })
    }
    return points
      .sort(function (a, b) { return a.key.localeCompare(b.key) })
      .slice(-31)
      .map(function (point) {
        return {
          label: point.label,
          value: point.value,
          valueLabel: point.valueLabel,
        }
      })
  }

  function pushCursorActivityChartLine(lines, ctx, daily) {
    var points = collectCursorActivityChartPoints(daily)
    if (points.length === 0) return
    lines.push(ctx.line.barChart({
      label: "Activity trend",
      points: points,
      note: "Estimated from local Cursor agent transcripts (not billing usage).",
      color: "#6B7280",
    }))
  }

  function persistCursorUsageDaily(ctx, daily, displayName) {
    if (!ctx.host.usageDaily || typeof ctx.host.usageDaily.ingest !== "function") return
    if (!daily || !daily.length) return
    try {
      ctx.host.usageDaily.ingest({
        displayName: displayName,
        source: "cursor_transcripts",
        daily: daily,
      })
    } catch (e) { /* ignore */ }
  }

  function formatCompactTokens(n) {
    var num = Number(n) || 0
    if (num >= 1000000) return (num / 1000000).toFixed(1) + "M tokens"
    if (num >= 1000) return (num / 1000).toFixed(1) + "K tokens"
    return String(num) + " tokens"
  }

  // `queryDaily` / `queryMtd` report where their dollars came from:
  //   "csv"    - Cursor's billing export; costUsd is what Cursor actually charged.
  //   "events" - per-event token counts priced locally from a price table. That is
  //              a list-price estimate, and it is non-zero even for usage the plan
  //              already covers.
  // Hosts that predate the field send nothing; then we claim neither.
  var CURSOR_BILLED_SUBTITLE = "On-demand usage billed by Cursor"
  var CURSOR_ESTIMATE_SUBTITLE = "Estimated at API rates · not billed"

  function cursorSpendFraming(source, hasCost) {
    if (source === "events") return { prefix: "≈", subtitle: CURSOR_ESTIMATE_SUBTITLE }
    if (source === "csv") return { prefix: "", subtitle: hasCost ? CURSOR_BILLED_SUBTITLE : null }
    return { prefix: "", subtitle: hasCost ? "From Cursor usage export" : null }
  }

  function attachCursorMtdUsage(ctx, result) {
    if (!result || !Array.isArray(result.lines)) return result
    if (!ctx.host.cursorUsageExport || typeof ctx.host.cursorUsageExport.queryMtd !== "function") return result
    try {
      var resp = ctx.host.cursorUsageExport.queryMtd({})
      if (!resp || resp.status !== "ok" || !resp.data) {
        if (resp && resp.status && resp.status !== "ok") {
          ctx.host.log.warn("usage export MTD query failed: status=" + String(resp.status))
        }
        return result
      }
      var d = resp.data
      var inputTok = Number(d.inputTokens) || 0
      var outputTok = Number(d.outputTokens) || 0
      var total = d.totalTokens != null ? d.totalTokens : inputTok + outputTok
      var value = formatCompactTokens(total)
      var hasCost = d.costUsd != null && Number(d.costUsd) > 0
      var framing = cursorSpendFraming(d.source, hasCost)
      if (inputTok > 0 || outputTok > 0) {
        value = formatCompactTokens(inputTok) + " in · " + formatCompactTokens(outputTok) + " out"
        if (hasCost) value += " · " + framing.prefix + "$" + Number(d.costUsd).toFixed(2)
      } else if (hasCost) {
        value += " · " + framing.prefix + "$" + Number(d.costUsd).toFixed(2)
      }
      result.lines.push(ctx.line.text({
        label: "MTD usage",
        value: value,
        subtitle: framing.subtitle || "From Cursor dashboard export (billing data)",
      }))
    } catch (e) {
      // Never drop primary Connect usage when export enrichment fails (#948).
      ctx.host.log.warn("usage export MTD attach failed: " + String(e))
    }
    return result
  }

  function persistCursorBillingDaily(ctx, displayName) {
    if (!ctx.host.cursorUsageExport || typeof ctx.host.cursorUsageExport.queryDaily !== "function") return null
    try {
      var resp = ctx.host.cursorUsageExport.queryDaily({
        since: cursorSince31DaysAgo(),
        until: cursorUntilToday(),
      })
      if (!resp || resp.status !== "ok" || !resp.data || !Array.isArray(resp.data.daily)) {
        if (resp && resp.status && resp.status !== "ok") {
          ctx.host.log.warn("usage export daily query failed: status=" + String(resp.status))
        }
        return null
      }
      if (!resp.data.daily.length) return null
      var daily = resp.data.daily.map(function (row) {
        return {
          date: row.date,
          totalTokens: row.totalTokens,
          inputTokens: row.inputTokens,
          outputTokens: row.outputTokens,
          costUsd: row.costUsd,
        }
      })
      if (ctx.host.usageDaily && typeof ctx.host.usageDaily.ingest === "function") {
        ctx.host.usageDaily.ingest({
          displayName: displayName,
          source: "cursor_billing",
          daily: daily,
        })
      }
      return { daily: daily, source: resp.data.source || null }
    } catch (e) {
      // Log only — never clear primary Connect usage (#948).
      ctx.host.log.warn("cursor billing daily ingest failed: " + String(e))
      return null
    }
  }

  // The Total Spend card aggregates lines labelled Today / Yesterday / Last 30
  // Days. Claude and Codex emit them from local session logs; Cursor has no
  // such logs, but the billing export already gives us a per-day series — the
  // same one that feeds the activity chart. Surface it in the shape the card
  // expects instead of only as a month-to-date lump sum.
  function cursorDayKey(value) {
    if (value === null || value === undefined) return ""
    var digits = String(value).replace(/[^0-9]/g, "")
    return digits.length >= 8 ? digits.slice(0, 8) : digits
  }

  function cursorYesterdayYyyymmdd() {
    var d = new Date()
    d.setDate(d.getDate() - 1)
    return cursorYyyymmdd(d)
  }

  function cursorSpendLabel(cost, prefix) {
    return (prefix || "") + "$" + (Number(cost) || 0).toFixed(2)
  }

  // Cost only, deliberately: queryDaily's inputTokens folds cache reads into
  // the input count (120M in / 0.5M out on a single day), while queryMtd
  // reports them excluded. Printing tokens here would contradict the MTD line
  // by ~30x. On the billing-CSV path the cost figures do reconcile — summing
  // costUsd over Aug 1-16 reproduced the MTD total exactly.
  function pushCursorDailyCostLines(lines, ctx, daily, source) {
    if (!Array.isArray(lines) || !Array.isArray(daily) || !daily.length) return

    var byDate = {}
    var overallCost = 0
    var hasCost = false
    for (var i = 0; i < daily.length; i += 1) {
      var row = daily[i]
      if (!row) continue
      var cost = Number(row.costUsd)
      if (!Number.isFinite(cost)) cost = 0
      if (cost > 0) hasCost = true

      var key = cursorDayKey(row.date)
      // The export may split a date across models — accumulate, don't replace.
      if (key) byDate[key] = (byDate[key] || 0) + cost
      overallCost += cost
    }

    // On the billing-CSV path these are real charges: costUsd drops to $0.00 once
    // usage is covered by the included allowance (checked against the on-demand
    // invoices for the Jul 10 - Aug 10 cycle). On the events path they are a
    // price-table estimate, so the framing says so.
    var framing = cursorSpendFraming(source, hasCost)
    var days = [
      { label: "Today", cost: byDate[cursorYyyymmdd(new Date())] },
      { label: "Yesterday", cost: byDate[cursorYesterdayYyyymmdd()] },
    ]
    for (var d = 0; d < days.length; d += 1) {
      lines.push(ctx.line.text({
        label: days[d].label,
        value: cursorSpendLabel(days[d].cost, framing.prefix),
        subtitle: framing.subtitle,
      }))
    }

    lines.push(ctx.line.text({
      label: "Last 30 Days",
      value: cursorSpendLabel(overallCost, framing.prefix),
      subtitle: framing.subtitle,
    }))
  }

  function attachCursorTranscriptActivity(ctx, result) {
    if (!result || !Array.isArray(result.lines)) return result
    var daily = queryCursorTranscriptDaily(ctx)
    if (!daily || !daily.length) return result
    var displayName = cursorAccountDisplayName(ctx)
    persistCursorUsageDaily(ctx, daily, displayName)
    pushCursorActivityChartLine(result.lines, ctx, daily)
    return result
  }

  function attachCursorBillingDaily(ctx, result) {
    if (!result) return result
    var billing = persistCursorBillingDaily(ctx, cursorAccountDisplayName(ctx))
    if (billing && Array.isArray(result.lines)) {
      pushCursorDailyCostLines(result.lines, ctx, billing.daily, billing.source)
    }
    return result
  }

  function clampGrokBotPercent(value) {
    var n = readFiniteNumber(value)
    if (!Number.isFinite(n)) return NaN
    if (n < 0) return 0
    if (n > 100) return 100
    return n
  }

  /** Cursor "Sand" / Grok Bot weekly allowance. Pooled enterprise and zero-included skip. */
  function mapGrokBotUsage(ctx, usage) {
    if (!usage || typeof usage !== "object") return null
    if (usage.usesPooledEnterpriseAllowance === true) return null
    if (usage.hasNonZeroIncludedLimit === false) return null
    if (usage.includedLimitZero === true) return null
    var percent = readFiniteNumber(usage.usagePercent)
    if (!Number.isFinite(percent) || percent < 0) return null

    var resetMs = ctx.util.parseDateMs(usage.nextResetTimestampUtc)
    var startMs = ctx.util.parseDateMs(usage.currentPeriodStart)
    var periodDurationMs = GROK_BOT_PERIOD_MS
    if (Number.isFinite(startMs) && Number.isFinite(resetMs) && resetMs > startMs) {
      periodDurationMs = resetMs - startMs
    }

    return ctx.line.progress({
      label: "Grok Bot usage",
      used: clampGrokBotPercent(percent),
      limit: 100,
      format: { kind: "percent" },
      resetsAt: Number.isFinite(resetMs) ? ctx.util.toIso(resetMs) : undefined,
      periodDurationMs: periodDurationMs,
    })
  }

  function fetchGrokBotUsage(ctx, accessToken) {
    try {
      var resp = connectPost(ctx, GROK_BOT_USAGE_URL, accessToken)
      if (!resp || resp.status < 200 || resp.status >= 300) {
        ctx.host.log.warn(
          "grok bot usage returned status=" + (resp ? String(resp.status) : "none")
        )
        return null
      }
      var parsed = ctx.util.tryParseJson(resp.bodyText)
      if (!parsed || typeof parsed !== "object") return null
      return parsed
    } catch (e) {
      ctx.host.log.warn("grok bot usage fetch failed: " + String(e))
      return null
    }
  }

  function insertGrokBotLine(lines, grokLine) {
    if (!grokLine || !Array.isArray(lines)) return
    var anchors = ["Other Models", "Build Models", "Total usage"]
    var insertAt = -1
    for (var a = 0; a < anchors.length; a++) {
      for (var i = 0; i < lines.length; i++) {
        if (lines[i] && lines[i].label === anchors[a]) {
          insertAt = i + 1
          break
        }
      }
      if (insertAt >= 0) break
    }
    if (insertAt < 0) lines.push(grokLine)
    else lines.splice(insertAt, 0, grokLine)
  }

  function attachGrokBotUsage(ctx, result, accessToken) {
    if (!result || !Array.isArray(result.lines) || !accessToken) return result
    try {
      var line = mapGrokBotUsage(ctx, fetchGrokBotUsage(ctx, accessToken))
      if (line) insertGrokBotLine(result.lines, line)
    } catch (e) {
      ctx.host.log.warn("grok bot usage attach failed: " + String(e))
    }
    return result
  }

  var lastProbeAccessToken = null
  var lastProbeIsMerged = false

  function probeImpl(ctx) {
    lastProbeAccessToken = null
    lastProbeIsMerged = false
    const authState = loadAuthState(ctx)
    let accessToken = authState.accessToken
    const refreshTokenValue = authState.refreshToken
    const authSource = authState.source

    if (
      authSource === "provider-account" &&
      isCrossusageDevMockCredential(accessToken, refreshTokenValue)
    ) {
      return buildCrossusageDevMockProbeOutput(ctx)
    }

    if (!accessToken && !refreshTokenValue) {
      ctx.host.log.error("probe failed: no access or refresh token in sqlite/keychain/cli file")
      if (authState.cliOsSecretStoreUnreadable) throw OS_SECRET_STORE_AUTH_MESSAGE
      if (authState.encryptedAtRest) throw encryptedAuthMessage(ctx)
      throw "Not logged in. " + LOGIN_HINT
    }

    ctx.host.log.info("tokens loaded from " + authSource + ": accessToken=" + (accessToken ? "yes" : "no") + " refreshToken=" + (refreshTokenValue ? "yes" : "no"))

    const nowMs = Date.now()

    // Proactively refresh if token is expired or about to expire
    if (needsRefresh(ctx, accessToken, nowMs)) {
      ctx.host.log.info("token needs refresh (expired or expiring soon)")
      let refreshed = null
      try {
        refreshed = refreshToken(ctx, refreshTokenValue, authSource)
      } catch (e) {
        // If refresh fails but we have an access token, try it anyway
        ctx.host.log.warn("refresh failed but have access token, will try: " + String(e))
        if (!accessToken) throw e
      }
      if (refreshed) {
        accessToken = refreshed
      } else if (!accessToken) {
        ctx.host.log.error("refresh failed and no access token available")
        throw "Not logged in. " + LOGIN_HINT
      }
    }

    lastProbeAccessToken = accessToken

    let usageResp
    let didRefresh = false
    try {
      usageResp = ctx.util.retryOnceOnAuth({
        request: (token) => {
          try {
            return connectPost(ctx, USAGE_URL, token || accessToken)
          } catch (e) {
            ctx.host.log.error("usage request exception: " + String(e))
            if (didRefresh) {
              throw "Usage request failed after refresh. Try again."
            }
            throw "Usage request failed. Check your connection."
          }
        },
        refresh: () => {
          ctx.host.log.info("usage returned 401, attempting refresh")
          didRefresh = true
          const refreshed = refreshToken(ctx, refreshTokenValue, authSource)
          if (refreshed) {
            accessToken = refreshed
            lastProbeAccessToken = accessToken
          }
          return refreshed
        },
      })
    } catch (e) {
      if (typeof e === "string") throw e
      ctx.host.log.error("usage request failed: " + String(e))
      throw "Usage request failed. Check your connection."
    }

    if (ctx.util.isAuthStatus(usageResp.status)) {
      ctx.host.log.error("usage returned auth error after all retries: status=" + usageResp.status)
      throw "Token expired. " + LOGIN_HINT
    }

    if (usageResp.status < 200 || usageResp.status >= 300) {
      const bodySnippet =
        typeof usageResp.bodyText === "string" ? usageResp.bodyText.slice(0, 240) : ""
      ctx.host.log.error(
        "usage returned error: status=" + usageResp.status + " body=" + bodySnippet
      )

      var connectDetail = null
      // Connect/gRPC-Web sometimes returns 400/403 while other endpoints or cursor.com still work.
      if (usageResp.status === 400 || usageResp.status === 403) {
        connectDetail = extractConnectUsageErrorDetail(ctx, usageResp.bodyText)
        ctx.host.log.warn(
          "GetCurrentPeriodUsage returned " +
            String(usageResp.status) +
            "; detail=" +
            String(connectDetail) +
            "; trying GetUsageLimitStatusAndActiveGrants, then REST, then Stripe summary"
        )

        try {
          var lgResp = connectPost(ctx, USAGE_LIMIT_GRANTS_URL, accessToken)
          if (lgResp.status >= 200 && lgResp.status < 300) {
            var lgRaw = ctx.util.tryParseJson(lgResp.bodyText)
            var usageShape = normalizeLimitGrantsToUsageShape(lgRaw)
            if (usageShape) {
              var planNameLg = ""
              try {
                var planRespLg = connectPost(ctx, PLAN_URL, accessToken)
                if (planRespLg.status >= 200 && planRespLg.status < 300) {
                  var planLg = ctx.util.tryParseJson(planRespLg.bodyText)
                  if (planLg && planLg.planInfo && planLg.planInfo.planName) {
                    planNameLg = planLg.planInfo.planName
                  }
                }
              } catch (ePlan) {
                ctx.host.log.warn("plan info during limit-grants fallback failed: " + String(ePlan))
              }
              var creditGrantsLg = null
              try {
                var creditsRespLg = connectPost(ctx, CREDITS_URL, accessToken)
                if (creditsRespLg.status >= 200 && creditsRespLg.status < 300) {
                  creditGrantsLg = ctx.util.tryParseJson(creditsRespLg.bodyText)
                }
              } catch (eCr) {
                ctx.host.log.warn("credit grants during limit-grants fallback failed: " + String(eCr))
              }
              var stripeBalanceLg = fetchStripeBalance(ctx, accessToken) || 0
              try {
                var builtLg = buildPlanAndLinesFromConnectStyleUsage(ctx, usageShape, planNameLg, {
                  creditGrants: creditGrantsLg,
                  stripeBalanceCents: stripeBalanceLg,
                })
                if (builtLg) return builtLg
              } catch (eBuild) {
                ctx.host.log.warn("limit-grants connect-style build failed: " + String(eBuild))
              }
            }
          } else {
            ctx.host.log.warn(
              "GetUsageLimitStatusAndActiveGrants returned status=" + lgResp.status
            )
          }
        } catch (eLg) {
          ctx.host.log.warn("GetUsageLimitStatusAndActiveGrants request failed: " + String(eLg))
        }

        try {
          return buildUnknownRequestBasedResult(ctx, accessToken, "")
        } catch (e) {
          ctx.host.log.warn("REST usage fallback after Connect error failed: " + String(e))
        }

        try {
          var partialStripe = buildPartialStripeSubscriptionResult(ctx, accessToken, connectDetail)
          if (partialStripe) return partialStripe
        } catch (eP) {
          ctx.host.log.warn("partial stripe fallback failed: " + String(eP))
        }

        throw buildConnectFallbackFailedMessage(connectDetail)
      }

      throw "Usage request failed (HTTP " + String(usageResp.status) + "). Try again later."
    }

    ctx.host.log.info("usage fetch succeeded")

    const usage = ctx.util.tryParseJson(usageResp.bodyText)
    if (usage === null) {
      throw "Usage response invalid. Try again later."
    }

    // Fetch plan info early (needed for request-based fallback and unified-account detection)
    let planName = ""
    let isMerged = false
    let planInfoUnavailable = false
    try {
      const planResp = connectPost(ctx, PLAN_URL, accessToken)
      if (planResp.status >= 200 && planResp.status < 300) {
        const plan = ctx.util.tryParseJson(planResp.bodyText)
        if (plan && plan.isMerged === true) {
          isMerged = true
        }
        if (plan && plan.planInfo && typeof plan.planInfo.planName === "string") {
          planName = plan.planInfo.planName
        } else if (plan && plan.planInfo) {
          ctx.host.log.warn("optional plan response contained invalid plan metadata")
        }
      } else {
        planInfoUnavailable = true
        ctx.host.log.warn("optional plan request returned HTTP " + planResp.status)
      }
    } catch (e) {
      planInfoUnavailable = true
      ctx.host.log.warn("optional plan request failed: " + String(e))
    }
    lastProbeIsMerged = isMerged

    const normalizedPlanName = typeof planName === "string"
      ? planName.trim().toLowerCase()
      : ""

    const probeFlags = getConnectUsageMetricFlags(usage)
    const hasPlanUsage = probeFlags.hasPlanUsage
    const hasPlanUsageLimit = probeFlags.hasPlanUsageLimit
    const planUsageLimitMissing = probeFlags.planUsageLimitMissing
    const hasTotalUsagePercent = probeFlags.hasTotalUsagePercent
    const hasModelPools = probeFlags.hasModelPools
    const planUsageUnusable = !hasPlanUsage || (planUsageLimitMissing && !hasModelPools)

    // Enterprise and some Team request-based accounts can return no planUsage
    // or a planUsage object without limit from the Connect API.
    const needsRequestBasedFallback = usage.enabled !== false && planUsageUnusable && (
      normalizedPlanName === "enterprise" ||
      normalizedPlanName === "team"
    )
    if (needsRequestBasedFallback) {
      if (normalizedPlanName === "enterprise") {
        ctx.host.log.info("detected enterprise account, using REST usage API")
        return buildEnterpriseResult(ctx, accessToken, planName)
      }
      ctx.host.log.info("detected team request-based account, using REST usage API")
      return buildTeamRequestBasedResult(ctx, accessToken, planName)
    }

    const needsFallbackWithoutPlanInfo = usage.enabled !== false &&
      planUsageUnusable &&
      !hasTotalUsagePercent &&
      !normalizedPlanName &&
      planInfoUnavailable
    if (needsFallbackWithoutPlanInfo) {
      ctx.host.log.info("plan info unavailable with missing planUsage, attempting REST usage API fallback")
      return buildUnknownRequestBasedResult(ctx, accessToken, planName)
    }

    if (usage.enabled !== false && planUsageLimitMissing && !hasTotalUsagePercent && !hasModelPools) {
      ctx.host.log.warn("planUsage.limit missing, attempting REST usage API fallback")
      try {
        return buildUnknownRequestBasedResult(ctx, accessToken, planName)
      } catch (e) {
        ctx.host.log.warn("REST usage fallback unavailable: " + String(e))
      }
    }

    // Team plans may omit `enabled` even with valid plan usage data.
    if (usage.enabled === false || !usage.planUsage) {
      throw "No active Grok Build subscription."
    }

    if (isMerged) {
      const complatBalance = fetchComplatCreditBalance(ctx, accessToken)
      const usageStatus = fetchUsageStatus(ctx, accessToken)
      return buildPlanAndLinesFromConnectStyleUsage(ctx, usage, planName, {
        unified: {
          creditBalance: complatBalance,
          usageStatus: usageStatus,
        },
      })
    }

    let creditGrants = null
    try {
      const creditsResp = connectPost(ctx, CREDITS_URL, accessToken)
      if (creditsResp.status >= 200 && creditsResp.status < 300) {
        creditGrants = ctx.util.tryParseJson(creditsResp.bodyText)
        if (!creditGrants) {
          ctx.host.log.warn("optional credit-grants response was invalid")
        }
      } else {
        ctx.host.log.warn("optional credit-grants request returned HTTP " + creditsResp.status)
      }
    } catch (e) {
      ctx.host.log.warn("optional credit-grants request failed: " + String(e))
    }

    const stripeBalanceCents = fetchStripeBalance(ctx, accessToken) || 0

    const connectResult = buildPlanAndLinesFromConnectStyleUsage(ctx, usage, planName, {
      creditGrants: creditGrants,
      stripeBalanceCents: stripeBalanceCents,
    })
    if (connectResult === null) {
      ctx.host.log.warn("team-inferred account missing planUsage.limit, attempting REST usage API fallback")
      return buildUnknownRequestBasedResult(ctx, accessToken, planName)
    }
    return connectResult
  }

  function probe(ctx) {
    var result = probeImpl(ctx)
    if (!lastProbeIsMerged) {
      result = attachGrokBotUsage(ctx, result, lastProbeAccessToken)
    }
    result = attachCursorTranscriptActivity(ctx, result)
    result = attachCursorBillingDaily(ctx, result)
    return attachCursorMtdUsage(ctx, result)
  }

  var pluginId = globalThis.__OPENUSAGE_PLUGIN_REGISTRATION_ID__ || "cursor"
  globalThis.__openusage_plugin = { id: pluginId, probe }
})()
