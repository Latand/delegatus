import { projectCurationStore, readProjectDocument } from "./persistence";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { statePath } from "@/lib/configDir";
import { boundedTarget } from "@/lib/projects/directorySuggestions";
import {
  projectIdentityFromDirectory,
  projectIdentityFromRepositoryRoot,
  repositoryRootForPath,
} from "@/lib/projects/identity";

/** A project the operator registered by hand, before any session exists in it. */
export interface ManualProject {
  project: string;
  displayName: string;
  /** Absolute directory the project was created from; offered as the spawn cwd. */
  root: string;
  /** Unix seconds; drives catalog recency until real sessions take over. */
  createdAt: number;
}

export interface ProjectCurationSnapshot {
  /** Projects the operator crowned; they pin to the top of the rail. */
  crowned: string[];
  manualProjects: ManualProject[];
}

export type CreateProjectFailure =
  | "INVALID_NAME"
  | "INVALID_ROOT"
  /** The root is not an absolute path — a directory name that was never
      finished into one. Told apart from a path that is absolute and absent,
      which is a different objection with a different answer (issue #1223). */
  | "RELATIVE_ROOT"
  /** The root lies outside the directories the viewer knows about, which are
      the same ones it may suggest from (issue #1223). */
  | "OUTSIDE_ROOTS"
  /** The root is a plausible absolute path whose directory does not exist yet —
      the one refusal the client can turn into a "create directory" offer. */
  | "MISSING_DIRECTORY"
  | "MKDIR_FAILED"
  | "DUPLICATE_PROJECT"
  | "DUPLICATE_NAME"
  | "WORKSPACE_CONFLICT"
  | "STORE_ERROR";

export interface CreateProjectOptions {
  /** Create the missing root directory (recursive mkdir) instead of refusing
      with MISSING_DIRECTORY. Relative paths and file paths still refuse. */
  createMissingRoot?: boolean;
  /** Bound the creation to these directories — the one root list the
      suggestions come from (`suggestionRoots`). Omitted, the root is unbounded;
      the route always passes them, so what can be created is exactly what can
      be offered (issue #1223). */
  allowedRoots?: readonly string[];
  /** Owner binding an existing folder. Checked with the final identity before writing. */
  admitPlacement?: (project: string) => boolean;
  projectStart?: { id: string; assertCurrent(): void; nameReservation?: { scope: string; key: string } };
}

export type CreateProjectResult =
  | { ok: true; entry: ManualProject }
  | { ok: false; code: CreateProjectFailure; message: string };

function curationFile(): string { return statePath("project-curation.json"); }
function readSnapshot() { return readProjectDocument(projectCurationStore, "project-curation.json"); }

export function projectCurationSnapshot(): ProjectCurationSnapshot {
  const snapshot = readSnapshot();
  return {
    crowned: [...snapshot.crowned],
    manualProjects: snapshot.manualProjects.map((entry) => ({ ...entry })),
  };
}

export function projectStartRegistration(project: string, id: string): ManualProject | null {
  const row = projectCurationStore.readRow(curationFile(), `manual:${project}`)?.value as { entry: ManualProject; projectStartId?: string } | undefined;
  return row?.projectStartId === id ? row.entry : null;
}

/** Reserve a normalized start name before its operation creates a directory.
 * The row shares the curation transaction with registration, so concurrent
 * starts cannot both pass this check and create separate folders. */
export function reserveProjectStartName(input: { scope: string; key: string; project: string; operationId: string; assertCurrent(): void }): boolean {
  const rowKey = `start-name:${input.scope}:${input.key}`;
  return projectCurationStore.patchRows(curationFile(), 2, tx => {
    const held = (tx.get(rowKey)?.value ?? null) as { project?: unknown; operationId?: unknown } | null;
    if (held && (held.project !== input.project || held.operationId !== input.operationId)) return false;
    input.assertCurrent();
    tx.put({ key: rowKey, value: { project: input.project, operationId: input.operationId } });
    return true;
  });
}

/** Release only this operation's reservation after its caller proved that no
 * directory or registration effect exists. */
export function releaseProjectStartName(input: { scope: string; key: string; project: string; operationId: string }): boolean {
  const rowKey = `start-name:${input.scope}:${input.key}`;
  return projectCurationStore.patchRows(curationFile(), 2, tx => {
    const held = (tx.get(rowKey)?.value ?? null) as { project?: unknown; operationId?: unknown } | null;
    if (!held || held.project !== input.project || held.operationId !== input.operationId) return false;
    tx.delete(rowKey);
    return true;
  });
}

/** Capture the actual registrations, including their start operation and order.
 * A slow deletion must leave a replacement created under the same key alone. */
export function projectRemoval(keys: readonly string[]) {
  const file = curationFile();
  const registrations = keys.map(project => {
    const key = `manual:${project}`;
    return { project, key, row: projectCurationStore.readExistingRow(file, key) };
  });
  const starts = new Map<string, string>();
  for (const { project, row } of registrations) {
    const id = (row?.value as { projectStartId?: string } | undefined)?.projectStartId;
    if (id) starts.set(project, id);
  }
  const reservations = starts.size ? Object.entries(readSnapshot().startNames)
    .filter(([, held]) => starts.get(held.project) === held.operationId) : [];
  return {
    revision: JSON.stringify(registrations),
    registered: registrations.some(({ row }) => row !== null),
    commit() {
      return projectCurationStore.patchRows(file, keys.length * 4 + reservations.length * 2, tx => {
        for (const { key, row } of registrations) {
          if (JSON.stringify(tx.get(key)) !== JSON.stringify(row)) return false;
        }
        for (const { key, row, project } of registrations) {
          if (row) tx.delete(key);
          const crown = `crown:${project}`;
          if (tx.get(crown)) tx.delete(crown);
        }
        for (const [name, held] of reservations) {
          const key = `start-name:${name}`;
          const current = tx.get(key)?.value as typeof held | undefined;
          if (current?.project === held.project && current.operationId === held.operationId) tx.delete(key);
        }
        return true;
      });
    },
  };
}

/** Crown or uncrown one project in a serialized transaction. */
export function setProjectCrown(project: string, crowned: boolean): boolean {
  const key = project.trim();
  if (!key) return false;
  try {
    return projectCurationStore.patchRows(curationFile(), 2, tx => {
      const rowKey = `crown:${key}`;
      const held = tx.get(rowKey);
      if (Boolean(held) === crowned) return true;
      if (crowned) tx.put({ key: rowKey, value: { project: key, order: Date.now() } }); else tx.delete(rowKey);
      return true;
    });
  } catch { return false; }
}

/** The name a project is stored under, or null when it cannot be one. */
export function projectDisplayNameFrom(name: string): string | null {
  const displayName = name.trim();
  return displayName && displayName.length <= 80 ? displayName : null;
}

/**
 * Register an operator-named project rooted at a directory. The identity is
 * minted exactly the way the scanner mints it for sessions running in that
 * directory (repository identity when the root is inside a git checkout,
 * directory identity otherwise), so later spawns group into this same project
 * with no extra mapping. `existingProjects` carries the canonical ids already
 * visible in the catalog; a duplicate identity is refused, never forked.
 */
export function createManualProject(
  name: string,
  root: string,
  existingProjects: ReadonlySet<string> = new Set(),
  options: CreateProjectOptions = {},
): CreateProjectResult {
  const displayName = projectDisplayNameFrom(name);
  if (!displayName) {
    return { ok: false, code: "INVALID_NAME", message: "project name must be 1-80 characters" };
  }
  const requested = root.trim();
  if (!requested) {
    return { ok: false, code: "INVALID_ROOT", message: "root must be a directory path" };
  }
  if (!path.isAbsolute(requested)) {
    return { ok: false, code: "RELATIVE_ROOT", message: "root must be an absolute directory path" };
  }
  /* One resolution, before anything is created, and it is what gets created:
     `boundedTarget` follows the path's links the way the kernel will and
     answers null when what it lands on is outside the roots. Everything below
     works on that answer, so no lexically normalized string is ever checked in
     place of the path `mkdirSync` receives (issue #1223). */
  const resolved = boundedTarget(requested, options.allowedRoots);
  if (!resolved) {
    return { ok: false, code: "OUTSIDE_ROOTS", message: "root is outside the known project directories" };
  }
  let stats: fs.Stats | null = null;
  try {
    stats = fs.statSync(resolved);
  } catch {
    if (!options.createMissingRoot) {
      return { ok: false, code: "MISSING_DIRECTORY", message: "directory does not exist" };
    }
    try {
      fs.mkdirSync(resolved, { recursive: true });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return { ok: false, code: "MKDIR_FAILED", message: detail };
    }
  }
  if (stats && !stats.isDirectory()) {
    return { ok: false, code: "INVALID_ROOT", message: "path does not point at a directory" };
  }
  const repositoryRoot = repositoryRootForPath(resolved);
  const identity = (repositoryRoot ? projectIdentityFromRepositoryRoot(repositoryRoot) : null)
    ?? projectIdentityFromDirectory(resolved);
  if (!identity) {
    return { ok: false, code: "INVALID_ROOT", message: "directory does not resolve to a project identity" };
  }
  const entry: ManualProject = { project: identity.project, displayName, root: repositoryRoot ?? resolved, createdAt: Math.floor(Date.now() / 1000) };
  try {
    return projectCurationStore.patchRows<CreateProjectResult>(curationFile(), options.projectStart?.nameReservation ? 4 : 2, tx => {
      const rowKey = `manual:${identity.project}`;
      if (existingProjects.has(identity.project) || tx.get(rowKey)) return { ok: false, code: "DUPLICATE_PROJECT", message: "a project with this identity already exists" };
      if (options.admitPlacement && !options.admitPlacement(identity.project)) {
        return { ok: false, code: "WORKSPACE_CONFLICT", message: "workspace access denied" };
      }
      options.projectStart?.assertCurrent();
      const reservation = options.projectStart?.nameReservation;
      const reservationKey = reservation && `start-name:${reservation.scope}:${reservation.key}`;
      if (reservationKey) {
        const held = (tx.get(reservationKey)?.value ?? null) as { project?: unknown; operationId?: unknown } | null;
        if (held && (held.project !== identity.project || held.operationId !== options.projectStart?.id))
          return { ok: false, code: "DUPLICATE_NAME", message: "a project with this name is already registered in the selected scope" };
        tx.put({ key: reservationKey, value: { project: identity.project, operationId: options.projectStart!.id } });
      }
      tx.put({ key: rowKey, value: { entry, registrationId: randomUUID(), order: Date.now(), ...(options.projectStart ? { projectStartId: options.projectStart.id } : {}) } });
      return { ok: true, entry };
    });
  } catch (error) {
    if (options.projectStart) throw error;
    return { ok: false, code: "STORE_ERROR", message: "could not persist the project" };
  }
}

export function resetProjectCurationForTests(): void {
  // Revision-keyed shared cache requires no local reset.
}
