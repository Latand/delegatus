import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { yieldToRuntime } from "@/lib/cooperative";
import { statePath } from "@/lib/configDir";
import { projectAliasResolver, projectAliasSnapshot } from "@/lib/projects/aliases";
import { lastScannedProjectCatalog } from "@/lib/scanner/scanCache";
import { databaseFileIdentity } from "@/lib/state/currentDatabase";
import { waitForStateLock } from "@/lib/state/lockWait";
import { readStateCollectionSelection, SqliteStateCollection } from "@/lib/state/sqliteStateStore";
import { scopeProject } from "../roleScopes";
import { canonicalScope, lessonKnownValuesFile, newRuleId, refreshLessonKnownValues, roleMemoryCollection } from "../roleStore";
import { profileWrites } from "./apply";
import { ProfileError, type ProfileRule, scopeDirectory, writeRule } from "./format";
import { type Change, type Conflict, type DeferredImport, planProfileMerge, projectMapping, type RuleTree } from "./merge";
import { collection, type IndexRow, memoryRevision, privacyReview, projectChanges } from "./projection";
import { blobId, objectId } from "./repository";
import { bindings, getBinding, type Binding, type MergedBinding, type SyncRecord } from "./service";
import { conflictReason, readFetchedProfileRule, readReviewRow } from "./syncRecords";

type Delta = Awaited<ReturnType<typeof projectChanges>>;
export interface MergeInput {
  base: { ref: string | null; rules: RuleTree };
  remote: { ref: string; rules: RuleTree };
}
export type Resolution = "local" | "remote" | "both" | "keep" | "delete";
const file = () => statePath("state.sqlite");
const stale = () => new ProfileError("review_changed", 409);
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function assertTransportSettled(binding: Binding) {
  // An expired attempt can still have an accepted push awaiting recovery.
  if (binding.attempt || typeof binding.pendingPush === "object") throw new ProfileError("sync_in_progress", 409);
}
async function reviewQueues(binding: Binding) {
  const conflicts: Conflict[] = [];
  const deferred = new Map<string, DeferredImport>();
  const saved = readStateCollectionSelection(file(), collection, { prefixes: ["conflict:", "deferred:"] });
  for (const { key, valueJson } of saved?.rows ?? []) {
    const row = readReviewRow(key, valueJson);
    if (row.kind === "conflict") conflicts.push(row);
    else deferred.set(row.id, row);
  }
  if (conflicts.length !== (binding.conflictCount ?? 0) || deferred.size !== (binding.deferredCount ?? 0)) {
    if ((await getBinding()).generation !== binding.generation) throw stale();
    throw new ProfileError("corrupt_profile_review_queue", 500);
  }
  return { conflicts, deferred };
}
function active(id: string) {
  const row = roleMemoryCollection()?.get("r:" + id);
  return row?.kind === "rule" && row.state === "active" && !row.versionOf ? row : null;
}
function ruleFields(row: ProfileRule): ProfileRule {
  return { id: row.id, scope: row.scope, rule: row.rule, why: row.why };
}

function checkedTree(tree: RuleTree) {
  const rules = new Map<string, ProfileRule>();
  for (const [id, row] of tree) {
    if (id !== row.id) throw new ProfileError("invalid_tree", 422);
    writeRule(row.scope, row);
    rules.set(id, ruleFields(row));
  }
  return rules;
}

function localFolderKeys() {
  const keys = new Set(lastScannedProjectCatalog()?.map(p => p.project));
  const scopes = readStateCollectionSelection(file(), collection, { keysOnly: ["s:project:dir-", "s:role:dir-"] })?.keys ?? [];
  for (const scope of scopes) {
    const key = scopeProject(scope.slice(2));
    if (key) keys.add(key);
  }
  return keys;
}

async function prepare(input: MergeInput) {
  const binding = await getBinding();
  const database = databaseFileIdentity(file());
  if (binding.base !== input.base.ref) throw new ProfileError("base_changed", 409);
  if (!objectId.test(input.remote.ref) || input.base.ref === null && input.base.rules.size) throw new ProfileError("invalid_tree", 422);
  const base = checkedTree(input.base.rules), remote = checkedTree(input.remote.rules);
  const delta = await projectChanges(binding.projection, binding.name, binding.language, new Set(binding.excluded),
    binding.pendingIds ?? [], binding.acknowledgements ?? {});
  const index = readStateCollectionSelection(file(), collection, { prefixes: ["r:"] });
  const entries = new Map((index?.rows ?? []).map(({ valueJson }) => {
    const row = JSON.parse(valueJson) as Extract<IndexRow, { kind: "entry" }>;
    return [row.id, row];
  }));
  for (const key of delta.deleteKeys) if (key.startsWith("r:")) entries.delete(key.slice(2));
  for (const row of delta.records) if (row.kind === "entry") entries.set(row.id, row);
  const local = new Map<string, ProfileRule>();
  const curatorWording = new Set<string>();
  const folders = localFolderKeys();
  const { conflicts, deferred: previousDeferred } = await reviewQueues(binding);
  const savedFetched = readStateCollectionSelection(file(), collection, { prefixes: ["fetched:"] });
  const previousFetched = new Set((savedFetched?.rows ?? []).map(row => readFetchedProfileRule(row.key, row.valueJson).id));
  const waiting = new Set(conflicts.map(row => row.localId));
  let count = 0;
  for (const entry of entries.values()) {
    if (++count % 64 === 0) await yieldToRuntime();
    const project = scopeProject(entry.scope);
    if (project) folders.add(project);
    if (!entry.file && !waiting.has(entry.id)) continue;
    // Unchanged files already have their bytes in Base. Use the S1 index
    // to avoid opening every rule row (and all its local version metadata).
    const before = base.get(entry.id);
    if (before && entry.blob && blobId(writeRule(before.scope, before).text) === entry.blob && !waiting.has(entry.id)) {
      local.set(entry.id, { ...before, scope: scopeDirectory(entry.scope) ? entry.scope : canonicalScope(entry.scope) });
      continue;
    }
    const rule = active(entry.id);
    if (!rule) throw stale();
    local.set(rule.id, { ...ruleFields(rule), scope: scopeDirectory(rule.scope) ? rule.scope : canonicalScope(rule.scope) });
    if (rule.wordingRevision?.by === "curator" && !rule.operatorCorrection && !rule.revisedBy?.revertedTo) curatorWording.add(rule.id);
  }
  const heldBack = new Set([...Object.keys(delta.projection.holds),
    ...binding.heldBack.filter(id => !Object.hasOwn(binding.projection.holds, id))]);
  // A private or shipped scope has no entry in the projection. A colliding
  // remote id must never take over that local row.
  const pinned = new Set(heldBack);
  for (const id of remote.keys()) if (!local.has(id) && active(id)) pinned.add(id);
  const aliases = projectAliasSnapshot();
  const options = { folderMap: binding.folderMap, localFolders: folders, canonicalProject: projectAliasResolver(aliases),
    excluded: binding.excluded, heldBack: [...pinned], conflicts, keptBoth: binding.keptBoth, curatorWording,
    deferred: previousDeferred,
    afterFirstMerge: binding.autoApply || binding.converged };
  const plan = planProfileMerge(base, local, remote, options);
  if (memoryRevision() !== delta.projection.revision) throw stale();
  const incoming = plan.changes.length > 0 || plan.conflicts.length > 0;
  const review = digest([binding.generation, delta.projection.revision, input.remote.ref, plan.changes, plan.conflicts, [...plan.tree]]);
  const previous = new Map(conflicts.map(row => [row.id, row]));
  const changedConflicts = plan.conflicts.filter(row => digest(previous.get(row.id) ?? null) !== digest(row));
  const changedDeferred = plan.deferredRows.filter(row => digest(previousDeferred.get(row.id) ?? null) !== digest(row));
  const deferredIds = new Set(plan.deferredImports);
  const removedDeferred = [...previousDeferred.keys()].filter(id => !deferredIds.has(id)).map(id => "deferred:" + id);
  const fetchedIds = new Set(plan.fetchedRows.map(row => row.id));
  const removedFetched = [...previousFetched].filter(id => !fetchedIds.has(id)).map(id => "fetched:" + id);
  return { plan, binding, delta, database, review, changedConflicts, changedDeferred, removedDeferred, removedFetched,
    aliases: digest(aliases.aliases), heldBack: [...heldBack], needsReview: incoming && !binding.autoApply };
}

export async function previewProfileMerge(input: MergeInput) {
  const { plan, review, needsReview } = await prepare(input);
  const { tree, changes, conflicts, automatic, deferredImports } = plan;
  return { tree, changes, conflicts, automatic, deferredImports, review, needsReview };
}

async function commit(binding: Binding, database: string | null, revision: number, next: Binding,
  aliases: string, record: SyncRecord, changes: Change[], reviewRows: (Conflict | DeferredImport)[], deleteKeys: string[], delta?: Delta,
  fetchedRows: ReturnType<typeof planProfileMerge>["fetchedRows"] = [], deleteFetched: string[] = []) {
  const memory = roleMemoryCollection(true)!;
  const profile = (await bindings())!;
  const writes = await profileWrites(changes, record.id, record.at);
  record.scopes = writes.scopes;
  const fetchedRecords = fetchedRows.map(row => ({ ...row }));
  const refreshPrivacy = writes.records.length > 0 || reviewRows.length > 0 || deleteKeys.length > 0 || fetchedRecords.length > 0 || deleteFetched.length > 0;
  await waitForStateLock("memory.profile.apply", () => SqliteStateCollection.commitPatchesSync([
    { collection: memory as SqliteStateCollection<unknown>, records: writes.records },
    { collection: profile as SqliteStateCollection<unknown>, records: [next, record, ...reviewRows, ...fetchedRecords, ...(delta?.records ?? [])],
      deleteKeys: [...deleteKeys, ...deleteFetched, ...(delta?.deleteKeys ?? [])] },
  ], { beforeMerge: read => {
    const current = profile.get("binding");
    if (current?.kind !== "binding" || current.generation !== binding.generation || databaseFileIdentity(file()) !== database
      || read.revision("role_memory") !== revision || digest(projectAliasSnapshot().aliases) !== aliases) throw stale();
  }, beforeCommit: () => {
    if (refreshPrivacy) fs.rmSync(lessonKnownValuesFile(), { force: true });
  } }), { subject: collection });
  // A crash after COMMIT leaves publication closed. A retry with no further
  // rule changes also repairs the derived file.
  if (refreshPrivacy || !fs.existsSync(lessonKnownValuesFile())) {
    await waitForStateLock("memory.profile.known-values", refreshLessonKnownValues, { subject: "role_memory" });
  }
}

export async function applyProfileMerge(input: MergeInput, reviewed?: string) {
  const { binding, database, delta, plan, review, aliases, heldBack, needsReview, changedConflicts, changedDeferred, removedDeferred, removedFetched } = await prepare(input);
  assertTransportSettled(binding);
  if (reviewed !== undefined && reviewed !== review) throw stale();
  if (needsReview && !reviewed) throw new ProfileError("review_required", 409);
  const at = new Date().toISOString(), id = randomUUID();
  const record: SyncRecord = { kind: "sync", operation: "apply", id, at, base: binding.base, fetched: input.remote.ref,
    scopes: [], conflicts: plan.conflicts.map(c => c.id), automatic: plan.automatic };
  const keptBoth = Object.fromEntries(Object.entries(binding.keptBoth ?? {}).filter(([localId]) => !input.remote.rules.has(localId)));
  const pendingPush = plan.tree.size !== input.remote.rules.size || [...plan.tree].some(([key, row]) => {
    const other = input.remote.rules.get(key);
    return !other || row.rule !== other.rule || row.scope !== other.scope || row.why !== other.why;
  });
  const next: MergedBinding = { ...binding, creator: undefined, plan: undefined, keptBoth, base: input.remote.ref,
    incoming: binding.incoming === input.remote.ref ? null : binding.incoming,
    generation: id, lastMerge: id, conflictCount: plan.conflicts.length, sharedRuleCount: plan.tree.size,
    pendingPush, converged: binding.converged || (!pendingPush && !plan.deferredImports.length && !plan.conflicts.length),
    deferredCount: plan.deferredRows.length, projection: delta.projection, pendingIds: [],
    acknowledgements: delta.reviewed, heldBack, autoApply: binding.autoApply || needsReview,
    lastSync: { at, outcome: plan.conflicts.length ? "conflicts" : "synced" } };
  await commit(binding, database, delta.projection.revision, next, aliases, record, plan.changes, [...changedConflicts, ...changedDeferred],
    removedDeferred, delta, plan.fetchedRows, removedFetched);
  return { parent: input.remote.ref, tree: plan.tree, record };
}

/** S2 calls this only after its compare-and-swap push succeeds. A rejection
 * starts another merge with the durable fetched base left by apply. */
export async function confirmProfilePush(syncId: string, pushed: string) {
  if (!objectId.test(pushed)) throw new ProfileError("invalid_ref", 422);
  const store = await bindings();
  if (!store) throw new ProfileError("no_profile", 404);
  const prior = await getBinding();
  assertTransportSettled(prior);
  await reviewQueues(prior);
  await waitForStateLock("memory.profile.pushed", () => store.boundedPatch(4, tx => {
    const binding = tx.get("binding"), record = tx.get("sync:" + syncId);
    if (!record || binding?.kind !== "binding") throw stale();
    if (record.kind !== "sync" || record.id !== syncId) throw new ProfileError("corrupt_profile_sync", 500);
    if (record.operation !== "apply") throw stale();
    if (record.pushed === pushed) return;
    if (binding.generation !== prior.generation || record.pushed || binding.lastMerge !== syncId || binding.base !== record.fetched) throw stale();
    tx.put({ ...binding, generation: randomUUID(), pendingPush: false, converged: binding.converged || binding.deferredCount === 0, base: pushed });
    tx.put({ ...record, pushed });
  }), { subject: collection });
}

function observed(row: Conflict, binding: Binding) {
  const store = roleMemoryCollection();
  const current = store?.get("r:" + row.localId);
  const local = current?.kind === "rule" && current.state === "active" && !current.versionOf ? ruleFields(current) : null;
  const mapping = projectMapping({ folderMap: binding.folderMap, canonicalProject: projectAliasResolver() });
  if (local) local.scope = mapping.treeScope(local.scope, row.local ?? row.remote ?? undefined);
  const reason = conflictReason(local, row.remote);
  const currentRow: Conflict = { ...row, local, reason };
  const shared = row.localId !== row.id ? store?.get("r:" + row.id) : null;
  const sharedLocal = shared?.kind === "rule" ? { ...ruleFields(shared), state: shared.state } : null;
  const review = digest([binding.profileId, currentRow, current, shared, binding.folderMap,
    local && mapping.storeScope(local.scope), row.remote && mapping.storeScope(row.remote.scope),
    row.remoteAtLocalId && mapping.storeScope(row.remoteAtLocalId.scope)]);
  return { ...currentRow, sharedLocal, review };
}
export async function profileConflicts() {
  const binding = await getBinding();
  const { conflicts } = await reviewQueues(binding);
  return conflicts.map(row => observed(row, binding));
}

export async function resolveProfileConflict(id: string, choice: Resolution, review: string) {
  const binding = await getBinding();
  assertTransportSettled(binding);
  const database = databaseFileIdentity(file()), revision = memoryRevision();
  const { conflicts: queue } = await reviewQueues(binding);
  const open = queue.find(row => row.id === id);
  if (!open || !binding.base) throw stale();
  const row = observed(open, binding);
  if (row.review !== review) throw stale();
  const { local, remote, localId } = row;
  const bothPresent = !!(local && remote);
  if (!(bothPresent ? ["local", "remote", "both"] : ["keep", "delete"]).includes(choice)) throw new ProfileError("invalid_choice", 422);
  const changes: Change[] = [];
  const aliases = projectAliasSnapshot();
  const mapping = projectMapping({ folderMap: binding.folderMap, canonicalProject: projectAliasResolver(aliases), localFolders: localFolderKeys() });
  if (mapping.waiting(remote) || mapping.waiting(row.remoteAtLocalId)) {
    throw new ProfileError("folder_mapping_required", 409);
  }
  const put = (value: ProfileRule, targetId = id, copyOf?: string) => changes.push({ kind: "put", copyOf, row: { ...value, id: targetId, scope: mapping.storeScope(value.scope) } });
  const ids = [id, localId];
  const protectedId = ids.some(key => {
    const rule = active(key);
    const hint = rule && privacyReview(rule);
    return binding.excluded.includes(key) || binding.heldBack.includes(key) || (rule && !scopeDirectory(rule.scope)) || (hint && binding.acknowledgements?.[key] !== hint);
  });
  if (protectedId) throw new ProfileError("rule_pinned", 409);
  const keptBoth = { ...binding.keptBoth };
  if (choice === "both" && local && remote) {
    const memory = roleMemoryCollection(true)!;
    const survivor = localId === id || row.remoteAtLocalId
      ? newRuleId({ get: key => memory.get(key), reservedIds: new Set(ids) }) : localId;
    if (survivor !== localId) put(local, survivor, localId);
    // The new id and the accepted level stay paired until a fetched tree
    // contains them. A rejected push can require several exports of the pair.
    keptBoth[survivor] = id;
    put(remote);
    if (row.remoteAtLocalId) put(row.remoteAtLocalId, localId);
  } else if (choice === "remote" || choice === "keep" && !local) {
    if (remote) put(remote);
    if (row.remoteAtLocalId) put(row.remoteAtLocalId, localId);
    else if (local && localId !== id) changes.push({ kind: "merge", id: localId, into: id });
  } else if (choice === "delete") {
    if (local) changes.push({ kind: "archive", id: localId });
    if (localId !== id && active(id)) changes.push({ kind: "archive", id });
  } else if (local && localId !== id) {
    put(local);
    changes.push({ kind: "merge", id: localId, into: id });
  }
  const at = new Date().toISOString(), pass = randomUUID();
  const conflicts = queue.filter(c => c.id !== id).map(c => c.id);
  const record: SyncRecord = { kind: "sync", operation: "resolve", resolution: { id, choice }, id: pass, at, base: binding.base,
    fetched: binding.base, scopes: [], conflicts, automatic: [] };
  await commit(binding, database, revision, { ...binding, generation: pass, keptBoth, conflictCount: conflicts.length, pendingIds: [...new Set([...(binding.pendingIds ?? []), id, localId])],
    lastSync: { at, outcome: conflicts.length ? "conflicts" : "synced" } }, digest(aliases.aliases), record, changes, [], ["conflict:" + id]);
  return { record };
}
