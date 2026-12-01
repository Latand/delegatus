import type { ProfileLanguage, ProfilePanel, RuleListPage, SyncOutcome } from "./contract";
import { randomUUID } from "node:crypto";
import { statePath } from "@/lib/configDir";
import { waitForStateLock } from "@/lib/state/lockWait";
import { readSelf } from "@/lib/links/self";
import { initializeStateCollectionsAsync, SqliteStateCollection, stateCollectionsInitialized } from "@/lib/state/sqliteStateStore";
import { roleMemoryEnabled, roleMemorySelectorEnabled } from "../settings";
import { roleMemoryCollection } from "../roleStore";
import { ProfileError, ruleId } from "./format";
import { collection, type IndexRow, emptyProjection, memoryRevision, projectChanges, type Projection } from "./projection";
import { ProfileRepository } from "./repository";

interface Binding {
  kind: "binding";
  profileId: string;
  name: string;
  language: ProfileLanguage;
  storage: { kind: "local" };
  generation: string;
  base: string | null;
  parent: string | null;
  commitCount: number;
  plannedRuleCount?: number;
  excluded: string[];
  heldBack: string[];
  autoApply: false;
  folderMap: Record<string, string>;
  lastSync: SyncOutcome | null;
  projection: Projection;
}
type ProfileRow = Binding | IndexRow;
const key = (row: ProfileRow) => row.kind === "entry" ? "r:" + row.id : row.kind === "membership" ? "s:" + row.scope : "binding";
const seed = { collection, schemaVersion: 1, migrationId: "local-memory-profile-v2", key, loadRecords: () => [] };
let handle: { file: string; store: SqliteStateCollection<ProfileRow> } | undefined;
async function bindings(create = false) {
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
    decode: raw => {
      const row = raw as ProfileRow;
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
async function save(prior: Binding | null, next: Binding, delta?: Awaited<ReturnType<typeof projectChanges>>) {
  const store = (await bindings(true))!;
  await waitForStateLock("memory.profile.commit", () => SqliteStateCollection.commitPatchesSync([{
    collection: store as SqliteStateCollection<unknown>, records: [next, ...(delta?.records ?? [])], deleteKeys: delta?.deleteKeys,
  }], { beforeMerge: read => {
    if ((bindingRow(store)?.generation ?? null) !== (prior?.generation ?? null)) throw new ProfileError("profile_changed", 409);
    if (delta && (read.revision("role_memory") ?? 0) !== delta.projection.revision) throw new ProfileError("memory_changed", 409);
  } }), { subject: collection });
  return next;
}
async function getBinding() {
  const row = bindingRow(await bindings());
  if (!row) throw new ProfileError("no_profile", 404);
  return row;
}
function panel(row: Binding | null): ProfilePanel {
  const pausedBy = roleMemoryEnabled() ? null : roleMemorySelectorEnabled() ? "memorySource" : "killSwitch";
  if (!row) return { state: "none" as const, profile: null, pausedBy };
  return {
    state: row.base ? "local" as const : "creating" as const, pausedBy,
    profile: { profileId: row.profileId, name: row.name, language: row.language, visibility: "private" as const,
      storage: row.storage, base: row.base, commitCount: row.commitCount, ruleCount: row.plannedRuleCount ?? row.projection.ruleCount,
      excluded: row.excluded, heldBack: row.heldBack.map(id => ({ id, reason: row.projection.holds[id] })),
      lastSync: row.lastSync, dirty: row.projection.revision !== memoryRevision() },
  };
}

export async function profilePanel() { return panel(bindingRow(await bindings())); }

async function record(row: Binding, excluded: string[], extraIds: string[]) {
  try {
    const repo = new ProfileRepository(row.profileId);
    if (row.base) await repo.settle(row.base, row.parent);
    else await repo.initialize();
    if (row.base && !extraIds.length && row.projection.revision === memoryRevision() && row.lastSync?.outcome === "synced") return panel(row);
    const delta = await projectChanges(row.projection, row.name, row.language, new Set(excluded), extraIds);
    const { projection, writes, deletes, counts } = delta;
    // Creation can span several requests. Expose the exact eligible count while
    // Git is writing the first tree, including after a restart and retry.
    if (!row.base && row.plannedRuleCount !== projection.ruleCount) {
      row = await save(row, { ...row, generation: randomUUID(), plannedRuleCount: projection.ruleCount });
    }
    const machine = readSelf()?.label.replace(/[\r\n\t]/gu, " ").trim().slice(0, 160) || "This machine";
    const base = await repo.commit(row.base, writes, deletes, { machine, ...counts });
    row = await save(row, { ...row, base, plannedRuleCount: undefined, parent: base === row.base ? row.parent : row.base,
      commitCount: row.commitCount + Number(base !== row.base), generation: randomUUID(), projection, excluded,
      heldBack: Object.keys(projection.holds).sort(),
      lastSync: { at: new Date().toISOString(), outcome: "synced" },
    }, delta);
    // After SQLite commits, every operation that uses the ref can replay this CAS.
    await repo.settle(base, row.parent);
    return panel(row);
  } catch (error) {
    if (!(error instanceof ProfileError && error.status === 409)) {
      const detail = error instanceof ProfileError ? error.code : "profile_unavailable";
      try { await save(row, { ...row, generation: randomUUID(), lastSync: { at: new Date().toISOString(), outcome: "failed", detail } }); }
      catch (writeError) { if (!(writeError instanceof ProfileError && writeError.code === "profile_changed")) throw writeError; }
    }
    throw error;
  }
}

export async function createProfile(name: string, language: ProfileLanguage, excluded: string[]) {
  const row = await save(null, { kind: "binding", profileId: randomUUID(), name, language, storage: { kind: "local" }, generation: randomUUID(),
    base: null, parent: null, commitCount: 0, excluded: [...new Set(excluded)].sort(), heldBack: [], folderMap: {}, autoApply: false,
    projection: emptyProjection(), lastSync: null });
  return record(row, row.excluded, []);
}
export async function recordChanges() {
  const row = await getBinding();
  return record(row, row.excluded, []);
}
export async function setExclusion(id: string, excluded: boolean) {
  const row = await getBinding();
  const ids = new Set(row.excluded);
  if (excluded) ids.add(id);
  else ids.delete(id);
  return record(row, [...ids].sort(), [id]);
}
/** The panel polls metadata. Fetch private text only when a list opens. */
export async function listedRules(kind: "heldBack" | "excluded", cursor: string | null): Promise<RuleListPage> {
  if (cursor !== null && !ruleId.test(cursor)) throw new ProfileError("invalid_cursor", 400);
  const binding = await getBinding();
  const ids = binding[kind];
  const offset = cursor === null ? 0 : ids.indexOf(cursor);
  if (offset < 0) throw new ProfileError("invalid_cursor", 400);
  const store = roleMemoryCollection();
  const items: RuleListPage["items"] = ids.slice(offset, offset + 40).map(id => {
    const row = store?.get("r:" + id);
    const local = row?.kind === "rule" && !row.versionOf && row.state === "active"
      && (row.scope === "machine" || row.scope.startsWith("role:") || row.scope.startsWith("project:"));
    return { id, reason: kind === "excluded" ? "excluded" : binding.projection.holds[id],
      rule: local ? row.rule : null, why: local ? row.why : null, scope: local ? row.scope : null };
  });
  return { items, nextCursor: ids[offset + 40] ?? null };
}
async function committed() {
  const row = await getBinding();
  if (!row.base) throw new ProfileError("no_commit", 409);
  const repo = new ProfileRepository(row.profileId);
  await repo.settle(row.base, row.parent);
  return { repo, head: row.base };
}
export async function profileHistory(cursor: string | null) {
  const { repo, head } = await committed();
  return repo.historyPage(head, cursor);
}
export async function exportProfile() { return (await committed()).repo.bundle(); }
