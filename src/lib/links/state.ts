import { sharedLinkState } from "./runtimeState";
import { createHash, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { writeJsonDurably } from "@/lib/state/durableJson";
import { statePath } from "@/lib/configDir";
import { canonicalProject, recordedProjectRemote, recordedProjectRemotes } from "@/lib/projects/aliases";

import { scheduleSharedForgeRenames } from "@/lib/projects/forgeRename";

export type Scope = "board:sync";
export type SharedProject = { key: string; name: string };
export function isSharedProject(value: unknown): value is SharedProject {
  if (!object(value)) return false;
  return typeof value.key === "string" && /^repo-[0-9a-f]{32}$/.test(value.key) &&
    typeof value.name === "string" && value.name.length > 0 && value.name.length <= 64 &&
    !/[/\\\x00-\x1f\x7f]/.test(value.name);
}
export type Shared = { v: 1; all: boolean; projects: string[] };
export type LegatusPermission = { legatus?: boolean; legatusRevision?: number };
/** Only the local owner sets this ceiling. Missing on pre-existing and manual links. */
export type LinkAccess = LegatusPermission & { allowedProjects?: string[] };
export function validAccess(row: LinkAccess): boolean {
  return (row.allowedProjects === undefined || (Array.isArray(row.allowedProjects) &&
    row.allowedProjects.every(key => typeof key === "string" && /^repo-[0-9a-f]{32}$/.test(key)))) &&
    (row.legatus === undefined || typeof row.legatus === "boolean") &&
    (row.legatusRevision === undefined || (Number.isSafeInteger(row.legatusRevision) && row.legatusRevision > 0));
}
export type PairCode = LinkAccess & { id: string; hash: string; expires: number; attempts: number; failures: number[]; scopes: Scope[]; used: boolean; burned?: boolean;
  /** Set on a code one confirmed link request collected (M.14). */
  origin?: string; install?: string; share?: string[]; request?: string; challenge?: string; redeemed?: string };
export type Grant = LinkAccess & { origin?: string; pendingUntil?: number; lastCall?: number | null; syncError?: string | null; syncDetail?: string; id: string; hash: string; install: string; label: string; scopes: Scope[]; created: number; lastUsed: number | null; requests: number; days?: Record<string, number>; movedAt: number | null; flushedAt: number | null };
export type Link = LinkAccess & { publicOnly?: boolean; id: string; url: string; token: string; grantId: string; install: string; label: string; store: string; state: "active" | "failing" | "revoked"; lastCall: number | null; error: string | null;
  /** The limit, field or cause behind `error`, when there is one to name. */
  detail?: string };
type Grants = { v: 1; codes: PairCode[]; grants: Grant[] };
type Peers = { v: 1; peers: Link[]; previousOrigins?: string[] };

const memoryCounts = sharedLinkState("state.memoryCounts", () => new Map<string, { requests: number; lastUsed: number; days: Record<string, number>; movedAt: number | null; flushedAt: number | null }>());
export const linkFile = (name: "grants" | "peers" | "shared") => statePath(`links/${name}.json`);
export const sha = (value: string) => createHash("sha256").update(value).digest("hex");

function read<T>(file: string, fallback: T, valid: (value: unknown) => value is T): T {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!valid(parsed)) throw new Error(`malformed ${path.basename(file)}`);
    return parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw error;
  }
}

export function atomicWrite(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeJsonDurably(file, value, { space: 0 });
}

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const grantsValid = (value: unknown): value is Grants => object(value) && value.v === 1 && Array.isArray(value.codes) && Array.isArray(value.grants);
const peersValid = (value: unknown): value is Peers => object(value) && value.v === 1 && Array.isArray(value.peers);
const sharedValid = (value: unknown): value is Shared => object(value) && value.v === 1 && typeof value.all === "boolean" && Array.isArray(value.projects) && value.projects.every((project) => typeof project === "string");

// Keep the v1 arrays readable on downgrade. Old readers must never see a
// credential whose project restrictions they cannot enforce.
function limitedRows<T extends LinkAccess>(rows?: T[]): T[] {
  if (rows === undefined) return [];
  if (!Array.isArray(rows) || !rows.every(row => row?.allowedProjects !== undefined && validAccess(row))) {
    throw new Error("malformed limited link");
  }
  return rows;
}
// Earlier limited links recorded the review choice without a permission
// revision. Keep those links off until the owner uses the switch.
function limitedLinks<T extends Link | Grant>(rows?: T[]): T[] {
  return limitedRows(rows).map(row => row.legatus === true && !row.legatusRevision
    ? { ...row, legatus: false } : row);
}
const limited = (row: LinkAccess) => row.allowedProjects !== undefined;
const ordinary = (row: LinkAccess) => !limited(row);

export function readGrants(): Grants {
  const file: Grants & { limitedCodes?: PairCode[]; limitedGrants?: Grant[] } =
    read(linkFile("grants"), { v: 1, codes: [], grants: [] }, grantsValid);
  file.codes.push(...limitedRows(file.limitedCodes));
  file.grants.push(...limitedLinks(file.limitedGrants));
  // A caller lost before saving its peer cannot leave a permanent grant.
  // Manual and existing links have no pending deadline.
  const now = Date.now();
  file.grants = file.grants.filter(grant => grant.pendingUntil === undefined || grant.pendingUntil > now);
  return { v: 1, codes: file.codes, grants: file.grants };
}
export function writeGrants({ codes, grants }: Grants): void {
  atomicWrite(linkFile("grants"), { v: 1, codes: codes.filter(ordinary), grants: grants.filter(ordinary),
    limitedCodes: codes.filter(limited), limitedGrants: grants.filter(limited) });
}
export function readPeers(): Peers {
  const { limitedPeers, ...file }: Peers & { limitedPeers?: Link[] } = read(linkFile("peers"), { v: 1, peers: [] }, peersValid);
  file.peers.push(...limitedLinks(limitedPeers));
  return file;
}
export function writePeers({ peers, previousOrigins }: Peers): void {
  atomicWrite(linkFile("peers"), { v: 1, peers: peers.filter(ordinary), limitedPeers: peers.filter(limited), previousOrigins });
}
export function previouslyLinked(origin: string): boolean {
  const file = readPeers();
  return file.peers.some(peer => peer.url === origin) || !!file.previousOrigins?.includes(sha(origin));
}
export function readShared(): Shared { return read(linkFile("shared"), { v: 1, all: false, projects: [] }, sharedValid); }

/** A repo key alone cannot prove a network remote: local and file remotes use the same shape. */
export function shareable(key: string): boolean {
  if (!/^repo-[0-9a-f]{32}$/.test(key)) return false;
  const remote = recordedProjectRemote(key);
  if (!remote || remote.startsWith("file:") || remote.startsWith("local:")) return false;
  return `repo-${sha(remote).slice(0, 32)}` === key;
}

export function setShared(next: Shared): Shared {
  if (!sharedValid(next) || next.projects.length > 10_000 || next.projects.some((key) => !shareable(key))) throw new Error("cannot-share");
  const normalized: Shared = { v: 1, all: next.all, projects: [...new Set(next.projects)].sort() };
  const current = readShared();
  if (JSON.stringify(normalized) !== JSON.stringify(current)) atomicWrite(linkFile("shared"), normalized);
  scheduleSharedForgeRenames(normalized.all ? Object.keys(recordedProjectRemotes()).filter(shareable) : normalized.projects);
  return normalized;
}

export function patchShared(change: unknown): Shared {
  if (!object(change)) throw new Error("cannot-share");
  const current = readShared();
  if (Object.keys(change).length === 1 && typeof change.all === "boolean") return setShared({ ...current, all: change.all });
  if (Object.keys(change).length === 2 && typeof change.project === "string" && typeof change.enabled === "boolean" && shareable(change.project)) {
    return setShared({ ...current, projects: change.enabled ? [...current.projects.map(canonicalProject), canonicalProject(change.project)] : current.projects.filter((key) => canonicalProject(key) !== canonicalProject(change.project as string)) });
  }
  throw new Error("cannot-share");
}

export function projectsFor(access: LinkAccess, projects = sharedProjects()): SharedProject[] {
  if (!limited(access)) return projects;
  const allowed = new Set(access.allowedProjects);
  return projects.filter(project => allowed.has(project.key));
}

export function changeLinkProject(side: "grant" | "peer", id: string, project: string, enabled: boolean) {
  const save = (row: (LinkAccess & { id: string }) | undefined) => {
    if (!row?.allowedProjects || !sharedProjects().some(p => p.key === project)) throw new Error("cannot-share");
    const keys = new Set(row.allowedProjects);
    if (enabled) keys.add(project); else keys.delete(project);
    row.allowedProjects = [...keys].sort();
  };
  if (side === "grant") {
    const file = readGrants();
    save(file.grants.find(row => row.id === id));
    writeGrants(file);
  } else {
    const file = readPeers();
    save(file.peers.find(row => row.id === id && row.state !== "revoked"));
    writePeers(file);
  }
}

export function sharedProjects(schedule = true): SharedProject[] {
  const settings = readShared();
  const keys = settings.all ? Object.keys(recordedProjectRemotes()) : settings.projects;
  if (schedule) scheduleSharedForgeRenames(keys.filter(shareable));
  return [...new Set(keys.map(canonicalProject))].filter(shareable).sort().map((key) => {
    const remote = recordedProjectRemote(key)!;
    return { key, name: remote.split("/").at(-1)!.replace(/[\\\x00-\x1f\x7f]/g, "").slice(0, 64) || key };
  });
}

export function knownProjects(): SharedProject[] {
  return [...new Set(Object.keys(recordedProjectRemotes()).map(canonicalProject))].filter(shareable).sort().map((key) => {
    const remote = recordedProjectRemote(key)!;
    return { key, name: remote.split("/").at(-1)!.replace(/[\\\x00-\x1f\x7f]/g, "").slice(0, 64) || key };
  });
}

export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a), right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

// A revision survives a disable/enable cycle even when the link is offline.
export function setLegatusPermission(side: "peer" | "grant", id: string, enabled: boolean): boolean {
  const file = side === "peer" ? readPeers() : readGrants();
  const link = "peers" in file ? file.peers.find(row => row.id === id && row.state !== "revoked")
    : file.grants.find(row => row.id === id);
  if (!link) return false;
  if ((link.legatus === true) !== enabled) {
    link.legatusRevision = (link.legatusRevision ?? (link.legatus === true ? 1 : 0)) + 1;
    link.legatus = enabled;
    if ("peers" in file) writePeers(file);
    else writeGrants(file);
  }
  return true;
}

export function grantView(grant: Grant) {
  const current = memoryCounts.get(`${linkFile("grants")}:${grant.id}`);
  const days = current?.days ?? grant.days ?? {};
  const now = Date.now();
  const today = new Date(now).toISOString().slice(0, 10);
  const oldest = new Date(now - 6 * 86_400_000).toISOString().slice(0, 10);
  return { id: grant.id, label: grant.label, legatus: grant.legatus === true, allowedProjects: grant.allowedProjects, scopes: grant.scopes, created: grant.created,
    lastUsed: current?.lastUsed ?? grant.lastUsed, requests: current?.requests ?? grant.requests,
    today: days[today] ?? 0, sevenDays: Object.entries(days).reduce((count, [day, value]) => count + (day >= oldest && day <= today ? value : 0), 0) };
}

export function usedGrant(grant: Grant, moved: boolean): void {
  const key = `${linkFile("grants")}:${grant.id}`;
  const prior = memoryCounts.get(key);
  const now = Date.now();
  const today = new Date(now).toISOString().slice(0, 10);
  const oldest = new Date(now - 6 * 86_400_000).toISOString().slice(0, 10);
  const days = Object.fromEntries(Object.entries(prior?.days ?? grant.days ?? {}).filter(([day]) => day >= oldest && day <= today));
  days[today] = (days[today] ?? 0) + 1;
  const current = { requests: (prior?.requests ?? grant.requests) + 1, lastUsed: now,
    days, movedAt: moved ? now : prior?.movedAt ?? grant.movedAt, flushedAt: prior?.flushedAt ?? grant.flushedAt };
  memoryCounts.set(key, current);
  // M.10: only a call that moved data writes, at most once an hour, so an idle
  // link never rewrites grants.json.
  if (moved && now - (current.flushedAt ?? grant.created) >= 3_600_000) {
    const file = readGrants();
    const stored = file.grants.find((row) => row.id === grant.id);
    if (stored) {
      Object.assign(stored, { requests: current.requests, lastUsed: current.lastUsed, days: current.days, movedAt: current.movedAt, flushedAt: now });
      writeGrants(file);
      current.flushedAt = now;
    }
  }
}

export function forgetGrantCount(id: string): void { memoryCounts.delete(`${linkFile("grants")}:${id}`); }
