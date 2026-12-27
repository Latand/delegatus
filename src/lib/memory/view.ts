import { resolveService } from "@/lib/openaiServices/policy";
import { readKey } from "@/lib/keys/store";
import { currentSpend, loadOperatorAsks } from "@/lib/asks/store";
import { readMemorySpendCapUsd } from "./spendCap";
import { viewerReleaseOwnsTraffic } from "@/lib/viewerInstrumentation";
import { engineMemoryOff } from "./source";
import { isStagingMode } from "@/lib/staging";
import { sharedMemoryEnabled } from "./settings";
import { memoryIndex } from "./service";
import type { MemorySettingView } from "./viewTypes";

export function memorySettingView(project: string, now = new Date()): MemorySettingView {
  const enabled = sharedMemoryEnabled(project);
  const resolution = resolveService("memory");
  const keySource = resolution.available ? (readKey(resolution.effective).source === "env" ? "env" as const : "file" as const) : null;
  const capUsd = readMemorySpendCapUsd();
  const spend = currentSpend(loadOperatorAsks(undefined, now), now);
  const ownsTraffic = viewerReleaseOwnsTraffic();
  // A decision reserves at least one cent before making a provider call.
  const reasons: MemorySettingView["reasons"] = [];
  if (!enabled) reasons.push("projectOff");
  // The installation keeps one memory of its own: the hook offers nothing, whatever the key or the budget.
  if (engineMemoryOff()) reasons.push("memorySource");
  if (!keySource) reasons.push("noKey");
  if (spend.usd + .01 > capUsd) reasons.push("capped");
  if (!ownsTraffic) reasons.push("notOwner");
  return { enabled, reasons, provider: resolution.effective, keySource, ...(isStagingMode() ? { staging: true } : {}), capUsd, spentUsd: spend.usd, month: spend.month,
    counts: memoryIndex().injectionActivity(now), lastTurn: memoryIndex().lastTurn(project) };
}
