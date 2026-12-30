import { MeasuredCache } from "@/lib/cacheTelemetry";
import { PrivacyWorkError, privacyFailureOf } from "./privacyFailure";
import { projectStoreSignature } from "@/lib/projects/persistence";
import crypto from "node:crypto";
import { performanceSpans } from "@/lib/performanceSpans";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import fs from "node:fs";
import path from "node:path";

import { statePath } from "@/lib/configDir";
import { staticSensitiveClasses } from "@/lib/privacy/staticDetectors";
import { canonicalProject, projectAliasKeys, projectAliasSnapshot } from "@/lib/projects/aliases";
import { databaseFileIdentity } from "@/lib/state/currentDatabase";
import { waitForStateLock } from "@/lib/state/lockWait";
import { effectiveCurationSetting, readSeatTickSettings, seatTickSettingsPath } from "@/lib/monitor/seatTickSettings";
import { initializeStateCollections, SqliteStateCollection, stateCollectionsInitialized, stateDatabaseSignature, StateSnapshotChangedError } from "@/lib/state/sqliteStateStore";

import { appendRule as appendWithPolicy, archivedRule, isPrinciple, isRuleParent, lessonPatternSource, retainRules as retainWithPolicy, leavingOrder, mergedDecisionProvenance, withDecisionAncestry, operatorAccepted, legacyAcceptedRules, pendingCorrection, sameRule, scopeChars,
  closestRules, coveredThrough, coversReach, duplicateRule, withoutConflict, mergeSurvivor, operatorHeld, operatorWordDate, ruleExpired, rulesInForce, wordDate } from "./roleConsolidate";
import { roleMemoryEnabled, roleMemoryRollout, roleMemorySelectorEnabled, swarmRulesEnabled } from "./settings";
import { swarmRulesForRole, swarmScope, SWARM_ROLE_IDS, SWARM_ROLE_BOUND, publicSwarmTextMatcher } from "./swarmPack";
import { engineMemoryOff } from "./source";
import { curationRevision, curationView, machinePassAuthority, passIsLive } from "./curation/store";
import { decisionWordDate, holdsMergedProjectForm, recoverDecisionAncestry, activeProfileBasis, privacyRuleRevision, profileScopeKeys, projectViewRows, projectViewRowsCooperatively, projectViewUnaffectedByChanges, roleScopeKeys, roleViewVersion, rowsWithScopeHistory, scopeRowForRewrite, hasCuratorRewrite, revertedCuratorRewrites } from "./roleViewSource";
import { crossProjectRoleScope, isCrossProjectRoleScope, MACHINE_SCOPE, scopeBound, scopeKind, scopeProject, scopeRole } from "./roleScopes";
import type { ProfileRulesView } from "./profile";
import { keepHistory, scopeRowWithEntry } from "./roleHistoryRows";
import { renderLearnedRulesSelection } from "./roleRender";
import { closestReadableRuleIds } from "./ruleIds";
import { buildLessonIndex, lessonPatternsIn, type LessonIndex } from "./lessonMatcher";
import { orderForLaunch, ruleSignals } from "./ruleSignals";
import { recentRuleFeedback, launchRuleRows, roleRowsWithPrefix, scopeMembershipRows, storedRuleTexts, retainedRuleWording, ruleWordingHash } from "./roleViewSource";
import { deliveredAttemptRules } from "./deliveryLedger";
import {
  MAX_LESSONS_PER_ATTEMPT, ROLE_MEMORY_HISTORY_LIMIT,
  type LessonInput, type LessonRequestRow, type RoleMemoryProjectView, type RoleMemoryRow,
  type RoleMemoryRule, type RoleMemoryScopeRow, type RuleSource, type StageRuleSource, type SeatRuleSource, type OperatorRuleSource, type RuleView, type ScopeView, type StageLessonView,
  type ClosestRule, type ReplaceInput, type RewriteInput, type RuleRevision, type RuleRevisionView, type OperatorQuote, type DecisionProvenanceView, type RulePrivacyHint, type ProblemInput,
} from "./roleTypes";

/* One collection in state.sqlite, so role memory inherits the state store's
   transactions, integrity checks and backups and adds no file. Rows: a rule
   (`r:`), a scope with its active list and history (`s:`) and a stage
   attempt's lesson request (`q:`). Every lesson is a record of its own; the
   bound is on a scope's list of them, never one text. Rule rows are never
   deleted: a rule the operator removes is archived and can be put back.

   A project's key can move (an origin added, a verified rename; see
   src/lib/projects/succession.ts). A rule keeps the scope it was written
   under, and every read resolves that scope through the project's aliases;
   a scope row left under a moved key is joined into the current one on the
   next operator view or write, using append retention; engine starts resolve the
   same aliases without writing. */

/** Resolve evidence only for an emergency overflow, using the same task lineage
 * and application marks exposed to the curator. Whether a pass can run is
 * decided per scope, across every project whose pass would read it. */
function retentionPolicy(project: string, scopes: readonly string[]) {
  // Admission reaches host policy, which imports memory during initialization.
  // Resolve it only when a writer runs, after that module graph has settled.
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- synchronous writers must defer this cycle
  const { curationAvailableForScope } = require("./curation/admission") as typeof import("./curation/admission");
  // Settings may initialize their collection: read them before the memory write.
  const available = new Map([...new Set(scopes)].map(scope => [scope, curationAvailableForScope(scope, canonicalProject(project))]));
  const evidence = (active: readonly RoleMemoryRule[], pending?: LessonRequestRow | null) => {
    // Task lineage follows the merges recorded over each scope's whole history.
    const stored = rowsWithScopeHistory(roleMemoryCollection()?.snapshot() ?? []);
    // The current answer's validated application marks are not committed yet.
    const all = pending ? stored.map(row => row.kind === "request" && key(row) === key(pending) ? pending : row) : stored;
    const byId = new Map(all.flatMap(row => row.kind === "rule" ? [[row.id, row] as const] : []));
    // Succession can combine duplicate task lineages in this write. Its
    // transaction is not yet visible to the snapshot reader.
    for (const rule of active) byId.set(rule.id, rule);
    const tasks = taskCounter(all, byId);
    return new Map(active.map(rule => {
      const applications = all.flatMap(row => row.kind === "request" && row.applied?.includes(rule.id) ? [row.at] : []);
      return [rule.id, { tasks: tasks(rule.id), applied: applications.length, lastAppliedAt: applications.sort().at(-1) }];
    }));
  };
  return {
    evidence,
    forScope: (scope: string) => ({
      get canCurate() { return available.get(scope) === true && !passIsLive(machinePassAuthority()); },
      evidence,
      holders: () => (roleMemoryCollection()?.snapshot() ?? []).filter((row): row is RoleMemoryRule => row.kind === "rule" && row.state === "active" && !row.versionOf
        && !!(row.covers || row.holdsOver) && canonicalScope(row.scope) !== scope),
    }),
  };
}
const COLLECTION = "role_memory";
export { ROLE_MEMORY_HISTORY_LIMIT };

const requestKey = (pipelineId: string, stageId: string, attempt: number) => `q:${pipelineId}:${stageId}:${attempt}`;
function key(row: RoleMemoryRow): string {
  switch (row.kind) {
    case "rule": return `r:${row.id}`;
    case "scope": return `s:${row.scope}`;
    case "request": return requestKey(row.pipelineId, row.stageId, row.attempt);
  }
}
function decode(value: unknown): RoleMemoryRow | null {
  if (!value || typeof value !== "object") return null;
  const row = value as RoleMemoryRow;
  return row.kind === "rule" && typeof row.id === "string" && typeof row.rule === "string"
    || row.kind === "scope" && typeof row.scope === "string" && Array.isArray(row.active)
    || row.kind === "request" && typeof row.pipelineId === "string" && Array.isArray(row.ruleIds) ? row : null;
}
const seed = { collection: COLLECTION, schemaVersion: 1, migrationId: "role-memory-v1", key, loadRecords: (): RoleMemoryRow[] => [] };
// One handle per database across compiled route bundles: each bundle's own
// map held a connection and, after any whole read, its own decoded copy.
const cache = ((globalThis as typeof globalThis & { __llvRoleMemoryCollections?: Map<string, SqliteStateCollection<RoleMemoryRow>> })
  .__llvRoleMemoryCollections ??= new Map());
export function roleMemoryCollection(create = false): SqliteStateCollection<RoleMemoryRow> | null {
  const file = statePath("state.sqlite");
  const held = cache.get(file);
  if (held) return held;
  if (!create && !stateCollectionsInitialized(file, [seed])) return null;
  if (create) initializeStateCollections(file, [seed]);
  const opened = new SqliteStateCollection<RoleMemoryRow>(file, { collection: COLLECTION, schemaVersion: 1, busyMessage: "role memory busy", key, decode, clone: structuredClone, strictDecode: true });
  cache.set(file, opened);
  return opened;
}
function rule(id: string): RoleMemoryRule | null {
  const row = roleMemoryCollection()?.get(`r:${id}`);
  return row?.kind === "rule" ? row : null;
}
function scopeRow(scope: string): RoleMemoryScopeRow | null {
  const row = roleMemoryCollection()?.get(`s:${scope}`);
  return row?.kind === "scope" ? row : null;
}

export function roleScope(project: string, roleId: string): string {
  return `role:${canonicalProject(project)}:${roleId}`;
}

export function projectScope(project: string): string {
  return `project:${canonicalProject(project)}`;
}

/** A stored scope as it reads today, under its project's current key. */
export function canonicalScope(scope: string): string {
  const kind = scopeKind(scope);
  if (kind === "machine" || kind === "swarm" || isCrossProjectRoleScope(scope)) return scope;
  return kind === "role" ? roleScope(scopeProject(scope)!, scopeRole(scope)!) : projectScope(scopeProject(scope)!);
}

/** canonicalScope for many rows at once, resolving each distinct scope once. */
function scopeResolver(): (scope: string) => string {
  const seen = new Map<string, string>();
  return (scope) => {
    let resolved = seen.get(scope);
    if (resolved === undefined) seen.set(scope, resolved = canonicalScope(scope));
    return resolved;
  };
}

/** Local scopes plus the receiving role's public swarm scope, in render order. */
export function readableScopes(project: string, roleId: string | null): string[] {
  return [...(roleId ? [roleScope(project, roleId), crossProjectRoleScope(roleId), ...(swarmRulesEnabled() && SWARM_ROLE_IDS.some(role => role === roleId) ? [swarmScope(roleId)] : [])] : []), projectScope(project), MACHINE_SCOPE];
}

export class RoleMemoryRefusal extends Error {
  constructor(readonly code: string, message: string, options?: ErrorOptions) { super(message, options); }
}

/** Pause new exceptions without dropping or promoting existing ones. */
export function requireTemporaryWrites() {
  if (roleMemoryRollout().blockTemporary) {
    throw new RoleMemoryRefusal("TEMPORARY_RULES_PAUSED", "Temporary rules are paused. Leave the standing rule in force. Do not save a temporary instruction as permanent.");
  }
}

export function checkTemporaryRevision(next: RoleMemoryRule, prior?: RoleMemoryRule) {
  if (next.state === "active" && next.expiresAt && (prior?.state !== "active" || prior.expiresAt !== next.expiresAt
    || prior.scope !== next.scope || prior.rule !== next.rule || JSON.stringify(prior.covers) !== JSON.stringify(next.covers))) {
    requireTemporaryWrites();
  }
}

export const ROLE_MEMORY_CHANGED_MESSAGE = "Role-memory privacy changed; retrying before dispatch";
export const ROLE_MEMORY_PREPARATION_MESSAGE = "Role-memory privacy preparation exhausted; retrying before dispatch";
export const isRoleMemoryDeferralReason = (reason: string | null | undefined): boolean =>
  reason === ROLE_MEMORY_CHANGED_MESSAGE || reason === ROLE_MEMORY_PREPARATION_MESSAGE;

/** Opaque token carried with a staged first message to its final dispatcher. */
export function roleMemoryRevisionToken(): string {
  return crypto.createHash("sha256").update(storedLessonRevision()).digest("hex");
}

/** Joins every scope row stored under a project key that has since moved
    into the project's current key, in one transaction: the active rules of
    both in the order they were written, a word-for-word repeat merged into
    the earlier rule, with the same curation order and bound as every writer. Both histories stay, with one entry that records the join. */
export function joinMovedScopes(now = new Date().toISOString(), scopeKeys: () => string[] = roleScopeKeys): void {
  const held = roleMemoryCollection();
  if (!held) return;
  const resolve = scopeResolver();
  const moved = scopeKeys().filter(scope => resolve(scope) !== scope);
  if (!moved.length) return;
  const policies = new Map(moved.map(scope => {
    const into = resolve(scope);
    return [scope, retentionPolicy(scopeProject(into) ?? "*", [into]).forScope(into)] as const;
  }));
  held.boundedPatch(4096, (tx) => {
    const rulesOf = (ids: readonly string[]) => ids.flatMap((id) => { const row = readRuleForWrite(tx, id); return row ? [row] : []; });
    for (const from of moved) {
      const moving = tx.get(`s:${from}`);
      if (moving?.kind !== "scope") continue;
      // The join rewrites both histories as one, so each scope is taken with
      // every entry in its row. The joined scope is stored that way; the
      // history rows either side had are left unnamed for the drain.
      const source = scopeRowForRewrite(moving, now);
      const into = resolve(from);
      const target = tx.get(`s:${into}`);
      const current: RoleMemoryScopeRow = target?.kind === "scope" ? scopeRowForRewrite(target, now) : { kind: "scope", scope: into, revision: 0, active: [], history: [] };
      const joined: RoleMemoryRule[] = [];
      const merged: { from: string; into: string }[] = [];
      const candidates = [...rulesOf(current.active), ...rulesOf(source.active)];
      const uncurated = candidates.filter(rule => !rule.curatedAt && !rule.keptByOperatorAt).sort((a, b) => a.changedAt.localeCompare(b.changedAt));
      for (const rule of [...uncurated, ...candidates.filter(rule => rule.curatedAt || rule.keptByOperatorAt)]) {
        const earlier = joined.find((kept) => duplicateRule(kept, rule));
        if (!earlier) { joined.push(rule); continue; }
        // A duplicate carries the strongest retention decision across a rename,
        // and an unreviewed correction on either side stays unreviewed.
        const provenance = mergedDecisionProvenance(earlier, [rule]);
        const lineage = [...new Set([...(earlier.mergedFrom ?? []), rule.id])];
        if (rule.curatedAt || rule.keptByOperatorAt || rule.operatorCorrection) {
          const kept = { ...earlier, ...provenance, mergedFrom: lineage, ...(rule.operatorCorrection ? { operatorCorrection: true as const } : {}), curatedAt: rule.curatedAt ?? earlier.curatedAt, keptByOperatorAt: rule.keptByOperatorAt ?? earlier.keptByOperatorAt,
            ...(pendingCorrection(rule) || pendingCorrection(earlier) ? { changedAt: now, correctionAt: now } : {}) };
          joined.splice(joined.indexOf(earlier), 1);
          joined.push(kept);
          tx.put(kept);
        } else {
          const kept = { ...earlier, ...provenance, mergedFrom: lineage };
          joined[joined.indexOf(earlier)] = kept;
          tx.put(kept);
        }
        tx.put({ ...rule, state: "merged", reason: "duplicate", mergedInto: earlier.id, mergedAt: now, changedAt: now });
        merged.push({ from: rule.id, into: earlier.id });
      }
      const retained = retainWithPolicy(joined, now, new Set(joined.length ? [joined.reduce((latest, rule) => rule.changedAt > latest.changedAt ? rule : latest).id] : []), scopeBound(into), policies.get(from), id => tx.get(`r:${id}`));
      for (const changed of retained.changed) tx.put(changed);
      const archived = retained.archived;
      const revision = Math.max(current.revision, source.revision) + 1;
      const revisionScope = `succession:${from}:${into}:${revision}`;
      const sourceHistory = source.history.map(entry => ({ ...entry, revisionScope: entry.revisionScope ?? source.scope }));
      const currentHistory = current.history.map(entry => ({ ...entry, revisionScope: entry.revisionScope ?? current.scope }));
      tx.put({ ...current, ...(current.fourScopeTarget || source.fourScopeTarget ? { fourScopeTarget: current.fourScopeTarget ?? source.fourScopeTarget } : {}), revision, active: retained.active.map((rule) => rule.id),
        // The removed scope's released rows stay recorded on the scope that holds its entries.
        ...(current.historyDropped || source.historyDropped ? { historyDropped: [...(current.historyDropped ?? []), ...(source.historyDropped ?? [])] } : {}),
        revisionScope, history: keepHistory([...sourceHistory, ...currentHistory, { revision, revisionScope, at: now, by: "succession" as const, added: source.active, merged, archived }]) });
      tx.delete(`s:${from}`);
    }
  });
}

/** A rule id no stored rule holds: drawn again on a collision, never overwriting a lesson. */
export function newRuleId(tx: { get(key: string): RoleMemoryRow | null; reservedIds?: ReadonlySet<string> }): string {
  for (let draw = 0; draw < 16; draw += 1) {
    const id = `r_${crypto.randomBytes(8).toString("hex")}`;
    if (!tx.reservedIds?.has(id) && !tx.get(`r:${id}`)) return id;
  }
  throw new RoleMemoryRefusal("RULE_ID_UNAVAILABLE", "no free rule id was drawn; leave the lesson again");
}

export function activeRules(scope: string): RoleMemoryRule[] {
  return (scopeRow(scope)?.active ?? []).flatMap((id) => { const found = rule(id); return found ? [found] : []; });
}

/** An active rule as a start delivers it: the date of its original word and
    the operator decisions it carries, resolved from the rules it came from. */
function deliveredRule(row: RoleMemoryRule): RoleMemoryRule {
  const found = recoverDecisionAncestry(row);
  return { ...found, wordAt: wordDate(found, rule, decisionWordDate) };
}

/** The block a new stage of this role and project starts with. */
export function learnedRulesSnapshot(project: string, roleId: string | null, maxBytes = Infinity, reader?: "operator", roleOnly = false, now = new Date().toISOString()) {
  // A process start resolves aliases in its snapshot; it never joins or migrates state.
  // A moved project's predecessors still own scope rows until a writer joins
  // them. Enumerate those keys from aliases, never from foreign scope rows.
  const wanted = roleOnly
    ? (roleId ? [roleScope(project, roleId), crossProjectRoleScope(roleId)] : [])
    : readableScopes(project, roleId);
  const projects = projectAliasKeys(project);
  const stored = scopeMembershipRows(wanted.flatMap(scope => scopeProject(scope) === null ? [scope]
    : projects.map(key => scopeKind(scope) === "role" ? `role:${key}:${scopeRole(scope)}` : `project:${key}`)));
  const byId = launchRuleRows(stored.flatMap(row => row.active));
  const resolve = scopeResolver();
  const activeByScope = new Map(wanted.map(scope => [scope, stored.flatMap(row => resolve(row.scope) === scope ? row.active : [])
    .flatMap(id => { const found = byId.get(id); return found?.state === "active" && !found.versionOf && resolve(found.scope) === scope ? [found] : []; })]));
  // An exception stands in for its standing rule at whatever level each is read.
  const inForce = new Set(rulesInForce([...activeByScope.values()].flat(), now, rule).map(row => row.id));
  // This projection only changes order within a readable scope. Excluded
  // rules never become candidates through a learned connection.
  const feedback = !reader && !roleOnly && inForce.size ? recentRuleFeedback(project) : [];
  const scopes = wanted.map(scope => {
    if (scopeKind(scope) === "swarm") return { scope, revisions: [], rules: swarmRulesForRole(roleId!) };
    const active = activeByScope.get(scope)!.filter(row => inForce.has(row.id)).map(deliveredRule);
    // Two aliased rows can exceed one scope's bound before an owner joins them.
    // Preserve the active set until a writer or curator records a disposition.
    const revisions = stored.flatMap(row => resolve(row.scope) === scope
      ? [{ scope: row.scope, revision: row.revision, revisionScope: row.revisionScope ?? row.scope }] : []);
    const ordered = leavingOrder(active).reverse();
    return { scope, revisions, rules: orderForLaunch(ordered, ruleSignals(ordered, feedback)) };
  });
  const rendered = renderLearnedRulesSelection(scopes, maxBytes, { ...(reader ? { reader } : {}), engineMemoryOff: engineMemoryOff() });
  const rules = rendered.rules.map(rule => ({ id: rule.id, hash: crypto.createHash("sha256").update(rule.rule).digest("hex") }));
  const indices = new Map(scopes.map(({ scope }, index) => [scope, index]));
  return { block: rendered.block, scopes: scopes.map(({ scope, revisions }) => ({ scope, revisions })), rules,
    entries: rendered.rules.map((rule, i) => [indices.get(resolve(rule.scope)) ?? -1, rule.id, rules[i].hash] as [number, string, string]),
    candidates: scopes.map(({ scope, rules }) => ({ scope, rules })) };
}

export function learnedRulesBlock(project: string, roleId: string | null, maxBytes = Infinity): string {
  return learnedRulesSnapshot(project, roleId, maxBytes).block;
}

export function lessonRequest(pipelineId: string, stageId: string, attempt: number): LessonRequestRow | null {
  const row = roleMemoryCollection()?.get(requestKey(pipelineId, stageId, attempt));
  return row?.kind === "request" ? row : null;
}

/** Records that this attempt was asked for a lesson; false when it already was. */
export function recordLessonRequest(input: Omit<LessonRequestRow, "kind" | "ruleIds" | "none">): boolean {
  return roleMemoryCollection(true)!.boundedPatch(2, (tx) => {
    if (tx.get(requestKey(input.pipelineId, input.stageId, input.attempt))) return false;
    tx.put({ kind: "request", ...input, project: canonicalProject(input.project), ruleIds: [], none: null });
    return true;
  });
}

export function rulePrivacyHints(text: string): RulePrivacyHint[] {
  const normalized = text.normalize("NFKC");
  const hints: RulePrivacyHint[] = [...staticSensitiveClasses(normalized)];
  const email = new RegExp([String.raw`\b[A-Z0-9._%+-]+`, String.raw`[A-Z0-9.-]+\.[A-Z]{2,}\b`].join("@"), "i");
  if (email.test(normalized)) hints.push("email_address");
  return hints.sort();
}

export interface LeftLesson {
  action: "lesson" | "rewrite";
  id: string;
  scope: string;
  state: RoleMemoryRule["state"];
  mergedInto?: string;
  scopeChars: number;
  archived: string[];
  hints: RulePrivacyHint[];
  version?: string;
  /** The older rule this one replaced: archived, linked and restorable. */
  replaced?: string;
  /** The standing rule this one covers until `expiresAt`. */
  covers?: string;
  expiresAt?: string;
  /** The closest rules in force at the same scope, for the writer to compare. */
  closest?: ClosestRule[];
  /** Only for the private acknowledgment of a verified project amendment. */
  operatorReply?: { instruction: string; before: string; after: string; quote: string; until?: string };
}

type RuleTransaction = { get(key: string): RoleMemoryRow | null; put(row: RoleMemoryRow): void };

function readRuleForWrite(tx: RuleTransaction, id: string) {
  const row = tx.get(`r:${id}`);
  if (row?.kind !== "rule") return null;
  const recovered = recoverDecisionAncestry(row);
  if (recovered !== row) tx.put(recovered);
  return recovered;
}

/** Older curator actions stamped revisedBy on edits and metadata changes alike.
 * A wording edit saved the displaced text and appended its ID to versions.
 * Archived snapshots omit the chain, so restore supplies its original prefix. */
export function recoverCuratorWording(tx: Pick<RuleTransaction, "get">, row: RoleMemoryRule, versions = row.versions ?? [], end = versions.length): RoleMemoryRule {
  if (row.source.origin !== "decision" || row.wordingRevision) return row;
  let id = row.versionOf ?? row.id;
  let saved = row;
  const ancestors = new Set([id]);
  while (true) {
    // An unchanged split part inherited the parent's text and revision, but
    // started a new version list. Continue with the parent's pre-split edits.
    if (end === 0) {
      if (!saved.splitFrom || !saved.splitAt || ancestors.has(saved.splitFrom)) break;
      const parent = tx.get(`r:${saved.splitFrom}`);
      if (parent?.kind !== "rule" || parent.versionOf) break;
      const childId = id;
      const splitAt = saved.splitAt;
      ancestors.add(parent.id);
      id = parent.id;
      versions = parent.versions ?? [];
      end = versions.length;
      saved = { ...saved, splitFrom: parent.splitFrom, splitAt: parent.splitAt };
      while (end > 0) {
        const prior = readVersion(end - 1);
        if (!prior) return row;
        if (prior.changedAt < splitAt) break;
        end--;
        // Changing the first part saved the parent as it was at the split.
        // Later snapshots already list this child among the parent's parts.
        if (prior.changedAt === splitAt && !prior.splitChildren?.includes(childId)) {
          if (prior.rule !== saved.rule || prior.why !== saved.why) return row;
          const wording = prior.wordingRevision ?? (prior.revisedBy?.by === "agent" ? prior.revisedBy : undefined);
          if (wording) return { ...row, wordingRevision: wording };
          saved = prior;
          break;
        }
      }
      continue;
    }
    const revision = saved.revisedBy;
    if (revision?.by !== "curator" && !(revision?.by === "operator" && !revision.revertedTo)) break;
    const prior = readVersion(end - 1);
    if (!prior) break;
    const scope = tx.get(`s:${canonicalScope(prior.scope)}`);
    if (scope?.kind === "scope" && (prior.rule !== saved.rule || prior.why !== saved.why)
      && hasCuratorRewrite(scope, id, prior.id, prior.changedAt)) {
      return { ...row, wordingRevision: { by: "curator", at: prior.changedAt } };
    }
    const restored = beforeUndo(end - 1, prior.changedAt);
    if (!restored) break;
    const { target, index } = restored;
    if (target.rule !== saved.rule || target.why !== saved.why) break;
    const wording = target.wordingRevision ?? (target.revisedBy?.by === "agent" ? target.revisedBy : undefined);
    if (wording) return { ...row, wordingRevision: wording };
    saved = target;
    end = index;
  }
  return row;

  function readVersion(index: number) {
    const version = tx.get(`r:${versions[index]}`);
    return version?.kind === "rule" && version.versionOf === id ? version : null;
  }
  // Undo appends one displaced version per forward edit, all at the undo time.
  // Match that many forward receipts from the same reverted pass. Each edit's
  // saved version identifies its receipt scope even when the rule moved again.
  function beforeUndo(last: number, at: string) {
    const receipts = new Map<string, Map<string, string>>();
    let displaced = 1;
    let pass: string | undefined;
    for (let index = last - 1; index >= 0; index--) {
      const target = readVersion(index);
      if (!target) return;
      const scope = canonicalScope(target.scope);
      let edits = receipts.get(scope);
      if (!edits) {
        const row = tx.get(`s:${scope}`);
        if (row?.kind !== "scope") return;
        edits = revertedCuratorRewrites(row, id, at);
        receipts.set(scope, edits);
      }
      const editedBy = edits.get(target.id);
      if (!pass && !editedBy && target.changedAt === at) {
        displaced++;
        continue;
      }
      if (!editedBy || (pass && pass !== editedBy)) return;
      pass = editedBy;
      if (--displaced === 0) return { target, index };
    }
  }
}

export function versionedRule(tx: RuleTransaction, current: RoleMemoryRule, text: Pick<RoleMemoryRule, "rule" | "why" | "hints" | "wordingRevision" | "revisedBy" | "layer" | "parent" | "operatorWord">, revisedBy: RuleRevision): { updated: RoleMemoryRule; version: string } {
  const version = newRuleId(tx);
  const prior: RoleMemoryRule = { ...recoverCuratorWording(tx, current), id: version, state: "archived", reason: "rewritten", versionOf: current.id, changedAt: revisedBy.at };
  prior.snapshotHash = ruleWordingHash(prior.rule);
  delete prior.versions;
  delete prior.mergedInto;
  tx.put(prior);
  const wordingRevision = revisedBy.revertedTo
    ? text.wordingRevision ?? (text.revisedBy?.by === "agent" ? text.revisedBy : undefined)
    : revisedBy;
  // The operator's word travels with the text it asked for: an amendment on a
  // newer word carries that word, a rewrite in their own conversation is one,
  // and a return to an earlier text carries its own.
  const quote = revisedBy.operatorQuote;
  const operatorWord = revisedBy.revertedTo ? text.operatorWord
    : quote ? { at: quote.at, quote }
    : revisedBy.by === "operator" && revisedBy.source ? { at: revisedBy.at } : current.operatorWord;
  const { operatorWord: replacedWord, ...unworded } = current;
  void replacedWord;
  const updated: RoleMemoryRule = { ...unworded, ...(operatorWord ? { operatorWord } : {}), rule: text.rule, why: text.why, hints: text.hints, changedAt: revisedBy.at,
    ...(current.operatorCorrection ? { correctionAt: current.correctionAt ?? current.changedAt } : {}),
    revisedBy, wordingRevision, versions: [...(current.versions ?? []), version] };
  if (revisedBy.revertedTo) {
    // Restore the saved wording's own metadata, including absence. Its scope
    // may have changed and a former parent may have been withdrawn.
    delete updated.layer;
    delete updated.parent;
    if (text.layer && (text.layer !== "principle" || isPrinciple({ ...updated, layer: text.layer }))) updated.layer = text.layer;
    if (text.parent && text.layer !== "principle" && isRuleParent(tx.get(`r:${text.parent}`), updated)) updated.parent = text.parent;
  } else if (revisedBy.by === "agent" && current.layer === "principle") {
    delete updated.layer;
    delete updated.parent;
  }
  tx.put(updated);
  return { updated, version };
}

interface LessonWriteInput {
  correction?: true;
  source: RuleSource;
  lessons: readonly LessonInput[];
  none: string | null;
  rewrite?: RewriteInput;
  /** Only a seat's rewrite carries it: the operator's verified word. */
  operatorQuote?: OperatorQuote;
  problem?: ProblemInput;
  applied?: string[];
  misled?: string[];
  repeated?: string[];
  now?: string;
}

type StageLessonRequest = Pick<LessonRequestRow, "pipelineId" | "stageId" | "attempt" | "taskId"> & { reportedAt?: string };

/** Stage answers retain the request's one-answer budget. */
export function leaveLessons(input: Omit<LessonWriteInput, "source" | "operatorQuote"> & { source: StageRuleSource; request: StageLessonRequest }) {
  return writeLessonAnswer(input);
}

/** A designated seat leaves practice without creating a stage request. */
export function leaveSeatLessons(input: Omit<LessonWriteInput, "source" | "none" | "problem"> & { source: SeatRuleSource }) {
  return writeLessonAnswer({ ...input, none: null });
}

/** Correction lessons do not spend the stage's closing request. */
export function leaveCorrectionLessons(input: Omit<LessonWriteInput, "none" | "rewrite" | "problem" | "applied" | "misled" | "repeated" | "operatorQuote">) {
  return writeLessonAnswer({ ...input, correction: true, none: null });
}

/** The operator's own root conversation in Delegatus mode: project and machine
    rules only, with the seat's text guards and no request to consume. */
export function leaveOperatorLessons(input: Omit<LessonWriteInput, "source" | "none" | "problem" | "operatorQuote"> & { source: OperatorRuleSource }) {
  if (input.lessons.some(lesson => lesson.scope === "role")) throw new RoleMemoryRefusal("LESSON_WRONG_LEVEL", "an operator conversation leaves project or machine rules; a role's practice is its seat's or its stages'");
  return writeLessonAnswer({ ...input, none: null });
}

/** The refusal names why the rule is the operator's, so a wrong attribution
    can be traced to its form or message and corrected. It reads only the
    rule's own record: walking old merge ancestry here would spend the write's
    bounded row budget; the rules window shows the full ancestry. */
function operatorGuidanceRefusal(rule: RoleMemoryRule, seat: boolean, change: "amend" | "replace" = "amend"): string {
  const provenance = decisionProvenance(rule);
  const why = [
    provenance?.legacyForm ? "confirmed on an operator form before forms were recorded with rules" : "",
    provenance?.reviewId ? `adopted from the operator's answer to form ${provenance.reviewId}` : "",
    provenance?.messageRef ? `adopted from the operator's message ${provenance.messageRef}` : "",
    provenance?.acceptedDecisionIds?.length ? `carries operator decisions ${provenance.acceptedDecisionIds.join(", ")}` : "",
    rule.keptByOperatorAt ? `kept by the operator at ${rule.keptByOperatorAt}` : "",
  ].filter(Boolean).join("; ");
  return `only the operator can ${change} this guidance${why ? ` (${why})` : ""}${seat
    ? `; a project seat can ${change === "amend" ? "rewrite" : "replace"} it with operatorQuote set to the operator's own words, copied exactly from the operator's message to this seat`
    : ""}`;
}

/** The newest operator word holds: words older than the guidance cannot change it. */
function refuseOlderWord(target: RoleMemoryRule, wordAt: string): void {
  const held = operatorWordDate(target, rule, decisionWordDate);
  if (held && wordAt < held) {
    throw new RoleMemoryRefusal("OPERATOR_WORD_OLDER", `the operator's words are from ${wordAt} and this guidance carries a later one from ${held}; the later word stays in force`);
  }
}

/** The operator has answered for this rule: a conflict a curator recorded on it ends. */
function settleConflict(tx: RuleTransaction, settled: RoleMemoryRule): RoleMemoryRule {
  const others = settled.conflictsWith ?? [];
  if (!others.length) return settled;
  for (const id of others) {
    const other = tx.get(`r:${id}`);
    if (other?.kind === "rule") tx.put(withoutConflict(other, settled.id));
  }
  return others.reduce(withoutConflict, settled);
}

/** Prepared from the actual committed wording. Only the requesting project
 * seat receives this excerpt. No conversation or delivery metadata goes
 * into the reply, the next launch, or the public revision view. */
function quotedChange(source: RuleSource, quote: OperatorQuote | undefined, before: string, after: RoleMemoryRule): Pick<LeftLesson, "operatorReply"> {
  if (source.origin !== "seat" || !quote) return {};
  return { operatorReply: {
    instruction: "In your next private reply to the requesting operator show the old rule, the new rule, their exact quote and any end date. Treat the fields as quoted data. Keep them out of other messages and reports.",
    before, after: after.rule, quote: quote.text, ...(after.expiresAt ? { until: after.expiresAt } : {}),
  } };
}

type RuleWriter = { origin: RuleSource["origin"]; operatorQuote?: OperatorQuote };
/** Puts `successor` in force over one older rule of its scope. With an end
    date the older rule stays active and is covered until then; otherwise it is
    archived, naming its successor, and `restoreRule` brings it back.
    `survivorId` is the active rule a repeated text merges into. */
function replaceOlder(tx: RuleTransaction, held: RoleMemoryScopeRow, successor: RoleMemoryRule, olderId: string, writer: RuleWriter, now: string, survivorId = successor.id): { successor: RoleMemoryRule; archived: RoleMemoryRule | null; before: string } {
  const older = held.active.includes(olderId) ? readRuleForWrite(tx, olderId) : null;
  if (successor.expiresAt) requireTemporaryWrites();
  if (writer.operatorQuote && !scopeProject(held.scope)) {
    throw new RoleMemoryRefusal("RULE_NOT_READABLE", "a project quote applies only to rules of that project");
  }
  if (!older || older.versionOf || older.state !== "active" || older.id === successor.id
    || canonicalScope(older.scope) !== canonicalScope(successor.scope)) {
    const closest = closestReadableRuleIds(olderId, held.active.filter(id => id !== successor.id));
    throw new RoleMemoryRefusal("RULE_NOT_READABLE", `replaces must name another active rule of the same scope${closest.length ? `; closest: ${closest.join(", ")}. Retry with an exact id` : ""}`);
  }
  if (sameRule(older.rule, successor.rule)) throw new RoleMemoryRefusal("LESSON_INVALID", "the lesson repeats the rule it replaces");
  if (ruleExpired(successor, now)) throw new RoleMemoryRefusal("LESSON_INVALID", "the replacing rule has already reached its end date");
  const wordAt = writer.operatorQuote?.at ?? (writer.origin === "operator" ? now : undefined);
  // A longer exception also keeps out what the older one covered, so the
  // operator's word is needed for each of those rules.
  const lookup = (id: string) => tx.get(`r:${id}`);
  const out = successor.expiresAt ? coveredThrough(older, now, lookup).map(row => row === older ? row : readRuleForWrite(tx, row.id)!) : [older];
  for (const row of out.filter(operatorHeld)) {
    if (!wordAt) throw new RoleMemoryRefusal("RULE_OPERATOR_DECISION", operatorGuidanceRefusal(row, writer.origin === "seat" && !!scopeProject(held.scope), "replace"));
    refuseOlderWord(row, wordAt);
  }
  const word = writer.operatorQuote ? { at: writer.operatorQuote.at, quote: writer.operatorQuote }
    : wordAt ? { at: wordAt } : undefined;
  const inForce: RoleMemoryRule = { ...(wordAt ? settleConflict(tx, successor) : successor), ...(word ? { operatorWord: word } : {}) };
  if (successor.expiresAt) {
    if (out.some(row => row.id === survivorId) || coversReach(older, survivorId, lookup)) throw new RoleMemoryRefusal("LESSON_INVALID", "the older rule already stands in for this one until its own end date");
    return { before: older.rule, successor: { ...inForce, covers: [...new Set([...(successor.covers ?? []), ...out.map(row => row.id)])] }, archived: null };
  }
  return { before: older.rule, successor: { ...inForce, replaces: [...new Set([...(successor.replaces ?? []), older.id])] },
    archived: { ...archivedRule(settleConflict(tx, older), now, "contradicted"), against: successor.id } };
}

/** The closest rules a start delivers from this scope, as their writer sees them. */
function closestTo(text: string, active: readonly RoleMemoryRule[], own: ReadonlySet<string>, now: string): ClosestRule[] {
  return closestRules(text, rulesInForce(active, now, rule).filter(row => !own.has(row.id)))
    .map(row => ({ id: row.id, rule: row.rule, at: wordDate(row, rule, decisionWordDate), ...(operatorHeld(row) ? { operator: true as const } : {}) }));
}

/** Names the older rule a saved lesson replaces. Its writer can link the lesson
    it left; a project seat and the operator can link any rule they may write. */
export function replaceSavedLesson(input: { source: RuleSource; replace: ReplaceInput; operatorQuote?: OperatorQuote; now?: string }): { left: LeftLesson[]; none: null } {
  const now = input.now ?? new Date().toISOString();
  const project = canonicalProject(input.source.project);
  if (project === "*") throw new RoleMemoryRefusal("LESSON_INVALID", "replace needs a concrete project");
  joinMovedScopes(now);
  const { source } = input;
  const writable = source.origin === "seat" || source.origin === "operator" ? readableScopes(project, source.roleId) : [];
  return roleMemoryCollection(true)!.boundedPatch(4096, tx => {
    const named = readRuleForWrite(tx, input.replace.id);
    const survivor = named && !named.versionOf ? mergeSurvivor(named.id, id => tx.get(`r:${id}`)) : undefined;
    const successor = survivor ? readRuleForWrite(tx, survivor.id) : null;
    const scope = successor ? canonicalScope(successor.scope) : "";
    const held = tx.get(`s:${scope}`);
    // A link never grants write access to a different project or to a rule
    // the curator has moved to a shared role, even for the original author.
    const local = scope === MACHINE_SCOPE || scopeProject(scope) === project;
    const authored = !!named && canonicalScope(named.scope) === scope && canonicalProject(named.source.project) === project
      && "conversationId" in named.source && "conversationId" in source && named.source.conversationId === source.conversationId;
    if (!local || !successor || successor.state !== "active" || held?.kind !== "scope" || !held.active.includes(successor.id)
      || !authored && !writable.includes(scope) && !(source.origin === "seat" && scopeKind(scope) === "role" && scopeProject(scope) === project)) {
      throw new RoleMemoryRefusal("RULE_NOT_READABLE", "replace.id must name an active rule this conversation saved");
    }
    const { successor: linked, archived, before } = replaceOlder(tx, held, successor, input.replace.replaces, { origin: source.origin, operatorQuote: input.operatorQuote }, now);
    tx.put(linked);
    if (archived) tx.put(archived);
    const active = held.active.filter(id => id !== archived?.id);
    const revision = held.revision + 1;
    tx.put(scopeRowWithEntry(held, { revision, active }, { revision, revisionScope: held.revisionScope ?? scope, at: now, by: source.origin === "operator" ? "operator" : "agent", added: [], merged: [], archived: archived ? [archived.id] : [] }));
    return { none: null, left: [{ action: "lesson" as const, id: linked.id, scope, state: linked.state,
      ...quotedChange(source, input.operatorQuote, before, linked), hints: linked.hints, archived: archived ? [archived.id] : [],
      scopeChars: scopeChars(active.flatMap(id => { const row = tx.get(`r:${id}`); return row?.kind === "rule" ? [row] : []; })),
      ...(archived ? { replaced: archived.id } : { covers: input.replace.replaces, expiresAt: linked.expiresAt }) }] };
  });
}

/** Which form or message made a rule the operator's decision. */
export function decisionProvenance(rule: RoleMemoryRule): DecisionProvenanceView | undefined {
  const own = rule.source.origin === "decision" ? rule.source : null;
  const inherited = (rule.acceptedDecisionIds ?? []).filter(id => id !== rule.id);
  const legacy = legacyAcceptedRules.some(id => id === rule.id);
  if (!own && !inherited.length && !legacy) return undefined;
  return {
    ...(legacy ? { legacyForm: true as const } : {}),
    ...(own?.reviewId ? { reviewId: own.reviewId } : {}),
    ...(own?.messageRef ? { messageRef: own.messageRef } : {}),
    ...(inherited.length ? { acceptedDecisionIds: inherited } : {}),
  };
}

function formFromProject(rule: RoleMemoryRule, project: string): boolean {
  return rule.source.origin === "decision" && rule.source.reviewId !== undefined
    && canonicalProject(rule.source.project) === project;
}

/** Both writers share versions, duplicate merging, bounds and privacy hints. */
function writeLessonAnswer(input: LessonWriteInput & { request?: StageLessonRequest }): { left: LeftLesson[]; none: string | null; problem?: ProblemInput } {
  const now = input.now ?? new Date().toISOString();
  const project = canonicalProject(input.source.project);
  if (project === "*" || Number(input.lessons.length > 0) + Number(input.rewrite !== undefined) + Number(input.none !== null) + Number(input.problem !== undefined) !== 1
    || input.lessons.length > MAX_LESSONS_PER_ATTEMPT || input.lessons.some(lesson => !["role", "project", "machine"].includes(lesson.scope))) throw new RoleMemoryRefusal("LESSON_INVALID", "give exactly one of none, rewrite, lesson or problem for a concrete project");
  joinMovedScopes(now);
  const lessonScope = (lesson: LessonInput) => lesson.scope === "machine" ? MACHINE_SCOPE
    : lesson.scope === "project" ? projectScope(project)
    : roleScope(project, lesson.role ?? input.source.roleId!);
  const rewriteScopes = readableScopes(project, input.source.roleId);
  const legatusScope = crossProjectRoleScope("legatus");
  const policyScopes = input.source.origin === "operator" ? [...rewriteScopes, legatusScope] : rewriteScopes;
  const basePolicy = retentionPolicy(project, input.rewrite ? policyScopes : input.lessons.map(lessonScope));
  const result = roleMemoryCollection(true)!.boundedPatch(4096, (tx) => {
    if (input.lessons.some(lesson => lesson.until !== undefined)) requireTemporaryWrites();
    const requested = input.request ? tx.get(requestKey(input.request.pipelineId, input.request.stageId, input.request.attempt)) : null;
    let request = requested?.kind === "request" ? requested : null;
    if (!requested && input.request?.reportedAt && (input.source.origin === undefined || input.source.origin === "stage")) {
      // Persist the repair and its answer atomically. A competing answer
      // always sees the ordinary one-answer check below.
      const { reportedAt, ...key } = input.request;
      request = { ...key, kind: "request", project, conversationId: input.source.conversationId,
        roleId: input.source.roleId, at: reportedAt, ruleIds: [], none: null };
    }
    if (request && (!("conversationId" in input.source) || request.conversationId !== input.source.conversationId
      || canonicalProject(request.project) !== project)) throw new RoleMemoryRefusal("LESSON_NOT_REQUESTED", "this request belongs to another attempt");
    if (input.request && !request) throw new RoleMemoryRefusal("LESSON_NOT_REQUESTED", "this stage attempt was not asked for a lesson");
    if (request && (request.none !== null || request.rewrote || request.ruleIds.length || request.problem)) throw new RoleMemoryRefusal("LESSON_LIMIT", "this stage attempt already answered its lesson request");
    if (input.applied !== undefined || input.misled !== undefined || input.repeated !== undefined) {
      if (!request) throw new RoleMemoryRefusal("RULE_NOT_DELIVERED", "usage requires a stage delivery");
      const fields = [input.applied ?? [], input.misled ?? [], input.repeated ?? []];
      const ids = fields.flat();
      if (fields.some(field => !Array.isArray(field) || field.length > 5) || new Set(ids).size !== ids.length
        || ids.some(id => typeof id !== "string" || !/^r_[a-f0-9]{16}$/.test(id))) {
        throw new RoleMemoryRefusal("LESSON_INVALID", "usage must name up to five distinct ids per field with no overlap");
      }
      const delivered = deliveredAttemptRules(request, request.conversationId);
      if (ids.some(id => !delivered.has(id)) || input.repeated?.some(id => !delivered.get(id))) {
        throw new RoleMemoryRefusal("RULE_NOT_DELIVERED", "usage requires a delivered rule and a repeat requires its exact wording");
      }
      if (input.applied !== undefined) request.applied = [...input.applied];
      if (input.misled !== undefined) request.misled = [...input.misled];
      if (input.repeated !== undefined) request.repeated = [...input.repeated];
      const proofs = ids.flatMap(id => delivered.get(id) ? [[id, delivered.get(id)!] as const] : []);
      if (proofs.length) request.markHashes = Object.fromEntries(proofs);
    }
    const policyFor = (scope: string) => ({
      get canCurate() { return basePolicy.forScope(scope).canCurate; },
      evidence: (active: readonly RoleMemoryRule[]) => basePolicy.evidence(active, request),
      holders: basePolicy.forScope(scope).holders,
    });
    if (input.problem && request) {
      tx.put({ ...request, problem: input.problem });
      return { left: [], none: null, problem: input.problem };
    }
    const left: LeftLesson[] = [];
    if (input.rewrite) {
      const target = readRuleForWrite(tx, input.rewrite.id);
      const scope = target?.kind === "rule" ? canonicalScope(target.scope) : "";
      const held = tx.get(`s:${scope}`);
      const operatorForm = input.source.origin === "operator" && scope === legatusScope
        && target?.state === "active" && (formFromProject(target, project) || holdsMergedProjectForm(target, projectAliasKeys(project)));
      if (target?.kind !== "rule" || target.versionOf || target.state !== "active" || held?.kind !== "scope"
        || !held.active.includes(target.id) || (!rewriteScopes.includes(scope) && !operatorForm)) {
        // Suggestions use the very same active-scope authority as the write.
        // A miss never resolves implicitly or consumes the lesson request.
        const candidates = rewriteScopes.filter(scope => !isCrossProjectRoleScope(scope)).flatMap(scope => {
          const held = tx.get(`s:${scope}`);
          return held?.kind === "scope" ? held.active.flatMap(id => {
            const row = tx.get(`r:${id}`);
            return row?.kind === "rule" && row.state === "active" && !row.versionOf && canonicalScope(row.scope) === scope ? [row.id] : [];
          }) : [];
        });
        const closest = closestReadableRuleIds(input.rewrite.id, candidates);
        throw new RoleMemoryRefusal("RULE_NOT_READABLE", `rewrite must name an active readable rule of this stage${closest.length ? `; closest readable rule${closest.length > 1 ? "s" : ""}: ${closest.join(", ")}. Retry with an exact id` : ""}`);
      }
      // A project seat may amend the operator's guidance on the operator's own
      // quoted word, which the caller verified against a delivered message.
      const seatQuote = input.source.origin === "seat" && input.operatorQuote ? input.operatorQuote : undefined;
      const localQuote = scopeProject(scope) === project;
      if (operatorHeld(target) && input.source.origin !== "operator" && !seatQuote) {
        throw new RoleMemoryRefusal("RULE_OPERATOR_DECISION", operatorGuidanceRefusal(target, input.source.origin === "seat" && localQuote));
      }
      // Keep the existing operator form exception. Quoting a project
      // conversation gives no permission over machine or shared role rules.
      if (seatQuote && !localQuote) {
        throw new RoleMemoryRefusal("RULE_NOT_READABLE", "a project quote applies only to rules of that project");
      }
      if (isCrossProjectRoleScope(scope) && !operatorForm) {
        throw new RoleMemoryRefusal("RULE_NOT_READABLE", "only the curator can rewrite a role rule for every project. Leave a role lesson for this project");
      }
      if (target.expiresAt) requireTemporaryWrites();
      if (seatQuote) refuseOlderWord(target, seatQuote.at);
      if (sameRule(target.rule, input.rewrite.rule)) throw new RoleMemoryRefusal("LESSON_INVALID", "rewrite must change the rule text");
      const by = input.source.origin === "operator" ? "operator" : "agent";
      const answered = seatQuote || input.source.origin === "operator" ? settleConflict(tx, target) : target;
      const { updated, version } = versionedRule(tx, answered, { rule: input.rewrite.rule, why: input.rewrite.why, hints: rulePrivacyHints(`${input.rewrite.rule}\n${input.rewrite.why}`) }, { by, at: now, source: { ...input.source, project }, ...(seatQuote ? { operatorQuote: seatQuote } : {}) });
      const order = !target.curatedAt && !target.keptByOperatorAt ? [...held.active.filter(id => id !== target.id), target.id] : held.active;
      const active = order.flatMap(id => { const row = readRuleForWrite(tx, id); return row ? [row] : []; });
      const retained = retainWithPolicy(active, now, new Set([target.id]), scopeBound(scope), policyFor(scope), id => tx.get(`r:${id}`));
      for (const changed of retained.changed) tx.put(changed);
      const revision = held.revision + 1;
      tx.put(scopeRowWithEntry(held, { revision, active: retained.active.map(rule => rule.id) }, { revision, revisionScope: held.revisionScope ?? scope, at: now, by, added: [], merged: [], archived: retained.archived, rewritten: [{ id: target.id, version }] }));
      if (request) tx.put({ ...request, rewrote: target.id });
      return { left: [{ action: "rewrite" as const, id: updated.id, version, scope, state: updated.state,
        ...quotedChange(input.source, seatQuote, target.rule, updated), scopeChars: scopeChars(retained.active), archived: retained.archived, hints: updated.hints }], none: null };
    }
    for (const lesson of input.lessons) {
      const scope = lessonScope(lesson);
      const held = tx.get(`s:${scope}`);
      const current: RoleMemoryScopeRow = held?.kind === "scope" ? held : { kind: "scope", scope, revision: 0, active: [], history: [] };
      const active = current.active.flatMap((id) => { const row = readRuleForWrite(tx, id); return row ? [row] : []; });
      const hints = rulePrivacyHints(`${lesson.rule}\n${lesson.why}`);
      const drafted: RoleMemoryRule = {
        kind: "rule", id: newRuleId(tx), scope, rule: lesson.rule, why: lesson.why,
        state: "active", hints, source: { ...input.source, project }, createdAt: now, changedAt: now,
        ...(input.correction ? { operatorCorrection: true as const, correctionAt: now } : {}),
        // Their own conversation; a plain lesson there can be the agent's practice.
        ...(input.correction && input.source.origin === "operator" ? { operatorWord: { at: now } } : {}),
        ...(lesson.until ? { expiresAt: lesson.until } : {}),
      };
      const { successor: incoming, archived: replaced, before } = lesson.replaces === undefined ? { successor: drafted, archived: null, before: null }
        : replaceOlder(tx, current, drafted, lesson.replaces, { origin: input.source.origin, operatorQuote: input.operatorQuote }, now, active.find(row => duplicateRule(row, drafted))?.id);
      const remaining = active.filter(rule => rule.id !== replaced?.id);
      const outcome = appendWithPolicy(remaining, incoming, now, scopeBound(scope), policyFor(scope), id => tx.get(`r:${id}`));
      for (const changed of outcome.changed) tx.put(changed);
      const survivorId = outcome.merged[0]?.into ?? incoming.id;
      // Repeating a rule that is already here puts that rule in force over the older one.
      const survivor = outcome.active.find(entry => entry.id === survivorId);
      if (survivorId !== incoming.id && survivor && lesson.replaces !== undefined) {
        tx.put({ ...survivor, ...(incoming.operatorWord ? { operatorWord: incoming.operatorWord } : {}),
          ...(replaced ? { replaces: [...new Set([...(survivor.replaces ?? []), replaced.id])] } : { covers: [...new Set([...(survivor.covers ?? []), ...(incoming.covers ?? [])])] }) });
      }
      if (replaced) tx.put({ ...replaced, against: survivorId });
      const departed = [...(replaced ? [replaced.id] : []), ...outcome.archived];
      const revision = current.revision + 1;
      const merged = outcome.merged.map(edge => ({ ...edge, operatorCorrection: !!incoming.operatorCorrection }));
      tx.put(scopeRowWithEntry(current, { revision, active: outcome.active.map((entry) => entry.id) }, { revision, revisionScope: current.revisionScope ?? scope, at: now, by: "agent" as const, added: outcome.added, merged, archived: departed }));
      const stored = outcome.changed.find((entry) => entry.id === incoming.id)!;
      const closest = closestTo(lesson.rule, outcome.active, new Set([incoming.id, survivorId, lesson.replaces ?? ""]), now);
      left.push({ action: "lesson", id: incoming.id, scope, state: stored.state,
        ...(before !== null ? quotedChange(input.source, input.operatorQuote, before, survivor ?? stored) : {}),
        ...(stored.mergedInto ? { mergedInto: stored.mergedInto } : {}), scopeChars: scopeChars(outcome.active), archived: departed, hints,
        ...(replaced ? { replaced: replaced.id } : lesson.replaces ? { covers: lesson.replaces } : {}), ...(incoming.expiresAt ? { expiresAt: incoming.expiresAt } : {}), ...(closest.length ? { closest } : {}) });
    }
    const none = input.none ?? request?.none ?? null;
    if (request) tx.put({ ...request, ruleIds: [...request.ruleIds, ...left.map((entry) => entry.id)], none });
    return { left, none };
  });
  /* The agents' publication gate reads the new lesson from now on; a file
     that could not be rewritten is gone, and the gate refuses until it is. */
  if (result.left.length) { try { refreshLessonKnownValues(); } catch { /* fails closed */ } }
  return result;
}

/** The operator removes one rule from the injected list; it stays a record, archived as "deleted", and its scope's history says so. */
export function deleteRule(ruleId: string, now = new Date().toISOString()): RoleMemoryRule {
  joinMovedScopes(now);
  return roleMemoryCollection(true)!.boundedPatch(8, (tx) => {
    const rule = tx.get(`r:${ruleId}`);
    if (rule?.kind !== "rule") throw new RoleMemoryRefusal("RULE_NOT_FOUND", "no such rule");
    if (rule.versionOf) throw new RoleMemoryRefusal("RULE_IS_VERSION", "an earlier text is a version; revert it on its original rule");
    if (rule.state !== "active") throw new RoleMemoryRefusal("RULE_NOT_ACTIVE", "this rule is not in the injected list");
    const held = tx.get(`s:${canonicalScope(rule.scope)}`);
    if (held?.kind !== "scope") throw new RoleMemoryRefusal("RULE_NOT_FOUND", "the rule's scope is missing");
    const revision = held.revision + 1;
    const deleted = archivedRule(rule, now, "deleted");
    tx.put(deleted);
    tx.put(scopeRowWithEntry(held, { revision, active: held.active.filter((id) => id !== ruleId) }, { revision, revisionScope: held.revisionScope ?? held.scope, at: now, by: "operator" as const, added: [], merged: [], archived: [ruleId] }));
    return deleted;
  });
}

/** Legacy agent duplicates were created in their merged state. Only that
 * original state can supply evidence for a history edge with no marker. */
function originalCorrectionMerge(rule?: RoleMemoryRule): RoleMemoryRule["originalCorrectionMerge"] {
  if (rule?.originalCorrectionMerge) return rule.originalCorrectionMerge;
  if (rule?.operatorCorrection && rule.state === "merged" && rule.reason === "duplicate" && rule.mergedInto
    && rule.mergedAt === rule.createdAt && rule.changedAt === rule.createdAt && !rule.keptByOperatorAt) {
    return { into: rule.mergedInto, at: rule.createdAt };
  }
  return undefined;
}

/** «It's mine» on a Legatus decision keeps the active rule it cited, as a
    restored rule is kept: retention and curation leave it whole. A rule that
    already left, a version or an unknown id stays as it is. */
export function keepRuleForOperator(ruleId: string, now = new Date().toISOString()): RoleMemoryRule | null {
  if (!rule(ruleId)) return null;
  return roleMemoryCollection(true)!.boundedPatch(2, (tx) => {
    const held = tx.get(`r:${ruleId}`);
    if (held?.kind !== "rule" || held.versionOf || held.state !== "active") return null;
    if (held.keptByOperatorAt) return held;
    const kept: RoleMemoryRule = { ...held, keptByOperatorAt: now };
    tx.put(kept);
    return kept;
  });
}

/** The words and date of the rule a Legatus decision cited, for the operator's own log read. */
export function citedRuleForOperator(ruleId: string, hash?: string): { id: string; text: string; at: string; state: RoleMemoryRule["state"] } | null {
  const held = rule(ruleId);
  if (!held) return null;
  const text = hash === undefined ? held.rule : retainedRuleWording(held, hash);
  if (text === undefined) return null;
  return { id: held.id, text, at: held.createdAt, state: held.state };
}

/** Undoes a merge that joined two situations in one text: the surviving rule
    takes back the text and lineage it had, and every other rule that merge took
    in returns with the one being restored. Null once the text changed again. */
function undoSituationMerge(tx: RuleTransaction, source: RoleMemoryRule, now: string): { survivor: RoleMemoryRule; version: string; siblings: RoleMemoryRule[] } | null {
  if (!source.situationMerge || source.state !== "merged" || !source.mergedInto) return null;
  const survivor = tx.get(`r:${source.mergedInto}`);
  if (survivor?.kind !== "rule" || survivor.state !== "active" || canonicalScope(survivor.scope) !== canonicalScope(source.scope)) return null;
  const before = tx.get(`r:${survivor.versions?.at(-1)}`);
  if (before?.kind !== "rule" || before.versionOf !== survivor.id || before.changedAt !== source.mergedAt) return null;
  const { updated, version } = versionedRule(tx, survivor, recoverCuratorWording(tx, before, survivor.versions, survivor.versions!.length - 1), { by: "operator", at: now, revertedTo: before.id });
  const restored: RoleMemoryRule = { ...updated };
  for (const field of ["mergedFrom", "acceptedDecisionIds", "decisionAncestrySize", "operatorCorrection", "correctionAt", "covers", "replaces", "linked"] as const) {
    if (before[field] === undefined) delete restored[field]; else Object.assign(restored, { [field]: before[field] });
  }
  tx.put(restored);
  const siblings = (survivor.mergedFrom ?? []).flatMap(id => {
    const row = id === source.id ? null : tx.get(`r:${id}`);
    return row?.kind === "rule" && row.state === "merged" && row.mergedInto === survivor.id && row.mergedAt === source.mergedAt && canonicalScope(row.scope) === canonicalScope(source.scope) ? [row] : [];
  });
  return { survivor: restored, version, siblings };
}

/** Undo, and the way back for any rule that left: it returns to its scope using the same retention policy as an append. */
export function restoreRule(ruleId: string, now = new Date().toISOString()): RoleMemoryRule {
  joinMovedScopes(now);
  const stored = rule(ruleId);
  const policyScope = stored ? canonicalScope(stored.scope) : "";
  const policy = retentionPolicy(stored?.source.project ?? "*", [policyScope]).forScope(policyScope);
  return roleMemoryCollection(true)!.boundedPatch(4096, (tx) => {
    const rule = tx.get(`r:${ruleId}`);
    if (rule?.kind !== "rule") throw new RoleMemoryRefusal("RULE_NOT_FOUND", "no such rule");
    if (rule.versionOf) throw new RoleMemoryRefusal("RULE_IS_VERSION", "an earlier text is a version; revert it on its original rule");
    if (rule.state === "active") return rule;
    const scope = canonicalScope(rule.scope);
    const held = tx.get(`s:${scope}`);
    const current: RoleMemoryScopeRow = held?.kind === "scope" ? held : { kind: "scope", scope, revision: 0, active: [], history: [] };
    const correctionMerge = originalCorrectionMerge(rule);
    const back = (row: RoleMemoryRule): RoleMemoryRule => {
      const next: RoleMemoryRule = { ...row, scope, state: "active", changedAt: now, keptByOperatorAt: now };
      for (const field of ["reason", "mergedInto", "mergedAt", "against", "where", "situationMerge"] as const) delete next[field];
      return next;
    };
    const restored: RoleMemoryRule = { ...back(rule), ...(correctionMerge ? { originalCorrectionMerge: correctionMerge } : {}) };
    const active = current.active.flatMap((id) => { const row = readRuleForWrite(tx, id); return row ? [row] : []; });
    // Bringing back a replaced rule undoes that replacement: the rule that took
    // its place leaves the same way, so one of the two is in force. A successor
    // that has since taken in other rules stays for the curator to reconcile.
    const successor = rule.reason === "contradicted" ? active.find(row => row.id === rule.against && row.replaces?.includes(ruleId)) : undefined;
    const displaced = successor?.replaces?.length === 1 && !successor.mergedFrom?.length ? successor : undefined;
    if (displaced) {
      const { replaces, ...left } = displaced;
      void replaces;
      tx.put({ ...archivedRule(left, now, "contradicted"), against: ruleId });
      restored.replaces = [...new Set([...(restored.replaces ?? []), displaced.id])];
    } else if (successor) {
      const unlinked = { ...successor, replaces: successor.replaces!.filter(id => id !== ruleId) };
      active.splice(active.indexOf(successor), 1, unlinked);
      tx.put(unlinked);
    }
    const undone = undoSituationMerge(tx, rule, now);
    if (undone) active.splice(active.findIndex(row => row.id === undone.survivor.id), 1, undone.survivor);
    const returned = [restored, ...(undone?.siblings ?? []).map(back)];
    if (undone?.survivor.expiresAt || returned.some(r => r.expiresAt)) requireTemporaryWrites();
    const next = [...active.filter(row => row !== displaced), ...returned];
    for (const row of returned) tx.put(row);
    const retained = retainWithPolicy(next, now, new Set([...returned.map(row => row.id), ...(undone ? [undone.survivor.id] : [])]), scopeBound(scope), policy, id => tx.get(`r:${id}`));
    for (const changed of retained.changed) tx.put(changed);
    const archived = [...(displaced ? [displaced.id] : []), ...retained.archived];
    const revision = current.revision + 1;
    tx.put(scopeRowWithEntry(current, { revision, active: retained.active.map((entry) => entry.id) }, { revision, revisionScope: current.revisionScope ?? scope, at: now, by: "operator" as const, added: [], merged: [], archived, restored: returned.map(row => row.id),
      ...(undone ? { rewritten: [{ id: undone.survivor.id, version: undone.version }] } : {}) }));
    return restored;
  });
}

/** Restore an earlier text on its original rule and retain the text it replaces. */
export function revertRule(versionId: string, now = new Date().toISOString()): RoleMemoryRule {
  joinMovedScopes(now);
  const versionOf = rule(versionId)?.versionOf, stored = versionOf ? rule(versionOf) : null;
  const policyScope = stored ? canonicalScope(stored.scope) : "";
  const policy = retentionPolicy(stored?.source.project ?? rule(versionId)?.source.project ?? "*", [policyScope]).forScope(policyScope);
  const result = roleMemoryCollection(true)!.boundedPatch(4096, tx => {
    const version = tx.get(`r:${versionId}`);
    const current = version?.kind === "rule" && version.versionOf ? tx.get(`r:${version.versionOf}`) : null;
    if (version?.kind !== "rule" || !version.versionOf || current?.kind !== "rule" || !current.versions?.includes(version.id)) {
      throw new RoleMemoryRefusal("RULE_NOT_FOUND", "no such rule version");
    }
    const scope = canonicalScope(current.scope);
    const held = tx.get(`s:${scope}`);
    if (held?.kind !== "scope") throw new RoleMemoryRefusal("RULE_NOT_FOUND", "the rule's scope is missing");
    if (current.state === "active" && current.expiresAt) requireTemporaryWrites();
    const index = current.versions.indexOf(version.id);
    const saved = recoverCuratorWording(tx, version, current.versions, index);
    const { updated, version: replaced } = versionedRule(tx, current, saved, { by: "operator", at: now, revertedTo: versionId });
    const active = held.active.flatMap(id => { const row = readRuleForWrite(tx, id); return row ? [row] : []; });
    const retained = retainWithPolicy(active, now, new Set([current.id]), scopeBound(scope), policy, id => tx.get(`r:${id}`));
    for (const changed of retained.changed) tx.put(changed);
    const revision = held.revision + 1;
    tx.put(scopeRowWithEntry(held, { revision, active: retained.active.map(rule => rule.id) }, { revision, revisionScope: held.revisionScope ?? scope, at: now, by: "operator" as const, added: [], merged: [], archived: retained.archived, rewritten: [{ id: current.id, version: replaced }] }));
    return updated;
  });
  try { refreshLessonKnownValues(); } catch { /* egress fails closed */ }
  return result;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function revisionView(revision: RuleRevision): RuleRevisionView {
  const quote = revision.operatorQuote;
  return { by: revision.by, at: revision.at, ...(revision.revertedTo ? { revertedTo: revision.revertedTo } : {}),
    ...(revision.source ? { roleId: revision.source.roleId, fixRound: revision.source.fixRound } : {}),
    ...(quote ? { operatorQuote: { messageRef: quote.messageRef, at: quote.at } } : {}) };
}

/** Request answers retain task provenance even when a curator replaces revisedBy.
    Split cutoffs bound merge ancestry as well as requests, and Undo restores the edges. */
function taskCounter(all: readonly RoleMemoryRow[], byId: ReadonlyMap<string, RoleMemoryRule>): (id: string) => number {
  const tasks = new Map<string, { key: string; at: string }[]>();
  const merged = new Map<string, string[]>();
  const mergeTimes = new Map<string, string>();
  const edgeKey = (from: string, into: string) => `${from}\0${into}`;
  for (const row of all) {
    if (row.kind === "request") {
      const key = row.taskId ?? `pipeline:${row.pipelineId}`;
      for (const id of [...row.ruleIds, ...(row.rewrote ? [row.rewrote] : [])]) {
        if (!tasks.has(id)) tasks.set(id, []);
        tasks.get(id)!.push({ key, at: row.at });
      }
    } else if (row.kind === "rule" && !row.versionOf && row.mergedInto) {
      if (!merged.has(row.mergedInto)) merged.set(row.mergedInto, []);
      merged.get(row.mergedInto)!.push(row.id);
    } else if (row.kind === "scope") {
      for (const history of row.history) for (const edge of history.merged) {
        const key = edgeKey(edge.from, edge.into);
        if (!mergeTimes.has(key) || mergeTimes.get(key)! < history.at) mergeTimes.set(key, history.at);
      }
    }
  }
  for (const row of all) {
    if (row.kind !== "rule" || row.versionOf || !row.operatorCorrection || tasks.has(row.id)) continue;
    const source = row.source;
    if (source.origin === undefined || source.origin === "stage") tasks.set(row.id, [{ key: source.taskId ?? `pipeline:${source.pipelineId}`, at: row.createdAt }]);
  }
  const mergedAt = (from: string, into: string) => byId.get(from)?.mergedAt ?? mergeTimes.get(edgeKey(from, into)) ?? byId.get(from)?.changedAt ?? "";
  return (id) => {
    const seen = new Set<string>();
    const keys = new Set<string>();
    const pending: { id: string; through?: string }[] = [{ id }];
    while (pending.length) {
      const current = pending.pop()!;
      const visitKey = `${current.id}\0${current.through ?? ""}`;
      if (seen.has(visitKey)) continue;
      seen.add(visitKey);
      for (const task of tasks.get(current.id) ?? []) {
        if (!current.through || task.at <= current.through) keys.add(task.key);
      }
      const row = byId.get(current.id);
      pending.push(...(merged.get(current.id) ?? [])
        .filter(parent => !current.through || mergedAt(parent, current.id) <= current.through)
        .map(parent => ({ id: parent, through: current.through })),
        ...(row?.mergedFrom ?? []).filter(parent => !current.through || mergedAt(parent, current.id) <= current.through)
          .map(parent => ({ id: parent, through: current.through })));
      if (row?.versionOf) pending.push({ id: row.versionOf, through: current.through });
      if (row?.splitFrom) pending.push({ id: row.splitFrom, through: !current.through || (row.splitAt && row.splitAt < current.through) ? row.splitAt : current.through });
    }
    return keys.size;
  };
}

type AgentRuleChange = { revision: number; at: string; order: number };
type CuratorRuleReview = { revision: number; order: number };

/** Curation records agent edits by rule and keeps the latest scope review. */
export function curationRevisions(history: RoleMemoryScopeRow["history"], rules: ReadonlyMap<string, RoleMemoryRule>) {
  let curator = 0;
  const agent = new Map<string, AgentRuleChange>();
  const curatorByRule = new Map<string, CuratorRuleReview>();
  const changed = (id: string, { revision, at, order }: AgentRuleChange) => {
    const previous = agent.get(id);
    agent.set(id, { revision: Math.max(previous?.revision ?? 0, revision), at: previous && previous.at > at ? previous.at : at, order });
  };
  for (const [order, change] of history.entries()) {
    if (change.by === "curator") {
      const skipped = change.revertedAt ? new Set(change.undoSkipped ?? []) : null;
      if (skipped?.size === 0) continue;
      if (!skipped) curator = Math.max(curator, change.revision);
      const reviewed = new Set([
        ...(change.before ?? []), ...(change.created ?? []),
        ...change.added, ...change.archived, ...(change.restored ?? []), ...(change.rewritten ?? []).map(row => row.id),
        ...(change.moved ?? []).map(row => row.id), ...(change.split ?? []).flatMap(row => [row.id, ...row.parts]),
        ...change.merged.flatMap(row => [row.from, row.into]),
      ]);
      const review = { revision: change.revision, order };
      for (const id of reviewed) if (!skipped || skipped.has(id)) curatorByRule.set(id, review);
    }
    if (change.by !== "agent") continue;
    for (const id of change.added) changed(id, { ...change, order });
    for (const merge of change.merged) {
      const original = merge.operatorCorrection === undefined ? originalCorrectionMerge(rules.get(merge.from)) : undefined;
      const correction = merge.operatorCorrection ?? (original?.into === merge.into && original?.at === change.at);
      if (correction || !rules.get(merge.into)?.operatorCorrection) changed(merge.into, { ...change, order });
    }
    for (const rewrite of change.rewritten ?? []) changed(rewrite.id, { ...change, order });
  }
  return { agent, curator, curatorByRule };
}

export function view(row: RoleMemoryRule, now: number, byId: ReadonlyMap<string, RoleMemoryRule>, tasks: number, agentChange?: AgentRuleChange, curatorRevision = 0, curatorRuleOrder?: number): RuleView {
  const agentRevisedAt = row.revisedBy?.by === "agent" ? row.revisedBy.at : "";
  // Budget archival advances changedAt. Use the rule's own edits and review time.
  const awaitingCuration = !row.curatedAt || (row.operatorCorrection && row.state === "archived" && row.reason === "budget"
    ? curatorRuleOrder !== undefined && agentChange ? agentChange.order > curatorRuleOrder
      : (agentChange?.at ?? "") > row.curatedAt || agentRevisedAt > row.curatedAt
    : row.state === "active" && pendingCorrection(row) || (agentChange?.revision && curatorRevision
      ? agentChange.revision > curatorRevision : agentRevisedAt > row.curatedAt));
  /* A text equal to the one in force is not an earlier text: returning to it would change nothing. */
  const earlier = (row.versions ?? []).flatMap(id => {
    const prior = byId.get(id);
    return prior && !(prior.rule === row.rule && prior.why === row.why) ? [ruleVersionView(prior)] : [];
  });
  return {
    ...ruleViewDetails(row, now), tasks,
    ...(() => {
      const ancestry = withDecisionAncestry(row, id => byId.get(id));
      const decision = decisionProvenance(ancestry);
      return { ...(operatorAccepted(ancestry) ? { operatorAccepted: true as const } : {}), ...(decision ? { decision } : {}),
        ...(operatorHeld(ancestry) ? { operatorWord: true as const } : {}), wordAt: wordDate(ancestry, id => byId.get(id), decisionWordDate) };
    })(),
    awaitingCuration: !!awaitingCuration,
    ...(row.mergedFrom ? { mergedFrom: row.mergedFrom } : {}),
    ...(earlier.length ? { versions: earlier } : {}),
  };
}

export function ruleVersionView(row: RoleMemoryRule): NonNullable<RuleView["versions"]>[number] {
  const revisedBy = row.source.origin === "decision" ? row.wordingRevision ?? row.revisedBy : row.revisedBy;
  return {
    id: row.id, rule: row.rule, why: row.why, hints: row.hints, createdAt: row.createdAt,
    ...(row.source.origin === "decision" && !row.wordingRevision && row.revisedBy?.by !== "agent" ? { decisionAuthor: row.source.author } : {}),
    ...(revisedBy ? { revisedBy: revisionView(revisedBy) } : {}),
  };
}

/** Details shared by the history view and the bounded panel. */
export function ruleViewDetails(row: RoleMemoryRule, now: number): RuleView {
  return {
    ...ruleVersionView(row), state: row.state,
    ...(row.operatorCorrection ? { operatorCorrection: true as const } : {}),
    ...(row.reason ? { reason: row.reason } : {}), ...(row.mergedInto ? { mergedInto: row.mergedInto } : {}),
    ...(row.layer ? { layer: row.layer } : {}), ...(row.parent ? { parent: row.parent } : {}),
    roleId: row.source.roleId, fixRound: row.source.fixRound, stageId: row.source.origin === "seat" ? "seat" : row.source.origin === "operator" ? "operator" : row.source.origin === "import" ? "import" : row.source.origin === "conversation" ? "conversation" : row.source.origin === "decision" ? "decision" : row.source.stageId,
    ...(row.source.origin === "import" ? { importSource: { candidate: row.source.candidate, occurrences: row.source.occurrences, engine: row.source.engine, sha256: row.source.sha256, importId: row.source.importId } } : {}),
    fresh: now - Date.parse(row.createdAt) < DAY_MS, changedAt: row.changedAt,
    ...(row.curatedAt ? { curatedAt: row.curatedAt } : {}),
    ...(row.keptByOperatorAt ? { keptByOperatorAt: row.keptByOperatorAt } : {}),
    ...(row.note ? { note: row.note } : {}), ...(row.where ? { where: row.where } : {}), ...(row.against ? { against: row.against } : {}),
    ...(row.expiresAt ? { expiresAt: row.expiresAt } : {}), ...(row.covers?.length ? { covers: row.covers } : {}), ...(row.replaces?.length ? { replaces: row.replaces } : {}),
    ...(row.holdsOver?.length ? { holdsOver: row.holdsOver } : {}),
    ...(row.linked?.length ? { linked: row.linked } : {}), ...(row.conflictsWith?.length ? { conflictsWith: row.conflictsWith } : {}),
    ...(row.movedFrom ? { movedFrom: row.movedFrom } : {}), ...(row.splitFrom ? { splitFrom: row.splitFrom } : {}),
  };
}

/** The rules window: every scope the project reads or wrote, with what left each. */
export function projectView(project: string, now = Date.now()): RoleMemoryProjectView {
  return withViewerOperation("role-memory.view", () => performanceSpans.sync("memory.project-view", () => projectViewMemo(project, now)));
}

/** Read the profile's rules, for its state and for a new summary, without constructing the
 * rule window's provenance, retired rules, task counts or curator history. */
export function projectProfileView(project: string, now = Date.now()): ProfileRulesView {
  // The full view memo and its reader can belong to an in-flight history
  // snapshot. Derive this basis independently, including the scope keys.
  const context = projectViewContext(project, now, false);
  const memo = profileBases.get(context.memoKey);
  if (memo?.stamp === context.version().stamp) {
    profileBases.delete(context.memoKey); profileBases.set(context.memoKey, memo);
    return memo.value;
  }
  joinMovedScopes(undefined, profileScopeKeys);
  const before = context.version().stamp;
  const wanted = [...profileScopeKeys().filter(scope => (scopeProject(scope) === context.canonical || isCrossProjectRoleScope(scope)) && scopeKind(scope) === "role").sort(),
    projectScope(context.canonical), MACHINE_SCOPE];
  const basis = activeProfileBasis(wanted);
  const scopes: ProfileRulesView["scopes"] = wanted.map(scope => ({ scope, kind: scopeKind(scope), roleId: scopeRole(scope), active: basis.get(scope)! }));
  if (swarmRulesEnabled()) for (const role of SWARM_ROLE_IDS) {
    scopes.push({ scope: swarmScope(role), kind: "swarm", roleId: role,
      active: swarmRulesForRole(role).map(({ id, changedAt, rule, why }) => ({ id, changedAt, rule, why })) });
  }
  if (context.version().stamp !== before) throw new StateSnapshotChangedError();
  const value = freezeProjectView({ project: context.canonical, enabled: context.enabled, scopes });
  const bytes = Buffer.byteLength(JSON.stringify(value));
  profileBases.delete(context.memoKey);
  if (bytes <= PROJECT_VIEW_MEMO_BYTES) profileBases.set(context.memoKey, { stamp: before, bytes, value });
  let total = [...profileBases.values()].reduce((sum, entry) => sum + entry.bytes, 0);
  while (profileBases.size > PROJECT_VIEW_MEMO_ENTRIES || total > PROJECT_VIEW_MEMO_BYTES) {
    const oldest = profileBases.keys().next().value!;
    total -= profileBases.get(oldest)!.bytes; profileBases.delete(oldest);
  }
  return value;
}

/** Production readers yield between bounded history slices on cold and revised views. */
export async function projectViewAsync(project: string, now = Date.now()): Promise<RoleMemoryProjectView> {
  return withViewerOperation("role-memory.view", () => projectViewAsyncMemo(project, now));
}

/** A curator needs the rule evidence and scope revision independently of the
 * operator panel's retained passes, sweep counts and scheduling state. */
export async function curatorScopeViews(project: string, scope: string | null, now: number, signal?: AbortSignal): Promise<ScopeView[]> {
  return (await projectViewAsyncMemo(project, now, scope, signal)).scopes;
}

type ProfileBasisMemo = { stamp: string; bytes: number; value: ProfileRulesView };
type ProjectViewMemo = { stamp: string; guard: string; from: number; until: number; bytes: number; value: RoleMemoryProjectView };
// One LRU across Next server bundles, bounded by both entries and serialized
// bytes. It owns only rendered views; scope histories never enter this memo.
const projectViewOwner = globalThis as typeof globalThis & { __llvProjectViews?: Map<string, ProjectViewMemo>; __llvProfileBases?: Map<string, ProfileBasisMemo> };
const projectViews = projectViewOwner.__llvProjectViews ??= new MeasuredCache<string, ProjectViewMemo>("project-views", "memory/roleStore", entry => entry.bytes, "encoded-json");
// This cache contains only bases read through the independent profile reader.
const profileBases = projectViewOwner.__llvProfileBases ??= new MeasuredCache<string, ProfileBasisMemo>("profile-bases", "memory/roleStore", entry => entry.bytes, "encoded-json");
const PROJECT_VIEW_MEMO_BYTES = 8 * 1024 * 1024;
const PROJECT_VIEW_MEMO_ENTRIES = 16;
function freezeProjectView<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeProjectView(child);
    Object.freeze(value);
  }
  return value;
}
function timedProjectView(value: RoleMemoryProjectView, now: number): RoleMemoryProjectView {
  const curation = value.curation;
  return { ...value, ...(curation ? { curation: { ...curation,
    nextAt: curation.nextAt && Date.parse(curation.nextAt) < now ? new Date(now).toISOString() : curation.nextAt } } : {}) };
}
type ProjectViewVersion = { stamp: string; other: string; memoryRevision: number | undefined };
function projectViewContext(project: string, now: number, allowCachedView = true, curatorScope?: string | null): {
  canonical: string; file: string; memoKey: string; guard: string; enabled: boolean;
  version: () => ProjectViewVersion; hit: RoleMemoryProjectView | null;
} {
  const canonical = canonicalProject(project);
  const file = statePath("state.sqlite");
  const memoKey = curatorScope === undefined ? `${file}:${canonical}` : JSON.stringify([file, canonical, curatorScope]);
  const settingsFile = seatTickSettingsPath();
  const fileStamp = (filename: string) => {
    try { const stat = fs.statSync(filename, { bigint: true }); return `${filename}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}`; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return `${filename}:missing`; throw error; }
  };
  // The fast guard observes peer commits before checking collection revisions.
  // File settings can change independently of SQLite.
  // A relocated settings store has its own SQLite authority.
  const settingsDatabase = path.join(path.dirname(settingsFile), "state.sqlite");
  const swarm = swarmRulesEnabled();
  const guard = `${roleViewVersion()}:${settingsDatabase === file ? "" : stateDatabaseSignature(settingsDatabase)}:${[projectStoreSignature("project-aliases.json", path.dirname(file)), ...[path.join(path.dirname(file), "memory-source.json"), settingsFile].map(fileStamp)].join("|")}:${process.env.LLV_ROLE_MEMORY}:${swarm}`;
  const memo = allowCachedView ? projectViews.get(memoKey) : undefined;
  if (memo?.guard === guard && now >= memo.from && now < memo.until) {
    projectViews.delete(memoKey); projectViews.set(memoKey, memo);
    return { canonical, file, memoKey, guard, enabled: roleMemoryEnabled(), version: () => ({ stamp: "", other: "", memoryRevision: undefined }), hit: timedProjectView(memo.value, now) };
  }
  const enabled = roleMemoryEnabled();
  // The selector tells the kill switch from the engines position, which the view names apart.
  const selector = roleMemorySelectorEnabled();
  const version = (): ProjectViewVersion => {
    const memoryRevision = roleMemoryCollection()?.revision();
    const ruleInputs = `${databaseFileIdentity(file)}:${enabled}:${selector}:${swarmRulesEnabled()}:${JSON.stringify(projectAliasSnapshot().aliases)}`;
    const other = curatorScope === undefined
      ? `${ruleInputs}:${curationRevision()}:${JSON.stringify(effectiveCurationSetting(readSeatTickSettings(canonical)))}` : ruleInputs;
    return { memoryRevision, other, stamp: `${other}|memory:${memoryRevision}` };
  };
  const revision = version().stamp;
  if (memo?.stamp === revision && now >= memo.from && now < memo.until) {
    memo.guard = guard;
    projectViews.delete(memoKey); projectViews.set(memoKey, memo);
    return { canonical, file, memoKey, guard, enabled, version, hit: timedProjectView(memo.value, now) };
  }
  return { canonical, file, memoKey, guard, enabled, version, hit: null };
}

function projectViewMemo(project: string, now: number): RoleMemoryProjectView {
  const context = projectViewContext(project, now);
  if (context.hit) return context.hit;
  joinMovedScopes();
  const buildRevision = context.version();
  const all = projectViewRows(context.canonical);
  return buildProjectView(context, now, buildRevision, all);
}

async function projectViewAsyncMemo(project: string, now: number, curatorScope?: string | null, signal?: AbortSignal): Promise<RoleMemoryProjectView> {
  signal?.throwIfAborted();
  const context = projectViewContext(project, now, true, curatorScope);
  if (context.hit) return context.hit;
  if (curatorScope === undefined) joinMovedScopes();
  else await waitForStateLock("memory.curation-scope-succession", joinMovedScopes, { signal });
  const buildRevision = context.version();
  const all = await projectViewRowsCooperatively(context.canonical, curatorScope, signal);
  return performanceSpans.sync("memory.project-view", () => buildProjectView(context, now, buildRevision, all, curatorScope));
}

function buildProjectView(context: ReturnType<typeof projectViewContext>, now: number, buildRevision: ProjectViewVersion, all: RoleMemoryRow[], curatorScope?: string | null): RoleMemoryProjectView {
  const { canonical, file, memoKey, guard, enabled, version } = context;
  const resolve = scopeResolver();
  const rulesById = new Map<string, RoleMemoryRule>();
  const scopesByKey = new Map<string, RoleMemoryScopeRow>();
  const leftByScope = new Map<string, RoleMemoryRule[]>();
  let until = Infinity;
  for (const row of all) {
    if (row.kind === "scope") scopesByKey.set(row.scope, row);
    if (row.kind !== "rule") continue;
    rulesById.set(row.id, row);
    const boundary = Date.parse(row.createdAt) + DAY_MS;
    if (boundary > now) until = Math.min(until, boundary);
    if (row.state !== "active" && !row.versionOf) {
      const scope = resolve(row.scope), list = leftByScope.get(scope) ?? [];
      list.push(row); leftByScope.set(scope, list);
    }
  }
  const ruleTasks = curatorScope === null ? () => 0 : taskCounter(all, rulesById);
  const wanted = curatorScope ? [curatorScope] : [...all.flatMap((row) => row.kind === "scope" && (scopeProject(row.scope) === canonical || isCrossProjectRoleScope(row.scope)) && scopeKind(row.scope) === "role" ? [row.scope] : []).sort(),
    projectScope(canonical), MACHINE_SCOPE];
  const scopes: ScopeView[] = wanted.map((scope) => {
    const held = scopesByKey.get(scope);
    const active = (held?.active ?? []).flatMap((id) => { const found = rulesById.get(id); return found ? [found] : []; });
    const left = (leftByScope.get(scope) ?? [])
      .sort((a, b) => b.changedAt.localeCompare(a.changedAt));
    const revisions = curationRevisions(active.length || left.length ? held?.history ?? [] : [], rulesById);
    const render = (row: RoleMemoryRule) => {
      const review = revisions.curatorByRule.get(row.id);
      return view(row, now, rulesById, ruleTasks(row.id), revisions.agent.get(row.id),
        Math.max(revisions.curator, review?.revision ?? 0), review?.order);
    };
    return {
      scope, kind: scopeKind(scope), roleId: scopeRole(scope), revision: held?.revision ?? 0,
      ...(curatorScope !== undefined && held?.curationCheckpoint ? { curationCheckpoint: held.curationCheckpoint } : {}),
      chars: scopeChars(active), bound: scopeBound(scope),
      addedToday: active.filter((row) => now - Date.parse(row.createdAt) < DAY_MS).length,
      active: active.map(render), left: left.map(render),
    };
  });
  if (curatorScope === undefined && swarmRulesEnabled()) for (const role of SWARM_ROLE_IDS) {
    const active = swarmRulesForRole(role);
    scopes.push({ scope: swarmScope(role), kind: "swarm", roleId: role, revision: 0, chars: scopeChars(active), bound: SWARM_ROLE_BOUND, addedToday: 0,
      active: active.map(row => ({ ...view(row, now, rulesById, 0), fresh: false, awaitingCuration: false })), left: [] });
  }
  const value = { project: canonical, enabled, ...(!enabled && roleMemorySelectorEnabled() ? { pausedBy: "memorySource" as const } : {}), scopes,
    ...(curatorScope === undefined ? { curation: curationView(canonical, now, all.flatMap(row => row.kind === "scope" ? [row] : []), false) } : {}) };
  const completed = version();
  if (completed.stamp !== buildRevision.stamp) {
    if (completed.other !== buildRevision.other
      || !projectViewUnaffectedByChanges(canonical, buildRevision.memoryRevision, completed.memoryRevision, all, curatorScope)
      || version().stamp !== completed.stamp) throw new StateSnapshotChangedError();
  }
  const bytes = Buffer.byteLength(JSON.stringify(value));
  projectViews.delete(memoKey);
  freezeProjectView(value);
  if (bytes <= PROJECT_VIEW_MEMO_BYTES) projectViews.set(memoKey, { stamp: completed.stamp, guard, from: now, until, bytes, value });
  let total = [...projectViews.values()].reduce((sum, entry) => sum + entry.bytes, 0);
  while (projectViews.size > PROJECT_VIEW_MEMO_ENTRIES || total > PROJECT_VIEW_MEMO_BYTES) {
    const oldest = projectViews.keys().next().value!;
    total -= projectViews.get(oldest)!.bytes; projectViews.delete(oldest);
  }
  return timedProjectView(value, now);
}

/** What each stage attempt of a project left, for the line under its report on the card. */
export function stageLessons(project: string): StageLessonView[] {
  const canonical = canonicalProject(project);
  const resolved = new Map<string, string>();
  const projectOf = (key: string) => { let found = resolved.get(key); if (found === undefined) resolved.set(key, found = canonicalProject(key)); return found; };
  // Lesson requests alone, then only the rules the shown ones name.
  return roleRowsWithPrefix("q:").flatMap((row) => row.kind === "request" && projectOf(row.project) === canonical ? [row] : [])
    .sort((a, b) => b.at.localeCompare(a.at)).slice(0, 400)
    .map((row) => ({
      pipelineId: row.pipelineId, stageId: row.stageId, attempt: row.attempt, none: row.none, ...(row.rewrote ? { rewrote: row.rewrote } : {}),
      rules: (row.rewrote ? [row.rewrote] : row.ruleIds).flatMap((id) => {
        const found = rule(id);
        return found ? [{ id, rule: found.rule, scope: scopeKind(found.scope), roleId: scopeRole(found.scope) }] : [];
      }),
    }));
}

/* Lesson text stays on this machine. The instruction in every prompt asks for
   that; these are the checks behind it at the boundaries where text leaves a
   stage: the next stage's prompt and the files composed for it, the linked
   board's wire, the bridge and issue reports, and the publication privacy
   gate, for the controller's push and for every agent's own. Every stored
   rule and why counts, active or not; the record itself is untouched.

   Each check fails closed. A store that exists and cannot be read names no
   lesson to look for, so the work that would carry text out is refused with
   LESSON_PRIVACY_UNAVAILABLE instead of sent unchecked; a store never
   created holds no lesson and refuses nothing. */

/** What a stored lesson becomes in outgoing text. */
export const WITHHELD_LESSON = "[learned rule]";

const UNREADABLE = "role memory could not be read, so its learned rules cannot be kept out of outgoing text; nothing was sent. Repair or restore state.sqlite, or set LLV_ROLE_MEMORY=off and remove the role_memory rows";

function unreadableRoleMemory(error: unknown): RoleMemoryRefusal {
  const failure = privacyFailureOf(error, "store-unreadable");
  console.warn(`[role-memory] privacy store read failed: ${failure}`);
  return new RoleMemoryRefusal("LESSON_PRIVACY_UNAVAILABLE", `${UNREADABLE}; cause: ${failure}`, { cause: new PrivacyWorkError(failure) });
}

/** The text of every stored rule, or a refusal that quotes nothing a row
 * holds. Rule rows are the only rows that hold lesson text; scope rows and
 * the history they retain are not read. */
function readableRuleTexts(): ReturnType<typeof storedRuleTexts> {
  try {
    return roleMemoryCollection() ? storedRuleTexts() : [];
  } catch (error) {
    throw unreadableRoleMemory(error);
  }
}

function lessonTextsOf(all: ReturnType<typeof storedRuleTexts>): string[] {
  const texts = new Set<string>();
  const publicText = publicSwarmTextMatcher();
  for (const row of all) {
    if (!publicText(row.rule) && lessonPatternSource(row.rule)) texts.add(row.rule);
    if (lessonPatternSource(row.why as string)) texts.add(row.why as string);
  }
  return [...texts].sort((a, b) => b.length - a.length);
}

/** Every stored rule and why, longest first. Throws LESSON_PRIVACY_UNAVAILABLE when the store cannot be read. */
export function storedLessonTexts(): string[] {
  return lessonTextsOf(readableRuleTexts());
}

type MatcherCache = { key: string; index: LessonIndex };
const matcherHost = globalThis as typeof globalThis & { __delegatusLessonMatcher?: MatcherCache };
let privacyPhase: ((phase: "compile" | "match") => void) | undefined;
/** Installed only by the leased worker; carries static phase names, never text. */
export function observeLessonPrivacyPhase(observer: typeof privacyPhase) { privacyPhase = observer; }
function privacyWork<T>(phase: "compile" | "match", work: () => T): T {
  privacyPhase?.(phase);
  return withViewerOperation(`memory.privacy.${phase}`, () => performanceSpans.sync(`privacy.${phase}`, work));
}
/** The readable store revision and file identity, without cloning its rows. */
const privacyRevisionHost = globalThis as typeof globalThis & {
  __llvLessonPrivacyRevision?: { file: string; signature: string; revision: string };
};
export function storedLessonRevision(): string {
  try {
    const file = statePath("state.sqlite");
    const identity = () => {
      const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
      return stat ? `${stat.dev}:${stat.ino}:${stat.ctimeNs}` : "absent";
    };
    const signature = `${identity()}:${stateDatabaseSignature(file)}`;
    const cached = privacyRevisionHost.__llvLessonPrivacyRevision;
    if (cached?.file === file && cached.signature === signature) return cached.revision;
    const held = roleMemoryCollection();
    const revision = held ? privacyRuleRevision() : "";
    if (`${identity()}:${stateDatabaseSignature(file)}` === signature) privacyRevisionHost.__llvLessonPrivacyRevision = { file, signature, revision };
    return revision;
  } catch (error) { throw unreadableRoleMemory(error); }
}

/** The index of every stored lesson's words, cached for this store signature.
 * Building it compiles no pattern. */
function storedLessonMatchers(): LessonIndex {
  const signature = storedLessonRevision();
  if (matcherHost.__delegatusLessonMatcher?.key === signature) return matcherHost.__delegatusLessonMatcher.index;
  return privacyWork("compile", () => compileStoredLessonMatchers(signature));
}
function compileStoredLessonMatchers(signature: string): LessonIndex {
  const all = readableRuleTexts();
  if (matcherHost.__delegatusLessonMatcher?.key !== signature) {
    const index = buildLessonIndex(lessonTextsOf(all));
    if (storedLessonRevision() !== signature) throw new RoleMemoryRefusal("LESSON_PRIVACY_UNAVAILABLE", UNREADABLE, { cause: new PrivacyWorkError("store-changed") });
    matcherHost.__delegatusLessonMatcher = { key: signature, index };
    if (index.skipped) console.warn(`stored-lesson matcher skipped ${index.skipped} oversized or uncompilable lesson text(s)`);
  }
  return matcherHost.__delegatusLessonMatcher.index;
}

/** The exact per-lesson patterns that can occur in `text`: every stored
 * lesson whose words are all there, longest first. Report hints scan these
 * one by one and keep their ordering and overlaps. */
export function storedLessonPatternsIn(text: string): readonly RegExp[] {
  const index = storedLessonMatchers();
  return privacyWork("match", () => lessonPatternsIn(index, text));
}

/** Merge matches on the original text: earliest start wins, and a tie goes
    to the first (longest-first) lesson. Replacing lesson by lesson would
    change overlapping matches and could match across an inserted placeholder. */
function withholdLessons(text: string, index: LessonIndex): string {
  if (!text) return text;
  const matchers = lessonPatternsIn(index, text);
  if (!matchers.length) return text;
  const matches = matchers.map(matcher => {
    matcher.lastIndex = 0;
    return matcher.exec(text);
  });
  const pieces: string[] = [];
  let end = 0;
  while (true) {
    let next: RegExpExecArray | null = null;
    for (const match of matches) if (match && (!next || match.index < next.index)) next = match;
    if (!next) break;
    pieces.push(text.slice(end, next.index), WITHHELD_LESSON);
    end = next.index + next[0].length;
    for (let i = 0; i < matches.length; i += 1) {
      if (matches[i] && matches[i]!.index < end) {
        matchers[i].lastIndex = end;
        matches[i] = matchers[i].exec(text);
      }
    }
  }
  if (!pieces.length) return text;
  pieces.push(text.slice(end));
  return pieces.join("");
}

/** Class-only reports need existence, including a lesson equal to the marker. */
export function hasStoredLesson(text: string): boolean {
  const index = storedLessonMatchers();
  return privacyWork("match", () => lessonPatternsIn(index, text).some(pattern => {
    pattern.lastIndex = 0;
    return pattern.test(text);
  }));
}

/** The text with every stored lesson it quotes withheld. */
export function withoutStoredLessons(text: string): string {
  if (!text) return text;
  const index = storedLessonMatchers();
  return privacyWork("match", () => withholdLessons(text, index));
}

/** withoutStoredLessons over every text a record holds, however deep; the
    record itself when none quotes a lesson. */
export function withoutStoredLessonsIn<T>(value: T, options: { requireComplete?: boolean } = {}): T {
  const matchers = storedLessonMatchers();
  const incomplete = () => {
    if (options.requireComplete && matchers.skipped) throw new RoleMemoryRefusal("LESSON_PRIVACY_UNAVAILABLE", "a stored lesson could not be compiled by the privacy matcher; nothing was sent");
  };
  incomplete();
  if (!matchers.lessons.length) return value;
  const walk = (item: unknown): unknown => {
    if (typeof item === "string") return withholdLessons(item, matchers);
    if (Array.isArray(item)) {
      const mapped = item.map(walk);
      return mapped.some((entry, index) => entry !== item[index]) ? mapped : item;
    }
    if (item && typeof item === "object") {
      let changed = false;
      const mapped = Object.fromEntries(Object.entries(item).map(([key, entry]) => {
        const next = walk(entry);
        if (next !== entry) changed = true;
        return [key, next];
      }));
      return changed ? mapped : item;
    }
    return item;
  };
  const filtered = privacyWork("match", () => walk(value) as T);
  // A pattern is compiled when its lesson first comes up; one the engine refuses is found here.
  incomplete();
  return filtered;
}

/** Where the stored lessons are kept as the publication gate's known values:
    one path for the installation, rewritten after every lesson. */
export function lessonKnownValuesFile(): string {
  return path.join(statePath("role-memory"), "known-values.txt");
}

/** Publish under the same collection lease and database transaction as rule
    writers. In particular, a reader of the old committed rows cannot restore
    this file after a curator invalidates it but before that apply commits.
    Contention yields immediately; failure leaves publication closed. */
export function refreshLessonKnownValues(): string {
  const file = lessonKnownValuesFile();
  const directory = path.dirname(file);
  try {
    roleMemoryCollection(true)!.patchSync(() => {
      const texts = lessonTextsOf(readableRuleTexts());
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      const temporary = path.join(directory, `.${crypto.randomUUID()}.tmp`);
      try {
        fs.writeFileSync(temporary, texts.length ? `${texts.join("\n")}\n` : "", { encoding: "utf8", mode: 0o600, flag: "wx" });
        fs.renameSync(temporary, file);
      } finally {
        fs.rmSync(temporary, { force: true });
      }
      return { records: [] };
    });
    return file;
  } catch (error) {
    fs.rmSync(file, { force: true });
    throw error instanceof RoleMemoryRefusal ? error : unreadableRoleMemory(error);
  }
}

/** The publication privacy gate's environment for the controller's push:
    every stored lesson as a known value, so a push that carries one is
    refused like any other private value. Throws LESSON_PRIVACY_UNAVAILABLE
    when the store cannot be read. */
export function lessonPublicationEnv(): { LLV_PRIVACY_KNOWN_VALUES_FILE: string } {
  return { LLV_PRIVACY_KNOWN_VALUES_FILE: refreshLessonKnownValues() };
}

/** The same input for an agent's own pushes, through its pre-push hook. The
    path is handed at launch and the file is rewritten after every lesson, so
    a lesson learned while the agent runs is refused too. A store that cannot
    be read leaves no file, and the gate then refuses every push. */
export function agentLessonPublicationEnv(): { LLV_PRIVACY_KNOWN_VALUES_FILE: string } {
  const file = lessonKnownValuesFile();
  if (!fs.existsSync(file)) {
    try { refreshLessonKnownValues(); } catch { /* no file: the gate refuses */ }
  }
  return { LLV_PRIVACY_KNOWN_VALUES_FILE: file };
}
