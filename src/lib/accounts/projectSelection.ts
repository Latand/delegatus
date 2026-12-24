import { accountQuotaVerdict, selectHeadlessAccount, selectLeastUsedAccount, type AccountCapacityRanking, type HeadlessAccountSelection } from "./headlessSelection";
import { ceilingBreach, effectiveCeiling, type CeilingBreach } from "./usageCeiling";
import { accountReserveStatuses, type ReserveStatus } from "./accountReserve";
import { accountCreditGuardBlock } from "./creditPolicy";
import { turboCreditExemptFor } from "./turboCreditExemption";
import type { DurableQuotaObservation } from "./migration/contracts";
import { readInactiveAccountIds } from "./accountsStore";
import {
  allowedAccountIdsForProject,
  fallbackAccountIdsForProject,
  type AccountProjectBinding,
  type BindingEngine,
} from "./projectBindings";

/**
 * #1279's automatic rule, and the inventory of everything that obeys it.
 *
 * Five rounds each closed one account-selecting path and the next round found
 * another, so this file exists to make the SET the thing under review rather
 * than the next member of it. Eleven places choose an account without being
 * told which. Every one of them reaches one of the two functions below, or is
 * continuity that chooses nothing, and nothing here re-derives a pool or a
 * capacity bar of its own:
 *
 * 1. **The direct launch** — `resolveHealthySpawnAccount`, which is `/api/spawn`
 *    and everything riding on it: the board's spawn button, the MCP spawn tool,
 *    the orchestrator seat, the scheduled launchers. → `selectProjectAccount`,
 *    with the Claude health pass narrowing what the rule already allowed.
 * 2. **The project-owned launch** — `AccountManager.resolveProjectSpawn`, reached
 *    by the task launch, the pipeline stage, the workflow stage and the flow's
 *    pane reviewer. → `selectProjectAccount`.
 * 3. **The capacity-rotating launch** — `AccountManager.resolveHeadlessSpawn`,
 *    reached by the flow's headless reviewer rotation (which excludes the
 *    accounts this round already tried) and the orchestrator handoff digest.
 *    → `selectProjectAccount`, whose UNBOUND branch stays rate-limit aware here.
 * 4. **The resume** — `resolveContinuityAccount`. Work that records an account
 *    continues on it, which is continuity and not a choice; work that records
 *    none was silently taking the engine's routing account and now → (2).
 * 5. **The engine-wide automatic migration** — `commitMigrationIntent` with an
 *    automatic origin. → `admitAutomaticAccountTarget`, per conversation.
 * 6. **The lazy active-account migration** on the delivery path —
 *    `requestConversationMigrationToActiveAccount`. → same, for one conversation,
 *    and it moves nothing while `placedAccountHolds` keeps the conversation on
 *    its own account, unless the operator switched the whole engine while the
 *    conversation was inactive (`EngineRoute.switchOnMessage`).
 * 7. **The one-click reseat** — `chooseProjectReseatTarget`. Drawn from the pool;
 *    it keeps its own STRICTER capacity bar (real headroom, not merely "not
 *    exhausted"), because a successor seat picked on a nearly spent account is
 *    the failure it exists to avoid, and a stricter bar cannot escape this one.
 * 8. **Auto-balance** — `chooseAutoBalance`, the only producer of an automatic
 *    engine-wide target. It has no production caller at this commit, and its
 *    decision can only ever reach conversations through (5).
 * 9. **The legacy relay resume** — `sendToImplementer`'s tmux ladder, the
 *    pane-transport twin of (4), and (10) below is the rule it now shares with
 *    every other legacy resume.
 * 10. **The resume-spec account fallback** — `resolveResumeAccountId`, behind
 *    `resumeConversation`, `deliverConversationMessage`'s two rungs, the legacy
 *    reconfigure relaunch and (9). These pass PROVENANCE, not a choice: the
 *    registry's record of where the transcript ran. Recorded and still present,
 *    that is continuity. Absent — an adopted conversation, which is most of the
 *    live ones — or naming a deleted account, nobody has chosen, and
 *    `claudeTranscriptOwnership` answered from the engine's ACTIVE account for
 *    any transcript in the SHARED store, where every cut-over home resolves to
 *    one root and the path names no owner (#935). That half → (2)'s rule, via
 *    `selectProjectAccount`; the callers answer its refusal as a 409.
 * 11. **Settlement-time enrollment** — `settleSpawn`, where a spawn that
 *    settles while an engine-wide drain is running is enrolled into it. The
 *    account was chosen for that conversation by the drain, not by whoever
 *    launched it: a spawn reserved on its birth account before the drain
 *    settles afterwards and follows a target nobody picked for its project. →
 *    `admitAutomaticAccountTarget`, per conversation, when the intent is
 *    AUTOMATIC. A manual intent named its target and enrolls unrestricted, and
 *    a refusal parks the settled conversation on its birth account.
 *
 * Five neighbours are NOT on this list because they never choose an account for
 * any work: `selectHeadlessAccount` classifies capacity for a candidate set it
 * is handed, `selectHealthyClaudeAccount` narrows a candidate set and never
 * widens one, `contextForSpawn` resolves an id somebody already settled on into
 * a home, `claudeTranscriptOwnership` ATTRIBUTES a transcript that already
 * exists — every caller that ROUTES work through it now settles the account
 * first at (10), and `claudeHomeOwningTranscript`, the other reader, accepts
 * only path-derived ownership and never reaches the fallback at all — and
 * `retireAccount` resets the engine default after an operator DELETES the
 * account it pointed at: it refuses while anything is live there and moves no
 * conversation, and the engine default only ever ORDERS a bound project's
 * candidates, so it cannot carry work out of a pool.
 *
 * One surface deliberately stays outside the rule: `/api/attach-command`
 * composes a resume command as TEXT for the operator's own terminal. It routes
 * nothing and spends no quota — the operator does, by running it — and fencing
 * it would close the dead-host escape hatch precisely when a pool is exhausted.
 *
 * A new automatic seam belongs on this list and behind one of the two functions
 * below. A new one that reads the pool itself is the defect coming back.
 *
 * WHAT THIS LIST IS ABOUT, restated because (1)'s NAMED branch stopped being on
 * it (operator directive, 2026-09-10): it is the inventory of places that choose
 * an account WITHOUT BEING TOLD WHICH. A launch that NAMES one is not one of
 * them. It is a control somebody worked — the launch draft's picker, the
 * orchestrator's rotate draft, `spawn_agent`'s `accountId` — and the binding is
 * a default for the machine's own picks, never a veto on a person's. Such a
 * choice passes `requestedChoice: "explicit"` to `selectProjectAccount`, which
 * carries it out; the launch seam attributes the crossing against the record
 * itself (`accountOverrides.ts`).
 *
 * ONE branch, and the scope is worth being exact about: only
 * `resolveHealthySpawnAccount` passes `explicit`, and only when the request
 * named an account. Every other entry above retains its binding fence —
 * (2) `resolveProjectSpawn` in particular, where a task launch, a
 * pipeline stage, a workflow stage or the flow's pane reviewer passes a
 * `requestedId` it FORWARDED rather than one anybody chose here. That id is
 * still refused outside the pool (`managerProjectBinding.test.ts` asserts it),
 * because nobody worked a control to produce it.
 */

/** What #1279's rule decides for one launch, before any home or env is resolved. */
export type ProjectAccountSelection =
  /** `accountId: null` means nothing constrained or preferred the choice, so the
      engine's own default account stands. */
  | { kind: "available"; accountId: string | null; ceilingsIgnored?: true }
  | { kind: "not_allowed"; accountId: string; allowedAccountIds: string[] }
  | { kind: "exhausted"; resetsAt: number | null; allowedAccountIds: string[]; reserve?: ReserveRefusal }
  | { kind: "unavailable"; allowedAccountIds: string[] }
  /** The account the work names is hidden by the operator («Сховати»). Never
      substituted: the work waits until somebody names another account or
      shows this one again. */
  | { kind: "inactive"; accountId: string; allowedAccountIds: string[] };

/**
 * The accounts the operator hid, for one selection. A caller that already read
 * them passes `inactiveIds`; every other caller gets the durable record, so a
 * seam that builds its own candidate list cannot forget the rule.
 */
export function selectionInactiveIds(engine: ProjectAccountSelectionInput["engine"], inactiveIds?: Iterable<string>): Set<string> {
  if (inactiveIds) return new Set(inactiveIds);
  return engine === "claude" || engine === "codex" ? readInactiveAccountIds(engine) : new Set();
}

/** The operator's account reserve refused this work: which accounts it held
    back and why, so the refusal (and the parked stage) names the reserve. */
export interface ReserveRefusal {
  accountIds: string[];
  reason: string;
}

function reserveRefusal(statuses: readonly ReserveStatus[], allowedAccountIds: string[], resetsAt: number | null = null): Extract<ProjectAccountSelection, { kind: "exhausted" }> {
  const lifts = statuses.flatMap(status => status.until === null ? [] : [status.until]);
  const until = lifts.length ? Math.min(...lifts) : null;
  return {
    kind: "exhausted",
    resetsAt: until === null ? resetsAt : resetsAt === null ? until : Math.min(until, resetsAt),
    allowedAccountIds,
    reserve: { accountIds: statuses.map(status => status.accountId), reason: statuses.map(status => status.reason).join("; ") },
  };
}

export interface ProjectAccountSelectionInput {
  project: string | null;
  engine: BindingEngine | "copilot" | "antigravity";
  accounts: readonly { id: string; authPresent: boolean }[];
  observations: readonly DurableQuotaObservation[];
  bindings: readonly AccountProjectBinding[];
  /** The account the launch named, if it named one. */
  requestedId?: string | null;
  /** Re-admit an automatic recovery target through capacity selection, retaining its identity. */
  requireCapacity?: boolean;
  /**
   * WHAT `requestedId` IS, and the reason the binding does not veto every one
   * of them (operator directive, 2026-09-10).
   *
   * - `fenced` (the default, and every pre-existing caller) — an id a caller
   *   FORWARDED: a pipeline stage's recorded `account`, a round's own account.
   *   Nobody exercised a control here, so the pool is still the fence and an id
   *   outside it is refused rather than quietly substituted.
   * - `explicit` — a DELIBERATE named choice made through a control: the launch
   *   draft's account picker, the rotate draft's, `spawn_agent`'s `accountId`.
   *   The binding is a default for what the Viewer picks BY ITSELF, never a veto
   *   on what a person asks for, so this choice is carried out and ATTRIBUTED
   *   (`outsidePool` on the answer) instead of refused. It is the same rule
   *   `explicitAccountChoice` already states for the two switch seams; the
   *   launch seams simply never reached it, and the orchestrator's rotate draft
   *   — which prefills the INCUMBENT's account — could not rotate a seat that
   *   was already running outside the pool.
   *
   * Capacity is consulted for an automatic recovery target with `requireCapacity`;
   * the paid-credit guard applies to every choice. Other named choices preserve
   * their historical admission; authentication is decided further in, by the engine's own health
   * pass; and an id nobody named still draws from the pool only.
   */
  requestedChoice?: "explicit" | "fenced";
  /** The engine's current routing choice, used only to order candidates. */
  preferredId?: string | null;
  excludedIds?: readonly string[];
  /** Accounts this launch has terminal evidence are temporarily unavailable. */
  unavailableIds?: readonly string[];
  /** Accounts the operator hid from work. Omitted reads the durable record. */
  inactiveIds?: readonly string[];
  /** Automatic seat replacement uses subscription capacity. Quota rotation also requires fresh usage below its threshold. */
  ranking?: AccountCapacityRanking;
  /**
   * Historical caller hint, retained for compatibility. Every unpinned launch
   * now ranks its permitted accounts by capacity and binding reset (#2018),
   * including projects with no binding. Named accounts retain their identity.
   */
  unbound?: "engine-default" | "capacity";
  /** The model this launch names, so capacity is judged on the window that
      model's own tier draws on (issues #1796, #1431). Unstated resolves to the
      engine's launch default, exactly as it always did. */
  model?: string | null;
  now?: number;
  /**
   * The operator's reserve does not refuse `requestedId`: the operator named
   * this account themselves (the launch draft's picker, a stage pin or runtime
   * switch they set), or the check is continuity for work already running on
   * it. Every other named account — an agent's stage pin or `accountId` — is
   * refused past the reserve, with the reason.
   */
  reserveExempt?: boolean;
  /** Reserve verdicts per account; omitted reads the installed reserves. */
  reserves?: ReadonlyMap<string, ReserveStatus>;
}

/** The reserve verdicts a selection answers to: Claude and Codex only. */
function reservesFor(input: Pick<ProjectAccountSelectionInput, "engine" | "accounts" | "observations" | "model" | "reserves" | "requestedId">, now: number): ReadonlyMap<string, ReserveStatus> {
  if (input.reserves) return input.reserves;
  if (input.engine !== "claude" && input.engine !== "codex") return new Map();
  const ids = [...new Set([...input.accounts.map(account => account.id), ...(input.requestedId?.trim() ? [input.requestedId.trim()] : [])])];
  return accountReserveStatuses(input.engine, ids, input.observations, now, input.model);
}

/** An automatic seat replacement assigns the account to a long-lived seat.
 * A fallback-only binding can serve ordinary work, but cannot take that seat.
 * Keep the launch pool (including workspace restrictions) even on replay. */
export function automaticSeatAccountIds(input: Pick<ProjectAccountSelectionInput,
  "project" | "engine" | "bindings" | "inactiveIds" | "excludedIds"> & { accounts: readonly { id: string }[] },
  inactive = selectionInactiveIds(input.engine, input.inactiveIds)): string[] {
  const { project, engine, bindings, accounts } = input;
  const bound = engine === "claude" || engine === "codex";
  const allowed = bound ? allowedAccountIdsForProject(project, engine, bindings) : null;
  const excluded = new Set(input.excludedIds);
  if (bound) for (const id of fallbackAccountIdsForProject(project, engine, bindings)) excluded.add(id);
  return (allowed ?? accounts.map(account => account.id)).filter(id => !inactive.has(id) && !excluded.has(id));
}

/**
 * The whole of #1279's selection rule, as a pure function.
 *
 * Three branches, and the middle one is why this exists:
 *
 * - **Unbound project** — every listed account is a candidate for the same
 *   reset-aware ranking as a bound pool.
 * - **Bound project, an account named** — allowed, or decided by
 *   `requestedChoice`: a FORWARDED id outside the pool is refused, an EXPLICIT
 *   choice outside it is carried out and reported as such. Neither is ever
 *   downgraded to a different account: nobody may quietly substitute an account
 *   a caller actually named.
 * - **Bound project, nothing named** — the candidates ARE the allowed set. Every
 *   one of them out of capacity reports `exhausted`; the idle account next door
 *   is not a candidate and is not consulted, which is the whole point.
 */
export function selectProjectAccount(input: ProjectAccountSelectionInput): ProjectAccountSelection {
  const requestedId = input.requestedId?.trim() || null;
  /* A hidden account takes no new work, whoever names it and however: the
     operator hid it so that nothing would ask it to sign in or run. */
  const inactive = selectionInactiveIds(input.engine, input.inactiveIds);
  const allowed = input.ranking ? automaticSeatAccountIds(input, inactive)
    : input.engine === "copilot" || input.engine === "antigravity" ? null : allowedAccountIdsForProject(input.project, input.engine, input.bindings);
  if (requestedId && inactive.has(requestedId)) return { kind: "inactive", accountId: requestedId, allowedAccountIds: allowed ?? [] };
  /* Turbo's paid-credit approval names accounts for this project only. */
  const guarded = (id: string) => {
    const block = accountCreditGuardBlock(input.engine, id, input.observations.find(item => item.accountId === id)?.limits);
    return block && !turboCreditExemptFor(input.project, id, input.now) ? block : null;
  };
  const requestedGuard = requestedId && guarded(requestedId);
  if (requestedGuard) return { kind: "exhausted", ...requestedGuard, allowedAccountIds: [requestedId!] };
  const now = input.now ?? Date.now();
  const reserves = reservesFor(input, now);
  /* A named account past the operator's reserve is refused with the reason,
     unless the operator named it. Running work never reaches here. */
  const requestedReserve = requestedId ? reserves.get(requestedId) : undefined;
  if (requestedId && requestedReserve?.blocks && !input.reserveExempt) {
    return reserveRefusal([requestedReserve], [requestedId]);
  }
  if (requestedId && allowed !== null && !allowed.includes(requestedId)) {
    /* A control someone exercised is a capability, not a request the record
       gets to veto, so it resolves. The crossing is NOT reported back through
       here: `attributeNamedAccountChoice` classifies it against the record at
       the moment the launch is admitted, and that is one classifier for every
       explicit seam — a second copy riding on this return value would be a
       second place for the two to disagree. */
    if (!input.ranking && input.requestedChoice === "explicit") return { kind: "available", accountId: requestedId };
    return { kind: "not_allowed", accountId: requestedId, allowedAccountIds: allowed };
  }
  if (requestedId && !input.requireCapacity) return { kind: "available", accountId: requestedId };
  const unavailable = new Set([...input.unavailableIds ?? [], ...inactive]);
  const permitted = allowed === null
    ? [...input.accounts]
    : input.accounts.filter((account) => allowed.includes(account.id));
  const candidates = permitted.filter((account) => !unavailable.has(account.id) && (!requestedId || account.id === requestedId));
  /* A preference outside the allowed set only orders candidates, so dropping it
     changes the order and never the set — the set is the fence. */
  const preferred = input.preferredId && inactive.has(input.preferredId) ? null
    : allowed === null || (input.preferredId && allowed.includes(input.preferredId))
      ? input.preferredId ?? null
      : null;
  const fallbackIds = new Set(input.ranking || input.engine === "copilot" || input.engine === "antigravity" ? []
    : fallbackAccountIdsForProject(input.project, input.engine, input.bindings));
  const paid = (id: string) => input.engine === "codex" && turboCreditExemptFor(input.project, id, input.now);
  /* The operator's reserve is a fence: an account past it leaves every step
     below, the least-used one included. */
  const reserved = new Map(candidates.flatMap(account => {
    const status = reserves.get(account.id);
    return status?.blocks && !(requestedId && input.reserveExempt) ? [[account.id, status] as const] : [];
  }));
  const open = candidates.filter(account => !reserved.has(account.id));
  /* Weekly ceilings govern Claude and Codex only. */
  const ceilinged = input.engine === "claude" || input.engine === "codex";
  const ceilingOf = (id: string) => effectiveCeiling(input.bindings, input.project, input.engine, id);
  /* Accounts over their ceiling leave the ordinary ranking. */
  const observationOf = (id: string) => input.observations.find(item => item.accountId === id);
  const over = new Set(!ceilinged ? [] : permitted
    .filter(account => !unavailable.has(account.id)
      && ceilingBreach(observationOf(account.id), ceilingOf(account.id), now, input.model))
    .map(account => account.id));
  /* A recovery target over its ceiling gives way while another is under; one
     the capacity rules already refuse keeps that answer, reset included. */
  /* Claude work returns to its own account only, so nothing gives way there. */
  if (input.engine !== "claude" && requestedId && over.has(requestedId)
    && accountQuotaVerdict([...input.observations], requestedId, now, input.model).capacity !== "exhausted"
    && permitted.some(account => account.id !== requestedId
    && !unavailable.has(account.id) && !over.has(account.id) && !reserves.get(account.id)?.blocks
    && ["available", "unknown"].includes(accountQuotaVerdict([...input.observations], account.id, now, input.model).capacity))) {
    return { kind: "unavailable", allowedAccountIds: allowed ?? permitted.map(account => account.id) };
  }
  const selected = selectHeadlessAccount(
    open.filter(account => !over.has(account.id)),
    [...input.observations],
    preferred,
    [...(input.excludedIds ?? [])],
    now,
    input.model,
    paid,
    input.ranking,
    requestedId ? undefined : fallbackIds,
    ceilinged ? ceilingOf : undefined,
  );
  if (selected.kind === "available") return selected;
  /* Every allowed account is over its ceiling or spent: ceilings are ignored
     and the least used one takes the work, so a launch never waits on them. */
  let outcome: HeadlessAccountSelection = selected;
  if (over.size) {
    const leastUsed = input.ranking ? null
      : selectLeastUsedAccount(open, [...input.observations], preferred, [...(input.excludedIds ?? [])], now, input.model, paid);
    if (leastUsed) return { kind: "available", accountId: leastUsed, ceilingsIgnored: true };
    /* Nothing is left to take: the refusal is today's, read without ceilings. */
    outcome = selectHeadlessAccount(open, [...input.observations], preferred, [...(input.excludedIds ?? [])], now, input.model, paid,
      input.ranking, requestedId ? undefined : fallbackIds);
    if (outcome.kind === "available") return input.ranking ? outcome : { ...outcome, ceilingsIgnored: true };
  }
  const consulted = requestedId ? [requestedId] : (allowed ?? permitted.map((account) => account.id)).filter((id) => !inactive.has(id));
  /* Only the reserve held the remaining accounts back: park with its reason. */
  if (reserved.size) return reserveRefusal([...reserved.values()], consulted, outcome.kind === "exhausted" ? outcome.resetsAt : null);
  return outcome.kind === "exhausted"
    ? { kind: "exhausted", resetsAt: outcome.resetsAt, allowedAccountIds: consulted }
    : { kind: "unavailable", allowedAccountIds: consulted };
}

/**
 * The other shape of the same question, for the automatic paths that do not
 * get to CHOOSE an account: an engine-wide migration, and the lazy reseat onto
 * the engine's active account, both arrive with a target already decided
 * somewhere else and ask whether one particular piece of work may follow it.
 *
 * `selectProjectAccount` answers "which account may this work use"; this
 * answers "may this work use THAT one" — and both answer the second half,
 * capacity, from the same observations through the same classifier, so no
 * caller can end up with a different definition of having room. Being in the
 * pool is not the same as having capacity, and an automatic move onto a
 * confirmed-exhausted account is the second one failing while the first holds.
 *
 * Never substituted: the caller's whole operation is defined by that target, so
 * a target the project forbids or that has no room PARKS this work and leaves
 * everything else about the operation alone.
 */
export interface AutomaticAccountTargetInput {
  project: string | null;
  engine: BindingEngine;
  /** The account the machine already settled on, for everything at once. */
  targetId: string;
  observations: readonly DurableQuotaObservation[];
  bindings: readonly AccountProjectBinding[];
  /** The model this launch names, so capacity is judged on the window that
      model's own tier draws on (issues #1796, #1431). Unstated resolves to the
      engine's launch default, exactly as it always did. */
  model?: string | null;
  now?: number;
  /** Accounts the operator hid from work. Omitted reads the durable record. */
  inactiveIds?: readonly string[];
  /** Reserve verdicts per account; omitted reads the installed reserves. */
  reserves?: ReadonlyMap<string, ReserveStatus>;
}

export function admitAutomaticAccountTarget(input: AutomaticAccountTargetInput): ProjectAccountSelection {
  const allowed = allowedAccountIdsForProject(input.project, input.engine, input.bindings);
  const targetId = input.targetId.trim();
  if (selectionInactiveIds(input.engine, input.inactiveIds).has(targetId)) return { kind: "inactive", accountId: targetId, allowedAccountIds: allowed ?? [] };
  const blocked = accountCreditGuardBlock(input.engine, targetId, input.observations.find(item => item.accountId === targetId)?.limits);
  const guarded = blocked && !turboCreditExemptFor(input.project, targetId, input.now) ? blocked : null;
  if (guarded) return { kind: "exhausted", ...guarded, allowedAccountIds: allowed ?? [targetId] };
  /* An automatic move onto an account past the operator's reserve parks this
     work with the reason, bound project or not. */
  const now = input.now ?? Date.now();
  // The target and its alternatives must use the same reserve snapshot.
  const reserves = input.reserves ?? accountReserveStatuses(input.engine,
    [...new Set([targetId, ...allowed ?? []])], input.observations, now, input.model);
  const targetReserve = reserves.get(targetId);
  if (targetReserve?.blocks) return reserveRefusal([targetReserve], allowed ?? [targetId]);
  if (allowed === null) {
    /* An unbound migration already names its target. Preserve its historical
       admission; the reset-aware ranking applies when choosing a new account. */
    return { kind: "available", accountId: targetId };
  }
  if (!allowed.includes(targetId)) {
    return { kind: "not_allowed", accountId: targetId, allowedAccountIds: allowed };
  }
  /* A target over its weekly ceiling parks only while another allowed account
     is under its own; when all are over, the move goes ahead as capacity says. */
  const ceilingOf = (id: string) => effectiveCeiling(input.bindings, input.project, input.engine, id);
  const overCeiling = (id: string) => ceilingBreach(input.observations.find(item => item.accountId === id), ceilingOf(id), now, input.model);
  if (overCeiling(targetId) && allowed.some(id => id !== targetId && !reserves.get(id)?.blocks && !overCeiling(id)
    && ["available", "unknown"].includes(accountQuotaVerdict([...input.observations], id, now, input.model).capacity))) {
    return { kind: "unavailable", allowedAccountIds: allowed };
  }
  const fallbackIds = fallbackAccountIdsForProject(input.project, input.engine, input.bindings);
  if (fallbackIds.includes(targetId)) {
    const primary = selectProjectAccount({ ...input, now, reserves,
      accounts: allowed.filter(id => !fallbackIds.includes(id)).map(id => ({ id, authPresent: true })) });
    if (primary.kind === "available") return { kind: "unavailable", allowedAccountIds: allowed };
  }
  const selected = selectHeadlessAccount(
    /* `authPresent` is asserted rather than read from a catalog on purpose:
       this seam judges CAPACITY, and the observation itself reports a signed
       out account as unavailable. Whether the target's home exists at all is
       the migration's own question and it answers it where it resolves the
       account, not here. */
    [{ id: targetId, authPresent: true }],
    [...input.observations],
    targetId,
    [],
    input.now,
    input.model,
    id => input.engine === "codex" && turboCreditExemptFor(input.project, id, input.now),
  );
  if (selected.kind === "available") return { kind: "available", accountId: targetId };
  return selected.kind === "exhausted"
    ? { kind: "exhausted", resetsAt: selected.resetsAt, allowedAccountIds: allowed }
    : { kind: "unavailable", allowedAccountIds: allowed };
}

/**
 * Whether work stays on the account it runs on when the engine's routing
 * points elsewhere. The launch picked this account by room, and routing only
 * broke a tie there, so a later send that moves it onto the routed account
 * undoes the placement for no reason and pays for a migration.
 *
 * Launches of an unbound project are placed by the same ranking over every
 * listed account, so the answer is the same with a binding and without one.
 * An account the pool dropped or the operator hid never holds the work.
 *
 * Codex work stays while its account has room; one that is signed out or
 * confirmed full lets the move go ahead.
 *
 * Claude work stays even when its account runs out of room or its login fails:
 * the operator decides where it goes (decision of 2026-12-19). Their own
 * engine-wide switch is read by the caller and still moves it.
 */
export function placedAccountHolds(input: Omit<AutomaticAccountTargetInput, "targetId"> & { accountId: string }): boolean {
  if (input.engine === "claude") {
    const allowed = allowedAccountIdsForProject(input.project, input.engine, input.bindings);
    return (allowed === null || allowed.includes(input.accountId))
      && !selectionInactiveIds(input.engine, input.inactiveIds).has(input.accountId);
  }
  /* Placement is continuity for work already running there, so the operator's
     reserve (which fences new launches only) does not move it. */
  return selectProjectAccount({ ...input, accounts: [{ id: input.accountId, authPresent: true }],
    requestedId: input.accountId, requireCapacity: true, reserveExempt: true }).kind === "available";
}

/** One account over its weekly ceiling, as the views show it. */
export interface OverCeilingAccount extends CeilingBreach { accountId: string }

/**
 * The ceiling facts of one project and engine for the panel and the MCP
 * answers: each permitted account's effective ceiling, the ones over it on
 * their latest reading, and whether the pick ignores ceilings because all are.
 */
export function projectCeilingView(input: {
  project: string | null;
  engine: BindingEngine;
  accounts: readonly { id: string; authPresent: boolean }[];
  observations: readonly DurableQuotaObservation[];
  bindings: readonly AccountProjectBinding[];
  model?: string | null;
  now?: number;
  ceilingsIgnored: boolean;
}): { ceilings: Record<string, number>; overCeiling: OverCeilingAccount[]; ceilingsIgnored: boolean } {
  const allowed = allowedAccountIdsForProject(input.project, input.engine, input.bindings);
  const now = input.now ?? Date.now();
  const permitted = allowed === null ? [...input.accounts] : input.accounts.filter(account => allowed.includes(account.id));
  const ceilings: Record<string, number> = {};
  const overCeiling: OverCeilingAccount[] = [];
  for (const account of permitted) {
    const ceiling = effectiveCeiling(input.bindings, input.project, input.engine, account.id);
    ceilings[account.id] = ceiling;
    const breach = ceilingBreach(input.observations.find(item => item.accountId === account.id), ceiling, now, input.model);
    if (breach) overCeiling.push({ accountId: account.id, ...breach });
  }
  return { ceilings, overCeiling, ceilingsIgnored: input.ceilingsIgnored };
}
