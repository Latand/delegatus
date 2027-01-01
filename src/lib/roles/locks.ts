import type { RoleEngine, RoleId } from "./types";

export function isRoleEngine(value: unknown): value is RoleEngine {
  return value === "claude" || value === "codex" || value === "antigravity";
}

/** Roles whose read-only capability is the contract itself: a stage may not
    ask for read-write access, where other read-only roles take it as a default. */
export const READ_ONLY_LOCKED_ROLE_IDS: readonly RoleId[] = Object.freeze(["visual-critic"]);

/** Only a machine registry override can restrict a role to one engine. */
export function roleEngineRefusal(roleId: string | null, engine: string, locked?: RoleEngine): string | null {
  return locked && engine !== locked ? `${roleId} runs on ${locked} only` : null;
}

export function isReadOnlyLockedRole(roleId: string | null | undefined): boolean {
  return typeof roleId === "string" && (READ_ONLY_LOCKED_ROLE_IDS as readonly string[]).includes(roleId);
}
