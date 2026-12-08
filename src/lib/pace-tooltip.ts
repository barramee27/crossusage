import type { PaceResult, PaceStatus } from "@/lib/pace-status"
import type { ProgressFormat } from "@/lib/plugin-types"
import type { DisplayMode } from "@/lib/settings"
import i18n from "@/i18n"
import { formatMoney } from "@/lib/locale-format"
import { formatCountNumber } from "@/lib/utils"

function t(key: string, options?: Record<string, unknown>): string {
  return i18n.t(key, options)
}

export function getPaceStatusText(status: PaceStatus): string {
  if (status === "ahead") return t("pace.plentyOfRoom")
  if (status === "on-track") return t("pace.rightOnTarget")
  return t("pace.willRunOut")
}

function calendarYearsMonthsRemainderMs(nowMs: number, targetMs: number): {
  years: number
  months: number
  remMs: number
} {
  const start = new Date(nowMs)
  const end = new Date(targetMs)
  let totalMonths =
    (end.getFullYear() - start.getFullYear()) * 12 + (end.getMonth() - start.getMonth())

  const addMonths = (monthsToAdd: number): number => {
    const candidate = new Date(start.getTime())
    const expectedMonth = (start.getMonth() + monthsToAdd) % 12
    candidate.setMonth(start.getMonth() + monthsToAdd)
    // Clamp month overflow (e.g. Jan 31 + 1 month → Feb 28/29)
    if (((candidate.getMonth() % 12) + 12) % 12 !== ((expectedMonth % 12) + 12) % 12) {
      candidate.setDate(0)
    }
    return candidate.getTime()
  }

  let anchorMs = addMonths(totalMonths)
  while (totalMonths > 0 && anchorMs > targetMs) {
    totalMonths -= 1
    anchorMs = addMonths(totalMonths)
  }

  const years = Math.floor(totalMonths / 12)
  const months = totalMonths % 12
  return { years, months, remMs: Math.max(0, targetMs - anchorMs) }
}

export function formatCompactDuration(deltaMs: number, nowMs?: number): string | null {
  if (!Number.isFinite(deltaMs) || deltaMs <= 0) return null
  const totalSeconds = Math.floor(deltaMs / 1000)
  const totalMinutes = Math.floor(totalSeconds / 60)
  if (totalMinutes <= 0) return t("pace.underOneMinute")

  const totalHours = Math.floor(totalMinutes / 60)
  const totalDays = Math.floor(totalHours / 24)

  if (totalDays >= 28) {
    let years = 0
    let months = 0
    let remDays = 0
    if (nowMs !== undefined && Number.isFinite(nowMs)) {
      const cal = calendarYearsMonthsRemainderMs(nowMs, nowMs + deltaMs)
      years = cal.years
      months = cal.months
      remDays = Math.floor(cal.remMs / (24 * 60 * 60 * 1000))
    } else if (totalDays >= 30) {
      years = Math.floor(totalDays / 365)
      const afterYears = totalDays % 365
      months = Math.floor(afterYears / 30)
      remDays = afterYears % 30
    }
    if (years > 0) {
      return months > 0
        ? t("pace.durationYearsMonths", { years, months, defaultValue: "{{years}}y {{months}}mo" })
        : t("pace.durationYears", { years, defaultValue: "{{years}}y" })
    }
    if (months > 0) {
      return remDays > 0
        ? t("pace.durationMonthsDays", { months, days: remDays, defaultValue: "{{months}}mo {{days}}d" })
        : t("pace.durationMonths", { months, defaultValue: "{{months}}mo" })
    }
  }

  const hours = totalHours % 24
  const minutes = totalMinutes % 60

  if (totalDays > 0) {
    return hours > 0
      ? t("pace.durationDaysHours", { days: totalDays, hours })
      : t("pace.durationDays", { days: totalDays, defaultValue: "{{days}}d" })
  }
  if (totalHours > 0) {
    return minutes > 0
      ? t("pace.durationHoursMinutes", { hours: totalHours, minutes })
      : t("pace.durationHours", { hours: totalHours, defaultValue: "{{hours}}h" })
  }
  return t("pace.durationMinutes", { minutes: totalMinutes })
}

function getRunsOutDurationText({
  paceResult,
  used,
  limit,
  periodDurationMs,
  resetsAtMs,
  nowMs,
}: {
  paceResult: PaceResult | null
  used: number
  limit: number
  periodDurationMs: number
  resetsAtMs: number
  nowMs: number
}): string | null {
  if (!paceResult || paceResult.status !== "behind") return null
  const rate = paceResult.projectedUsage / periodDurationMs
  if (rate <= 0) return null
  const etaMs = (limit - used) / rate
  const remainingMs = resetsAtMs - nowMs
  if (etaMs <= 0 || etaMs >= remainingMs) return null
  return formatCompactDuration(etaMs)
}

/**
 * ETA text for when usage will hit the limit, e.g. "Runs out in 4d 5h".
 * Returns null if not behind pace or ETA can't be computed.
 */
export function formatRunsOutText({
  paceResult,
  used,
  limit,
  periodDurationMs,
  resetsAtMs,
  nowMs,
}: {
  paceResult: PaceResult | null
  used: number
  limit: number
  periodDurationMs: number
  resetsAtMs: number
  nowMs: number
}): string | null {
  const durationText = getRunsOutDurationText({ paceResult, used, limit, periodDurationMs, resetsAtMs, nowMs })
  return durationText ? t("pace.runsOutIn", { duration: durationText }) : null
}

export function buildPaceDetailText({
  paceResult,
  used,
  limit,
  periodDurationMs,
  resetsAtMs,
  nowMs,
  displayMode,
}: {
  paceResult: PaceResult | null
  used: number
  limit: number
  periodDurationMs: number
  resetsAtMs: number
  nowMs: number
  displayMode: DisplayMode
}): string | null {
  if (!paceResult || !Number.isFinite(limit) || limit <= 0 || paceResult.projectedUsage === 0) return null

  if (paceResult.status === "behind") {
    const durationText = getRunsOutDurationText({ paceResult, used, limit, periodDurationMs, resetsAtMs, nowMs })
    if (durationText) return t("pace.limitIn", { duration: durationText })
  }

  const projectedPercent = Math.min(100, Math.round((paceResult.projectedUsage / limit) * 100))
  const shownPercent = displayMode === "left" ? 100 - projectedPercent : projectedPercent
  const suffix = displayMode === "left" ? t("pace.leftAtReset") : t("pace.usedAtReset")
  return `${shownPercent}% ${suffix}`
}

export function formatDeficitText(
  deficit: number,
  format: ProgressFormat,
  displayMode: DisplayMode
): string | null {
  if (!Number.isFinite(deficit) || deficit <= 0) return null

  const suffix = displayMode === "left" ? t("pace.short") : t("pace.inDeficit")
  if (format.kind === "percent") {
    const roundedPercent = Math.round(deficit)
    return roundedPercent > 0 ? `${roundedPercent}% ${suffix}` : null
  }

  const roundedToCents = Math.round(deficit * 100) / 100
  if (roundedToCents <= 0) return null

  if (format.kind === "dollars") {
    return `${formatMoney(roundedToCents, { sourceCurrency: "USD" })} ${suffix}`
  }
  return `${formatCountNumber(roundedToCents)} ${format.suffix} ${suffix}`
}
