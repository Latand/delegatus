import { candidateState, candidateById } from "../importCuration";
import { decisionWordDate, persistedMergeEndpoint, recoverDecisionAncestry, roleScopePassLastAt, rulesLeftFor, scopeRowForRewrite } from "../roleViewSource";
import { importCollection, readImportRecord } from "../importStore";
import { prepareImportEdits } from "./importApply";
import { scopeRowWithEntry } from "../roleHistoryRows";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { SqliteStateCollection } from "@/lib/state/sqliteStateStore";
import fs from "node:fs";
import path from "node:path";
import { canonicalProject } from "@/lib/projects/aliases";
import { ROLE_IDS } from "@/lib/roles/types";
import { roleIsClean } from "../eligibility";
import { roleMemoryEnabled, roleMemorySelectorEnabled, swarmRulesEnabled } from "../settings";
import { swarmRulesForRole } from "../swarmPack";
import { archivedRule, isPrinciple, isRuleParent, legacyDecisionPairs, mergeSurvivor, lettersAndDigits, mergedDecisionProvenance, scopeChars,
  coveredThrough, coversReach, heldBack, operatorHeld, operatorWordDate, ruleExpired, sameRule, withoutConflict } from "../roleConsolidate";
import { ruleEnd, taskIdentifier } from "../roleStage";
import { assertGenericRule, problemInput } from "../roleProblems";
import { checkTemporaryRevision, requireTemporaryWrites, canonicalScope, joinMovedScopes, newRuleId, refreshLessonKnownValues, lessonKnownValuesFile, roleMemoryCollection, recoverCuratorWording, RoleMemoryRefusal, versionedRule, rulePrivacyHints } from "../roleStore";
import { decisionRuleSource, LEGATUS_SCOPE } from "./decisionEvidence";
import { scopeBound, scopeKind, scopeProject, scopeRole, isCrossProjectRoleScope } from "../roleScopes";
import { lessonText, lessonTextLength, PRINCIPLE_MAX_CHARS, RULE_LAYERS, RULE_MAX_CHARS, RULE_MIN_CHARS, WHY_MAX_CHARS, type CuratorReason, type RoleMemoryRule, type RoleMemoryRow, type RoleMemoryScopeRow, type RuleLayer, type ProblemInput } from "../roleTypes";
import { claimedDecisionCopy, patchPass, readPass, readPassAuthority, passIsLive, curationCollection, curationOperationId, validCurationOperation, type CurationOperation, type CuratorPass } from "./store";

export interface CurationApply {
  scopes: { scope: string; revision: number; order: string[] }[];
  rewrite?: { id: string; rule: string; why?: string; note: string }[];
  /** `situations` quotes, for `into` and every source, the words of the merged
      rule that state when it applies: a condition nobody can point at is lost. */
  merge?: { into: string; from: string[]; rule: string; why?: string; note: string; situations?: { id: string; text: string }[] }[];
  move?: { id: string; to: string; note?: string }[];
  split?: { id: string; parts: { to: string; rule: string; why?: string }[]; note: string }[];
  archive?: { id: string; reason: CuratorReason | "budget"; against?: string; where?: string; note: string }[];
  reviewArchive?: CurationApply["archive"];
  adopt?: { candidate: string; occurrences: string[]; parts: { to: string; rule: string; why: string }[]; note: string }[];
  drop?: { candidate: string; occurrences: string[]; reason: CuratorReason; where?: string; note: string; forRoom?: boolean }[];
  defer?: { candidate: string; occurrences: string[] }[];
  adoptDecision?: { evidence: string; quote?: string; to: string; rule: string; why: string; note: string }[];
  restore?: string[];
  /** The whole word on a rule's place among the layers: a parent left out is no parent. */
  layer?: { id: string; layer: RuleLayer; parent?: string }[];
  /** Gives a temporary word its end; the standing rules it covers return after it. */
  temporary?: { id: string; until: string; covers?: string[]; note: string }[];
  /** Two rules for two situations that one text cannot hold. */
  link?: { ids: string[]; note: string }[];
  /** A pair the pass could not decide: both stay. With a statement and evidence
      two operator rules go to the seat; `stricter` then holds until the answer. */
  conflict?: (Partial<ProblemInput> & { ids: string[]; note: string; stricter?: string })[];
  problem?: (ProblemInput & { id: string; note: string })[];
}
/** Supplied by the production binding, never decoded from tool arguments. */
export interface CurationOperationContext {
  pass: string;
  conversationId: string;
  project: string;
  requestId: string;
  digest: string;
  assertCurrent: () => void;
}
export function readCurationOperation(context: CurationOperationContext): CurationOperation | null {
  context.assertCurrent();
  const id = curationOperationId(context.pass, context.requestId);
  const row = curationCollection()?.get(`o:${id}`);
  if (!row) return null;
  if (row.kind !== "operation" || row.id !== id || row.pass !== context.pass || row.conversationId !== context.conversationId
    || canonicalProject(row.project) !== canonicalProject(context.project)) {
    refuse("CURATE_CALLER", "the saved operation belongs to another curator authority");
  }
  if (row.digest !== context.digest) refuse("idempotency_conflict", "clientRequestId was already used with different arguments");
  context.assertCurrent();
  return row;
}
export function curationOperationResult(row: CurationOperation) {
  return { operationId: row.id, pass: row.pass, disposition: row.disposition, committedAt: row.committedAt,
    revisions: row.revisions, placeholders: row.placeholders, counts: row.counts, maintenance: row.maintenance };
}
/** One bounded acknowledgement update. Failure leaves conservative pending
 * metadata; it cannot erase or change the committed editorial disposition. */
export function completeCurationMaintenance(context: CurationOperationContext, complete: Partial<CurationOperation["maintenance"]>) {
  context.assertCurrent();
  curationCollection()!.boundedPatch(2, tx => {
    context.assertCurrent();
    const row = readCurationOperation(context);
    if (row) tx.put({ ...row, maintenance: { ...row.maintenance, ...complete } });
  });
}
function refuse(code: string, message: string): never { throw new RoleMemoryRefusal(code, message); }
function note(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 1000) return refuse("CURATE_INVALID", "every editorial change needs a note of 1–1000 characters");
  return value.trim();
}
function text(rule: string, why: string) {
  const r = lessonText(rule), w = lessonText(why);
  if (lessonTextLength(r) < RULE_MIN_CHARS || lessonTextLength(r) > RULE_MAX_CHARS || lessonTextLength(w) > WHY_MAX_CHARS || lettersAndDigits(r) < 16 || lettersAndDigits(w) < 16) refuse("CURATE_INVALID", "rule or why is outside the lesson limits");
  if (taskIdentifier(r)) refuse("LESSON_ABOUT_ONE_TASK", "curator text must hold across tasks without a task identifier");
  return { rule: r, why: w, hints: rulePrivacyHints(`${r}\n${w}`) };
}
function reaches(to: string, from: string) {
  return to === from || to === "machine" || scopeKind(to) === "project" && scopeProject(to) === scopeProject(from)
    || isCrossProjectRoleScope(to) && scopeKind(from) === "role" && scopeRole(to) === scopeRole(from);
}
function noRoleReader(role: string | null) {
  return role && role !== "legatus" && (!(ROLE_IDS as readonly string[]).includes(role) || roleIsClean(role));
}
function evidence(repo: string | null, where: string | undefined) {
  if (!repo || !where) return refuse("CURATE_EVIDENCE", "in-code and in-instructions require a repository file, optionally with a line");
  const relative = where.replace(/:\d+$/, "");
  const root = fs.realpathSync(repo);
  let resolved: string;
  try { resolved = fs.realpathSync(path.resolve(root, relative)); } catch { return refuse("CURATE_EVIDENCE", "evidence file does not exist"); }
  if (path.isAbsolute(relative) || !resolved.startsWith(`${root}${path.sep}`) || !fs.statSync(resolved).isFile()) refuse("CURATE_EVIDENCE", "evidence must name a file inside this repository");
}

type CurationApplyResult = { placeholders: Record<string, string>; counts: CuratorPass["counts"] };
type CurationApplyOptions = { refreshKnownValues?: boolean; operation?: CurationOperationContext };

export function applyCuration(pass: CuratorPass, input: CurationApply, now: string | undefined,
  options: CurationApplyOptions & { operation: CurationOperationContext }): ReturnType<typeof curationOperationResult>;
export function applyCuration(pass: CuratorPass, input: CurationApply, now?: string,
  options?: CurationApplyOptions): CurationApplyResult | ReturnType<typeof curationOperationResult>;
/** The partition, all text and every level boundary are checked before any row is committed. */
export function applyCuration(pass: CuratorPass, input: CurationApply, now = new Date().toISOString(), options: CurationApplyOptions = {}): CurationApplyResult | ReturnType<typeof curationOperationResult> {
  if (!roleMemorySelectorEnabled()) refuse("CURATE_DISABLED", "role memory is switched off");
  const operation = options.operation;
  operation?.assertCurrent();
  const fresh = readPassAuthority(pass.id);
  if (!fresh || !passIsLive(fresh)) refuse("CURATE_ENDED", "this curator pass has ended");
  if (operation) {
    if (operation.pass !== fresh.id || operation.conversationId !== fresh.conversationId || operation.project !== canonicalProject(fresh.project)) refuse("CURATE_CALLER", "operation authority does not own this pass");
    const saved = readCurationOperation(operation);
    if (saved) return curationOperationResult(saved);
  }
  joinMovedScopes(now);
  const allowedScopes = new Set(fresh.scopes.map(canonicalScope));
  if (!input.scopes?.length || input.scopes.length > 64) refuse("CURATE_INVALID", "name 1–64 scopes");
  const held = roleMemoryCollection(true)!;
  const imports = fresh.importBatch ? importCollection(true)! : undefined;
  const operations = operation ? curationCollection(true)! : undefined;
  let result!: CurationApplyResult;
  const prepare = () => {
    const records = new Map<string, RoleMemoryRow>();
    const created = new Map<string, RoleMemoryRule>();
    let remaining = 4096;
    const consume = () => { if (--remaining < 0) refuse("CURATE_BOUND", "curation row budget exceeded"); };
    const tx = {
      reservedIds: new Set(fresh.decisionEvidence?.map(ref => ref.id)),
      get: (key: string) => { consume(); return records.get(key) ?? (key.startsWith("r:") ? created.get(key.slice(2)) : undefined) ?? held.get(key); },
      put: (row: RoleMemoryRow) => { consume(); records.set(row.kind === "rule" ? `r:${row.id}` : row.kind === "scope" ? `s:${row.scope}` : `q:${row.pipelineId}:${row.stageId}:${row.attempt}`, row); },
    };

    operation?.assertCurrent();
    if (JSON.stringify(readPassAuthority(pass.id)) !== JSON.stringify(fresh)) refuse("CURATE_STALE", "the curator pass changed before commit");
    // Only the named scopes are rewritten below, and a scope row holds only
    // its newest entries. The pass's last timestamp in every scope comes from
    // the per-row digest, which covers the whole history.
    const previousAt = Math.max(0, ...[...allowedScopes].flatMap(scope => {
      consume(); const at = roleScopePassLastAt(scope, pass.id); return at === null ? [] : [at];
    }));
    now = new Date(Math.max(Date.parse(now), previousAt + 1)).toISOString();
    const scopes = new Map<string, RoleMemoryScopeRow>();
    const before = new Map<string, RoleMemoryRule>();
    for (const item of input.scopes) {
      if (!allowedScopes.has(item.scope) || scopes.has(item.scope)) refuse("CURATE_SCOPE", "every scope must belong to this pass exactly once");
      const held = tx.get(`s:${item.scope}`);
      const row: RoleMemoryScopeRow = held?.kind === "scope" ? held : { kind: "scope", scope: item.scope, revision: 0, active: [], history: [] };
      if (item.revision !== row.revision) refuse("CURATE_STALE", `${item.scope} is now revision ${row.revision}; read it again`);
      scopes.set(item.scope, row);
      for (const id of row.active) {
        const rule = tx.get(`r:${id}`);
        if (rule?.kind !== "rule" || rule.versionOf || rule.state !== "active" || canonicalScope(rule.scope) !== item.scope) refuse("CURATE_INVALID", "scope has an invalid active row");
        before.set(id, { ...recoverCuratorWording(tx, recoverDecisionAncestry(rule)), scope: item.scope });
      }
    }
    const target = (scope: string) => {
      if (!scopes.has(scope)) refuse("CURATE_SCOPE", "name every source and target scope in this call");
      const role = scopeRole(scope);
      if (noRoleReader(role)) refuse("CURATE_NO_READER", "target role reads no learned rules");
    };
    const get = (id: string) => before.get(id) ?? refuse("CURATE_INVALID", "operation source must be active before this call in a named scope; split placeholders belong only in order, then read the new ids before editing parts");
    const work = new Map([...before].map(([id, rule]) => [id, structuredClone(rule)]));
    const touched = new Set<string>();
    const dispositions = new Set<string>();
    const placeholders: Record<string, string> = {};
    const requireCuratorEdit = (rule: RoleMemoryRule) => {
      if (rule.keptByOperatorAt) refuse("CURATE_KEPT", "the operator returned this rule; keep it whole and active");
      if (operatorHeld(rule)) refuse("CURATE_DECISION", "keep the operator decision active and whole, with its words and its level; only the operator's word changes it");
    };
    const dispose = (id: string, protectedOperation = false) => {
      const rule = get(id);
      if (dispositions.has(id)) refuse("CURATE_PARTITION", "a rule has two dispositions");
      if (protectedOperation && rule.keptByOperatorAt) refuse("CURATE_KEPT", "the operator returned this rule; keep it whole and active");
      dispositions.add(id); touched.add(id); return work.get(id)!;
    };
    if (input.adoptDecision?.length && !roleMemoryEnabled()) refuse("CURATE_DECISION", "role memory is switched off");
    for (const item of input.adoptDecision ?? []) {
      const ref = fresh.decisionEvidence?.find(ref => ref.id === item.evidence);
      if (!ref) refuse("CURATE_DECISION", "decision evidence must belong to this pass");
      const source = decisionRuleSource(ref, item.quote);
      if (!source) refuse("CURATE_DECISION", "the operator evidence changed or is unavailable");
      if (item.to !== LEGATUS_SCOPE && (!("reviewId" in ref) || item.to !== `project:${source.project}`)) {
        refuse("CURATE_SCOPE", "a decision belongs to Legatus or to its form's project");
      }
      target(item.to);
      if (created.has(ref.id) || tx.get(`r:${ref.id}`)) refuse("CURATE_DECISION", "this decision evidence already has a rule");
      const row: RoleMemoryRule = { kind: "rule", id: ref.id, scope: item.to, state: "active",
        ...text(item.rule, item.why), note: note(item.note), source, wordAt: ref.at, createdAt: now, changedAt: now };
      created.set(row.id, row);
      work.set(row.id, row);
      placeholders[`decision:${ref.id}`] = row.id;
    }
    // An imported rule is lasting: repeating a temporary one must not end with it.
    const lasting = new Map([...work].filter(([, rule]) => !rule.expiresAt));
    const importRows = prepareImportEdits(fresh, input, now, { work: lasting, created, placeholders, newId: () => newRuleId(tx), target, text, note, evidence: where => evidence(fresh.repoDir, where) });
    for (const [id, rule] of lasting) work.set(id, rule);
    // Older clients paired restore with archive to record a sweep decision.
    // Normalize that pair before any state transition or departure accounting.
    const restores = new Set(input.restore);
    if (restores.size !== (input.restore?.length ?? 0)) refuse("CURATE_PARTITION", "restore ids must be distinct archived rules");
    const reviews = [...(input.reviewArchive ?? []), ...(input.archive ?? []).filter(item => restores.has(item.id))];
    const archives = (input.archive ?? []).filter(item => !restores.has(item.id));
    const reviewIds = new Set(reviews.map(item => item.id));
    if (reviewIds.size !== reviews.length || input.reviewArchive?.some(item => restores.has(item.id))
      || input.rewrite?.some(item => reviewIds.has(item.id))) {
      refuse("CURATE_PARTITION", "an archive review needs one disposition");
    }
    const restoredIds = [...restores].filter(id => !reviewIds.has(id));
    for (const id of [...restoredIds, ...reviewIds]) {
      if (work.has(id)) refuse("CURATE_PARTITION", "restore ids must be distinct archived rules");
      const row = tx.get(`r:${id}`);
      if (row?.kind !== "rule" || row.versionOf || row.state !== "archived" || row.reason === "deleted" || !scopes.has(canonicalScope(row.scope))) refuse("CURATE_RESTORE", "restore must name an archived non-version rule in a named scope, except operator removals");
      if (reviewIds.has(id)) {
        const archived = recoverDecisionAncestry(row);
        before.set(id, archived);
        work.set(id, { ...archived, scope: canonicalScope(row.scope) });
        continue;
      }
      const successor = row.reason === "contradicted" && row.against ? work.get(row.against) ?? tx.get(`r:${row.against}`) : undefined;
      if (successor?.kind === "rule" && successor.state === "active" && successor.replaces?.includes(id)) {
        if (operatorHeld(successor)) refuse("CURATE_RESTORE", "the operator's word replaced this rule; only the operator can bring it back");
        if (work.has(successor.id)) work.set(successor.id, { ...work.get(successor.id)!, replaces: successor.replaces.filter(item => item !== id) });
      }
      const restored = recoverCuratorWording(tx, recoverDecisionAncestry(row));
      before.set(id, restored); work.set(id, { ...restored, scope: canonicalScope(row.scope), state: "active", sweepReviewedAt: undefined, reason: undefined, mergedInto: undefined, mergedAt: undefined, against: undefined, where: undefined }); touched.add(id);
    }
    for (const item of input.rewrite ?? []) {
      const rule = get(item.id); requireCuratorEdit(rule); note(item.note);
      if (touched.has(item.id)) refuse("CURATE_PARTITION", "a rule has two text edits");
      work.set(item.id, { ...work.get(item.id)!, ...text(item.rule, item.why ?? rule.why), note: item.note }); touched.add(item.id);
    }
    const source = (id: string) => work.get(id) ?? held.get(`r:${id}`);
    // A rule is out of force only through the rule that holds it back, by id:
    // folding it into other text would let it back in or take that text out.
    const covered = new Map([...work.values()].flatMap(rule => heldBack(rule, now!, source).map(id => [id, rule.id] as const)));
    const requireUncovered = (id: string) => {
      if (covered.has(id)) refuse("CURATE_TEMPORARY", `${covered.get(id)} holds this rule back for now; keep the rule whole until that ends`);
    };
    // A level without a project, on either side, is judged by reach alone.
    const staysInProject = (from: string, to: string) => {
      const own = scopeProject(canonicalScope(from)), wanted = scopeProject(to);
      if (own && wanted && own !== wanted) refuse("CURATE_PROJECTS", "a rule never moves into another project; each project keeps its own");
    };
    const moved = new Set<string>();
    for (const item of input.move ?? []) {
      const rule = get(item.id); requireCuratorEdit(rule); target(item.to); staysInProject(rule.scope, item.to); note(item.note);
      if (moved.has(item.id) || dispositions.has(item.id)) refuse("CURATE_PARTITION", "a rule has two moves");
      work.set(item.id, { ...work.get(item.id)!, scope: item.to, movedFrom: rule.scope, note: note(item.note) }); moved.add(item.id); touched.add(item.id);
    }
    for (const item of input.split ?? []) {
      const rule = dispose(item.id, true); requireCuratorEdit(rule); requireUncovered(item.id); note(item.note);
      if (moved.has(item.id) || (input.rewrite ?? []).some(edit => edit.id === item.id) || item.parts.length < 2) refuse("CURATE_PARTITION", "split needs at least two parts and one source disposition");
      item.parts.forEach((part, index) => {
        target(part.to); staysInProject(get(item.id).scope, part.to);
        if (scopeKind(rule.scope) === "role" && scopeKind(part.to) !== "role") note(item.note);
        const fields = text(part.rule, part.why ?? rule.why);
        if (!index) work.set(item.id, { ...rule, ...fields, scope: part.to, note: item.note, movedFrom: rule.scope });
        else {
          const id = newRuleId(tx);
          const row: RoleMemoryRule = { ...rule, ...fields, id, scope: part.to, createdAt: now, changedAt: now, versions: [], splitFrom: rule.id, splitAt: now, note: item.note };
          if (row.rule !== rule.rule || row.why !== rule.why) {
            row.revisedBy = row.wordingRevision = { by: "curator", at: now };
          }
          // A new part has left nothing yet: the source's departures stay the source's.
          delete row.keptByOperatorAt; delete row.versionOf; delete row.departures;
          // Its first part may still be the principle; this one is layered on its own text.
          if (row.layer === "principle") delete row.layer;
          delete row.replaces; delete row.linked; delete row.conflictsWith; delete row.holdsOver; delete row.problem;
          created.set(id, row); work.set(id, row); placeholders[`split:${item.id}:${index}`] = id;
        }
      });
    }
    for (const item of input.split ?? []) {
      const row = work.get(item.id)!;
      work.set(item.id, { ...row, splitChildren: [...row.splitChildren ?? [], ...item.parts.slice(1).map((_, index) => placeholders[`split:${item.id}:${index + 1}`])] });
    }
    const links = (field: "covers" | "replaces" | "linked" | "conflictsWith" | "holdsOver", rules: readonly RoleMemoryRule[]) => {
      const own = new Set(rules.map(rule => rule.id));
      const ids = [...new Set(rules.flatMap(rule => rule[field] ?? []))].filter(id => !own.has(id));
      return ids.length || rules[0][field] ? { [field]: ids } : {};
    };
    const showsSituations = (item: NonNullable<CurationApply["merge"]>[number], rules: readonly RoleMemoryRule[]) => {
      const shown = item.situations!.map(entry => ({ id: placeholders[entry.id] ?? entry.id, text: lessonText(entry.text) }));
      const merged = lessonText(item.rule);
      if (shown.length !== rules.length || rules.some(rule => !shown.some(entry => entry.id === rule.id))
        || shown.some(entry => lettersAndDigits(entry.text) < 3 || !merged.includes(entry.text) || shown.some(other => other !== entry && other.text.includes(entry.text)))) {
        refuse("CURATE_SITUATIONS", "situations must quote from the merged rule a separate condition for the surviving rule and for every source; otherwise keep both rules and link them");
      }
      if (rules.some(rule => rule.scope !== rules[0].scope)) refuse("CURATE_SITUATIONS", "rules for different situations merge only inside one scope");
    };
    /** A copy of a decision the recovery sweep folds back into its original. */
    const recoversDecision = (ids: readonly string[]) => legacyDecisionPairs.some(pair => {
      if (!fresh.decisionArchiveSweep && !fresh.decisionRecoveryCopies?.includes(pair.copy)) return false;
      const ends = [persistedMergeEndpoint(pair.copy), persistedMergeEndpoint(pair.original)];
      return ids.length === 2 && ends.every(id => !!id && ids.includes(id));
    });
    /** The operator's rule may absorb others or join them only as it is: at its
        own level, in the words of their newest rule. Reach and wording beyond
        that need their yes. */
    const keepsOperatorWord = (merged: string, into: RoleMemoryRule, rules: readonly RoleMemoryRule[]) => {
      const words = rules.flatMap(rule => { const at = operatorWordDate(rule, source, decisionWordDate); return at ? [{ rule, at }] : []; });
      if (!words.length || recoversDecision(rules.map(rule => rule.id))) return;
      if (words.some(({ rule }) => (before.get(rule.id) ?? rule).scope !== into.scope)) {
        refuse("CURATE_WIDENS", "the operator's rule moves to a wider level only on the operator's yes; keep both rules and report the pair with conflict {ids, note, statement, evidence}");
      }
      const newest = words.sort((a, b) => a.at.localeCompare(b.at)).at(-1)!.rule;
      if (!sameRule(merged, newest.rule)) refuse("CURATE_DECISION", "a merge keeps the words of the operator's newest rule; when another condition also holds, keep both rules and link them");
    };
    const mergedTargets = new Set<string>();
    for (const item of input.merge ?? []) {
      const into = work.get(item.into) ?? refuse("CURATE_INVALID", "merge target is not active in this call"); note(item.note);
      if (mergedTargets.has(item.into) || dispositions.has(item.into) || (input.rewrite ?? []).some(edit => edit.id === item.into) || !item.from.length || item.from.includes(item.into)) refuse("CURATE_PARTITION", "merge needs a distinct surviving target and sources");
      target(into.scope); mergedTargets.add(item.into);
      const sources = item.from.map(get);
      // A move in this call has already changed the scope of the rule it carries.
      if (new Set([into, ...sources].flatMap(rule => scopeProject(canonicalScope((before.get(rule.id) ?? rule).scope)) ?? [])).size > 1) refuse("CURATE_PROJECTS", "rules of different projects never merge; each project keeps its own");
      if (sources.some(rule => rule.expiresAt !== into.expiresAt)) refuse("CURATE_TEMPORARY", "a temporary rule never merges into one that ends at another time; cover the standing rule instead");
      for (const id of [item.into, ...item.from]) requireUncovered(id);
      keepsOperatorWord(item.rule, into, [into, ...sources]);
      if (item.situations) showsSituations(item, [into, ...sources]);
      for (const id of item.from) {
        if (mergedTargets.has(id)) refuse("CURATE_PARTITION", "every merge target must remain active after this call");
        const from = dispose(id, true);
        if (!reaches(into.scope, from.scope)) refuse("CURATE_NARROWS", "merge must preserve the reach of every source");
        if (scopeKind(from.scope) === "role" && scopeKind(into.scope) !== "role") note(item.note);
        work.set(id, { ...from, state: "merged", reason: "duplicate", mergedInto: item.into, mergedAt: now, note: item.note, ...(item.situations ? { situationMerge: true as const } : {}) });
      }
      const settled = item.from.reduce(withoutConflict, into);
      work.set(item.into, { ...settled, ...mergedDecisionProvenance(into, item.from.map(get)), ...text(item.rule, item.why ?? into.why), note: item.note, ...(item.from.some(id => work.get(id)?.operatorCorrection) ? { operatorCorrection: true as const, correctionAt: now } : {}), mergedFrom: [...(into.mergedFrom ?? []), ...item.from],
        ...links("covers", [into, ...sources]), ...links("replaces", [into, ...sources]), ...links("linked", [into, ...sources]), ...links("conflictsWith", [settled, ...sources]), ...links("holdsOver", [settled, ...sources]) }); touched.add(item.into);
    }
    const reasons: (CuratorReason | "budget")[] = ["task-specific", "stale", "in-code", "in-instructions", "no-reader", "contradicted", "duplicate", "budget"];
    const decisions = [...archives, ...reviews];
    for (const item of decisions) {
      const against = item.against === undefined ? undefined : placeholders[item.against] ?? item.against;
      const counterpart = against === undefined ? undefined : source(against);
      const standing = get(item.id);
      // The operator's newest word holds over their earlier one. A lesson never
      // does, and an ended temporary rule has nothing left to protect.
      const newer = counterpart?.kind === "rule" && operatorWordDate(counterpart, source, decisionWordDate);
      const older = operatorWordDate(standing, source, decisionWordDate);
      const yields = standing.state === "active" && (item.reason === "contradicted" && !!newer && !!older && newer > older
        || item.reason === "stale" && ruleExpired(standing, now));
      if (against !== undefined && (standing.holdsOver?.includes(against) || covered.get(item.id) === against && !(counterpart?.kind === "rule" && counterpart.expiresAt))) {
        refuse("CURATE_CONFLICT", "the operator has not answered which of these two rules holds; keep both until then");
      }
      if (item.reason === "contradicted" && older && !yields) refuse("CURATE_DECISION", "the operator's word stands above a lesson and an earlier word; keep it, or report two operator words with conflict");
      if (standing.state === "active" && counterpart?.kind === "rule") {
        // One rule takes another's place only as its equal: same readers, same
        // authority, same term. Anything else would widen it, or end with it.
        if (item.reason === "contradicted" && canonicalScope(counterpart.scope) !== standing.scope) refuse("CURATE_REPLACES", "a rule replaces another only inside one scope; keep both and record the pair with conflict");
        if (item.reason === "contradicted" && !!newer !== !!older) refuse("CURATE_REPLACES", "a start already says the operator's word stands above a lesson; keep both and record the pair with conflict");
        if ((item.reason === "contradicted" || item.reason === "duplicate") && counterpart.expiresAt !== standing.expiresAt) refuse("CURATE_TEMPORARY", "a temporary rule never takes the place of one that ends at another time; let it cover the standing rule with temporary");
      }
      // A rule leaves as a copy only when each of its readers also reads the
      // other one. An earlier archive keeps the counterpart it was given.
      if (item.reason === "duplicate" && counterpart?.kind === "rule" && (standing.state === "active" || standing.reason !== "duplicate" || against !== standing.against)
        && !reaches(canonicalScope(counterpart.scope), canonicalScope(standing.scope))) {
        refuse("CURATE_NARROWS", "a rule leaves as a duplicate only of one that all its readers also read; a rule of another project or of a narrower level never takes its place");
      }
      // An exception ends; the standing rule it covers has to be there then.
      if (item.reason === "budget" && standing.state === "active") requireUncovered(item.id);
      const rule = dispose(item.id, !yields); if (!yields) requireCuratorEdit(rule);
      if (moved.has(item.id) || mergedTargets.has(item.id) || !reasons.includes(item.reason)) refuse("CURATE_PARTITION", "archive needs one valid disposition");
      note(item.note);
      if (item.where?.startsWith("swarm:")) {
        const role = scopeRole(rule.scope);
        if (item.reason !== "in-instructions" || !swarmRulesEnabled() || !role
          || !swarmRulesForRole(role).some(entry => item.where === `swarm:${entry.id}`)) {
          refuse("CURATE_EVIDENCE", "swarm evidence requires in-instructions and an entry for this role in the receiving pack");
        }
      } else if (item.reason === "in-code" || item.reason === "in-instructions" || item.where) {
        // Recovery may include unrelated projects. Even moving a recovered rule
        // into a shared scope cannot make this host's files evidence for it.
        const original = get(item.id);
        const recoveryScope = Object.entries(fresh.budgetSweepCandidates ?? {}).find(([, ids]) => ids.includes(item.id))?.[0];
        const project = scopeProject(recoveryScope ?? original.scope) ?? original.source.project;
        if (project && project !== "*" && canonicalProject(project) !== canonicalProject(fresh.project)) {
          refuse("CURATE_EVIDENCE", "repository evidence is unavailable for this rule's project; judge it from its text");
        }
        evidence(fresh.repoDir, item.where);
      }
      if ((item.reason === "contradicted" || item.reason === "duplicate") && !item.against) refuse("CURATE_INVALID", "contradiction or duplicate needs an active counterpart");
      if (rule.state === "archived") {
        const sweep = fresh.budgetSweepCandidates?.[rule.scope]?.includes(item.id);
        if ((!sweep || rule.sweepReviewedAt === rule.changedAt) && item.reason === rule.reason && against === rule.against && item.where === rule.where) {
          touched.delete(item.id);
          continue;
        }
        work.set(item.id, { ...rule, reason: item.reason, note: item.note, where: item.where, against,
          ...(sweep ? { sweepReviewedAt: now } : {}) });
      } else {
        work.set(item.id, { ...archivedRule(rule, now, item.reason, true), sweepReviewedAt: undefined, note: item.note, where: item.where, against });
      }
    }
    for (const item of archives) if (item.reason === "contradicted") {
      const kept = work.get(work.get(item.id)!.against!);
      if (kept?.state === "active") work.set(kept.id, { ...kept, replaces: [...new Set([...(kept.replaces ?? []), item.id])] });
    }
    const problems = (input.problem ?? []).filter(item => !fresh.importBatch?.candidates.includes(item.id));
    for (const item of problems) {
      if (get(item.id).state !== "active") refuse("CURATE_PARTITION", "a problem transfer requires an active rule");
      const rule = dispose(item.id, true); requireCuratorEdit(rule);
      if (moved.has(item.id) || mergedTargets.has(item.id) || (input.rewrite ?? []).some(edit => edit.id === item.id)) refuse("CURATE_PARTITION", "problem needs one source disposition");
      work.set(item.id, { ...archivedRule(rule, now, "problem", true), problem: problemInput(item), problemEpisode: `${pass.id}:${now}`, problemDeliveredAt: undefined, note: note(item.note), where: undefined, against: undefined });
    }
    // These three change what a rule relates to and never its text.
    const annotated = new Set<string>();
    const active = (id: string) => {
      const rule = work.get(placeholders[id] ?? id);
      return rule?.state === "active" ? rule : refuse("CURATE_INVALID", "name rules active after this call in a named scope");
    };
    const annotate = (id: string, fields: Partial<RoleMemoryRule>) => { work.set(id, { ...work.get(id)!, ...fields }); annotated.add(id); };
    const pair = (ids: string[]) => {
      if (!Array.isArray(ids) || ids.length !== 2) refuse("CURATE_INVALID", "name exactly two rules");
      const [first, second] = ids.map(active);
      return first.id === second.id ? refuse("CURATE_INVALID", "name two different rules") : [first, second] as const;
    };
    const join = (held: string[] | undefined, id: string) => [...new Set([...(held ?? []), id])];
    if (input.temporary?.length) requireTemporaryWrites();
    const leftFor = input.temporary?.length ? rulesLeftFor([...new Set(input.temporary.map(item => active(item.id).id))], 4096) : undefined;
    for (const item of input.temporary ?? []) {
      const rule = active(item.id), until = ruleEnd(item.until, now); note(item.note);
      if (rule.keptByOperatorAt) refuse("CURATE_KEPT", "the operator returned this rule; keep it whole and active");
      if (rule.expiresAt && rule.expiresAt !== until) refuse("CURATE_TEMPORARY", "this rule already has an end date");
      // The answer adopted in this call is the evidence for its end. An earlier
      // rule of the operator's has none here.
      if (operatorHeld(rule) && rule.expiresAt !== until && !created.has(rule.id)) {
        refuse("CURATE_DECISION", "only the operator's word ends their rule; keep it, or report it beside the rule it opposes with conflict {ids, note, statement, evidence}");
      }
      // A rule that left for this one in the same call would never come back.
      if ([...dispositions].some(id => {
        const left = work.get(id)!;
        return before.get(id)!.state === "active" && (left.mergedInto === rule.id || left.against === rule.id) && left.expiresAt !== until && !ruleExpired(left, now!);
      })) {
        refuse("CURATE_TEMPORARY", "a temporary rule never takes the place of a lasting one; keep that rule active and name it in covers");
      }
      const covers = [...new Set((item.covers ?? []).flatMap(id => coveredThrough(active(id), now!, source).map(row => row.id)))];
      // Nor would one that left for it in an earlier call and still names it.
      const gone = leftFor!.get(rule.id)!.filter(left => !ruleExpired(left, until)
        && !(work.get(left.id)?.state === "active" && covers.includes(left.id)));
      if (gone.length) {
        const merged = gone.some(left => left.state === "merged");
        refuse("CURATE_TEMPORARY", `this rule took the place of lasting rules that would not return after its end: ${gone.map(left => left.id).join(", ")}. Restore them in this call and list them in covers${merged ? "; a merged rule returns only through the operator, so without that keep this rule lasting" : ""}`);
      }
      for (const id of covers) {
        const standing = active(id);
        if (id === rule.id || standing.scope !== rule.scope || coversReach(standing, rule.id, source)) refuse("CURATE_TEMPORARY", "a temporary rule covers another rule of its own scope");
        const older = operatorWordDate(standing, source, decisionWordDate), word = operatorWordDate(rule, source, decisionWordDate);
        if (older && !(word && word > older)) refuse("CURATE_DECISION", "only a newer operator word can stand in for an operator's rule");
      }
      annotate(rule.id, { expiresAt: until, note: note(item.note), covers: [...new Set([...(rule.covers ?? []), ...covers])] });
    }
    for (const item of input.link ?? []) {
      const [first, second] = pair(item.ids); note(item.note);
      const undecided = !!first.conflictsWith?.includes(second.id);
      if (undecided && (first.problem || second.problem)) refuse("CURATE_CONFLICT", "this pair waits for the operator's answer; keep it as reported");
      work.set(first.id, withoutConflict(first, second.id)); work.set(second.id, withoutConflict(second, first.id));
      annotate(first.id, { linked: join(first.linked, second.id) }); annotate(second.id, { linked: join(second.linked, first.id) });
    }
    for (const item of input.conflict ?? []) {
      const [first, second] = pair(item.ids);
      const told = item.statement !== undefined || item.evidence !== undefined || item.stricter !== undefined;
      const words = [first, second].filter(operatorHeld).length;
      // Two operator words that disagree, or one that another level would need.
      if (told && !(words === 2 || words === 1 && first.scope !== second.scope)) refuse("CURATE_CONFLICT", "the seat gets two operator words, or an operator's rule that another level would need; record any other undecided pair with ids and note alone");
      const report = told ? problemInput({ statement: item.statement ?? "", evidence: item.evidence ?? "" }) : undefined;
      const stricter = item.stricter === undefined ? undefined : active(item.stricter);
      if (stricter && stricter.id !== first.id && stricter.id !== second.id) refuse("CURATE_INVALID", "stricter names one of the two rules");
      if (stricter && (words !== 2 || first.scope !== second.scope)) refuse("CURATE_CONFLICT", "one rule holds back another only between two operator words of one scope");
      const recorded = !!first.conflictsWith?.includes(second.id);
      // A pair already reported stays reported once.
      if (recorded && (!report || first.problem || second.problem)) { note(item.note); continue; }
      annotate(first.id, { conflictsWith: join(first.conflictsWith, second.id), note: note(item.note) });
      annotate(second.id, { conflictsWith: join(second.conflictsWith, first.id), note: note(item.note) });
      if (report) annotate(first.problem ? second.id : first.id, { problem: report, problemEpisode: `${pass.id}:${now}`, problemDeliveredAt: undefined });
      if (stricter) {
        const looser = stricter.id === first.id ? second : first;
        if (coversReach(looser, stricter.id, source)) refuse("CURATE_CONFLICT", "the other rule already holds this one back");
        annotate(stricter.id, { holdsOver: join(stricter.holdsOver, looser.id) });
      }
    }
    const lookup = (id: string) => work.get(id) ?? tx.get(`r:${id}`);
    for (const pair of legacyDecisionPairs) {
      if (!fresh.decisionArchiveSweep && !fresh.decisionRecoveryCopies?.includes(pair.copy)) continue;
      // A persisted intermediate is merged, so this call can only edit the
      // terminal row. Follow any new edges from there in the working set.
      const copy = persistedMergeEndpoint(pair.copy);
      if (!copy || !(dispositions.has(copy) || mergedTargets.has(copy))) continue;
      const original = persistedMergeEndpoint(pair.original);
      const priorOriginal = original ? before.get(original) ?? tx.get(`r:${original}`) : undefined;
      if (!claimedDecisionCopy(fresh, pair.copy, priorOriginal?.kind === "rule" ? priorOriginal : undefined, before.get(copy))) continue;
      const survivor = mergeSurvivor(copy, lookup);
      if (!original || survivor?.state !== "active" || survivor.id !== mergeSurvivor(original, lookup)?.id) {
        refuse("CURATE_DECISION", "merge the replacement copy with the corresponding operator decision");
      }
    }
    const layered = new Set<string>();
    for (const item of input.layer ?? []) {
      const id = placeholders[item.id] ?? item.id, rule = work.get(id);
      if (!rule || rule.state !== "active" || layered.has(id) || !RULE_LAYERS.includes(item.layer)) refuse("CURATE_LAYER", "layer names a rule active after this call once, as principle, practice or specific");
      const next: RoleMemoryRule = { ...rule, layer: item.layer };
      if (item.parent) next.parent = placeholders[item.parent] ?? item.parent; else delete next.parent;
      work.set(id, next);
      layered.add(id);
    }
    for (const [id, rule] of work) {
      if (rule.state !== "active" || !rule.layer && !rule.parent) continue;
      let { layer, parent } = rule;
      // What this call wrote must hold. What it only carried along is dropped
      // when an earlier edit elsewhere left it untrue.
      const written = layered.has(id) || touched.has(id) || created.has(id);
      if (layer === "principle" && !isPrinciple(rule)) {
        if (written) refuse("CURATE_LAYER", `a principle fits ${PRINCIPLE_MAX_CHARS} code points and lives in role:*:<role> or machine; name another layer for ${id} in this call`);
        layer = undefined;
      }
      if (parent && layer === "principle") {
        if (layered.has(id)) refuse("CURATE_LAYER", "a principle has no parent");
        parent = undefined;
      }
      if (parent && !isRuleParent(lookup(parent), rule)) {
        if (layered.has(id)) refuse("CURATE_LAYER", "parent must be an active principle that every reader of the rule also reads: in machine, or in role:*:<role> for a rule of that role");
        const survivor = mergeSurvivor(parent, lookup);
        parent = isRuleParent(survivor, rule) ? survivor!.id : undefined;
      }
      if (layer !== rule.layer || parent !== rule.parent) {
        const next: RoleMemoryRule = { ...rule };
        if (layer) next.layer = layer; else delete next.layer;
        if (parent) next.parent = parent; else delete next.parent;
        work.set(id, next);
      }
    }
    const orders = new Map<string, string[]>();
    const ordered = new Set<string>();
    for (const item of input.scopes) {
      const ids = item.order.map(id => placeholders[id] ?? id);
      for (const id of ids) {
        const rule = work.get(id);
        if (rule && noRoleReader(scopeRole(item.scope))) refuse("CURATE_NO_READER", "a role without a learned-rule reader cannot retain active rules");
        if (ordered.has(id) || !rule || rule.state !== "active" || rule.scope !== item.scope) refuse("CURATE_PARTITION", "order must contain each surviving rule once in its final scope");
        ordered.add(id);
      }
      const rules = ids.map(id => work.get(id)!);
      if (scopeChars(rules) > scopeBound(item.scope)) {
        const protectedOverflow = rules.every(operatorHeld);
        if (!protectedOverflow) refuse("CURATE_BOUND", "the resulting scope exceeds its character bound");
      }
      orders.set(item.scope, ids.slice().reverse());
    }
    for (const item of decisions) if (item.reason === "budget") {
      const archived = work.get(item.id)!;
      const survivors = (orders.get(archived.scope) ?? []).map(id => work.get(id)!);
      if (scopeChars([...survivors, archived]) <= scopeBound(archived.scope)) {
        refuse("CURATE_BUDGET", "restore guidance that fits after integration; budget archives require remaining scope pressure");
      }
    }
    for (const [id, rule] of work) {
      checkTemporaryRevision(rule, before.get(id));
      if (rule.state === "active" && !ordered.has(id)) refuse("CURATE_PARTITION", "every active rule needs an order or disposition");
      if (rule.state === "active" && (touched.has(id) || created.has(id))) {
        // A restore replays stored operator guidance, including wording which
        // predates the current authoring checks. Validate newly written text.
        const prior = before.get(id);
        const replay = prior?.state === "archived" && operatorHeld(prior)
          && prior.rule === rule.rule && canonicalScope(prior.scope) === rule.scope;
        if (!replay) assertGenericRule(rule.rule, scopeKind(rule.scope));
      }
      if (rule.against) {
        const against = work.get(rule.against) ?? tx.get(`r:${rule.against}`);
        if (rule.against === id || against?.kind !== "rule" || against.versionOf || against.state !== "active" || !allowedScopes.has(canonicalScope(against.scope))) refuse("CURATE_INVALID", "against must name a rule active after this call");
      }
    }
    // Rank is a change too; keep its prior metadata without manufacturing a text version.
    const changed = new Set([...touched, ...created.keys(), ...annotated]);
    const prior = new Map<string, { id: string; version: string | null; fields: Omit<RoleMemoryRule, "rule" | "why" | "hints"> }>();
    for (const [id, row] of before) {
      if (reviewIds.has(id) && !touched.has(id)) continue;
      const { rule, why, hints, ...fields } = row;
      void hints;
      const next = work.get(id)!;
      if (row.layer !== next.layer || row.parent !== next.parent) changed.add(id);
      const edited = next.rule !== rule || next.why !== why;
      const saved = edited ? versionedRule(tx, row, next, { by: "curator", at: now }) : null;
      tx.put({ ...next, versions: saved?.updated.versions ?? row.versions,
        wordingRevision: saved?.updated.wordingRevision ?? next.wordingRevision,
        revisedBy: saved?.updated.revisedBy ?? (touched.has(id) && row.revisedBy?.by !== "agent" ? { by: "curator", at: now } : row.revisedBy),
        changedAt: now, curatedAt: now });
      prior.set(id, { id, version: saved?.version ?? null, fields });
    }
    for (const [id, original] of created) {
      const next = work.get(id)!;
      const edited = next.rule !== original.rule || next.why !== original.why;
      const revision = edited ? { by: "curator" as const, at: now } : undefined;
      const saved = revision ? versionedRule(tx, original, next, revision) : undefined;
      tx.put({ ...next, ...(saved ? { versions: saved.updated.versions, revisedBy: revision, wordingRevision: revision } : {}),
        curatedAt: now, changedAt: now });
    }
    const counts = { calls: 1, changed: changed.size, rewritten: input.rewrite?.length ?? 0, merged: input.merge?.reduce((n, m) => n + m.from.length, 0) ?? 0, moved: input.move?.length ?? 0, split: input.split?.length ?? 0, archived: archives.length + problems.length, restored: restoredIds.length };
    for (const [scope, row] of scopes) {
      const revision = row.revision + 1;
      const priorMark = row.curationCheckpoint;
      const archiveRound = (priorMark?.archiveRound ?? 0) + (priorMark?.pass === pass.id ? 0 : 1);
      const curationCheckpoint = { pass: pass.id, revision, archiveRound, at: now };
      tx.put(scopeRowWithEntry({ ...row, curationCheckpoint }, { active: orders.get(scope)!, curatedAt: now, revision }, { revision, revisionScope: row.revisionScope ?? scope, at: now, by: "curator", pass: pass.id, ...(scope === input.scopes[0].scope ? { counts } : {}), before: row.active, prior: [...prior.values()].filter(p => canonicalScope(p.fields.scope) === scope), created: [...created.values()].filter(r => r.scope === scope).map(r => r.id), added: [],
        rewritten: [...prior.values()].flatMap(p => p.version && canonicalScope(p.fields.scope) === scope ? [{ id: p.id, version: p.version }] : []),
        moved: (input.move ?? []).filter(m => get(m.id).scope === scope).map(m => ({ id: m.id, from: scope, to: m.to })),
        split: (input.split ?? []).filter(s => get(s.id).scope === scope).map(s => ({ id: s.id, parts: [s.id, ...s.parts.slice(1).map((_, index) => placeholders[`split:${s.id}:${index + 1}`])] })),
        merged: (input.merge ?? []).flatMap(m => m.from.map(from => ({ from, into: m.into }))), archived: [...archives.map(a => a.id), ...problems.map(p => p.id)], restored: restoredIds }, { window: false }));
    }
    result = { placeholders, counts };
    const record = fresh.importBatch ? readImportRecord(fresh.importBatch.importId) : null;
    return { records: [...records.values()], ...(imports ? { companion: { records: [...importRows, ...(record && importRows.length ? [{ ...record, curationDirty: true }] : [])] } } : {}) };
  };
  if (!operation) {
    withViewerOperation("memory.import.curation", () => held.patchSync(prepare, { companion: imports }));
  } else {
    // Prepare under BEGIN IMMEDIATE, after every collection lease is held.
    // The same admitted snapshot validates scope CAS, import occurrences and
    // every other input before any merge; there is no detached plan to trust.
    const memoryRows: RoleMemoryRow[] = [];
    const importRows: unknown[] = [];
    const operationRows: CurationOperation[] = [];
    const patches = [{ collection: held as SqliteStateCollection<unknown>, records: memoryRows as unknown[] },
      { collection: operations as SqliteStateCollection<unknown>, records: operationRows as unknown[] },
      ...(imports ? [{ collection: imports as SqliteStateCollection<unknown>, records: importRows }] : [])];
    try {
      withViewerOperation("memory.import.curation", () => SqliteStateCollection.commitPatchesSync(patches, {
        beforeMerge: () => {
          operation.assertCurrent();
          const saved = readCurationOperation(operation);
          if (saved) { result = saved; return; }
          const prepared = prepare();
          const witness: CurationOperation = { kind: "operation", version: 1,
            id: curationOperationId(operation.pass, operation.requestId), pass: operation.pass,
            conversationId: operation.conversationId, project: operation.project, digest: operation.digest,
            committedAt: now, disposition: "committed", revisions: input.scopes.map(item => ({ scope: item.scope, input: item.revision, result: item.revision + 1 })),
            ...result, maintenance: { counts: "pending", knownValues: "pending", cleanup: "pending" } };
          if (!validCurationOperation(witness)) refuse("CURATE_BOUND", "the operation acknowledgement exceeds its encoded bound");
          // This derived file cannot describe the new transaction yet. Remove
          // it before effects, including the crash window after COMMIT. A
          // rollback can leave regeneration pending; publication stays closed.
          fs.rmSync(lessonKnownValuesFile(), { force: true });
          memoryRows.push(...prepared.records);
          importRows.push(...prepared.companion?.records ?? []);
          operationRows.push(witness);
        },
        beforeCommit: () => operation.assertCurrent(),
      }));
    } catch (error) {
      // Lease/file cleanup can fail after COMMIT. Only the indexed witness
      // proves that this exact request committed; never infer from rule text.
      const saved = readCurationOperation(operation);
      if (!saved) throw error;
      return curationOperationResult(saved);
    }
    if (!operationRows.length) return curationOperationResult(readCurationOperation(operation)!);
  }
  // History is authoritative if the separate counts update is interrupted.
  const maintenance: Partial<CurationOperation["maintenance"]> = { cleanup: "complete" };
  try {
    operation?.assertCurrent();
    const latest = readPass(pass.id);
    if (latest) patchPass(pass.id, { counts: latest.counts });
    maintenance.counts = "complete";
  } catch (error) { if (!operation) throw error; }
  if (options.refreshKnownValues !== false) {
    try { operation?.assertCurrent(); refreshLessonKnownValues(); maintenance.knownValues = "complete"; }
    catch (error) { if (!operation) throw error; }
  }
  if (operation) {
    operation.assertCurrent();
    try { completeCurationMaintenance(operation, maintenance); } catch { /* Durable pending metadata remains authoritative. */ }
    return curationOperationResult(readCurationOperation(operation)!);
  }
  return result;
}

/** Reverse each call, skipping rules with a later writer. History is never removed. */
export function revertCuratorPass(id: string, now = new Date().toISOString(), options: { refreshKnownValues?: boolean } = {}) {
  const pass = readPass(id);
  if (!pass || passIsLive(pass)) refuse("CURATE_LIVE", "only a completed curator pass can be undone");
  if (pass.revertedAt) return { skipped: pass.skipped ?? [], ...importUndoSummary(pass) };
  joinMovedScopes(now);
  const held = roleMemoryCollection(true)!;
  let result: { skipped: string[] } = { skipped: [] };
  // A pass can contain many individually bounded calls. Prepare its whole undo
  // under the collection lease, then persist every changed row atomically.
  held.patchSync(() => {
    // An undo reads and rewrites whole histories, undo payloads included, so
    // each scope it touches is taken with every entry in its row. A scope it
    // changes is stored that way; the drain moves the entries out again.
    const whole = (row: RoleMemoryRow | null) => row?.kind === "scope" ? scopeRowForRewrite(row, now) : row;
    const snapshot = [...new Set(pass.scopes.map(canonicalScope))].flatMap(scope => {
      const row = whole(held.get(`s:${scope}`)); return row?.kind === "scope" ? [row] : [];
    });
    const allHistories = snapshot.flatMap(row => row.kind === "scope" ? row.history.filter(h => h.pass === id).map(h => ({ scope: row.scope, history: h })) : []);
    const histories = allHistories.filter(h => !h.history.revertedAt).sort((a, b) => b.history.at.localeCompare(a.history.at));
    if (!histories.length) {
      result = { skipped: [...new Set(allHistories.flatMap(h => h.history.undoSkipped ?? []))] };
      return { records: [], companion: { records: [{ ...pass, revertedAt: now, skipped: result.skipped }] } };
    }
    const key = (row: RoleMemoryRow) => row.kind === "rule" ? `r:${row.id}` : row.kind === "scope" ? `s:${row.scope}` : `q:${row.pipelineId}:${row.stageId}:${row.attempt}`;
    const rows = new Map<string, RoleMemoryRow | null>(snapshot.map(row => [key(row), row]));
    const changed = new Map<string, RoleMemoryRow>();
    const tx = {
      get: (key: string) => { if (!rows.has(key)) rows.set(key, whole(held.get(key))); return rows.get(key) ?? null; },
      put: (row: RoleMemoryRow) => { rows.set(key(row), row); changed.set(key(row), row); },
    };
    const last = new Map<string, string>();
    for (const { history } of histories.slice().reverse()) for (const rule of [...(history.prior ?? []).map(p => p.id), ...(history.created ?? [])]) last.set(rule, history.at);
    const eligible = new Set([...last].filter(([rule, at]) => {
      const row = tx.get(`r:${rule}`);
      if (row?.kind !== "rule") return false;
      const scope = tx.get(`s:${canonicalScope(row.scope)}`);
      if (scope?.kind !== "scope") return false;
      // An undo has its own write time. Its durable receipt identifies the
      // curator revision restored on this rule, including across restarts.
      if (row.changedAt !== at && !(row.curatedAt === at && scope.history.some(change =>
        change.revertedAt === row.changedAt && !change.undoSkipped?.includes(rule)
        && change.prior?.some(prior => prior.id === rule && prior.fields.curatedAt === at)))) return false;
      const passHistory = scope.history.find(change => change.pass === id && change.at === at);
      if (!passHistory) return false;
      const revision = passHistory.revision;
      // A later write can share the call's timestamp. Scope history proves its order,
      // including writes after a move and another curator's complete active partition.
      const revisionScope = passHistory.revisionScope ?? scope.scope;
      return !scope.history.some(change => {
        if (change.revertedAt && !change.undoSkipped?.includes(rule)) return false;
        const sameRevisionLineage = (change.revisionScope ?? scope.scope) === revisionScope
          || change.revisionScope === scope.revisionScope;
        const later = sameRevisionLineage ? change.revision > revision : change.at > at;
        return later && (
        change.by === "curator" && row.state === "active" || change.prior?.some(prior => prior.id === rule) || change.created?.includes(rule)
        || change.by !== "succession" && change.by !== "transfer" && change.added.includes(rule) || change.merged.some(merge => merge.from === rule || merge.into === rule) || change.archived.includes(rule)
        || change.restored?.includes(rule) || change.rewritten?.some(rewrite => rewrite.id === rule)
        || change.moved?.some(move => move.id === rule) || change.split?.some(split => split.id === rule || split.parts.includes(rule)));
      });
    }).map(([rule]) => rule));
    const orders = new Map<string, string[]>();
    for (const { scope, history } of histories) {
      for (const prior of history.prior ?? []) if (eligible.has(prior.id)) {
        const row = tx.get(`r:${prior.id}`), version = prior.version ? tx.get(`r:${prior.version}`) : row;
        if (row?.kind !== "rule" || version?.kind !== "rule") refuse("CURATE_INVALID", "pass version is unavailable");
        const saved = recoverCuratorWording(tx, { ...prior.fields, rule: version.rule, why: version.why, hints: version.hints });
        checkTemporaryRevision(saved, row);
        const updated = prior.version ? versionedRule(tx, row, saved, { by: "operator", at: now, revertedTo: version.id }).updated : row;
        /* The departure log is append-only: an undo restores the fields and never
           erases a departure; undoing a restore records the rule leaving again. */
        const leaves = prior.fields.state === "archived" && row.state !== "archived";
        const departures = leaves ? [...row.departures ?? [], { at: now, reason: prior.fields.reason ?? "undone", curated: !!row.curatedAt }] : row.departures;
        tx.put({ ...saved, ...(departures ? { departures } : {}),
          ...(prior.fields.operatorCorrection ? { correctionAt: prior.fields.correctionAt ?? prior.fields.changedAt } : {}),
          versions: updated.versions, revisedBy: { by: "operator", at: now, ...(prior.version ? { revertedTo: version.id } : {}) },
          wordingRevision: saved.wordingRevision ?? (saved.revisedBy?.by === "agent" ? saved.revisedBy : undefined), changedAt: now });
      }
      for (const rule of history.created ?? []) if (eligible.has(rule)) {
        const row = tx.get(`r:${rule}`); if (row?.kind === "rule") tx.put(archivedRule(row, now, "undone"));
      }
      const row = tx.get(`s:${scope}`); if (row?.kind !== "scope") continue;
      const before = (history.before ?? []).filter(rule => !last.has(rule) || eligible.has(rule));
      const active = [...new Set([...before, ...(orders.get(scope) ?? row.active)])];
      orders.set(scope, active);
      const revision = row.revision + 1;
      tx.put({ ...row, revision, active, history: row.history.map(h => h.pass === id && h.revision === history.revision ? { ...h, revertedAt: now, undoSkipped: [...last.keys()].filter(rule => !eligible.has(rule)) } : h) });
    }
    for (const [scope, order] of orders) {
      const row = tx.get(`s:${scope}`); if (row?.kind !== "scope") continue;
      const active = order.filter(id => { const r = tx.get(`r:${id}`); return r?.kind === "rule" && r.state === "active" && canonicalScope(r.scope) === scope; });
      tx.put({ ...row, active });
    }
    result = { skipped: [...last.keys()].filter(rule => !eligible.has(rule)) };
    return { records: [...changed.values()], companion: { records: [{ ...pass, revertedAt: now, skipped: result.skipped }] } };
  }, { companion: curationCollection(true)! });
  patchPass(id, { revertedAt: now, skipped: result.skipped });
  if (options.refreshKnownValues !== false) refreshLessonKnownValues();
  return { ...result, ...importUndoSummary(pass) };
}

/** The operator gets ids and counts; candidate bodies remain curator-only. */
function importUndoSummary(pass: CuratorPass) {
  if (!pass.importBatch) return {};
  const candidates = pass.importBatch.candidates.flatMap(id => {
    const row = candidateById(pass.importBatch!.importId, id);
    if (!row) return [];
    const current = candidateState(row);
    return [{ candidate: id, state: current.state, surviving: current.ruleIds }];
  });
  const kept = new Set(candidates.flatMap(row => row.surviving)).size;
  return { importUndo: { state: kept ? "partly undone" as const : "undone" as const, kept, candidates } };
}
