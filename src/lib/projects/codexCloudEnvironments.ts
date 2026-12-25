import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { AccountContext } from "@/lib/accounts/contracts";
import { statePath } from "@/lib/configDir";
import { canonicalProject, projectAliasKeys, recordedProjectRemote } from "./aliases";
import { codexCloudEnvironmentId } from "./settings";
import { githubRepositoryOfRemote } from "@/lib/forge/workLinks";
import { initializeStateCollectionsAsync, readStateCollectionRevision, SqliteStateCollection } from "@/lib/state/sqliteStateStore";
import { CloudEnvironmentError, CloudEnvironmentMutationRefused, configurationId, ENVIRONMENT_REASONS, openCloudEnvironmentBackend, type EnvironmentConfiguration } from "@/lib/pipelines/cloudEnvironmentClient";
import type { HostedCloudDependencies } from "@/lib/pipelines/cloudHostedClient";
import { readCloudRunSetup } from "./cloudRunSetupImport";
import { carriesRequiredSetup, deriveRepositorySetup, generatedRepositorySetup, missingExtras, readGeneratedSetup, readRepositorySetup, type RepositorySetup, type RepositorySetupFiles } from "./cloudEnvironmentSetup";

export type CloudEnvironmentDependencies = HostedCloudDependencies & {
  repositorySetup?: (repository: string, ref: string, guard: () => void) => Promise<RepositorySetupFiles>;
};

const id = z.string().regex(/^[A-Za-z0-9_~-]{1,200}$/);
const instant = z.number().finite().nonnegative();
const receiptFields = { intent: id, configId: id.optional(), draftId: id.optional(), environmentId: id.optional(), operationId: id.optional(),
  scriptHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  /** The approval request this release sent: the script, on that draft at that revision. Written before the request
   * leaves; `operationId` is what the provider answered, `succeeded` that it was seen SUCCEEDED and the script read
   * back on a ready version. With `provenScriptHash` the only evidence of a run: a receipt without either came from a
   * release that could begin an operation for one script and keep the hash, or reuse the key, of another. */
  approval: z.object({ scriptHash: z.string().regex(/^[a-f0-9]{64}$/), draftId: id, draftRevision: z.number().int().nonnegative(),
    operationId: id.optional(), succeeded: z.boolean() }).strict().optional(),
  /** The script of the last approval seen SUCCEEDED on this configuration, kept while `approval` holds a later
   * request or none: the version it made can still be the one to publish. */
  provenScriptHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  /** Read, never written or believed: its writer did not check which script the operation carried. */
  approvedScriptHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  /** A ready version carried the generated script without a recorded run; readiness waits for an approval. */
  approvalRequired: z.boolean().optional(),
  /** The full script a ready version goes without. With `postponed`, no verdict
   * was reached: the receipt stays and the approval resumes at `resumeAt`, or
   * once the operator's setup is out of the way when that is 0. Without it the
   * approval failed, and the script is not approved again until it changes. */
  leftOut: z.object({ script: z.string().max(65536), postponed: z.object({ cause: z.string().max(500), resumeAt: instant }).strict().optional() }).strict().optional(),
  approvalAttempt: z.number().int().nonnegative().optional(), failedOperationId: id.optional(),
  draftRevision: z.number().int().nonnegative().optional(), configurationRevision: z.number().int().nonnegative().optional(),
  createDispatched: z.boolean().optional(), draftDispatched: z.boolean().optional() };
const receiptSchema = z.object({ ...receiptFields,
  /** Receipts of configurations Delegatus created, while the row is on another one. Each is taken up again whole
   * when the row returns, and says nothing about any other configuration. */
  setAside: z.array(z.object(receiptFields).strict()).max(16).optional() }).strict();
const templateSchema = z.object({ installScript: z.string().max(65536).optional(), startSkill: z.string().max(65536).optional(),
  networkPolicy: z.object({ type: z.enum(["disabled", "unrestricted", "restricted"]), presets: z.array(z.literal("package_managers")).optional(),
    egress_rules: z.array(z.object({ host: z.string().max(253) })).max(256).optional() }).optional() }).strict();
const bindingSchema = z.object({ key: z.string().max(1024), project: z.string().min(1).max(256), accountId: id,
  kind: z.enum(["automatic", "override"]), repository: z.string().max(160), ref: z.string().max(256),
  environmentId: id.nullable(), revision: z.number().int().nonnegative(), principal: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  accountVersion: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  state: z.enum(["discovering", "creating", "approving", "ready", "unavailable"]),
  code: z.enum(Object.keys(ENVIRONMENT_REASONS) as [keyof typeof ENVIRONMENT_REASONS, ...(keyof typeof ENVIRONMENT_REASONS)[]]).nullable(),
  validatedAt: instant.nullable(), retryAt: instant, deadlineAt: instant, retries: z.number().int().min(0).max(3),
  setup: receiptSchema, actor: z.string().max(256).nullable(), selection: z.string().max(256),
  template: templateSchema.optional(),
  setupReason: z.string().max(2000).optional(),
}).strict();
export type CloudEnvironmentBinding = z.infer<typeof bindingSchema>;
export type CloudEnvironmentProjection = Omit<CloudEnvironmentBinding, "key" | "principal" | "setup" | "actor" | "selection" | "template" | "setupReason"> & {
  source: "account-override" | "project-override" | "automatic"; reason: string | null; overrideRevision: number;
};
const collection = "codex_cloud_environments";
const seed = { collection, schemaVersion: 1, migrationId: "codex-cloud-environments-v1", key: (r: CloudEnvironmentBinding) => r.key, loadRecords: (): CloudEnvironmentBinding[] => [] };
const digest = (v: string) => createHash("sha256").update(v).digest("hex");
/** File metadata only; credentials are read exclusively by native auth. */
export function cloudAccountVersion(account: Pick<AccountContext, "home">): string {
  let version: unknown = "absent";
  try { const stat = fs.statSync(path.join(account.home, "auth.json"), { bigint: true }); version = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") version = "unreadable"; }
  return digest(JSON.stringify([account.home, version]));
}
const prefix = (project: string) => `${digest(canonicalProject(project))}!`;
const suffix = (account: string, repository: string, ref: string, kind: "automatic" | "override") => `${account}!${kind}!${digest(JSON.stringify([repository, ref]))}`;
/** Keep writing the original row after succession: revisions and in-flight
 * setup receipts have one owner across every predecessor name. */
function key(project: string, account: string, repository: string, ref: string, kind: "automatic" | "override"): string {
  const keys = projectAliasKeys(project).map(alias => `${digest(alias)}!${suffix(account, repository, ref, kind)}`);
  const store = readStore();
  try { return keys.find(candidate => store?.get(candidate)) ?? keys[0]!; }
  finally { store?.close(); }
}
function readStore(): SqliteStateCollection<CloudEnvironmentBinding> | null {
  const file = statePath("state.sqlite");
  if (readStateCollectionRevision(file, collection) === null) return null;
  return new SqliteStateCollection<CloudEnvironmentBinding>(file, { ...seed, clone: structuredClone,
    decode: value => { const parsed = bindingSchema.safeParse(value); return parsed.success ? parsed.data : null; }, strictDecode: true,
    busyMessage: "Cloud environment bindings are busy" });
}
/** Changes with every binding write; null before the collection exists. */
export function cloudEnvironmentBindingsRevision(): number | null { return readStateCollectionRevision(statePath("state.sqlite"), collection); }
export async function initializeCloudEnvironmentBindings(): Promise<void> { await initializeStateCollectionsAsync(statePath("state.sqlite"), [seed]); }
function read(key: string): CloudEnvironmentBinding | null { const store = readStore(); try { return store?.get(key) ?? null; } finally { store?.close(); } }
async function update(value: CloudEnvironmentBinding, expected: number, assertCurrent: () => void): Promise<CloudEnvironmentBinding> {
  const checked = bindingSchema.parse(value);
  await initializeCloudEnvironmentBindings();
  const store = readStore()!;
  try {
    return await store.mutate(async (rows, persist) => {
      assertCurrent();
      if (!checked.key.startsWith("retired!") && key(checked.project, checked.accountId, checked.repository, checked.ref, checked.kind) !== checked.key) {
        throw new CloudEnvironmentError("preparation_superseded");
      }
      const old = rows.find(r => r.key === checked.key);
      if ((old?.revision ?? 0) !== expected) throw new CloudEnvironmentError("preparation_superseded");
      const next = bindingSchema.parse({ ...checked, revision: expected + 1 });
      // A keyed mutation has an intentionally partial snapshot. Explicit
      // upserts preserve other accounts and the separately stored override.
      await persist([next]); return next;
    }, () => assertCurrent(), false, 1000, undefined, [checked.key]);
  } finally { store.close(); }
}
/** Refusals belong to the dispatched receipt, even after a peer records
 * uncertainty. Change only that receipt's marker under the keyed write lease. */
async function releaseRefusedDispatch(dispatched: CloudEnvironmentBinding, marker: "createDispatched" | "draftDispatched"): Promise<CloudEnvironmentBinding> {
  const store = readStore();
  if (!store) throw new CloudEnvironmentError("preparation_superseded");
  // A stored receipt has no key for a field that was cleared.
  const setup = JSON.parse(JSON.stringify(dispatched.setup));
  try {
    return await store.mutate(async (rows, persist) => {
      const current = rows.find(row => row.key === dispatched.key);
      if (!current || current.principal !== dispatched.principal || !isDeepStrictEqual(current.setup, setup)
        || key(current.project, current.accountId, current.repository, current.ref, current.kind) !== current.key) {
        throw new CloudEnvironmentError("preparation_superseded");
      }
      const next = bindingSchema.parse({ ...current, revision: current.revision + 1, setup: { ...current.setup, [marker]: false } });
      await persist([next]); return next;
    }, undefined, false, 1000, undefined, [dispatched.key]);
  } finally { store.close(); }
}
export function cloudEnvironmentSelection(project: string, accountId: string): { environmentId: string; source: CloudEnvironmentProjection["source"]; revision: number } {
  const override = read(key(project, accountId, "", "", "override"));
  if (override?.environmentId) return { environmentId: override.environmentId, source: "account-override", revision: override.revision };
  const legacy = codexCloudEnvironmentId(project);
  return { environmentId: legacy, source: legacy ? "project-override" : "automatic", revision: override?.revision ?? 0 };
}
export function cloudEnvironmentChoiceFingerprint(project: string, accountId: string): string { return JSON.stringify(cloudEnvironmentSelection(project, accountId)); }
/** Setup text fits its persisted field however many steps a repository declares. */
const setupText = (text: string, limit = 1800) => text.length > limit ? `${text.slice(0, limit)}… (more omitted)` : text;
/** Why setup refused readiness, or what a ready environment goes without. */
function setupReasonOf(binding: CloudEnvironmentBinding): string | undefined {
  return binding.state === "ready" || binding.code === "setup_pin_missing" || binding.code === "setup_script_missing" ? binding.setupReason : undefined;
}
/** Which part of the provider's reply was unreadable, in a fixed vocabulary. */
const unreadableDetail = (binding: CloudEnvironmentBinding) => binding.code === "setup_script_unavailable" && binding.setupReason ? ` (${binding.setupReason})` : "";
/** A manual override that no preparation has settled by its deadline is
 * reported as past it, so the row never reads as discovering forever. */
const overdueOverride = (binding: CloudEnvironmentBinding, now: number) =>
  binding.kind === "override" && binding.environmentId !== null && binding.state === "discovering" && binding.deadlineAt <= now;
function projection(binding: CloudEnvironmentBinding, now: number = Date.now()): CloudEnvironmentProjection {
  const choice = cloudEnvironmentSelection(binding.project, binding.accountId);
  const stale = binding.kind === "automatic" && binding.selection !== JSON.stringify(choice);
  const overdue = overdueOverride(binding, now);
  const code = overdue ? "setup_deadline_exceeded" : binding.code;
  return { project: canonicalProject(binding.project), accountId: binding.accountId, kind: binding.kind, repository: binding.repository, ref: binding.ref,
    environmentId: stale ? choice.environmentId || null : binding.environmentId, revision: binding.revision, accountVersion: binding.accountVersion,
    state: stale ? "discovering" : overdue ? "unavailable" : binding.state, code: stale ? null : code, validatedAt: stale ? null : binding.validatedAt,
    retryAt: binding.retryAt, deadlineAt: binding.deadlineAt, retries: binding.retries,
    source: choice.source, overrideRevision: choice.revision,
    reason: stale ? null : overdue ? ENVIRONMENT_REASONS.setup_deadline_exceeded : setupReasonOf(binding) ?? (code ? `${ENVIRONMENT_REASONS[code]}${unreadableDetail(binding)}` : null) };
}
/** Indexed project page. Reads neither initialize storage nor contact Cloud. */
export function readCloudEnvironmentBindings(project: string, options: { accountId?: string; after?: string; limit?: number; now?: number } = {}) {
  const p = prefix(project); const account = options.accountId;
  if (account !== undefined && !id.safeParse(account).success) throw new Error("invalid Cloud account");
  const start = account ? `${p}${account}!` : p;
  const limit = Math.max(1, Math.min(100, options.limit ?? 50));
  if (options.after && !options.after.startsWith(start)) throw new Error("invalid Cloud binding cursor");
  const store = readStore();
  try {
    const rows = projectRows(store, project, account, options.after, limit + 1);
    return { bindings: rows.slice(0, limit).map(({ binding }) => projection(binding, options.now)), nextCursor: rows.length > limit ? rows[limit - 1]!.cursor : null };
  } finally { store?.close(); }
}
/** Merge bounded indexed pages by logical key, preferring a canonical row
 * when both names already held one. Cursors always use the canonical prefix. */
function projectRows(store: SqliteStateCollection<CloudEnvironmentBinding> | null, project: string, account: string | undefined,
  after: string | undefined, limit: number) {
  const canonicalPrefix = prefix(project), rows = new Map<string, CloudEnvironmentBinding>();
  for (const alias of projectAliasKeys(project)) {
    const p = `${digest(alias)}!`, start = account ? `${p}${account}!` : p;
    for (const binding of store?.keyRange(after ? p + after.slice(canonicalPrefix.length) : start, `${start}\uffff`, limit) ?? []) {
      const cursor = canonicalPrefix + binding.key.slice(p.length);
      if (!rows.has(cursor)) rows.set(cursor, binding);
    }
  }
  return [...rows].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).slice(0, limit).map(([cursor, binding]) => ({ cursor, binding }));
}
export function preparedCloudEnvironmentId(project: string, accountId: string, repository: string, ref: string): string {
  const choice = cloudEnvironmentSelection(project, accountId);
  if (choice.environmentId) return choice.environmentId;
  const saved = read(key(project, accountId, repository, ref.replace(/^refs\/heads\//, ""), "automatic"));
  return saved?.state === "ready" && saved.selection === JSON.stringify(choice) ? saved.environmentId ?? "" : "";
}
function initial(project: string, accountId: string, repository: string, ref: string, kind: CloudEnvironmentBinding["kind"], now: number, intent: string = randomUUID()): CloudEnvironmentBinding {
  return { key: key(project, accountId, repository, ref, kind), project: canonicalProject(project), accountId, kind, repository, ref,
    environmentId: null, revision: 0, principal: null, accountVersion: null, state: "discovering", code: null, validatedAt: null, retryAt: 0,
    deadlineAt: now + 10 * 60_000, retries: 0, setup: { intent }, actor: null, selection: JSON.stringify(cloudEnvironmentSelection(project, accountId)) };
}
/** `expectedRevision` of a manual write is the revision of the account's
 * override row, which is `overrideRevision` on every row of a read and 0 until
 * an override has been set. It is not the `revision` of an automatic binding,
 * which every preparation advances. A refused write names the current one. */
const OVERRIDE_REVISION_NOTE = "expectedRevision must equal overrideRevision, the revision of this account's manual override (0 before one is set), not the revision of an automatic binding";
const overrideConflict = (override: CloudEnvironmentBinding | null | undefined) =>
  ({ ok: false as const, conflict: true as const, binding: override ? projection(override) : null, overrideRevision: override?.revision ?? 0, reason: OVERRIDE_REVISION_NOTE });
/** The route derives actor and authority. A manual write never edits an automatic row. */
export async function setCloudEnvironmentOverride(input: { project: string; accountId: string; environmentId: string | null; expectedRevision: number; actor: string; assertCurrent: () => void }) {
  if (!id.safeParse(input.accountId).success || input.environmentId !== null && !configurationId(input.environmentId)
    || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) throw new Error("invalid Cloud environment override");
  const old = read(key(input.project, input.accountId, "", "", "override"));
  if ((old?.revision ?? 0) !== input.expectedRevision) return overrideConflict(old);
  const value = { ...(old ?? initial(input.project, input.accountId, "", "", "override", Date.now())),
    environmentId: input.environmentId, state: "discovering" as const, validatedAt: null, code: null, retryAt: 0,
    deadlineAt: Date.now() + 10 * 60_000, retries: 0, actor: input.actor };
  try {
    const binding = projection(await update(value, input.expectedRevision, input.assertCurrent));
    return { ok: true as const, binding, overrideRevision: binding.revision };
  } catch (error) {
    if (error instanceof CloudEnvironmentError && error.code === "preparation_superseded") return overrideConflict(read(key(input.project, input.accountId, "", "", "override")));
    throw error;
  }
}

/** A default-ref lookup can fail before an actual ref is known. Retain that
 * account's prerequisite and retry budget in a separate unresolved-ref row.
 * The lookup has the budget a preparation has: a ten-minute window of three
 * failures with two and four seconds between them, then a 15-minute cooldown.
 * A new window opens for the first failure, for a changed sign-in or choice,
 * and for a retry of a row whose earlier window had closed. A `single` attempt
 * opens no window: its failure returns the row to the cooldown at once. */
export async function recordCloudEnvironmentPrerequisite(project: string, accountId: string, repository: string,
  error: unknown, assertCurrent: () => void, accountVersion: string | null = null, single = false): Promise<void> {
  const now = Date.now(), selection = JSON.stringify(cloudEnvironmentSelection(project, accountId));
  const saved = read(key(project, accountId, repository, "", "automatic"));
  const old = saved ?? initial(project, accountId, repository, "", "automatic", now);
  const code = error instanceof CloudEnvironmentError ? error.code : "catalog_incomplete";
  const opens = !single && (!saved || old.accountVersion !== accountVersion || old.selection !== selection || old.retries >= 3 || old.deadlineAt <= now);
  const retries = opens ? 1 : Math.min(3, old.retries + 1);
  await update({ ...old, accountVersion, selection, state: "unavailable", code, retries, deadlineAt: opens ? now + 10 * 60_000 : old.deadlineAt,
    retryAt: now + (single || retries >= 3 ? 15 * 60_000 : 2000 * 2 ** (retries - 1)) }, old.revision, assertCurrent);
}
export async function clearCloudEnvironmentPrerequisite(project: string, accountId: string, repository: string, assertCurrent: () => void): Promise<void> {
  const unresolvedKey = key(project, accountId, repository, "", "automatic"), store = readStore();
  try {
    if (!store?.get(unresolvedKey)) return;
    await store.patch(() => {
      assertCurrent();
      const current = store.get(unresolvedKey);
      if (current?.setup.configId || current?.setup.draftId || current?.setup.operationId) throw new Error("unresolved-ref receipt has remote custody");
      return { records: [], deleteKeys: [unresolvedKey] };
    });
  } finally { store?.close(); }
}

export interface PrepareCloudEnvironmentInput {
  project: string; account: AccountContext; repository: string; ref: string; signal: AbortSignal; assertCurrent: () => void;
  now?: () => number;
  /** The stage's bound model, for a provider whose target fixes one. */
  model?: string;
}
/** A connect result belongs only to the exact binding that admitted that stage.
 * A late refusal cannot invalidate a newer preparation or another sign-in. */
export async function recordCloudEnvironmentConnectFailure(input: PrepareCloudEnvironmentInput & {
  environmentId: string; revision: number; selection: string; principal: string;
  code: "environment_offline" | "environment_connect_failed" | "environment_missing";
}): Promise<void> {
  const accountVersion = cloudAccountVersion(input.account);
  const repository = githubRepositoryOfRemote(`https://github.com/${input.repository}`);
  const ref = input.ref.replace(/^refs\/heads\//, "");
  if (!repository || !ref) return;
  const guard = () => {
    input.signal.throwIfAborted(); input.assertCurrent();
    if (cloudAccountVersion(input.account) !== accountVersion
      || cloudEnvironmentChoiceFingerprint(input.project, input.account.accountId) !== input.selection) {
      throw new CloudEnvironmentError("preparation_superseded");
    }
  };
  guard();
  const saved = read(key(input.project, input.account.accountId, repository, ref, "automatic"));
  if (!saved || saved.revision !== input.revision || saved.environmentId !== input.environmentId
    || saved.selection !== input.selection || saved.principal !== input.principal || saved.accountVersion !== accountVersion) return;
  const now = (input.now ?? Date.now)();
  try {
    await update({ ...saved, state: "unavailable", code: input.code, validatedAt: null,
      retries: 3, retryAt: now + 30 * 60_000 }, saved.revision, guard);
  } catch (error) {
    // A newer binding can win while this writer awaits its lease. The stage's
    // own connect refusal still needs settlement; do not leave it submitting.
    guard();
    if (!(error instanceof CloudEnvironmentError) || error.code !== "preparation_superseded") throw error;
  }
}

export type CloudEnvironmentPreparation = { state: "ready"; environmentId: string; selection: string; revision: number; principal: string }
  | { state: "pending"; retryAt: number; reason: string } | { state: "unavailable"; reason: string };

/** Copy what a preparation under a manual override learned onto the override
 * row, so the operator reads a validation or a concrete failure there and not
 * a discovering row nothing advances. The write keeps the row's revision: that
 * is the operator's compare-and-set token and part of the choice fingerprint
 * in-flight work is checked against. It acts only while the override still
 * names the environment and revision the preparation ran under. */
async function settleOverride(input: PrepareCloudEnvironmentInput, result: CloudEnvironmentPreparation): Promise<void> {
  if (result.state === "pending") return;
  const project = canonicalProject(input.project), accountId = input.account.accountId;
  const choice = cloudEnvironmentSelection(project, accountId);
  const repository = githubRepositoryOfRemote(`https://github.com/${input.repository}`);
  if (choice.source !== "account-override" || !repository) return;
  const outcome = read(key(project, accountId, repository, input.ref.replace(/^refs\/heads\//, ""), "automatic"));
  // Only the preparation that ran under this very choice speaks for it.
  if (!outcome || outcome.selection !== JSON.stringify(choice) || outcome.state !== result.state) return;
  const overrideKey = key(project, accountId, "", "", "override"), store = readStore();
  if (!store) return;
  try {
    await store.mutate(async (rows, persist) => {
      const current = rows.find(row => row.key === overrideKey);
      if (!current || current.environmentId !== choice.environmentId || current.revision !== choice.revision) return;
      const settled = outcome.state === "ready"
        ? { state: "ready" as const, code: null, validatedAt: outcome.validatedAt, retries: 0, retryAt: outcome.retryAt, setupReason: outcome.setupReason }
        : { state: "unavailable" as const, code: outcome.code, validatedAt: null, retries: outcome.retries, retryAt: outcome.retryAt, setupReason: outcome.setupReason };
      await persist([bindingSchema.parse({ ...current, ...settled })]);
    }, undefined, false, 1000, undefined, [overrideKey]);
  } finally { store.close(); }
}

/** One preparation slice, then the override row it settles, if any. A slice
 * that throws (aborted, superseded) settles nothing. */
export async function prepareCloudEnvironment(input: PrepareCloudEnvironmentInput, dependencies?: CloudEnvironmentDependencies): Promise<CloudEnvironmentPreparation> {
  const result = await prepareCloudEnvironmentSlice(input, dependencies);
  // The automatic row is the record; a busy store only delays this mirror to the next slice.
  await settleOverride(input, result).catch(() => undefined);
  return result;
}

/** The receipt to go on with when the row is on `config`. That of another
 * configuration is set aside if Delegatus created it and forgotten if not. A
 * creation whose reply was lost has no id yet: an operator's selection is that
 * one only by its name, a discovery takes it up as before. */
function receiptOn(setup: CloudEnvironmentBinding["setup"], config: Pick<EnvironmentConfiguration, "id" | "name">, selected: boolean): CloudEnvironmentBinding["setup"] {
  const { setAside = [], ...current } = setup;
  const named = (receipt: typeof current) => receipt.configId === undefined && receipt.createDispatched === true && config.name === `delegatus-${receipt.intent}`;
  const known = setAside.find(receipt => receipt.configId === config.id || named(receipt));
  if (current.configId === config.id || current.configId === undefined && !known && (!selected || !current.createDispatched || named(current))) return { ...setup, configId: config.id };
  const others = [...setAside.filter(receipt => receipt !== known), ...(current.createDispatched ? [current] : [])].slice(-16);
  return { ...(known ?? { intent: current.intent }), configId: config.id, ...(others.length ? { setAside: others } : {}) };
}
/** The script whose own approval was last seen to succeed on the receipt's configuration. */
const provenScriptHash = (setup: CloudEnvironmentBinding["setup"]) => setup.approval?.succeeded ? setup.approval.scriptHash : setup.provenScriptHash;
/** Delegatus created this configuration and no approval on it has succeeded, so
 * it has no version to go back to. `createDispatched` alone only says who
 * created it: it stays on the receipt for the configuration's whole life. */
const unproven = (setup: CloudEnvironmentBinding["setup"]) => setup.createDispatched === true && provenScriptHash(setup) === undefined;

/** What a ready version goes without once a try to approve more ended in
 * `error`. Only a failed setup, or an operation that outlived its window, is a
 * verdict on the script. Anything else postpones it: at once for an operator's
 * setup or a window that has passed, otherwise with the third failed try. */
function leftOutAfter(saved: CloudEnvironmentBinding, error: CloudEnvironmentError, retries: number, now: number): CloudEnvironmentBinding["setup"]["leftOut"] {
  const prior = saved.setup.leftOut;
  // The root setup alone was under approval, or nothing was: the entry stands.
  if (prior && (!prior.postponed || saved.state === "ready")) return prior;
  const script = prior?.script ?? saved.template?.installScript;
  const late = error.code === "setup_deadline_exceeded" || error.code === "setup_unverified";
  if (!script) return undefined;
  if (error.code === "approval_failed" || late && saved.setup.operationId) return { script };
  if (unproven(saved.setup)) return undefined;
  if (error.code === "setup_script_missing") return { script, postponed: { resumeAt: 0,
    cause: (saved.setupReason ?? "Operator draft installScript preserved").split(". Required setup:")[0]!.slice(0, 500) } };
  return late || retries >= 3 ? { script, postponed: { resumeAt: now + 15 * 60_000, cause: `${ENVIRONMENT_REASONS[error.code]}, ${error.code}` } } : prior;
}

/** A slice advances persisted setup checkpoints; pending work is scheduled by
 * the controller. No network request owns a shared storage lease. */
async function prepareCloudEnvironmentSlice(input: PrepareCloudEnvironmentInput, dependencies?: CloudEnvironmentDependencies): Promise<CloudEnvironmentPreparation> {
  const now = input.now ?? Date.now;
  const project = canonicalProject(input.project), repository = githubRepositoryOfRemote(`https://github.com/${input.repository}`);
  if (!repository || !input.ref || input.ref.length > 256) return { state: "unavailable", reason: "Codex Cloud requires a GitHub repository and base ref" };
  const ref = input.ref.replace(/^refs\/heads\//, "");
  const choice = cloudEnvironmentSelection(project, input.account.accountId), selection = JSON.stringify(choice);
  const recordedRemote = recordedProjectRemote(project);
  const accountVersion = cloudAccountVersion(input.account);
  const accountIdentity = JSON.stringify([input.account.accountId, input.account.home]);
  const guard = () => {
    input.signal.throwIfAborted(); input.assertCurrent();
    if (selection !== cloudEnvironmentChoiceFingerprint(project, input.account.accountId)
      || recordedProjectRemote(project) !== recordedRemote
      || cloudAccountVersion(input.account) !== accountVersion
      || accountIdentity !== JSON.stringify([input.account.accountId, input.account.home])) {
      throw new CloudEnvironmentError("preparation_superseded");
    }
  };
  guard();
  let saved = read(key(project, input.account.accountId, repository, ref, "automatic"))
    ?? initial(project, input.account.accountId, repository, ref, "automatic", now(), dependencies?.uuid());
  // Only a completed approval records the configuration's revision. A ready
  // binding whose approval is postponed keeps the receipt, so it still counts.
  const approving = () => !choice.environmentId && saved.setup.scriptHash !== undefined && saved.setup.configurationRevision === undefined;
  if (saved.selection !== selection || saved.accountVersion !== accountVersion) saved = { ...saved, state: "discovering", code: null,
    retryAt: 0, validatedAt: null, selection, accountVersion, deadlineAt: now() + 10 * 60_000, retries: 0 };
  if (saved.state === "unavailable" && now() >= saved.retryAt && (saved.deadlineAt <= now() || saved.retries >= 3)) {
    // A durable cooldown permits another bounded reconciliation window.
    // Keep every remote-effect receipt and creation intent across windows. The
    // tries of a repair count on, however far apart its visits are.
    saved = { ...saved, state: "discovering", code: null, retries: approving() && !unproven(saved.setup) && saved.retries < 3 ? saved.retries : 0, deadlineAt: now() + 10 * 60_000 };
  }
  const checkpoint = async (patch: Partial<CloudEnvironmentBinding>, receiptOnly = false) => {
    // A late response still records custody, but cannot publish readiness.
    saved = await update({ ...saved, ...patch }, saved.revision, receiptOnly ? () => {} : guard);
  };
  const retireAutomatic = async (code: NonNullable<CloudEnvironmentBinding["code"]>) => {
    const retiredKey = `retired!${digest(JSON.stringify([saved.key, saved.principal, saved.setup]))}`;
    if (!read(retiredKey)) await update({ ...saved, key: retiredKey, state: "unavailable", code }, 0, guard);
    await checkpoint({ environmentId: null, setup: { intent: digest(JSON.stringify([saved.setup.intent, saved.revision, code])),
      ...(saved.setup.setAside && code !== "preparation_superseded" ? { setAside: saved.setup.setAside } : {}) }, state: "discovering",
      template: undefined, code: null, validatedAt: null, retryAt: 0, deadlineAt: now() + 10 * 60_000, retries: 0 });
  };
  if (saved.state === "unavailable" && now() < saved.retryAt) return { state: "unavailable", reason: setupReasonOf(saved) ?? `Codex Cloud: ${ENVIRONMENT_REASONS[saved.code ?? "configuration_invalid"]} (${saved.code})${unreadableDetail(saved)}` };
  if (saved.retryAt > now() && saved.state !== "ready") return { state: "pending", retryAt: saved.retryAt, reason: "Cloud environment approval is pending" };
  let backend: Awaited<ReturnType<typeof openCloudEnvironmentBackend>> | undefined;
  let setupSteps: string[] = [];
  let keepReady: (() => Promise<CloudEnvironmentPreparation | null>) | undefined;
  /** Whether the receipt's script is not the one to approve now. Set, like
   * `keepReady`, once the declarations and the provider can both be read. */
  let superseded: (() => boolean) | undefined;
  let keepable = false, operationRead = false;
  const expired = () => saved.state !== "ready" && (saved.deadlineAt <= now() || saved.retries >= 3);
  const lapsed = () => new CloudEnvironmentError(saved.setup.approvalRequired ? "setup_unverified" : "setup_deadline_exceeded");
  try {
    // The late repair of an existing environment still has that environment to
    // publish, and its operation may have ended while nobody looked.
    if (expired() && (!approving() || unproven(saved.setup))) throw lapsed();
    let files: RepositorySetupFiles;
    try { files = await (dependencies?.repositorySetup ?? readRepositorySetup)(repository, ref, guard); }
    catch { guard(); throw new CloudEnvironmentError("repository_setup_unavailable"); }
    guard();
    /** The script left out, while the repository still asks for it. A kind that
     * could not be read is assumed unchanged, so only what was read can end it. */
    const leftOut = () => {
      const left = choice.environmentId ? undefined : saved.setup.leftOut;
      if (!left) return undefined;
      const setup = deriveRepositorySetup(files, left.script);
      return setup.installScript === left.script ? { ...left, setup } : undefined;
    };
    // The script to approve and its hash change together, here and nowhere else.
    let derived!: RepositorySetup, scriptHash!: string;
    // The first readable script in `inPlace` stands in for a declaration that
    // could not be read. Once the full script failed its approval, the root
    // setup alone is the one to put in place.
    const adopt = (...inPlace: (string | undefined)[]) => {
      derived = deriveRepositorySetup(files, ...inPlace); setupSteps = derived.steps;
      const left = leftOut();
      if (left && !left.postponed && derived.rootSetup) derived = { ...derived, installScript: derived.rootSetup };
      scriptHash = digest(derived.installScript);
    };
    adopt(saved.template?.installScript);
    // Nothing to set up is no verdict while a declaration is unread.
    const determined = () => { if (derived.undetermined) throw new CloudEnvironmentError("repository_setup_unavailable"); };
    if (derived.reason && !derived.undetermined) {
      await checkpoint({ setupReason: derived.reason });
      throw new CloudEnvironmentError("setup_pin_missing");
    }
    if (saved.setupReason) await checkpoint({ setupReason: undefined });
    backend = await openCloudEnvironmentBackend({ account: input.account, signal: input.signal, assertCurrent: guard }, dependencies);
    guard();
    if (saved.principal && saved.principal !== backend.principal) {
      // Retain the old principal's custody independently before rediscovering
      // under the new login. Those setup effects are never replayed as it.
      await retireAutomatic("preparation_superseded");
      await checkpoint({ principal: backend.principal });
    }
    if (!saved.principal) await checkpoint({ principal: backend.principal });
    const matches = async (config: EnvironmentConfiguration) => config.ref === ref && (await backend!.repository(config.repositoryId)).name === repository;
    // The provider's ready flag only says that a version exists. For a
    // configuration Delegatus created, the approval operation that ran this
    // exact script is the only evidence that the setup ran; an explicit
    // selection or an adopted configuration has only the provider's word.
    const ownConfiguration = () => !choice.environmentId && saved.setup.createDispatched === true;
    const receiptFor = (config: EnvironmentConfiguration) => receiptOn(saved.setup, config, choice.environmentId !== "");
    // The script that counts is the one the version carries, which can be older
    // than the one to approve.
    const evidenced = (config: EnvironmentConfiguration) => provenScriptHash(receiptFor(config)) === digest(config.installScript ?? "");
    const proven = (config: EnvironmentConfiguration) => !!choice.environmentId || !ownConfiguration() && !receiptFor(config).createDispatched || evidenced(config);
    /** What a receipt keeps when a new approval, or none, takes the place of its request. */
    const provenance = ({ createDispatched, setAside, ...receipt }: CloudEnvironmentBinding["setup"]) => { const script = provenScriptHash(receipt);
      return { ...(createDispatched ? { createDispatched } : {}), ...(script ? { provenScriptHash: script } : {}), ...(setAside ? { setAside } : {}) }; };
    /** The recorded operation answers the recorded request; an older release's operation answers none. */
    const requested = () => saved.setup.operationId !== undefined && saved.setup.approval?.operationId === saved.setup.operationId ? saved.setup.approval : null;
    const obsoleteOperation = () => { const request = requested(); return request !== null && request.scriptHash !== scriptHash; };
    /** The request whose reply never arrived, while its draft is still the one in use. */
    const unanswered = () => { const sent = saved.setup.approval;
      return approving() && !saved.setup.operationId && sent && !sent.succeeded && sent.operationId === undefined && sent.draftId === saved.setup.draftId ? sent : null; };
    /** The approval of another script still runs on this configuration. One
     * that a published row postponed has ended and is not waited for. */
    const runningForAnother = (config: EnvironmentConfiguration) => approving() && saved.state !== "ready" && saved.setup.configId === config.id
      && (obsoleteOperation() && !requested()!.succeeded || unanswered() !== null && unanswered()!.scriptHash !== scriptHash && carriesRequired(config));
    // The retry count and the deadline are one window, and it belongs to the
    // row. Publication closes it, so only a row that leaves `ready` opens a
    // new one here. No draft, script or readiness change may move it; only the
    // root setup alone, once a full script has failed, gets a window of its own.
    const windowForUnpublished = () => saved.state === "ready" ? { retries: 0, deadlineAt: now() + 10 * 60_000 } : {};
    // `intent` names one approval request, and the idempotency key comes from it.
    const nextIntent = (...facts: unknown[]) => digest(JSON.stringify([saved.setup.intent, ...facts]));
    const forgetDraft = () => checkpoint({ setup: { ...saved.setup, intent: nextIntent("draft-forgotten", saved.setup.draftId), draftId: undefined,
      environmentId: undefined, draftRevision: undefined, draftDispatched: undefined, operationId: undefined } });
    const recordApproval = () => { const request = requested(); return checkpoint({ setup: { ...saved.setup, approvalRequired: undefined, approvedScriptHash: undefined,
      ...(request ? { approval: { ...request, succeeded: true }, provenScriptHash: undefined } : {}) } }); };
    /** A succeeded operation proves the script it was begun for once a ready
     * version carries it, also when the declarations have changed since. */
    const recordRun = async (config: EnvironmentConfiguration) => {
      const request = requested();
      if (request ? request.scriptHash === digest(config.installScript ?? "") : config.installScript === derived.installScript) await recordApproval();
    };
    const ready = async (config: EnvironmentConfiguration): Promise<CloudEnvironmentPreparation> => {
      guard();
      if (!proven(config)) throw new CloudEnvironmentError("setup_unverified");
      const inPlace = readGeneratedSetup(config.installScript)?.setup, found = leftOut();
      const left = found && found.script !== config.installScript ? found : undefined;
      const notes: string[] = [];
      const note = (label: string, steps: string[]) => { if (steps.length) notes.push(setupText(`${label}: ${steps.join("; ")}`, 600)); };
      if (choice.environmentId) note("Recommended setup missing from the selected environment", missingExtras(inPlace, derived));
      // Published although another script is due: the approval of an earlier one ended first.
      const due = left?.setup ?? (!choice.environmentId && config.installScript !== derived.installScript ? derived : undefined);
      if (due) {
        const cause = left ? left.postponed?.cause : "the repository's declarations changed during an earlier approval";
        note(`Additional setup ${cause ? `postponed (${cause})` : "left out after its approval failed"}`, missingExtras(inPlace, due));
        note(`Older setup stays in place ${cause ? `until its replacement is approved (${cause})` : "after the approval of its replacement failed"}`, inPlace ? missingExtras(due, inPlace) : []);
      }
      note("Skipped setup", derived.skipped);
      const kept = left && { script: left.script, ...(left.postponed ? { postponed: left.postponed } : {}) };
      const completed = { configId: config.id, configurationRevision: config.revision, scriptHash: digest(config.installScript ?? ""), leftOut: kept };
      // A postponed approval keeps its receipt, and so does one a selection
      // interrupts on a configuration Delegatus created. That of a failed one,
      // or of one a selection ended elsewhere, belongs to no later approval.
      // Who made the configuration and what is proven on it outlive both.
      const receipt = receiptFor(config), interrupted = choice.environmentId !== "" && receipt.scriptHash !== undefined && receipt.configurationRevision === undefined;
      const setup = left?.postponed && approving() && saved.setup.configId === config.id ? { ...saved.setup, leftOut: kept }
        : interrupted && receipt.createDispatched ? { ...receipt, leftOut: undefined }
        : { ...(due || interrupted ? { intent: receipt.intent, ...provenance(receipt) } : receipt), ...completed };
      await checkpoint({ environmentId: config.id, state: "ready", setupReason: notes.join("; ") || undefined, code: null, validatedAt: now(), retryAt: now() + 24 * 60 * 60_000,
        template: templateSchema.parse({ ...(config.installScript ? { installScript: config.installScript } : {}), ...(config.startSkill ? { startSkill: config.startSkill } : {}),
          ...(config.networkPolicy ? { networkPolicy: config.networkPolicy } : {}) }), setup });
      return { state: "ready", environmentId: config.id, selection, revision: saved.revision, principal: saved.principal! };
    };
    // The script under approval is the one in place from here on, so a read
    // that fails before the approval ends cannot change it.
    const pendingTemplate = () => ({ ...saved.template, installScript: derived.installScript });
    /** Whether the version the provider runs now is ready with everything required of it. */
    const carriesRequired = (config: EnvironmentConfiguration) => {
      const inPlace = readGeneratedSetup(config.installScript);
      return config.ready && proven(config) && inPlace !== null && carriesRequiredSetup(inPlace.setup, derived);
    };
    superseded = () => {
      const left = leftOut();
      const due = left?.postponed ? left.script : left && derived.rootSetup || derived.installScript;
      return !derived.undetermined && saved.setup.scriptHash !== digest(due);
    };
    keepReady = async () => {
      const config = saved.setup.configId && (leftOut() || superseded!()) && !derived.undetermined ? await backend!.detail(saved.setup.configId) : null;
      return config && carriesRequired(config) && await matches(config) ? ready(config) : null;
    };
    const handwritten = (script: string) => script.trim() !== "" && !generatedRepositorySetup(script);
    /** Whether an operator's draft still blocks an approval. One that cannot be
     * read is left to the approval itself, which reports why. */
    const draftBlocks = async (config: EnvironmentConfiguration) => {
      const blocks = config.draft ? await backend!.inspectDraft(config.id, config.draft.draftId, config.draft.environmentId).then(draft => handwritten(draft.installScript), () => false) : false;
      guard(); return blocks;
    };
    const consider = async (config: EnvironmentConfiguration): Promise<CloudEnvironmentPreparation | null> => {
      guard();
      // During an approval the script under approval speaks for an unread
      // declaration; after it, the script the provider runs now does.
      const underApproval = saved.setup.leftOut?.postponed ? saved.setup.leftOut.script : saved.template?.installScript;
      adopt(...approving() ? [underApproval, config.installScript] : [config.installScript, saved.template?.installScript]);
      determined();
      keepable ||= config.id === saved.setup.configId && carriesRequired(config);
      // An operator's selection needs the root setup; the rest is a recommendation.
      if (choice.environmentId && carriesRequired(config)) return ready(config);
      // The same is enough for an automatic environment while the full script is
      // left out. A postponed approval resumes only from a published version.
      const left = leftOut(), postponed = left?.postponed;
      if (left && config.installScript !== derived.installScript && carriesRequired(config) && !(postponed && saved.state === "approving")) {
        const due = postponed && saved.state === "ready" && postponed.resumeAt <= now() && !(postponed.resumeAt === 0 && await draftBlocks(config));
        if (!due) return ready(config);
        if (approving()) {
          // One try, so its failure publishes this version again at once. A
          // draft that is gone never comes back; another takes its place.
          const gone = saved.setup.draftId && !saved.setup.operationId && config.draft?.draftId !== saved.setup.draftId;
          await checkpoint({ state: "approving", validatedAt: null, retryAt: 0, deadlineAt: now() + 10 * 60_000, retries: 2, code: null, template: pendingTemplate(),
            ...(gone ? { setup: { ...saved.setup, draftId: undefined, environmentId: undefined, draftRevision: undefined, draftDispatched: undefined, approvalAttempt: (saved.setup.approvalAttempt ?? 0) + 1 } } : {}) });
          return null;
        }
      }
      if (config.installScript !== derived.installScript) {
        if (config.installScript?.trim() && !generatedRepositorySetup(config.installScript)) {
          await checkpoint({ setupReason: setupText(`Operator installScript preserved. Required setup: ${derived.steps.join("; ")}`) });
          throw new CloudEnvironmentError("setup_script_missing");
        }
        if (choice.environmentId) {
          await checkpoint({ setupReason: setupText(`Selected environment requires setup: ${derived.steps.join("; ")}`) });
          throw new CloudEnvironmentError("setup_script_missing");
        }
        // A completed receipt cannot approve the new setup, whether or not the
        // version it made is published. A running operation is waited for.
        if (config.ready && (saved.state === "ready" || saved.setup.configurationRevision !== undefined || !saved.setup.operationId && saved.setup.scriptHash !== scriptHash && !runningForAnother(config))) {
          // A postponed approval has one try.
          const window = left && !postponed ? { retries: 0, deadlineAt: now() + 10 * 60_000 }
            : { ...windowForUnpublished(), ...(postponed && saved.state === "ready" ? { retries: 2 } : {}) };
          await checkpoint({ environmentId: config.id, state: "approving", validatedAt: null, retryAt: 0, code: null, ...window, template: pendingTemplate(),
            setup: { intent: digest(JSON.stringify([saved.setup.intent, config.id, config.revision, derived.installScript])), configId: config.id,
              scriptHash, leftOut: left ? saved.setup.leftOut : undefined, ...provenance(receiptFor(config)) } });
        }
        return null;
      }
      // The declarations went back to the script in place while the approval of
      // another one runs. It is still settled first: publishing here would drop
      // its receipt, and the same change made again would start it twice.
      if (!config.ready || runningForAnother(config)) return null;
      if (proven(config)) return ready(config);
      // The receipt belongs to one configuration; another one cannot take it over.
      if (saved.setup.configId && saved.setup.configId !== config.id) return null;
      // A ready version holds the script, yet no approval of it was observed:
      // one has to succeed before readiness is published. Only that requirement
      // is recorded. An operation already running, its key and the window stay.
      if (saved.state === "ready" || !saved.setup.approvalRequired) {
        await checkpoint({ environmentId: config.id, state: "approving", validatedAt: null, retryAt: 0, code: null, ...windowForUnpublished(),
          setup: { ...receiptFor(config), configurationRevision: undefined, approvalRequired: true } });
      }
      return null;
    };
    if (choice.environmentId) {
      const config = await backend.detail(choice.environmentId);
      if (!await matches(config)) throw new CloudEnvironmentError("manual_environment_mismatched");
      if (!config.ready) throw new CloudEnvironmentError("approval_failed");
      const result = await consider(config);
      if (result) return result;
      throw new CloudEnvironmentError("setup_script_missing");
    }
    if (saved.environmentId || saved.setup.configId) {
      try {
        const config = await backend.detail(saved.environmentId ?? saved.setup.configId!);
        if (!await matches(config)) await retireAutomatic("configuration_invalid");
        else { const result = await consider(config); if (result) return result; }
      } catch (error) {
        if (!(error instanceof CloudEnvironmentError) || error.code !== "environment_missing") throw error;
        await retireAutomatic("environment_missing");
      }
    }
    // Past its window an approval is read, never started.
    if (expired() && !saved.setup.operationId) throw lapsed();
    const catalog = await backend.catalog(); guard();
    // One entry whose script cannot be read must not hide a later entry that is
    // Delegatus's own. It still stops creation: a second environment beside an
    // environment whose setup cannot be seen could repeat on every attempt.
    let unreadable: CloudEnvironmentError | undefined;
    for (const entry of catalog) {
      const repos = Array.isArray(entry.repositories) ? entry.repositories : [];
      if (repos.length !== 1) continue;
      const repo = repos[0] as Record<string, unknown>;
      if (typeof repo.ref !== "string" || repo.ref.replace(/^refs\/heads\//, "") !== ref) continue;
      let config: EnvironmentConfiguration;
      try { config = await backend.detail(String(entry.id)); }
      catch (error) {
        if (!(error instanceof CloudEnvironmentError) || error.code !== "setup_script_unavailable") throw error;
        unreadable ??= error; continue;
      }
      if (!await matches(config)) continue;
      const result = await consider(config); if (result) return result;
      if (!saved.setup.configId && (saved.setup.createDispatched && entry.name === `delegatus-${saved.setup.intent}` || saved.setup.setAside?.some(receipt => receipt.configId === config.id || receipt.configId === undefined && entry.name === `delegatus-${receipt.intent}`))) {
        await checkpoint({ setup: receiptFor(config), environmentId: config.id }, true); guard();
      }
      if (!saved.setup.configId && entry.is_owner === true && config.private) {
        const imported = await readCloudRunSetup(config.id, saved.setup.intent); guard();
        if (imported) await checkpoint({ setup: { ...imported, setAside: saved.setup.setAside }, environmentId: config.id });
      }
    }
    if (!saved.setup.configId) {
      if (unreadable) throw unreadable;
      if (saved.setup.createDispatched) throw new CloudEnvironmentError("setup_uncertain");
      const target = await backend.findRepository(repository); guard();
      // Copy only verified project setup fields. Secret and connection fields
      // never enter this service or its persisted receipts.
      let template: Pick<EnvironmentConfiguration, "installScript" | "startSkill" | "networkPolicy"> | undefined;
      const store = readStore();
      try { template = projectRows(store, project, undefined, undefined, 100).map(row => row.binding)
        .find(prior => prior.state === "ready" && prior.repository === repository && prior.ref === ref && prior.template)?.template; }
      finally { store?.close(); }
      // A copied hand-written script remains authoritative and is never replaced.
      if (template?.installScript?.trim() && !generatedRepositorySetup(template.installScript)) {
        await checkpoint({ setupReason: setupText(`Operator installScript preserved. Required setup: ${derived.steps.join("; ")}`) });
        throw new CloudEnvironmentError("setup_script_missing");
      }
      // Forget what the candidates above had in place; this one starts from the
      // script pending here, or the one being copied.
      adopt(saved.template?.installScript, template?.installScript);
      determined();
      await checkpoint({ state: "creating", template: pendingTemplate(), setup: { ...saved.setup, createDispatched: true, scriptHash } });
      const configId = await backend.create(`delegatus-${saved.setup.intent}`, target.id, ref, { ...template, installScript: derived.installScript }).catch(async error => {
        // Only this mutation's confirmed refusal releases its dispatch marker.
        // Record it even if authority changed while the provider was replying.
        if (error instanceof CloudEnvironmentMutationRefused) saved = await releaseRefusedDispatch(saved, "createDispatched");
        throw error;
      });
      await checkpoint({ environmentId: configId, setup: { ...saved.setup, configId } }, true); guard();
    }
    const configId = saved.setup.configId!;
    const config = await backend.detail(configId);
    if (!await matches(config)) {
      await retireAutomatic("configuration_invalid");
      return { state: "pending", retryAt: now() + 2000, reason: "Cloud environment preparation is being reconciled" };
    }
    const result = await consider(config); if (result) return result;
    if (saved.state === "ready") await checkpoint({ state: "approving", validatedAt: null, retryAt: 0, code: null, ...windowForUnpublished() });
    // A selection showed the script it found in place; the one under approval counts again.
    if (saved.setup.operationId && saved.setup.scriptHash === scriptHash && saved.template?.installScript !== derived.installScript) await checkpoint({ template: pendingTemplate() });
    if (ownConfiguration() && saved.setup.operationId && !requested()) {
      // An older release began this operation. Neither its receipt nor the
      // provider says for which script, so it can never become evidence. It may
      // still be running on that draft: drop it, and leave the approval that
      // takes its place to the next attempt of the same window.
      await forgetDraft();
      await checkpoint({ state: "approving", retryAt: now() + 2000 });
      return { state: "pending", retryAt: saved.retryAt, reason: "Cloud environment approval is pending" };
    }
    const orMissing = async <T>(reading: Promise<T>): Promise<T | null> => {
      try { return await reading; }
      catch (error) { if (error instanceof CloudEnvironmentError && error.code === "environment_missing") return null; throw error; }
    };
    // The configuration was just read, so a 404 here means that its draft is
    // gone. Nothing can be approved on it: replace it within this attempt.
    if (saved.setup.draftId && !saved.setup.operationId && await orMissing(backend.draftRevision(configId, saved.setup.draftId)) === null) await forgetDraft();
    if (!saved.setup.draftId && config.draft) {
      // The configuration can still name a draft that no longer exists.
      const existingDraft = await orMissing(backend.inspectDraft(configId, config.draft.draftId, config.draft.environmentId));
      if (existingDraft && handwritten(existingDraft.installScript)) {
        await checkpoint({ setupReason: setupText(`Operator draft installScript preserved. Required setup: ${derived.steps.join("; ")}`) });
        throw new CloudEnvironmentError("setup_script_missing");
      }
      if (existingDraft) await checkpoint({ state: "approving", setup: { ...saved.setup, draftId: config.draft.draftId,
        environmentId: config.draft.environmentId, draftRevision: existingDraft.revision } });
    }
    if (!saved.setup.draftId) {
      if (saved.setup.draftDispatched) throw new CloudEnvironmentError("setup_uncertain");
      await checkpoint({ setup: { ...saved.setup, draftDispatched: true } });
      const draft = await backend.draft(configId).catch(async error => {
        if (error instanceof CloudEnvironmentMutationRefused) saved = await releaseRefusedDispatch(saved, "draftDispatched");
        throw error;
      });
      await checkpoint({ state: "approving", setup: { ...saved.setup, ...draft } }, true); guard();
    }
    const draftId = saved.setup.draftId!;
    const approvalKey = () => saved.setup.approvalAttempt ? digest(JSON.stringify([saved.setup.intent, saved.setup.approvalAttempt])) : saved.setup.intent;
    const begin = async (sent: NonNullable<CloudEnvironmentBinding["setup"]["approval"]>) => {
      const operationId = await backend!.begin(configId, draftId, sent.draftRevision, approvalKey());
      await checkpoint({ setup: { ...saved.setup, operationId, approval: { ...sent, operationId, succeeded: false } } }, true); guard();
    };
    // While the ready version can stay in use, a request for an earlier script that
    // went unanswered (its reply is lost, or another preparation still waits
    // for it) is sent again under its own key before the draft changes. The
    // provider names the operation it already runs, and that one is waited for.
    if (runningForAnother(config) && unanswered()) await begin(unanswered()!);
    if (!saved.setup.operationId) {
      const revision = await backend.configureDraft(configId, draftId, derived.installScript); guard();
      // A lost reply finds its unanswered request and reuses the key. Another
      // script, draft or revision is another request, and so is one that an
      // older release sent: its key can already name an earlier script.
      const sent = saved.setup.approval;
      const same = sent !== undefined && sent.operationId === undefined
        && sent.scriptHash === scriptHash && sent.draftId === draftId && sent.draftRevision === revision;
      await checkpoint({ template: pendingTemplate(), setup: { ...saved.setup, draftRevision: revision, scriptHash, leftOut: leftOut() ? saved.setup.leftOut : undefined,
        ...(same ? {} : { provenScriptHash: provenScriptHash(saved.setup), intent: nextIntent("approve", draftId, revision, scriptHash), approval: { scriptHash, draftId, draftRevision: revision, succeeded: false } }) } });
      await begin(saved.setup.approval!);
    }
    operationRead = true;
    if (await backend.operation(saved.setup.operationId!, saved.setup.environmentId!)) {
      try {
        await backend.complete(configId, draftId, saved.setup.operationId!);
      } catch (error) {
        guard();
        // The provider can refuse completion after promoting the revision.
        const approved = await backend.detail(configId).catch(() => null);
        // An operation for an earlier script proves nothing about this one, and
        // without its draft no operation can be completed. Drop the receipt;
        // the next attempt begins an approval that can finish.
        if (obsoleteOperation()) {
          if (approved?.ready) await recordRun(approved);
          await checkpoint({ setup: { ...saved.setup, operationId: undefined } }); throw error;
        }
        if (approved && !(approved.ready && approved.installScript === derived.installScript)
          && error instanceof CloudEnvironmentError && error.code === "environment_missing") { await forgetDraft(); throw error; }
        if (!approved?.ready || approved.installScript !== derived.installScript
          || !await matches(approved).catch(() => false)) throw error;
        await recordApproval();
        return await ready(approved);
      }
      guard();
      const approved = await backend.detail(configId);
      if (approved.ready && await matches(approved)) {
        await recordRun(approved);
        if (approved.installScript !== derived.installScript || obsoleteOperation()) await checkpoint({ setup: { ...saved.setup, operationId: undefined } });
        const result = await consider(approved); if (result) return result;
      }
    }
    if (expired()) throw lapsed();
    await checkpoint({ state: "approving", retryAt: now() + 2000 });
    return { state: "pending", retryAt: saved.retryAt, reason: "Cloud environment approval is pending" };
  } catch (error) {
    const safe = error instanceof CloudEnvironmentError ? error : new CloudEnvironmentError("catalog_incomplete");
    if (input.signal.aborted) throw safe;
    if (safe.code === "preparation_superseded") {
      // A peer preparing this same account can win a checkpoint. Revalidate
      // authority: a storage race waits; a changed manual choice still refuses.
      guard();
      return { state: "pending", retryAt: now() + 2000, reason: "Cloud environment preparation is being reconciled" };
    }
    guard();
    // A failure before the provider could be read says nothing about a repair, so
    // it never spends the last try of one. The approval waits until the ready
    // version is published again, and reading has tries of its own.
    const script = saved.template?.installScript, cause = saved.code ?? safe.code;
    const waits = !keepReady && approving() && !unproven(saved.setup) && saved.retries >= 2 && script !== undefined
      && (saved.state === "approving" || !saved.setup.leftOut);
    // Publication closed the window, so what fails on a ready row is a first try.
    const retries = waits || saved.state === "ready" ? 1 : Math.min(3, saved.retries + 1);
    let leftOut = saved.setup.leftOut;
    if (waits) leftOut ??= { script, postponed: { resumeAt: now(), cause: `${ENVIRONMENT_REASONS[cause]}, ${cause}` } };
    // A failure is recorded for its own script, while that one is still due.
    else if (approving() && superseded?.() === false) leftOut = leftOutAfter(saved, safe, retries, now());
    saved = { ...saved, setup: { ...saved.setup, leftOut } };
    // The provider's terminal FAILED state retires an operation. So does any
    // failure of one whose script is no longer due, because the declarations
    // changed or the root setup is approved alone next. Every other observation
    // or uncertain reply keeps the same resumable receipt.
    const terminal = safe.terminalOperationId !== undefined && safe.terminalOperationId === saved.setup.operationId;
    const retired = terminal || operationRead && approving() && superseded?.() === true;
    const setup = { ...saved.setup, ...(retired ? { operationId: undefined, approvalAttempt: (saved.setup.approvalAttempt ?? 0) + 1 } : {}),
      ...(terminal ? { failedOperationId: safe.terminalOperationId } : {}) };
    await checkpoint({ setup, state: "unavailable", code: safe.code, retries,
      ...(safe.code === "setup_script_unavailable" ? { setupReason: safe.detail }
        : safe.code !== "setup_pin_missing" && safe.code !== "setup_script_missing" ? { setupReason: undefined } : {}),
      ...(safe.code === "setup_script_missing" && !saved.setupReason ? { setupReason: setupText(`Operator draft installScript preserved. Required setup: ${setupSteps.join("; ")}`) } : {}),
      retryAt: now() + (retries >= 3 || safe.code === "setup_deadline_exceeded" || safe.code === "setup_unverified" ? 15 * 60_000 : 2000 * 2 ** (retries - 1)) });
    // What an approval was to add never takes away a version that is still ready.
    // One this visit saw but could not read back is looked for again before any
    // cooldown. The background worker retries only inside an open window, so a
    // window that is over is replaced by one for this reading, whose first try
    // this was. The next visit that reads the version publishes it; a visit that
    // cannot read it at all spends that window and ends in the cooldown.
    const kept = approving() ? await keepReady?.().catch(async () => {
      if (keepable) await checkpoint({ retryAt: Math.min(saved.retryAt, now() + 2000),
        ...(saved.retries >= 3 || saved.deadlineAt <= now() ? { retries: 1, deadlineAt: now() + 10 * 60_000 } : {}) });
      return null;
    }) : null;
    guard();
    return kept ?? { state: "unavailable", reason: setupReasonOf(saved) ?? `${safe.message}${unreadableDetail(saved)}` };
  } finally { backend?.close(); }
}
