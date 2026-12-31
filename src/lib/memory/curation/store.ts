import { yieldToRuntime } from "@/lib/cooperative";
import { MeasuredCache } from "@/lib/cacheTelemetry";
import { deepFreeze } from "@/lib/deepFreeze";
import { effectiveCurationSetting, readSeatTickSettings } from "@/lib/monitor/seatTickSettings";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { statePath } from "@/lib/configDir";
import { canonicalProject, projectAliasKeys, projectAliasSnapshot } from "@/lib/projects/aliases";
import { ROLE_IDS } from "@/lib/roles/types";
import { finishEdits, pendingEdits, rememberEdit, withEditFence } from "../pendingWrites";
import { initializeStateCollections, SqliteStateCollection, stateCollectionsInitialized } from "@/lib/state/sqliteStateStore";
import { canonicalScope, projectScope, roleMemoryCollection, RoleMemoryRefusal, roleScope } from "../roleStore";
import { crossProjectRoleScope, isCrossProjectRoleScope, MACHINE_SCOPE, scopeBound, scopeProject } from "../roleScopes";
import { scopeMembershipRows, persistedMergeEndpoint, budgetArchiveCandidates, curationReadVersion, curationScopeInputs, curationScopeInputSteps, curationRuleInputs, roleRowWithHistory, roleScopeRowKeys, curationRowRevisionSteps } from "../roleViewSource";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { ROLE_READ_WAIT_MS, type RoleMemoryScopeRow, type RoleMemoryRule, CURATION_NEW_LESSONS, type CuratorPassView } from "../roleTypes";

import { selectImportBatch, importBatchScopes, type ImportBatch } from "../importCuration";
import { roleMemoryEnabled, roleMemorySelectorEnabled } from "../settings";
import type { LaunchWait } from "./launchState";
import { acknowledgeTrouble, curationRetryAt, foldTroubles, projectTrouble, type CurationEvidence, type CurationTroubles } from "./outcome";
import { legacyDecisionPairs } from "../roleConsolidate";
import { activeLegatusProject, evidenceScopes, isLegatusScope, LEGATUS_SCOPE, selectDecisionEvidence, type DecisionEvidenceRef } from "./decisionEvidence";

export interface CuratorPass extends CuratorPassView {
  kind: "pass";
  project: string;
  repoDir: string | null;
  scopes: string[];
  clientAttemptId: string;
  conversationId: string | null;
  launchId: string | null;
  transcriptPath: string | null;
  launchedAt: string | null;
  /** Why the launch is still open; the detail also explains a failed launch. */
  launchWait?: LaunchWait | null;
  launchDetail?: string | null;
  /** The previous refusal's episode, reused if this pass also has no account. */
  noAccountEpisode?: string;
  /** Captured under fresh launch admission; a matching receipt proves custody. */
  admittedHost?: { conversationId: string; seatEpoch: number; designatedAt: string | null };
  launchBody?: Record<string, unknown>;
  finalText?: string;
  /** Scope revisions committed or read to the end survive an interrupted turn. */
  checkpoint?: Record<string, number>;
  resumedFrom?: string;
  partialReason?: "timed-out" | "sweep-batch" | "interrupted" | "incomplete";
  evidence?: CurationEvidence;
  unfinished?: string[];
  /** Passes in a row, this one included, that read nothing or left work. */
  unsettled?: number;
  sweepHasMore?: boolean;
  importBatch?: ImportBatch;
  decisionEvidence?: DecisionEvidenceRef[];
  decisionEvidenceHasMore?: boolean;
  decisionReadIds?: string[];
  decisionArchiveSweep?: true;
  decisionRecoveryCopies?: string[];
  budgetSweepCandidates?: Record<string, string[]>;
  budgetSweep?: { scope: string; candidates: number; restored: number; integrated: number; remaining: number }[];
}
type ReviewPositions = Record<string, { revision: number; at: string }>;
type ProjectRow = { kind: "project"; project: string; current: string | null; lastClaimAt: string; claimRevisions?: Record<string, number>;
  reviewed?: ReviewPositions; lastAt: string | null; passes: string[] };
type NoAccountWarning = { kind: "no-account-warning"; project: string; episode: string; passId: string };
export interface CurationOperation {
  kind: "operation";
  version: 1;
  id: string;
  pass: string;
  conversationId: string;
  project: string;
  digest: string;
  committedAt: string;
  disposition: "committed";
  revisions: { scope: string; input: number; result: number }[];
  placeholders: Record<string, string>;
  counts: CuratorPass["counts"];
  /** Completion recorded after the editorial commit; never licenses publication. */
  maintenance: { counts: "pending" | "complete"; knownValues: "pending" | "complete"; cleanup: "pending" | "complete" };
}
export const CURATION_OPERATION_BYTES = 128 * 1024;
export function curationOperationId(pass: string, request: string) {
  return createHash("sha256").update(JSON.stringify([pass, request])).digest("hex");
}
const countFields = ["calls", "changed", "rewritten", "merged", "moved", "split", "archived", "restored"] as const;
/** The writer and cold reader share this bound. No rule bodies belong here. */
export function validCurationOperation(value: unknown): value is CurationOperation {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as CurationOperation;
  const string = (value: unknown, max = 1024) => typeof value === "string" && value.length > 0 && value.length <= max;
  const integer = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0;
  return Buffer.byteLength(JSON.stringify(value)) <= CURATION_OPERATION_BYTES
    && row.kind === "operation" && row.version === 1 && row.disposition === "committed"
    && typeof row.id === "string" && /^[a-f0-9]{64}$/.test(row.id)
    && typeof row.digest === "string" && /^[a-f0-9]{64}$/.test(row.digest)
    && string(row.pass) && string(row.conversationId) && string(row.project)
    && typeof row.committedAt === "string" && Number.isFinite(Date.parse(row.committedAt))
    && Array.isArray(row.revisions) && row.revisions.length > 0 && row.revisions.length <= 64
    && new Set(row.revisions.map(item => item?.scope)).size === row.revisions.length
    && row.revisions.every(item => item && string(item.scope) && integer(item.input) && integer(item.result) && item.result === item.input + 1)
    && !!row.placeholders && typeof row.placeholders === "object" && !Array.isArray(row.placeholders)
    && Object.entries(row.placeholders).length <= 2048 && Object.entries(row.placeholders).every(([key, value]) => string(key) && string(value))
    && !!row.counts && countFields.every(field => integer(row.counts[field])) && row.counts.calls === 1
    && !!row.maintenance && [row.maintenance.counts, row.maintenance.knownValues, row.maintenance.cleanup].every(value => value === "pending" || value === "complete");
}
type Row = CurationOperation | CuratorPass | ProjectRow | NoAccountWarning | { kind: "machine"; current: string | null; lastSucceededAt?: string; decisionsThrough?: string; decisionReviewedIds?: string[]; decisionsScannedAt?: string; budgetSweepAttemptedAt?: string; budgetSweepEndedAt?: string; budgetSweepCompletedAt?: string; decisionArchiveSweepCompletedAt?: string; pendingDecisionCopies?: string[]; troubles?: CurationTroubles } | { kind: "conversation"; conversationId: string; pass: string };
function archiveSweepMode(machine: Row | null | undefined) {
  if (machine?.kind !== "machine" || !machine.budgetSweepCompletedAt) return "all";
  return machine.decisionArchiveSweepCompletedAt ? "complete" : "decisions";
}

const key = (row: Row) => row.kind === "operation" ? `o:${row.id}` : row.kind === "pass" ? `r:${row.id}` : row.kind === "project" ? `p:${row.project}` : row.kind === "no-account-warning" ? `w:${row.project}` : row.kind === "machine" ? "machine" : `c:${row.conversationId}`;
const seed = { collection: "role_memory_curation", schemaVersion: 1, migrationId: "role-memory-curation-v1", key, loadRecords: (): Row[] => [] };
const cache = new Map<string, SqliteStateCollection<Row>>();
export function curationCollection(create = false) {
  const file = statePath("state.sqlite");
  if (cache.has(file)) return cache.get(file)!;
  if (!create && !stateCollectionsInitialized(file, [seed])) return null;
  if (create) initializeStateCollections(file, [seed]);
  const held = new SqliteStateCollection<Row>(file, { ...seed, busyMessage: "curation busy", clone: structuredClone, strictDecode: true,
    decode: value => {
      const row = value as Row | null;
      return row && (row.kind === "operation" && validCurationOperation(row) || row.kind === "pass" && typeof row.id === "string" && Array.isArray(row.scopes)
        || row.kind === "project" && Array.isArray(row.passes)
        || row.kind === "no-account-warning" && typeof row.project === "string" && typeof row.episode === "string" && typeof row.passId === "string"
        || row.kind === "machine" || row.kind === "conversation" && typeof row.pass === "string") ? row : null;
    } });
  cache.set(file, held); return held;
}
export const passIsLive = (pass: CuratorPass | null) => !!pass && ["claimed", "launching", "running"].includes(pass.state);
export function passMetadata(id: string): CuratorPass | null {
  const row = curationCollection()?.get(`r:${id}`);
  return row?.kind === "pass" ? row : null;
}
type LivePassMemo = { file: string; identity: string; revision: number; pass: CuratorPass };
const passOwner = globalThis as typeof globalThis & { __llvLiveCurationPass?: LivePassMemo };
/** Fresh authority only; display counts are reconstructed separately by readPass. */
export function readPassAuthority(id: string): CuratorPass | null {
  return withViewerOperation("memory.curation-authority", () => {
    const collection = curationCollection();
    if (!collection) return null;
    const previous = passOwner.__llvLiveCurationPass;
    const identity = databaseIdentity();
    const cached = previous?.file === collection.filename && previous.identity === identity && previous.pass.id === id
      ? previous : undefined;
    const row = collection.readRowIfChanged(`r:${id}`, cached?.revision);
    // The guarded store can reopen at the same path. Never match a row revision
    // from a replacement against a memo from the previous file.
    if (databaseIdentity() !== identity) return passMetadata(id);
    if (row === undefined) return cached!.pass;
    if (cached) delete passOwner.__llvLiveCurationPass;
    if (row?.value?.kind !== "pass") return null;
    const pass = row.value;
    // One immutable live pass, shared by the serving bundles. The pass row
    // can contain the entire machine's one-time archive sweep.
    if (passIsLive(pass) && row.bytes <= 1024 * 1024 && identity !== "missing") {
      passOwner.__llvLiveCurationPass = { file: collection.filename, identity, revision: row.revision, pass: deepFreeze(pass) };
    }
    return pass;
  });
}
/** Tick-safe keyed lookups over keys resolved by the caller's project snapshot. */
export function curationNoAccountWarning(projects: string | readonly string[]) {
  if (!roleMemorySelectorEnabled()) return null;
  const collection = curationCollection();
  const keys = typeof projects === "string" ? [projects] : projects;
  for (const project of keys) {
    const row = collection?.get(`w:${project}`);
    if (row?.kind === "no-account-warning") return { project: row.project, episode: row.episode, passId: row.passId };
  }
  return null;
}
/** A delivered seat wake acknowledges the exact retained warning episode. */
export function acknowledgeCurationNoAccountWarning(project: string, episode: string): boolean {
  if (!roleMemorySelectorEnabled()) return false;
  return curationCollection()?.boundedPatch(4, tx => {
    const row = tx.get(`w:${project}`);
    if (row?.kind !== "no-account-warning" || row.episode !== episode) return false;
    tx.delete(`w:${project}`);
    return true;
  }) ?? false;
}
type CountMemo = { sourceVersion: string; stamp: string; rowStamp: string; scopeKeys: string[]; familyKeys: string[]; counts: CuratorPass["counts"]; bytes: number };
const countOwner = process as typeof process & { __llvCurationCounts?: Map<string, CountMemo> };
const countMemos = countOwner.__llvCurationCounts ??= new MeasuredCache<string, CountMemo>("counts", "memory/curation/store", entry => entry.bytes, "encoded-json");
function* readPassSteps(id: string, fence?: CurationReadFence): Generator<null, CuratorPass | null> {
  const row = observedPass(id, fence);
  if (!row) return null;
  const memoKey = JSON.stringify([statePath("state.sqlite"), row.project, id]);
  const aliases = JSON.stringify(projectAliasSnapshot().aliases);
  const sourceVersion = `${curationReadVersion()}:${aliases}`;
  let scopeKeys: string[] | undefined, family: string[] | undefined;
  const familyKeys = () => family ??= curationReadScopeKeys(row.project, fence);
  const selectedKeys = () => scopeKeys ??= [...new Set([...familyKeys(), ...row.scopes.map(scope => `s:${canonicalScope(scope)}`)])];
  let rowStamp: string | undefined;
  const stamp = function* () {
    rowStamp = yield* curationRowRevisionSteps(selectedKeys(), fence?.row);
    return JSON.stringify([databaseIdentity(), rowStamp, row.counts, aliases]);
  };
  const prior = countMemos.get(memoKey);
  const cached = prior?.rowStamp && prior.familyKeys ? prior : undefined;
  let version: string | undefined;
  if (cached && (cached.sourceVersion === sourceVersion || cached.stamp === (version = yield* stamp()))) {
    fence?.rows(cached.scopeKeys, cached.rowStamp);
    // The family can gain a scope not named by an older pass.
    fence?.value("scopes:" + row.project, () => curationReadScopeKeys(row.project), cached.familyKeys);
    cached.sourceVersion = sourceVersion;
    countMemos.delete(memoKey); countMemos.set(memoKey, cached);
    return { ...row, counts: { ...cached.counts }, ...sweepCounts(row, fence) };
  }
  version ??= yield* stamp();
  yield null;
  const calls = new Map<string, CuratorPass["counts"]>();
  const inputs = yield* curationScopeInputs(selectedKeys(), projectStatusBoundary(row.project, fence) ?? {}, id, fence?.row);
  // Physical scope order retains the original last-scope-wins receipt rule.
  for (const scope of inputs) for (const [at, counts] of scope.calls ?? []) { calls.set(at, counts); yield null; }
  const counts = { ...row.counts };
  if (calls.size) {
    for (const field of Object.keys(counts) as (keyof typeof counts)[]) counts[field] = 0;
    for (const call of calls.values()) {
      for (const field of Object.keys(counts) as (keyof typeof counts)[]) counts[field] += call[field];
      yield null;
    }
  }
  // Derived counts contain no histories. One owner, 32 entries / 512 KiB,
  // invalidated by metadata, scope revisions, aliases or database replacement.
  const bytes = Buffer.byteLength(memoKey + version + rowStamp + JSON.stringify([selectedKeys(), familyKeys()]) + JSON.stringify(counts));
  if ((yield* stamp()) === version && bytes <= 16 * 1024) {
    countMemos.delete(memoKey); countMemos.set(memoKey, { sourceVersion, stamp: version, rowStamp: rowStamp!, scopeKeys: selectedKeys(), familyKeys: familyKeys(), counts: { ...counts }, bytes });
    let total = [...countMemos.values()].reduce((sum, value) => sum + value.bytes, 0);
    while (countMemos.size > 32 || total > 512 * 1024) {
      const oldest = countMemos.keys().next().value!;
      total -= countMemos.get(oldest)!.bytes; countMemos.delete(oldest);
    }
  }
  return { ...row, counts, ...sweepCounts(row, fence) };
}
export function readPass(id: string): CuratorPass | null {
  const steps = readPassSteps(id);
  try { for (;;) { const next = steps.next(); if (next.done) return structuredClone(next.value); } }
  finally { steps.return(null); }
}
function sweepCounts(pass: CuratorPass, fence?: CurationReadFence): Pick<CuratorPass, "budgetSweep"> {
  if (!passIsLive(pass) && pass.budgetSweep) return { budgetSweep: pass.budgetSweep };
  if (!pass.budgetSweepCandidates) return {};
  return { budgetSweep: Object.entries(pass.budgetSweepCandidates).map(([scope, ids]) => {
    const rules = ids.map(id => roleMemoryCollection()?.get(`r:${id}`));
    for (let index = 0; index < ids.length; index++) {
      const id = ids[index]!, row = rules[index];
      fence?.value("sweep-rule:" + id, () => {
        const current = roleMemoryCollection()?.get("r:" + id);
        return current?.kind === "rule" ? current.state : null;
      }, row?.kind === "rule" ? row.state : null);
    }
    return { scope, candidates: ids.length,
      restored: rules.filter(row => row?.kind === "rule" && row.state === "active").length,
      integrated: rules.filter(row => row?.kind === "rule" && row.state === "merged").length,
      remaining: rules.filter(row => row?.kind === "rule" && row.state === "archived").length };
  }) };
}
function projectRows(project: string, fence?: CurationReadFence): ProjectRow[] {
  const canonical = canonicalProject(project);
  const rows = [...new Set([canonical, ...Object.keys(projectAliasSnapshot().aliases).filter(key => canonicalProject(key) === canonical)])]
    .flatMap(project => { const row = curationCollection()?.get("p:" + project); return row?.kind === "project" ? [row] : []; });
  fence?.value("project:" + canonical, () => projectRows(project), rows);
  return rows;
}
function observedPass(id: string, fence?: CurationReadFence): CuratorPass | null {
  const row = readPassAuthority(id);
  fence?.value("pass:" + id, () => readPassAuthority(id), row);
  return row;
}
/** Read-only reviews have no rule checkpoint. Retain their last position at
 * the project, where the pass is settled, without rewriting any rule. */
function reviewPositions(rows: readonly ProjectRow[]): ReviewPositions {
  const out: ReviewPositions = {};
  for (const row of rows) for (const [scope, review] of Object.entries(row.reviewed ?? {})) {
    if (!out[scope] || review.at > out[scope].at) out[scope] = review;
  }
  return out;
}
export function completedScopeReads(project: string): ReviewPositions {
  return reviewPositions(projectRows(project));
}

function combineProjectRows(project: string, rows: readonly ProjectRow[]): ProjectRow | null {
  if (!rows.length) return null;
  if (rows.every(row => row === rows[0] || row.project === rows[0]!.project && row.lastClaimAt === rows[0]!.lastClaimAt
    && row.passes.length === rows[0]!.passes.length && row.passes.every((id, i) => id === rows[0]!.passes[i]))) {
    return { ...rows.at(-1)!, project: canonicalProject(project) };
  }
  const metadata = new Map(rows.flatMap(row => row.passes).map(id => [id, readPassAuthority(id)]));
  const passes = [...new Set(rows.flatMap(row => row.passes))].sort((a, b) => {
    const left = metadata.get(a)?.claimedAt ?? "", right = metadata.get(b)?.claimedAt ?? "";
    return left.localeCompare(right) || a.localeCompare(b);
  });
  const claimRevisions: Record<string, number> = {};
  for (const row of rows) for (const [scope, revision] of Object.entries(row.claimRevisions ?? {})) {
    claimRevisions[scope] = Math.max(claimRevisions[scope] ?? 0, revision);
  }
  const current = rows.map(row => row.current).find(id => id && passIsLive(metadata.get(id) ?? readPassAuthority(id))) ?? null;
  return {
    kind: "project", project: canonicalProject(project), current,
    lastClaimAt: rows.map(row => row.lastClaimAt).sort().at(-1)!,
    claimRevisions,
    reviewed: reviewPositions(rows),
    lastAt: rows.map(row => row.lastAt).filter((at): at is string => !!at).sort().at(-1) ?? null,
    passes,
  };
}
/** Status needs the claim boundary, without reading or sorting retained passes. */
function projectStatusBoundary(project: string, fence?: CurationReadFence) {
  const rows = projectRows(project, fence);
  if (!rows.length) return null;
  const claimRevisions: Record<string, number> = {};
  for (const row of rows) for (const [scope, revision] of Object.entries(row.claimRevisions ?? {})) {
    claimRevisions[scope] = Math.max(claimRevisions[scope] ?? 0, revision);
  }
  return { rows, claimRevisions, lastClaimAt: rows.map(row => row.lastClaimAt).sort().at(-1)!,
    lastAt: rows.map(row => row.lastAt).filter((at): at is string => !!at).sort().at(-1) ?? null };
}
function projectRow(project: string): ProjectRow | null { return combineProjectRows(project, projectRows(project)); }
export function currentPassAuthority(project: string) {
  // Reconciliation needs only the live selection; retained passes need no sort.
  const id = projectRows(project).map(row => row.current).find(id => id && passIsLive(readPassAuthority(id)));
  return id ? readPassAuthority(id) : null;
}
export function machinePassAuthority() { const row = curationCollection()?.get("machine"); return row?.kind === "machine" && row.current ? readPassAuthority(row.current) : null; }
export function passForConversationAuthority(id: string): CuratorPass | null { const row = curationCollection()?.get(`c:${id}`); return row?.kind === "conversation" ? readPassAuthority(row.pass) : null; }
export function currentPass(project: string) { const pass = currentPassAuthority(project); return pass ? readPass(pass.id) : null; }
export function machinePass() { const pass = machinePassAuthority(); return pass ? readPass(pass.id) : null; }
export function passForConversation(id: string) { const pass = passForConversationAuthority(id); return pass ? readPass(pass.id) : null; }
/** Scope-key reads exclude requests, versions and the cold rule archive. */
export function curationScopes(project: string): RoleMemoryScopeRow[] {
  const p = canonicalProject(project), held = roleMemoryCollection();
  if (!held) return [];
  const projects = [...new Set([p, ...Object.keys(projectAliasSnapshot().aliases).filter(key => canonicalProject(key) === p)])];
  const scopes = new Map<string, RoleMemoryScopeRow>();
  // Callers count lessons and pass receipts over the whole history.
  const take = (row: ReturnType<typeof held.get>) => { if (row?.kind === "scope") scopes.set(row.scope, row.historyRows ? roleRowWithHistory(`s:${row.scope}`) as RoleMemoryScopeRow ?? row : row); };
  for (const key of [...projects.map(projectScopeRaw => `s:project:${projectScopeRaw}`), "s:machine"]) take(held.get(key));
  for (const prefix of [...projects.map(project => `s:role:${project}:`), "s:role:*:"]) {
    let after = prefix;
    for (;;) {
      const page = held.keyRange(after, `${prefix}\uffff`, 64);
      for (const row of page) take(row);
      if (page.length < 64) break;
      after = `s:${(page.at(-1)! as RoleMemoryScopeRow).scope}`;
    }
  }
  return [...scopes.values()];
}
/** Preserve curationScopes' physical membership and ordering, while excluding
 * undo snapshots from status and count reconstruction. */
function curationReadScopeKeys(project: string, fence?: CurationReadFence): string[] {
  if (!roleMemoryCollection()) {
    fence?.value("scopes:" + project, () => curationReadScopeKeys(project), []);
    return [];
  }
  const p = canonicalProject(project);
  const projects = [...new Set([p, ...Object.keys(projectAliasSnapshot().aliases).filter(key => canonicalProject(key) === p)])];
  const selected = [...projects.map(project => `s:project:${project}`), "s:machine"];
  for (const prefix of [...projects.map(project => `s:role:${project}:`), "s:role:*:"]) {
    selected.push(...roleScopeRowKeys(prefix));
  }
  const keys = [...new Set(selected)];
  fence?.value("scopes:" + project, () => curationReadScopeKeys(project), keys);
  return keys;
}
/** Keep project-view curation aligned with the scope membership and order used
 * by curationScopes, while reusing already projected rows and their histories. */
function selectCurationScopeRows(project: string, rows: readonly RoleMemoryScopeRow[]) {
  const p = canonicalProject(project);
  const projects = [...new Set([p, ...Object.keys(projectAliasSnapshot().aliases).filter(key => canonicalProject(key) === p)])];
  const projectRank = new Map(projects.map((key, index) => [key, index]));
  const rank = (scope: string): [number, string] | null => {
    if (scope.startsWith("project:")) {
      const raw = scope.slice("project:".length);
      const index = projectRank.get(raw);
      return index === undefined ? null : [index, ""];
    }
    if (scope === MACHINE_SCOPE) return [projects.length, ""];
    if (isCrossProjectRoleScope(scope)) return [projects.length * 2 + 1, scope];
    const owner = scopeProject(scope);
    const index = owner === null ? undefined : projectRank.get(owner);
    return index === undefined ? null : [projects.length + 1 + index, scope];
  };
  return rows.flatMap(row => {
    const order = rank(row.scope);
    return order ? [{ row, order }] : [];
  }).sort((a, b) => a.order[0] - b.order[0] || (a.order[1] < b.order[1] ? -1 : a.order[1] > b.order[1] ? 1 : 0)).map(item => item.row);
}
export function passScopes(project: string): string[] {
  const p = canonicalProject(project);
  const existing = curationReadScopeKeys(p).map(key => canonicalScope(key.slice(2)));
  // The service project can host no curator: every other project's pass takes
  // its scopes along, as it takes the scopes every project reads.
  const legatus = roleMemoryCollection() ? activeLegatusProject() : null;
  const served = legatus && legatus !== p ? [...roleScopeRowKeys(`s:role:${legatus}:`), `s:${projectScope(legatus)}`].map(key => key.slice(2)) : [];
  return [...new Set([...ROLE_IDS.map(role => roleScope(p, role)), ...existing, ...served, ...ROLE_IDS.map(crossProjectRoleScope), projectScope(p), MACHINE_SCOPE])];
}
function databaseIdentity() {
  try { const stat = fs.statSync(statePath("state.sqlite"), { bigint: true }); return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing"; throw error; }
}
export function curationRevision() { const held = curationCollection(); return held ? `${held.signature()}:${held.revision()}` : "missing"; }
type CurationSummary = { active: boolean; pressure: boolean; urgent: boolean; newLessons: number; lastAt: string | null; lastClaimAt: string | null };
// Compiled bundles share 32 summaries with compact dependency keys. Oversized
// tokens are not retained; the source histories never enter this memo.
const shared = globalThis as typeof globalThis & {
  __llvCurationSummaries?: Map<string, { stamp: string; rowStamp: string; projectStamp: string; scopeKeys: string[]; sourceVersion: string; ruleKeys: string[]; summary: CurationSummary }>;
  __llvCurationSweep?: { stamp: string; pending: boolean; owners?: Map<string, boolean> };
  __llvCurationNextReads?: Map<string, NextAtRead>;
};
/** One pending next-pass read and how many requests wait on it. */
type NextAtRead = { answer: Promise<string | null>; controller: AbortController; readers: number };
const MAX_NEXT_READS = 32;
const nextReads: Map<string, NextAtRead> = shared.__llvCurationNextReads ??= new Map();
const summaries = shared.__llvCurationSummaries ??= new MeasuredCache("summaries", "memory/curation/store");
function* curationStatusSteps(project: string, now = Date.now(), setting = effectiveCurationSetting(readSeatTickSettings(canonicalProject(project))), scopeRows?: readonly RoleMemoryScopeRow[], cacheSummary = true, fence?: CurationReadFence) {
  const collection = roleMemoryCollection();
  const key = `${statePath("state.sqlite")}:${canonicalProject(project)}`;
  const sourceVersion = curationReadVersion();
  const aliases = JSON.stringify(projectAliasSnapshot().aliases);
  const version = `${sourceVersion}:${aliases}`;
  let scopeKeys: string[] | undefined;
  const selectedKeys = () => scopeKeys ??= curationReadScopeKeys(project, fence);
  let rowStamp: string | undefined;
  const stampFor = function* (ruleKeys: string[]) {
    rowStamp = yield* curationRowRevisionSteps([...selectedKeys(), ...ruleKeys]);
    return JSON.stringify([databaseIdentity(), projectRows(project), aliases, rowStamp]);
  };
  const prior = cacheSummary ? summaries.get(key) : undefined;
  const cached = prior?.rowStamp && prior.projectStamp ? prior : undefined;
  let checkedStamp: string | undefined;
  let summary = cached && (cached.sourceVersion === version || cached.stamp === (checkedStamp = yield* stampFor(cached.ruleKeys))) ? cached.summary : null;
  if (cached && summary) {
    fence?.rows([...cached.scopeKeys, ...cached.ruleKeys], cached.rowStamp);
    fence?.value("scopes:" + project, () => curationReadScopeKeys(project), cached.scopeKeys);
    fence?.serialized("project:" + canonicalProject(project), () => projectRows(project), cached.projectStamp);
  }
  if (cached) {
    if (summary && cached.sourceVersion !== version && curationReadVersion() === sourceVersion) cached.sourceVersion = version;
    summaries.delete(key); summaries.set(key, cached);
  }
  if (!summary) {
    yield;
    const ruleKeys = new Set<string>();
    const held = projectStatusBoundary(project, fence);
    yield;
    let active = false, pressure = false, urgent = false, newLessons = 0;
    const changedScopes = new Set<string>();
    const activeByCanonicalScope = new Map<string, Map<string, ReturnType<typeof curationRuleInputs>[number]>>();
    const inputs = scopeRows ? [] : yield* curationScopeInputs(selectedKeys(), held ?? {}, undefined, fence?.row);
    if (scopeRows) for (const row of scopeRows) inputs.push(yield* curationScopeInputSteps(row, held ?? {}));
    const allIds = [...new Set(inputs.flatMap(row => row.active))];
    const ruleInputs = new Map<string, ReturnType<typeof curationRuleInputs>[number]>();
    for (let start = 0; start < allIds.length; start += 32) {
      for (const rule of curationRuleInputs(allIds.slice(start, start + 32), fence?.row)) ruleInputs.set(rule.id, rule);
      yield;
    }
    for (const row of inputs) {
      for (const id of row.active) ruleKeys.add(`r:${id}`);
      const rules = row.active.flatMap(id => { const rule = ruleInputs.get(id); return rule ? [rule] : []; });
      active ||= rules.length > 0;
      const canonical = canonicalScope(row.scope);
      const grouped = activeByCanonicalScope.get(canonical) ?? new Map();
      for (const rule of rules) grouped.set(rule.id, rule);
      activeByCanonicalScope.set(canonical, grouped);
      if (row.revision > Math.max(row.reviewedRevision, held?.claimRevisions?.[row.revisionScope ?? row.scope] ?? 0)) changedScopes.add(canonical);
      newLessons += row.newLessons;
    }
    // Aliased physical rows represent one scope in the launch snapshot. Apply
    // pressure to their deduplicated canonical rule set as a whole.
    for (const [scope, rules] of activeByCanonicalScope) {
      const scopeRules = [...rules.values()];
      const chars = scopeRules.reduce((sum, rule) => sum + rule.chars, Math.max(0, scopeRules.length - 1));
      const bound = scopeBound(scope);
      urgent ||= changedScopes.has(scope) && chars > bound;
      // A full, already-curated scope does not cause an endless sequence of passes.
      pressure ||= chars > bound || scopeRules.some(rule => rule.uncurated) && chars >= bound * 0.9;
    }
    summary = { active, pressure, urgent, newLessons, lastAt: held?.lastAt ?? null, lastClaimAt: held?.lastClaimAt ?? null };
    if (cacheSummary) {
      const dependencies = [...ruleKeys];
      // A changed rule usually leaves membership intact. Reuse the token
      // checked before reading it; the source-version check below proves it
      // still describes the answer, without a second pass over the same rows.
      const completedStamp = checkedStamp && cached?.ruleKeys.length === dependencies.length
        && dependencies.every((key, index) => key === cached.ruleKeys[index]) ? checkedStamp : yield* stampFor(dependencies);
      if (curationReadVersion() === sourceVersion && Buffer.byteLength(completedStamp) + Buffer.byteLength(JSON.stringify(held?.rows ?? [])) + Buffer.byteLength(rowStamp ?? cached!.rowStamp) + Buffer.byteLength(JSON.stringify([...selectedKeys(), ...dependencies])) <= 128 * 1024) {
        summaries.delete(key); summaries.set(key, { stamp: completedStamp, rowStamp: rowStamp ?? cached!.rowStamp, projectStamp: JSON.stringify(held?.rows ?? []), scopeKeys: selectedKeys(), sourceVersion: version, ruleKeys: dependencies, summary });
        while (summaries.size > 32) summaries.delete(summaries.keys().next().value!);
      }
    }
  }
  const { pressure, newLessons, lastAt, lastClaimAt } = summary;
  const machine = curationCollection()?.get("machine");
  fence?.value("machine", () => curationCollection()?.get("machine") ?? null, machine ?? null);
  // Sweep eligibility is machine-wide and has a separate, scalar memo.
  // Its global revision must not invalidate this project's history summary.
  const sweepMode = archiveSweepMode(machine);
  const sweepStamp = `${databaseIdentity()}:${collection?.revision()}:${curationRevision()}`;
  const pendingSweep = () => sweepMode !== "complete" && (budgetArchiveCandidates(1, sweepMode === "decisions").length > 0
    || outstandingDecisionPairs(machine).length > 0);
  if (shared.__llvCurationSweep?.stamp !== sweepStamp) shared.__llvCurationSweep = {
    stamp: sweepStamp, pending: pendingSweep(),
  };
  const sweepPending = shared.__llvCurationSweep.pending;
  if (sweepMode !== "complete") {
    fence?.value("sweep-pending", pendingSweep, sweepPending);
  }
  const sweepAnchor = machine?.kind === "machine" ? [machine.budgetSweepAttemptedAt, machine.budgetSweepEndedAt].filter((at): at is string => !!at).sort().at(-1) : undefined;
  const sweepDue = sweepPending && !(sweepAnchor && now < Date.parse(sweepAnchor) + setting.intervalMs);
  // A different project's repository can supply evidence missing on the
  // last host. Its own claim interval still applies.
  let ownsPending = false;
  if (sweepPending && !sweepDue && !summary.active && (!lastClaimAt || now >= Date.parse(lastClaimAt) + setting.intervalMs)) {
    const ownScopes = selectedKeys().map(key => key.slice(2)).filter(scope => scopeProject(scope) !== null);
    const ownsArchive = () => budgetArchiveCandidates(1, sweepMode === "decisions", ownScopes).length > 0
      || outstandingDecisionPairs(machine).some(({ source, replacement }) =>
        [source, replacement].some(row => scopeProject(canonicalScope(row.scope)) === canonicalProject(project)));
    const owners = shared.__llvCurationSweep.owners ??= new Map();
    ownsPending = owners.get(key) ?? ownsArchive();
    owners.set(key, ownsPending);
    if (owners.size > 32) owners.delete(owners.keys().next().value!);
    fence?.value("owns-archive:" + project, ownsArchive, ownsPending);
  }
  const urgent = summary.urgent || sweepDue;
  const batch = selectImportBatch(project);
  fence?.value("import:" + project, () => selectImportBatch(project), batch);
  const hasMemoryWork = summary.active || !!batch || sweepPending;
  const decisionsAt = machine?.kind === "machine" ? machine.decisionsScannedAt : undefined;
  const active = hasMemoryWork || roleMemoryEnabled() && !!activeLegatusProject();
  const lastPassId = projectRows(project, fence).flatMap(row => row.passes).at(-1);
  const lastPass = lastPassId ? observedPass(lastPassId, fence) : null;
  const importing = !!batch && (!lastPass || lastPass.state === "succeeded");
  // Failed/no-op passes spend the durable interval. A new over-bound
  // revision requests immediate integration, without reopening the same claim.
  const anchor = [lastAt, lastClaimAt, ...(!hasMemoryWork ? [decisionsAt] : []), ...(!summary.active && !batch && sweepPending && !ownsPending ? [sweepAnchor] : [])].filter((at): at is string => !!at).sort().at(-1);
  const eligibleAt = anchor ? Math.min(Date.parse(anchor) + setting.intervalMs, curationRetryAt(lastPass) ?? Infinity) : now;
  const due = setting.enabled && active && (urgent || importing || now >= eligibleAt);
  const trigger = urgent ? "pressure" : !anchor ? "initial" : pressure ? "pressure" : newLessons >= CURATION_NEW_LESSONS ? "new-lessons" : "interval";
  return { active, due, pressure, urgent, trigger, newLessons, lastAt, lastClaimAt, nextAt: setting.enabled && active ? new Date(urgent ? now : Math.max(now, eligibleAt)).toISOString() : null };

}

function statusReadVersion() {
  return JSON.stringify([statePath("state.sqlite"), curationReadVersion(), curationRevision(), projectAliasSnapshot().aliases]);
}

/** The database token is a change notification. A retry requires a changed
 * input: observed rows (including absence), scope membership, curation records
 * or the derived import/sweep selection. Each request owns this short-lived
 * journal, and validation itself yields under that request's deadline. */
class CurationReadFence {
  private identity = JSON.stringify([statePath("state.sqlite"), databaseIdentity(), projectAliasSnapshot().aliases]);
  private revisions = new Map<string, number | undefined>();
  private values = new Map<string, { read: () => unknown; expected: string }>();
  changed = false;

  row = (key: string, revision: number | undefined) => {
    if (this.revisions.has(key) && this.revisions.get(key) !== revision) this.changed = true;
    else this.revisions.set(key, revision);
  };
  rows(keys: readonly string[], stamp: string) {
    if (stamp === "missing") { for (const key of keys) this.row(key, undefined); return; }
    const [, rows] = JSON.parse(stamp) as [string, { row_key: string; row_revision: number }[]];
    const revisions = new Map(rows.map(row => [row.row_key, row.row_revision]));
    for (const key of keys) this.row(key, revisions.get(key));
  }
  value(key: string, read: () => unknown, value: unknown) { this.serialized(key, read, JSON.stringify(value)); }
  serialized(key: string, read: () => unknown, expected: string) {
    const prior = this.values.get(key);
    if (prior && prior.expected !== expected) this.changed = true;
    else this.values.set(key, { read, expected });
  }
  *validate(): Generator<null, boolean> {
    const identity = () => JSON.stringify([statePath("state.sqlite"), databaseIdentity(), projectAliasSnapshot().aliases]);
    if (this.changed || identity() !== this.identity) return false;
    for (const { read, expected } of this.values.values()) {
      if (JSON.stringify(read()) !== expected) return false;
      yield null;
    }
    const keys = [...this.revisions.keys()];
    if (keys.length) {
      const stamp = yield* curationRowRevisionSteps(keys);
      if (stamp === "missing") return false;
      const [, rows] = JSON.parse(stamp) as [string, { row_key: string; row_revision: number }[]];
      const current = new Map(rows.map(row => [row.row_key, row.row_revision]));
      for (const key of keys) if (current.get(key) !== this.revisions.get(key)) return false;
    }
    return identity() === this.identity;
  }
}
function finishRead<T>(steps: Generator<null | undefined, T>, check?: () => void): T {
  try {
    for (;;) {
      check?.();
      const next = steps.next();
      check?.();
      if (next.done) return next.value;
    }
  }
  finally { steps.return(undefined as never); }
}
export function curationStatus(project: string, now = Date.now(), setting = effectiveCurationSetting(readSeatTickSettings(canonicalProject(project))), scopeRows?: readonly RoleMemoryScopeRow[], cacheSummary = true) {
  return withViewerOperation("memory.curation-status", () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const fence = new CurationReadFence(), version = statusReadVersion();
      const result = finishRead(curationStatusSteps(project, now, setting, scopeRows, cacheSummary, fence));
      if (!fence.changed && statusReadVersion() === version || finishRead(fence.validate())) return result;
    }
    throw Error("memory changed while reading curation status");
  });
}

/** Serving reads yield in labelled slices. Every caller owns its iterator and
 * cancellation. Only relevant changes restart work; unrelated commits trigger
 * bounded dependency validation. One deadline covers work and validation. */
export async function curationStatusCooperatively(project: string, now = Date.now(), setting = effectiveCurationSetting(readSeatTickSettings(canonicalProject(project))), signal?: AbortSignal) {
  return curationReadCooperatively(fence => curationStatusSteps(project, now, setting, undefined, true, fence), signal);
}
/** The time of the next pass, for the rules window. It is an estimate the
 * window asks for again once the rules moved, so one pass over the rows
 * answers it: every level as it stood when it was read. Restarting on each
 * write would never finish while agents keep leaving rules.
 *
 * Every window of one project, under any of its aliases, waits on one pending
 * read. A caller's signal ends that caller's wait only; the read itself stops
 * when the last of them has left. */
export async function curationNextAt(project: string, signal?: AbortSignal): Promise<string | null> {
  signal?.throwIfAborted();
  const family = projectAliasKeys(project), canonical = family[0]!;
  const setting = effectiveCurationSetting(readSeatTickSettings(canonical));
  // The setting is an input of the answer, so a changed one is not answered from before.
  const key = JSON.stringify([statePath("state.sqlite"), family, setting]);
  let entry = nextReads.get(key);
  if (!entry) {
    if (nextReads.size >= MAX_NEXT_READS) throw Error("too many curation status reads are pending");
    const now = Date.now(), controller = new AbortController();
    const started: NextAtRead = entry = { readers: 0, controller, answer: curationReadCooperatively(
      () => curationStatusSteps(canonical, now, setting), controller.signal, "memory.curation-status", true,
    ).then(status => status.nextAt).finally(() => { if (nextReads.get(key) === started) nextReads.delete(key); }) };
    nextReads.set(key, started);
  }
  const read = entry;
  read.readers++;
  return new Promise((resolve, reject) => {
    const leave = () => {
      signal?.removeEventListener("abort", cancelled);
      if (--read.readers) return;
      // Nobody waits any more. A request that comes now starts a new read.
      if (nextReads.get(key) === read) nextReads.delete(key);
      read.controller.abort();
    };
    const cancelled = () => { leave(); reject(signal!.reason); };
    signal?.addEventListener("abort", cancelled, { once: true });
    read.answer.then(value => { if (!signal?.aborted) { leave(); resolve(value); } },
      error => { if (!signal?.aborted) { leave(); reject(error); } });
  });
}
/** `asRead` accepts rows written during the read, and charges the five seconds
 * to the read's own slices: turns other work holds count toward the longer
 * wait limit only. */
async function curationReadCooperatively<T>(create: (fence: CurationReadFence) => Generator<null | undefined, T>, signal?: AbortSignal, operation: "memory.curation-status" | "memory.curation-panel" = "memory.curation-status", asRead = false): Promise<T> {
  const deadline = performance.now() + (asRead ? ROLE_READ_WAIT_MS : 5000);
  let worked = 0;
  const check = () => {
    signal?.throwIfAborted();
    if (performance.now() >= deadline || asRead && worked >= 5000) throw Error("curation status read timed out");
  };
  const slice = <R>(steps: Generator<null | undefined, R>): IteratorResult<null | undefined, R> => withViewerOperation(operation, () => {
    const started = performance.now();
    let next = steps.next(), count = 1;
    while (!next.done && count++ < 256 && performance.now() - started < 8) next = steps.next();
    if (asRead) worked += performance.now() - started;
    return next;
  });
  const pause = async () => {
    await yieldToRuntime(signal);
    // Give Bun timers a turn as well as immediates.
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    check();
  };
  const validate = async (fence: CurationReadFence) => {
    const steps = fence.validate();
    try {
      for (;;) {
        check(); const next = slice(steps); check();
        if (next.done) return next.value;
        await pause();
      }
    } finally { steps.return(false); }
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    check();
    const fence = new CurationReadFence();
    let version = statusReadVersion();
    const steps = create(fence);
    try {
      for (;;) {
        check(); const next = slice(steps); check();
        if (!next.done) await pause();
        if (asRead) { if (next.done) return next.value; continue; }
        const observed = statusReadVersion();
        if (fence.changed || observed !== version) {
          if (!await validate(fence)) break;
          // Validation may itself yield after observing a dependency. Before
          // returning a completed answer, seal those observations without an
          // intervening await. These are dependency-only reads in bounded SQL
          // batches; cancellation and the same deadline apply to every step.
          // Unrelated commits do not require a globally quiet database.
          if (next.done && !finishRead(fence.validate(), check)) break;
          // Observe before validation: a peer writing during its yields must
          // still be noticed at the next check, even if this check was valid.
          version = observed;
        }
        if (next.done) return next.value;
      }
    } finally { steps.return(undefined as never); }
  }
  throw Error("memory changed while reading curation status");
}
function recoveryEndpoint(id: string): RoleMemoryRule | undefined {
  const endpoint = persistedMergeEndpoint(id);
  const row = endpoint && roleMemoryCollection()?.get(`r:${endpoint}`);
  return row && row.kind === "rule" ? row : undefined;
}

function recoverableEndpoint(rule: RoleMemoryRule | undefined): rule is RoleMemoryRule {
  return !!rule && (rule.state === "active" || rule.state === "archived" && (rule.reason === "budget" || rule.reason === "task-specific"));
}

function outstandingDecisionPairs(machine: Row | null | undefined) {
  return legacyDecisionPairs.flatMap(({ original, copy }) => {
    const source = recoveryEndpoint(original);
    if (!recoverableEndpoint(source)) return [];
    const replacement = recoveryEndpoint(copy);
    const pending = machine?.kind === "machine" && machine.pendingDecisionCopies?.includes(copy);
    if (!replacement || replacement.reason === "deleted" || source.id === replacement.id
      || !(pending || recoverableEndpoint(replacement))) return [];
    return [{ copy, source, replacement }];
  });
}

/** Older claims recorded archived endpoints before they listed replacement pairs. */
export function claimedDecisionCopy(pass: CuratorPass, copy: string, source?: RoleMemoryRule, replacement?: RoleMemoryRule): boolean {
  if (source?.reason === "deleted" || replacement?.reason === "deleted") return false;
  if (pass.decisionRecoveryCopies?.includes(copy)) return true;
  if (!recoverableEndpoint(source) || !replacement) return false;
  const candidates = Object.values(pass.budgetSweepCandidates ?? {});
  const listedCopy = candidates.some(ids => ids.includes(replacement.id));
  if (replacement.state === "archived" && replacement.reason === "duplicate") {
    // A legacy sweep listed only archived rules. Its active copy could leave
    // as a duplicate against the listed original in that same sweep.
    if (replacement.against === source.id && candidates.some(ids => ids.includes(source.id))) return true;
    return listedCopy;
  }
  return !!pass.decisionArchiveSweep && (listedCopy || recoverableEndpoint(replacement));
}

export function claimPass(input: { project: string; repoDir: string | null; now: number; setting?: ReturnType<typeof effectiveCurationSetting>; importOnly?: boolean }): CuratorPass | null {
  if (!roleMemorySelectorEnabled()) return null;
  const project = canonicalProject(input.project);
  const prior = projectRow(project);
  const setting = input.setting ?? effectiveCurationSetting(readSeatTickSettings(project));
  const status = curationStatus(project, input.now, setting);
  if (!status.due) return null;
  const importBatch = selectImportBatch(project);
  // The engines position never claims an ordinary pass (§4.9).
  if (input.importOnly && !importBatch) return null;
  const machine = curationCollection()?.get("machine");
  const claimedAt = new Date(input.now).toISOString();
  const decisionsThrough = machine?.kind === "machine" ? machine.decisionsThrough : undefined;
  const reviewedAtClaim = JSON.stringify(machine?.kind === "machine" ? machine.decisionReviewedIds : undefined);
  // The machine cursor moves only after a complete successful scan. Falling
  // back to a project timestamp or rolling interval can skip evidence after a
  // failed first pass. Freeze the initial interval floor on the first claim.
  const firstWindow = new Date(input.now - setting.intervalMs).toISOString();
  const after = decisionsThrough ?? firstWindow;
  const decisionSelection = input.importOnly || !roleMemoryEnabled() ? undefined
    : withViewerOperation("memory.curation-admission", () => selectDecisionEvidence(after, claimedAt,
      machine?.kind === "machine" ? machine.decisionReviewedIds ?? [] : []));
  const decisionEvidence = decisionSelection?.refs;
  const memory = roleMemoryCollection();
  const sweepRevision = memory?.revision();
  const sweepMode = archiveSweepMode(machine);
  const sweepCandidates: Record<string, string[]> | undefined = !input.importOnly && sweepMode !== "complete" ? {} : undefined;
  // Keep the one-time recovery within a single apply's row budget. The
  // next claim selects again, excluding reviews of unchanged archives.
  const limit = 64;
  const candidates = sweepCandidates ? budgetArchiveCandidates(limit + 1, sweepMode === "decisions") : [];
  if (sweepCandidates) for (const { id, scope } of candidates.slice(0, limit)) (sweepCandidates[scope] ??= []).push(id);
  // The older form has known replacement rows. Let the curator compare their
  // actual conditions across scopes and merge each into the matching guidance.
  const recoveryScopes: string[] = [];
  const decisionCopies = sweepCandidates ? outstandingDecisionPairs(machine).map(({ copy, source, replacement }) => {
    if (replacement.state === "archived") {
      const candidates = sweepCandidates[canonicalScope(replacement.scope)] ??= [];
      if (!candidates.includes(replacement.id)) candidates.push(replacement.id);
    }
    recoveryScopes.push(canonicalScope(source.scope), canonicalScope(replacement.scope));
    return copy;
  }) : [];
  const scopes = [...new Set([...passScopes(project), ...Object.keys(sweepCandidates ?? {}), ...recoveryScopes, ...(importBatch ? importBatchScopes(importBatch) : []),
    ...(decisionEvidence?.length ? [LEGATUS_SCOPE, ...evidenceScopes(decisionEvidence)] : [])])];
  const claimRevisions: Record<string, number> = Object.fromEntries(scopes.map(scope => [scope, 0]));
  for (const row of scopeMembershipRows(curationReadScopeKeys(project).map(key => key.slice(2)))) {
    const scope = row.revisionScope ?? canonicalScope(row.scope);
    claimRevisions[scope] = Math.max(claimRevisions[scope] ?? 0, row.revision);
  }
  return curationCollection(true)!.boundedPatch(12, tx => {
    const machine = tx.get("machine");
    if (machine?.kind === "machine" && machine.current) { const pass = tx.get(`r:${machine.current}`); if (pass?.kind === "pass" && passIsLive(pass)) return null; }
    if (sweepCandidates && (archiveSweepMode(machine) !== sweepMode
      || roleMemoryCollection()?.revision() !== sweepRevision)) return null;
    const stored = tx.get(`p:${project}`);
    const held = combineProjectRows(project, [...(prior ? [prior] : []), ...(stored?.kind === "project" ? [stored] : [])]);
    const last = held?.passes.at(-1);
    const completed = last ? passMetadata(last) : null;
    if (held && !status.urgent && !(importBatch && completed?.state === "succeeded") && input.now < Math.min(curationRetryAt(completed) ?? Infinity,
      Math.max(Date.parse(held.lastClaimAt), held.lastAt ? Date.parse(held.lastAt) : 0) + setting.intervalMs)) return null;
    if ((machine?.kind === "machine" ? machine.decisionsThrough : undefined) !== decisionsThrough
      || JSON.stringify(machine?.kind === "machine" ? machine.decisionReviewedIds : undefined) !== reviewedAtClaim) return null;
    const id = `curate_${createHash("sha256").update(`${project}:${claimedAt}`).digest("hex").slice(0, 24)}`;
    if (tx.get(`r:${id}`)) return null;
    const pass: CuratorPass = { kind: "pass", id, project, repoDir: input.repoDir, scopes, clientAttemptId: id, claimedAt, state: "claimed", endedAt: null, failure: null, conversationId: null, launchId: null, transcriptPath: null, launchedAt: null, evidence: {},
      ...(completed?.unsettled && !completed.revertedAt ? { unsettled: completed.unsettled } : {}),
      ...(completed?.checkpoint && !completed.revertedAt && completed.state !== "succeeded"
        ? { resumedFrom: completed.id, checkpoint: completed.checkpoint } : {}),
      ...(completed?.failure === "no-account" ? { noAccountEpisode: completed.noAccountEpisode ?? completed.id } : {}),
      ...(importBatch ? { importBatch } : {}),
      ...(decisionEvidence ? { decisionEvidence } : {}),
      ...(decisionSelection ? { decisionEvidenceHasMore: decisionSelection.hasMore } : {}),
      ...(candidates.length > limit ? { sweepHasMore: true } : {}),
      ...(sweepCandidates ? { budgetSweepCandidates: sweepCandidates, decisionArchiveSweep: true } : {}),
      ...(decisionCopies.length ? { decisionRecoveryCopies: decisionCopies } : {}),
      counts: { calls: 0, changed: 0, rewritten: 0, merged: 0, moved: 0, split: 0, archived: 0, restored: 0 } };
    tx.put(pass); tx.put({ ...(machine?.kind === "machine" ? machine : {}), kind: "machine", current: id,
      ...(decisionSelection && decisionsThrough === undefined ? { decisionsThrough: firstWindow } : {}),
      ...(decisionEvidence ? { decisionsScannedAt: claimedAt } : {}),
      ...(sweepCandidates ? { budgetSweepAttemptedAt: claimedAt } : {}) });
    tx.put({ kind: "project", project, current: id, lastClaimAt: claimedAt, claimRevisions, reviewed: held?.reviewed,
      lastAt: held?.lastAt ?? null, passes: [...(held?.passes ?? []), id] });
    return pass;
  });
}
export function recordDecisionEvidenceRead(id: string, ids: readonly string[]): void {
  if (!ids.length) return;
  curationCollection(true)!.boundedPatch(3, tx => {
    const pass = tx.get(`r:${id}`);
    const machine = tx.get("machine");
    if (pass?.kind !== "pass" || !passIsLive(pass) || machine?.kind !== "machine" || machine.current !== id) {
      throw new RoleMemoryRefusal("CURATE_STALE", "the decision evidence pass is no longer live");
    }
    const allowed = new Set(pass.decisionEvidence?.map(ref => ref.id));
    const seen = new Set(pass.decisionReadIds);
    for (const evidenceId of ids) if (allowed.has(evidenceId)) seen.add(evidenceId);
    if (seen.size !== (pass.decisionReadIds?.length ?? 0)) tx.put({ ...pass, decisionReadIds: [...seen] });
  });
}
/** Adds to what a live pass recorded about its own reads and refusals.
 * `add` returns null when nothing is new, and then nothing is written. */
export function recordCurationEvidence(id: string, add: (held: CurationEvidence) => CurationEvidence | null): void {
  curationCollection(true)!.boundedPatch(2, tx => {
    const pass = tx.get(`r:${id}`);
    // A pass claimed by an earlier release has no complete record to add to.
    if (pass?.kind !== "pass" || !passIsLive(pass) || !pass.evidence) return;
    const evidence = add(pass.evidence);
    if (evidence) tx.put({ ...pass, evidence });
  });
}
/** Store an edit's starting revision before it can fail. A competing writer
 * can then hold the store for the whole refusal without losing the obligation.
 * Only a later checkpoint of this pass can finish it. */
export function recordApplyIntent(id: string, scopes: unknown, requestId?: string): void {
  if (!roleMemorySelectorEnabled()) throw new RoleMemoryRefusal("CURATE_DISABLED", "role memory is switched off");
  const named = Array.isArray(scopes) ? scopes.flatMap(item => typeof item?.scope === "string" ? [canonicalScope(item.scope)] : []) : [];
  if (!named.length) return;
  const current = readPassAuthority(id);
  if (!current?.evidence || !passIsLive(current)) return;
  const owned = new Set(current.scopes.map(canonicalScope));
  const selected = [...new Set(named.filter(scope => owned.has(scope)))];
  if (!selected.length) return;
  const operation = requestId ? `o:${curationOperationId(id, requestId)}` : undefined;
  if (operation && curationCollection()?.get(operation)) return;
  const revisions = new Map(scopeMembershipRows(selected).map(row => [row.scope, row.revision]));
  const clear = rememberEdit(id, requestId ?? JSON.stringify(selected),
    Object.fromEntries(selected.map(scope => [scope, revisions.get(scope) ?? 0])), () => {
      const live = readPassAuthority(id);
      return !!live?.evidence && passIsLive(live) && (!operation || !curationCollection()?.get(operation));
    });
  if (!clear) return;
  curationCollection(true)!.boundedPatch(3, tx => {
    if (operation && tx.get(operation)) return;
    const pass = tx.get(`r:${id}`);
    if (pass?.kind !== "pass" || !passIsLive(pass) || !pass.evidence) return;
    const underLease = new Map(scopeMembershipRows(selected).map(row => [row.scope, row.revision]));
    const editing = { ...pass.evidence.editing };
    let changed = false;
    for (const scope of selected) {
      const revision = underLease.get(scope) ?? 0;
      if (editing[scope] === revision) continue;
      editing[scope] = revision;
      changed = true;
    }
    if (changed) tx.put({ ...pass, evidence: { ...pass.evidence, editing } });
  });
  clear();
}
/** An earlier commit cannot close a later refused edit. */
export function committedScopes(pass: Pick<CuratorPass, "id" | "scopes" | "evidence">): Set<string> {
  return new Set(scopeMembershipRows(pass.scopes.map(canonicalScope)).flatMap(row => row.curationCheckpoint?.pass === pass.id
    && row.curationCheckpoint.revision === row.revision
    && row.curationCheckpoint.revision > (pass.evidence?.editing?.[row.scope] ?? -1) ? [row.scope] : []));
}
/** How many offered decisions are neither in `read` nor behind a rule. */
export function openDecisions(pass: Pick<CuratorPass, "decisionEvidence">, read: readonly string[]): number {
  const seen = new Set(read);
  const rest = (pass.decisionEvidence ?? []).filter(ref => !seen.has(ref.id));
  const memory = rest.length ? roleMemoryCollection() : null;
  return rest.filter(ref => {
    const rule = memory?.get(`r:${ref.id}`);
    return !(rule?.kind === "rule" && !rule.versionOf && rule.source.origin === "decision");
  }).length;
}
function settledTroubles(held: CurationTroubles | undefined, pass: CuratorPass, committed: readonly string[]): CurationTroubles | undefined {
  const unread = pass.outcome === "unread" || pass.outcome === "not-started";
  const left = pass.outcome === "partial" && pass.partialReason !== "sweep-batch";
  const own = projectTrouble(canonicalProject(pass.project));
  const open = new Set(pass.unfinished);
  const working = [...new Set([...pass.evidence?.assigned ?? [], ...committed])].filter(scope => !open.has(scope));
  // A lost host is the seat's own change, and a missing account has its own notice.
  const excused = pass.failure === "no-account" || !!pass.failure?.startsWith("abandoned:");
  const keys = excused || !unread && !left ? [] : open.size ? [...open] : [own];
  if (!unread && !keys.includes(own)) working.push(own);
  const cause = [pass.failure ?? pass.partialReason ?? "", ...(pass.evidence?.readFailure ? [pass.evidence.readFailure] : [])].filter(Boolean).join(": ").slice(0, 300);
  return foldTroubles(held, pass.id, keys.map(key => {
    const owner = key === own ? null : scopeProject(key);
    return { key, cause, project: canonicalProject(owner === null || isLegatusScope(key) ? pass.project : owner) };
  }), working);
}
export interface CurationTroubleNotice {
  episode: string;
  /** The pass that worked again; null while the trouble lasts. */
  recovered: string | null;
  scopes: string[];
  cause: string;
}
/** What the seats of these projects still have to hear: one entry per episode,
 * and one per pass that ended a part of it. */
export function curationTroubleNotices(projects: readonly string[]): CurationTroubleNotice[] {
  if (!roleMemorySelectorEnabled()) return [];
  const machine = curationCollection()?.get("machine");
  const notices = new Map<string, CurationTroubleNotice>();
  if (machine?.kind === "machine") for (const [key, trouble] of Object.entries(machine.troubles ?? {})) {
    if (!trouble.episode || trouble.told && !trouble.recovered || !projects.includes(trouble.project)) continue;
    const recovered = trouble.recovered ?? null, id = `${trouble.episode}:${recovered}`;
    const notice = notices.get(id) ?? { episode: trouble.episode, recovered, scopes: [], cause: trouble.cause };
    if (!key.startsWith("pass:")) notice.scopes.push(key);
    notices.set(id, notice);
  }
  return [...notices.values()];
}
export function acknowledgeCurationTrouble(projects: readonly string[], { episode, recovered }: Pick<CurationTroubleNotice, "episode" | "recovered">): void {
  if (!roleMemorySelectorEnabled()) return;
  curationCollection()?.boundedPatch(2, tx => {
    const machine = tx.get("machine");
    if (machine?.kind === "machine" && machine.troubles) tx.put({ ...machine, troubles: acknowledgeTrouble(machine.troubles, projects, episode, recovered) });
  });
}

/** The turn ended and work it had taken is still open. */
function leftWork(next: CuratorPass, failure: string) {
  next.failure = failure;
  if (!next.outcome) { next.state = "failed"; return; }
  next.outcome = next.state = "partial"; next.partialReason = "incomplete";
}
export function patchPass(id: string, patch: Partial<CuratorPass>): CuratorPass | null {
  if (patch.state && !["claimed", "launching", "running"].includes(patch.state)) {
    return withEditFence(id, () => patchPassState(id, patch));
  }
  return patchPassState(id, patch);
}

function patchPassState(id: string, patch: Partial<CuratorPass>): CuratorPass | null {
  const original = readPassAuthority(id);
  const projectRowsBefore = original ? projectRows(original.project) : [];
  const result = curationCollection(true)!.boundedPatch(16, tx => {
    const held = tx.get(`r:${id}`); if (held?.kind !== "pass") return null;
    if (!passIsLive(held) && patch.state) return held;
    const next = { ...held, ...patch, id, kind: "pass" as const, project: held.project, scopes: held.scopes, admittedHost: held.admittedHost ?? patch.admittedHost, launchBody: held.launchBody ?? patch.launchBody };
    if (next.state === "succeeded" && held.sweepHasMore) {
      next.state = "partial";
      next.partialReason = "sweep-batch";
      if (next.outcome) next.outcome = "partial";
    }
    // What a turn cut short had only read, it may not have judged.
    const cutShort = next.partialReason === "timed-out" || next.partialReason === "interrupted";
    // A read can be complete and already stale, or the SQLite writer may
    // have refused an edit before even its intent row could be written.
    // Reconcile both facts under the same lease that ends the pass.
    if (passIsLive(held) && next.evidence && next.outcome && (next.state === "succeeded" || next.state === "partial")) {
      const editing = { ...next.evidence.editing };
      for (const [scope, revision] of Object.entries(pendingEdits(id))) {
        const key = canonicalScope(scope);
        editing[key] = Math.max(editing[key] ?? 0, revision);
      }
      if (Object.keys(editing).length) next.evidence = { ...next.evidence, editing };
      const scopes = new Set([...(next.evidence.assigned ?? []), ...Object.keys(editing)]);
      const current = new Map(scopeMembershipRows([...scopes].map(canonicalScope)).map(row => [row.scope, row]));
      const unfinished = new Set(next.unfinished);
      for (const scope of scopes) {
        const row = current.get(canonicalScope(scope)), mark = row?.curationCheckpoint;
        if (mark?.pass === id && mark.revision === row?.revision && mark.revision > (editing[scope] ?? -1)) continue;
        if (editing[scope] !== undefined || next.evidence.reviewed?.[scope] !== (row?.revision ?? 0)) unfinished.add(scope);
      }
      if (unfinished.size) {
        next.unfinished = [...unfinished];
        if (next.state === "succeeded" || next.partialReason === "sweep-batch") {
          next.state = next.outcome = "partial";
          next.partialReason = "incomplete";
        }
      }
    }
    const committed = !passIsLive(next) && next.outcome ? [...committedScopes(next)] : [];
    let pendingDecisionCopies: string[] | undefined;
    const sweepOpen = new Set<string>();
    if ((patch.state === "succeeded" || patch.state === "partial") && held.budgetSweepCandidates) {
      const missing = Object.entries(held.budgetSweepCandidates).filter(([scope, ids]) => {
        let row: ReturnType<typeof roleRowWithHistory> | undefined;
        return ids.some(candidate => {
          const rule = roleMemoryCollection()?.get(`r:${candidate}`);
          if (rule?.kind !== "rule") return true;
          if (rule.state !== "archived" || rule.reason === "deleted" || rule.sweepReviewedAt === rule.changedAt) return false;
          // An older writer may have recorded the review as a restoration.
          row ??= roleRowWithHistory(`s:${canonicalScope(scope)}`);
          return !(row?.kind === "scope" && row.history.some(change => change.pass === id && !change.revertedAt && change.restored?.includes(candidate)));
        });
      });
      for (const [scope] of missing) sweepOpen.add(canonicalScope(scope));
      if (missing.length) {
        if (next.outcome) next.unfinished = [...new Set([...(next.unfinished ?? []), ...sweepOpen])];
        if (patch.state === "succeeded") { delete next.partialReason; leftWork(next, `budget-sweep-incomplete: ${missing.length} scopes`); }
      }
    }
    if (passIsLive(held) && !passIsLive(next) && held.budgetSweepCandidates) {
      const remainingCopies = legacyDecisionPairs.filter(({ copy, original }) => {
        const source = recoveryEndpoint(original);
        const replacement = recoveryEndpoint(copy);
        if (!claimedDecisionCopy(held, copy, source, replacement)) return false;
        return replacement?.state !== "active" || source?.id !== replacement.id;
      });
      pendingDecisionCopies = remainingCopies.map(pair => pair.copy);
      if (next.state === "succeeded" && remainingCopies.length) leftWork(next, `decision-copy-merge-incomplete: ${remainingCopies.length} copies`);
    }
    if (passIsLive(held) && !passIsLive(next) && next.state !== "succeeded") {
      // A late settlement or a restart can reconstruct progress even when
      // acknowledgement or the separate count refresh never ran.
      const checkpoint: Record<string, number> = {};
      for (const row of scopeMembershipRows(held.scopes.map(canonicalScope))) {
        const mark = row.curationCheckpoint;
        if (next.unfinished?.includes(row.scope) || sweepOpen.has(row.scope)) continue;
        if (mark?.revision === row.revision && mark.pass === id || held.checkpoint?.[row.scope] === row.revision
          || !cutShort && held.evidence?.reviewed?.[row.scope] === row.revision) {
          checkpoint[row.scope] = row.revision;
        }
      }
      if (next.state === "partial" || Object.keys(checkpoint).length) next.checkpoint = checkpoint;
    }
    if (!passIsLive(next)) Object.assign(next, sweepCounts(next));
    if (passIsLive(held) && !passIsLive(next) && next.outcome) {
      // A launch that never became an agent spends a retry it was given and
      // earns none. One more archive batch is the plan of a sweep.
      if (next.outcome === "changed" || next.outcome === "reviewed" || next.partialReason === "sweep-batch") delete next.unsettled;
      else if (next.outcome !== "not-started" || held.unsettled) next.unsettled = (held.unsettled ?? 0) + 1;
    }
    tx.put(next);
    if (next.conversationId) tx.put({ kind: "conversation", conversationId: next.conversationId, pass: id });
    if (next.state === "failed" && next.failure === "no-account") {
      const warningKey = `w:${next.project}`;
      const warning = tx.get(warningKey);
      const episode = next.noAccountEpisode ?? next.id;
      if (warning?.kind !== "no-account-warning" || warning.episode !== episode) tx.put({
        kind: "no-account-warning", project: next.project,
        episode, passId: next.id,
      });
    }
    if (!passIsLive(next)) {
      const machine = tx.get("machine");
      // An unfinished rule scope takes nothing from the decisions reviewed.
      const worked = next.state === "succeeded" || next.state === "partial";
      const reviewed = worked && !cutShort ? held.decisionReadIds ?? [] : [];
      const completed = worked && !!held.decisionEvidence && !openDecisions(held, reviewed);
      if (machine?.kind === "machine" && machine.current === id) tx.put({ ...machine, current: null,
        ...(next.state === "succeeded" ? { lastSucceededAt: next.endedAt ?? held.claimedAt } : {}),
        ...(completed && !held.decisionEvidenceHasMore ? { decisionsThrough: held.claimedAt, decisionReviewedIds: [] }
          : reviewed.length
            ? { decisionReviewedIds: [...new Set([...(machine.decisionReviewedIds ?? []), ...reviewed])] } : {}),
        ...(pendingDecisionCopies ? { pendingDecisionCopies } : {}),
        ...(next.outcome ? { troubles: settledTroubles(machine.troubles, next, committed) } : {}),
        ...(held.budgetSweepCandidates ? { budgetSweepEndedAt: next.endedAt ?? held.claimedAt } : {}),
        ...(next.state === "succeeded" && held.decisionArchiveSweep ? { decisionArchiveSweepCompletedAt: next.endedAt ?? held.claimedAt } : {}),
        ...(next.state === "succeeded" && held.budgetSweepCandidates ? { budgetSweepCompletedAt: next.endedAt ?? held.claimedAt } : {}) });
      const projectKey = canonicalProject(held.project), stored = tx.get(`p:${projectKey}`);
      const project = combineProjectRows(projectKey, [...projectRowsBefore, ...(stored?.kind === "project" ? [stored] : [])]);
      if (project) {
        const positions = { ...project.reviewed };
        if (passIsLive(held) && next.state === "succeeded") {
          for (const scope of held.evidence?.assigned ?? []) {
            const revision = held.evidence?.reviewed?.[scope];
            if (revision !== undefined && !committed.includes(scope)) positions[scope] = { revision, at: next.endedAt ?? held.claimedAt };
          }
        }
        tx.put({ ...project, reviewed: positions, current: project.current === id ? null : project.current,
          lastAt: [project.lastAt, next.endedAt ?? held.claimedAt].filter((at): at is string => !!at).sort().at(-1) ?? null });
      }
      // The service project hosts no curator. A pass that worked on its scopes
      // is its last pass too, so its panel names the run that read its rules.
      const guests = new Set(!passIsLive(held) ? [] : [...held.evidence?.assigned ?? [], ...committed].filter(isLegatusScope).map(scope => canonicalProject(scopeProject(scope)!)));
      for (const guest of guests) {
        if (guest === projectKey) continue;
        const row = tx.get(`p:${guest}`), prior = row?.kind === "project" ? row : null;
        tx.put({ kind: "project", project: guest, current: null, lastClaimAt: held.claimedAt, claimRevisions: {}, ...prior,
          lastAt: next.endedAt ?? held.claimedAt, passes: [...(prior?.passes ?? []).filter(pass => pass !== id), id] });
      }
    }
    return next;
  });
  if (patch.state && !["claimed", "launching", "running"].includes(patch.state) && result && !passIsLive(result)) finishEdits(id);
  return result;
}
export function curationView(project: string, now = Date.now(), scopeRows = curationScopes(project), cacheSummary = true) {
  scopeRows = selectCurationScopeRows(project, scopeRows);
  const { lastAt, nextAt, newLessons } = curationStatus(project, now, undefined, scopeRows, cacheSummary);
  // A call touching several scopes leaves the same receipt in each history.
  // Preserve readPass's last-scope-wins deduplication by (pass, timestamp).
  const calls = new Map<string, Map<string, CuratorPass["counts"]>>();
  for (const scope of scopeRows) for (const h of scope.history) if (h.pass && h.counts) {
    let pass = calls.get(h.pass);
    if (!pass) calls.set(h.pass, pass = new Map());
    pass.set(h.at, h.counts);
  }
  const passes = (projectRow(project)?.passes ?? []).slice().reverse().flatMap(id => {
    const pass = readPassAuthority(id); if (!pass) return [];
    const { state, claimedAt, endedAt, failure, counts, revertedAt, skipped } = pass;
    const receipts = calls.get(id);
    const summed = { ...counts };
    if (receipts?.size) for (const field of Object.keys(summed) as (keyof typeof counts)[]) {
      summed[field] = [...receipts.values()].reduce((n, call) => n + call[field], 0);
    }
    return [{ id, state, claimedAt, endedAt, failure, counts: summed, ...sweepCounts(pass), ...(revertedAt ? { revertedAt } : {}), ...(skipped ? { skipped } : {}) }];
  });
  return { lastAt, nextAt, newLessons, passes };
}

/** Normally just the current and last pass of each physical project. */
function* panelPassSteps(project: string, fence?: CurationReadFence, maxVisits = Infinity): Generator<null,
  { live: CuratorPass | null; last: CuratorPass | null; lastDeferred?: true }> {
  const rows = projectRows(project, fence);
  const live = rows.map(row => row.current ? observedPass(row.current, fence) : null).find(passIsLive) ?? null;
  let latestCompleted: CuratorPass | null = null;
  let visits = 0;
  yield null;
  for (const row of rows) {
    // Pass ids are appended in claim order. The newest entry can be the live
    // pass, so walk back only to this row's newest completed pass; never
    // materialize the retained history for a panel read.
    for (let index = row.passes.length - 1; index >= 0; index--) {
      if (visits++ >= maxVisits) return { live, last: null, lastDeferred: true };
      const pass = observedPass(row.passes[index]!, fence);
      yield null;
      if (!pass) continue;
      if (passIsLive(pass)) continue;
      if (!latestCompleted || pass.claimedAt > latestCompleted.claimedAt) latestCompleted = pass;
      break;
    }
  }
  return { live, last: latestCompleted };
}
export function curationPanelRuns(project: string) {
  const selected = finishRead(panelPassSteps(project));
  return { live: selected.live ? readPass(selected.live.id) : null, last: selected.last ? readPass(selected.last.id) : null };
}
/** Run identities remain readable when history-derived counts or scheduling
 * exceed the panel deadline. The caller marks their counts unavailable. */
export function curationPanelRunMetadata(project: string) {
  // Save the live run first. Bound the search for the last run if a damaged
  // history contains a long suffix of missing or unfinished pass rows.
  return finishRead(panelPassSteps(project, undefined, 32));
}
/** One deadline and freshness fence cover both displayed pass counts and status. */
export async function curationPanelDataCooperatively(project: string, now: number, setting: ReturnType<typeof effectiveCurationSetting>, signal?: AbortSignal) {
  return curationReadCooperatively(function* (fence) {
    let runs: ReturnType<typeof curationPanelRuns> = { live: null, last: null };
    try {
      const selected = yield* panelPassSteps(project, fence);
      const live = selected.live ? yield* readPassSteps(selected.live.id, fence) : null;
      yield null;
      const last = selected.last ? yield* readPassSteps(selected.last.id, fence) : null;
      runs = { live, last };
      yield null;
      const status = yield* curationStatusSteps(project, now, setting, undefined, true, fence);
      return { runs, status };
    } catch (error) { return { runs, error }; }
  }, signal, "memory.curation-panel");
}
