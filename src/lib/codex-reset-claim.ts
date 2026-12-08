import type { ResetCreditItem } from "@/lib/plugin-types"

export type ResetClaimOutcome =
  | "success"
  | "nothing_to_reset"
  | "no_credit"
  | "unconfirmed"
  | "unavailable_now"
  | "not_permitted"
  | "not_next_reset"
  | `not_next_reset:${string}`
  | "failed"

export function baseResetClaimProvider(pluginId?: string): string {
  const id = pluginId?.trim() ?? ""
  if (!id) return ""
  const colon = id.indexOf(":")
  return colon >= 0 ? id.slice(0, colon) : id
}

/** Codex-only check kept for callers/tests inspecting Codex specifically. */
export function isCodexResetClaimPlugin(pluginId?: string): boolean {
  return baseResetClaimProvider(pluginId) === "codex"
}

/** Providers whose plugins implement interactive `claimResetCredit`. */
export function isResetClaimPlugin(pluginId?: string): boolean {
  const base = baseResetClaimProvider(pluginId)
  return base === "codex" || base === "claude" || base === "zai"
}

export function resetKindTitle(kind?: string | null): string | null {
  switch (kind) {
    case "session":
      return "Session Reset"
    case "weekly":
      return "Weekly Reset"
    case "fable":
      return "Fable Reset"
    case "full":
      return "Full Reset"
    default:
      return null
  }
}

export type ResetTimelineRow = {
  key: string
  expiresAt: string
  item?: ResetCreditItem
}

export type ResetCreditsContent =
  | { kind: "timeline"; expiries: string[]; rows: ResetTimelineRow[] }
  | { kind: "unknownExpiries"; count: number }
  | { kind: "empty" }

const KIND_ORDER: Record<string, number> = {
  session: 0,
  weekly: 1,
  fable: 2,
  full: 3,
}

/** Collapse consume HTTP response → popover outcome (mirrors CodexResetClaimService.outcome). */
export function outcomeFromConsume(statusCode: number, bodyText: string): ResetClaimOutcome {
  if (statusCode < 200 || statusCode >= 300) return "failed"
  let body: unknown
  try {
    body = JSON.parse(bodyText)
  } catch {
    return "failed"
  }
  if (!body || typeof body !== "object") return "failed"
  const code = (body as { code?: unknown }).code
  if (typeof code !== "string") return "failed"
  switch (code) {
    case "reset":
    case "already_redeemed":
      return "success"
    case "nothing_to_reset":
      return "nothing_to_reset"
    case "no_credit":
      return "no_credit"
    default:
      return "failed"
  }
}

export function parseExpiryMs(value: unknown): number | null {
  if (typeof value === "string") {
    const ms = Date.parse(value)
    return Number.isFinite(ms) ? ms : null
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    // Seconds since epoch if small; otherwise ms.
    return value < 1e12 ? value * 1000 : value
  }
  return null
}

/** Match an available credit by expiry (±1s). */
export function creditIdForExpiry(
  body: { credits?: unknown },
  expiryMs: number,
): string | null {
  const credits = body.credits
  if (!Array.isArray(credits)) return null
  for (const credit of credits) {
    if (!credit || typeof credit !== "object") continue
    const row = credit as { status?: unknown; expires_at?: unknown; id?: unknown }
    if (typeof row.status === "string" && row.status !== "available") continue
    const ms = parseExpiryMs(row.expires_at)
    if (ms == null) continue
    if (Math.abs(ms - expiryMs) < 1000 && typeof row.id === "string" && row.id) {
      return row.id
    }
  }
  return null
}

/** Empty expiries + count>0 → unknown; count 0 → empty; else timeline. */
export function resetsDetailContent(
  count: number,
  expiries: string[],
  items?: ResetCreditItem[],
): ResetCreditsContent {
  const validItems = (items ?? []).filter((item) => Number.isFinite(Date.parse(item.expiresAt)))
  if (validItems.length > 0) {
    const sorted = [...validItems].sort((a, b) => {
      const timeDiff = Date.parse(a.expiresAt) - Date.parse(b.expiresAt)
      if (timeDiff !== 0) return timeDiff
      const ka = a.kind && a.kind in KIND_ORDER ? KIND_ORDER[a.kind] : 99
      const kb = b.kind && b.kind in KIND_ORDER ? KIND_ORDER[b.kind] : 99
      if (ka !== kb) return ka - kb
      return String(a.claimId ?? "").localeCompare(String(b.claimId ?? ""))
    })
    const seen = new Map<string, number>()
    const rows: ResetTimelineRow[] = sorted.map((item) => {
      const baseKey = `${item.claimId ?? ""}|${item.kind ?? ""}|${item.expiresAt}`
      const ordinal = seen.get(baseKey) ?? 0
      seen.set(baseKey, ordinal + 1)
      return {
        key: `${baseKey}#${ordinal}`,
        expiresAt: item.expiresAt,
        item,
      }
    })
    return {
      kind: "timeline",
      expiries: rows.map((row) => row.expiresAt),
      rows,
    }
  }

  const valid = expiries.filter((iso) => Number.isFinite(Date.parse(iso)))
  if (valid.length > 0) {
    const sorted = [...valid].sort((a, b) => Date.parse(a) - Date.parse(b))
    const seen = new Map<string, number>()
    const rows: ResetTimelineRow[] = sorted.map((iso) => {
      const ordinal = seen.get(iso) ?? 0
      seen.set(iso, ordinal + 1)
      return { key: `${iso}#${ordinal}`, expiresAt: iso }
    })
    return { kind: "timeline", expiries: sorted, rows }
  }
  if (count > 0) return { kind: "unknownExpiries", count }
  return { kind: "empty" }
}

export function claimBannerText(outcome: ResetClaimOutcome): string {
  if (outcome.startsWith("not_next_reset:")) {
    const nextKind = outcome.slice("not_next_reset:".length)
    const nextTitle = resetKindTitle(nextKind)
    return `Claude wants ${nextTitle ? `your ${nextTitle}` : "another reset"} used first. Nothing was used.`
  }
  switch (outcome) {
    case "success":
      return "Reset claimed. Enjoy!"
    case "nothing_to_reset":
      return "Your usage doesn't need a reset yet"
    case "no_credit":
      return "That reset is no longer available"
    case "unconfirmed":
      return "Couldn't confirm the reset. Refresh to check your limits."
    case "unavailable_now":
      return "Resets can't be used right now. Please try again later."
    case "not_permitted":
      return "Your sign-in doesn't have permission to use resets. Sign in again to enable it."
    case "not_next_reset":
      return "Claude wants another reset used first. Nothing was used."
    case "failed":
    default:
      return "Couldn't reset usage. Please try again."
  }
}

const IMMINENT_MS = 5 * 60 * 1000
const CRITICAL_MS = 48 * 60 * 60 * 1000
const WARNING_MS = 7 * 24 * 60 * 60 * 1000

export type ExpirySeverity = "normal" | "warning" | "critical"

export function expirySeverity(remainingMs: number): ExpirySeverity {
  if (remainingMs <= CRITICAL_MS) return "critical"
  if (remainingMs <= WARNING_MS) return "warning"
  return "normal"
}

export function formatExpiryCountdown(remainingMs: number): string {
  if (remainingMs <= IMMINENT_MS) return "Expiring"
  const abs = Math.max(0, remainingMs)
  const totalMinutes = Math.floor(abs / (60 * 1000))
  const hours = Math.floor(totalMinutes / 60)
  const days = Math.floor(hours / 24)
  if (days >= 365) {
    const years = Math.floor(days / 365)
    const months = Math.floor((days % 365) / 30)
    return months > 0 ? `${years}y ${months}mo` : `${years}y`
  }
  if (days >= 30) {
    const months = Math.floor(days / 30)
    const remDays = days % 30
    return remDays > 0 ? `${months}mo ${remDays}d` : `${months}mo`
  }
  if (days > 0) {
    const remHours = hours % 24
    return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`
  }
  if (hours > 0) {
    const remMinutes = totalMinutes % 60
    return remMinutes > 0 ? `${hours}h ${remMinutes}m` : `${hours}h`
  }
  return `${Math.max(1, totalMinutes)}m`
}

export function formatExpiryTime(iso: string): string {
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return "Unknown"
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(ms)
}

export function parseAvailableCount(value: string): number {
  const match = String(value ?? "").match(/(\d+)\s+available/i)
  if (!match) return 0
  const n = Number(match[1])
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0
}
