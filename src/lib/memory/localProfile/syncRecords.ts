import { ProfileError, ruleId, type ProfileRule } from "./format";
import type { Conflict, DeferredImport } from "./merge";
import { objectId } from "./repository";
import type { Binding, SyncRecord } from "./service";

const validId = (id: unknown): id is string => typeof id === "string" && ruleId.test(id);
const validCount = (count: unknown) => typeof count === "number" && Number.isSafeInteger(count) && count >= 0;
const validRef = (ref: unknown) => typeof ref === "string" && objectId.test(ref);

export function validateMergeBinding(row: Binding) {
  // Local-only profiles acquire the merge fields together on their first apply.
  const fields = ["lastMerge", "converged", "deferredCount", "conflictCount", "sharedRuleCount", "pendingPush", "keptBoth"];
  if (row.autoApply === false && fields.every(key => !Object.hasOwn(row, key))) return;
  if (typeof row.lastMerge !== "string" || !row.lastMerge || !validRef(row.base)
    || typeof row.autoApply !== "boolean" || typeof row.converged !== "boolean" || typeof row.pendingPush !== "boolean"
    || !validCount(row.deferredCount) || !validCount(row.conflictCount) || !validCount(row.sharedRuleCount)
    || !row.keptBoth || typeof row.keptBoth !== "object" || Array.isArray(row.keptBoth)
    || !Object.entries(row.keptBoth).every(([local, remote]) => validId(local) && validId(remote))) {
    throw new ProfileError("corrupt_profile_merge_binding", 500);
  }
}

function ruleAt(row: ProfileRule | null, id: string) {
  return row?.id === id && typeof row.scope === "string" && typeof row.rule === "string" && typeof row.why === "string";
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
  if (typeof row.id !== "string" || !row.id || typeof row.at !== "string" || !Number.isFinite(Date.parse(row.at))
    || (row.base !== null && !validRef(row.base)) || !validRef(row.fetched)
    || !Array.isArray(row.scopes) || !row.scopes.every(scope => typeof scope === "string")
    || !Array.isArray(row.conflicts) || !row.conflicts.every(validId)
    || !Array.isArray(row.automatic) || !row.automatic.every(validId)) throw new ProfileError("corrupt_profile_sync", 500);
  if (row.operation === "apply" && row.resolution === undefined && (row.pushed === undefined || validRef(row.pushed))) return;
  if (row.operation === "resolve" && row.pushed === undefined && row.resolution && validId(row.resolution.id)
    && ["local", "remote", "both", "keep", "delete"].includes(row.resolution.choice)) return;
  throw new ProfileError("corrupt_profile_sync", 500);
}
