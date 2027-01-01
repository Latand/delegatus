"use client";

import { useCallback, useEffect, useMemo, useState } from "react";

import { PROJECT_REMOVED_EVENT, requestFilesRefresh } from "@/lib/filesEvents";
import { canonicalClientProject } from "@/lib/projects/clientAliases";
import type { ProjectCatalogEntry } from "@/lib/types";

export type CreateProjectOutcome =
  | { ok: true; project: string; root?: string }
  | {
    ok: false;
    code: string;
    message?: string;
    /** DUPLICATE_NAME: the project that already carries the name. `root` is
        null when it has no known folder. */
    project?: string;
    displayName?: string;
    root?: string | null;
    /** PARENT_IN_REPOSITORY: the projects folder the server refused. */
    parent?: string;
  };

export interface CreateProjectRequestOptions {
  /** Ask the server to mkdir a missing root before creating the project. */
  createRoot?: boolean;
  /** The workspace the new project joins; a team member must name one. */
  workspaceId?: string;
}

const NO_ALIASES = {};

export interface UseProjectCuration {
  /** Server crowns with this tab's optimistic toggles layered on top. */
  crownedProjects: ReadonlySet<string>;
  toggleCrown: (project: string, crowned: boolean) => void;
  createProject: (name: string, root: string | null, options?: CreateProjectRequestOptions) => Promise<CreateProjectOutcome>;
  /** Freshly created projects, overlaid until the server catalog carries them. */
  createdCatalog: ProjectCatalogEntry[];
}

/**
 * Client seam over the server-durable crown/create state. The server list in
 * the /api/files payload is authoritative; this hook only bridges the gap
 * between a click and the next poll — an optimistic override per toggled
 * project (dropped as soon as the server agrees, reverted on a failed POST)
 * and a catalog overlay for a just-created project so its rail row exists in
 * the same frame.
 */
export function useProjectCuration(
  serverCrowned: readonly string[],
  serverCatalog: readonly ProjectCatalogEntry[],
  aliases: Readonly<Record<string, string>> = NO_ALIASES,
): UseProjectCuration {
  const [overrides, setOverrides] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [createdCatalog, setCreatedCatalog] = useState<ProjectCatalogEntry[]>([]);

  useEffect(() => {
    const removed = (event: Event) => {
      const keys = new Set((event as CustomEvent<string[]>).detail.map(key => canonicalClientProject(key, aliases)));
      setCreatedCatalog(rows => rows.filter(row => !keys.has(canonicalClientProject(row.project, aliases))));
      setOverrides(rows => new Map([...rows].filter(([key]) => !keys.has(canonicalClientProject(key, aliases)))));
    };
    window.addEventListener(PROJECT_REMOVED_EVENT, removed);
    return () => window.removeEventListener(PROJECT_REMOVED_EVENT, removed);
  }, [aliases]);

  useEffect(() => {
    /* eslint-disable-next-line react-hooks/set-state-in-effect -- reconciling
       against the fresh server payload; the same-reference return below makes
       an already-settled state a render no-op, so nothing cascades. */
    setOverrides((previous) => {
      if (!previous.size) return previous;
      const next = new Map(previous);
      for (const [project, crowned] of previous) {
        if (serverCrowned.includes(project) === crowned) next.delete(project);
      }
      return next.size === previous.size ? previous : next;
    });
  }, [serverCrowned]);

  useEffect(() => {
    /* eslint-disable-next-line react-hooks/set-state-in-effect -- same
       server-payload reconciliation as the overrides above. */
    setCreatedCatalog((previous) => {
      if (!previous.length) return previous;
      const known = new Set(serverCatalog.map((entry) => canonicalClientProject(entry.project, aliases)));
      const next = previous.filter((entry) => !known.has(canonicalClientProject(entry.project, aliases)));
      return next.length === previous.length ? previous : next;
    });
  }, [serverCatalog, aliases]);

  const crownedProjects = useMemo(() => {
    const next = new Set(serverCrowned);
    for (const [project, crowned] of overrides) {
      if (crowned) next.add(project);
      else next.delete(project);
    }
    return next;
  }, [serverCrowned, overrides]);

  const toggleCrown = useCallback((project: string, crowned: boolean) => {
    setOverrides((previous) => new Map(previous).set(project, crowned));
    void fetch("/api/projects/crown", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ project, crowned }),
    }).then((response) => {
      if (response.ok) return;
      setOverrides((previous) => {
        const next = new Map(previous);
        next.delete(project);
        return next;
      });
    }).catch(() => {
      setOverrides((previous) => {
        const next = new Map(previous);
        next.delete(project);
        return next;
      });
    });
  }, []);

  const createProject = useCallback(async (name: string, root: string | null, options?: CreateProjectRequestOptions): Promise<CreateProjectOutcome> => {
    let response: Response;
    try {
      response = await fetch("/api/projects/create", {
        method: "POST",
        headers: { "content-type": "application/json" },
        /* No root is the name-only flow: the server picks and creates the folder. */
        body: JSON.stringify({
          name,
          ...(root === null ? {} : { root }),
          ...(root !== null && options?.createRoot ? { createRoot: true } : {}),
          ...(options?.workspaceId ? { workspaceId: options.workspaceId } : {}),
        }),
      });
    } catch {
      return { ok: false, code: "NETWORK" };
    }
    let payload: unknown = null;
    try {
      payload = await response.json();
    } catch {
      // error shape below covers the empty body
    }
    const record = payload && typeof payload === "object" ? payload as Record<string, unknown> : null;
    if (!response.ok || typeof record?.project !== "string") {
      return {
        ok: false,
        /* A gate refusal names itself in `code` (workspace_forbidden); a create
           refusal names itself in `error`. */
        code: typeof record?.code === "string" ? record.code : typeof record?.error === "string" ? record.error : "ERROR",
        message: typeof record?.message === "string" ? record.message : undefined,
        ...(typeof record?.project === "string" ? { project: record.project } : {}),
        ...(typeof record?.displayName === "string" ? { displayName: record.displayName } : {}),
        ...(typeof record?.root === "string" || record?.root === null ? { root: record.root as string | null } : {}),
        ...(typeof record?.parent === "string" ? { parent: record.parent } : {}),
      };
    }
    const entry: ProjectCatalogEntry = {
      project: record.project,
      displayName: typeof record.displayName === "string" ? record.displayName : record.project,
      projectRoot: typeof record.root === "string" ? record.root : undefined,
      smt: typeof record.createdAt === "number" ? record.createdAt : Math.floor(Date.now() / 1000),
      conversations: 0,
      registered: true,
    };
    setCreatedCatalog((previous) => [
      ...previous.filter((existing) => existing.project !== entry.project),
      entry,
    ]);
    /* The overlay gives the rail its row; the rest of the shell reads the new
       project's folder from the files feed, which would otherwise learn of it
       only on its next poll (#2167). */
    requestFilesRefresh();
    return { ok: true, project: entry.project, ...(entry.projectRoot ? { root: entry.projectRoot } : {}) };
  }, []);

  return { crownedProjects, toggleCrown, createProject, createdCatalog };
}
