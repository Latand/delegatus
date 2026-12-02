import { classifierPolicy } from "@/lib/openaiServices/policy";
import { readAsksYouSettings } from "@/lib/asks/settings";
import { currentSpend, loadOperatorAsks } from "@/lib/asks/store";
import { viewerReleaseOwnsTraffic } from "@/lib/viewerInstrumentation";
import { isStagingMode } from "@/lib/staging";
import { sharedMemoryEnabled } from "./settings";
import { memoryIndex } from "./service";
import type { MemorySettingView } from "./viewTypes";

export function memorySettingView(project: string, now = new Date()): MemorySettingView {
  const enabled = sharedMemoryEnabled(project);
  const capUsd = readAsksYouSettings().capUsd;
  const spend = currentSpend(loadOperatorAsks(undefined, now), now);
  const configured = classifierPolicy("memory");
  const planAvailable = configured.options.some(option => option.id === "chatgpt-plan" && option.available);
  const capped = spend.usd + .01 > capUsd;
  const usePlan = planAvailable && capped;
  const provider = usePlan ? "chatgpt-plan" : configured.available ? configured.effective : null;
  const keySource = usePlan ? "plan" : configured.keySource;
  const ownsTraffic = viewerReleaseOwnsTraffic();
  // A decision reserves at least one cent before making a provider call.
  const reasons: MemorySettingView["reasons"] = [];
  if (!enabled) reasons.push("projectOff");
  if (!keySource) reasons.push("noKey");
  if (!planAvailable && capped) reasons.push("capped");
  if (!ownsTraffic) reasons.push("notOwner");
  return { enabled, reasons, provider, keySource, planAvailable, ...(isStagingMode() ? { staging: true } : {}), capUsd, spentUsd: spend.usd, month: spend.month,
    counts: memoryIndex().injectionActivity(now), lastTurn: memoryIndex().lastTurn(project) };
}
