import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { APP_DIR_NAMES } from "../../../bin/appDir.mjs";
import { CARD_FACT_PREFIX, taskMonitorRef } from "@/lib/monitor/cards";
import { AGENT_SANDBOX_DIRNAME } from "@/lib/runtime/agentConfigSandbox";
import { stateDir } from "@/lib/configDir";
import { ownerRunRoot } from "@/lib/externalRelay/runDirectory";
import { homeDirectory } from "@/lib/platformHome";
import type { OrchestratorSeat } from "@/lib/orchestrator/seatRecords";
import type { Pipeline } from "@/lib/pipelines/types";
import type { BoardTask } from "@/lib/tasks/types";
import type { ProjectCatalogEntry } from "@/lib/types";
import { directoryProjectId, isRepositoryProjectId } from "./identity";

export function projectServiceRoots() {
  const home = homeDirectory();
  const state = stateDir();
  const temporary = [os.tmpdir(), ...(process.platform === "win32" ? [] : ["/tmp", "/var/tmp"])];
  const cache = process.env.XDG_CACHE_HOME || path.join(home, ".cache");
  const internal = [
    path.join(state, "scratch"), path.join(state, "orchestrator", "handoff-digests"),
    ...temporary.map(root => path.join(root, AGENT_SANDBOX_DIRNAME)),
    ...APP_DIR_NAMES.map(name => path.join(cache, name)), path.dirname(ownerRunRoot()),
  ];
  // The relay creates runs under the physical path, including a cache
  // reached through a symlink. Retain the lexical roots after removal.
  for (const root of [ownerRunRoot(), ...internal]) {
    try {
      const physical = fs.realpathSync.native(root);
      if (physical !== root) internal.push(physical);
    } catch { /* No physical spelling available. */ }
  }
  return { internal, temporary, data: [process.env.XDG_STATE_HOME || path.join(home, ".local", "state"), cache] };
}

function within(folder: string, roots: string[]): boolean {
  return roots.some(root => {
    const relative = path.relative(root, folder);
    return relative === "" || (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative));
  });
}

/** Absence is conclusive only for a known location. An inaccessible mount
 * or a permission error must leave its projects reachable. */
export function folderMissing(folder: string): boolean {
  try { return !fs.statSync(folder).isDirectory(); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR";
  }
}

/** A scan records a reason to omit a row. A request can still show it on
 * evidence of ownership, without waiting for another transcript scan. */
export function projectListOmission(project: string, folder: string, roots: ReturnType<typeof projectServiceRoots>): ProjectCatalogEntry["listOmission"] {
  if (!path.isAbsolute(folder)) return;
  if (within(folder, roots.internal)) return "internal";
  // The scanner supplies repository roots, including cached roots whose
  // Git metadata is gone. For a plain cwd verify it belongs to this key.
  const directory = project.startsWith("dir-");
  if ((isRepositoryProjectId(project) || (directory && project === directoryProjectId(path.resolve(folder))))
    && folderMissing(folder)) return "missing";
  if (within(folder, roots.temporary) || (directory && within(folder, roots.data))) return "service";
}

/** When several checkout keys converge, a visible root keeps the project
 * visible. Internal runs cannot mask a genuine missing project with work. */
export function mergeListOmission(
  left: ProjectCatalogEntry["listOmission"],
  right: ProjectCatalogEntry["listOmission"],
): ProjectCatalogEntry["listOmission"] {
  if (!left || !right) return;
  if (left === "internal") return right;
  if (right === "internal") return left;
  return left === "service" || right === "service" ? "service" : left;
}

/** A pause alone says nothing about abandonment. Require a terminal
 * registry entry for the same generation and a definite missing file. */
export function seatKeepsProject(
  project: string,
  seat: Pick<OrchestratorSeat, "conversationId" | "path">,
  wakesEnabled: (key: string) => boolean,
  agentStatus: (conversationId: string, transcript: string) => string | undefined,
  transcriptGone: (transcript: string) => boolean,
): boolean {
  if (!project.startsWith("dir-") || !seat.conversationId || !seat.path || !path.isAbsolute(seat.path)) return true;
  try {
    return wakesEnabled(project) !== false || agentStatus(seat.conversationId, seat.path) !== "dead"
      || transcriptGone(seat.path) !== true;
  } catch { return true; }
}

/** Keep all entries in the catalog for search, pins and direct links. Only
 * the navigation summary consumes the remaining omission markers. */
export function retainOwnedProjects(
  entries: ProjectCatalogEntry[],
  registered: Iterable<string> | null,
  tasks: readonly Pick<BoardTask, "project" | "status" | "text" | "details">[],
  pipelines: readonly Pick<Pipeline, "project" | "state">[],
  canonical: (project: string) => string,
  emptySeats: ReadonlySet<string> = new Set(),
): ProjectCatalogEntry[] {
  const owned = new Set(registered);
  for (const task of tasks) {
    if (task.status === "done" || task.details?.startsWith(CARD_FACT_PREFIX) || taskMonitorRef(task)) continue;
    owned.add(canonical(task.project));
  }
  for (const lane of pipelines) if (lane.state !== "closed" && lane.state !== "completed") owned.add(canonical(lane.project));
  return entries.map(entry => {
    if (entry.listOmission === "internal") return entry;
    if (!registered || owned.has(entry.project)) {
      if (entry.listOmission === "missing") return { ...entry, listOmission: undefined, folderMissing: true };
      return entry.listOmission ? { ...entry, listOmission: undefined } : entry;
    }
    return emptySeats.has(entry.project) ? { ...entry, listOmission: "empty-seat" } : entry;
  });
}
