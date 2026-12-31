import type { HoldReason, ProfileLanguage } from "./contract";
import { createHash } from "node:crypto";
import type { RoleMemoryRule } from "../roleTypes";
import { readableProjectName } from "@/lib/displayNames";
import { projectCurationSnapshot } from "@/lib/projects/curation";
import { projectStoreSignature } from "@/lib/projects/persistence";
import { WORKTREE_RECOVERY_COLLECTION } from "@/lib/projects/worktreeRecoveryStore";
import { fileToken } from "@/lib/state/cachedJsonFile";
import { statePath } from "@/lib/configDir";
import { projectAliasResolver, projectAliasSnapshot, recordedProjectRemotes } from "@/lib/projects/aliases";
import { readStateCollectionRevision, readStateCollectionSelection } from "@/lib/state/sqliteStateStore";
import { presentationName, projectPresentationSnapshot } from "@/lib/projects/presentation";
import { lastScannedProjectCatalog } from "@/lib/scanner/scanCache";
import { scopeProject } from "../roleScopes";
import { roleMemoryCollection, rulePrivacyHints } from "../roleStore";
import { profileScopeKeys, scopeMembershipRows } from "../roleViewSource";
import { manifest, parseManifest, ProfileError, ruleId, scopeDirectory, writeRule, type ProjectNames } from "./format";
import { blobId } from "./repository";

export const collection = "memory_profile_sync";
interface Entry { kind: "entry"; id: string; scope: string; file?: string; blob?: string; project?: string; held?: HoldReason }
interface Membership { kind: "membership"; scope: string; active: string[] }
export type IndexRow = Entry | Membership;
export interface Projection {
  revision: number;
  projectCounts: Record<string, number>;
  ruleCount: number;
  manifestBlob: string | null;
  holds: Record<string, HoldReason>;
}
export const emptyProjection = (): Projection => ({ revision: -1, projectCounts: {}, ruleCount: 0, manifestBlob: null, holds: {} });
export const memoryRevision = () => roleMemoryCollection()?.revision() ?? 0;
const stale = () => new ProfileError("memory_changed", 409);
const file = () => statePath("state.sqlite");
function indexRows(keys: string[]) {
  if (!keys.length) return [];
  return (readStateCollectionSelection(file(), collection, { keys })?.rows ?? []).map(row => JSON.parse(row.valueJson) as IndexRow);
}

function dirtyRows(prior: Projection, revision: number, extraIds: string[]) {
  const store = roleMemoryCollection();
  const scopes = new Set<string>();
  const ids = new Set(extraIds);
  if (prior.revision === revision) return { scopes, ids };
  const all = () => {
    const previous = readStateCollectionSelection(file(), collection, { keysOnly: ["s:"] })?.keys ?? [];
    return { scopes: new Set([...profileScopeKeys(), ...previous.map(key => key.slice(2))]), ids };
  };
  if (!store || prior.revision < 0 || prior.revision > revision) return all();
  let after = prior.revision, key = "";
  while (true) {
    const page = store.changesAfter(after, key, 1024, false);
    if (page.revision !== revision) throw stale();
    if (prior.revision < page.changeFloor) return all();
    for (const change of page.entries) {
      if (change.key.startsWith("s:")) scopes.add(change.key.slice(2));
      else if (change.key.startsWith("r:")) ids.add(change.key.slice(2));
    }
    if (page.entries.length < 1024) break;
    const last = page.entries[page.entries.length - 1];
    after = last.revision;
    key = last.key;
  }
  return { scopes, ids };
}

export function privacyReview(row: RoleMemoryRule) {
  const hints = [...new Set([...(row.hints ?? []), ...rulePrivacyHints(row.rule + "\n" + row.why)])].sort();
  return hints.length ? createHash("sha256").update(JSON.stringify([row.id, row.scope, row.rule, row.why, hints, row.changedAt])).digest("hex") : null;
}

// The panel polls the same manifest inputs that Record uses. Retain one
// serialized manifest and invalidate it on a name, alias or referenced-key change.
let cachedManifest: { signature: string; catalog: ReturnType<typeof lastScannedProjectCatalog>; text: string } | undefined;
export function manifestText(name: string, language: ProfileLanguage, projectCounts: Record<string, number>) {
  const keys = Object.keys(projectCounts).sort();
  const serialize = (projects: ProjectNames) => JSON.stringify(manifest(name, language, projects), null, 2) + "\n";
  if (!keys.length) return serialize({});
  const signature = JSON.stringify([name, language, keys, projectStoreSignature("project-aliases.json"),
    projectStoreSignature("project-curation.json"), projectStoreSignature("project-remotes.json"),
    readStateCollectionRevision(file(), WORKTREE_RECOVERY_COLLECTION), fileToken(statePath("project-presentation.json"))]);
  const catalog = lastScannedProjectCatalog();
  if (cachedManifest?.signature === signature && cachedManifest.catalog === catalog) return cachedManifest.text;
  const aliases = projectAliasSnapshot();
  const resolve = projectAliasResolver(aliases);
  const manual = new Map(projectCurationSnapshot().manualProjects.map(p => [resolve(p.project), p.displayName]));
  const presentation = projectPresentationSnapshot();
  const remotes = recordedProjectRemotes();
  const targets = new Set(keys.map(resolve));
  const catalogLabels = new Map<string, string>();
  const roots = new Map<string, string>();
  for (const entry of catalog ?? []) {
    const target = resolve(entry.project);
    if (!targets.has(target)) continue;
    const named = readableProjectName(entry.displayName);
    if (named) catalogLabels.set(target, named);
    if (entry.projectRoot) roots.set(target, entry.projectRoot);
  }
  const projects: ProjectNames = {};
  for (const key of keys) {
    const target = resolve(key);
    const remote = remotes[target];
    const remoteName = target.startsWith("repo-") && remote && !remote.startsWith("local:") ? remote.split("/").filter(Boolean).at(-1) : null;
    // A scan can still describe the original folder after succession recorded its repository name.
    const label = manual.get(target) ?? remoteName ?? aliases.displayNames[target] ?? catalogLabels.get(target) ?? aliases.displayNames[key];
    projects[key] = { name: presentationName(presentation[target], label?.trim() || "Unnamed project", roots.get(target)), kind: key.startsWith("repo-") ? "repo" : "dir" };
  }
  const text = serialize(projects);
  cachedManifest = { signature, catalog, text };
  return text;
}

export async function projectChanges(prior: Projection, name: string, language: ProfileLanguage, excluded: Set<string>, extraIds: string[], acknowledgements: Record<string, string>) {
  const revision = memoryRevision();
  const { scopes, ids } = dirtyRows(prior, revision, extraIds);
  const memberships = new Map<string, string | null>();
  const records: IndexRow[] = [];
  const deleteKeys: string[] = [];
  const selected = [...scopes].filter(scope => scope === "machine" || scope.startsWith("project:") || scope.startsWith("role:"));
  // Only read changed membership lists. Rewrites with stable membership can
  // go directly to the one rule and its entry in the previous projection.
  for (const old of indexRows(selected.map(scope => "s:" + scope))) {
    if (old.kind !== "membership") throw new ProfileError("invalid_binding", 500);
    for (const id of old.active) memberships.set(id, null);
  }
  for (let offset = 0; offset < selected.length; offset += 8) {
    const batch = selected.slice(offset, offset + 8);
    const missing = new Set(batch);
    for (const { scope, active } of scopeMembershipRows(batch)) {
      missing.delete(scope);
      records.push({ kind: "membership", scope, active });
      for (const id of active) memberships.set(id, scope);
    }
    for (const scope of missing) deleteKeys.push("s:" + scope);
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  for (const id of memberships.keys()) ids.add(id);
  const previous = new Map<string, Entry>();
  for (const old of indexRows([...ids].map(id => "r:" + id))) {
    if (old.kind !== "entry") throw new ProfileError("invalid_binding", 500);
    previous.set(old.id, old);
  }

  const store = roleMemoryCollection();
  const aliases = projectAliasSnapshot();
  const resolve = projectAliasResolver(aliases);
  const localScope = (scope: string) => {
    const project = scopeProject(scope);
    if (!project) return scope;
    return scope.startsWith("project:") ? "project:" + resolve(project)
      : `role:${resolve(project)}:${scope.slice(scope.lastIndexOf(":") + 1)}`;
  };
  const writes = new Map<string, string>();
  const deletes = new Set<string>();
  const counts = { added: 0, changed: 0, removed: 0 };
  const holds = { ...prior.holds }, projectCounts = { ...prior.projectCounts };
  const reviewed = { ...acknowledgements };
  let processed = 0;
  for (const id of ids) {
    if (++processed % 64 === 0) await new Promise<void>(resolve => setImmediate(resolve));
    const before = previous.get(id);
    const scope = memberships.has(id) ? memberships.get(id) : before?.scope;
    const row = scope ? store?.get("r:" + id) : null;
    let after: Entry | undefined;
    if (scope && row?.kind === "rule" && row.id === id && row.state === "active" && !row.versionOf && localScope(row.scope) === localScope(scope)) {
      if (!ruleId.test(id)) throw new ProfileError("invalid_rule_id", 422);
      after = { kind: "entry", id, scope };
      const pathScope = scopeDirectory(row.scope) ? row.scope : localScope(row.scope);
      const review = privacyReview(row);
      if (reviewed[id] !== review) delete reviewed[id];
      if (!scopeDirectory(pathScope)) after.held = "unsupported_scope";
      else if (review && reviewed[id] !== review) after.held = "privacy_hint";
      else if (!excluded.has(id)) {
        const { path, text } = writeRule(pathScope, row);
        after.file = path;
        after.blob = blobId(text);
        const project = scopeProject(pathScope);
        if (project) after.project = project;
        if (after.blob !== before?.blob || path !== before?.file) writes.set(path, text);
      }
    }
    if (!after) delete reviewed[id];
    if (after?.held) holds[id] = after.held;
    else delete holds[id];
    if (before?.file && before.file !== after?.file) deletes.add(before.file);
    if (!before?.file && after?.file) counts.added++;
    else if (before?.file && !after?.file) counts.removed++;
    else if (before?.blob !== after?.blob || before?.file !== after?.file) counts.changed++;
    if (before?.project !== after?.project) {
      if (before?.project && --projectCounts[before.project] === 0) delete projectCounts[before.project];
      if (after?.project) projectCounts[after.project] = (projectCounts[after.project] ?? 0) + 1;
    }
    if (after) records.push(after);
    else if (before) deleteKeys.push("r:" + id);
  }
  if (memoryRevision() !== revision) throw stale();
  const text = manifestText(name, language, projectCounts);
  parseManifest(text);
  const manifestBlob = blobId(text);
  if (manifestBlob !== prior.manifestBlob) writes.set("profile.json", text);
  const projection = { revision, projectCounts, ruleCount: prior.ruleCount + counts.added - counts.removed, holds, manifestBlob };
  return { projection, records, deleteKeys, writes, deletes, counts, reviewed };
}
