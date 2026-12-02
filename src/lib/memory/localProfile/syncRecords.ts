import { ProfileError, profileName, projectKey, ruleId, validProfileRule, type ProfileRule } from "./format";
import type { Conflict, DeferredImport } from "./merge";
import { objectId } from "./repository";
import type { Binding, SyncRecord } from "./service";

const validId = (id: unknown): id is string => typeof id === "string" && ruleId.test(id);
const validCount = (count: unknown) => typeof count === "number" && Number.isSafeInteger(count) && count >= 0;
const validRef = (ref: unknown) => typeof ref === "string" && objectId.test(ref);
const validIds = (ids: unknown) => Array.isArray(ids) && ids.every(validId);
const validDate = (date: unknown) => typeof date === "string" && Number.isFinite(Date.parse(date));
function validMap(value: unknown, entry: (key: string, value: unknown) => boolean) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.entries(value).every(([key, item]) => entry(key, item));
}
const validHolds = (holds: unknown) => validMap(holds, (id, reason) =>
  validId(id) && (reason === "privacy_hint" || reason === "unsupported_scope"));

function validProjection(projection: Binding["projection"]) {
  return projection && Number.isSafeInteger(projection.revision) && projection.revision >= -1
    && validCount(projection.ruleCount) && validHolds(projection.holds)
    && validMap(projection.projectCounts, (key, count) => projectKey.test(key) && validCount(count))
    && (projection.manifestBlob === null || validRef(projection.manifestBlob));
}

const localFields = new Set(["kind", "profileId", "name", "language", "storage", "generation", "base", "parent",
  "baseDatabase", "commitCount", "creator", "plan", "pendingIds", "acknowledgements", "excluded", "heldBack",
  "autoApply", "folderMap", "lastSync", "projection"]);
const mergeFields = new Set(["lastMerge", "converged", "deferredCount", "conflictCount", "sharedRuleCount", "pendingPush", "keptBoth"]);

export function validateMergeBinding(row: Binding) {
  const { projection, lastSync, plan, creator } = row;
  if (typeof row.profileId !== "string" || !row.profileId || !profileName(row.name)
    || (row.language !== "en" && row.language !== "uk") || row.storage?.kind !== "local"
    || typeof row.generation !== "string" || !row.generation || !validCount(row.commitCount)
    || (row.parent !== null && !validRef(row.parent)) || (row.base !== null && !validRef(row.base))
    || !validIds(row.excluded) || !validIds(row.heldBack)
    || !validMap(row.folderMap, (key, target) => projectKey.test(key) && typeof target === "string" && projectKey.test(target))
    || !validProjection(projection)
    || (lastSync !== null && (!lastSync || !validDate(lastSync.at) || !["synced", "conflicts", "failed"].includes(lastSync.outcome)))
    || (row.baseDatabase != null && typeof row.baseDatabase !== "string")
    || (creator !== undefined && (!creator || !validCount(creator.pid) || !validCount(creator.expiresAt)))
    || (plan !== undefined && (!plan || !validCount(plan.ruleCount) || !validHolds(plan.holds)))
    || (row.pendingIds !== undefined && !validIds(row.pendingIds))
    || (row.acknowledgements !== undefined && !validMap(row.acknowledgements, (id, review) => validId(id) && typeof review === "string"))) {
    throw new ProfileError("corrupt_profile_merge_binding", 500);
  }

  // S1 writes only local fields. First apply adds the entire merge state.
  const extra = Object.keys(row).filter(key => !localFields.has(key));
  if (!extra.length && row.autoApply === false) return;
  if (!extra.every(key => mergeFields.has(key)) || typeof row.lastMerge !== "string" || !row.lastMerge || !validRef(row.base)
    || typeof row.autoApply !== "boolean" || typeof row.converged !== "boolean" || typeof row.pendingPush !== "boolean"
    || !validCount(row.deferredCount) || !validCount(row.conflictCount) || !validCount(row.sharedRuleCount)
    || !validMap(row.keptBoth, (local, remote) => validId(local) && validId(remote))) {
    throw new ProfileError("corrupt_profile_merge_binding", 500);
  }
}

function ruleAt(row: ProfileRule | null, id: string) {
  return row?.id === id && validProfileRule(row);
}

export function validateReviewRow(row: Conflict | DeferredImport, key?: string) {
  if (!validId(row?.id) || (key !== undefined && key !== row.kind + ":" + row.id)) {
    throw new ProfileError("corrupt_profile_review_row", 500);
  }
  if (row.kind === "deferred") {
    if (!ruleAt(row.remote, row.id) || (row.before !== null && !ruleAt(row.before, row.id))) {
      throw new ProfileError("corrupt_profile_deferred_import", 500);
    }
    return;
  }
  if (row.kind !== "conflict" || !validId(row.localId) || !["wording", "removal", "level"].includes(row.reason)
    || (row.local !== null && !ruleAt(row.local, row.localId)) || (row.remote !== null && !ruleAt(row.remote, row.id))
    || (row.remoteAtLocalId !== null && (row.id === row.localId || !ruleAt(row.remoteAtLocalId, row.localId)))) {
    throw new ProfileError("corrupt_profile_conflict", 500);
  }
}

export function readReviewRow(key: string, json: string) {
  let row: Conflict | DeferredImport;
  try { row = JSON.parse(json); }
  catch { throw new ProfileError("corrupt_profile_review_row", 500); }
  validateReviewRow(row, key);
  return row;
}

export function validateSyncRecord(row: SyncRecord) {
  if (typeof row.id !== "string" || !row.id || !validDate(row.at)
    || (row.base !== null && !validRef(row.base)) || !validRef(row.fetched)
    || !Array.isArray(row.scopes) || !row.scopes.every(scope => typeof scope === "string")
    || !validIds(row.conflicts) || !validIds(row.automatic)) throw new ProfileError("corrupt_profile_sync", 500);
  if (row.operation === "apply" && row.resolution === undefined && (row.pushed === undefined || validRef(row.pushed))) return;
  if (row.operation === "resolve" && row.pushed === undefined && row.resolution && validId(row.resolution.id)
    && ["local", "remote", "both", "keep", "delete"].includes(row.resolution.choice)) return;
  throw new ProfileError("corrupt_profile_sync", 500);
}
