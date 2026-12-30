import { isLegatusProject } from "@/lib/projects/serviceProject";
import type { FileEntry } from "@/lib/types";

/*
 * Presentation names (issue #345, mobile audit finding 3).
 *
 * The canonical project key is derived from repository identity, and a
 * Viewer-spawned session's fallback title is the head of its machine-authored
 * spawn prompt. Both are load-bearing identity — grouping, routing, ownership,
 * lineage and search all key on them — but neither is a name a person should
 * read: `-agents-tools-live-log-viewer-next` starts with a dash, «You are the
 * Orchestrator. Drive work…» is a prompt, not a title.
 *
 * This module is the single presentation layer over those identifiers. Every
 * function is pure and display-only: callers keep the canonical value for
 * keys, handlers, comparisons and search, and pass only the RENDERED text
 * through here. Nothing on disk or in the read model's identity fields ever
 * changes, so live and deleted worktrees of the same repo (which resolve to
 * the same canonical key) always present the same name.
 */

/** Dashed slug prefixes of known repo containers whose remainder is the repo
    name itself. `~/.agents/tools/<repo>` encodes (after the home prefix is
    stripped) as `-agents-tools-<repo>` — the leading-dash project of the
    audit. Mirrors the repo roots `scanner/describe.ts` recognizes. */
const CONTAINER_SLUG_PREFIXES = ["-agents-tools-"];

/** The service seat's project has one name in every language. */
const LEGATUS_NAME = "Legatus";

/** The name to show: the stored one when a person can read it, else the
    readable form of the key. */
export function projectDisplayName(project: string, displayName?: string): string {
  if (isLegatusProject(project)) return LEGATUS_NAME;
  return readableProjectName(displayName) ?? projectSpelling(project);
}

/**
 * The text a project is matched by: the stored name exactly as stored, even a
 * key or a placeholder, else the readable form of the key. A known container
 * prefix is dropped to leave the repo name; any other leading-dash slug at
 * least loses the dashes. Everything already readable (plain repo names, the
 * home project, "other") passes through untouched. Never returns an empty
 * string. Selection reads this one, so a change to what is shown
 * (`projectDisplayName`) never changes which project a name selects.
 */
export function projectSpelling(project: string, storedName?: string): string {
  if (storedName?.trim()) return storedName.trim();
  if (project === "project_unresolved") return "Unresolved project";
  for (const prefix of CONTAINER_SLUG_PREFIXES) {
    if (project.startsWith(prefix) && project.length > prefix.length) {
      return project.slice(prefix.length);
    }
  }
  const undashed = project.replace(/^-+/, "");
  return undashed || project;
}

/** A canonical key that is an identity hash rather than anything a person
    can read: `repo-<hex>` and `dir-<hex>` (`src/lib/projects/identity.ts`).
    Such a key is never rendered as a title (#2071). */
const OPAQUE_PROJECT_KEY = /^(?:repo|dir)-[0-9a-f]{16,}$/;

export function isOpaqueProjectKey(project: string): boolean {
  return OPAQUE_PROJECT_KEY.test(project);
}

/** A stored name a person can read, or null. The scanner names a project it
    could not name after its key, and an older record may hold the English
    placeholder: neither is a name. */
export function readableProjectName(name: string | null | undefined): string | null {
  const text = name?.trim();
  return text && !isOpaqueProjectKey(text) && !isLegatusProject(text) && text !== "Unnamed project" ? text : null;
}

/**
 * The title a header shows for a project (#2071): the first readable name of
 * those given, best first (the live display name, then the name this browser
 * remembered from an earlier answer), then the readable form of the key. An
 * opaque key has no readable form, so the answer is null and the caller draws
 * a placeholder (while loading) or `projectLabel`'s copy (once the catalog is
 * certified) instead of the key.
 */
export function projectTitle(project: string, ...names: (string | null | undefined)[]): string | null {
  if (isLegatusProject(project)) return LEGATUS_NAME;
  for (const name of names) {
    const readable = readableProjectName(name);
    if (readable) return readable;
  }
  return isOpaqueProjectKey(project) ? null : projectDisplayName(project);
}

/** What every surface draws for a project: its title, else "Unnamed project"
    in the reader's language. Never a key. */
export function projectLabel(t: (key: "dash.projectUnnamed") => string, project: string, ...names: (string | null | undefined)[]): string {
  return projectTitle(project, ...names) ?? t("dash.projectUnnamed");
}

/**
 * Where each of several same-named projects lives (#37): two folders called
 * `new-chat` are two projects, and their rows would read alike. The answer is
 * the shortest end of the project's path that none of its namesakes shares,
 * without the folder's own name when that is the name shown. A project whose
 * name is its own, or whose folder is unknown, gets none.
 */
export function projectNamesakePlaces(
  projects: readonly { project: string; displayName: string }[],
  roots: ReadonlyMap<string, string>,
): Map<string, string> {
  const same = (name: string) => name.normalize("NFC").toLowerCase();
  const namesakes = new Map<string, { project: string; parts: string[] }[]>();
  for (const { project, displayName } of projects) {
    const parts = (roots.get(project) ?? "").split(/[\\/]+/).filter(Boolean);
    if (parts.length && same(parts.at(-1)!) === same(displayName)) parts.pop();
    const group = namesakes.get(same(displayName)) ?? [];
    group.push({ project, parts });
    namesakes.set(same(displayName), group);
  }
  const places = new Map<string, string>();
  for (const group of namesakes.values()) {
    if (group.length < 2) continue;
    for (const { project, parts } of group) {
      const end = (of: string[], depth: number) => of.slice(-depth).join("/");
      let depth = 1;
      while (depth < parts.length && group.some((other) => other.project !== project && end(other.parts, depth) === end(parts, depth))) depth += 1;
      if (parts.length) places.set(project, end(parts, depth));
    }
  }
  return places;
}

const HINT_MAX = 40;

/**
 * Labels for a list with no second line: a name two projects share takes the
 * place that tells their folders apart (`projectNamesakePlaces`), or a number
 * when no folder does. `max` cuts a long name before the hint. Numbers follow
 * the keys' order, so the list's own order never moves them.
 */
export function distinctLabels(
  rows: readonly { project: string; displayName: string }[],
  rootOf: (project: string) => string | null,
  max = Infinity,
): Map<string, string> {
  const roots = new Map(rows.flatMap(({ project }) => { const root = rootOf(project); return root ? [[project, root] as const] : []; }));
  const places = projectNamesakePlaces(rows, roots);
  const taken = new Set<string>();
  const labels = new Map<string, string>();
  for (const { project, displayName } of [...rows].sort((a, b) => a.project < b.project ? -1 : 1)) {
    const place = [...(places.get(project) ?? "")].slice(-HINT_MAX).join("");
    for (let number = 1; !labels.has(project); number += 1) {
      const hint = `${place ? ` · ${place}` : ""}${number > 1 ? ` (${number})` : ""}`;
      const label = [...displayName].slice(0, Math.max(1, max - [...hint].length)).join("") + hint;
      const folded = label.normalize("NFC").toLowerCase();
      if (taken.has(folded)) continue;
      taken.add(folded);
      labels.set(project, label);
    }
  }
  return labels;
}

/**
 * Rail-filter predicate: a query matches a project when it matches the
 * canonical key OR the presented name OR the place drawn beside a shared name,
 * so typing what the row shows works while key-based muscle memory keeps
 * working. An empty query matches all.
 */
export function projectMatchesQuery(project: string, query: string, displayName?: string, place?: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [project, projectDisplayName(project, displayName), place ?? ""].some((text) => text.toLowerCase().includes(q));
}

/** Built-in role names (lib/roles/defaults) accepted even when a legacy
    scaffold spells them lowercase («You are the reviewer in an
    implement-review loop…»). */
const KNOWN_ROLE_WORDS = new Set([
  "orchestrator",
  "reviewer",
  "builder",
  "architect",
  "cleaner", "maintainer",
  "prod-auditor",
  "deployer",
  "merger",
  "verifier",
  "issue-reporter",
  "visual-critic",
]);

/** A role word is a single capitalized token («Orchestrator», «Prod-auditor»)
    or a known built-in role name in any case. */
function roleWordOf(descriptor: string): string | null {
  const word = descriptor.split(" ").filter(Boolean).at(-1) ?? "";
  if (/^[A-Z][A-Za-z-]{1,24}$/.test(word)) return word;
  if (KNOWN_ROLE_WORDS.has(word.toLowerCase())) return word[0]!.toUpperCase() + word.slice(1);
  return null;
}

/**
 * Compact display title for a session whose title is a raw spawn-prompt
 * scaffold: «You are a Builder in tdd mode. Implement…» → «Builder — tdd»,
 * «You are the Orchestrator. Drive work…» → «Orchestrator». Returns null for
 * anything that does not look like a role scaffold — a human-authored title,
 * a conversational «You are right, …» with no role word, or a bare «You are
 * the X» with no directive after it — so callers fall back to the raw title.
 */
export function rolePromptDisplayTitle(title: string): string | null {
  const head = /^You are (?:the |an? )?([^.,:]{1,60}?)[.,:]/.exec(title);
  if (!head || !title.slice(head[0].length).trim()) return null;
  let descriptor = head[1]!.trim();
  let mode: string | null = null;
  const inClause = descriptor.indexOf(" in ");
  if (inClause > 0) {
    const context = descriptor.slice(inClause + " in ".length).trim();
    descriptor = descriptor.slice(0, inClause).trim();
    const modeMatch = /^(\S+) mode$/.exec(context);
    /* An unresolved template placeholder ({{mode}}) is not a mode. */
    if (modeMatch && !modeMatch[1]!.includes("{")) mode = modeMatch[1]!;
  }
  const role = roleWordOf(descriptor);
  if (!role) return null;
  return mode ? `${role} — ${mode}` : role;
}

/**
 * Read-model overlay: replaces spawn-scaffold titles with their compact role
 * form. Runs AFTER the durable role-title overlay (issue #325) — a worker
 * with a durable role and an owning task already carries «subject — role» and
 * no longer matches the scaffold shape — so this is the fallback for
 * prompt-only sessions: legacy spawns without durable lineage and fresh role
 * spawns not yet claimed by a task. A user rename (signalled by a preserved
 * `autoTitle`) keeps final precedence; the compact form then only replaces
 * its Reset base. Native transcripts are never rewritten.
 */
export function overlayPromptDisplayTitles(files: FileEntry[]): void {
  for (const file of files) {
    if (file.engine !== "claude" && file.engine !== "codex") continue;
    if (file.autoTitle !== undefined) {
      const compact = rolePromptDisplayTitle(file.autoTitle);
      if (compact) file.autoTitle = compact;
      continue;
    }
    const compact = rolePromptDisplayTitle(file.title);
    if (compact) file.title = compact;
  }
}
