import { useCallback, useRef } from "react"
import { convertFileSrc } from "@tauri-apps/api/core"
import type { PluginOutput } from "@/lib/plugin-types"
import {
  calculatePaceStatus,
  hasResetWindowAdvanced,
  isUnusedNearReset,
} from "@/lib/pace-status"
import { formatCompactDuration } from "@/lib/pace-tooltip"
import { sendNotificationAsync } from "@/lib/notification"
import { isProgressLine, resolvePrimaryProgressLine } from "@/lib/primary-progress-line"
import { useAppPluginStore } from "@/stores/app-plugin-store"
import { useAppPreferencesStore } from "@/stores/app-preferences-store"

type WindowAlertState = {
  notified: boolean
  resetAtMs: number
}

function getOrAdvanceWindowState(
  store: Record<string, WindowAlertState>,
  key: string,
  resetsAtMs: number,
  nowMs: number,
): WindowAlertState {
  const existing = store[key]
  if (!existing || hasResetWindowAdvanced(resetsAtMs, existing.resetAtMs, nowMs)) {
    const fresh: WindowAlertState = { notified: false, resetAtMs: resetsAtMs }
    store[key] = fresh
    return fresh
  }
  return existing
}

export function useUsageAlert() {
  const {
    usageAlertEnabled,
    usageAlertThreshold,
    customUsageAlertThreshold,
    usageAlertSound,
    usagePaceAlertEnabled,
    usageUseItOrLoseItAlertEnabled,
    preferMenubarWeeklyLimit,
  } = useAppPreferencesStore()

  const { pluginsMeta, pluginSettings } = useAppPluginStore()

  const lowRemainingNotifiedRef = useRef<Record<string, boolean>>({})
  const paceWindowRef = useRef<Record<string, WindowAlertState>>({})
  const useItOrLoseItWindowRef = useRef<Record<string, WindowAlertState>>({})

  const sendAlert = useCallback(
    (providerId: string, _displayName: string, body: string, title = "Usage Alert") => {
      const meta = pluginsMeta.find((plugin) => plugin.id === providerId)
      const iconFilePath = meta?.iconFilePath

      void sendNotificationAsync({
        title,
        body,
        sound: usageAlertSound,
        ...(iconFilePath
          ? { attachments: [{ id: "icon", url: convertFileSrc(iconFilePath) }] }
          : {}),
      }).catch((error) => {
        console.error("Failed to send usage alert notification:", error)
      })
    },
    [pluginsMeta, usageAlertSound],
  )

  const checkUsageAlert = useCallback(
    (output: PluginOutput) => {
      if (!usageAlertEnabled) return
      if (!pluginSettings) return

      const instanceId = output.providerId
      const meta = pluginsMeta.find((p) => p.id === instanceId)
      if (!meta) return

      const displayName = output.displayName
      const nowMs = Date.now()

      const primary = resolvePrimaryProgressLine({
        meta,
        data: output,
        pluginSettings,
        instanceId,
        preferWeeklyLimit: preferMenubarWeeklyLimit,
      })

      if (
        primary &&
        Number.isFinite(primary.used) &&
        Number.isFinite(primary.limit) &&
        primary.limit > 0 &&
        primary.format?.kind === "percent"
      ) {
        const lineLabel = primary.label
        const usedPercent = (primary.used / primary.limit) * 100
        const remaining = 100 - usedPercent
        const effectiveThreshold =
          usageAlertThreshold === "custom" ? customUsageAlertThreshold : usageAlertThreshold

        if (effectiveThreshold != null) {
          if (remaining > effectiveThreshold) {
            lowRemainingNotifiedRef.current[instanceId] = false
          } else if (!lowRemainingNotifiedRef.current[instanceId]) {
            lowRemainingNotifiedRef.current[instanceId] = true
            sendAlert(
              instanceId,
              displayName,
              `Less than ${effectiveThreshold}% remaining on ${displayName} (${lineLabel})`,
            )
          }
        }

        if (usagePaceAlertEnabled) {
          const resetsAtMs = primary.resetsAt ? Date.parse(primary.resetsAt) : NaN
          const periodDurationMs = primary.periodDurationMs

          if (
            Number.isFinite(resetsAtMs) &&
            periodDurationMs != null &&
            periodDurationMs > 0
          ) {
            const paceKey = `${instanceId}:${lineLabel}:pace`
            const windowState = getOrAdvanceWindowState(
              paceWindowRef.current,
              paceKey,
              resetsAtMs,
              nowMs,
            )
            const pace = calculatePaceStatus(
              primary.used,
              primary.limit,
              resetsAtMs,
              periodDurationMs,
              nowMs,
            )
            if (pace?.status !== "behind") {
              windowState.notified = false
            } else if (!windowState.notified) {
              windowState.notified = true
              sendAlert(
                instanceId,
                displayName,
                `${displayName} (${lineLabel}) — projected to run out before reset`,
              )
            }
          }
        }
      }

      if (usageUseItOrLoseItAlertEnabled) {
        for (const line of output.lines) {
          if (!isProgressLine(line)) continue
          const resetsAtMs = line.resetsAt ? Date.parse(line.resetsAt) : NaN
          const periodDurationMs = line.periodDurationMs
          if (!Number.isFinite(resetsAtMs) || periodDurationMs == null) continue
          if (
            !isUnusedNearReset({
              used: line.used,
              limit: line.limit,
              formatKind: line.format.kind,
              resetsAtMs,
              periodDurationMs,
              nowMs,
            })
          ) {
            continue
          }
          const key = `${instanceId}:${line.label}:use-it-or-lose-it`
          const windowState = getOrAdvanceWindowState(
            useItOrLoseItWindowRef.current,
            key,
            resetsAtMs,
            nowMs,
          )
          if (!windowState.notified) {
            windowState.notified = true
            const remainingPct = Math.round(((line.limit - line.used) / line.limit) * 100)
            const resetDuration = formatCompactDuration(resetsAtMs - nowMs, nowMs)
            const suffix = resetDuration ? `resets in ${resetDuration}` : "resets soon"
            sendAlert(
              instanceId,
              displayName,
              `${displayName} (${line.label}) — ${remainingPct}% left, ${suffix}`,
              "Use It or Lose It",
            )
          }
        }
      }
    },
    [
      customUsageAlertThreshold,
      pluginSettings,
      pluginsMeta,
      preferMenubarWeeklyLimit,
      sendAlert,
      usageAlertEnabled,
      usageAlertThreshold,
      usagePaceAlertEnabled,
      usageUseItOrLoseItAlertEnabled,
    ],
  )

  return { checkUsageAlert }
}
