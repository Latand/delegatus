import type { ProfileLanguage, ProfilePanel, RuleListPage, SyncOutcome, ProfileStorage, SyncOrigin } from "./contract";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { procBackend } from "@/lib/proc";
import { databaseFileIdentity } from "@/lib/state/currentDatabase";
import { stateDir, statePath } from "@/lib/configDir";
import { STATE_LOCK_WAIT_MS, waitForStateLock } from "@/lib/state/lockWait";
import { readSelf } from "@/lib/links/self";
import { initializeStateCollectionsAsync, readStateCollectionSelection, SqliteStateCollection, stateCollectionsInitialized } from "@/lib/state/sqliteStateStore";
import { roleMemoryEnabled, roleMemorySelectorEnabled } from "../settings";
import { roleMemoryCollection } from "../roleStore";
import { ProfileError, ruleId } from "./format";
import { collection, type IndexRow, emptyProjection, manifestText, memoryRevision, privacyReview, projectChanges, type Projection } from "./projection";
import { decodeBinding, decodeFetchedProfileRule, decodeSyncRecord, readBinding, decodeReviewRow } from "./syncRecords";
import { ProfileTransport, remoteAddress } from "./remote";
import { viewerReleaseOwnsTraffic } from "@/lib/viewerReleaseTraffic";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { blobId, objectId, ProfileRepository } from "./repository";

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
export interface Binding extends Partial<Omit<MergeState, "pendingPush">> {
  kind: "binding";
  profileId: string;
  name: string;
  language: ProfileLanguage;
  storage: ProfileStorage;
  // The local Git ref and recovery pack track localHead and parent. The shared
  // base can move independently when incoming rules are applied or delivered.
  localHead: string | null;
  deliveredLocal?: string;
  pendingPush?: { head: string; local: string } | boolean;
  incoming?: string | null;
  attempt?: { id: string; deadline: number; origin: SyncOrigin };
  lastStart?: number;
  observed?: { revision: number; at: number };
  generation: string;
  base: string | null;
  parent: string | null;
  // Identity recorded with localHead. Shared-base updates preserve it so an
  // unsettled local ref can still recognize that SQLite was restored.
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
type ProfileRow = Binding | IndexRow | AcceptedPack | SyncRecord | import("./merge").Conflict | import("./merge").DeferredImport | import("./merge").FetchedProfileRule;
function key(row: ProfileRow) {
  switch (row.kind) {
    case "sync": case "conflict": case "deferred": case "fetched": return row.kind + ":" + row.id;
    case "entry": return "r:" + row.id;
    case "membership": return "s:" + row.scope;
    default: return row.kind;
  }
}
function decodeProfileRow(raw: unknown): ProfileRow {
  const row = raw as ProfileRow | null;
  switch (row?.kind) {
    case "binding": return decodeBinding(raw);
    case "sync": return decodeSyncRecord(raw);
    case "conflict": case "deferred": return decodeReviewRow(raw);
    case "fetched": return decodeFetchedProfileRule(raw);
    case "pack": if (typeof row.base === "string" && typeof row.data === "string") return row; break;
    case "entry": if (typeof row.id === "string" && typeof row.scope === "string") return row; break;
    case "membership": if (typeof row.scope === "string" && Array.isArray(row.active)) return row; break;
  }
  throw new ProfileError("corrupt_profile_record", 500);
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
    validate: decodeProfileRow, decode: decodeProfileRow,
    decodeError: error => error instanceof ProfileError ? error : new ProfileError("corrupt_profile_record", 500),
  });
  handle = { file, store };
  return store;
}
function bindingRow(store: SqliteStateCollection<ProfileRow> | null) {
  const row = store?.get("binding");
  if (row && row.kind !== "binding") throw new ProfileError("corrupt_profile_merge_binding", 500);
  return row ?? null;
}
async function save(prior: Binding | null, next: Binding, options: {
  delta?: Awaited<ReturnType<typeof projectChanges>>; pack?: AcceptedPack; revision?: number; database?: string | null; deadline?: number;
} = {}) {
  const store = (await bindings(true))!;
  const deadline = next.attempt?.deadline ?? options.deadline;
  await waitForStateLock("memory.profile.commit", () => SqliteStateCollection.commitPatchesSync([{
    collection: store as SqliteStateCollection<unknown>, records: [next, ...(options.delta?.records ?? []), ...(options.pack ? [options.pack] : [])], deleteKeys: options.delta?.deleteKeys,
  }], { beforeMerge: read => {
    if (deadline !== undefined && Date.now() >= deadline) throw new ProfileError("git_deadline", 503);
    if (options.database !== undefined && options.database !== databaseFileIdentity(store.filename)) throw new ProfileError("profile_changed", 409);
    if ((bindingRow(store)?.generation ?? null) !== (prior?.generation ?? null)) throw new ProfileError("profile_changed", 409);
    const revision = options.delta?.projection.revision ?? options.revision;
    if (revision !== undefined && (read.revision("role_memory") ?? 0) !== revision) throw new ProfileError("memory_changed", 409);
  } }), { subject: collection, waitMs: deadline === undefined ? undefined : Math.min(STATE_LOCK_WAIT_MS, deadline - Date.now()) });
  return next;
}
export async function getBinding() {
  const row = bindingRow(await bindings());
  if (!row) throw new ProfileError("no_profile", 404);
  return row;
}
function dirty(row: Binding) {
  return row.pendingPush === true || Boolean(row.pendingIds?.length) || row.projection.revision !== memoryRevision()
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
  const backup = readBinding(saved.valueJson);
  return backup.profileId === row.profileId && backup.localHead === row.localHead;
}
async function settle(repo: ProfileRepository, row: Binding): Promise<Binding> {
  const store = await bindings();
  const base = row.localHead!;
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
  const next = await save(row, { ...row, localHead: recoveredBase, base: row.storage.kind === "local" && !row.lastMerge ? recoveredBase : row.base, commitCount, generation: randomUUID(), parent: head, baseDatabase: identity },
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
function assertAvailable(row: Binding) {
  if (row.attempt && row.attempt.deadline > Date.now()) throw new ProfileError("sync_in_progress", 409);
}
function panelState(row: Binding): Exclude<ProfilePanel["state"], "none"> {
  if (row.storage.kind === "local") return row.base ? "local" : creating(row) ? "creating" : "retryable";
  if (row.attempt) return row.attempt.deadline > Date.now() ? "syncing" : "stopped";
  if (row.lastSync?.outcome === "failed") return "stopped";
  return row.incoming ? "incoming" : "remote";
}
function panel(row: Binding | null): ProfilePanel {
  const pausedBy = roleMemoryEnabled() ? null : roleMemorySelectorEnabled() ? "memorySource" : "killSwitch";
  if (!row) return { state: "none" as const, profile: null, pausedBy };
  const counts = row.localHead || row.lastMerge ? row.projection : row.plan;
  const holds = counts?.holds ?? {};
  const expired = row.attempt && row.attempt.deadline <= Date.now() ? row.attempt : null;
  const heldBack = Object.keys(holds).sort().map(id => ({ id, reason: holds[id] }));
  return {
    state: panelState(row), pausedBy,
    profile: { profileId: row.profileId, name: row.name, language: row.language, visibility: "private" as const,
      storage: row.storage, base: row.base, ...(row.storage.kind === "remote" ? { incoming: row.incoming ?? null } : {}),
      commitCount: row.commitCount, ruleCount: row.sharedRuleCount ?? counts?.ruleCount ?? null, conflictCount: row.conflictCount ?? 0,
      heldBackCount: counts ? heldBack.length : null,
      excluded: row.excluded, heldBack,
      lastSync: expired ? { at: new Date(expired.deadline).toISOString(), outcome: "failed", origin: expired.origin, detail: "git_deadline" } : row.lastSync,
      dirty: dirty(row) || (row.storage.kind === "remote" && row.deliveredLocal !== row.localHead) },
  };
}

export async function profilePanel() { return panel(bindingRow(await bindings())); }

async function record(row: Binding, deadline?: number) {
  const database = databaseFileIdentity(statePath("state.sqlite"));
  try {
    const repo = new ProfileRepository(row.profileId, deadline);
    if (row.localHead) row = await settle(repo, row);
    else await repo.initialize();
    if (row.localHead && !dirty(row) && (row.storage.kind === "remote" || row.lastSync?.outcome === "synced")) return panel(row);
    const delta = await projectChanges(row.projection, row.name, row.language, new Set(row.excluded), row.pendingIds ?? [], row.acknowledgements ?? {});
    const { projection, writes, deletes, counts } = delta;
    // A poll during the first Git write sees both counts from one plan.
    if (!row.localHead) {
      row = await save(row, { ...row, generation: randomUUID(), plan: { ruleCount: projection.ruleCount, holds: projection.holds } }, { database, revision: projection.revision });
    }
    const machine = machineLabel();
    const { base, pack } = await repo.commit(row.localHead, writes, deletes, { machine, ...counts });
    row = await save(row, { ...row, localHead: base, base: row.storage.kind === "local" ? base : row.base, baseDatabase: database, creator: undefined, plan: undefined, pendingIds: [], acknowledgements: delta.reviewed, parent: base === row.localHead ? row.parent : row.localHead,
      commitCount: row.commitCount + Number(base !== row.localHead), generation: randomUUID(), projection,
      heldBack: Object.keys(projection.holds).sort(),
      lastSync: row.storage.kind === "remote" ? row.lastSync : { at: new Date().toISOString(), outcome: "synced" },
    }, { database, delta, pack: pack ? { kind: "pack", base, data: pack } : undefined });
    // After SQLite commits, every operation that uses the ref can replay this CAS.
    return panel(await settle(repo, row));
  } catch (error) {
    if (error instanceof ProfileError && error.code.startsWith("corrupt_profile_")) throw error;
    if (row.storage.kind === "local" && (!row.localHead || !(error instanceof ProfileError && error.status === 409))) {
      const detail = error instanceof ProfileError ? error.code : "profile_unavailable";
      try { await save(row, { ...row, generation: randomUUID(), creator: undefined, lastSync: { at: new Date().toISOString(), outcome: "failed", detail } }, { database }); }
      catch (writeError) { if (!(writeError instanceof ProfileError && writeError.code === "profile_changed")) throw writeError; }
    }
    throw error;
  }
}

export async function createProfile(name: string, language: ProfileLanguage, excluded: string[]) {
  const row = await save(null, { kind: "binding", profileId: randomUUID(), name, language, storage: { kind: "local" }, generation: randomUUID(),
    base: null, localHead: null, parent: null, creator: creatorClaim(), commitCount: 0, excluded: [...new Set(excluded)].sort(), heldBack: [], folderMap: {}, autoApply: false,
    projection: emptyProjection(), lastSync: null });
  return record(row);
}
export async function recordChanges() {
  const row = await getBinding();
  assertAvailable(row);
  if (row.lastMerge) throw new ProfileError("shared_sync_required", 409);
  if (row.localHead) return record(row);
  if (creating(row)) throw new ProfileError("profile_changed", 409);
  return record(await save(row, { ...row, generation: randomUUID(), creator: creatorClaim(), plan: undefined, lastSync: null }));
}
export async function setExclusion(id: string, excluded: boolean) {
  const row = await getBinding();
  if (!row.base && creating(row)) throw new ProfileError("profile_changed", 409);
  assertAvailable(row);
  const ids = new Set(row.excluded);
  if (ids.has(id) === excluded) return panel(row);
  if (excluded) ids.add(id);
  else ids.delete(id);
  return panel(await save(row, { ...row, generation: randomUUID(), excluded: [...ids].sort(),
    pendingIds: [...new Set([...(row.pendingIds ?? []), id])] }));
}
export async function acknowledgeRule(id: string, review: string) {
  const binding = await getBinding();
  assertAvailable(binding);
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
  const repo = new ProfileRepository(row.profileId);
  if (!row.localHead) {
    if (!row.lastMerge || !row.commitCount) throw new ProfileError("no_commit", 409);
    // Older merge rows reused the base and parent fields for shared history.
    // The accepted pack identifies the local commit.
    const store = await bindings();
    const assertCurrent = () => {
      if (bindingRow(store)?.generation !== row.generation) throw new ProfileError("profile_changed", 409);
    };
    assertCurrent();
    const pack = store?.get("pack");
    if (pack?.kind !== "pack" || !objectId.test(pack.base)) throw new ProfileError("profile_changed", 409);
    const otherHead = await repo.settle(pack.base, row.parent, () => {
      assertCurrent();
      return Buffer.from(pack.data, "base64");
    }, { assertCurrent });
    assertCurrent();
    if (otherHead !== undefined) throw new ProfileError("profile_changed", 409);
    return { repo, head: pack.base };
  }
  const settled = await settle(repo, row);
  return { repo, head: settled.localHead!, binding: settled };
}
export async function profileHistory(cursor: string | null) {
  const { repo, head } = await committed();
  return repo.historyPage(head, cursor);
}
export async function exportProfile() { return (await committed()).repo.bundle(); }

const QUIET_MS = 10 * 60_000;
const INCOMING_MS = 30 * 60_000;
const SYNC_MS = 60_000;

export async function bindRemote(url: string, confirmAccess: boolean) {
  const address = remoteAddress(url);
  const row = await getBinding();
  assertAvailable(row);
  if (!row.localHead) throw new ProfileError("no_commit", 409);
  const same = row.storage.kind === "remote" && row.storage.url === address.url;
  const confirmedAt = !address.github && confirmAccess ? new Date().toISOString()
    : same && row.storage.kind === "remote" ? row.storage.confirmedAt : undefined;
  return startSync(row, "bind", { ...row, storage: { kind: "remote", url: address.url, visibility: "unchecked", confirmedAt },
    deliveredLocal: same ? row.deliveredLocal : undefined, pendingPush: same ? row.pendingPush : undefined, incoming: same ? row.incoming : null });
}

export async function unbindRemote() {
  const row = await getBinding();
  assertAvailable(row);
  const next: Binding = { ...row, generation: randomUUID(), storage: { kind: "local" } };
  delete next.deliveredLocal;
  delete next.incoming;
  delete next.attempt;
  delete next.lastStart;
  delete next.observed;
  if (!row.lastMerge) {
    next.base = row.localHead;
    next.lastSync = null;
    delete next.pendingPush;
  }
  return panel(await save(row, next));
}

export async function syncProfile(budgetMs = SYNC_MS) {
  if (!Number.isSafeInteger(budgetMs) || budgetMs <= 0) throw new ProfileError("invalid_deadline", 400);
  const row = await getBinding();
  return startSync(row, "owner", row, Math.min(SYNC_MS, budgetMs));
}

async function startSync(prior: Binding, origin: SyncOrigin, next = prior, budgetMs = SYNC_MS) {
  assertAvailable(prior);
  // The transport-only path may only publish a projection it owns. Applied
  // profiles need the planner's tree and confirmation for future delivery.
  if (prior.lastMerge) throw new ProfileError("shared_sync_required", 409);
  if (next.storage.kind !== "remote") throw new ProfileError("no_remote", 409);
  const storage = next.storage;
  const now = Date.now();
  const attempt = { id: randomUUID(), deadline: now + budgetMs, origin };
  let row = await save(prior, { ...next, attempt, lastStart: now, generation: randomUUID() });
  const transport = new ProfileTransport(new ProfileRepository(row.profileId).directory, attempt.deadline);
  const guard = async () => {
    if (Date.now() >= attempt.deadline) throw new ProfileError("git_deadline", 503);
    if (!viewerReleaseOwnsTraffic() || (await getBinding()).generation !== row.generation) throw new ProfileError("profile_changed", 409);
  };
  try {
    return await withViewerOperation("memory.profile.sync", () => transport.withRemote(storage, async endpoint => {
      await guard();
      let visibility = await transport.visibility(endpoint);
      const retained = await transport.retainedHead();
      let remote = await transport.fetchHead(endpoint, retained);
      await guard();
      // A stopped child or Viewer can lose the response after the server
      // accepted the lease. Recover only a candidate the remote actually has.
      const pending = typeof row.pendingPush === "object" ? row.pendingPush : undefined;
      const recovered = pending && remote && await transport.containsPending(pending.head, remote) ? pending : undefined;
      const agreedBase = recovered?.head ?? row.base;
      const deliveredLocal = recovered?.local ?? row.deliveredLocal;
      // Record locally only after the remote has answered. Remote failure never
      // writes learned rules. S1 keeps its own projection head and recovery pack.
      if (dirty(row)) {
        await record(row, attempt.deadline);
        row = await getBinding();
        if (row.attempt?.id !== attempt.id) throw new ProfileError("profile_changed", 409);
      } else {
        row = await settle(new ProfileRepository(row.profileId, attempt.deadline), row);
      }
      const local = row.localHead!;
      for (let tries = 0; tries < 3; tries++) {
        await guard();
        if (deliveredLocal && agreedBase && (!remote || !await transport.ancestor(agreedBase, remote)))
          throw new ProfileError("remote_rewritten", 409);
        const candidate = await transport.candidate(local, remote, machineLabel());
        const outgoing = candidate !== remote;
        if (outgoing) {
          visibility = await transport.visibility(endpoint);
          const beforePush = async () => {
            await guard();
            if (dirty(row)) throw new ProfileError("memory_changed", 409);
            row = await save(row, { ...row, generation: randomUUID(), pendingPush: { head: candidate, local } },
              { revision: row.projection.revision });
            await guard();
          };
          if (!await transport.push(endpoint, candidate, remote, beforePush)) {
            const fetched = await transport.fetchHead(endpoint, retained);
            if (fetched !== candidate) {
              if (fetched === remote) throw new ProfileError("remote_push_refused", 503);
              remote = fetched;
              continue;
            }
          }
        }
        await guard();
        await transport.retain(candidate, retained);
        const incoming = candidate === local ? null : candidate;
        // A fetch alone never acknowledges incoming edits on behalf of the store.
        const delivered = outgoing || candidate === local;
        return panel(await save(row, { ...row, generation: randomUUID(), attempt: undefined, pendingPush: undefined, incoming,
          storage: { ...storage, visibility }, base: delivered ? candidate : agreedBase,
          deliveredLocal: delivered ? local : deliveredLocal,
          lastSync: { at: new Date().toISOString(), outcome: "synced", origin } }, { deadline: attempt.deadline }));
      }
      throw new ProfileError("remote_changed", 409);
    }));
  } catch (error) {
    const latest = await getBinding();
    if (latest.attempt?.id !== attempt.id) throw new ProfileError("profile_changed", 409);
    const detail = error instanceof ProfileError ? error.code : "remote_unavailable";
    return panel(await save(latest, { ...latest, generation: randomUUID(), attempt: undefined,
      storage: { ...storage, visibility: "unchecked" }, lastSync: { at: new Date().toISOString(), outcome: "failed", origin, detail } }));
  }
}

/** Keyed reads only. Persist admission and quiet time so a new Viewer uses
    the preceding Viewer's clock and cannot repeat its automatic start. */
export async function profileSyncTick(now = Date.now()) {
  let row = bindingRow(await bindings());
  if (!row || row.storage.kind === "local" || row.lastMerge || !viewerReleaseOwnsTraffic()) return;
  if (row.attempt) {
    if (row.attempt.deadline > now) return;
    const { deadline, origin } = row.attempt;
    row = await save(row, { ...row, generation: randomUUID(), attempt: undefined,
      lastSync: { at: new Date(deadline).toISOString(), outcome: "failed", origin, detail: "git_deadline" } });
  }
  if (row.lastSync?.detail === "remote_public" || row.lastSync?.detail === "visibility_confirmation_required") return;
  const revision = memoryRevision();
  if (row.observed?.revision !== revision)
    row = await save(row, { ...row, generation: randomUUID(), observed: { revision, at: now } });
  const since = now - (row.lastStart ?? 0);
  if (since < QUIET_MS) return;
  const curation = readStateCollectionSelection(statePath("state.sqlite"), "role_memory_curation", { keys: ["machine"] })?.rows[0];
  const ended = curation && JSON.parse(curation.valueJson).lastSucceededAt;
  const unpublished = revision !== row.projection.revision || !!row.pendingIds?.length || row.localHead !== row.deliveredLocal;
  const origin = ended && Date.parse(ended) > (row.lastStart ?? 0) ? "curator"
    : unpublished && now - row.observed!.at >= QUIET_MS ? "quiet"
    : since >= INCOMING_MS ? "interval" : null;
  if (origin) await startSync(row, origin);
}

// The binding is the authority for the private destination when remote storage is configured.
export async function publicationSource() {
  const { repo, head, binding } = await committed();
  const storage: { kind: string; url?: string } = binding.storage;
  if (storage.kind !== "local" && !storage.url) throw new ProfileError("invalid_binding", 500);
  return { repo, head, profileId: binding.profileId, generation: binding.generation,
    excluded: binding.excluded, privateRemotes: [...new Set([...(storage.url ? [storage.url] : []), ...await repo.remoteUrls()])] };
}
