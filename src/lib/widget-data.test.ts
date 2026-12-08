import { describe, expect, it } from "vitest"
import { resolveWidgetData } from "@/lib/widget-data"

describe("resolveWidgetData", () => {
  it("formats absolute reset labels using formatResetAbsoluteLabel instead of raw ISO", () => {
    const nowMs = new Date(2026, 5, 1, 10, 0, 0).getTime()
    const resetsAt = new Date(2026, 5, 1, 15, 30, 0).toISOString()
    const data = resolveWidgetData({
      metricId: "claude:Session",
      displayName: "Session",
      line: {
        type: "progress",
        label: "Session",
        used: 40,
        limit: 100,
        format: { kind: "percent" },
        resetsAt,
        periodDurationMs: 5 * 60 * 60 * 1000,
      },
      displayMode: "left",
      resetTimerDisplayMode: "absolute",
      timeFormatMode: "24h",
      nowMs,
    })

    expect(data).not.toBeNull()
    expect(data!.textSecondary).toBe("Resets today at 15:30")
    expect(data!.textSecondary).not.toContain("T")
  })

  it("computes paceMark elapsed share on active progress windows and omits it at limit", () => {
    const nowMs = Date.parse("2026-06-01T12:00:00.000Z")
    const resetsAt = Date.parse("2026-06-02T00:00:00.000Z")
    const dayMs = 24 * 60 * 60 * 1000

    const active = resolveWidgetData({
      metricId: "codex:Daily",
      displayName: "Daily",
      line: {
        type: "progress",
        label: "Daily",
        used: 30,
        limit: 100,
        format: { kind: "percent" },
        resetsAt: new Date(resetsAt).toISOString(),
        periodDurationMs: dayMs,
      },
      displayMode: "used",
      resetTimerDisplayMode: "relative",
      nowMs,
    })
    expect(active!.paceMark).toBeCloseTo(0.5, 6)

    const maxed = resolveWidgetData({
      metricId: "codex:Daily",
      displayName: "Daily",
      line: {
        type: "progress",
        label: "Daily",
        used: 100,
        limit: 100,
        format: { kind: "percent" },
        resetsAt: new Date(resetsAt).toISOString(),
        periodDurationMs: dayMs,
      },
      displayMode: "used",
      resetTimerDisplayMode: "relative",
      nowMs,
    })
    expect(maxed!.paceMark).toBeNull()
  })
})
