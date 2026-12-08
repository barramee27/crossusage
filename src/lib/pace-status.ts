export type PaceStatus = "ahead" | "on-track" | "behind"

export type PaceResult = {
  status: PaceStatus
  /** Projected usage at end of period (same unit as used/limit) */
  projectedUsage: number
}

/** Minimum elapsed time before burn-rate projection is meaningful. */
export function minimumElapsedMs(periodDurationMs: number): number {
  if (!Number.isFinite(periodDurationMs) || periodDurationMs <= 0) return 60_000
  return Math.max(60_000, periodDurationMs * 0.01)
}

/**
 * A rolling window whose reset is still (nearly) a full period away has not started yet.
 */
export function isFreshUsageWindow(
  resetsAtMs: number,
  periodDurationMs: number,
  nowMs: number
): boolean {
  if (!Number.isFinite(resetsAtMs) || !Number.isFinite(periodDurationMs) || periodDurationMs <= 0) {
    return false
  }
  if (!Number.isFinite(nowMs) || nowMs >= resetsAtMs) return false
  const graceMs = minimumElapsedMs(periodDurationMs)
  return resetsAtMs - nowMs >= periodDurationMs - graceMs
}

/**
 * Calculate pace status based on current usage rate vs. period duration.
 */
export function calculatePaceStatus(
  used: number,
  limit: number,
  resetsAtMs: number,
  periodDurationMs: number,
  nowMs: number
): PaceResult | null {
  if (
    !Number.isFinite(used) ||
    !Number.isFinite(limit) ||
    !Number.isFinite(resetsAtMs) ||
    !Number.isFinite(periodDurationMs) ||
    !Number.isFinite(nowMs)
  ) {
    return null
  }

  if (limit <= 0 || periodDurationMs <= 0 || used <= 0) return null

  const periodStartMs = resetsAtMs - periodDurationMs
  const elapsedMs = nowMs - periodStartMs
  if (elapsedMs <= 0 || nowMs >= resetsAtMs) return null

  const minElapsed = minimumElapsedMs(periodDurationMs)
  if (elapsedMs < minElapsed) return null

  const usageRate = used / elapsedMs
  const projectedUsage = usageRate * periodDurationMs

  // Already at/over limit = definitionally behind (skip minimum-elapsed threshold)
  if (used >= limit) return { status: "behind", projectedUsage }

  // Normal classification
  let status: PaceStatus
  if (projectedUsage <= limit * 0.8) {
    status = "ahead"
  } else if (projectedUsage <= limit) {
    status = "on-track"
  } else {
    status = "behind"
  }

  return { status, projectedUsage }
}

/**
 * How much usage exceeds the ideal linear pace (same unit as used/limit).
 * Returns positive deficit or null when ahead/on-pace/incalculable.
 */
export function calculateDeficit(
  used: number,
  limit: number,
  resetsAtMs: number,
  periodDurationMs: number,
  nowMs: number
): number | null {
  if (
    !Number.isFinite(used) ||
    !Number.isFinite(limit) ||
    !Number.isFinite(resetsAtMs) ||
    !Number.isFinite(periodDurationMs) ||
    !Number.isFinite(nowMs)
  ) {
    return null
  }
  if (limit <= 0 || periodDurationMs <= 0) return null

  const periodStartMs = resetsAtMs - periodDurationMs
  const elapsedMs = nowMs - periodStartMs
  if (elapsedMs <= 0 || nowMs >= resetsAtMs) return null

  const minElapsed = minimumElapsedMs(periodDurationMs)
  if (elapsedMs < minElapsed && used < limit) return null

  const elapsedFraction = elapsedMs / periodDurationMs
  const expectedUsage = elapsedFraction * limit
  const deficit = used - expectedUsage
  return deficit > 0 ? deficit : null
}

/** Round reset timestamps to the nearest minute so sub-minute jitter does not re-fire alerts. */
export function stableResetKeyMs(resetsAtMs: number): number {
  if (!Number.isFinite(resetsAtMs)) return resetsAtMs
  return Math.round(resetsAtMs / 60_000) * 60_000
}

const RESET_ADVANCE_TOLERANCE_MS = 60_000
const USE_IT_OR_LOSE_IT_WINDOW_MS = 24 * 60 * 60 * 1000

/**
 * Fraction of the current quota period that has elapsed (0..1),
 * or null if the period has not meaningfully started or has already ended.
 */
export function calculateElapsedShare(
  resetsAtMs: number,
  periodDurationMs: number,
  nowMs: number,
): number | null {
  if (
    !Number.isFinite(resetsAtMs) ||
    !Number.isFinite(periodDurationMs) ||
    !Number.isFinite(nowMs) ||
    periodDurationMs <= 0
  ) {
    return null
  }
  const periodStartMs = resetsAtMs - periodDurationMs
  const elapsedMs = nowMs - periodStartMs
  if (elapsedMs <= 0 || nowMs >= resetsAtMs) return null
  if (elapsedMs < minimumElapsedMs(periodDurationMs)) return null
  return Math.min(1, Math.max(0, elapsedMs / periodDurationMs))
}

/**
 * Start a new alert window only after the previous reset time has passed
 * AND the new reset time moved forward past sub-minute jitter.
 * Prevents rolling-window sessions (whose reset slides forward before expiring)
 * from re-triggering alerts within the same window.
 */
export function hasResetWindowAdvanced(
  resetsAtMs: number,
  previousResetMs: number,
  nowMs: number,
): boolean {
  if (
    !Number.isFinite(resetsAtMs) ||
    !Number.isFinite(previousResetMs) ||
    !Number.isFinite(nowMs)
  ) {
    return false
  }
  return previousResetMs <= nowMs && resetsAtMs - previousResetMs > RESET_ADVANCE_TOLERANCE_MS
}

/**
 * "Use It or Lose It": a non-dollar limit with period > 24h that resets within 24h
 * and still has more than 50% remaining.
 */
export function isUnusedNearReset(args: {
  used: number
  limit: number
  formatKind: "percent" | "dollars" | "count"
  resetsAtMs: number
  periodDurationMs: number
  nowMs: number
}): boolean {
  const { used, limit, formatKind, resetsAtMs, periodDurationMs, nowMs } = args
  if (formatKind === "dollars") return false
  if (
    !Number.isFinite(used) ||
    !Number.isFinite(limit) ||
    !Number.isFinite(resetsAtMs) ||
    !Number.isFinite(periodDurationMs) ||
    !Number.isFinite(nowMs)
  ) {
    return false
  }
  if (limit <= 0 || periodDurationMs <= USE_IT_OR_LOSE_IT_WINDOW_MS) return false
  const remainingMs = resetsAtMs - nowMs
  if (remainingMs <= 0 || remainingMs > USE_IT_OR_LOSE_IT_WINDOW_MS) return false
  const remainingPct = Math.round(((limit - used) / limit) * 100)
  return remainingPct > 50
}
