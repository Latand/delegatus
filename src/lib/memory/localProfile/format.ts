import type { ProfileLanguage } from "./contract";
import { isDeepStrictEqual } from "node:util";
import descriptor from "../../../../bin/memory-profile-format.json";
import { SWARM_ROLE_IDS } from "../swarmPack";
import { RULE_MAX_CHARS, WHY_MAX_CHARS } from "../roleTypes";

export const PROFILE_REF = descriptor.ref;
export const ruleId = /^r_[a-f0-9]{16}$/u;
export const projectKey = /^(?:repo|dir)-[a-f0-9]{32}$/u;
const roleIds = new Set<string>(SWARM_ROLE_IDS);

export class ProfileError extends Error {
  constructor(readonly code: string, readonly status: number, readonly file?: string) { super(code); }
}

export interface ProfileRule { id: string; scope: string; rule: string; why: string }
export type ProjectNames = Record<string, { name: string; kind: "repo" | "dir" }>;
export function manifest(name: string, language: ProfileLanguage, projects: ProjectNames) {
  return { format: descriptor.format, version: descriptor.version, visibility: "private" as const, name, language, projects };
}

function line(value: unknown, max: number, empty = false): value is string {
  return typeof value === "string" && (empty || !!value.trim()) && !value.includes("\0") && !/[\r\n\u2028\u2029]/u.test(value) && [...value].length <= max;
}

export function profileName(value: unknown): value is string { return line(value, 160); }

// A project label is a JSON value. Presentation settings permit embedded line breaks.
function projectName(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && [...value].length <= 512;
}

function fields(value: unknown, names: string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === names.length && names.every(key => Object.hasOwn(value, key));
}

export function parseManifest(text: string) {
  const invalid = () => new ProfileError("invalid_file", 422, "profile.json");
  let data: unknown;
  try { data = JSON.parse(text); } catch { throw invalid(); }
  if (!fields(data, ["name", "language", "format", "version", "visibility", "projects"])) throw invalid();
  if (data.format === descriptor.format && typeof data.version === "number" && data.version > descriptor.version)
    throw new ProfileError("newer_format", 422, "profile.json");
  if (data.format !== descriptor.format || data.version !== descriptor.version || data.visibility !== "private"
    || !profileName(data.name) || (data.language !== "en" && data.language !== "uk")
    || !data.projects || typeof data.projects !== "object" || Array.isArray(data.projects)) throw invalid();
  const projects: ProjectNames = {};
  for (const [key, item] of Object.entries(data.projects)) {
    if (!projectKey.test(key) || !fields(item, ["name", "kind"]) || !projectName(item.name)
      || (item.kind !== "repo" && item.kind !== "dir") || !key.startsWith(item.kind + "-")) throw invalid();
    projects[key] = { name: item.name, kind: item.kind };
  }
  return manifest(data.name, data.language, projects);
}

/** Reconcile independently changed fields and project entries, including removals. */
export function mergeManifests(base: ReturnType<typeof parseManifest>, local: typeof base, remote: typeof base) {
  function entry<T>(prior: T, here: T, there: T): T {
    if (isDeepStrictEqual(here, prior) || isDeepStrictEqual(here, there)) return there;
    if (isDeepStrictEqual(there, prior)) return here;
    throw new ProfileError("profile_merge_required", 503);
  }
  const projects: ProjectNames = {};
  for (const key of [...new Set([...Object.keys(local.projects), ...Object.keys(remote.projects)])].sort()) {
    const value = entry(base.projects[key], local.projects[key], remote.projects[key]);
    if (value) projects[key] = value;
  }
  return manifest(entry(base.name, local.name, remote.name), entry(base.language, local.language, remote.language), projects);
}

/** Unsupported, personal and shipped scopes have no projection path. */
export function scopeDirectory(scope: string): string | null {
  if (scope === "machine") return scope;
  const [level, project, role, ...extra] = scope.split(":");
  if (level === "project" && !role && scope === `project:${project}` && projectKey.test(project)) return `projects/${project}`;
  if (level !== "role" || !roleIds.has(role) || extra.length) return null;
  if (project === "*") return `roles/${role}/all-projects`;
  return projectKey.test(project) ? `roles/${role}/projects/${project}` : null;
}

export function validProfileRule(row: unknown): row is ProfileRule {
  return fields(row, ["id", "scope", "rule", "why"]) && typeof row.id === "string" && ruleId.test(row.id)
    && typeof row.scope === "string" && scopeDirectory(row.scope) !== null
    && line(row.rule, RULE_MAX_CHARS) && line(row.why, WHY_MAX_CHARS, true);
}

export function parseRule(file: string, bytes: string): ProfileRule {
  const invalid = () => new ProfileError("invalid_file", 422, file);
  const parts = file.split("/");
  const name = parts.pop();
  const [root, key, sub, project] = parts;
  let scope: string;
  if (root === "machine") scope = root;
  else if (root === "projects") scope = `project:${key}`;
  else if (root === "roles") scope = `role:${sub === "all-projects" ? "*" : project}:${key}`;
  else throw invalid();
  if (scopeDirectory(scope) !== parts.join("/")) throw invalid();
  const lines = bytes.split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (lines.length !== 5 || lines[0] !== "---" || lines[3] !== "---") throw invalid();
  const header = lines.slice(1, 3);
  const id = header.find(field => field.startsWith("id: "))?.slice(4);
  const raw = header.find(field => field.startsWith("why: "))?.slice(5);
  if (!id || raw === undefined || name !== id + ".md") throw invalid();
  let why: unknown = raw;
  // Writers quote the scalar so punctuation and leading spaces round trip.
  // The design's plain, single-line example is also a valid input.
  if (raw.startsWith('"')) {
    try { why = JSON.parse(raw); } catch { throw invalid(); }
  }
  const row = { scope, id, rule: lines[4], why };
  if (!validProfileRule(row)) throw invalid();
  return row;
}

export function writeRule(scope: string, row: Pick<ProfileRule, "id" | "why" | "rule">) {
  const path = `${scopeDirectory(scope)}/${row.id}.md`;
  const text = `---\nid: ${row.id}\nwhy: ${JSON.stringify(row.why)}\n---\n${row.rule}\n`;
  parseRule(path, text);
  return { path, text };
}

/** Decode a complete tree as one unit. A duplicate id would otherwise silently
    overwrite its first level when a consumer indexes rules by id. */
export function parseProfileTree(files: Iterable<readonly [string, string]>) {
  const rules = new Map<string, ProfileRule>();
  let profile: ReturnType<typeof parseManifest> | null = null;
  for (const [path, text] of files) {
    if (path === "profile.json") {
      if (profile) throw new ProfileError("invalid_file", 422, path);
      profile = parseManifest(text);
    } else {
      const rule = parseRule(path, text);
      if (rules.has(rule.id)) throw new ProfileError("invalid_file", 422, path);
      rules.set(rule.id, rule);
    }
  }
  if (!profile) throw new ProfileError("invalid_file", 422, "profile.json");
  for (const row of rules.values()) {
    const project = row.scope.split(":")[1];
    if (project && project !== "*" && !Object.hasOwn(profile.projects, project)) {
      throw new ProfileError("invalid_file", 422, `${scopeDirectory(row.scope)}/${row.id}.md`);
    }
  }
  return { profile, rules };
}
