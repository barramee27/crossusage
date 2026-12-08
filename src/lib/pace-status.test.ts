import { describe, expect, it } from "vitest"

import {
  calculateDeficit,
  calculateElapsedShare,
  calculatePaceStatus,
  hasResetWindowAdvanced,
  isUnusedNearReset,
} from "@/lib/pace-status"

const ONE_DAY_MS = 24 * 60 * 60 * 1000

function midPeriodNowAndReset() {
  const resetsAtMs = Date.parse("2026-02-03T00:00:00.000Z")
  const nowMs = Date.parse("2026-02-02T12:00:00.000Z")
  return { resetsAtMs, nowMs }
}

describe("pace-status", () => {
  it("returns null for non-finite inputs", () => {
    const { resetsAtMs, nowMs } = midPeriodNowAndReset()
    expect(calculatePaceStatus(Number.NaN, 100, resetsAtMs, ONE_DAY_MS, nowMs)).toBeNull()
    expect(calculatePaceStatus(10, Number.POSITIVE_INFINITY, resetsAtMs, ONE_DAY_MS, nowMs)).toBeNull()
    expect(calculatePaceStatus(10, 100, Number.NaN, ONE_DAY_MS, nowMs)).toBeNull()
    expect(calculatePaceStatus(10, 100, resetsAtMs, Number.NaN, nowMs)).toBeNull()
    expect(calculatePaceStatus(10, 100, resetsAtMs, ONE_DAY_MS, Number.NaN)).toBeNull()
  })

  it("returns null for invalid limits or period duration", () => {
    const { resetsAtMs, nowMs } = midPeriodNowAndReset()
    expect(calculatePaceStatus(10, 0, resetsAtMs, ONE_DAY_MS, nowMs)).toBeNull()
    expect(calculatePaceStatus(10, -5, resetsAtMs, ONE_DAY_MS, nowMs)).toBeNull()
    expect(calculatePaceStatus(10, 100, resetsAtMs, 0, nowMs)).toBeNull()
    expect(calculatePaceStatus(10, 100, resetsAtMs, -ONE_DAY_MS, nowMs)).toBeNull()
  })

  it("returns null when period has not started or is already reset", () => {
    const resetsAtMs = Date.parse("2026-02-03T00:00:00.000Z")
    const periodDurationMs = ONE_DAY_MS
    const periodStartMs = resetsAtMs - periodDurationMs
    expect(calculatePaceStatus(10, 100, resetsAtMs, periodDurationMs, periodStartMs)).toBeNull()
    expect(calculatePaceStatus(10, 100, resetsAtMs, periodDurationMs, resetsAtMs)).toBeNull()
    expect(calculatePaceStatus(10, 100, resetsAtMs, periodDurationMs, resetsAtMs + 1)).toBeNull()
  })

  it("returns null when less than minimum elapsed time in the period", () => {
    const resetsAtMs = Date.parse("2026-02-03T00:00:00.000Z")
    const periodDurationMs = ONE_DAY_MS
    const periodStartMs = resetsAtMs - periodDurationMs
    const minElapsed = Math.max(60_000, periodDurationMs * 0.01)
    const beforeThresholdNowMs = periodStartMs + Math.floor(minElapsed * 0.5)
    expect(calculatePaceStatus(10, 100, resetsAtMs, periodDurationMs, beforeThresholdNowMs)).toBeNull()
  })

  it("returns null for zero usage (no burn rate to project)", () => {
    const { resetsAtMs, nowMs } = midPeriodNowAndReset()
    expect(calculatePaceStatus(0, 100, resetsAtMs, ONE_DAY_MS, nowMs)).toBeNull()
  })

  it("returns behind for over-limit usage (skips 5% threshold)", () => {
    const { resetsAtMs, nowMs } = midPeriodNowAndReset()
    const result = calculatePaceStatus(120, 100, resetsAtMs, ONE_DAY_MS, nowMs)
    expect(result).toEqual({ status: "behind", projectedUsage: 240 })
  })

  it("classifies ahead of pace", () => {
    const { resetsAtMs, nowMs } = midPeriodNowAndReset()
    const result = calculatePaceStatus(30, 100, resetsAtMs, ONE_DAY_MS, nowMs)
    expect(result).toEqual({ status: "ahead", projectedUsage: 60 })
  })

  it("classifies on-track", () => {
    const { resetsAtMs, nowMs } = midPeriodNowAndReset()
    const result = calculatePaceStatus(45, 100, resetsAtMs, ONE_DAY_MS, nowMs)
    expect(result).toEqual({ status: "on-track", projectedUsage: 90 })
  })

  it("classifies behind", () => {
    const { resetsAtMs, nowMs } = midPeriodNowAndReset()
    const result = calculatePaceStatus(60, 100, resetsAtMs, ONE_DAY_MS, nowMs)
    expect(result).toEqual({ status: "behind", projectedUsage: 120 })
  })

  it("keeps 80% projected usage in ahead status", () => {
    const { resetsAtMs, nowMs } = midPeriodNowAndReset()
    const result = calculatePaceStatus(40, 100, resetsAtMs, ONE_DAY_MS, nowMs)
    expect(result).toEqual({ status: "ahead", projectedUsage: 80 })
  })

  it("keeps 100% projected usage in on-track status", () => {
    const { resetsAtMs, nowMs } = midPeriodNowAndReset()
    const result = calculatePaceStatus(50, 100, resetsAtMs, ONE_DAY_MS, nowMs)
    expect(result).toEqual({ status: "on-track", projectedUsage: 100 })
  })
})

describe("calculateDeficit", () => {
  it("returns null for non-finite inputs", () => {
    const { resetsAtMs, nowMs } = midPeriodNowAndReset()
    expect(calculateDeficit(Number.NaN, 100, resetsAtMs, ONE_DAY_MS, nowMs)).toBeNull()
    expect(calculateDeficit(10, Number.POSITIVE_INFINITY, resetsAtMs, ONE_DAY_MS, nowMs)).toBeNull()
    expect(calculateDeficit(10, 100, Number.NaN, ONE_DAY_MS, nowMs)).toBeNull()
  })

  it("returns null for invalid limits or period duration", () => {
    const { resetsAtMs, nowMs } = midPeriodNowAndReset()
    expect(calculateDeficit(10, 0, resetsAtMs, ONE_DAY_MS, nowMs)).toBeNull()
    expect(calculateDeficit(10, 100, resetsAtMs, 0, nowMs)).toBeNull()
  })

  it("returns null when period has not started or is already reset", () => {
    const resetsAtMs = Date.parse("2026-02-03T00:00:00.000Z")
    const periodStartMs = resetsAtMs - ONE_DAY_MS
    expect(calculateDeficit(60, 100, resetsAtMs, ONE_DAY_MS, periodStartMs)).toBeNull()
    expect(calculateDeficit(60, 100, resetsAtMs, ONE_DAY_MS, resetsAtMs)).toBeNull()
  })

  it("returns null when less than minimum elapsed time in the period", () => {
    const resetsAtMs = Date.parse("2026-02-03T00:00:00.000Z")
    const periodStartMs = resetsAtMs - ONE_DAY_MS
    const minElapsed = Math.max(60_000, ONE_DAY_MS * 0.01)
    const earlyMs = periodStartMs + Math.floor(minElapsed * 0.5)
    expect(calculateDeficit(60, 100, resetsAtMs, ONE_DAY_MS, earlyMs)).toBeNull()
  })

  it("returns deficit for over-limit usage even before minimum elapsed time", () => {
    const resetsAtMs = Date.parse("2026-02-03T00:00:00.000Z")
    const periodStartMs = resetsAtMs - ONE_DAY_MS
    const minElapsed = Math.max(60_000, ONE_DAY_MS * 0.01)
    const earlyMs = periodStartMs + Math.floor(minElapsed * 0.5)
    const deficit = calculateDeficit(120, 100, resetsAtMs, ONE_DAY_MS, earlyMs)
    expect(deficit).toBeCloseTo(119.5, 6)
  })

  it("returns deficit when usage exceeds expected pace", () => {
    const { resetsAtMs, nowMs } = midPeriodNowAndReset()
    // 50% elapsed, 60% used → deficit = 60 - 50 = 10
    expect(calculateDeficit(60, 100, resetsAtMs, ONE_DAY_MS, nowMs)).toBe(10)
  })

  it("returns null when usage is at or below expected pace", () => {
    const { resetsAtMs, nowMs } = midPeriodNowAndReset()
    // 50% elapsed, 50% used → no deficit
    expect(calculateDeficit(50, 100, resetsAtMs, ONE_DAY_MS, nowMs)).toBeNull()
    // 50% elapsed, 30% used → ahead
    expect(calculateDeficit(30, 100, resetsAtMs, ONE_DAY_MS, nowMs)).toBeNull()
  })

  it("returns deficit when over limit", () => {
    const { resetsAtMs, nowMs } = midPeriodNowAndReset()
    // 50% elapsed, 120% used → deficit = 120 - 50 = 70
    expect(calculateDeficit(120, 100, resetsAtMs, ONE_DAY_MS, nowMs)).toBe(70)
  })
})

describe("calculateElapsedShare", () => {
  it("returns elapsed fraction after minimum elapsed threshold", () => {
    const { resetsAtMs, nowMs } = midPeriodNowAndReset()
    expect(calculateElapsedShare(resetsAtMs, ONE_DAY_MS, nowMs)).toBeCloseTo(0.5, 6)
  })

  it("returns null before minimum elapsed or after reset", () => {
    const resetsAtMs = Date.parse("2026-02-03T00:00:00.000Z")
    const periodStartMs = resetsAtMs - ONE_DAY_MS
    expect(calculateElapsedShare(resetsAtMs, ONE_DAY_MS, periodStartMs + 1000)).toBeNull()
    expect(calculateElapsedShare(resetsAtMs, ONE_DAY_MS, resetsAtMs + 1000)).toBeNull()
  })
})

describe("hasResetWindowAdvanced", () => {
  it("stays false while previous reset is still in the future even if reset moved forward", () => {
    const nowMs = Date.parse("2026-06-01T12:00:00.000Z")
    const previousResetMs = nowMs + 60 * 60 * 1000
    const movedResetMs = previousResetMs + 10 * 60 * 1000
    expect(hasResetWindowAdvanced(movedResetMs, previousResetMs, nowMs)).toBe(false)
  })

  it("returns true once previous reset has passed and new reset advanced past tolerance", () => {
    const previousResetMs = Date.parse("2026-06-01T12:00:00.000Z")
    const nowMs = previousResetMs + 1000
    expect(hasResetWindowAdvanced(previousResetMs + 30_000, previousResetMs, nowMs)).toBe(false)
    expect(hasResetWindowAdvanced(previousResetMs + 5 * 60 * 60 * 1000, previousResetMs, nowMs)).toBe(true)
  })
})

describe("isUnusedNearReset", () => {
  it("matches non-dollar multi-day limits resetting within 24h with >50% left", () => {
    const nowMs = Date.parse("2026-06-01T12:00:00.000Z")
    const resetsAtMs = nowMs + 6 * 60 * 60 * 1000
    const weekMs = 7 * ONE_DAY_MS
    expect(
      isUnusedNearReset({
        used: 30,
        limit: 100,
        formatKind: "percent",
        resetsAtMs,
        periodDurationMs: weekMs,
        nowMs,
      }),
    ).toBe(true)
    expect(
      isUnusedNearReset({
        used: 50,
        limit: 100,
        formatKind: "percent",
        resetsAtMs,
        periodDurationMs: weekMs,
        nowMs,
      }),
    ).toBe(false)
    expect(
      isUnusedNearReset({
        used: 10,
        limit: 100,
        formatKind: "dollars",
        resetsAtMs,
        periodDurationMs: weekMs,
        nowMs,
      }),
    ).toBe(false)
    expect(
      isUnusedNearReset({
        used: 10,
        limit: 100,
        formatKind: "percent",
        resetsAtMs,
        periodDurationMs: ONE_DAY_MS,
        nowMs,
      }),
    ).toBe(false)
    expect(
      isUnusedNearReset({
        used: 10,
        limit: 100,
        formatKind: "percent",
        resetsAtMs: nowMs + 25 * 60 * 60 * 1000,
        periodDurationMs: weekMs,
        nowMs,
      }),
    ).toBe(false)
  })
})
