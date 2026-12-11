import { z } from "zod";
import { ProfileError, profileName, projectKey, ruleId, validProfileRule, type ProfileRule } from "./format";
import type { Conflict, DeferredImport, FetchedProfileRule } from "./merge";
import { storedRemoteUrl } from "./remote";
import { objectId, profileId } from "./repository";
import type { Binding, SyncRecord } from "./service";

const id = z.string().regex(ruleId);
const ids = z.array(id);
const ref = z.string().regex(objectId);
const count = z.int().nonnegative();
const date = z.string().refine(value => Number.isFinite(Date.parse(value)));
const project = z.string().regex(projectKey);
// Check the persisted keys themselves, including keys a JSON map parser may discard.
function keyedMap<T>(keys: RegExp, values: z.ZodType<T>) {
  return z.custom<Record<string, T>>(raw => raw !== null && typeof raw === "object" && !Array.isArray(raw)
    && Object.entries(raw).every(([key, value]) => keys.test(key) && values.safeParse(value).success));
}
const holds = keyedMap(ruleId, z.enum(["privacy_hint", "unsupported_scope"]));
const acknowledgements = keyedMap(ruleId, z.string().regex(/^[a-f0-9]{64}$/u));
const database = z.string().nullable();
const origin = z.enum(["owner", "bind", "curator", "quiet", "interval"]);
const outcome = z.strictObject({
  at: date, outcome: z.enum(["synced", "conflicts", "failed"]), detail: z.string().optional(), origin: origin.optional(),
});
const plan = z.strictObject({ ruleCount: count, holds });
const projection = plan.extend({
  revision: z.int().min(-1), projectCounts: keyedMap(projectKey, count), manifestBlob: ref.nullable(),
});

const localStorage = z.strictObject({ kind: z.literal("local") });
const remoteStorage = z.strictObject({
  kind: z.literal("remote"), visibility: z.enum(["unchecked", "private-verified", "owner-confirmed"]), confirmedAt: date.optional(),
  url: z.string().refine(url => {
    try { return storedRemoteUrl(url) === url; }
    catch { return false; }
  }),
});
const transportMetadata = {
  deliveredLocal: ref.optional(), incoming: ref.nullable().optional(), lastStart: count.optional(),
  observed: z.strictObject({ revision: count, at: count }).optional(),
};
const bindingFields = z.strictObject({
  kind: z.literal("binding"), profileId: z.string().regex(profileId), name: z.string().refine(profileName),
  language: z.enum(["uk", "en"]),
  generation: z.string().min(1), base: ref.nullable(), parent: ref.nullable(), commitCount: count,
  creator: z.strictObject({ pid: count, expiresAt: count }).optional(), plan: plan.optional(),
  baseDatabase: database.optional(), pendingIds: ids.optional(), acknowledgements: acknowledgements.optional(),
  excluded: ids, heldBack: ids, autoApply: z.literal(false), folderMap: keyedMap(projectKey, project),
  lastSync: outcome.nullable(), projection,
});
const localBinding = bindingFields.extend({ storage: localStorage, localHead: ref.nullable().optional() })
  .refine(row => (row.localHead === undefined || row.localHead === row.base) && (row.base === null
    ? row.parent === null && row.commitCount === 0 && (row.lastSync === null || row.lastSync.outcome === "failed")
    : row.creator === undefined && row.plan === undefined && row.commitCount > 0 && row.lastSync?.outcome !== "conflicts"))
  .transform(row => ({ ...row, localHead: row.localHead ?? row.base }));
const remoteBinding = bindingFields.extend({
  ...transportMetadata, storage: remoteStorage, localHead: ref, creator: z.undefined().optional(), plan: z.undefined().optional(),
  pendingPush: z.strictObject({ head: ref, local: ref }).optional(),
  attempt: z.strictObject({ id: z.string().min(1), deadline: count, origin }).optional(),
}).refine(row => row.lastSync?.outcome !== "conflicts" && row.commitCount > 0);
// Before the first apply, S1 can save a creation claim, a plan or a retry.
// Every apply writes the complete merged shape in the same transaction.
const mergedBinding = bindingFields.extend({
  ...transportMetadata, storage: z.union([localStorage, remoteStorage]), localHead: ref.nullable().optional(),
  base: ref, pendingIds: ids, acknowledgements, lastSync: outcome,
  lastMerge: z.string().min(1), autoApply: z.boolean(), converged: z.boolean(), pendingPush: z.boolean(),
  conflictCount: count, sharedRuleCount: count, deferredCount: count, keptBoth: keyedMap(ruleId, id),
  creator: z.undefined().optional(), plan: z.undefined().optional(),
}).refine(row => row.lastSync.outcome === "failed" || row.lastSync.outcome === (row.conflictCount ? "conflicts" : "synced"))
  .transform(row => ({ ...row, localHead: row.localHead ?? null }));
const binding = z.union([localBinding, remoteBinding, mergedBinding]);

export function conflictReason(local?: ProfileRule | null, remote?: ProfileRule | null): Conflict["reason"] {
  if (!local || !remote) return "removal";
  return local.scope === remote.scope ? "wording" : "level";
}
const rule = z.custom<ProfileRule>(validProfileRule);
const conflict = z.strictObject({
  kind: z.literal("conflict"), id, localId: id, local: rule.nullable(), remote: rule.nullable(),
  remoteAtLocalId: rule.nullable(), reason: z.enum(["wording", "removal", "level"]),
}).refine(row => (row.local === null || row.local.id === row.localId)
  && (row.remote === null || row.remote.id === row.id)
  && (row.remoteAtLocalId === null || (row.id !== row.localId && row.remoteAtLocalId.id === row.localId))
  && row.reason === conflictReason(row.local, row.remote));

const deferred = z.strictObject({
  kind: z.literal("deferred"), id, before: rule.nullable(), remote: rule,
}).refine(row => row.remote.id === row.id && (row.before === null || row.before.id === row.id));
const fetched = z.strictObject({ kind: z.literal("fetched"), id, rule: z.string().min(1), why: z.string() });

// Affected membership rows can still carry a local project key before succession.
const scope = z.string().regex(/^(?:machine|project:[^:\s*]+|role:(?:\*|[^:\s*]+):[^:\s*]+)$/u);
const syncFields = { kind: z.literal("sync"), id: z.string().min(1), at: date, base: ref.nullable(), fetched: ref,
  scopes: z.array(scope), conflicts: ids, automatic: ids };
const sync = z.discriminatedUnion("operation", [
  z.strictObject({ ...syncFields, operation: z.literal("apply"), pushed: ref.optional() })
    .refine(row => {
      if (row.automatic.length && !row.scopes.length) return false;
      const waiting = new Set(row.conflicts);
      return row.automatic.every(id => !waiting.has(id));
    }),
  z.strictObject({ ...syncFields, operation: z.literal("resolve"),
    resolution: z.strictObject({ id, choice: z.enum(["local", "remote", "both", "keep", "delete"]) }) })
    .refine(row => row.base === row.fetched && !row.automatic.length && !row.conflicts.includes(row.resolution.id)),
]);

function decode<T>(schema: z.ZodType<T>, raw: unknown, error: string): T {
  const result = schema.safeParse(raw);
  if (!result.success) throw new ProfileError(error, 500);
  return result.data;
}
function parseJson(json: string, error: string): unknown {
  try { return JSON.parse(json); }
  catch { throw new ProfileError(error, 500); }
}
export function decodeBinding(raw: unknown): Binding {
  return decode(binding, raw, "corrupt_profile_merge_binding");
}
export function readBinding(json: string): Binding {
  return decodeBinding(parseJson(json, "corrupt_profile_merge_binding"));
}
export function decodeReviewRow(raw: unknown, key?: string): Conflict | DeferredImport {
  const kind = raw && typeof raw === "object" && "kind" in raw && raw.kind;
  let row: Conflict | DeferredImport;
  if (kind === "conflict") row = decode(conflict, raw, "corrupt_profile_conflict");
  else if (kind === "deferred") row = decode(deferred, raw, "corrupt_profile_deferred_import");
  else throw new ProfileError("corrupt_profile_review_row", 500);
  if (key !== undefined && key !== row.kind + ":" + row.id) throw new ProfileError("corrupt_profile_review_row", 500);
  return row;
}
export function readReviewRow(key: string, json: string) {
  return decodeReviewRow(parseJson(json, "corrupt_profile_review_row"), key);
}
export function readFetchedProfileRule(key: string, json: string): FetchedProfileRule {
  return decodeFetchedProfileRule(parseJson(json, "corrupt_profile_fetched_rule"), key);
}
export function decodeFetchedProfileRule(raw: unknown, key?: string): FetchedProfileRule {
  const row = decode(fetched, raw, "corrupt_profile_fetched_rule");
  if (key !== undefined && key !== "fetched:" + row.id) throw new ProfileError("corrupt_profile_fetched_rule", 500);
  return row;
}
export function decodeSyncRecord(raw: unknown): SyncRecord {
  return decode(sync, raw, "corrupt_profile_sync");
}
