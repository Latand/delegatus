import type { ProfileLanguage, ProfilePanel, RuleListPage, SyncOutcome } from "./contract";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { procBackend } from "@/lib/proc";
import { databaseFileIdentity } from "@/lib/state/currentDatabase";
import { stateDir, statePath } from "@/lib/configDir";
import { waitForStateLock } from "@/lib/state/lockWait";
import { readSelf } from "@/lib/links/self";
import { initializeStateCollectionsAsync, readStateCollectionSelection, SqliteStateCollection, stateCollectionsInitialized } from "@/lib/state/sqliteStateStore";
import { roleMemoryEnabled, roleMemorySelectorEnabled } from "../settings";
import { roleMemoryCollection } from "../roleStore";
import { ProfileError, ruleId } from "./format";
import { collection, type IndexRow, emptyProjection, manifestText, memoryRevision, privacyReview, projectChanges, type Projection } from "./projection";
import { validateMergeBinding, validateReviewRow, validateSyncRecord } from "./syncRecords";
import { blobId, ProfileRepository } from "./repository";

interface MergeState {
  lastMerge: string;
  converged: boolean;
  deferredCount: number;
  conflictCount: number;
  keptBoth: Record<string, string>;
  sharedRuleCount: number;
  pendingPush: boolean;
}
export type MergedBinding = Binding & MergeState;
export interface Binding extends Partial<MergeState> {
  kind: "binding";
  profileId: string;
  name: string;
  language: ProfileLanguage;
  storage: { kind: "local" };
  generation: string;
  base: string | null;
  parent: string | null;
  baseDatabase?: string | null;
  commitCount: number;
  creator?: { pid: number; expiresAt: number };
  plan?: Pick<Projection, "ruleCount" | "holds">;
  pendingIds?: string[];
  acknowledgements?: Record<string, string>;
  excluded: string[];
  heldBack: string[];
  autoApply: boolean;
  folderMap: Record<string, string>;
  lastSync: SyncOutcome | null;
  projection: Projection;
}
// Keep the most recent accepted delta under its own key. Panel polls never load it.
interface AcceptedPack { kind: "pack"; base: string; data: string }
export interface SyncRecord {
  kind: "sync";
  id: string;
  at: string;
  operation: "apply" | "resolve";
  base: string | null;
  fetched: string;
  pushed?: string;
  scopes: string[];
  conflicts: string[];
  automatic: string[];
  resolution?: { id: string; choice: import("./sync").Resolution };
}
type ProfileRow = Binding | IndexRow | AcceptedPack | SyncRecord | import("./merge").Conflict | import("./merge").DeferredImport;
function key(row: ProfileRow) {
  switch (row.kind) {
    case "sync": case "conflict": case "deferred": return row.kind + ":" + row.id;
    case "entry": return "r:" + row.id;
    case "membership": return "s:" + row.scope;
    default: return row.kind;
  }
}
function validateSyncRow(row: ProfileRow) {
  if (row.kind === "binding") validateMergeBinding(row);
  if (row.kind === "conflict" || row.kind === "deferred") validateReviewRow(row);
  if (row.kind === "sync") validateSyncRecord(row);
}
const seed = { collection, schemaVersion: 1, migrationId: "local-memory-profile-v2", key, loadRecords: () => [] };
let handle: { file: string; store: SqliteStateCollection<ProfileRow> } | undefined;
export async function bindings(create = false) {
  const file = statePath("state.sqlite");
  if (handle?.file === file) return handle.store;
  if (!stateCollectionsInitialized(file, [seed])) {
    if (!create) return null;
    await initializeStateCollectionsAsync(file, [seed]);
  }
  if (handle?.file === file) return handle.store;
  handle?.store.close();
  const store = new SqliteStateCollection<ProfileRow>(file, {
    collection, schemaVersion: 1, key, strictDecode: true, busyMessage: "profile is busy", clone: structuredClone,
    validate: validateSyncRow,
    decode: raw => {
      const row = raw as ProfileRow;
      if (row) validateSyncRow(row);
      if (row?.kind === "sync" || row?.kind === "conflict" || row?.kind === "deferred") return row;
      if (row?.kind === "pack") return typeof row.base === "string" && typeof row.data === "string" ? row : null;
      if (row?.kind === "entry") return typeof row.id === "string" && typeof row.scope === "string" ? row : null;
      if (row?.kind === "membership") return typeof row.scope === "string" && Array.isArray(row.active) ? row : null;
      return row?.kind === "binding" && row.storage?.kind === "local" && typeof row.generation === "string" && row.projection?.holds ? row : null;
    },
  });
  handle = { file, store };
  return store;
}
function bindingRow(store: SqliteStateCollection<ProfileRow> | null) {
  const row = store?.get("binding");
  if (row && row.kind !== "binding") throw new ProfileError("invalid_binding", 500);
  return row ?? null;
}
async function save(prior: Binding | null, next: Binding, options: {
  delta?: Awaited<ReturnType<typeof projectChanges>>; pack?: AcceptedPack; revision?: number; database?: string | null;
} = {}) {
  const store = (await bindings(true))!;
  await waitForStateLock("memory.profile.commit", () => SqliteStateCollection.commitPatchesSync([{
    collection: store as SqliteStateCollection<unknown>, records: [next, ...(options.delta?.records ?? []), ...(options.pack ? [options.pack] : [])], deleteKeys: options.delta?.deleteKeys,
  }], { beforeMerge: read => {
    if (options.database !== undefined && options.database !== databaseFileIdentity(store.filename)) throw new ProfileError("profile_changed", 409);
    if ((bindingRow(store)?.generation ?? null) !== (prior?.generation ?? null)) throw new ProfileError("profile_changed", 409);
    const revision = options.delta?.projection.revision ?? options.revision;
    if (revision !== undefined && (read.revision("role_memory") ?? 0) !== revision) throw new ProfileError("memory_changed", 409);
  } }), { subject: collection });
  return next;
}
export async function getBinding() {
  const row = bindingRow(await bindings());
  if (!row) throw new ProfileError("no_profile", 404);
  return row;
}
function dirty(row: Binding) {
  return Boolean(row.pendingPush || row.pendingIds?.length) || row.projection.revision !== memoryRevision()
    || row.projection.manifestBlob !== blobId(manifestText(row.name, row.language, row.projection.projectCounts));
}
function machineLabel() {
  return readSelf()?.label.replace(/[\r\n\t]/gu, " ").trim().slice(0, 160) || "This machine";
}

async function restoredBinding(row: Binding, identity: string) {
  if (row.baseDatabase) return row.baseDatabase !== identity;
  // Older bindings have no database identity. Match the binding in the
  // backup named by the actual recovery before reconciling that format.
  const { BACKUP_DIRECTORY, lastDatabaseRestore } = await import("@/lib/state/durability");
  const incident = lastDatabaseRestore(stateDir(), "state.sqlite");
  if (!incident?.backup || path.basename(incident.backup) !== incident.backup) return false;
  const saved = readStateCollectionSelection(statePath(BACKUP_DIRECTORY, incident.backup), collection, { keys: ["binding"] })?.rows[0];
  if (!saved) return false;
  const backup = JSON.parse(saved.valueJson) as Binding;
  return backup.profileId === row.profileId && backup.base === row.base;
}
async function settle(repo: ProfileRepository, row: Binding): Promise<Binding> {
  const store = await bindings();
  const base = row.base!;
  const head = await repo.settle(base, row.parent, () => {
    if (bindingRow(store)?.generation !== row.generation) throw new ProfileError("profile_changed", 409);
    const pack = store?.get("pack");
    return pack?.kind === "pack" && pack.base === base ? Buffer.from(pack.data, "base64") : null;
  });
  if (head === undefined) return row;
  const identity = databaseFileIdentity(statePath("state.sqlite"));
  if (!identity || bindingRow(store)?.generation !== row.generation || !await restoredBinding(row, identity))
    throw new ProfileError("profile_changed", 409);
  const { base: recoveredBase, pack, commitCount } = await repo.restoreCommit(base, head, machineLabel());
  const next = await save(row, { ...row, base: recoveredBase, commitCount, generation: randomUUID(), parent: head, baseDatabase: identity },
    { database: identity, pack: pack ? { kind: "pack", base: recoveredBase, data: pack } : undefined });
  // An interruption here leaves the normal parent-to-base move replayable.
  return settle(repo, next);
}
function creatorClaim() {
  // The generation CAS fences the writer. A reused PID can delay the retry
  // hint only through the Git operation and state admission deadline.
  return { pid: process.pid, expiresAt: Date.now() + 90_000 };
}
function creating(row: Binding) {
  return !!row.creator && row.creator.expiresAt > Date.now()
    && (row.creator.pid === process.pid || procBackend.pidAlive(row.creator.pid));
}
function panel(row: Binding | null): ProfilePanel {
  const pausedBy = roleMemoryEnabled() ? null : roleMemorySelectorEnabled() ? "memorySource" : "killSwitch";
  if (!row) return { state: "none" as const, profile: null, pausedBy };
  const counts = row.base ? row.projection : row.plan;
  const holds = counts?.holds ?? {};
  const heldBack = Object.keys(holds).sort().map(id => ({ id, reason: holds[id] }));
  return {
    state: row.base ? "local" : creating(row) ? "creating" : "retryable", pausedBy,
    profile: { profileId: row.profileId, name: row.name, language: row.language, visibility: "private" as const,
      storage: row.storage, base: row.base, commitCount: row.commitCount, ruleCount: row.sharedRuleCount ?? counts?.ruleCount ?? null, conflictCount: row.conflictCount ?? 0,
      heldBackCount: counts ? heldBack.length : null,
      excluded: row.excluded, heldBack,
      lastSync: row.lastSync, dirty: dirty(row) },
  };
}

export async function profilePanel() { return panel(bindingRow(await bindings())); }

async function record(row: Binding) {
  const database = databaseFileIdentity(statePath("state.sqlite"));
  try {
    const repo = new ProfileRepository(row.profileId);
    if (row.base) row = await settle(repo, row);
    else await repo.initialize();
    if (row.base && !dirty(row) && row.lastSync?.outcome === "synced") return panel(row);
    const delta = await projectChanges(row.projection, row.name, row.language, new Set(row.excluded), row.pendingIds ?? [], row.acknowledgements ?? {});
    const { projection, writes, deletes, counts } = delta;
    // A poll during the first Git write sees both counts from one plan.
    if (!row.base) {
      row = await save(row, { ...row, generation: randomUUID(), plan: { ruleCount: projection.ruleCount, holds: projection.holds } }, { database, revision: projection.revision });
    }
    const machine = machineLabel();
    const { base, pack } = await repo.commit(row.base, writes, deletes, { machine, ...counts });
    row = await save(row, { ...row, base, baseDatabase: database, creator: undefined, plan: undefined, pendingIds: [], acknowledgements: delta.reviewed, parent: base === row.base ? row.parent : row.base,
      commitCount: row.commitCount + Number(base !== row.base), generation: randomUUID(), projection,
      heldBack: Object.keys(projection.holds).sort(),
      lastSync: { at: new Date().toISOString(), outcome: "synced" },
    }, { database, delta, pack: pack ? { kind: "pack", base, data: pack } : undefined });
    // After SQLite commits, every operation that uses the ref can replay this CAS.
    return panel(await settle(repo, row));
  } catch (error) {
    if (!row.base || !(error instanceof ProfileError && error.status === 409)) {
      const detail = error instanceof ProfileError ? error.code : "profile_unavailable";
      try { await save(row, { ...row, generation: randomUUID(), creator: undefined, lastSync: { at: new Date().toISOString(), outcome: "failed", detail } }, { database }); }
      catch (writeError) { if (!(writeError instanceof ProfileError && writeError.code === "profile_changed")) throw writeError; }
    }
    throw error;
  }
}

export async function createProfile(name: string, language: ProfileLanguage, excluded: string[]) {
  const row = await save(null, { kind: "binding", profileId: randomUUID(), name, language, storage: { kind: "local" }, generation: randomUUID(),
    base: null, parent: null, creator: creatorClaim(), commitCount: 0, excluded: [...new Set(excluded)].sort(), heldBack: [], folderMap: {}, autoApply: false,
    projection: emptyProjection(), lastSync: null });
  return record(row);
}
export async function recordChanges() {
  const row = await getBinding();
  if (row.lastMerge) throw new ProfileError("shared_sync_required", 409);
  if (row.base) return record(row);
  if (creating(row)) throw new ProfileError("profile_changed", 409);
  return record(await save(row, { ...row, generation: randomUUID(), creator: creatorClaim(), plan: undefined, lastSync: null }));
}
export async function setExclusion(id: string, excluded: boolean) {
  const row = await getBinding();
  if (!row.base && creating(row)) throw new ProfileError("profile_changed", 409);
  const ids = new Set(row.excluded);
  if (ids.has(id) === excluded) return panel(row);
  if (excluded) ids.add(id);
  else ids.delete(id);
  return panel(await save(row, { ...row, generation: randomUUID(), excluded: [...ids].sort(),
    pendingIds: [...new Set([...(row.pendingIds ?? []), id])] }));
}
export async function acknowledgeRule(id: string, review: string) {
  const binding = await getBinding();
  const revision = memoryRevision();
  const row = roleMemoryCollection()?.get("r:" + id);
  if (binding.projection.holds[id] !== "privacy_hint" || row?.kind !== "rule" || row.state !== "active" || row.versionOf
    || privacyReview(row) !== review) throw new ProfileError("review_changed", 409);
  return panel(await save(binding, { ...binding, generation: randomUUID(),
    acknowledgements: { ...binding.acknowledgements, [id]: review },
    pendingIds: [...new Set([...(binding.pendingIds ?? []), id])] }, { revision }));
}
/** The panel polls metadata. Fetch private text only when a list opens. */
export async function listedRules(kind: "heldBack" | "excluded", cursor: string | null): Promise<RuleListPage> {
  if (cursor !== null && !ruleId.test(cursor)) throw new ProfileError("invalid_cursor", 400);
  const binding = await getBinding();
  const holds = binding.plan?.holds ?? binding.projection.holds;
  const ids = kind === "excluded" ? binding.excluded : Object.keys(holds).sort();
  const offset = cursor === null ? 0 : ids.indexOf(cursor);
  if (offset < 0) throw new ProfileError("invalid_cursor", 400);
  const store = roleMemoryCollection();
  const items: RuleListPage["items"] = ids.slice(offset, offset + 40).map(id => {
    const row = store?.get("r:" + id);
    const local = row?.kind === "rule" && !row.versionOf && row.state === "active"
      && (row.scope === "machine" || row.scope.startsWith("role:") || row.scope.startsWith("project:"));
    const review = local && kind === "heldBack" && holds[id] === "privacy_hint" ? privacyReview(row) : null;
    return { id, ...(review ? { review, acknowledged: binding.acknowledgements?.[id] === review } : {}),
      reason: kind === "excluded" ? "excluded" : holds[id],
      rule: local ? row.rule : null, why: local ? row.why : null, scope: local ? row.scope : null };
  });
  return { items, nextCursor: ids[offset + 40] ?? null };
}
async function committed() {
  const row = await getBinding();
  if (!row.base) throw new ProfileError("no_commit", 409);
  const repo = new ProfileRepository(row.profileId);
  const settled = await settle(repo, row);
  return { repo, head: settled.base! };
}
export async function profileHistory(cursor: string | null) {
  const { repo, head } = await committed();
  return repo.historyPage(head, cursor);
}
export async function exportProfile() { return (await committed()).repo.bundle(); }
