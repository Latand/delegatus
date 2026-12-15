import { selectHeadlessAccount, type AccountCapacityRanking } from "./headlessSelection";
import { accountCreditGuardBlock } from "./creditPolicy";
import { turboCreditExemptFor } from "./turboCreditExemption";
import type { DurableQuotaObservation } from "./migration/contracts";
import {
  allowedAccountIdsForProject,
  fallbackAccountIdsForProject,
  type AccountProjectBinding,
  type BindingEngine,
} from "./projectBindings";

export type ProjectAccountSelection =
  /** `accountId: null` means nothing constrained or preferred the choice, so the
      engine's own default account stands. */
  | { kind: "available"; accountId: string | null }
  | { kind: "not_allowed"; accountId: string; allowedAccountIds: string[] }
  | { kind: "exhausted"; resetsAt: number | null; allowedAccountIds: string[] }
  | { kind: "unavailable"; allowedAccountIds: string[] };

export interface ProjectAccountSelectionInput {
  project: string | null;
  engine: BindingEngine | "copilot" | "antigravity";
  accounts: readonly { id: string; authPresent: boolean }[];
  observations: readonly DurableQuotaObservation[];
  bindings: readonly AccountProjectBinding[];
  /** The account the launch named, if it named one. */
  requestedId?: string | null;
  requireCapacity?: boolean;
  requestedChoice?: "explicit" | "fenced";
  /** The current routing choice, subject to project authorization. */
  preferredId?: string | null;
  excludedIds?: readonly string[];
  /** Accounts this launch has terminal evidence are temporarily unavailable. */
  unavailableIds?: readonly string[];
  ranking?: AccountCapacityRanking;
  unbound?: "engine-default" | "capacity";
  /** The model this launch names, so capacity is judged on the window that
      model's own tier draws on (issues #1796, #1431). Unstated resolves to the
      engine's launch default, exactly as it always did. */
  model?: string | null;
  now?: number;
}

export function selectProjectAccount(input: ProjectAccountSelectionInput): ProjectAccountSelection {
  const allowed = input.engine === "copilot" || input.engine === "antigravity" ? null : allowedAccountIdsForProject(input.project, input.engine, input.bindings);
  const requestedId = input.requestedId?.trim() || null;
  /* Turbo's paid-credit approval names accounts for this project only. */
  const guarded = (id: string) => {
    const block = accountCreditGuardBlock(input.engine, id, input.observations.find(item => item.accountId === id)?.limits);
    return block && !turboCreditExemptFor(input.project, id, input.now) ? block : null;
  };
  if (requestedId && allowed && !allowed.includes(requestedId) && input.requestedChoice !== "explicit") {
    return { kind: "not_allowed", accountId: requestedId, allowedAccountIds: allowed };
  }
  const fallback = input.engine === "copilot" || input.engine === "antigravity" ? []
    : fallbackAccountIdsForProject(input.project, input.engine, input.bindings);
  const preferred = input.preferredId;
  const id = requestedId ?? (preferred && (!allowed || allowed.includes(preferred)) ? preferred
    : allowed ? allowed.find(candidate => !fallback.includes(candidate)) ?? allowed[0] : input.accounts[0]?.id);
  if (!id) return { kind: "unavailable", allowedAccountIds: allowed ?? [] };
  const block = guarded(id);
  if (block) return { kind: "exhausted", ...block, allowedAccountIds: [id] };
  const account = input.accounts.find(candidate => candidate.id === id);
  if (input.unavailableIds?.includes(id) || input.excludedIds?.includes(id)) {
    return { kind: "unavailable", allowedAccountIds: [id] };
  }
  // Named launches retain the engine's own credential preflight.
  const selected = selectHeadlessAccount([{ id, authPresent: requestedId && !input.requireCapacity ? true : !!account?.authPresent }],
    [...input.observations], id, [], input.now, input.model,
    candidate => input.engine === "codex" && turboCreditExemptFor(input.project, candidate, input.now), input.ranking);
  return selected.kind === "available" ? selected : { ...selected, allowedAccountIds: [id] };
}
