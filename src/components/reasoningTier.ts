import { PERSISTENT_EFFORT } from "@/lib/agent/efforts";
import { getLocale, translate, type MessageKey, type TFunction } from "@/lib/i18n";

const REASONING_TIER_KEYS: Record<string, MessageKey> = {
  minimal: "reasoningTier.minimal",
  low: "reasoningTier.low",
  medium: "reasoningTier.medium",
  high: "reasoningTier.high",
  xhigh: "reasoningTier.xhigh",
  max: "reasoningTier.max",
  ultra: "reasoningTier.ultra",
  persistent: "reasoningTier.persistent",
};

/** Standalone menu label for a reasoning tier (Light/Medium/…); falls back to
    the raw CLI token for an unknown tier so it stays visible. */
export function reasoningTierLabel(t: TFunction, tier: string): string {
  const key = REASONING_TIER_KEYS[tier];
  return key ? t(key) : tier;
}

/** An effort where a surface prints the CLI's own token: the mode goes by its name in the reader's language. */
export function effortToken(effort: string): string {
  return effort === PERSISTENT_EFFORT ? translate(getLocale(), "reasoningTier.persistent") : effort;
}
