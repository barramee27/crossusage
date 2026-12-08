const ANTIGRAVITY_LABEL_MIGRATION: Record<string, string> = {
  "Gemini 3 Pro": "Session",
  "Gemini 3 Flash": "Session",
  "Gemini Pro": "Session",
  "Gemini Flash": "Session",
  "Claude Opus 4.5": "Claude & GPT 5h",
  "Claude Opus 4.6": "Claude & GPT 5h",
  "Claude": "Claude & GPT 5h",
  "Session — Claude and GPT Models": "Claude & GPT 5h",
  "Weekly — Claude and GPT Models": "Claude & GPT Weekly",
  "Other 5h": "Claude & GPT 5h",
  "Other Weekly": "Claude & GPT Weekly",
}

export function isAntigravitySummaryProviderId(providerId: string): boolean {
  return (
    providerId === "antigravity" ||
    providerId.startsWith("antigravity:") ||
    providerId === "antigravity-cli" ||
    providerId.startsWith("antigravity-cli:") ||
    providerId === "antigravity-ide" ||
    providerId.startsWith("antigravity-ide:")
  )
}

export function migrateAntigravityProviderId(providerId: string): string {
  if (providerId === "antigravity-cli" || providerId === "antigravity-ide") {
    return "antigravity"
  }
  if (providerId.startsWith("antigravity-cli:")) {
    return "antigravity:" + providerId.slice("antigravity-cli:".length)
  }
  if (providerId.startsWith("antigravity-ide:")) {
    return "antigravity:" + providerId.slice("antigravity-ide:".length)
  }
  return providerId
}

export function migrateAntigravityLineLabel(providerId: string, lineLabel: string): string {
  if (!isAntigravitySummaryProviderId(providerId)) return lineLabel
  return ANTIGRAVITY_LABEL_MIGRATION[lineLabel] ?? lineLabel
}
