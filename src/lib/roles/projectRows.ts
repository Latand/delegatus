import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { statePath } from "@/lib/configDir";
import { EFFORT_AFTER_PERSISTENT, PERSISTENT_EFFORT } from "@/lib/agent/efforts";
import { canonicalProject } from "@/lib/projects/aliases";
import { withFileTransactionSync } from "@/lib/state/fileTransaction";

import type { RoleMappingAuditActor } from "./audit";
import type { RoleConfig } from "./types";

/*
 * The rows of the role table that belong to one project. A row here stands
 * over the machine's row (role-presets) for that project's launches until its
 * end date, and clearing it gives the machine's row back. It carries engine,
 * model, effort and a Codex service tier; prompt text and memory caps stay
 * machine settings.
 *
 * It is a file of its own, like worker-limit.json, so a release that predates
 * it neither reads nor rewrites it: after a rollback the machine's rows hold,
 * and the project's rows are still there when the newer release returns.
 */

export type ProjectRoleRow = Pick<RoleConfig, "engine" | "model" | "effort" | "serviceTier"> & {
  /** The moment the machine's row holds again; null while the row has no end. */
  until: string | null;
  changedAt: string;
  changedBy: RoleMappingAuditActor;
};

/** A project's rows by mapping row key: `builder`, `builder:frontend`. */
export type ProjectRoleRows = Record<string, ProjectRoleRow>;
type ProjectRoleRowsFile = { schemaVersion: 1; projects: Record<string, ProjectRoleRows> };

export class ProjectRoleRowsError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ProjectRoleRowsError";
  }
}

const FILE = "role-project-rows.json";
const rowsFile = () => statePath(FILE);
let cache: { file: string; inode: number; mtime: number; size: number; value: ProjectRoleRowsFile } | null = null;

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

function isRow(value: unknown): value is ProjectRoleRow {
  if (!isRecord(value)) return false;
  return [value.engine, value.model, value.effort, value.changedAt].every((item) => typeof item === "string" && item.length > 0)
    && (value.serviceTier === undefined || typeof value.serviceTier === "string")
    && (value.until === null || typeof value.until === "string" && Number.isFinite(Date.parse(value.until)))
    && isRecord(value.changedBy);
}

function parse(text: string): ProjectRoleRowsFile {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch (cause) { throw new ProjectRoleRowsError("the project role rows are malformed JSON", { cause }); }
  if (!isRecord(raw) || raw.schemaVersion !== 1 || !isRecord(raw.projects)
    || !Object.values(raw.projects).every((rows) => isRecord(rows) && Object.values(rows).every(isRow))) {
    throw new ProjectRoleRowsError("the project role rows are not readable by this release");
  }
  return withStoredPersistent(raw as ProjectRoleRowsFile, (row) => row.persistent ? { ...row, effort: PERSISTENT_EFFORT } : row);
}

/* A row in persistent mode is stored with an ordinary effort and this mark: a
   release that predates the mode refuses every role of the project over an
   effort it does not know, and runs the row at that effort instead. */
type StoredRow = ProjectRoleRow & { persistent?: true };
function withStoredPersistent(file: ProjectRoleRowsFile, change: (row: StoredRow) => StoredRow): ProjectRoleRowsFile {
  return { ...file, projects: Object.fromEntries(Object.entries(file.projects).map(([project, rows]) =>
    [project, Object.fromEntries(Object.entries(rows).map(([key, row]) => {
      const { persistent, ...held } = change(row);
      return [key, persistent && held.effort !== PERSISTENT_EFFORT ? { ...held, persistent } : held];
    }))])) };
}

/** One stat per read; the parsed file is kept until it changes. Callers never write into it. */
function read(): ProjectRoleRowsFile {
  const file = rowsFile();
  let stat: fs.Stats;
  try { stat = fs.statSync(file); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { schemaVersion: 1, projects: {} };
    throw new ProjectRoleRowsError("the project role rows could not be read", { cause: error });
  }
  if (cache?.file === file && cache.inode === stat.ino && cache.mtime === stat.mtimeMs && cache.size === stat.size) return cache.value;
  const value = parse(fs.readFileSync(file, "utf8"));
  cache = { file, inode: stat.ino, mtime: stat.mtimeMs, size: stat.size, value };
  return value;
}

export const rowHolds = (row: ProjectRoleRow, now: number): boolean => row.until === null || Date.parse(row.until) > now;

/** The rows stored for a project, under its key or one it had before a move. */
function storedRows(file: ProjectRoleRowsFile, project: string): ProjectRoleRows {
  if (!project || !Object.keys(file.projects).length) return {};
  const key = canonicalProject(project);
  const former = Object.entries(file.projects).filter(([candidate]) => candidate !== key && canonicalProject(candidate) === key);
  return Object.assign({}, ...former.map(([, rows]) => rows), file.projects[key]) as ProjectRoleRows;
}

/** The project's rows that hold now; an ended one is left out. */
export function projectRoleRows(project: string, now = Date.now()): ProjectRoleRows {
  return Object.fromEntries(Object.entries(storedRows(read(), project)).filter(([, row]) => rowHolds(row, now)));
}

/** Replace a project's rows with what `change` answers, in one step under the
    store's lock. `change` answers null to leave them as they are, and a throw
    from it writes nothing. Ended rows leave the file with the next write. */
export function writeProjectRoleRows<T>(project: string, now: number, change: (rows: ProjectRoleRows) => { rows: ProjectRoleRows | null; result: T }): T {
  const key = canonicalProject(project.trim());
  if (!key) throw new ProjectRoleRowsError("project is required");
  const file = rowsFile();
  return withFileTransactionSync(file, "project role rows are busy", () => {
    cache = null;
    const stored = read();
    const held = Object.fromEntries(Object.entries(storedRows(stored, key)).filter(([, row]) => rowHolds(row, now)));
    const outcome = change(held);
    if (!outcome.rows) return outcome.result;
    const projects = Object.fromEntries(Object.entries(stored.projects).filter(([candidate]) => canonicalProject(candidate) !== key));
    if (Object.keys(outcome.rows).length) projects[key] = outcome.rows;
    const temporary = path.join(path.dirname(file), `.role-project-rows.${crypto.randomUUID()}.tmp`);
    try {
      fs.writeFileSync(temporary, `${JSON.stringify(withStoredPersistent({ schemaVersion: 1, projects }, (row) =>
        row.effort === PERSISTENT_EFFORT ? { ...row, effort: EFFORT_AFTER_PERSISTENT, persistent: true } : row))}\n`, { mode: 0o600 });
      fs.renameSync(temporary, file);
    } finally {
      fs.rmSync(temporary, { force: true });
      cache = null;
    }
    return outcome.result;
  });
}
