(function () {
  const KEYCHAIN_SERVICE = "OpenUsage-copilot";
  const DEFAULT_GITHUB_HOST = "github.com";
  const INVALID_DOMAIN_MESSAGE =
    "OpenUsage works with GitHub Enterprise on GHE.com. Enter an address like octocorp.ghe.com.";
  const PERIOD_MS = 30 * 24 * 60 * 60 * 1000;

  function normalizeGitHubHost(raw) {
    if (raw === null || raw === undefined) return DEFAULT_GITHUB_HOST;
    let host = String(raw).trim().toLowerCase();
    const schemeIdx = host.indexOf("://");
    if (schemeIdx !== -1) host = host.slice(schemeIdx + 3);
    const cutIdx = host.search(/[/?#]/);
    if (cutIdx !== -1) host = host.slice(0, cutIdx);
    if (!host || host === "github.com" || host === "www.github.com") {
      return DEFAULT_GITHUB_HOST;
    }
    if (host.indexOf(".") === -1) host = host + ".ghe.com";
    if (host.slice(-".ghe.com".length) !== ".ghe.com") return null;
    const name = host.slice(0, -".ghe.com".length);
    if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(name)) return null;
    return host;
  }

  function resolveConfiguredHost(ctx) {
    const raw =
      ctx.host && ctx.host.env && typeof ctx.host.env.get === "function"
        ? ctx.host.env.get("GH_HOST")
        : null;
    if (!raw || !String(raw).trim()) return DEFAULT_GITHUB_HOST;
    const normalized = normalizeGitHubHost(raw);
    if (!normalized) {
      throw INVALID_DOMAIN_MESSAGE;
    }
    return normalized;
  }

  function apiUrl(host, path) {
    return "https://api." + host + path;
  }

  function readJson(ctx, path) {
    try {
      if (!ctx.host.fs.exists(path)) return null;
      const text = ctx.host.fs.readText(path);
      return ctx.util.tryParseJson(text);
    } catch (e) {
      ctx.host.log.warn("readJson failed for " + path + ": " + String(e));
      return null;
    }
  }

  function writeJson(ctx, path, value) {
    try {
      ctx.host.fs.writeText(path, JSON.stringify(value));
    } catch (e) {
      ctx.host.log.warn("writeJson failed for " + path + ": " + String(e));
    }
  }

  function saveToken(ctx, token, host) {
    const payload =
      host && host !== DEFAULT_GITHUB_HOST
        ? { token: token, domain: host }
        : { token: token };
    try {
      ctx.host.keychain.writeGenericPassword(
        KEYCHAIN_SERVICE,
        JSON.stringify(payload),
      );
    } catch (e) {
      ctx.host.log.warn("keychain write failed: " + String(e));
    }
    writeJson(ctx, ctx.app.pluginDataDir + "/auth.json", payload);
  }

  function clearCachedToken(ctx) {
    try {
      ctx.host.keychain.deleteGenericPassword(KEYCHAIN_SERVICE);
    } catch (e) {
      ctx.host.log.info("keychain delete failed: " + String(e));
    }
    writeJson(ctx, ctx.app.pluginDataDir + "/auth.json", null);
  }

  function loadTokenFromKeychain(ctx, host) {
    const expectedHost = host || DEFAULT_GITHUB_HOST;
    try {
      const raw = ctx.host.keychain.readGenericPassword(KEYCHAIN_SERVICE);
      if (raw) {
        const parsed = ctx.util.tryParseJson(raw);
        if (parsed && parsed.token) {
          const cachedHost = normalizeGitHubHost(parsed.domain || DEFAULT_GITHUB_HOST);
          if (cachedHost === expectedHost) {
            ctx.host.log.info("token loaded from OpenUsage keychain");
            return {
              token: parsed.token,
              domain: parsed.domain || null,
              source: "keychain",
            };
          }
        }
      }
    } catch (e) {
      ctx.host.log.info("OpenUsage keychain read failed: " + String(e));
    }
    return null;
  }

  function loadTokenFromGhCli(ctx, host) {
    const targetHost = host || DEFAULT_GITHUB_HOST;
    try {
      const raw = ctx.host.keychain.readGenericPassword("gh:" + targetHost);
      if (raw) {
        let token = raw;
        if (
          typeof token === "string" &&
          token.indexOf("go-keyring-base64:") === 0
        ) {
          token = ctx.base64.decode(token.slice("go-keyring-base64:".length));
        }
        if (token) {
          ctx.host.log.info("token loaded from gh CLI keychain");
          return {
            token: token,
            domain: targetHost !== DEFAULT_GITHUB_HOST ? targetHost : null,
            source: "gh-cli",
          };
        }
      }
    } catch (e) {
      ctx.host.log.info("gh CLI keychain read failed: " + String(e));
    }
    return null;
  }

  function loadTokenFromStateFile(ctx, host) {
    const expectedHost = host || DEFAULT_GITHUB_HOST;
    const data = readJson(ctx, ctx.app.pluginDataDir + "/auth.json");
    if (data && data.token) {
      const cachedHost = normalizeGitHubHost(data.domain || DEFAULT_GITHUB_HOST);
      if (cachedHost === expectedHost) {
        ctx.host.log.info("token loaded from state file");
        return {
          token: data.token,
          domain: data.domain || null,
          source: "state",
        };
      }
    }
    return null;
  }

  function isExtraAccountInstance(ctx) {
    const account = ctx.account;
    return !!(
      account &&
      account.instanceId &&
      account.baseProviderId &&
      account.instanceId !== account.baseProviderId
    );
  }

  function loadTokenFromProviderAccount(ctx) {
    const credential =
      ctx.util.readProviderCredential && ctx.util.readProviderCredential();
    if (credential && (credential.accessToken || credential.sessionKey)) {
      return {
        token: credential.accessToken || credential.sessionKey,
        domain: credential.domain || null,
        source: "provider-account",
      };
    }
    return null;
  }

  function buildTokenLoaders(ctx, host) {
    const expectedHost = host || DEFAULT_GITHUB_HOST;
    const providerCred = loadTokenFromProviderAccount(ctx);
    const extraAccount = isExtraAccountInstance(ctx);

    function providerLoader(cred) {
      return function () {
        ctx.host.log.info("token loaded from provider account");
        return cred;
      };
    }

    if (extraAccount) {
      return providerCred ? [providerLoader(providerCred)] : [];
    }

    let targetHost = expectedHost;
    let usableProviderCred = providerCred;
    let providerMatchesHost = false;
    if (providerCred && providerCred.domain) {
      const normalized = normalizeGitHubHost(providerCred.domain);
      if (!normalized) {
        throw INVALID_DOMAIN_MESSAGE;
      }
      if (expectedHost === DEFAULT_GITHUB_HOST) {
        targetHost = normalized;
        providerMatchesHost = true;
      } else if (normalized === expectedHost) {
        providerMatchesHost = true;
      } else {
        usableProviderCred = null;
      }
    }

    const preferProvider =
      usableProviderCred &&
      (expectedHost === DEFAULT_GITHUB_HOST || providerMatchesHost);

    const loaders = [];
    if (preferProvider) {
      loaders.push(providerLoader(usableProviderCred));
    }
    loaders.push(function () {
      return loadTokenFromKeychain(ctx, targetHost);
    });
    loaders.push(function () {
      return loadTokenFromGhCli(ctx, targetHost);
    });
    loaders.push(function () {
      return loadTokenFromStateFile(ctx, targetHost);
    });
    if (usableProviderCred && !preferProvider) {
      loaders.push(providerLoader(usableProviderCred));
    }
    return loaders;
  }

  function fetchUsage(ctx, token, host) {
    return ctx.util.request({
      method: "GET",
      url: apiUrl(host, "/copilot_internal/user"),
      headers: {
        Authorization: "token " + token,
        Accept: "application/json",
        "Editor-Version": "vscode/1.96.2",
        "Editor-Plugin-Version": "copilot-chat/0.26.7",
        "User-Agent": "GitHubCopilotChat/0.26.7",
        "X-Github-Api-Version": "2025-04-01",
      },
      timeoutMs: 10000,
    });
  }

  function readNumber(value) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim()) {
      const n = Number(value);
      return Number.isFinite(n) ? n : null;
    }
    return null;
  }

  function readBool(value) {
    if (typeof value === "boolean") return value;
    if (typeof value === "number") return value !== 0;
    if (typeof value === "string") {
      const v = value.trim().toLowerCase();
      if (v === "true" || v === "1") return true;
      if (v === "false" || v === "0") return false;
    }
    return null;
  }

  function clampPercent(value) {
    if (!Number.isFinite(value)) return 0;
    return Math.min(100, Math.max(0, value));
  }

  function snapshotLine(ctx, label, snapshot, resetDate) {
    if (!snapshot || typeof snapshot !== "object") return null;

    const entitlement = readNumber(snapshot.entitlement);
    const remaining = readNumber(snapshot.remaining);

    if (readBool(snapshot.unlimited) === true || entitlement === -1 || remaining === -1) {
      return null;
    }
    if (entitlement === 0) return null;

    let usedPercent = null;
    const percentRemaining = readNumber(snapshot.percent_remaining);
    if (percentRemaining !== null) {
      usedPercent = clampPercent(100 - percentRemaining);
    } else if (entitlement !== null && entitlement > 0 && remaining !== null) {
      usedPercent = clampPercent(100 - (remaining / entitlement) * 100);
    }
    if (usedPercent === null) return null;

    return ctx.line.progress({
      label: label,
      used: usedPercent,
      limit: 100,
      format: { kind: "percent" },
      resetsAt: ctx.util.toIso(resetDate),
      periodDurationMs: PERIOD_MS,
    });
  }

  function overageLine(ctx, snapshot) {
    if (!snapshot || typeof snapshot !== "object") return null;
    if (readBool(snapshot.overage_permitted) !== true) return null;
    const overage = Math.max(0, readNumber(snapshot.overage_count) || 0);
    return ctx.line.text({
      label: "Extra Usage",
      value: String(Math.floor(overage)),
    });
  }

  function limitedLine(ctx, label, remaining, total, resetDate) {
    const totalNum = readNumber(total);
    const remainingNum = readNumber(remaining);
    if (totalNum === null || totalNum <= 0 || remainingNum === null) return null;
    const used = Math.max(0, totalNum - remainingNum);
    const usedPercent = clampPercent((used / totalNum) * 100);
    return ctx.line.progress({
      label: label,
      used: usedPercent,
      limit: 100,
      format: { kind: "percent" },
      resetsAt: ctx.util.toIso(resetDate),
      periodDurationMs: PERIOD_MS,
    });
  }

  function fetchUserOrgs(ctx, token, host) {
    return ctx.util.request({
      method: "GET",
      url: apiUrl(host, "/user/orgs?per_page=100"),
      headers: {
        Authorization: "token " + token,
        Accept: "application/vnd.github+json",
        "User-Agent": "OpenUsage",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      timeoutMs: 15000,
    })
  }

  function fetchOrgBillingSummary(ctx, token, org, host) {
    const encoded = encodeURIComponent(org)
    return ctx.util.request({
      method: "GET",
      url: apiUrl(host, "/orgs/" + encoded + "/settings/billing/usage/summary"),
      headers: {
        Authorization: "token " + token,
        Accept: "application/vnd.github+json",
        "User-Agent": "OpenUsage",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      timeoutMs: 15000,
    })
  }

  function orgLoginsFromResponse(ctx, resp) {
    if (resp.status < 200 || resp.status >= 300) return []
    const data = ctx.util.tryParseJson(resp.bodyText)
    if (!Array.isArray(data)) return []
    const out = []
    for (let i = 0; i < data.length; i++) {
      const login = data[i] && data[i].login
      if (typeof login === "string" && login.trim()) out.push(login.trim())
    }
    return out
  }

  function orgBillingLines(ctx, summaryBody) {
    if (!summaryBody || typeof summaryBody !== "object") return null
    const items = summaryBody.usageItems
    if (!Array.isArray(items)) return null
    const creditItems = []
    for (let i = 0; i < items.length; i++) {
      const item = items[i]
      if (!item || typeof item !== "object") continue
      const product = typeof item.product === "string" ? item.product.trim().toLowerCase() : ""
      const unit = typeof item.unitType === "string" ? item.unitType.trim().toLowerCase() : ""
      if (product !== "copilot") continue
      if (unit !== "ai-units" && unit !== "ai-credits") continue
      creditItems.push(item)
    }
    if (creditItems.length === 0) return null
    let credits = 0
    let spend = 0
    for (let i = 0; i < creditItems.length; i++) {
      const item = creditItems[i]
      const qty = readNumber(item.grossQuantity)
      const net = readNumber(item.netAmount)
      if (qty !== null && qty > 0) credits += qty
      if (net !== null && net > 0) spend += net
    }
    return [
      ctx.line.text({ label: "Org Credits", value: String(Math.floor(credits)) + " credits" }),
      ctx.line.text({ label: "Org Spend", value: "$" + spend.toFixed(2) }),
    ]
  }

  function probeOrgBilling(ctx, token, host) {
    let orgResp
    try {
      orgResp = fetchUserOrgs(ctx, token, host)
    } catch (e) {
      ctx.host.log.warn("copilot org list failed: " + String(e))
      return []
    }
    const orgs = orgLoginsFromResponse(ctx, orgResp)
    for (let i = 0; i < orgs.length; i++) {
      const org = orgs[i]
      let summaryResp
      try {
        summaryResp = fetchOrgBillingSummary(ctx, token, org, host)
      } catch (e) {
        ctx.host.log.warn("copilot org billing failed for " + org + ": " + String(e))
        continue
      }
      if (summaryResp.status === 403 || summaryResp.status === 404) continue
      if (summaryResp.status < 200 || summaryResp.status >= 300) continue
      const body = ctx.util.tryParseJson(summaryResp.bodyText)
      const lines = orgBillingLines(ctx, body)
      if (lines && lines.length > 0) return lines
    }
    return []
  }

  function personalCreditsLines(ctx, snapshot) {
    if (!snapshot || typeof snapshot !== "object") return [];
    const creditsUsed = readNumber(snapshot.credits_used);
    if (creditsUsed === null || creditsUsed <= 0) return [];
    return [
      ctx.line.text({
        label: "Credits",
        value: String(Math.floor(creditsUsed)),
      }),
    ];
  }

  function mapUsage(ctx, data, token, host) {
    const lines = [];
    const resetDate = data.quota_reset_date || data.limited_user_reset_date;
    const snapshots = data.quota_snapshots;

    if (snapshots && typeof snapshots === "object") {
      const premium = snapshots.premium_interactions;
      const creditsLine = snapshotLine(ctx, "Credits", premium, resetDate);
      if (creditsLine) lines.push(creditsLine);
      const extraLine = overageLine(ctx, premium);
      if (extraLine) lines.push(extraLine);

      const chatLine = snapshotLine(ctx, "Chat", snapshots.chat, resetDate);
      if (chatLine) lines.push(chatLine);
      const completionsLine = snapshotLine(ctx, "Completions", snapshots.completions, resetDate);
      if (completionsLine) lines.push(completionsLine);
    }

    if (lines.length === 0 && data.limited_user_quotas && data.monthly_quotas) {
      const lq = data.limited_user_quotas;
      const mq = data.monthly_quotas;
      const reset = data.limited_user_reset_date;
      const chatLine = limitedLine(ctx, "Chat", lq.chat, mq.chat, reset);
      if (chatLine) lines.push(chatLine);
      const completionsLine = limitedLine(ctx, "Completions", lq.completions, mq.completions, reset);
      if (completionsLine) lines.push(completionsLine);
    }

    if (lines.length === 0) {
      if (readBool(data.token_based_billing) === true) {
        const premium = snapshots && typeof snapshots === "object" ? snapshots.premium_interactions : null;
        const personal = personalCreditsLines(ctx, premium);
        const orgLines = token ? probeOrgBilling(ctx, token, host) : [];
        return { lines: personal.concat(orgLines) };
      }
      throw "Copilot usage data is unavailable for this account.";
    }

    return { lines: lines };
  }

  function probe(ctx) {
    const configuredHost = resolveConfiguredHost(ctx);
    const loaders = buildTokenLoaders(ctx, configuredHost);

    let host = configuredHost;
    let token = null;
    let source = null;
    let resp = null;
    let lastNonAuthFailure = null;
    let triedAny = false;
    const triedTokens = {};
    const invalidTokens = {};

    for (let i = 0; i < loaders.length; i++) {
      const cred = loaders[i]();
      if (!cred || !cred.token) continue;

      let credHost = configuredHost;
      if (cred.domain) {
        const normalizedCredDomain = normalizeGitHubHost(cred.domain);
        if (!normalizedCredDomain) {
          throw INVALID_DOMAIN_MESSAGE;
        }
        credHost = normalizedCredDomain;
      }

      const attemptKey = credHost + "\0" + cred.token;
      if (triedTokens[attemptKey]) {
        if (cred.source === "keychain" && invalidTokens[attemptKey]) {
          clearCachedToken(ctx);
        }
        continue;
      }
      triedTokens[attemptKey] = true;
      const isFallback = triedAny;
      triedAny = true;

      let attemptResp;
      try {
        attemptResp = fetchUsage(ctx, cred.token, credHost);
      } catch (e) {
        ctx.host.log.error(
          (isFallback ? "fallback usage request exception: " : "usage request exception: ") +
            String(e),
        );
        lastNonAuthFailure = { kind: "network" };
        continue;
      }

      if (attemptResp.status >= 200 && attemptResp.status < 300) {
        host = credHost;
        token = cred.token;
        source = cred.source;
        resp = attemptResp;
        break;
      }

      if (attemptResp.status === 401 || attemptResp.status === 403) {
        invalidTokens[attemptKey] = true;
        if (cred.source === "keychain") {
          ctx.host.log.info("cached token invalid, trying fallback sources");
          clearCachedToken(ctx);
        } else {
          ctx.host.log.info(
            "token from " + cred.source + " invalid, trying fallback sources",
          );
        }
      } else {
        lastNonAuthFailure = { kind: "http", status: attemptResp.status };
        ctx.host.log.warn(
          "token from " +
            cred.source +
            " failed (HTTP " +
            String(attemptResp.status) +
            "), trying fallback sources",
        );
      }
    }

    if (!triedAny) {
      throw "Not logged in. Run `gh auth login` first.";
    }

    if (!resp) {
      if (lastNonAuthFailure) {
        if (lastNonAuthFailure.kind === "network") {
          throw "Usage request failed. Check your connection.";
        }
        ctx.host.log.error(
          "usage returned error: status=" + lastNonAuthFailure.status,
        );
        throw (
          "Usage request failed (HTTP " +
          String(lastNonAuthFailure.status) +
          "). Try again later."
        );
      }
      throw "Token invalid. Run `gh auth login` to re-authenticate.";
    }

    if (source === "gh-cli" && !lastNonAuthFailure) {
      saveToken(ctx, token, host);
    }

    const data = ctx.util.tryParseJson(resp.bodyText);
    if (data === null) {
      throw "Usage response invalid. Try again later.";
    }

    ctx.host.log.info("usage fetch succeeded");

    let plan = null;
    if (data.copilot_plan) {
      plan = ctx.fmt.planLabel(data.copilot_plan);
    }

    const mapped = mapUsage(ctx, data, token, host);
    return { plan: plan, lines: mapped.lines };
  }

  globalThis.__openusage_plugin = { id: "copilot", probe };
})();
