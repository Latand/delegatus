import { configFilePath } from "@/lib/configDir";
import { classifierPolicy } from "@/lib/openaiServices/policy";
import { readAsksYouSettings } from "./settings";
import { currentSpend, readOperatorAsks } from "./store";
import type { AsksYouSettingView } from "./types";

/** What the setting row draws. Never the key. */
export function asksYouSettingView(now = new Date()): AsksYouSettingView {
  const settings = readAsksYouSettings();
  const spend = currentSpend(readOperatorAsks(undefined, now), now);
  const configured = classifierPolicy("asks");
  const planAvailable = configured.options.some(option => option.id === "chatgpt-plan" && option.available);
  const usePlan = planAvailable && spend.usd >= settings.capUsd;
  const provider = usePlan ? "chatgpt-plan" : configured.available ? configured.effective : null;
  const keySource = usePlan ? "plan" : configured.keySource;
  return {
    enabled: settings.enabled,
    provider,
    keySource, planAvailable,
    keyPath: provider === "openai" || provider === "openrouter" ? configFilePath(provider + "-api-key") : "",
    month: spend.month,
    spentUsd: spend.usd,
    capUsd: settings.capUsd,
    calls: spend.calls,
    capped: spend.capped,
  };
}
