import type { MessageKey, TFunction } from "@/lib/i18n";

const REASONING_TIER_KEYS: Record<string, MessageKey> = {
  minimal: "reasoningTier.minimal",
  low: "reasoningTier.low",
  medium: "reasoningTier.medium",
  high: "reasoningTier.high",
  xhigh: "reasoningTier.xhigh",
  max: "reasoningTier.max",
  ultra: "reasoningTier.ultra",
};

/** Standalone menu label for a reasoning tier (Light/Medium/…); falls back to
    the raw CLI token for an unknown tier so it stays visible. */
export function reasoningTierLabel(t: TFunction, tier: string): string {
  const key = REASONING_TIER_KEYS[tier];
  return key ? t(key) : tier;
}
