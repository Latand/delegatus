import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { statePath } from "@/lib/configDir";
import { isOperatorOwnedDirectory, testEnvironment } from "@/lib/stateOwnership";

/** One list every automatic deletion pass honours: the disk cleaner (every
 * class), the temp sweep, the attempt-scratch sweep, the worktree sweep,
 * evidence retention and release retention. A candidate at, under or above a
 * listed path is never deleted. The list is a state file plus built-in
 * defaults, so a seat or Legatus adds an entry by editing the file.
 *
 *   { "migrationHold": true,
 *     "paths": [{ "path": "/absolute/path", "reason": "why it stays" }] }
 *
 * A file without `migrationHold` holds the migration defaults; only
 * `"migrationHold": false` returns them to their normal retention. Named
 * `paths` stay protected either way. A missing file holds the defaults too,
 * so an install deploys with the hold on, except in a test run against its
 * own sandbox state, where a test writes the file it needs. A file that
 * cannot be read or parsed holds every candidate of every pass. */
export const protectedPathsFile = () => statePath("maintenance", "protected-paths.json");

export const SKIPPED_PROTECTED = "skipped-protected";
export const MIGRATION_HOLD_REASON = "migration hold: migrated data is not yet reconciled with the old host";

export type ProtectedPathSource = "migration-hold" | "named";
export type ProtectedPathEntry = { path: string; reason: string; source: ProtectedPathSource };
export type ProtectedPaths = {
  file: string;
  migrationHold: boolean;
  entries: ProtectedPathEntry[];
  /** Why the file could not be used; every candidate is then held. */
  unreadable: string | null;
};
export type ProtectedPathHold = { path: string; reason: string; source: ProtectedPathSource | "unreadable" };

function home(): string {
  return process.env.HOME?.trim() || os.homedir();
}

/** The interim defaults while a host migration is unreconciled. */
export function migrationHoldPaths(): ProtectedPathEntry[] {
  return [statePath("evidence"), path.join(home(), "handoff"), path.join(home(), "Projects", "private")]
    .map(entry => ({ path: path.resolve(entry), reason: MIGRATION_HOLD_REASON, source: "migration-hold" as const }));
}

function expand(raw: string): string | null {
  let value = raw.trim();
  for (const prefix of ["~", "$HOME", "${HOME}"]) {
    if (value === prefix || value.startsWith(prefix + "/")) { value = home() + value.slice(prefix.length); break; }
  }
  return path.isAbsolute(value) ? path.resolve(value) : null;
}

function parse(text: string): { migrationHold: boolean; entries: ProtectedPathEntry[] } {
  const value = JSON.parse(text) as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not a JSON object");
  const row = value as { migrationHold?: unknown; paths?: unknown };
  if (row.migrationHold !== undefined && typeof row.migrationHold !== "boolean") throw new Error("migrationHold is not a boolean");
  if (row.paths !== undefined && !Array.isArray(row.paths)) throw new Error("paths is not a list");
  const entries = ((row.paths ?? []) as unknown[]).map((item, index) => {
    const entry = item as { path?: unknown; reason?: unknown } | null;
    if (!entry || typeof entry !== "object" || typeof entry.path !== "string") throw new Error(`paths[${index}] has no path`);
    if (typeof entry.reason !== "string" || !entry.reason.trim()) throw new Error(`paths[${index}] has no reason`);
    const absolute = expand(entry.path);
    if (!absolute) throw new Error(`paths[${index}] is not an absolute path`);
    return { path: absolute, reason: entry.reason.trim(), source: "named" as const };
  });
  return { migrationHold: row.migrationHold !== false, entries };
}

let memo: { key: string; list: ProtectedPaths } | null = null;

/** Whether a missing file holds the migration defaults. */
export function missingFileHolds(env: NodeJS.ProcessEnv = process.env): boolean {
  return !testEnvironment(env) || isOperatorOwnedDirectory(statePath(), env);
}

/** Reads the list. Repeated reads of an unchanged file reuse the parsed copy. */
export function readProtectedPaths(): ProtectedPaths {
  const file = protectedPathsFile();
  let stamp: string;
  try {
    const stat = fs.statSync(file, { bigint: true });
    stamp = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    stamp = code === "ENOENT" ? "absent" : `stat:${code ?? "unknown"}`;
  }
  const missingHold = stamp === "absent" && missingFileHolds();
  const key = `${file}\0${home()}\0${stamp}\0${missingHold}`;
  if (memo?.key === key) return memo.list;
  let list: ProtectedPaths;
  if (stamp === "absent") list = { file, migrationHold: missingHold, entries: missingHold ? migrationHoldPaths() : [], unreadable: null };
  else if (stamp.startsWith("stat:")) list = { file, migrationHold: true, entries: migrationHoldPaths(), unreadable: `stat failed (${stamp.slice(5)})` };
  else {
    try {
      const parsed = parse(fs.readFileSync(file, "utf8"));
      list = { file, migrationHold: parsed.migrationHold,
        entries: [...parsed.migrationHold ? migrationHoldPaths() : [], ...parsed.entries], unreadable: null };
    } catch (error) {
      const detail = error instanceof SyntaxError ? "invalid JSON"
        : (error as NodeJS.ErrnoException).code ?? (error instanceof Error ? error.message : "unknown");
      list = { file, migrationHold: true, entries: migrationHoldPaths(), unreadable: detail };
    }
  }
  memo = { key, list };
  return list;
}

const under = (entry: string, root: string) => entry === root || root === path.sep || entry.startsWith(root + path.sep);

/** The path with every link in its existing prefix resolved. A path that
 * does not exist yet keeps its missing tail under the resolved ancestor. */
function physical(input: string): string {
  const absolute = path.resolve(input);
  const tail: string[] = [];
  for (let current = absolute; ; current = path.dirname(current)) {
    try { return path.join(fs.realpathSync(current), ...tail.reverse()); }
    catch { /* Try the parent. */ }
    if (path.dirname(current) === current) return absolute;
    tail.push(path.basename(current));
  }
}

const forms = (input: string) => [...new Set([path.resolve(input), physical(input)])];

/** Whether deleting `candidate` would remove protected data: the candidate
 * lies at or under a protected path, or a protected path lies under it. */
export function protectedPathHold(candidate: string, list: ProtectedPaths = readProtectedPaths()): ProtectedPathHold | null {
  if (list.unreadable) {
    return { path: list.file, source: "unreadable",
      reason: `protected-path list unreadable (${list.unreadable}); every automatic deletion is held` };
  }
  if (!list.entries.length) return null;
  const candidates = forms(candidate);
  for (const entry of list.entries) {
    for (const protectedForm of forms(entry.path)) {
      if (candidates.some(form => under(form, protectedForm) || under(protectedForm, form))) {
        return { path: entry.path, reason: entry.reason, source: entry.source };
      }
    }
  }
  return null;
}

/** The kept reason a pass records for a protected candidate. */
export function skippedProtectedReason(hold: ProtectedPathHold): string {
  return `${SKIPPED_PROTECTED}: ${hold.reason} (${hold.path})`;
}

/** Last fence at a removal edge shared by several passes. */
export function assertNotProtected(candidate: string): void {
  const hold = protectedPathHold(candidate);
  if (hold) throw new ProtectedPathError(hold);
}

export class ProtectedPathError extends Error {
  readonly hold: ProtectedPathHold;
  constructor(hold: ProtectedPathHold) {
    super(skippedProtectedReason(hold));
    this.hold = hold;
  }
}
