import { serviceTierRefusal } from "@/lib/accounts/codexServiceTiers";
import { listCodexAccounts } from "@/lib/accounts/codex";
import { StructuredSendRefusedError } from "./engineHost";
import type { RuntimeSendSettings } from "./contracts";
import { effortWithoutMode, isKnownEffortTier, PERSISTENT_EFFORT } from "@/lib/agent/efforts";
import { versionHasPersistent } from "@/lib/accounts/codexCliPersistent";

export interface CodexTurnDefaults {
  model?: string;
  effort?: string;
  /** What Codex would run a turn at that names nothing. */
  threadEffort?: string | null;
  /** The launch's model, while the thread still holds an earlier one. */
  replacesThreadModel?: string;
  cliVersion?: string;
}

/** Validated fields for turn/start. Steering and native queued entries inherit. */
export function codexTurnProfile(settings: RuntimeSendSettings | undefined, defaults: CodexTurnDefaults, catalog: unknown): Record<string, unknown> {
  // A native default or an earlier turn in persistent mode is nobody's choice for this one.
  const defaultEffort = defaults.effort ?? (defaults.threadEffort === PERSISTENT_EFFORT ? effortWithoutMode(PERSISTENT_EFFORT) : undefined);
  if (!settings && defaultEffort !== PERSISTENT_EFFORT && !defaults.replacesThreadModel) return defaultEffort ? { effort: defaultEffort } : {};
  settings ??= {};
  const rows = catalog && typeof catalog === "object" && "data" in catalog && Array.isArray(catalog.data) ? catalog.data : [];
  const model = settings.model ?? defaults.replacesThreadModel ?? defaults.model;
  const selected = rows.find(row => row && typeof row === "object" && (model ? row.id === model || row.model === model : row.isDefault === true));
  const effort = settings.effort ?? defaultEffort;
  const listsEffort = () => Array.isArray(selected?.supportedReasoningEfforts)
    && selected.supportedReasoningEfforts.some((row: { reasoningEffort?: string }) => row.reasoningEffort === effort);
  /* First, so the refusal names the model. The launch effort is checked here too:
     an account move can put the thread on a catalog or a CLI without the mode. */
  if (effort === PERSISTENT_EFFORT && (!listsEffort() || defaults.cliVersion !== undefined && !versionHasPersistent(defaults.cliVersion))) {
    const named = model ?? selected?.model ?? selected?.id ?? "the account's default Codex model";
    throw new StructuredSendRefusedError(listsEffort()
      ? `persistent mode is not available for ${named}: Codex CLI ${defaults.cliVersion} predates it; update the Codex CLI or choose another reasoning effort`
      : `persistent mode is not available for ${named} on this account; choose another reasoning effort`);
  }
  if (settings.model && !selected) throw new StructuredSendRefusedError("requested Codex model is not in the observed model catalog");
  if (settings.effort && !isKnownEffortTier(settings.effort)) throw new StructuredSendRefusedError("requested Codex effort is invalid");
  if (settings.effort && Array.isArray(selected?.supportedReasoningEfforts) && !listsEffort()) throw new StructuredSendRefusedError("requested Codex effort is unavailable for this model");
  // An unlisted launch model stays the thread's own business, as it was before.
  const applied = settings.model ?? (selected ? defaults.replacesThreadModel : undefined);
  const result: Record<string, unknown> = { ...(applied ? { model: applied } : {}), ...(effort ? { effort } : {}) };
  for (const field of ["serviceTier", "serviceTierForTurn"] as const) {
    const tier = settings[field];
    if (tier === undefined) continue;
    if (tier !== null && !["auto", "default", "flex", "priority"].includes(tier)) throw new StructuredSendRefusedError("requested Codex service tier is invalid");
    result[field] = tier;
  }
  if (settings.fast !== undefined && settings.serviceTierForTurn === undefined) result.serviceTierForTurn = settings.fast ? "priority" : "default";
  return result;
}

/** Launch tiers belong to the thread, including every adoption and resume. */
export function launchServiceTier(profile: { serviceTier?: string | null; fast: boolean | null }): string | undefined {
  return profile.serviceTier === "standard" ? "default" : profile.serviceTier ?? (profile.fast === true ? "priority" : undefined);
}

export function assertCatalogOffersTier(catalog: unknown, model: string | undefined, tier: string | undefined, accountHome?: string): void {
  if (!tier || tier === "default" || tier === "standard") return;
  const rows = catalog && typeof catalog === "object" && "data" in catalog && Array.isArray(catalog.data) ? catalog.data : [];
  const row = rows.find(row => row && typeof row === "object" && (model ? row.id === model || row.model === model : row.isDefault === true));
  const offered = Array.isArray(row?.serviceTiers) ? row.serviceTiers.map((value: { id?: unknown }) => value?.id).filter((id: unknown) => typeof id === "string") : [];
  if (!offered.includes(tier)) {
    const account = listCodexAccounts().find(value => accountHome ? value.home === accountHome : value.id === "default");
    const id = account?.id ?? "unregistered-account";
    const selectedModel = model ?? row?.model ?? row?.id ?? "default model (unresolved)";
    throw new Error(serviceTierRefusal([{
      id, label: account?.label,
      tiers: Array.isArray(row?.serviceTiers) ? offered : null,
      alternativeModels: rows.filter(value => value !== row && Array.isArray(value?.serviceTiers)
        && value.serviceTiers.some((entry: { id?: unknown }) => entry?.id === tier))
        .map(value => value.model ?? value.id).filter((value): value is string => typeof value === "string"),
    }], selectedModel, tier, id, "selected"));
  }
}
