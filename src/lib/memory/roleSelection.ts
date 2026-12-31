import { createHash } from "node:crypto";
import { statePath } from "@/lib/configDir";
import { initializeStateCollectionsAsync, SqliteStateCollection, stateCollectionsInitialized } from "@/lib/state/sqliteStateStore";
import { blockLayout, renderLearnedRulesSelection } from "./roleRender";
import { localLeftOutLine, storedLeftOutLine } from "./leftOutRules";
import { roleMemoryCollection, type learnedRulesSnapshot } from "./roleStore";
import type { MemoryEngineStart } from "./deliveryLedger";
import type { RoleMemoryRule } from "./roleTypes";
import metadata from "../../../package.json";
import { frozenSwarmRule } from "./swarmPack";
import { scopeKind } from "./roleScopes";
import { swarmRulesEnabled } from "./settings";
import { engineMemoryOff } from "./source";
import { isSelectionEvidence, type SelectionEvidence } from "./roleSelectionProvider";
import { alwaysOn, SHADOW_BLOCK_MAX_BYTES, type ShadowSelection } from "./roleSelect";

type Attempt = NonNullable<MemoryEngineStart["attempt"]>;
type Snapshot = ReturnType<typeof learnedRulesSnapshot>;
export type SelectionRemoval = { id: string; reason: "deleted" | "unresolved"; at: string };
export interface RoleMemorySelection extends Attempt {
  createdAt: string;
  release: string;
  mode: "whole" | "bm25" | "jev";
  shadow: boolean;
  selector: "whole" | "bm25" | "jev";
  selectorVersion: string;
  reason: string;
  scopes: string[];
  block: string;
  entries: [number, string, string][];
  scores: [string, number][];
  shadowIds: string[];
  removed: SelectionRemoval[];
  evidence?: SelectionEvidence;
}
export const selectionKey = (attempt: Attempt) => JSON.stringify([attempt.pipelineId, attempt.stageId, attempt.attempt]);
/** Legacy rows that skipped selection. */
export const legacySelectionBypass = (row: RoleMemorySelection) => row.mode === "whole" && row.selector === "whole" && row.selectorVersion === "1" && ["whole", "no-brief"].includes(row.reason);
const key = selectionKey;
const seed = { collection: "role_memory_selection", schemaVersion: 1, migrationId: "role-memory-selection-v1", key, loadRecords: (): RoleMemorySelection[] => [] };
function decode(value: unknown): RoleMemorySelection | null {
  if (!value || typeof value !== "object") return null;
  const row = value as RoleMemorySelection;
  const fields = ["pipelineId", "stageId", "attempt", "createdAt", "release", "mode", "shadow", "selector", "selectorVersion", "reason", "scopes", "block", "entries", "scores", "shadowIds", "removed"];
  if (Object.keys(row).some(field => !fields.includes(field) && field !== "evidence") || fields.some(field => !(field in row))
    || ("evidence" in row && !isSelectionEvidence(row.evidence))
    || typeof row.pipelineId !== "string" || typeof row.stageId !== "string" || !Number.isSafeInteger(row.attempt) || row.attempt < 1
    || !Number.isFinite(Date.parse(row.createdAt)) || typeof row.release !== "string" || !["whole", "bm25", "jev"].includes(row.mode) || typeof row.shadow !== "boolean"
    || !["whole", "bm25", "jev"].includes(row.selector) || typeof row.selectorVersion !== "string" || typeof row.reason !== "string"
    || typeof row.block !== "string" || !Array.isArray(row.scopes) || row.scopes.some(scope => typeof scope !== "string")
    || !Array.isArray(row.entries) || row.entries.some(entry => !Array.isArray(entry) || entry.length !== 3 || !Number.isInteger(entry[0]) || entry[0] < 0 || entry[0] >= row.scopes.length || typeof entry[1] !== "string" || !/^[a-f0-9]{64}$/.test(entry[2]))
    || !Array.isArray(row.removed) || row.removed.some(item => typeof item.id !== "string" || !["deleted", "unresolved"].includes(item.reason) || !Number.isFinite(Date.parse(item.at)))
    || !Array.isArray(row.shadowIds) || row.shadowIds.some(id => typeof id !== "string")
    || !Array.isArray(row.scores) || row.scores.some(score => !Array.isArray(score) || score.length !== 2 || !(row.shadow ? row.shadowIds : row.entries.map(entry => entry[1])).includes(score[0]) || !Number.isFinite(score[1]) || score[1] < 0)) return null;
  return row;
}
export function roleSelectionCollection(): SqliteStateCollection<RoleMemorySelection> | null {
  const file = statePath("state.sqlite");
  if (!stateCollectionsInitialized(file, [seed])) return null;
  return new SqliteStateCollection<RoleMemorySelection>(file, { ...seed, busyMessage: "memory selection busy", decode, clone: structuredClone, strictDecode: true });
}
export async function prepareRoleSelection(): Promise<void> {
  const file = statePath("state.sqlite");
  if (!stateCollectionsInitialized(file, [seed])) await initializeStateCollectionsAsync(file, [seed]);
}
export function memorySelection(attempt: Attempt): RoleMemorySelection | null {
  const store = roleSelectionCollection();
  try { return store?.get(key(attempt)) ?? null; }
  finally { store?.close(); }
}
export function selectionCandidate(attempt: Attempt, snapshot: Snapshot): RoleMemorySelection {
  return { ...attempt, createdAt: new Date().toISOString(), release: process.env.DELEGATUS_HOT_STATE_RELEASE_REVISION ?? process.env.LLV_HOT_STATE_RELEASE_REVISION ?? metadata.version,
    mode: "whole", shadow: false, selector: "whole", selectorVersion: "2", reason: "all-active", scopes: snapshot.scopes.map(scope => scope.scope), block: snapshot.block,
    entries: snapshot.entries, scores: [], shadowIds: [], removed: [] };
}
/** Project the selected ids through the real byte-bounded renderer once. The
 * text, durable entries and ledger ids all describe exactly that projection. */
export function selectedSnapshot(snapshot: Snapshot, selection: Pick<ShadowSelection, "selector" | "shadowIds" | "scores"> & Partial<ShadowSelection>, reader?: "operator", maxBytes = SHADOW_BLOCK_MAX_BYTES) {
  const protectedIds = alwaysOn(snapshot.candidates.flatMap(scope => [...scope.rules]));
  const scopes = snapshot.candidates.map(scope => ({ ...scope, rules: scope.rules
    .filter(rule => selection.selector === "whole" || protectedIds.has(rule.id) || selection.shadowIds.includes(rule.id))
    .sort((a, b) => Number(protectedIds.has(b.id)) - Number(protectedIds.has(a.id))) }));
  const rendered = renderLearnedRulesSelection(scopes, maxBytes, { reader, engineMemoryOff: engineMemoryOff() }, protectedIds, snapshot.candidates.flatMap(scope => [...scope.rules]));
  const rules = rendered.rules.map(rule => ({ id: rule.id, hash: hash(rule.rule) }));
  return { ...snapshot, block: rendered.block, rules,
    entries: rendered.rules.map(rule => [scopes.findIndex(scope => scope.rules.some(candidate => candidate.id === rule.id)), rule.id, hash(rule.rule)] as [number, string, string]),
    scores: selection.scores.filter(([id]) => rules.some(rule => rule.id === id)) };
}
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
/** Only explicit withdrawal or loss of the exact stored text changes a block.
 * Moves, rewrites and all other archives retain the first start's content. */
function withdrawn(row: RoleMemorySelection) {
  const store = roleMemoryCollection();
  const removed = [...row.removed];
  const scopes = row.scopes.map(scope => ({ scope, rules: [] as RoleMemoryRule[] }));
  // A layer or parent a curator changed since stays out of a frozen block.
  const layout = blockLayout(row.block);
  const principles = new Set(layout.parents.values());
  const entries = row.entries.filter(([index, id, digest]) => {
    if (scopeKind(row.scopes[index] ?? "") === "swarm") {
      const exact = frozenSwarmRule(row.scopes[index], id, digest, row.block);
      if (exact) { scopes[index].rules.push(exact); return true; }
      removed.push({ id, reason: "unresolved", at: new Date().toISOString() });
      return false;
    }
    const current = store?.get(`r:${id}`);
    let reason: SelectionRemoval["reason"] | null = current?.kind === "rule" && current.reason === "deleted" ? "deleted" : null;
    const versions = current?.kind === "rule" ? [current, ...(current.versions ?? []).map(version => store?.get(`r:${version}`))] : [];
    const exact = versions.find(rule => rule?.kind === "rule" && hash(rule.rule) === digest);
    if (exact?.kind !== "rule" || !scopes[index]) reason ??= "unresolved";
    if (reason) { removed.push({ id, reason, at: new Date().toISOString() }); return false; }
    scopes[index].rules.push({ ...exact as RoleMemoryRule, id, scope: row.scopes[index],
      ...(principles.has(id) ? { layer: "principle", parent: undefined } : { parent: layout.parents.get(id) }) });
    return true;
  });
  return { scopes, row: entries.length === row.entries.length ? row : { ...row, block: renderLearnedRulesSelection(scopes, Infinity, {}, undefined, [], storedLeftOutLine(row.block)).block, entries,
    scores: row.scores.filter(([id]) => entries.some(([, retained]) => retained === id)), removed } };
}

/** Select under the same writer that reserves the first start. On resume
 * the original selection is authoritative, even after a policy change. */
export function fullAttemptSelection(attempt: Attempt, read: () => Snapshot | undefined) {
  return freeze(attempt, () => {
    const snapshot = read();
    return snapshot && { candidate: selectionCandidate(attempt, snapshot), snapshot, current: true };
  }, SHADOW_BLOCK_MAX_BYTES);
}

export function frozenSelection(candidate: RoleMemorySelection, snapshot?: Snapshot, maxBytes = SHADOW_BLOCK_MAX_BYTES) {
  return freeze(candidate, () => ({ candidate, snapshot }), maxBytes)!;
}

/** Called inside ledger admission. No network or asynchronous work holds this lock. */
function freeze(attempt: Attempt, create: () => { candidate: RoleMemorySelection; snapshot?: Snapshot; current?: true } | undefined, maxBytes: number) {
  const store = roleSelectionCollection();
  if (!store) throw Error("memory selection is not prepared");
  try { return store.boundedPatch(2, tx => {
    const saved = tx.get(key(attempt));
    const existing = saved && !legacySelectionBypass(saved) ? saved : null;
    const created = existing ? undefined : create();
    const candidate = existing ?? created?.candidate;
    if (!candidate) return undefined;
    const snapshot = created?.snapshot;
    // The freshly read set is already current and filtered. Do not read
    // its full history or each rule again inside the writer transaction.
    if (created?.current && snapshot) {
      tx.put(candidate);
      return { block: candidate.block, scopes: snapshot.scopes, rules: snapshot.rules, entries: candidate.entries,
        reason: candidate.reason, shadowIds: candidate.shadowIds, removed: candidate.removed };
    }
    let { row, scopes } = withdrawn(candidate);
    // A new full attempt is frozen even when its block exceeds the old
    // selection limit. A legacy selection keeps its original size policy.
    const full = row.selector === "whole" && row.selectorVersion === "2" && row.reason === "all-active";
    if (row.shadow || (!full && Buffer.byteLength(row.block) > maxBytes)) {
      // Retire persisted shadow rows too. Their chosen ids and exact historical
      // texts already exist; conversion needs no new decision or current rewrite.
      const selected = scopes.map(scope => ({ ...scope, rules: scope.rules.filter(rule => !row.shadow || row.selector === "whole" || row.shadowIds.includes(rule.id)) }));
      const rendered = renderLearnedRulesSelection(selected, maxBytes, { engineMemoryOff: engineMemoryOff() }, alwaysOn(selected.flatMap(scope => scope.rules)), scopes.flatMap(scope => scope.rules), storedLeftOutLine(row.block));
      const ids = new Set(rendered.rules.map(rule => rule.id));
      row = { ...row, mode: row.selector, shadow: false, block: rendered.block, entries: row.entries.filter(([, id]) => ids.has(id)), scores: row.scores.filter(([id]) => ids.has(id)) };
      scopes = selected.map(scope => ({ ...scope, rules: scope.rules.filter(rule => ids.has(rule.id)) }));
    }
    if (!existing || row !== existing) tx.put(row);
    // Consent also applies to resumed attempts. Retain the first durable
    // selection; the ledger records only the scopes delivered this time.
    const visible = scopes.filter(scope => scopeKind(scope.scope) !== "swarm" || swarmRulesEnabled());
    const entries: RoleMemorySelection["entries"] = row.entries.flatMap(([index, id, digest]) => {
      const next = visible.indexOf(scopes[index]);
      return next < 0 ? [] : [[next, id, digest] as [number, string, string]];
    });
    const delivered = { scopes: visible.map(scope => scope.scope), entries,
      block: visible.length === scopes.length ? row.block : renderLearnedRulesSelection(visible, Infinity, { engineMemoryOff: engineMemoryOff() }, undefined, [], localLeftOutLine(row.block)).block };
    return { block: delivered.block, scopes: !existing && snapshot ? snapshot.scopes.filter(scope => delivered.scopes.includes(scope.scope)) : delivered.scopes.map(scope => ({ scope, revisions: [] })),
      rules: delivered.entries.map(([, id, hash]) => ({ id, hash })), entries: delivered.entries,
      reason: existing ? "frozen" : row.reason, shadowIds: row.shadowIds, removed: row.removed, evidence: row.evidence };
  }); } finally { store.close(); }
}
