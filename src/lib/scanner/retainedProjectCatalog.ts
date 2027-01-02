import type { ProjectCatalogEntry } from "@/lib/types";

/*
 * The project catalog this process already holds in memory. The scan cache
 * registers the reader; a name lookup reads it from here, so it can neither
 * start a scan nor load a stored one, and a module that only needs names does
 * not import the scanner. Null until a scan was retained, and in a process
 * without a scan cache.
 */
type Catalog = readonly Pick<ProjectCatalogEntry, "project" | "displayName" | "projectRoot">[];

const holder = globalThis as typeof globalThis & { __delegatusRetainedProjectCatalog?: () => Catalog | null };

export function registerRetainedProjectCatalog(read: () => Catalog | null): void {
  holder.__delegatusRetainedProjectCatalog = read;
}

export function retainedProjectCatalog(): Catalog | null {
  return holder.__delegatusRetainedProjectCatalog?.() ?? null;
}
