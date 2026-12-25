import fs from "node:fs";
import path from "node:path";

import { statePath } from "@/lib/configDir";

import { ROLE_DEFAULTS } from "./defaults";
import type { RoleConfig, RoleDefinition, RoleVariantId } from "./types";

/* The audit log of the role registry. The store appends one record for every
   write, in the same step as the write and under the same lock, whichever
   writer made it; a write whose record cannot be stored is not committed. */

export type RoleMappingAuditRow = {
  row: string;
  before: unknown;
  after: unknown;
  /** A project's row only: when it ends (null: no end), or `cleared` when the machine's row holds again. */
  until?: string | null;
  cleared?: true;
};

/** Who made a write. `kind` is the caller's own class: `operator` (Settings or
    the guide, through PUT /api/roles), `manager` (the seat), `gateway` (the
    operator's own session over MCP), `retirement` (the startup pass),
    `transfer` (a settings import) or `unattributed` for a caller that named
    nobody. */
export type RoleMappingAuditActor = {
  kind: string;
  conversationId: string | null;
  role: string | null;
  via?: { deputy: string };
  /** The surface a request came through, where `kind` alone does not say. */
  surface?: string;
};

export type RoleMappingAuditEntry = {
  at: string;
  actor: RoleMappingAuditActor;
  clientRequestId: string | null;
  /** Present only when the write changed one project's rows. */
  project?: string;
  revisionBefore: string;
  revisionAfter: string;
  rows: RoleMappingAuditRow[];
  /** Present only when the write moved rows onto Antigravity: the row keys, so a move there can always be found. */
  antigravityMoves?: string[];
};

/** The caller of a registry write: recorded beside every change it makes. */
export type RoleWriter = { actor: RoleMappingAuditActor; clientRequestId?: string | null };

export const UNATTRIBUTED_ROLE_WRITER: RoleWriter = { actor: { kind: "unattributed", conversationId: null, role: null } };

/** The operator's own writes through Settings or the guide (`PUT /api/roles`). */
export const OPERATOR_SETTINGS_WRITER: RoleWriter = { actor: { kind: "operator", conversationId: null, role: null, surface: "settings" } };

/** A settings import (`settings.roles` of an install transfer bundle). */
export const TRANSFER_ROLE_WRITER: RoleWriter = { actor: { kind: "transfer", conversationId: null, role: null, surface: "transfer" } };

/** The startup pass that drops stale rows (docs/design/model-sizing-tiers.md §5). */
export const RETIREMENT_WRITER: RoleWriter = { actor: { kind: "retirement", conversationId: null, role: null } };

/** The registry write could not be recorded, so it was not made. */
export class RoleAuditError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "RoleAuditError";
  }
}

/** Append-only, one JSON object per line, beside role-presets.json. */
export const roleMappingAuditFile = () => statePath("role-presets-audit.jsonl");

export function appendRoleMappingAudit(entry: RoleMappingAuditEntry): void {
  const file = roleMappingAuditFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(entry) + "\n", "utf8");
}

const SHIPPED_TEXT = "shipped";
const OVERRIDDEN_TEXT = "override";

/** The mapping rows whose runtime differs between two merged registries, each
    with both sides. A prompt scaffold row records only whether the shipped text
    is in force, since the text itself is not writable over this surface. */
export function changedMappingRows(before: readonly RoleDefinition[], after: readonly RoleDefinition[]): RoleMappingAuditRow[] {
  const rows: RoleMappingAuditRow[] = [];
  const differs = (left: unknown, right: unknown) => JSON.stringify(left) !== JSON.stringify(right);
  for (const next of after) {
    const previous = before.find((role) => role.id === next.id);
    if (!previous) continue;
    if (previous.engineLock !== next.engineLock) {
      rows.push({ row: `${next.id}:engineLock`, before: previous.engineLock ?? null, after: next.engineLock ?? null });
    }
    if (differs(previous.config, next.config)) rows.push({ row: next.id, before: previous.config, after: next.config });
    for (const key of Object.keys(next.variants ?? {}) as RoleVariantId[]) {
      if (differs(previous.variants?.[key], next.variants?.[key])) {
        rows.push({ row: `${next.id}:${key}`, before: previous.variants?.[key] ?? null, after: next.variants?.[key] ?? null });
      }
    }
    if (previous.promptScaffold !== next.promptScaffold) {
      const shipped = ROLE_DEFAULTS.find((role) => role.id === next.id)!.promptScaffold;
      rows.push({
        row: `${next.id}:promptScaffold`,
        before: previous.promptScaffold === shipped ? SHIPPED_TEXT : OVERRIDDEN_TEXT,
        after: next.promptScaffold === shipped ? SHIPPED_TEXT : OVERRIDDEN_TEXT,
      });
    }
  }
  return rows;
}

const engineOf = (value: unknown): string | null =>
  value && typeof value === "object" && typeof (value as Partial<RoleConfig>).engine === "string" ? (value as RoleConfig).engine : null;

/** The rows a change moves onto the Antigravity engine: rows whose runtime now
    runs there and did not before. A row already on Antigravity that only changes
    its model or effort is not a move. Each answer carries both sides, so a
    refusal can name what the row is now and what it would become. */
export function rowsMovedOntoAntigravity(before: readonly RoleDefinition[], after: readonly RoleDefinition[]): RoleMappingAuditRow[] {
  return changedMappingRows(before, after).filter((row) => engineOf(row.after) === "antigravity" && engineOf(row.before) !== "antigravity");
}
