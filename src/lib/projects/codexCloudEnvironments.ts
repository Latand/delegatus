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
import { carriesRequiredSetup, deriveRepositorySetup, generatedRepositorySetup, hasUnread, missingExtras, readGeneratedSetup, readRepositorySetup, type RepositorySetupFiles } from "./cloudEnvironmentSetup";

export type CloudEnvironmentDependencies = HostedCloudDependencies & {
  repositorySetup?: (repository: string, ref: string, guard: () => void) => Promise<RepositorySetupFiles>;
};

const id = z.string().regex(/^[A-Za-z0-9_~-]{1,200}$/);
const instant = z.number().finite().nonnegative();
const receiptSchema = z.object({ intent: id, configId: id.optional(), draftId: id.optional(), environmentId: id.optional(), operationId: id.optional(),
  scriptHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  /** The full script whose approval failed; its additional steps stay out until the script changes. */
  failedScriptHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  approvalAttempt: z.number().int().nonnegative().optional(), failedOperationId: id.optional(),
  draftRevision: z.number().int().nonnegative().optional(), configurationRevision: z.number().int().nonnegative().optional(),
  createDispatched: z.boolean().optional(), draftDispatched: z.boolean().optional() }).strict();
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
  try {
    return await store.mutate(async (rows, persist) => {
      const current = rows.find(row => row.key === dispatched.key);
      if (!current || current.principal !== dispatched.principal || !isDeepStrictEqual(current.setup, dispatched.setup)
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
function projection(binding: CloudEnvironmentBinding): CloudEnvironmentProjection {
  const choice = cloudEnvironmentSelection(binding.project, binding.accountId);
  const stale = binding.kind === "automatic" && binding.selection !== JSON.stringify(choice);
  return { project: canonicalProject(binding.project), accountId: binding.accountId, kind: binding.kind, repository: binding.repository, ref: binding.ref,
    environmentId: stale ? choice.environmentId || null : binding.environmentId, revision: binding.revision, accountVersion: binding.accountVersion,
    state: stale ? "discovering" : binding.state, code: stale ? null : binding.code, validatedAt: stale ? null : binding.validatedAt,
    retryAt: binding.retryAt, deadlineAt: binding.deadlineAt, retries: binding.retries,
    source: choice.source, overrideRevision: choice.revision, reason: stale ? null : setupReasonOf(binding) ?? (binding.code ? ENVIRONMENT_REASONS[binding.code] : null) };
}
/** Indexed project page. Reads neither initialize storage nor contact Cloud. */
export function readCloudEnvironmentBindings(project: string, options: { accountId?: string; after?: string; limit?: number } = {}) {
  const p = prefix(project); const account = options.accountId;
  if (account !== undefined && !id.safeParse(account).success) throw new Error("invalid Cloud account");
  const start = account ? `${p}${account}!` : p;
  const limit = Math.max(1, Math.min(100, options.limit ?? 50));
  if (options.after && !options.after.startsWith(start)) throw new Error("invalid Cloud binding cursor");
  const store = readStore();
  try {
    const rows = projectRows(store, project, account, options.after, limit + 1);
    return { bindings: rows.slice(0, limit).map(({ binding }) => projection(binding)), nextCursor: rows.length > limit ? rows[limit - 1]!.cursor : null };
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
/** The route derives actor and authority. A manual write never edits an automatic row. */
export async function setCloudEnvironmentOverride(input: { project: string; accountId: string; environmentId: string | null; expectedRevision: number; actor: string; assertCurrent: () => void }) {
  if (!id.safeParse(input.accountId).success || input.environmentId !== null && !configurationId(input.environmentId)
    || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) throw new Error("invalid Cloud environment override");
  const old = read(key(input.project, input.accountId, "", "", "override"));
  if ((old?.revision ?? 0) !== input.expectedRevision) return { ok: false as const, conflict: true, binding: old ? projection(old) : null };
  const value = { ...(old ?? initial(input.project, input.accountId, "", "", "override", Date.now())),
    environmentId: input.environmentId, state: "discovering" as const, validatedAt: null, code: null, retryAt: 0,
    deadlineAt: Date.now() + 10 * 60_000, retries: 0, actor: input.actor };
  try { return { ok: true as const, binding: projection(await update(value, input.expectedRevision, input.assertCurrent)) }; }
  catch (error) {
    if (error instanceof CloudEnvironmentError && error.code === "preparation_superseded") return { ok: false as const, conflict: true, binding: readCloudEnvironmentBindings(input.project, { accountId: input.accountId }).bindings.find(r => r.kind === "override") ?? null };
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

/** A slice advances persisted setup checkpoints; pending work is scheduled by
 * the controller. No network request owns a shared storage lease. */
export async function prepareCloudEnvironment(input: PrepareCloudEnvironmentInput, dependencies?: CloudEnvironmentDependencies): Promise<CloudEnvironmentPreparation> {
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
  if (saved.selection !== selection || saved.accountVersion !== accountVersion) saved = { ...saved, state: "discovering", code: null,
    retryAt: 0, validatedAt: null, selection, accountVersion, deadlineAt: now() + 10 * 60_000, retries: 0 };
  if (saved.state === "unavailable" && now() >= saved.retryAt && (saved.deadlineAt <= now() || saved.retries >= 3)) {
    // A durable cooldown permits another bounded reconciliation window.
    // Keep every remote-effect receipt and creation intent across windows.
    saved = { ...saved, state: "discovering", code: null, retries: 0, deadlineAt: now() + 10 * 60_000 };
  }
  const checkpoint = async (patch: Partial<CloudEnvironmentBinding>, receiptOnly = false) => {
    // A late response still records custody, but cannot publish readiness.
    saved = await update({ ...saved, ...patch }, saved.revision, receiptOnly ? () => {} : guard);
  };
  const retireAutomatic = async (code: NonNullable<CloudEnvironmentBinding["code"]>) => {
    const retiredKey = `retired!${digest(JSON.stringify([saved.key, saved.principal, saved.setup]))}`;
    if (!read(retiredKey)) await update({ ...saved, key: retiredKey, state: "unavailable", code }, 0, guard);
    await checkpoint({ environmentId: null, setup: { intent: digest(JSON.stringify([saved.setup.intent, saved.revision, code])) }, state: "discovering",
      template: undefined, code: null, validatedAt: null, retryAt: 0, deadlineAt: now() + 10 * 60_000, retries: 0 });
  };
  if (saved.state === "unavailable" && now() < saved.retryAt) return { state: "unavailable", reason: setupReasonOf(saved) ?? `Codex Cloud: ${ENVIRONMENT_REASONS[saved.code ?? "configuration_invalid"]} (${saved.code})` };
  if (saved.retryAt > now() && saved.state !== "ready") return { state: "pending", retryAt: saved.retryAt, reason: "Cloud environment approval is pending" };
  let backend: Awaited<ReturnType<typeof openCloudEnvironmentBackend>> | undefined;
  let setupSteps: string[] = [];
  let keepReady: ((failedScriptHash: string) => Promise<CloudEnvironmentPreparation | null>) | undefined;
  const expired = () => saved.state !== "ready" && (saved.deadlineAt <= now() || saved.retries >= 3);
  // Only a completed approval records the configuration's revision.
  const approving = () => !choice.environmentId && saved.setup.scriptHash !== undefined && saved.setup.configurationRevision === undefined;
  try {
    // The repair of an existing environment may have ended while nobody looked:
    // its operation is read once more before it counts as late.
    const startedRepair = approving() && saved.setup.operationId && !saved.setup.createDispatched;
    if (expired() && !startedRepair) throw new CloudEnvironmentError("setup_deadline_exceeded");
    let files: RepositorySetupFiles;
    try { files = await (dependencies?.repositorySetup ?? readRepositorySetup)(repository, ref, guard); }
    catch { guard(); throw new CloudEnvironmentError("repository_setup_unavailable"); }
    guard();
    // The script this row last put in place, or is putting in place, stands in
    // for a declaration that could not be read.
    let derived = deriveRepositorySetup(files, saved.template?.installScript);
    let fullHash = digest(derived.installScript);
    // Once the full script failed its approval, the root setup alone is the
    // script to put in place; `extras` still names what it goes without.
    const adopt = (next: typeof derived) => {
      fullHash = digest(next.installScript); setupSteps = next.steps;
      derived = saved.setup.failedScriptHash === fullHash && next.rootSetup ? { ...next, installScript: next.rootSetup } : next;
    };
    // Nothing to set up is no verdict while a declaration is unread.
    const determined = () => { if (derived.undetermined) throw new CloudEnvironmentError("repository_setup_unavailable"); };
    setupSteps = derived.steps;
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
    const ready = async (config: EnvironmentConfiguration, failed = saved.setup.failedScriptHash): Promise<CloudEnvironmentPreparation> => {
      guard();
      // The failure stands while the repository asks for that script, or while
      // a declaration nobody could read leaves open whether it still does.
      const failedScriptHash = !choice.environmentId && (hasUnread(files) || failed === fullHash && digest(config.installScript ?? "") !== fullHash) ? failed : undefined;
      const missing = missingExtras(readGeneratedSetup(config.installScript)?.setup, derived);
      const notes = [...missing.length ? [`${choice.environmentId ? "Recommended setup missing from the selected environment" : "Additional setup left out after its approval failed"}: ${missing.join("; ")}`] : [],
        ...derived.skipped.length ? [`Skipped setup: ${derived.skipped.join("; ")}`] : []].map(note => setupText(note, 900));
      await checkpoint({ environmentId: config.id, state: "ready", setupReason: notes.join("; ") || undefined, code: null, validatedAt: now(), retryAt: now() + 24 * 60 * 60_000,
        template: templateSchema.parse({ ...(config.installScript ? { installScript: config.installScript } : {}), ...(config.startSkill ? { startSkill: config.startSkill } : {}),
          ...(config.networkPolicy ? { networkPolicy: config.networkPolicy } : {}) }),
        // The receipt of a failed approval belongs to no later one.
        setup: { ...(failedScriptHash ? { intent: saved.setup.intent } : saved.setup), configId: config.id, configurationRevision: config.revision,
          scriptHash: digest(config.installScript ?? ""), failedScriptHash } });
      return { state: "ready", environmentId: config.id, selection, revision: saved.revision, principal: saved.principal! };
    };
    // The script under approval is the one in place from here on, so a read
    // that fails before the approval ends cannot change it.
    const pendingTemplate = () => ({ ...saved.template, installScript: derived.installScript });
    /** Whether the version the provider runs now is ready with everything required of it. */
    const carriesRequired = (config: EnvironmentConfiguration) => {
      const inPlace = readGeneratedSetup(config.installScript);
      return config.ready && inPlace !== null && carriesRequiredSetup(inPlace.setup, derived);
    };
    keepReady = async failedScriptHash => {
      const config = saved.setup.configId ? await backend!.detail(saved.setup.configId) : null;
      return config && carriesRequired(config) && await matches(config) ? ready(config, failedScriptHash) : null;
    };
    const consider = async (config: EnvironmentConfiguration): Promise<CloudEnvironmentPreparation | null> => {
      guard();
      // During an approval the script under approval speaks for an unread
      // declaration; after it, the script the provider runs now does.
      const inPlaceScripts = [config.installScript, saved.template?.installScript];
      adopt(deriveRepositorySetup(files, ...approving() ? inPlaceScripts.reverse() : inPlaceScripts));
      determined();
      // An operator's selection needs the root setup; the rest is a recommendation.
      // After a failed approval the same is enough for an automatic environment,
      // until a readable snapshot asks for another script.
      const failed = saved.setup.failedScriptHash;
      if ((choice.environmentId || failed && (failed === fullHash || hasUnread(files))) && carriesRequired(config)) return ready(config);
      if (config.installScript !== derived.installScript) {
        if (config.installScript?.trim() && !generatedRepositorySetup(config.installScript)) {
          await checkpoint({ setupReason: setupText(`Operator installScript preserved. Required setup: ${derived.steps.join("; ")}`) });
          throw new CloudEnvironmentError("setup_script_missing");
        }
        if (choice.environmentId) {
          await checkpoint({ setupReason: setupText(`Selected environment requires setup: ${derived.steps.join("; ")}`) });
          throw new CloudEnvironmentError("setup_script_missing");
        }
        // A ready version's completed receipt cannot approve the new setup.
        if (config.ready && (saved.state === "ready" || !saved.setup.operationId && saved.setup.scriptHash !== digest(derived.installScript))) {
          await checkpoint({ environmentId: config.id, state: "approving", validatedAt: null, retryAt: 0,
            deadlineAt: now() + 10 * 60_000, retries: 0, code: null, template: pendingTemplate(),
            setup: { intent: digest(JSON.stringify([saved.setup.intent, config.id, config.revision, derived.installScript])), configId: config.id,
              scriptHash: digest(derived.installScript), failedScriptHash: failed === fullHash ? failed : undefined } });
        }
        return null;
      }
      return config.ready ? ready(config) : null;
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
    const catalog = await backend.catalog(); guard();
    for (const entry of catalog) {
      const repos = Array.isArray(entry.repositories) ? entry.repositories : [];
      if (repos.length !== 1) continue;
      const repo = repos[0] as Record<string, unknown>;
      if (typeof repo.ref !== "string" || repo.ref.replace(/^refs\/heads\//, "") !== ref) continue;
      const config = await backend.detail(String(entry.id));
      if (!await matches(config)) continue;
      const result = await consider(config); if (result) return result;
      if (!saved.setup.configId && saved.setup.createDispatched && entry.name === `delegatus-${saved.setup.intent}`) {
        await checkpoint({ setup: { ...saved.setup, configId: config.id }, environmentId: config.id }, true); guard();
      }
      if (!saved.setup.configId && entry.is_owner === true && config.private) {
        const imported = await readCloudRunSetup(config.id, saved.setup.intent); guard();
        if (imported) await checkpoint({ setup: imported, environmentId: config.id });
      }
    }
    if (!saved.setup.configId) {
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
      adopt(deriveRepositorySetup(files, saved.template?.installScript, template?.installScript));
      determined();
      await checkpoint({ state: "creating", template: pendingTemplate(), setup: { ...saved.setup, createDispatched: true, scriptHash: digest(derived.installScript) } });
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
    if (!saved.setup.draftId && config.draft) {
      const existingDraft = await backend.inspectDraft(configId, config.draft.draftId, config.draft.environmentId);
      if (existingDraft.installScript.trim() && !generatedRepositorySetup(existingDraft.installScript)) {
        await checkpoint({ setupReason: setupText(`Operator draft installScript preserved. Required setup: ${derived.steps.join("; ")}`) });
        throw new CloudEnvironmentError("setup_script_missing");
      }
      await checkpoint({ state: "approving", setup: { ...saved.setup, draftId: config.draft.draftId,
        environmentId: config.draft.environmentId, draftRevision: existingDraft.revision } });
    }
    if (!saved.setup.draftId) {
      if (saved.setup.draftDispatched && config.draft) {
        await checkpoint({ state: "approving", setup: { ...saved.setup, ...config.draft } });
      }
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
    if (!saved.setup.operationId) {
      const revision = await backend.configureDraft(configId, draftId, derived.installScript); guard();
      await checkpoint({ template: pendingTemplate(), setup: { ...saved.setup, draftRevision: revision, scriptHash: digest(derived.installScript),
        failedScriptHash: saved.setup.failedScriptHash === fullHash ? fullHash : undefined } });
      const approvalKey = saved.setup.approvalAttempt ? digest(JSON.stringify([saved.setup.intent, saved.setup.approvalAttempt])) : saved.setup.intent;
      const operationId = await backend.begin(configId, draftId, revision, approvalKey);
      await checkpoint({ setup: { ...saved.setup, operationId } }, true); guard();
    }
    if (await backend.operation(saved.setup.operationId!, saved.setup.environmentId!)) {
      try {
        await backend.complete(configId, draftId, saved.setup.operationId!);
      } catch (error) {
        guard();
        // The provider can refuse completion after promoting the revision.
        const approved = await backend.detail(configId).catch(() => null);
        if (!approved?.ready || approved.installScript !== derived.installScript
          || !await matches(approved).catch(() => false)) throw error;
        return await ready(approved);
      }
      guard();
      const approved = await backend.detail(configId);
      if (approved.ready && await matches(approved)) {
        if (approved.installScript !== derived.installScript) await checkpoint({ setup: { ...saved.setup, operationId: undefined } });
        const result = await consider(approved); if (result) return result;
      }
    }
    if (expired()) throw new CloudEnvironmentError("setup_deadline_exceeded");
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
    const retries = Math.min(3, saved.retries + 1);
    // Only the provider's terminal FAILED state retires an operation. Runtime
    // observations and uncertain replies keep the same resumable receipt.
    // These end an approval's chances; the script it was for is not approved
    // again. A missing account prerequisite or a failed read says nothing about it.
    const underApproval = keepReady && approving() ? saved.setup.failedScriptHash ?? saved.setup.scriptHash : undefined;
    const failedScriptHash = ["approval_failed", "setup_deadline_exceeded", "setup_script_missing"].includes(safe.code) ? underApproval : undefined;
    const setup = { ...saved.setup, ...(failedScriptHash ? { failedScriptHash } : {}),
      ...(safe.terminalOperationId && safe.terminalOperationId === saved.setup.operationId
        ? { operationId: undefined, failedOperationId: safe.terminalOperationId, approvalAttempt: (saved.setup.approvalAttempt ?? 0) + 1 } : {}) };
    await checkpoint({ setup, state: "unavailable", code: safe.code, retries,
      ...(safe.code !== "setup_pin_missing" && safe.code !== "setup_script_missing" ? { setupReason: undefined } : {}),
      ...(safe.code === "setup_script_missing" && !saved.setupReason ? { setupReason: setupText(`Operator draft installScript preserved. Required setup: ${setupSteps.join("; ")}`) } : {}),
      retryAt: now() + (retries >= 3 || safe.code === "setup_deadline_exceeded" ? 15 * 60_000 : 2000 * 2 ** (retries - 1)) });
    // What the approval was to add never takes away a version that is still
    // ready. An effect nobody can confirm gets the window's three tries first.
    const abandoned = failedScriptHash ?? (safe.code === "setup_uncertain" && retries >= 3 ? underApproval : undefined);
    const kept = abandoned ? await keepReady!(abandoned).catch(() => null) : null;
    guard();
    return kept ?? { state: "unavailable", reason: setupReasonOf(saved) ?? safe.message };
  } finally { backend?.close(); }
}
