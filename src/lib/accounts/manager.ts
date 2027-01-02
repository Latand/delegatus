import { accountsWithoutPersistent, launchPersistentRefusal, PersistentModeUnavailableError, persistentRefusal } from "./codexPersistent";
import { readCodexCliVersion } from "./codexCliPersistent";
import { PERSISTENT_EFFORT } from "@/lib/agent/efforts";
import { codexServiceTierRefusal, tierOffers, CodexServiceTierUnavailableError } from "./codexServiceTiers";
import { accountsCollectionRevision } from "./accountsStore";
import { withoutUnsupportedApiCredentials } from "@/lib/environmentIsolation";
import { accountForSpawn, activeCodexAccountId, codexAccountListed, codexAccountsMutationLocked, codexHomeOwningSessionPath, CorruptCodexAccountsError, createManagedCodexAccount, listCodexAccounts, setActiveCodexAccount, UnknownAccountError, type CodexAccount } from "./codex";
import { activeClaudeAccountId, claudeAccountForSpawn, claudeAccountListed, claudeAccountsMutationLocked, claudeHomeOwningTranscript, claudeAccountEnvironment, CorruptClaudeAccountsError, createManagedClaudeAccount, listClaudeAccounts, listClaudeAccountsAsync, readClaudeProviderRuntime, setActiveClaudeAccount, UnknownClaudeAccountError } from "./claude";
import { claudeLoginSupervisor, LIVE_CLAUDE_LOGIN_PHASES } from "./claudeLogin";
import { managedCodexRuntime } from "./codexRuntime";
import { activeAntigravityAccountId, antigravityAccountContext, antigravityAccountForSpawn, antigravityAuthCheckedAt, antigravityHomeOwningSessionPath, listAntigravityAccounts } from "./antigravity";
import { isAntigravitySessionWindowActive } from "@/lib/limits/antigravityQuota";
import { activeCopilotAccountId, copilotAccountContext, copilotAccountForSpawn, copilotConfigCheckedAt, copilotHomeOwningSessionPath, copilotLoginCommand, copilotSignedInUser, createManagedCopilotAccount, listCopilotAccounts, setActiveCopilotAccount, UnknownCopilotAccountError } from "./copilot";
import { copilotLoginSupervisor } from "./copilotLogin";
import type { AccountContext, AccountEngineName, AccountManager, AccountSummary, CopilotAccountSummary, ProjectSpawnRequest, ProjectSpawnResolution } from "./contracts";
import { unavailableLimits } from "./contracts";
import { afterAccountMutationAdmission, accountProbeSnapshot, accountProbeIdentity, AccountAdmissionChangedError, isAccountAdmissionRetryable, withAccountMutationLockAsync } from "./accountMutation";
import { agentRegistry, type AgentRegistry } from "@/lib/agent/registry";
import { AccountProjectBindingsUnreadableError, accountProjectBindings, allowedAccountIdsForProject, fallbackAccountIdsForProject, projectAccountRefusalDetail, hiddenAccountsSelectionRefusal, type AccountProjectBinding } from "./projectBindings";
import { automaticSeatAccountIds, selectProjectAccount } from "./projectSelection";
import { inactiveAccountIds, InactiveAccountChoiceError, setAccountInactive } from "./inactiveAccounts";
import { accountCreditGuardBlock } from "./creditPolicy";
import { turboCreditExemptFor } from "./turboCreditExemption";
import { refreshStaleExhaustion, type LiveLimitsDeps } from "./liveLimits";
import { ClaudeCredentialUnavailableError, selectHealthyClaudeAccount } from "./spawnHealth";
import { classifySpawnAccountAdmission, type SpawnAccountAdmission } from "@/lib/agent/accountLiveness";
import { readProviderMessageHealth } from "./claudeProviderHealth";
import { gatingWindows } from "./migration/quotaPolicy";
import type { AccountSelectionSnapshot, DurableQuotaObservation } from "./migration/contracts";
import { accountQuotaVerdict } from "./headlessSelection";

function claudeSelectionSnapshot(observations: DurableQuotaObservation[], accountId: string, model: string | null | undefined, now: number): AccountSelectionSnapshot {
  const observation = observations.find(item => item.accountId === accountId);
  const windows = gatingWindows("claude", observation?.limits ?? null, model).map(({ window, value }) => ({
    name: window === "session" || window === "weekly" ? window : "tier" as const,
    usedPercent: value?.usedPercent ?? null,
    resetsAt: value?.resetsAt ?? null,
  })).slice(0, 3);
  const verdict = accountQuotaVerdict(observations, accountId, now, model);
  const authAge = now - Date.parse(observation?.authCheckedAt ?? "");
  return {
    model: model ?? null,
    selectedAccountId: accountId,
    selectedAt: new Date(now).toISOString(),
    reason: verdict.capacity === "available" ? "headroom" : "unknown-capacity",
    thresholdPercent: 100,
    observationAt: observation?.observedAt ?? null,
    authCheckedAt: observation?.authCheckedAt ?? null,
    observationFresh: !!observation && now >= Date.parse(observation.observedAt) && now - Date.parse(observation.observedAt) <= 300_000,
    authFresh: authAge >= 0 && authAge <= 300_000,
    windows,
  };
}

/** The engine's routed account while it is still listed. Routing left on an
    account the operator removed names nothing, so every launch, resume and
    automatic pick falls back to an account that exists. */
export function routedAccountId(engine: "claude" | "codex"): string | null {
  return listedAccountId(engine, agentRegistry().engineRouting(engine).activeAccountId);
}

/** A preferred account id while it is still listed, else null. */
function listedAccountId(engine: "claude" | "codex", id: string | null | undefined): string | null {
  if (!id) return null;
  return (engine === "claude" ? claudeAccountListed(id) : codexAccountListed(id)) ? id : null;
}

function contextForSpawn(engine: "claude" | "codex", requested?: string | null, project: string | null = null) {
  if (engine === "claude") { const item = claudeAccountForSpawn(requested); return { engine, accountId: item.id, kind: item.kind, home: item.home, transcriptRoot: item.projectsDir, env: item.kind === "managed" ? claudeAccountEnvironment(item) : withoutUnsupportedApiCredentials(process.env), ...(item.provider ? { claudeProvider: item.provider } : {}) }; }
  const item = accountForSpawn(requested);
  assertCodexCreditCapacity(item.id, project);
  return { engine, accountId: item.id, kind: item.kind, home: item.home, transcriptRoot: item.sessionsDir, env: { ...withoutUnsupportedApiCredentials(process.env), CODEX_HOME: item.home } };
}

function assertCodexCreditCapacity(accountId: string, project: string | null = null): void {
  const guarded = accountCreditGuardBlock("codex", accountId, agentRegistry().quotaObservations("codex").find(item => item.accountId === accountId)?.limits);
  if (guarded && !turboCreditExemptFor(project, accountId)) throw new ProjectAccountRefusedError({ kind: "exhausted", ...guarded, allowedAccountIds: [accountId] }, "codex", project,
    "paid-credit guard reached; continue on an allowed account with capacity");
}

/** Viewer-visible spawn admission performs a fresh Claude OAuth health pass. */
export type HealthySpawnAccountResolution = AccountContext & {
  admission?: SpawnAccountAdmission;
  requestedAdmission?: SpawnAccountAdmission;
  serviceTier?: string | null;
};

/**
 * The direct-launch seam: `/api/spawn` and everything that reaches it — the
 * board's spawn button, the orchestrator seat, the scheduled report launcher.
 *
 * It used to hold its own copy of the rule: the caller read the project's pool,
 * handed it here as a list, and the account this function picked when nobody
 * named one was the engine's routing account, or `allowedAccountIds[0]` when
 * routing sat outside the pool. That first id was chosen for being FIRST — the
 * pool was consulted and quota never was, so a launch could land on an allowed
 * account with a fresh, confirmed, zero-capacity sample while an allowed
 * account with room stood next to it in the same list.
 *
 * So the automatic pick is now the one every other automatic launch makes, from
 * `selectProjectAccount`, which answers both halves of the question at once —
 * the project's pool AND capacity — and the engine health probing stays here,
 * behind it, narrowing what the shared rule already allowed. The caller passes
 * the PROJECT and nothing else: the pool is read once, in one place, and a
 * damaged record throws from that read rather than being re-derived by whoever
 * called in.
 *
 * An account the caller NAMES is an EXPLICIT CHOICE and the binding does not
 * veto it (operator directive, 2026-09-10). Every producer of a named account
 * at this seam is a control somebody worked: the board's launch draft, the
 * orchestrator's create and rotate drafts, `spawn_agent`'s `accountId`. The
 * binding is a default for what the Viewer picks BY ITSELF — that is what
 * `explicitAccountChoice` has said since #1279, and the two switch seams have
 * honoured it all along, while this one still refused. The refusal it produced
 * was not theoretical: the rotate draft prefills the INCUMBENT's account, so a
 * seat already running outside its project's pool could not be rotated at all.
 *
 * Nothing else is relaxed. Capacity is still not consulted for a named account
 * and never was; authentication is still decided below by the engine's own
 * health pass, which the named account now goes THROUGH rather than around; and
 * the pick nobody named still draws from the pool only, still reports an
 * exhausted pool, and still refuses on a record this process cannot read.
 */
export async function resolveHealthySpawnAccount(
  engine: AccountEngineName,
  requested?: string | null,
  /* The project the work belongs to; `null` is a project a caller genuinely
     cannot name, and resolves exactly as an unbound one always did. */
  project: string | null = null,
  model?: string | null,
  serviceTier?: { id: string; model: string; required: boolean },
  ranking?: ProjectSpawnRequest["ranking"],
  incumbentId?: string | null,
  /** An explicit persistent mode launches only on an account whose catalog lists it. */
  effort?: string | null,
): Promise<HealthySpawnAccountResolution> {
  if (engine === "antigravity") {
    return antigravityAccountForSpawn(requested ?? null);
  }
  if (engine === "copilot") {
    const selected = selectProjectAccount({
      project: null,
      engine: "copilot",
      accounts: listCopilotAccounts().map((account) => ({ id: account.id, authPresent: copilotSignedInUser(account.home) !== null })),
      observations: agentRegistry().quotaObservations("copilot"),
      bindings: [],
      requestedId: requested ?? null,
      preferredId: activeCopilotAccountId(),
      unbound: "capacity",
      model,
    });
    if (selected.kind !== "available") throw new Error(`no signed-in Copilot account is available${selected.kind === "exhausted" ? " before its quota resets" : ""}`);
    return copilotAccountForSpawn(selected.accountId);
  }
  const named = requested === undefined || requested === null ? null : requested;
  /* A DAMAGED record means two different things to this seam's two callers. To
     the automatic pick it means "no pool can be seen", and nothing may be
     picked — that refusal is the fence holding. To an explicit named choice it
     means nothing at all: a file this process cannot parse is not a decision
     anybody made, and it must not veto a control the operator exercised. Same
     split as `explicitAccountChoice`, reached here rather than restated. */
  let bindings: AccountProjectBinding[];
  /* The error itself, not a flag: the branches below that have nothing left to
     fall back to answer WITH it, so an operator reading the refusal is told
     which record to repair rather than which account to re-login. */
  let recordUnreadable: AccountProjectBindingsUnreadableError | null = null;
  try {
    bindings = accountProjectBindings();
  } catch (error) {
    if (ranking || named === null || !(error instanceof AccountProjectBindingsUnreadableError)) throw error;
    bindings = [];
    recordUnreadable = error;
  }
  const allowedAccountIds = allowedAccountIdsForProject(project, engine, bindings);
  const allowed = allowedAccountIds === null ? null : new Set(allowedAccountIds);
  const registry = agentRegistry();
  const routing = routedAccountId(engine) ?? undefined;
  const discovered = engine === "claude" ? await listClaudeAccountsAsync(allowed === null
    ? recordUnreadable && named ? new Set([named]) : undefined
    : new Set([...allowed, ...(named === null ? [] : [named])])) : [];
  // The Claude health pass can choose a different account from the first
  // capacity pick. Give both passes and tier discovery the same seat pool.
  const codexAccounts = engine === "codex" ? listCodexAccounts() : [];
  const listed = engine === "claude" ? discovered : codexAccounts;
  const seatPool = ranking ? new Set(automaticSeatAccountIds({ project, engine, bindings, accounts: listed, ranking, incumbentId, requestedId: named })) : null;
  const claudeAccounts = seatPool ? discovered.filter(account => seatPool.has(account.id)) : discovered;
  const selectionInput = {
    project,
    engine,
    accounts: listed,
    observations: registry.quotaObservations(engine),
    bindings,
    preferredId: routing ?? null,
    model,
    ranking,
    /* Both historical launch hints now share reset-aware capacity ranking. */
    unbound: "engine-default" as const,
    unavailableIds: undefined as string[] | undefined,
  };
  /* The pick nobody named: the pool, then capacity, in that order. Computed
     even when an account IS named, because it is also the fallback the branches
     below reach for, and a fallback that skipped the rule would be the same
     defect one level down. */
  let appliedTier = engine === "codex" ? serviceTier?.id ?? null : null;
  const tierAccounts = seatPool ? codexAccounts.filter(account => seatPool.has(account.id)) : codexAccounts;
  const candidates = named ? tierAccounts.filter(account => account.id === named)
    : tierAccounts.filter(account => allowed === null || allowed.has(account.id));
  if (engine === "codex" && effort === PERSISTENT_EFFORT) {
    await readCodexCliVersion({ fresh: true });
    const refusal = candidates.length ? persistentRefusal(candidates, engine, model, effort) : null;
    if (refusal) throw new PersistentModeUnavailableError(refusal);
    selectionInput.unavailableIds = accountsWithoutPersistent(tierAccounts, model!);
  }
  const offers = serviceTier && engine === "codex" ? tierOffers(candidates, serviceTier.model, serviceTier.id) : null;
  const labels = offers?.offering.map(id => tierAccounts.find(account => account.id === id)?.label ?? "account").join(", ") || "none";
  if (offers && !offers.offering.length) {
    if (serviceTier!.required) {
      throw new CodexServiceTierUnavailableError(codexServiceTierRefusal(candidates, serviceTier!.model, serviceTier!.id, named));
    }
    appliedTier = null;
  }
  const tierSelection = appliedTier && offers ? { ...selectionInput, unavailableIds: [...selectionInput.unavailableIds ?? [], ...offers.lacking] } : selectionInput;
  const firstPick = selectProjectAccount(tierSelection);
  /* A pool refused on a Codex exhaustion that may be history is read live
     once before the launch is turned away (task 8feee404). */
  let automatic = named === null && firstPick.kind === "exhausted" && engine === "codex"
    && await refreshStaleExhaustion(engine, appliedTier && offers ? firstPick.allowedAccountIds.filter(id => offers.offering.includes(id)) : firstPick.allowedAccountIds, { model })
    ? selectProjectAccount({ ...tierSelection, observations: registry.quotaObservations(engine) })
    : firstPick;
  if (named === null && automatic.kind !== "available" && appliedTier && !serviceTier!.required) {
    appliedTier = null;
    automatic = selectProjectAccount({ ...selectionInput, observations: registry.quotaObservations(engine) });
  }
  if (named === null && automatic.kind !== "available") {
    // Discovery cannot prove authentication when Keychain is unreadable.
    // Preserve that diagnosis when capacity selection has no candidate, before
    // its authPresent filter can hide the health pass's uncertainty refusal.
    if (engine === "claude" && automatic.kind === "unavailable" && selectionInput.accounts.some(account =>
      (allowed === null || allowed.has(account.id)) && "credentialState" in account && account.credentialState === "unknown")) {
      throw new ClaudeCredentialUnavailableError();
    }
    /* A seat's automatic pool leaves fallback accounts out. When that empties
       it, the refusal still names the list the project has. */
    const refusal = ranking && allowedAccountIds && !automatic.allowedAccountIds.length ? { ...automatic, allowedAccountIds } : automatic;
    throw new ProjectAccountRefusedError(refusal, engine, project, appliedTier ? `serviceTier ${appliedTier} is offered by: ${labels}` : undefined);
  }
  if (named !== null) {
    const pinned = selectProjectAccount({ ...selectionInput, requestedId: named, requestedChoice: "explicit", incumbentId });
    /* `explicit` cannot answer `not_allowed`, so what is left here is a
       malformed id — refused for what it is, in the one wording. */
    if (pinned.kind !== "available") throw new ProjectAccountRefusedError(pinned, engine, project);
  }
  /* The automatic answer is also the FALLBACK the branches below reach for when
     a named account turns out not to exist. On a record nobody could read there
     is no such answer: the pool was invisible, so falling back would be the
     machine picking with the fence unread.

     `hasAutomatic` is separate from `active` because `available` with a NULL
     account is a real answer — an unbound project with nothing routed, where
     the fallback is the engine's own default and `contextForSpawn(undefined)`
     is how this seam has always resolved it. Reading a missing id as a missing
     ANSWER would turn that into a throw. */
  const hasAutomatic = automatic.kind === "available" && recordUnreadable === null;
  const active = automatic.kind === "available" && recordUnreadable === null ? automatic.accountId ?? undefined : undefined;
  const routed = named ?? active;
  const missingRequested = classifySpawnAccountAdmission({
    enabled: false,
    authentication: "unknown",
    limits: "unknown",
    stale: false,
    retryAt: null,
  });
  if (engine === "codex") {
    try {
      const context = contextForSpawn(engine, routed, project);
      const refusal = await launchPersistentRefusal([{ id: context.accountId, home: context.home }], engine, model, effort);
      if (refusal) throw new PersistentModeUnavailableError(refusal);
      if (appliedTier && serviceTier && !tierOffers([{ id: context.accountId, home: context.home }], serviceTier.model, appliedTier).offering.length) {
        if (serviceTier.required) throw new CodexServiceTierUnavailableError(codexServiceTierRefusal([{ id: context.accountId, home: context.home }], serviceTier.model, appliedTier, context.accountId, "selected"));
        appliedTier = null;
      }
      return { ...context, ...(serviceTier ? { serviceTier: appliedTier } : {}) };
    } catch (error) {
      if (named === null || !(error instanceof UnknownAccountError)) throw error;
      /* The named account does not exist, and the automatic rule produced no
         account to fall back to either — so there is nothing left to launch on
         that this project's binding permits, and the original failure stands
         rather than being answered with an account outside the pool. */
      if (!hasAutomatic) throw error;
      return { ...contextForSpawn(engine, active, project), requestedAdmission: missingRequested,
        ...(serviceTier ? { serviceTier: appliedTier } : {}) };
    }
  }
  /* The named account is a candidate whether or not the pool contains it — the
     explicit choice above already decided that. Filtering it out here would
     make the health pass answer `requestedExists: false` and quietly launch on
     the automatic account instead, which is the substitution this seam refuses
     to make in every other branch.

     ON AN UNREADABLE RECORD THE NAMED ACCOUNT IS THE ONLY CANDIDATE. `allowed`
     is null there because no pool could be READ, not because none was drawn —
     and handing that null to the filter would put every Claude account in front
     of the health pass, so a named-but-inadmissible account degrades onto one
     the machine picked with the fence unread. That is the same thing the Codex
     branch's `hasAutomatic` guard above refuses, one branch over. The choice
     still stands; there is simply nothing behind it to fall back to. */
  const selectionTime = Date.now();
  const claudeCapacity = new Map(claudeAccounts.map(account => [account.id,
    accountQuotaVerdict(selectionInput.observations, account.id, selectionTime, model).capacity]));
  const hasVerifiedHeadroom = [...claudeCapacity.values()].includes("available");
  const accounts = named === null ? claudeAccounts.filter(account => {
    const capacity = claudeCapacity.get(account.id);
    return ranking
      ? capacity === "available" || (!hasVerifiedHeadroom && capacity === "unknown")
      : capacity !== "exhausted";
  }) : claudeAccounts;
  const requestedExists = named === null || accounts.some((account) => account.id === named);
  /* ...and with the record unreadable, a named account the machine does not
     have leaves that set EMPTY. The health pass would then refuse with "no
     healthy Claude account is available. Re-login…", which is a true sentence
     about a state nobody is in: nothing was wrong with any account, the request
     named one that is gone and the record that would say where else to look
     could not be read. The Codex twin keeps its reason (`UnknownAccountError`
     names the account), so this branch says the same thing rather than handing
     the operator the wrong repair. */
  if (recordUnreadable && !requestedExists) throw recordUnreadable;
  try {
    const selected = await selectHealthyClaudeAccount(
      accounts,
      requestedExists ? routed : active,
      undefined,
      named !== null && requestedExists,
      active,
      model,
      fallbackAccountIdsForProject(project, engine, bindings),
    );
    return {
      ...contextForSpawn(engine, selected.account.id, project),
      admission: selected.admission,
      ...(named !== null && !requestedExists
        ? { requestedAdmission: missingRequested }
        : selected.requestedAdmission ? { requestedAdmission: selected.requestedAdmission } : {}),
    };
  } catch (error) {
    if (isAccountAdmissionRetryable(error)) throw error;
    /* A bound project whose pool produced no launchable account. Nothing was
       named, so there is no pin to degrade and nothing outside the pool to
       reach for — what is left is to REPORT, in the one wording every other
       seam uses, with the health pass's own reason after it so the operator
       learns which account to repair. An UNBOUND project keeps the failure it
       always had: nobody drew a boundary, so the failure is about the machine's
       accounts and is answered as such. */
    if (named !== null || allowedAccountIds === null) throw error;
    throw new ProjectAccountRefusedError(
      { kind: "unavailable", allowedAccountIds },
      engine,
      project,
      error instanceof Error ? error.message : String(error),
    );
  }
}

/**
 * A launch the project's binding refused (#1279), carrying the resolution that
 * refused it so a caller can answer with the right status instead of reading a
 * message. Thrown by the two forms a launch resolves an account through —
 * {@link resolveProjectSpawnAccount} for a project-owned launch and
 * {@link resolveHealthySpawnAccount} for a direct one — so both answer a
 * boundary with the same type and the same wording.
 */
export class ProjectAccountRefusedError extends Error {
  constructor(
    readonly resolution: Exclude<ProjectSpawnResolution, { kind: "available" }>,
    readonly engine: "claude" | "codex" | "antigravity",
    project: string | null,
    /** What the seam behind the rule said, when the rule reported a pool the
        selection survived and something further in refused it anyway. Kept in
        the message so the operator learns which account to repair. */
    detail?: string,
    /** The caller may not see which accounts exist: the message names none of
        them and carries no limit window. The resolution still drives retries. */
    concealed = false,
  ) {
    const refusal = concealed ? hiddenAccountsSelectionRefusal(engine, project ?? "") : projectAccountRefusalDetail(resolution, engine, project ?? "");
    super(detail && !concealed ? `${refusal}: ${detail}` : refusal);
    this.name = "ProjectAccountRefusedError";
  }
}

/** The accounts that cannot run work at this effort: none, unless it is persistent mode.
    `launchRefuses`: the launch itself asks the CLI and the account, and its refusal names the
    model, so only the better accounts are singled out here and never all of them. */
export function accountsWithoutMode(engine: string, model: string | null | undefined, effort: string | null | undefined, options: { launchRefuses?: boolean } = {}): string[] {
  if (engine !== "codex" || effort !== PERSISTENT_EFFORT) return [];
  const accounts = listCodexAccounts();
  const lacking = accountsWithoutPersistent(accounts, model ?? "", options.launchRefuses ? { cli: false } : {});
  return options.launchRefuses && lacking.length === accounts.length ? [] : lacking;
}

/**
 * The account for a launch the SYSTEM is choosing — the caller passes the
 * project the work belongs to and, at most, the account an earlier attempt of
 * the same work already ran on.
 *
 * `resolveSpawn` answers with the engine's active account when nothing is
 * named; this call ranks the project's permitted accounts by fresh capacity
 * and binding reset, including every account when the project is unbound.
 * A bound project draws from its allowed set only, reports when every allowed
 * account is out of capacity, and refuses when the binding record cannot be
 * read (that read throws from here, and a caller that cannot see the boundary
 * does not get to decide there is none).
 *
 * `preferredAccountId` is a PREFERENCE and never a pin, because no caller of
 * this function names an account: it carries continuity ("this work already
 * ran on that account"), and continuity onto an account the project no longer
 * allows is a preference the pool overrides, not a launch to refuse. The pool
 * is still the fence — the pick simply comes from inside it.
 */
export function resolveProjectSpawnAccount(
  engine: AccountEngineName,
  project: string | null,
  preferredAccountId?: string | null,
  model?: string | null,
): AccountContext {
  const resolution = accountManager.resolveProjectSpawn(engine, { project, preferredId: preferredAccountId ?? null, model });
  if (resolution.kind !== "available") {
    if (engine === "antigravity") throw new Error(resolution.kind === "exhausted"
      ? "Antigravity account has exhausted its 5-hour quota"
      : "no Antigravity CLI account is available");
    if (engine === "copilot") throw new Error(resolution.kind === "exhausted"
      ? "all signed-in Copilot accounts have exhausted their monthly quota"
      : "no signed-in Copilot account is available");
    throw new ProjectAccountRefusedError(resolution, engine, project);
  }
  return resolution.account;
}

/**
 * `accountManager.resolveProjectSpawn` for a launch that can wait on a
 * provider read (task 8feee404). When every allowed Codex account is refused
 * as exhausted, an exhaustion that may be history — a transcript-reconciled
 * reading, or a live one whose reset has passed — is read live once, bounded
 * per account, and the pool is decided again on what the provider answered.
 * A recorded 100% therefore never refuses launches for longer than one read,
 * while a live 100% with its reset still ahead refuses with that reset.
 */
export async function resolveProjectSpawnAfterLiveRead(
  engine: AccountEngineName,
  request: ProjectSpawnRequest,
  deps: LiveLimitsDeps = {},
): Promise<ProjectSpawnResolution> {
  const first = accountManager.resolveProjectSpawn(engine, request);
  if (first.kind !== "exhausted" || engine !== "codex") return first;
  /* An excluded account is still a last-resort candidate; an unavailable one
     is not, so reading it would decide nothing. */
  const unavailable = new Set(request.unavailableIds ?? []);
  const candidates = first.allowedAccountIds.filter((accountId) => !unavailable.has(accountId));
  if (!await refreshStaleExhaustion(engine, candidates, { ...deps, model: request.model })) return first;
  return accountManager.resolveProjectSpawn(engine, request);
}

/**
 * The account a RESUME of existing work runs on — the last seam where an
 * account could still be chosen without anybody being asked (#1279).
 *
 * The two halves are deliberately not the same question:
 *
 * - **The work records an account.** That is CONTINUITY, not a selection.
 *   The session already lives in that account's home, so resuming anywhere
 *   else resumes nothing. The paid-credit guard can stop it; the pool and
 *   ordinary capacity checks leave continuity on its recorded account.
 * - **The work records none.** Nobody named an account, so this call is
 *   picking one — and `resolveSpawn(engine, null)` picked the engine's
 *   routing account, reading neither the project's pool nor any quota. That
 *   is the automatic rule's own case, so it goes where every other automatic
 *   pick goes: the pool first, capacity second, an exhausted pool reported
 *   and an unreadable record refused before anything is started. An UNBOUND
 *   project resolves to the engine's active account exactly as it always did.
 */
export function resolveContinuityAccount(
  engine: AccountEngineName,
  accountId: string | null,
  /* Required, with no default: a caller that cannot name the project does not
     get to decide there is no pool. `null` is the project a caller genuinely
     has none of, and resolves exactly as an unbound one always did. */
  project: string | null,
): AccountContext {
  if (accountId !== null) return engine === "codex" ? contextForSpawn(engine, accountId, project) : accountManager.resolveSpawn(engine, accountId);
  if (engine === "copilot") return resolveProjectSpawnAccount(engine, project);
  return resolveProjectSpawnAccount(engine, project);
}

/**
 * The same question one layer lower, for the resume-spec builder (#1279).
 *
 * `resumeSpecFor` needs an account ID rather than a resolved context, and the
 * id it is handed is PROVENANCE — the registry's record of where this
 * transcript ran — which can be absent (an adopted conversation the Viewer
 * never launched) or name an account that has since been deleted. Neither case
 * was a refusal: `claudeTranscriptOwnership` answered them from the SHARED
 * transcript store, where every cut-over home resolves to one root and the
 * path names no owner (#935), by falling back to the engine's ACTIVE account.
 * That fallback is a pick — it decides which credentials the resumed turn runs
 * under and whose quota it spends — and it read neither the project's pool nor
 * any quota to make it.
 *
 * So the two cases are separated here, exactly as in
 * {@link resolveContinuityAccount}:
 *
 * - **Provenance names an account the machine still has.** Continuity. The
 *   session lives in that home. The paid-credit guard still fences its resume.
 * - **It names none, or names one that is gone.** Nobody chose, so this is the
 *   automatic rule's own case and it goes through the shared decision: the
 *   project's pool first, capacity second, an exhausted pool reported and an
 *   unreadable record refused before any spec is built.
 *
 * A project with no binding uses the same capacity ranking across all listed
 * accounts. A recorded account above keeps continuity without reranking.
 */
export function resolveResumeAccountId(
  engine: "claude" | "codex",
  recordedAccountId: string | null | undefined,
  project: string | null,
): string | null {
  const accounts = engine === "claude" ? listClaudeAccounts() : listCodexAccounts();
  const recorded = recordedAccountId?.trim() || null;
  if (recorded !== null && accounts.some((account) => account.id === recorded)) {
    if (engine === "codex") assertCodexCreditCapacity(recorded, project);
    return recorded;
  }
  const bindings = accountProjectBindings();
  const allowed = allowedAccountIdsForProject(project, engine, bindings);
  const registry = agentRegistry();
  const selection = selectProjectAccount({
    project,
    engine,
    accounts,
    observations: registry.quotaObservations(engine),
    bindings,
    /* Keep the historical routing tie-break only for a bound resume. */
    preferredId: allowed === null ? null : routedAccountId(engine),
    unbound: "engine-default",
  });
  if (selection.kind !== "available") throw new ProjectAccountRefusedError(selection, engine, project);
  return selection.accountId;
}

function copilotSummary(id: string): CopilotAccountSummary {
  const account = listCopilotAccounts().find((item) => item.id === id);
  if (!account) throw new UnknownCopilotAccountError(id);
  const observation = agentRegistry().readOnlySnapshot().quotaObservations.copilot[id];
  const observedMs = observation ? Date.parse(observation.observedAt) : Number.NaN;
  const fresh = observation?.authenticated === true && Number.isFinite(observedMs) && Date.now() >= observedMs && Date.now() - observedMs <= 5 * 60_000;
  return {
    id: account.id,
    label: account.label,
    kind: account.kind,
    active: activeCopilotAccountId() === id,
    auth: {
      state: account.auth === "signed_in" ? "authenticated" : account.auth === "signed_out" ? "signed_out" : "unknown",
      method: null,
      email: null,
      plan: null,
      checkedAt: copilotConfigCheckedAt(account.home),
    },
    limits: observation?.limits ? {
      state: fresh ? "fresh" : "stale",
      session: observation.limits.session,
      weekly: observation.limits.weekly,
      checkedAt: observation.observedAt,
    } : unavailableLimits(),
    login: null,
    loginCommand: account.kind === "managed" ? copilotLoginCommand(account.home) : null,
  };
}

function antigravitySummary(id: string): AccountSummary {
  const account = listAntigravityAccounts().find((item) => item.id === id);
  if (!account) throw new Error(`unknown antigravity account: ${id}`);
  const observation = agentRegistry().quotaObservations("antigravity").find((row) => row.accountId === id);
  const observedMs = observation ? Date.parse(observation.observedAt) : Number.NaN;
  const nowSec = Math.floor(Date.now() / 1000);
  const session = observation?.limits?.session ?? null;
  const activeLimit = Boolean(
    observation?.limits
    && isAntigravitySessionWindowActive(session, nowSec),
  );
  const fresh = observation?.authenticated === true
    && Number.isFinite(observedMs)
    && Date.now() >= observedMs
    && Date.now() - observedMs <= 5 * 60_000;
  return {
    id: account.id,
    label: account.label,
    kind: account.kind,
    active: activeAntigravityAccountId() === id,
    auth: {
      state: account.auth === "signed_in" ? "authenticated" : account.auth === "signed_out" ? "signed_out" : "unknown",
      method: "google",
      email: null,
      plan: account.tierName,
      checkedAt: antigravityAuthCheckedAt(),
    },
    limits: activeLimit && observation?.limits ? {
      state: fresh ? "fresh" : "stale",
      session: observation.limits.session,
      weekly: observation.limits.weekly,
      checkedAt: observation.observedAt,
    } : unavailableLimits(),
    login: null,
  };
}

function summary(engine: AccountEngineName, id: string): AccountSummary {
  if (engine === "copilot") return copilotSummary(id);
  if (engine === "antigravity") return antigravitySummary(id);
  const account = (engine === "claude" ? listClaudeAccounts() : listCodexAccounts()).find((item) => item.id === id);
  if (!account) throw new Error(`unknown ${engine} account: ${id}`);
  if (engine === "claude" && "provider" in account && account.provider) {
    const messages = readProviderMessageHealth(account.home);
    let credentialsSafe = account.authPresent;
    if (credentialsSafe) { try { readClaudeProviderRuntime(account.home, account.provider); } catch { credentialsSafe = false; } }
    return { id: account.id, label: account.label, kind: account.kind, active: activeClaudeAccountId() === id,
      auth: { state: !credentialsSafe || messages?.state === "error" ? "error" : messages?.state ?? "unknown",
        method: "provider", email: null, plan: null, checkedAt: messages ? new Date(messages.checkedAt).toISOString() : null },
      limits: unavailableLimits(), login: null };
  }
  return { id: account.id, label: account.label, kind: account.kind, active: (engine === "claude" ? activeClaudeAccountId() : activeCodexAccountId()) === id, auth: { state: account.authPresent ? "authenticated" : "signed_out", method: null, email: null, plan: null, checkedAt: null }, limits: unavailableLimits(), login: null };
}

export class AccountAuthenticationRequiredError extends Error {
  constructor(readonly engine: "claude" | "codex" | "antigravity", readonly accountId: string) {
    super(`${engine} account requires authentication`);
    this.name = "AccountAuthenticationRequiredError";
  }
}

export class AccountLoginPendingError extends Error {
  constructor(readonly engine: "claude" | "codex", readonly accountId: string) {
    super(`${engine} account login is in progress`);
    this.name = "AccountLoginPendingError";
  }
}

type RoutingStore = Pick<AgentRegistry, "engineRouting" | "setEngineRouting"> & Partial<Pick<AgentRegistry, "accountMutationWrite">>;

/** Keeps the compatibility catalog and launch-routing registry aligned. */
function selectAccountLocked(engine: "claude" | "codex", id: string, routing: RoutingStore, account: ReturnType<typeof listClaudeAccounts>[number] | CodexAccount): void {
  if (engine === "claude" ? claudeAccountsMutationLocked() : codexAccountsMutationLocked()) {
    if (engine === "claude") throw new CorruptClaudeAccountsError();
    throw new CorruptCodexAccountsError();
  }
  const loginPending = engine === "claude"
    ? (() => {
        const login = claudeLoginSupervisor.forAccount(id);
        return login !== null && LIVE_CLAUDE_LOGIN_PHASES.has(login.phase);
      })()
    : (() => {
        const codexAccount = account as CodexAccount;
        return codexAccount.loginPane !== null || managedCodexRuntime().peekLogin(codexAccount).attemptState === "pending";
      })();
  if (loginPending) throw new AccountLoginPendingError(engine, id);
  if (inactiveAccountIds(engine).has(id)) throw new InactiveAccountChoiceError(engine, id);
  if (!account.authPresent) throw new AccountAuthenticationRequiredError(engine, id);

  const previousCatalogId = engine === "claude" ? activeClaudeAccountId() : activeCodexAccountId();
  const previousRoutingId = routing.engineRouting(engine).activeAccountId;
  if (engine === "claude") setActiveClaudeAccount(id); else setActiveCodexAccount(id);
  try {
    routing.setEngineRouting(engine, id);
  } catch (error) {
    const rollbackErrors: unknown[] = [];
    try {
      const currentRoutingId = routing.engineRouting(engine).activeAccountId;
      if (currentRoutingId !== previousRoutingId) routing.setEngineRouting(engine, previousRoutingId ?? previousCatalogId);
    } catch (rollbackError) {
      rollbackErrors.push(rollbackError);
    }
    try {
      if (engine === "claude") setActiveClaudeAccount(previousCatalogId); else setActiveCodexAccount(previousCatalogId);
    } catch (rollbackError) {
      rollbackErrors.push(rollbackError);
    }
    if (rollbackErrors.length > 0) throw new AggregateError([error, ...rollbackErrors], "account selection rollback failed");
    throw error;
  }
}

export async function selectAccount(engine: AccountEngineName, id: string, routing: RoutingStore = agentRegistry()): Promise<AccountSummary> {
  if (engine === "copilot") {
    setActiveCopilotAccount(id);
    return copilotSummary(id);
  }
  if (engine === "antigravity") {
    return antigravitySummary(id);
  }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const snapshot = await accountProbeSnapshot(() => {
      const account = (engine === "claude" ? listClaudeAccounts() : listCodexAccounts()).find(item => item.id === id);
      if (!account) throw engine === "claude" ? new UnknownClaudeAccountError(id) : new UnknownAccountError(id);
      return account;
    }, { caller: "account select", holder: "account selection preparation" });
    const commit = () => {
      if (accountsCollectionRevision() !== snapshot.revision || accountProbeIdentity(snapshot.account) !== snapshot.identity) return false;
      selectAccountLocked(engine, id, routing, snapshot.account);
      return true;
    };
    const admission = routing.accountMutationWrite
      ? await routing.accountMutationWrite("registry.account-select", commit, undefined, { releaseBeforeWrite: true })
      : { acquired: true, value: await withAccountMutationLockAsync(commit, { caller: "account select", holder: "account selection commit" }) };
    const committed = admission.acquired && admission.value;
    if (committed) return summary(engine, id);
  }
  throw new AccountAdmissionChangedError();
}

/** Hides an account from work («Сховати») or shows it again. The engine's
    default — routed or catalogued — is refused: make another one default first. */
export async function setEngineAccountInactive(engine: "claude" | "codex", id: string, inactive: boolean, routing: Pick<AgentRegistry, "engineRouting"> = agentRegistry()): Promise<void> {
  await setAccountInactive(engine, id, inactive, () => [
    routing.engineRouting(engine).activeAccountId ?? null,
    engine === "claude" ? activeClaudeAccountId() : activeCodexAccountId(),
  ]);
}

/** Narrow boundary used by all launch paths. Filesystem account details remain behind it. */
export const accountManager: AccountManager = {
  async list() {
    return {
      claude: { active: activeClaudeAccountId(), accounts: listClaudeAccounts().map((item) => summary("claude", item.id)) },
      codex: { active: activeCodexAccountId(), accounts: listCodexAccounts().map((item) => summary("codex", item.id)) },
      copilot: { active: activeCopilotAccountId() ?? "", accounts: listCopilotAccounts().map((item) => copilotSummary(item.id)) },
      antigravity: { active: activeAntigravityAccountId(), accounts: listAntigravityAccounts().map((item) => antigravitySummary(item.id)) },
    };
  },
  async add(engine, label) {
    if (engine === "copilot") return copilotSummary(createManagedCopilotAccount(label).id);
    if (engine === "antigravity") throw new Error("Antigravity CLI uses the host machine's signed-in Google account; multi-account switching is not yet supported");
    return await afterAccountMutationAdmission(() => {
      const item = engine === "claude" ? createManagedClaudeAccount(label) : createManagedCodexAccount(label);
      return summary(engine, item.id);
    });
  },
  async select(engine, id) { return selectAccount(engine, id); },
  async status(engine, id) { return summary(engine, id); },
  async submitLoginInput(operationId, code) {
    if (copilotLoginSupervisor.has(operationId)) throw new Error("Copilot device-code sign-in has no code input step");
    return await claudeLoginSupervisor.input(operationId, code);
  },
  async cancelLogin(operationId) {
    if (copilotLoginSupervisor.has(operationId)) return copilotLoginSupervisor.cancel(operationId);
    return await claudeLoginSupervisor.cancel(operationId);
  },
  resolveSpawn(engine, requested) {
    if (engine === "copilot") return copilotAccountForSpawn(requested ?? null);
    if (engine === "antigravity") return antigravityAccountForSpawn(requested ?? null);
    return contextForSpawn(engine, requested ?? routedAccountId(engine) ?? undefined);
  },
  resolveHeadlessSpawn(engine, requested, excludedIds, project, model, unavailableIds) {
    if (engine === "antigravity") {
      try {
        return { kind: "available", account: antigravityAccountForSpawn(requested ?? null) };
      } catch {
        return { kind: "unavailable" };
      }
    }
    if (engine === "copilot") {
      const selected = selectProjectAccount({
        project: null,
        engine: "copilot",
        accounts: listCopilotAccounts().map((account) => ({ id: account.id, authPresent: copilotSignedInUser(account.home) !== null })),
        observations: agentRegistry().quotaObservations("copilot"),
        bindings: [],
        preferredId: requested ?? activeCopilotAccountId(),
        excludedIds,
        unavailableIds,
        unbound: "capacity",
        model,
      });
      if (selected.kind === "available") return { kind: "available", account: copilotAccountForSpawn(selected.accountId) };
      return selected.kind === "exhausted" ? { kind: "exhausted", resetsAt: selected.resetsAt } : { kind: "unavailable" };
    }
    const observations = agentRegistry().quotaObservations(engine);
    const selected = selectProjectAccount({
      project,
      engine,
      accounts: engine === "claude" ? listClaudeAccounts() : listCodexAccounts(),
      observations,
      bindings: accountProjectBindings(),
      /* Headless selection has no pin: `requested` has always been a
         preference here, and it stays one — the fence is the candidate set. */
      preferredId: listedAccountId(engine, requested) ?? routedAccountId(engine),
      excludedIds,
      unavailableIds,
      /* This path has always been the rate-limit-aware one, bound project or
         not, and stays so — the binding only narrows what it may pick from. */
      unbound: "capacity",
      model,
    });
    if (selected.kind === "available") {
      return { kind: "available", account: contextForSpawn(engine, selected.accountId ?? undefined, project) };
    }
    return selected.kind === "exhausted"
      ? { kind: "exhausted", resetsAt: selected.resetsAt }
      : { kind: "unavailable" };
  },
  /* #1279: one seam for every project-owned launch. An unbound project takes
     the branch that has always existed — the active account, resolved and
     used, subject to the paid-credit guard. A bound project's candidates are the allowed set and nothing
     else, and when all of them are out of capacity that is reported, never
     resolved by widening the set. */
  resolveProjectSpawn(engine, request) {
    if (engine === "antigravity") {
      try {
        return { kind: "available", account: antigravityAccountForSpawn(request.requestedId ?? request.preferredId ?? null) };
      } catch {
        return { kind: "unavailable", allowedAccountIds: [] };
      }
    }
    if (engine === "copilot") {
      const selected = selectProjectAccount({
        project: null,
        engine: "copilot",
        accounts: listCopilotAccounts().map((account) => ({ id: account.id, authPresent: copilotSignedInUser(account.home) !== null })),
        observations: agentRegistry().quotaObservations("copilot"),
        bindings: [],
        requestedId: request.requestedId,
        requireCapacity: request.requireCapacity,
        preferredId: request.preferredId ?? activeCopilotAccountId(),
        excludedIds: request.excludedIds ?? [],
        unavailableIds: request.unavailableIds ?? [],
        unbound: "capacity",
        model: request.model,
      });
      if (selected.kind !== "available") return { ...selected, allowedAccountIds: selected.allowedAccountIds ?? [] };
      try { return { kind: "available", account: copilotAccountForSpawn(selected.accountId) }; }
      catch { return { kind: "unavailable", allowedAccountIds: [] }; }
    }
    const observations = agentRegistry().quotaObservations(engine);
    const selectionNow = Date.now();
    const selected = selectProjectAccount({
      project: request.project,
      engine,
      accounts: engine === "claude" ? listClaudeAccounts() : listCodexAccounts(),
      observations,
      bindings: accountProjectBindings(),
      requestedId: request.requestedId,
      requireCapacity: request.requireCapacity,
      ranking: request.ranking,
      model: request.model,
      /* The caller's continuity hint outranks the engine's routing as an
         ORDERING, and neither one widens the candidate set. */
      preferredId: listedAccountId(engine, request.preferredId) ?? routedAccountId(engine),
      excludedIds: request.excludedIds ?? [],
      unavailableIds: [...request.unavailableIds ?? [], ...accountsWithoutMode(engine, request.model, request.effort)],
      now: selectionNow,
    });
    if (selected.kind !== "available") return selected;
    return { kind: "available", account: contextForSpawn(engine, selected.accountId ?? undefined, request.project),
      ...(engine === "claude" && selected.accountId ? { accountSelection: claudeSelectionSnapshot(observations, selected.accountId, request.model, selectionNow) } : {}) };
  },
  resolveTranscriptOwner(engine, transcript, registry = agentRegistry()) {
    if (engine === "antigravity") {
      const recorded = registry.transcriptAccountId("antigravity", transcript);
      const accounts = listAntigravityAccounts();
      const byRecord = recorded ? accounts.find((candidate) => candidate.id === recorded) : undefined;
      if (byRecord) return antigravityAccountContext(byRecord);
      const home = antigravityHomeOwningSessionPath(transcript);
      const byHome = home ? accounts.find((candidate) => candidate.home === home) : undefined;
      return byHome ? antigravityAccountContext(byHome) : null;
    }
    if (engine === "copilot") {
      const recorded = registry.transcriptAccountId("copilot", transcript);
      const accounts = listCopilotAccounts();
      const byRecord = recorded ? accounts.find((candidate) => candidate.id === recorded) : undefined;
      if (byRecord) return copilotAccountContext(byRecord);
      const home = copilotHomeOwningSessionPath(transcript);
      const byHome = home ? accounts.find((candidate) => candidate.home === home) : undefined;
      return byHome ? copilotAccountContext(byHome) : null;
    }
    /* Registry first (issue #891, phase 0): the durable generation record
       names the owning account directly. Path-layout derivation below stays
       as recovery for artifacts the registry never saw — it collapses once
       transcript roots stop being account-scoped. */
    const recorded = registry.transcriptAccountId(engine, transcript);
    if (recorded) {
      if (engine === "claude") {
        const item = listClaudeAccounts().find((candidate) => candidate.id === recorded);
        if (item) return contextForSpawn("claude", item.id);
      } else {
        const item = listCodexAccounts().find((candidate) => candidate.id === recorded);
        if (item) return { engine, accountId: item.id, kind: item.kind, home: item.home, transcriptRoot: item.sessionsDir, env: { ...withoutUnsupportedApiCredentials(process.env), CODEX_HOME: item.home } };
      }
    }
    if (engine === "claude") { const home = claudeHomeOwningTranscript(transcript); if (!home) return null; const item = listClaudeAccounts().find((candidate) => candidate.home === home); return item ? contextForSpawn("claude", item.id) : null; }
    const home = codexHomeOwningSessionPath(transcript); if (!home) return null; const item = listCodexAccounts().find((candidate) => candidate.home === home); return item ? { engine, accountId: item.id, kind: item.kind, home, transcriptRoot: item.sessionsDir, env: { ...withoutUnsupportedApiCredentials(process.env), CODEX_HOME: home } } : null;
  },
};
