import { readStateImport } from "@/lib/state/sqliteStateStore";
import { stateLockAttempt, stateLockDeferral } from "@/lib/state/lockWait";
import { matchesShortId } from "@/lib/shortIds";
import fs from "node:fs";
import { createHash } from "node:crypto";

import { statePath } from "@/lib/configDir";
import { acceptsEffort, EFFORT_AFTER_PERSISTENT, effortScale, PERSISTENT_EFFORT } from "@/lib/agent/efforts";
import { validAgentMemoryMax } from "@/lib/runtime/agentMemoryConfig";
import { normalizeClaudeLaunchModel, validateLaunchModel } from "@/lib/agent/models";

import {
  appendRoleMappingAudit,
  changedMappingRows,
  RoleAuditError,
  type RoleMappingAuditRow,
  type RoleWriter,
  rowsMovedOntoAntigravity,
  UNATTRIBUTED_ROLE_WRITER,
} from "./audit";
import { ROLE_DEFAULTS } from "./defaults";
import { ProjectRoleRowsError, projectRoleRows, writeProjectRoleRows, type ProjectRoleRow, type ProjectRoleRows } from "./projectRows";
import { ROLE_VARIANT_DEFAULTS, shippedVariantConfig } from "./paramConfig";
import { smallStore } from "@/lib/state/smallStore";
import { mappingRowRefusal } from "./sizing";
import { canonicalProject } from "@/lib/projects/aliases";
import { ROLE_IDS, ROLE_VARIANT_IDS, SCHEMA_2_VARIANT_IDS, SCHEMA_3_VARIANT_IDS, type RegistryRoleDefinitions, type RoleConfig, type RoleDefinition, type RoleId, type RoleMappingReset, type RoleMappingRetirementRecord, type RoleOverride, type RoleOverridesFile, type RoleRegistryHealth, type RoleRegistrySnapshot, type RoleVariantId, type VariantRoleId } from "./types";

/** The newest schema this build reads and writes. A file is written at the
    lowest schema that holds its rows (see RoleOverridesFile). */
export const ROLE_OVERRIDES_SCHEMA_VERSION = 6;
const ROLE_REGISTRY_REVISION_VERSION = 1;
const READABLE_SCHEMA_VERSIONS: readonly unknown[] = [1, 2, 3, 4, 5, 6];

/** Shipped runtime of each builder variant; a saved variant mapping merges over it. */
export const BUILDER_VARIANT_DEFAULTS = ROLE_VARIANT_DEFAULTS.builder;

export { MAX_SCAFFOLD_LENGTH } from "./limits";
import { MAX_SCAFFOLD_LENGTH } from "./limits";

export class RoleStoreError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "RoleStoreError";
  }
}

export const roleOverridesFile = () => statePath("role-presets.json");
const overridesFile = roleOverridesFile;

function isRoleId(value: unknown): value is RoleId {
  return typeof value === "string" && (ROLE_IDS as readonly string[]).includes(value);
}

function isPartialConfig(value: unknown): value is Partial<RoleConfig> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  if (Object.keys(value).some((key) => key !== "engine" && key !== "model" && key !== "effort" && key !== "serviceTier" && key !== "agentMemoryMaxBytes")) return false;
  if (!validAgentMemoryMax((value as Partial<RoleConfig>).agentMemoryMaxBytes)) return false;
  const { engine, model, effort, serviceTier } = value as Partial<RoleConfig>;
  if (engine !== undefined && engine !== "claude" && engine !== "codex" && engine !== "antigravity") return false;
  if (model !== undefined && (typeof model !== "string" || model.length > 128)) return false;
  if (effort !== undefined && (typeof effort !== "string" || effort.length > 32)) return false;
  if (serviceTier !== undefined && (typeof serviceTier !== "string" || !/^[a-z][a-z0-9_-]{0,31}$/.test(serviceTier))) return false;
  return true;
}

function hasVariants(id: string): id is VariantRoleId {
  return Object.hasOwn(ROLE_VARIANT_IDS, id);
}

function isVariantOf(id: string, value: string): value is RoleVariantId {
  return hasVariants(id) && (ROLE_VARIANT_IDS[id] as readonly string[]).includes(value);
}

function isAnyVariantId(value: string): boolean {
  return Object.values(ROLE_VARIANT_IDS).some((ids) => (ids as readonly string[]).includes(value));
}

function isOverride(value: unknown): value is RoleOverride {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  if (Object.keys(value).some((key) => key !== "config" && key !== "promptScaffold" && key !== "variants")) return false;
  const override = value as RoleOverride;
  if (override.promptScaffold !== undefined && (typeof override.promptScaffold !== "string" || override.promptScaffold.length > MAX_SCAFFOLD_LENGTH)) return false;
  if (override.config !== undefined && !isPartialConfig(override.config)) return false;
  if (override.variants !== undefined) {
    if (!override.variants || typeof override.variants !== "object" || Array.isArray(override.variants)) return false;
    for (const [key, variant] of Object.entries(override.variants)) {
      if (!isAnyVariantId(key) || !isPartialConfig(variant)) return false;
    }
  }
  return true;
}

function isCompatibleConfig(id: string, config: RoleConfig): boolean {
  if (config.model.length > 128 || /[\u0000-\u001f\u007f]/.test(config.model)) return false;
  if (config.engine === "claude" && !normalizeClaudeLaunchModel(config.model)) return false;
  if (config.engine === "codex" && !config.model.startsWith("gpt-")) return false;
  if (config.engine === "antigravity" && "error" in validateLaunchModel("antigravity", config.model)) return false;
  if (config.serviceTier && config.engine !== "codex") return false;
  if (!acceptsEffort(config.engine, config.model, config.effort)) {
    const scale = effortScale(config.engine, config.model)!;
    throw new RoleStoreError(`invalid role override: ${id}; effort for ${config.engine}/${config.model} must be one of: ${scale.join(", ")}`);
  }
  return true;
}

function isCompatibleOverride(id: RoleId, override: RoleOverride): boolean {
  const defaults = ROLE_DEFAULTS.find((role) => role.id === id)!;
  if (!isCompatibleConfig(id, { ...defaults.config, ...override.config })) return false;
  if (override.variants === undefined) return true;
  /* Variants belong to the parameter combinations of the builder and the
     reviewer; no other role has them, and each role only its own. */
  if (!hasVariants(id)) return false;
  return Object.entries(override.variants).every(([key, variant]) =>
    isVariantOf(id, key) && isCompatibleConfig(`${id}.${key}`, { ...shippedVariantConfig(id, key)!, ...variant }));
}

/* The retirement journal is advisory: a malformed entry is dropped on read
   rather than taking the whole registry down (§5). */
function readRetirements(value: unknown): Record<string, RoleMappingRetirementRecord> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Record<string, RoleMappingRetirementRecord> = {};
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const record = raw as { at?: unknown; reset?: unknown };
    if (typeof record.at !== "string") continue;
    const reset = record.reset as { row?: unknown; from?: unknown } | undefined;
    out[id] = reset && typeof reset === "object" && typeof reset.row === "string" && isFullConfig(reset.from)
      ? { at: record.at, reset: { row: reset.row, from: { engine: reset.from.engine, model: reset.from.model, effort: reset.from.effort } } }
      : { at: record.at };
  }
  return out;
}

function parseRoleOverrides(raw: Partial<RoleOverridesFile>): RoleOverridesFile {
  if (!READABLE_SCHEMA_VERSIONS.includes(raw.schemaVersion)) {
    throw new RoleStoreError(`unsupported role override schema: ${String(raw.schemaVersion)}`);
  }
  if (!raw.overrides || typeof raw.overrides !== "object" || Array.isArray(raw.overrides)) {
    throw new RoleStoreError("role override registry must contain an overrides object");
  }
  const overrides: Partial<Record<RoleId, RoleOverride>> = {};
  for (const [id, override] of Object.entries(raw.overrides)) {
    if (!isRoleId(id) || !isOverride(override) || !isCompatibleOverride(id, override)) throw new RoleStoreError(`invalid role override: ${id}`);
    overrides[id] = override;
  }
  const retirements = readRetirements(raw.retirements);
  return { schemaVersion: schemaVersionFor(overrides), overrides, ...(retirements ? { retirements } : {}) };
}

/* A row in persistent mode is stored with an ordinary effort, and its key is
   listed beside the rows. A release that predates the mode refuses the whole
   table over an effort it does not know; it skips the list, runs the row at
   that effort and drops the list with its next write. */
type StoredOverrides = RoleOverridesFile & { persistent?: string[] };
function withRowEfforts(overrides: RoleOverridesFile["overrides"], effort: (row: string, held: string | undefined) => string | undefined): RoleOverridesFile["overrides"] {
  const config = <C extends Partial<RoleConfig> | undefined>(row: string, value: C): C => {
    const next = effort(row, value?.effort);
    return next === value?.effort ? value : { ...value, effort: next } as C;
  };
  return Object.fromEntries(Object.entries(overrides).map(([id, row]) => [id, row && {
    ...row,
    ...(row.config ? { config: config(id, row.config) } : {}),
    ...(row.variants ? { variants: Object.fromEntries(Object.entries(row.variants).map(([key, value]) => [key, config(`${id}:${key}`, value)])) } : {}),
  }]));
}
function storedOverrides(file: RoleOverridesFile): StoredOverrides {
  const persistent: string[] = [];
  const overrides = withRowEfforts(file.overrides, (row, held) => {
    if (held !== PERSISTENT_EFFORT) return held;
    persistent.push(row);
    return EFFORT_AFTER_PERSISTENT;
  });
  return persistent.length ? { ...file, overrides, persistent } : file;
}
function parseStoredOverrides(raw: Partial<StoredOverrides>): RoleOverridesFile {
  const file = parseRoleOverrides(raw);
  const persistent = Array.isArray(raw.persistent) ? raw.persistent : [];
  return persistent.length ? parseRoleOverrides({ ...file, overrides: withRowEfforts(file.overrides, (row, held) =>
    held === EFFORT_AFTER_PERSISTENT && persistent.includes(row) ? PERSISTENT_EFFORT : held) }) : file;
}

const emptyRoleOverrides = (): RoleOverridesFile => ({ schemaVersion: 1, overrides: {} });
export const rolePresetStore = smallStore<RoleOverridesFile>({
  collection: "role_presets", empty: emptyRoleOverrides, parse: raw => parseStoredOverrides(raw as Partial<StoredOverrides>),
  toRows: document => { const file = storedOverrides(document); return [
    { key: "meta", value: { schemaVersion: file.schemaVersion } },
    ...Object.entries(file.overrides).map(([key, value]) => ({ key: `role:${key}`, value })),
    ...Object.entries(file.retirements ?? {}).map(([key, value]) => ({ key: `retirement:${key}`, value })),
    ...(file.persistent ? [{ key: "persistent", value: file.persistent }] : []),
  ]; },
  fromRows: rows => parseStoredOverrides({
    schemaVersion: (rows.find(row => row.key === "meta")?.value as { schemaVersion: RoleOverridesFile["schemaVersion"] } | undefined)?.schemaVersion ?? 1,
    overrides: Object.fromEntries(rows.filter(row => row.key.startsWith("role:")).map(row => [row.key.slice(5), row.value])),
    ...(rows.some(row => row.key.startsWith("retirement:")) ? { retirements: Object.fromEntries(rows.filter(row => row.key.startsWith("retirement:")).map(row => [row.key.slice(11), row.value])) } : {}),
    persistent: rows.find(row => row.key === "persistent")?.value as string[] | undefined,
  } as StoredOverrides),
  toFile: storedOverrides,
  error: (message, cause) => new RoleStoreError(message, { cause }),
  readLegacy: file => {
    let raw: Partial<RoleOverridesFile>;
    try { raw = JSON.parse(fs.readFileSync(file, "utf8")); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyRoleOverrides();
      throw new RoleStoreError("role override registry contains malformed JSON", { cause: error });
    }
    return parseStoredOverrides(raw);
  },
});

// One synchronous transaction draft. Nested registry helpers see their own
// changes; a refusal (including the audit callback) discards the entire draft.
let roleDraft: { path: string; file: RoleOverridesFile; changed: boolean } | null = null;

export function loadRoleOverrides(): RoleOverridesFile {
  if (roleDraft && roleDraft.path !== overridesFile()) throw new RoleStoreError("role state directory changed during a transaction");
  return roleDraft ? structuredClone(roleDraft.file) : rolePresetStore.readExisting(overridesFile());
}

/** The import tombstone alone does not mean an install saved a mapping. */
export function hasRoleOverrides(): boolean {
  const file = overridesFile();
  const imported = stateLockAttempt("roles.presence", () => readStateImport(statePath("state.sqlite"), "role_presets"));
  if (imported) return Boolean(imported.sourceSha256) || rolePresetStore.readRow(file, "meta") !== null;
  return fs.existsSync(file);
}

function schemaVersionFor(overrides: Partial<Record<RoleId, RoleOverride>>): 1 | 2 | 3 | 4 | 5 | 6 {
  if (Object.values(overrides).some(row => row?.config?.agentMemoryMaxBytes !== undefined || Object.values(row?.variants ?? {}).some(config => config?.agentMemoryMaxBytes !== undefined))) return 6;
  if (Object.values(overrides).some(row => row?.config?.serviceTier || Object.values(row?.variants ?? {}).some(config => config?.serviceTier))) return 5;
  const variantKeys = Object.values(overrides).flatMap((override) => override?.variants ? Object.keys(override.variants) : []);
  const anyVariants = Object.values(overrides).some((override) => override?.variants !== undefined);
  if (!anyVariants) return 1;
  /* A fix row (frontend-fixes, docs-fixes) is schema 4, for the same reason. */
  if (variantKeys.some((key) => !SCHEMA_3_VARIANT_IDS.includes(key))) return 4;
  /* A newer variant, or any variant on a role other than the builder, is
     schema 3, so an older build refuses the file instead of misreading it. */
  const reviewerVariants = overrides.reviewer?.variants !== undefined;
  return reviewerVariants || variantKeys.some((key) => !SCHEMA_2_VARIANT_IDS.includes(key)) ? 3 : 2;
}

/** Write the overrides, keeping the retirement journal. `retirements`
    undefined keeps whatever the file holds now. Outside a registry transaction
    the write opens one, so it is recorded in the audit log like every other
    write; `writer` names who made it. */
export function saveRoleOverrides(
  overrides: Partial<Record<RoleId, RoleOverride>>,
  retirements?: Record<string, RoleMappingRetirementRecord>,
  writer: RoleWriter = UNATTRIBUTED_ROLE_WRITER,
): void {
  for (const [id, override] of Object.entries(overrides)) {
    if (!isRoleId(id) || !isOverride(override) || !isCompatibleOverride(id, override)) throw new RoleStoreError(`invalid role override: ${id}`);
  }
  if (!roleDraft) {
    withRoleRegistryLock(() => saveRoleOverrides(overrides, retirements), writer);
    return;
  }
  const next = (current: RoleOverridesFile): RoleOverridesFile => {
    const journal = retirements ?? current.retirements;
    return { schemaVersion: schemaVersionFor(overrides), overrides,
      ...(journal && Object.keys(journal).length ? { retirements: journal } : {}) };
  };
  if (roleDraft.path !== overridesFile()) throw new RoleStoreError("role state directory changed during a transaction");
  roleDraft.file = next(roleDraft.file);
  roleDraft.changed = true;
}

/** Clear the saved registry while retaining its SQLite import record. */
export function clearRoleOverrides(): void {
  rolePresetStore.clear(overridesFile());
}

/** The mapping row key a retirement names: `builder`, `builder:frontend`. */
export function mappingRowKey(roleId: RoleId, variant?: RoleVariantId | null): string {
  return variant ? `${roleId}:${variant}` : roleId;
}

/** The resets still shown to the operator: rows a retirement set back to the
    default that nobody has touched since. */
export function roleMappingResets(file: Pick<RoleOverridesFile, "retirements">): RoleMappingReset[] {
  return Object.entries(file.retirements ?? {}).flatMap(([id, record]) =>
    record.reset ? [{ id, row: record.reset.row, from: record.reset.from, at: record.at }] : []);
}

/** One role's runtime mapping as `PUT /api/roles` carries it: a full config sets
    the row, `null` resets it to the shipped value, an absent key leaves it.
    `promptScaffold: null` restores the shipped prompt text; setting a scaffold
    stays outside the product (docs/design/agent-prompt-contract.md §2.10 I). */
export type RoleMappingPatch = {
  config?: RoleConfig | null;
  variants?: Partial<Record<RoleVariantId, RoleConfig | null>>;
  promptScaffold?: null;
};

export function sameConfig(left: RoleConfig, right: RoleConfig): boolean {
  return left.engine === right.engine && left.model === right.model && left.effort === right.effort && left.serviceTier === right.serviceTier && left.agentMemoryMaxBytes === right.agentMemoryMaxBytes;
}

function isFullConfig(value: unknown): value is RoleConfig {
  if (!isPartialConfig(value)) return false;
  return typeof value.engine === "string" && typeof value.model === "string" && typeof value.effort === "string";
}

/** Shape check for a mapping request, before anything is read or written. */
export function parseRoleMappingPatch(raw: unknown): Partial<Record<RoleId, RoleMappingPatch>> | string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "overrides must be an object keyed by role id";
  const patch: Partial<Record<RoleId, RoleMappingPatch>> = {};
  for (const [id, value] of Object.entries(raw)) {
    if (!isRoleId(id)) return `unknown role: ${id}`;
    if (!value || typeof value !== "object" || Array.isArray(value)) return `overrides.${id} must be an object`;
    const entry = value as Record<string, unknown>;
    if (Object.keys(entry).some((key) => key !== "config" && key !== "variants" && key !== "promptScaffold")) return `overrides.${id} carries config, variants and promptScaffold only`;
    const row: RoleMappingPatch = {};
    if (entry.promptScaffold !== undefined) {
      if (entry.promptScaffold !== null) return "promptScaffold can only be reset to the shipped text";
      row.promptScaffold = null;
    }
    if (entry.config !== undefined) {
      if (entry.config !== null && !isFullConfig(entry.config)) return `overrides.${id}.config must be { engine, model, effort } or null`;
      row.config = entry.config as RoleConfig | null;
    }
    if (row.config) {
      const refusal = mappingRowRefusal(id, row.config);
      if (refusal) return refusal;
    }
    if (entry.variants !== undefined) {
      if (!hasVariants(id)) return `overrides.${id}.variants: only builder and reviewer have variants`;
      if (!entry.variants || typeof entry.variants !== "object" || Array.isArray(entry.variants)) return `overrides.${id}.variants must be an object`;
      row.variants = {};
      for (const [key, variant] of Object.entries(entry.variants as Record<string, unknown>)) {
        if (!isVariantOf(id, key)) return `unknown ${id} variant: ${key}`;
        if (variant !== null && !isFullConfig(variant)) return `overrides.${id}.variants.${key} must be { engine, model, effort } or null`;
        if (variant !== null) {
          const refusal = mappingRowRefusal(id, variant, key);
          if (refusal) return refusal;
        }
        row.variants[key] = variant as RoleConfig | null;
      }
    }
    patch[id] = row;
  }
  return patch;
}

/**
 * Apply a mapping change to the stored overrides (#1876). The stored file is
 * the base, so a `promptScaffold` override survives an edit of the runtime and
 * goes only when the patch resets it; a
 * row equal to the shipped value is dropped, so "default" is a real state and a
 * later change to the shipped defaults reaches every role nobody touched.
 */
export function applyRoleMappingPatch(
  stored: Partial<Record<RoleId, RoleOverride>>,
  patch: Partial<Record<RoleId, RoleMappingPatch>>,
): Partial<Record<RoleId, RoleOverride>> {
  const next: Partial<Record<RoleId, RoleOverride>> = structuredClone(stored);
  for (const [id, change] of Object.entries(patch) as [RoleId, RoleMappingPatch][]) {
    const shipped = ROLE_DEFAULTS.find((role) => role.id === id)!.config;
    const row: RoleOverride = { ...next[id] };
    if (change.promptScaffold === null) delete row.promptScaffold;
    if (change.config !== undefined) {
      const config = change.config;
      if (config === null || sameConfig(config, shipped)) delete row.config;
      else row.config = config;
    }
    if (change.variants !== undefined) {
      const variants = { ...row.variants };
      for (const [key, variant] of Object.entries(change.variants) as [RoleVariantId, RoleConfig | null][]) {
        const shippedVariant = shippedVariantConfig(id, key);
        const config = variant;
        if (config === null || (shippedVariant && sameConfig(config, shippedVariant))) delete variants[key];
        else variants[key] = config;
      }
      if (Object.keys(variants).length) row.variants = variants;
      else delete row.variants;
    }
    if (Object.keys(row).length) next[id] = row;
    else delete next[id];
  }
  return next;
}

/** The rows a patch writes, as mapping row keys. */
function patchedRows(patch: Partial<Record<RoleId, RoleMappingPatch>>): Set<string> {
  const rows = new Set<string>();
  for (const [id, change] of Object.entries(patch) as [RoleId, RoleMappingPatch][]) {
    if (change.config !== undefined) rows.add(mappingRowKey(id));
    for (const key of Object.keys(change.variants ?? {}) as RoleVariantId[]) rows.add(mappingRowKey(id, key));
  }
  return rows;
}

/** Every writer of role-presets.json runs its read-modify-write under this
    SQLite transaction, so two Viewer or MCP processes never interleave a read
    with the other's write. A transaction that changed the registry appends one
    audit record (who, and each row's before and after) before it commits; when
    the record cannot be stored the transaction is discarded and the write is
    refused with a `RoleAuditError`. Not reentrant: do not nest it. */
export function withRoleRegistryLock<T>(operation: () => T, writer: RoleWriter = UNATTRIBUTED_ROLE_WRITER): T {
  if (roleDraft) throw new Error("role registry transaction is not reentrant");
  return rolePresetStore.mutate(overridesFile(), file => {
    roleDraft = { path: overridesFile(), file, changed: false };
    const beforeOverrides = structuredClone(file.overrides);
    try {
      const result = operation();
      if (roleDraft.changed) recordRegistryWrite(beforeOverrides, roleDraft.file.overrides, writer);
      return { next: roleDraft.changed ? roleDraft.file : undefined, result };
    } finally { roleDraft = null; }
  });
}

function recordRegistryWrite(
  before: Partial<Record<RoleId, RoleOverride>>,
  after: Partial<Record<RoleId, RoleOverride>>,
  writer: RoleWriter,
): void {
  storeRegistryAudit(before, after, writer);
}

function storeRegistryAudit(
  before: Partial<Record<RoleId, RoleOverride>>,
  after: Partial<Record<RoleId, RoleOverride>>,
  writer: RoleWriter,
): void {
  try {
    const beforeRoles = mergeRoleDefinitions(before);
    const afterRoles = mergeRoleDefinitions(after);
    const antigravityMoves = rowsMovedOntoAntigravity(beforeRoles, afterRoles).map((row) => row.row);
    appendRoleMappingAudit({
      at: new Date().toISOString(),
      actor: writer.actor,
      clientRequestId: writer.clientRequestId ?? null,
      revisionBefore: registryRevision(before),
      revisionAfter: registryRevision(after),
      rows: changedMappingRows(beforeRoles, afterRoles),
      ...(antigravityMoves.length ? { antigravityMoves } : {}),
    });
  } catch (cause) {
    throw new RoleAuditError(`the role mapping was not changed: its audit record could not be stored (${cause instanceof Error ? cause.message : String(cause)})`, { cause });
  }
}

function patchAndSave(patch: Partial<Record<RoleId, RoleMappingPatch>>): RoleDefinition[] {
  const stored = loadRoleOverrides();
  const next = applyRoleMappingPatch(stored.overrides, patch);
  const touched = patchedRows(patch);
  const retirements = Object.fromEntries(Object.entries(stored.retirements ?? {}).map(([id, record]) =>
    [id, record.reset && touched.has(record.reset.row) ? { at: record.at } : record]));
  saveRoleOverrides(next, retirements);
  return mergeRoleDefinitions(next);
}

/** Read, patch, validate and write the mapping in one step; answers the merged
    catalog. A write to a row a retirement reset clears that reset's notice,
    and the retirement stays applied. This writer applies no consent rule for
    Antigravity: the callers that serve a person or an agent go through
    `changeRoleMapping`. */
export function saveRoleMapping(patch: Partial<Record<RoleId, RoleMappingPatch>>, writer: RoleWriter = UNATTRIBUTED_ROLE_WRITER): RoleDefinition[] {
  return withRoleRegistryLock(() => patchAndSave(patch), writer);
}

/** A `settings.roles` row of an install transfer bundle that holds a role's
    saved mapping: the role and the override the import writes for it. */
export type ImportedRoleRow = { id: RoleId; override: RoleOverride };

/** The role row a transfer record names (`role:builder`), when its override is
    one this install can hold. */
export function importedRoleRow(key: string, value: unknown): { id: RoleId; override: RoleOverride } | null {
  if (!key.startsWith("role:")) return null;
  const id = key.slice("role:".length);
  if (!isRoleId(id) || !isOverride(value)) return null;
  try { return isCompatibleOverride(id, value) ? { id, override: value } : null; }
  catch { return null; }
}

/** The mapping rows an imported override would move onto Antigravity on this
    install now: an import never makes that move, the operator confirms it in
    Settings. */
export function importedRoleAntigravityMoves(id: RoleId, override: RoleOverride): string[] {
  const held = loadRoleOverrides().overrides;
  return rowsMovedOntoAntigravity(mergeRoleDefinitions(held), mergeRoleDefinitions({ ...held, [id]: override })).map((row) => row.row);
}

/** The audit record of a settings import's role rows, prepared against what
    this install holds now. The rows themselves are written by the import's own
    SQLite transaction (a failed import changes nothing); the caller appends the
    record just before that transaction commits, and a record that cannot be
    stored throws `RoleAuditError` so the commit is refused. A row that would
    move a role onto Antigravity throws `RoleStoreError`: an import never makes
    that move. Answers null when there is nothing to record. */
export function prepareImportedRoleAudit(rows: readonly ImportedRoleRow[], writer: RoleWriter): (() => void) | null {
  if (!rows.length) return null;
  const before = loadRoleOverrides().overrides;
  const after = { ...before };
  for (const row of rows) after[row.id] = row.override;
  const moved = rowsMovedOntoAntigravity(mergeRoleDefinitions(before), mergeRoleDefinitions(after));
  if (moved.length) throw new RoleStoreError(`an import never moves a role onto Antigravity: ${moved.map((row) => row.row).join(", ")}`);
  if (!changedMappingRows(mergeRoleDefinitions(before), mergeRoleDefinitions(after)).length) return null;
  return () => storeRegistryAudit(before, after, writer);
}

export type RoleMappingChange =
  /** A project write that cannot be stored as sent: what is wrong with it. */
  | { state: "invalid"; error: string }
  | { state: "stale"; current: RoleRegistrySnapshot }
  /** The patch moves rows onto Antigravity that nobody confirmed, one by one. Nothing was written. */
  | { state: "antigravity_unconfirmed"; rows: RoleMappingAuditRow[]; current: RoleRegistrySnapshot }
  | { state: "written"; before: RoleRegistrySnapshot; after: RoleRegistrySnapshot; merged: RoleDefinition[]; rows: RoleMappingAuditRow[] };

/** The revision check, the Antigravity consent check and the proposed mapping
    share the SQLite transaction, and the write's audit record is appended in it
    (see `withRoleRegistryLock`). A row moves onto Antigravity only when
    `confirmedAntigravity` names it; the rows a patch would move without that
    are answered whole and nothing is written. `record` sees the proposed
    registry under that transaction; if it refuses, the draft is discarded and
    no mapping change commits. */
export function changeRoleMapping(
  patch: Partial<Record<RoleId, RoleMappingPatch>>,
  options: {
    expectedRevision?: string;
    writer?: RoleWriter;
    confirmedAntigravity?: readonly string[];
    record?: (before: RoleRegistrySnapshot, after: RoleRegistrySnapshot, merged: RoleDefinition[]) => void;
  },
): RoleMappingChange {
  return withRoleRegistryLock(() => {
    const before = loadRoleRegistrySnapshot();
    if (options.expectedRevision !== undefined && !matchesShortId(before.revision, options.expectedRevision)) return { state: "stale", current: before };
    const confirmed = new Set(options.confirmedAntigravity ?? []);
    const unconfirmed = rowsMovedOntoAntigravity(before.roles, mergeRoleDefinitions(applyRoleMappingPatch(loadRoleOverrides().overrides, patch)))
      .filter((row) => !confirmed.has(row.row));
    if (unconfirmed.length) return { state: "antigravity_unconfirmed", rows: unconfirmed, current: before };
    const merged = patchAndSave(patch);
    const after = loadRoleRegistrySnapshot();
    options.record?.(before, after, merged);
    return { state: "written", before, after, merged, rows: changedMappingRows(before.roles, merged) };
  }, options.writer);
}

/**
 * The same change for one project: `config` sets the project's row, `null`
 * clears it so the machine's row holds again. `until` ends the rows this write
 * sets; without it they have no end. A row is kept even while it equals the
 * machine's, because the order it records outlives a later machine change.
 * Clearing a row never needs the Antigravity confirmation: the machine's row
 * already has its own.
 */
export function changeProjectRoleMapping(
  project: string,
  patch: Partial<Record<RoleId, RoleMappingPatch>>,
  options: { until?: string | null; expectedRevision?: string; writer?: RoleWriter; confirmedAntigravity?: readonly string[]; now?: number },
): RoleMappingChange {
  const now = options.now ?? Date.now();
  const writer = options.writer ?? UNATTRIBUTED_ROLE_WRITER;
  const until = options.until ?? null;
  if (until !== null && !(Date.parse(until) > now)) return { state: "invalid", error: "until must be a date and time in the future" };
  const changes = patchChanges(patch);
  for (const [id, change] of Object.entries(patch) as [RoleId, RoleMappingPatch][]) {
    if (change.promptScaffold !== undefined) return { state: "invalid", error: `overrides.${id}.promptScaffold belongs to the whole machine; leave project out to reset it` };
  }
  for (const { row, config } of changes) {
    if (config?.agentMemoryMaxBytes != null) return { state: "invalid", error: `${row}: a project's row carries engine, model and effort; its memory cap is a project setting` };
    if (config && !isCompatibleConfig(row, config)) return { state: "invalid", error: `${row}: ${config.model} does not run on ${config.engine}` };
  }
  const machine = loadRoleRegistrySnapshot();
  const runs = (row: string, config: RoleConfig) => { try { return isCompatibleConfig(row, config); } catch { return false; } };
  return projectRowsAccess(() => writeProjectRoleRows<RoleMappingChange>(project, now, (held) => {
    /* A held row this release cannot run never stops the write that clears or replaces it. */
    const before = projectSnapshot(machine, project,
      Object.fromEntries(Object.entries(held).filter(([row, own]) => runs(row, own) || !changes.some((change) => change.row === row))));
    if (options.expectedRevision !== undefined && !matchesShortId(before.revision, options.expectedRevision)) return { rows: null, result: { state: "stale", current: before } };
    const next = { ...held };
    const touched: string[] = [];
    for (const { row, config } of changes) {
      const own = held[row];
      if (config === null) {
        if (!own) continue;
        delete next[row];
      } else {
        if (own && sameConfig(own, config) && own.until === until) continue;
        next[row] = { engine: config.engine, model: config.model, effort: config.effort, ...(config.serviceTier ? { serviceTier: config.serviceTier } : {}),
          until, changedAt: new Date(now).toISOString(), changedBy: writer.actor };
      }
      touched.push(row);
    }
    const after = projectSnapshot(machine, project, next);
    const confirmed = new Set(options.confirmedAntigravity ?? []);
    const unconfirmed = rowsMovedOntoAntigravity(before.roles, after.roles).filter((entry) => next[entry.row] && !confirmed.has(entry.row));
    if (unconfirmed.length) return { rows: null, result: { state: "antigravity_unconfirmed", rows: unconfirmed, current: before } };
    const rows = touched.map((row): RoleMappingAuditRow => ({ row, before: roleMappingRow(before.roles, row), after: roleMappingRow(after.roles, row),
      ...(next[row] ? { until: next[row]!.until } : { cleared: true }) }));
    if (rows.length) {
      try {
        appendRoleMappingAudit({ at: new Date(now).toISOString(), actor: writer.actor, clientRequestId: writer.clientRequestId ?? null,
          project: canonicalProject(project), revisionBefore: before.revision, revisionAfter: after.revision, rows });
      } catch (cause) {
        throw new RoleAuditError(`the project's role rows were not changed: the audit record could not be stored (${cause instanceof Error ? cause.message : String(cause)})`, { cause });
      }
    }
    return { rows: rows.length ? next : null, result: { state: "written", before, after, merged: after.roles, rows } };
  }));
}

/** Each row a patch writes, with what it becomes. */
function patchChanges(patch: Partial<Record<RoleId, RoleMappingPatch>>): { row: string; config: RoleConfig | null }[] {
  return (Object.entries(patch) as [RoleId, RoleMappingPatch][]).flatMap(([id, change]) => [
    ...(change.config !== undefined ? [{ row: mappingRowKey(id), config: change.config }] : []),
    ...(Object.entries(change.variants ?? {}) as [RoleVariantId, RoleConfig | null][]).map(([key, config]) => ({ row: mappingRowKey(id, key), config })),
  ]);
}

/** The runtime a merged catalog gives one mapping row. */
export function roleMappingRow(roles: readonly RoleDefinition[], row: string): RoleConfig | null {
  const [id, variant] = row.split(":");
  const role = roles.find((candidate) => candidate.id === id);
  return (variant ? role?.variants?.[variant as RoleVariantId] : role?.config) ?? null;
}

/** The machine's catalog with a project's rows over it. A row takes the whole
    runtime; the machine row's memory cap stays, since a project row has none.
    A row this release does not know is left alone. */
function withProjectRows(roles: RoleDefinition[], rows: ProjectRoleRows): RoleDefinition[] {
  if (!Object.keys(rows).length) return roles;
  const over = (key: string, machine: RoleConfig): RoleConfig => {
    const row: ProjectRoleRow | undefined = Object.hasOwn(rows, key) ? rows[key] : undefined;
    if (!row) return machine;
    const config: RoleConfig = { engine: row.engine, model: row.model, effort: row.effort, ...(row.serviceTier ? { serviceTier: row.serviceTier } : {}),
      ...(machine.agentMemoryMaxBytes !== undefined ? { agentMemoryMaxBytes: machine.agentMemoryMaxBytes } : {}) };
    if (!isCompatibleConfig(key, config)) throw new RoleStoreError(`invalid project role row: ${key}`);
    return config;
  };
  return roles.map((role) => ({
    ...role,
    config: over(role.id, role.config),
    ...(role.variants ? { variants: Object.fromEntries(Object.entries(role.variants).map(([key, config]) => [key, over(`${role.id}:${key}`, config)])) } : {}),
  }));
}

function projectSnapshot(machine: RoleRegistrySnapshot, project: string, rows: ProjectRoleRows): RoleRegistrySnapshot {
  const notes = Object.fromEntries(Object.entries(rows).map(([row, { until }]) => [row, { until }]));
  const content = Object.fromEntries(Object.entries(rows).map(([row, { engine, model, effort, serviceTier, until }]) => [row, { engine, model, effort, serviceTier: serviceTier ?? null, until }]));
  return {
    ...machine,
    roles: withProjectRows(machine.roles, rows),
    revision: Object.keys(rows).length
      ? `roles-p${ROLE_REGISTRY_REVISION_VERSION}-${createHash("sha256").update(canonicalJson({ machine: machine.revision, content })).digest("hex").slice(0, 20)}`
      : machine.revision,
    project: canonicalProject(project),
    projectRows: notes,
  };
}

const readProjectRows = (project: string): ProjectRoleRows => projectRowsAccess(() => projectRoleRows(project));

/** The project rows' own refusals, as this store's. */
function projectRowsAccess<T>(access: () => T): T {
  try { return access(); }
  catch (error) {
    if (error instanceof ProjectRoleRowsError) throw new RoleStoreError(error.message, { cause: error });
    throw error;
  }
}

export function mergeRoleDefinitions(overrides: Partial<Record<RoleId, RoleOverride>>): RoleDefinition[] {
  return ROLE_DEFAULTS.map((role) => {
    const override = overrides[role.id];
    return {
      ...role,
      config: { ...role.config, ...override?.config },
      promptScaffold: override?.promptScaffold ?? role.promptScaffold,
      ...(hasVariants(role.id) ? {
        variants: Object.fromEntries((ROLE_VARIANT_IDS[role.id] as readonly RoleVariantId[]).map((key) =>
          [key, { ...shippedVariantConfig(role.id, key)!, ...override?.variants?.[key] }])),
      } : {}),
    };
  });
}

/** The role table a launch reads. With a project, that project's own rows stand
    over the machine's. */
export function loadRoleDefinitions(project = ""): RoleDefinition[] {
  const roles = mergeRoleDefinitions(loadRoleOverrides().overrides);
  return project ? withProjectRows(roles, readProjectRows(project)) : roles;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function registryRevision(overrides: Partial<Record<RoleId, RoleOverride>>): string {
  const content = {
    revisionVersion: ROLE_REGISTRY_REVISION_VERSION,
    overrides,
    shipped: ROLE_DEFAULTS.map(({ id, config }) => ({ id, config })),
    shippedBuilderVariants: BUILDER_VARIANT_DEFAULTS,
    shippedReviewerVariants: ROLE_VARIANT_DEFAULTS.reviewer,
  };
  return `roles-${ROLE_REGISTRY_REVISION_VERSION}-${createHash("sha256").update(canonicalJson(content)).digest("hex").slice(0, 20)}`;
}

function registrySnapshot(overrides: Partial<Record<RoleId, RoleOverride>>, health: RoleRegistryHealth, resets: RoleMappingReset[] = []): RoleRegistrySnapshot {
  return { roles: mergeRoleDefinitions(overrides), revision: registryRevision(overrides), health, resets };
}

export function loadRoleRegistrySnapshot(project = ""): RoleRegistrySnapshot {
  const file = loadRoleOverrides();
  const machine = registrySnapshot(file.overrides, { state: "healthy" }, roleMappingResets(file));
  return project ? projectSnapshot(machine, project, readProjectRows(project)) : machine;
}

export function loadRoleRegistrySnapshotOrDefaults(project = ""): RoleRegistrySnapshot {
  try {
    return loadRoleRegistrySnapshot(project);
  } catch (error) {
    if (stateLockDeferral(error)) throw error;
    console.warn("[roles] override registry unreadable; falling back to built-in defaults", error);
    return registrySnapshot({}, { state: "degraded", reason: "preset unavailable" });
  }
}

/** Seed catalogs must stay renderable when the overrides file fails closed
    (hand edit, or schema skew between viewer versions sharing one config
    dir) — they degrade to the built-in role defaults instead of taking the
    importing module down with them. */
export function loadRoleDefinitionsOrDefaults(project = ""): RegistryRoleDefinitions {
  const snapshot = loadRoleRegistrySnapshotOrDefaults(project);
  const roles = snapshot.roles as RegistryRoleDefinitions;
  Object.defineProperty(roles, "registry", {
    value: { revision: snapshot.revision, health: snapshot.health, resets: snapshot.resets ?? [],
      ...(snapshot.projectRows ? { projectRows: snapshot.projectRows } : {}) },
    enumerable: false,
  });
  return roles;
}
