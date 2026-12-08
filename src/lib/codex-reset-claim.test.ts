import { describe, expect, it } from "vitest"
import {
  claimBannerText,
  creditIdForExpiry,
  formatExpiryCountdown,
  formatExpiryTime,
  isCodexResetClaimPlugin,
  isResetClaimPlugin,
  outcomeFromConsume,
  parseAvailableCount,
  resetKindTitle,
  resetsDetailContent,
} from "@/lib/codex-reset-claim"

describe("outcomeFromConsume", () => {
  it("maps protocol codes", () => {
    expect(outcomeFromConsume(200, JSON.stringify({ code: "reset" }))).toBe("success")
    expect(outcomeFromConsume(200, JSON.stringify({ code: "already_redeemed" }))).toBe("success")
    expect(outcomeFromConsume(200, JSON.stringify({ code: "nothing_to_reset" }))).toBe(
      "nothing_to_reset",
    )
    expect(outcomeFromConsume(200, JSON.stringify({ code: "no_credit" }))).toBe("no_credit")
    expect(outcomeFromConsume(200, JSON.stringify({ code: "something_new" }))).toBe("failed")
    expect(outcomeFromConsume(500, JSON.stringify({ code: "reset" }))).toBe("failed")
    expect(outcomeFromConsume(200, "not json")).toBe("failed")
  })
})

describe("creditIdForExpiry", () => {
  const expiry = "2026-07-12T03:57:42.000Z"
  const expiryMs = Date.parse(expiry)

  it("matches available credit by expiry", () => {
    const id = creditIdForExpiry(
      {
        credits: [
          { id: "other", status: "available", expires_at: "2026-08-01T00:00:00.000Z" },
          { id: "target", status: "available", expires_at: expiry },
        ],
      },
      expiryMs,
    )
    expect(id).toBe("target")
  })

  it("skips non-available but keeps missing status", () => {
    expect(
      creditIdForExpiry(
        { credits: [{ id: "gone", status: "redeemed", expires_at: expiry }] },
        expiryMs,
      ),
    ).toBeNull()
    expect(
      creditIdForExpiry(
        { credits: [{ id: "bare", expires_at: expiryMs / 1000 }] },
        expiryMs,
      ),
    ).toBe("bare")
  })
})

describe("resetsDetailContent", () => {
  it("distinguishes empty vs unknown expiries", () => {
    expect(resetsDetailContent(0, [])).toEqual({ kind: "empty" })
    expect(resetsDetailContent(2, [])).toEqual({ kind: "unknownExpiries", count: 2 })
    expect(resetsDetailContent(1, ["2026-07-12T00:00:00.000Z"]).kind).toBe("timeline")
  })

  it("sorts structured items earliest first then by kind order and gives unique keys on ties", () => {
    const content = resetsDetailContent(3, [], [
      { expiresAt: "2026-07-12T00:00:00.000Z", kind: "weekly", claimId: "g2", usable: true },
      { expiresAt: "2026-07-12T00:00:00.000Z", kind: "session", claimId: "g1", usable: true },
      { expiresAt: "2026-07-12T00:00:00.000Z", kind: "session", claimId: "g1", usable: true },
    ])
    expect(content.kind).toBe("timeline")
    if (content.kind === "timeline") {
      expect(content.rows.map((r) => r.item?.kind)).toEqual(["session", "session", "weekly"])
      expect(new Set(content.rows.map((r) => r.key)).size).toBe(3)
    }
  })
})

describe("plugin claim eligibility", () => {
  it("isCodexResetClaimPlugin allows only Codex instance ids", () => {
    expect(isCodexResetClaimPlugin("codex")).toBe(true)
    expect(isCodexResetClaimPlugin("codex:work")).toBe(true)
    expect(isCodexResetClaimPlugin("claude")).toBe(false)
    expect(isCodexResetClaimPlugin("claude:personal")).toBe(false)
    expect(isCodexResetClaimPlugin(undefined)).toBe(false)
  })

  it("isResetClaimPlugin allows Codex, Claude, and Z.ai instances", () => {
    expect(isResetClaimPlugin("codex")).toBe(true)
    expect(isResetClaimPlugin("codex:work")).toBe(true)
    expect(isResetClaimPlugin("claude")).toBe(true)
    expect(isResetClaimPlugin("claude:personal")).toBe(true)
    expect(isResetClaimPlugin("zai")).toBe(true)
    expect(isResetClaimPlugin("zai:team")).toBe(true)
    expect(isResetClaimPlugin("cursor")).toBe(false)
    expect(isResetClaimPlugin(undefined)).toBe(false)
  })
})

describe("formatting & banners (#1642, #1665)", () => {
  it("formats countdown as Expiring at <=5m and months+days when >=30d", () => {
    expect(formatExpiryCountdown(4 * 60 * 1000)).toBe("Expiring")
    expect(formatExpiryCountdown(0)).toBe("Expiring")
    expect(formatExpiryCountdown(65 * 24 * 60 * 60 * 1000)).toBe("2mo 5d")
    expect(formatExpiryCountdown(3 * 24 * 60 * 60 * 1000 + 2 * 60 * 60 * 1000)).toBe("3d 2h")
  })

  it("keeps date and time without 'Use by' prefix even when expiring soon", () => {
    const label = formatExpiryTime("2026-07-12T15:30:00.000Z")
    expect(label).not.toMatch(/Use by/i)
    expect(label).not.toBe("Expiring soon")
    expect(label).not.toBe("Unknown")
  })

  it("maps reset kinds and extended outcomes", () => {
    expect(resetKindTitle("session")).toBe("Session Reset")
    expect(resetKindTitle("weekly")).toBe("Weekly Reset")
    expect(resetKindTitle("fable")).toBe("Fable Reset")
    expect(resetKindTitle("full")).toBe("Full Reset")
    expect(parseAvailableCount("3 available")).toBe(3)
    expect(claimBannerText("success")).toMatch(/claimed/i)
    expect(claimBannerText("nothing_to_reset")).toMatch(/doesn't need/i)
    expect(claimBannerText("not_next_reset:weekly")).toContain("Weekly Reset")
    expect(claimBannerText("not_permitted")).toMatch(/permission/i)
    expect(claimBannerText("unconfirmed")).toMatch(/confirm/i)
  })
})
