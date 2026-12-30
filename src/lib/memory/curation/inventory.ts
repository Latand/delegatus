import { yieldToRuntime } from "@/lib/cooperative";
import { waitForStateLock } from "@/lib/state/lockWait";
import { canonicalProject, projectAliasSnapshot } from "@/lib/projects/aliases";
import { StateSnapshotChangedError } from "@/lib/state/sqliteStateStore";
import { legacyDecisionPairs, pendingCorrection, scopeChars } from "../roleConsolidate";
import { scopeBound, scopeProject } from "../roleScopes";
import { canonicalScope, curationRevisions, joinMovedScopes, roleMemoryCollection, view } from "../roleStore";
import type { RoleMemoryRule } from "../roleTypes";
import { scopeInventory } from "../roleViewSource";
import { roleMemoryEnabled } from "../settings";
import { isLegatusScope } from "./decisionEvidence";
import { completedScopeReads, type CuratorPass } from "./store";

/** How long one slice holds the serving loop before other work runs. */
const SLICE_MS = 12;

/** Only these need history: a correction the curator already reviewed waits
 * again when its scope records a later edit by an agent. */
const askHistory = (rule: RoleMemoryRule) => !!rule.operatorCorrection && !!rule.curatedAt && !(rule.state === "active" && pendingCorrection(rule));

function waitingCorrections(held: NonNullable<ReturnType<typeof scopeInventory>>, now: number): number {
  const corrections = [...held.active.filter(rule => rule.operatorCorrection), ...held.corrections];
  if (!corrections.some(askHistory)) return corrections.length;
  const byId = new Map([...held.active, ...held.corrections].map(rule => [rule.id, rule]));
  // An edge written before merges recorded their correction is judged by the
  // rule that was merged away.
  for (const change of held.history) for (const merge of change.merged) {
    if (merge.operatorCorrection !== undefined || byId.has(merge.from) || !byId.has(merge.into)) continue;
    const source = roleMemoryCollection()?.get(`r:${merge.from}`);
    if (source?.kind === "rule") byId.set(source.id, source);
  }
  const revisions = curationRevisions(held.history, byId);
  return corrections.filter(rule => {
    if (!askHistory(rule)) return true;
    const review = revisions.curatorByRule.get(rule.id);
    return view(rule, now, byId, 0, revisions.agent.get(rule.id), Math.max(revisions.curator, review?.revision ?? 0), review?.order).awaitingCuration;
  }).length;
}

export type InventoryRow = { scope: string; corrections: number; revision: number; chars: number; bound: number; active: number; unlayered: number; left: number; committed?: true };

/** The scope list a pass opens with. Every scope is read whole within one
 * slice, so a write to one scope never restarts the others; the scoped reads
 * and the apply that follow carry their own revisions. */
export async function readInventory(pass: CuratorPass, now: number, signal?: AbortSignal) {
  await waitForStateLock("memory.curation-scope-succession", joinMovedScopes, { signal });
  const aliases = JSON.stringify(projectAliasSnapshot().aliases);
  const project = canonicalProject(pass.project);
  const reviewed = completedScopeReads(project);
  const rows: (InventoryRow & { reviewable: boolean; last: string })[] = [];
  let started = performance.now();
  for (const scope of new Set(pass.scopes.map(canonicalScope))) {
    if (performance.now() - started >= SLICE_MS) { await yieldToRuntime(signal); started = performance.now(); }
    signal?.throwIfAborted();
    const held = scopeInventory(scope, askHistory);
    const revision = held?.revision ?? 0, mark = held?.curationCheckpoint;
    const owner = scopeProject(scope);
    // Another project's scope is here for its archives or as decision
    // evidence. Its own project's pass answers for its corrections.
    const own = owner === null || owner === project || isLegatusScope(scope);
    const corrections = held && own ? waitingCorrections(held, now) : 0;
    const committed = held !== null && (mark?.pass === pass.id && mark.revision === revision
      && mark.revision > (pass.evidence?.editing?.[scope] ?? -1) || pass.checkpoint?.[scope] === revision && pass.evidence?.editing?.[scope] === undefined);
    const read = reviewed[scope];
    const last = read?.revision === revision && read.at > (mark?.at ?? "") ? read.at : mark?.at ?? "";
    rows.push({ scope, corrections, revision, chars: scopeChars(held?.active ?? []), bound: scopeBound(scope), unlayered: held?.active.filter(rule => !rule.layer).length ?? 0,
      active: held?.active.length ?? 0, left: held?.left ?? 0, ...(committed ? { committed: true as const } : {}),
      reviewable: !committed && !!(held?.active.length || corrections || own && held?.budget), last });
  }
  if (JSON.stringify(projectAliasSnapshot().aliases) !== aliases) throw new StateSnapshotChangedError();
  const reviewScopes = rows.filter(row => row.reviewable)
    .sort((a, b) => Number(b.corrections > 0) - Number(a.corrections > 0)
      || Number(b.chars > b.bound) - Number(a.chars > a.bound) || a.last.localeCompare(b.last))
    .slice(0, 4).map(row => row.scope);
  const scopes: InventoryRow[] = rows.map(({ reviewable, last, ...row }) => { void reviewable; void last; return row; })
    .sort((a, b) => Number(b.corrections > 0) - Number(a.corrections > 0));
  return { pass: pass.id, reviewScopes, ...(pass.resumedFrom ? { resumedFrom: pass.resumedFrom } : {}),
    ...(pass.decisionRecoveryCopies?.length ? { decisionRecoveryCopies: pass.decisionRecoveryCopies,
      decisionRecoveryPairs: legacyDecisionPairs.filter(pair => pass.decisionRecoveryCopies!.includes(pair.copy)) } : {}),
    ...(pass.budgetSweepCandidates ? { budgetSweep: Object.entries(pass.budgetSweepCandidates).map(([scope, ids]) => ({ scope, candidates: ids.length })) } : {}),
    ...(roleMemoryEnabled() && pass.decisionEvidence?.length ? { decisions: { scope: "decisions", count: pass.decisionEvidence.length } } : {}),
    ...(pass.importBatch ? { import: { candidates: pass.importBatch.candidates.length, scope: "imports" } } : {}), scopes };
}
