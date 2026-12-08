import { renderHook } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { PluginOutput } from "@/lib/plugin-types"
import { useAppPluginStore } from "@/stores/app-plugin-store"
import { useAppPreferencesStore } from "@/stores/app-preferences-store"

const { sendNotificationAsync } = vi.hoisted(() => ({
  sendNotificationAsync: vi.fn(() => Promise.resolve()),
}))

vi.mock("@/lib/notification", () => ({
  sendNotificationAsync,
}))

vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: (path: string) => path,
}))

import { useUsageAlert } from "@/hooks/app/use-usage-alert"

const WEEK_MS = 7 * 24 * 60 * 60 * 1000

function makeOutput(overrides: Partial<PluginOutput> = {}): PluginOutput {
  const resetsAt = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString()
  return {
    providerId: "cursor",
    displayName: "Cursor",
    lines: [
      {
        type: "progress",
        label: "Total usage",
        used: 80,
        limit: 100,
        format: { kind: "percent" },
        resetsAt,
        periodDurationMs: WEEK_MS,
      },
    ],
    iconUrl: "icon",
    ...overrides,
  }
}

describe("useUsageAlert", () => {
  beforeEach(() => {
    sendNotificationAsync.mockClear()
    useAppPreferencesStore.getState().resetState()
    useAppPluginStore.getState().resetState()

    useAppPreferencesStore.getState().setUsageAlertEnabled(true)
    useAppPreferencesStore.getState().setUsageAlertThreshold(20)
    useAppPreferencesStore.getState().setUsagePaceAlertEnabled(true)

    useAppPluginStore.getState().setPluginsMeta([
      {
        id: "cursor",
        name: "Cursor",
        iconUrl: "icon",
        iconFilePath: "/icon.png",
        brandColor: "#000",
        lines: [{ type: "progress", label: "Total usage", scope: "overview" }],
        primaryCandidates: ["Total usage"],
      },
    ])
    useAppPluginStore.getState().setPluginSettings({
      order: ["cursor"],
      disabled: [],
    })
  })

  it("sends low-remaining alert on primary progress line", () => {
    const { result } = renderHook(() => useUsageAlert())
    result.current.checkUsageAlert(makeOutput())

    expect(sendNotificationAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.stringContaining("Less than 20% remaining on Cursor (Total usage)"),
      }),
    )
  })

  it("sends pace-behind alert when projected to exceed limit before reset", () => {
    const { result } = renderHook(() => useUsageAlert())
    result.current.checkUsageAlert(makeOutput())

    expect(sendNotificationAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.stringContaining("projected to run out before reset"),
      }),
    )
  })

  it("skips pace alerts when usagePaceAlertEnabled is false", () => {
    useAppPreferencesStore.getState().setUsagePaceAlertEnabled(false)
    const { result } = renderHook(() => useUsageAlert())
    result.current.checkUsageAlert(makeOutput())

    expect(sendNotificationAsync).toHaveBeenCalledTimes(1)
    expect(sendNotificationAsync.mock.calls[0][0].body).not.toContain("projected to run out")
  })

  it("does nothing when alerts are disabled", () => {
    useAppPreferencesStore.getState().setUsageAlertEnabled(false)
    const { result } = renderHook(() => useUsageAlert())
    result.current.checkUsageAlert(makeOutput())

    expect(sendNotificationAsync).not.toHaveBeenCalled()
  })

  it("does not re-fire pace alert when a rolling reset moves forward before expiring", () => {
    useAppPreferencesStore.getState().setUsageAlertThreshold(5)
    const now = Date.parse("2026-06-01T12:00:00.000Z")
    const dateSpy = vi.spyOn(Date, "now").mockReturnValue(now)
    try {
      const { result } = renderHook(() => useUsageAlert())
      const firstReset = new Date(now + 3 * 24 * 60 * 60 * 1000).toISOString()
      const shiftedReset = new Date(now + 3 * 24 * 60 * 60 * 1000 + 5 * 60 * 1000).toISOString()

      result.current.checkUsageAlert(
        makeOutput({
          lines: [
            {
              type: "progress",
              label: "Total usage",
              used: 80,
              limit: 100,
              format: { kind: "percent" },
              resetsAt: firstReset,
              periodDurationMs: WEEK_MS,
            },
          ],
        }),
      )
      expect(sendNotificationAsync).toHaveBeenCalledTimes(1)

      // Rolling session reset shifts forward 5 minutes before the old reset expired: must NOT re-fire.
      result.current.checkUsageAlert(
        makeOutput({
          lines: [
            {
              type: "progress",
              label: "Total usage",
              used: 82,
              limit: 100,
              format: { kind: "percent" },
              resetsAt: shiftedReset,
              periodDurationMs: WEEK_MS,
            },
          ],
        }),
      )
      expect(sendNotificationAsync).toHaveBeenCalledTimes(1)

      // Once the old reset has actually passed, a new window CAN alert again.
      const nextNow = Date.parse(firstReset) + 2 * 24 * 60 * 60 * 1000
      dateSpy.mockReturnValue(nextNow)
      const nextWindowReset = new Date(nextNow + 5 * 24 * 60 * 60 * 1000).toISOString()
      result.current.checkUsageAlert(
        makeOutput({
          lines: [
            {
              type: "progress",
              label: "Total usage",
              used: 80,
              limit: 100,
              format: { kind: "percent" },
              resetsAt: nextWindowReset,
              periodDurationMs: WEEK_MS,
            },
          ],
        }),
      )
      expect(sendNotificationAsync).toHaveBeenCalledTimes(2)
    } finally {
      dateSpy.mockRestore()
    }
  })

  it("fires Use It or Lose It once per window when >50% remains within 24h of a weekly reset", () => {
    useAppPreferencesStore.getState().setUsageUseItOrLoseItAlertEnabled(true)
    useAppPreferencesStore.getState().setUsagePaceAlertEnabled(false)
    const now = Date.parse("2026-06-01T12:00:00.000Z")
    const dateSpy = vi.spyOn(Date, "now").mockReturnValue(now)
    try {
      const { result } = renderHook(() => useUsageAlert())
      const resetsSoon = new Date(now + 6 * 60 * 60 * 1000).toISOString()
      const output = makeOutput({
        lines: [
          {
            type: "progress",
            label: "Weekly",
            used: 30,
            limit: 100,
            format: { kind: "percent" },
            resetsAt: resetsSoon,
            periodDurationMs: WEEK_MS,
          },
          {
            type: "progress",
            label: "Session",
            used: 10,
            limit: 100,
            format: { kind: "percent" },
            resetsAt: new Date(now + 2 * 60 * 60 * 1000).toISOString(),
            periodDurationMs: 5 * 60 * 60 * 1000,
          },
          {
            type: "progress",
            label: "Extra Usage",
            used: 10,
            limit: 100,
            format: { kind: "dollars" },
            resetsAt: resetsSoon,
            periodDurationMs: 30 * 24 * 60 * 60 * 1000,
          },
        ],
      })

      result.current.checkUsageAlert(output)
      expect(sendNotificationAsync).toHaveBeenCalledTimes(1)
      expect(sendNotificationAsync).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Use It or Lose It",
          body: "Cursor (Weekly) — 70% left, resets in 6h",
        }),
      )

      // Calling again in the same window does not duplicate.
      result.current.checkUsageAlert(output)
      expect(sendNotificationAsync).toHaveBeenCalledTimes(1)
    } finally {
      dateSpy.mockRestore()
    }
  })
})
