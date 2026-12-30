import path from "node:path";

import { distinctLabels, projectTitle, readableProjectName } from "@/lib/displayNames";
import { translate, type Locale } from "@/lib/i18n/core";
import { shortId } from "@/lib/shortIds";
import { retainedProjectCatalog } from "@/lib/scanner/retainedProjectCatalog";
import { projectAliasResolver, projectAliasSnapshot, recordedProjectRemotes } from "./aliases";
import { projectCurationSnapshot } from "./curation";
import { repositoryDisplayName, UNRESOLVED_PROJECT_NAME } from "./identity";
import { isLegatusProject } from "./serviceProject";
import { presentationName, projectPresentationSnapshot } from "./presentation";

/*
 * The one rule for a project's name on the server: the name the operator set,
 * the stored alias name, the manual project's name, the scanner's name, the
 * recorded remote's repository name, the folder's name. Text a person reads
 * takes `projectLabelOf`, whose last resort is "Unnamed project" in the
 * reader's language; a key is never the answer.
 */

export interface ProjectNamer {
  /** The project's name, or null when nothing names it. */
  name(project: string): string | null;
  label(project: string, locale: Locale): string;
  /** The project's folder, when one is recorded. */
  root(project: string): string | null;
  /** Every project a source names. */
  projects(): string[];
}

/** An unreadable store loses its names and no others. */
function read<T>(source: () => T, absent: T): T {
  try { return source(); } catch { return absent; }
}

/** One snapshot of every source, for naming several projects. It reads the
 * catalog already in memory: naming never scans or loads a stored catalog.
 * `scan: false` leaves that catalog out, for a name two processes must agree
 * on: only the Viewer holds a scan. */
export function projectNamer({ scan = true }: { scan?: boolean } = {}): ProjectNamer {
  const aliases = read(projectAliasSnapshot, { aliases: {}, displayNames: {} });
  const canonical = projectAliasResolver(aliases);
  const presentation = read(projectPresentationSnapshot, {});
  const byProject = <T>(rows: readonly (readonly [string, T | null | undefined])[]) => {
    const values = new Map<string, T>();
    for (const [key, value] of rows) if (value && canonical(key) === key) values.set(key, value);
    for (const [key, value] of rows) if (value && !values.has(canonical(key))) values.set(canonical(key), value);
    return values;
  };
  const manual = read(() => projectCurationSnapshot().manualProjects, []);
  const catalog = scan ? read(retainedProjectCatalog, null) ?? [] : [];
  const manualNames = byProject(manual.map(row => [row.project, readableProjectName(row.displayName)]));
  const catalogNames = byProject(catalog.map(row => [row.project,
    row.displayName === UNRESOLVED_PROJECT_NAME ? null : readableProjectName(row.displayName)]));
  const roots = byProject([...manual.map(row => [row.project, row.root] as const), ...catalog.map(row => [row.project, row.projectRoot] as const)]);
  const remotes = byProject(Object.entries(read(recordedProjectRemotes, {})));
  const root = (project: string) => roots.get(canonical(project)) ?? null;
  const name = (project: string) => {
    const key = canonical(project.trim());
    const folder = root(key);
    const remote = remotes.get(key);
    return projectTitle(key, presentationName(presentation[key], "", folder), aliases.displayNames[key], manualNames.get(key),
      catalogNames.get(key), remote && repositoryDisplayName(remote.replace(/\.git$/u, "")), folder && path.basename(folder.replaceAll("\\", "/")));
  };
  const projects = () => [...new Set([...[presentation, aliases.displayNames].flatMap(names => Object.keys(names).map(canonical)),
    ...manualNames.keys(), ...catalogNames.keys(), ...remotes.keys(), ...roots.keys()])];
  return { name, root, projects, label: (project, locale) => name(project) ?? translate(locale, "dash.projectUnnamed") };
}

export function projectLabelOf(project: string, locale: Locale): string {
  return projectNamer().label(project, locale);
}

/** How an English refusal names a project: its name, then the short key an
 * agent can use, which stays when the name changes. A key that is its own
 * name, and the service seat's name, stand alone. */
export function projectReference(project: string, namer: ProjectNamer = projectNamer()): string {
  const label = namer.label(project, "en");
  return label === project || isLegatusProject(project) ? label : `${label} (${shortId(project)})`;
}

/** Names the projects one text mentions, two that share a name told apart. */
export function projectNamesIn(projects: readonly (string | null | undefined)[], locale: Locale): (project: string) => string {
  const labels = distinctProjectLabels(projects.filter((project): project is string => Boolean(project)), locale);
  return project => labels.get(project) ?? projectLabelOf(project, locale);
}

/** Labels for one list, each at most `max` characters, no two alike. */
export function distinctProjectLabels(projects: readonly string[], locale: Locale, max?: number): Map<string, string> {
  const namer = projectNamer();
  const rows = [...new Set(projects)].map(project => ({ project,
    displayName: namer.label(project, locale).replace(/[\x00-\x1f\x7f]/g, " ").trim() || translate(locale, "dash.projectUnnamed") }));
  return distinctLabels(rows, namer.root, max);
}
