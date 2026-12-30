"use client";

import { useMemo } from "react";

import { projectNamesakePlaces } from "@/lib/displayNames";
import { useLocale } from "@/lib/i18n";
import type { Pipeline } from "@/lib/pipelines/types";
import { isLegatusProject } from "@/lib/projects/serviceProject";
import type { FileEntry, ProjectCatalogEntry } from "@/lib/types";
import type { Workflow } from "@/lib/workflows/types";

import { buildProjectSummaries } from "../projectModel";
import type { Fleet } from "./fleet";

export interface SidebarProjectsInput {
  files: FileEntry[];
  /** Unix seconds. */
  now: number;
  projectCatalog: ProjectCatalogEntry[];
  projectDisplayNames?: Readonly<Record<string, string>>;
  /** Active workflows and lanes: their projects stay listed before any transcript of theirs exists. */
  pipelines: Pipeline[];
  workflows: Workflow[];
  /** Each project's folder, beside the catalog's own, for the rename dialog and for namesakes. */
  projectCwds?: Readonly<Record<string, string>>;
  fleet: Fleet;
}

const NO_NAMES: Readonly<Record<string, string>> = {};

/** Each project's folder: the catalog's, else the last one known. */
export function projectRoots(projectCatalog: readonly ProjectCatalogEntry[], projectCwds: Readonly<Record<string, string>> = NO_NAMES): Map<string, string> {
  const known = new Map<string, string>();
  for (const entry of projectCatalog) if (entry.projectRoot) known.set(entry.project, entry.projectRoot);
  for (const [project, cwd] of Object.entries(projectCwds)) if (!known.has(project)) known.set(project, cwd);
  return known;
}

/** Every project a person can go to, with the folder of each and the place that tells namesakes apart: the sidebar's list and the New agent window's picker. */
export function useSidebarProjects({ files, now, projectCatalog, projectDisplayNames = NO_NAMES, pipelines, workflows, projectCwds, fleet }: SidebarProjectsInput) {
  const { t } = useLocale();
  const summaries = useMemo(
    () => buildProjectSummaries(files, now, workflows, projectCatalog, pipelines, projectDisplayNames, fleet.formsByProject, fleet.workingByProject, t)
      .filter(({ project }) => !isLegatusProject(project)),
    [files, now, workflows, projectCatalog, pipelines, projectDisplayNames, fleet, t],
  );
  const roots = useMemo(() => projectRoots(projectCatalog, projectCwds), [projectCatalog, projectCwds]);
  const places = useMemo(() => projectNamesakePlaces(summaries, roots), [summaries, roots]);
  return { summaries, roots, places };
}
