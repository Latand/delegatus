import { sharedLinkState } from "./runtimeState";
import { createHash, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { writeJsonDurably } from "@/lib/state/durableJson";
import { cachedJsonFile, fileRevision } from "@/lib/state/cachedJsonFile";
import { stateDir, statePath } from "@/lib/configDir";
import { canonicalProject, projectAliasResolver, recordedProjectRemote, recordedProjectRemotes, scopedProjectAliasSnapshot } from "@/lib/projects/aliases";
import { projectStoreSignature } from "@/lib/projects/persistence";
import { WORKTREE_RECOVERY_COLLECTION } from "@/lib/projects/worktreeRecoveryStore";
import { coalescedStateStamp } from "@/lib/state/stateStamp";
import { readStateCollectionRevision } from "@/lib/state/sqliteStateStore";
import { databaseFileIdentity } from "@/lib/state/currentDatabase";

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
export type PairCode = { id: string; hash: string; expires: number; attempts: number; failures: number[]; scopes: Scope[]; used: boolean; burned?: boolean;
  /** Set on a code one confirmed link request collected (M.14). */
  install?: string; share?: string[] };
export type Grant = { lastCall?: number | null; syncError?: string | null; syncDetail?: string; id: string; hash: string; install: string; label: string; scopes: Scope[]; created: number; lastUsed: number | null; requests: number; days?: Record<string, number>; movedAt: number | null; flushedAt: number | null };
export type Link = { id: string; url: string; token: string; grantId: string; install: string; label: string; store: string; state: "active" | "failing" | "revoked"; lastCall: number | null; error: string | null;
  /** The limit, field or cause behind `error`, when there is one to name. */
  detail?: string };
type Grants = { v: 1; codes: PairCode[]; grants: Grant[] };
type Peers = { v: 1; peers: Link[] };

const memoryCounts = sharedLinkState("state.memoryCounts", () => new Map<string, { requests: number; lastUsed: number; days: Record<string, number>; movedAt: number | null; flushedAt: number | null }>());
export const linkFile = (name: "grants" | "peers" | "shared") => statePath(`links/${name}.json`);
export function sha(value: string): string { return createHash("sha256").update(value).digest("hex"); }
export function sharedDigest(projects: readonly SharedProject[]): string { return sha(JSON.stringify(projects)).slice(0, 8); }
export function sameSharedProjects(left: readonly SharedProject[], right: readonly SharedProject[]): boolean {
  return left === right || left.length === right.length && left.every((row, index) => row.key === right[index]!.key && row.name === right[index]!.name);
}

function decode<T>(raw: string, file: string, valid: (value: unknown) => value is T): T {
  const parsed: unknown = JSON.parse(raw);
  if (!valid(parsed)) throw new Error(`malformed ${path.basename(file)}`);
  return parsed;
}

function read<T>(file: string, fallback: T, valid: (value: unknown) => value is T): T {
  try {
    return decode(fs.readFileSync(file, "utf8"), file, valid);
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

// Mutations still take fresh, private objects. The sync guards re-stat the
// source before each lookup, including after waits and on external edits.
const noRecords = Object.freeze([]);
const currentGrants = sharedLinkState("state.currentGrants", () =>
  cachedJsonFile(raw => {
    if (raw === null) return noRecords;
    const records = decode(raw, "grants.json", grantsValid).grants;
    for (const grant of records) {
      Object.freeze(grant?.scopes);
      Object.freeze(grant?.days);
      Object.freeze(grant);
    }
    return Object.freeze(records);
  }, "links/grants", true));
const currentPeers = sharedLinkState("state.currentPeers", () =>
  cachedJsonFile(raw => {
    if (raw === null) return noRecords;
    return Object.freeze(decode(raw, "peers.json", peersValid).peers.map(peer => Object.freeze(peer)));
  }, "links/peers", true));
const currentShared = sharedLinkState("state.currentShared", () =>
  cachedJsonFile(raw => raw === null ? null : decode(raw, "shared.json", sharedValid), "links/shared", true));

export function readGrants(): Grants { return read(linkFile("grants"), { v: 1, codes: [], grants: [] }, grantsValid); }
export function writeGrants(value: Grants): void { atomicWrite(linkFile("grants"), value); }
export function readPeers(): Peers { return read(linkFile("peers"), { v: 1, peers: [] }, peersValid); }
export function writePeers(value: Peers): void { atomicWrite(linkFile("peers"), value); }
export function readShared(): Shared { return read(linkFile("shared"), { v: 1, all: false, projects: [] }, sharedValid); }

export function readGrantSnapshot(): readonly Grant[] {
  return currentGrants.read(linkFile("grants"));
}

export function readPeerSnapshot(): readonly Link[] {
  return currentPeers.read(linkFile("peers"));
}

export function grantById(id: string): Grant | undefined {
  return readGrantSnapshot().find(row => row.id === id);
}

export function peerById(id: string): Link | undefined {
  const peer = readPeerSnapshot().find(row => row.id === id);
  return peer && { ...peer };
}

/** A repo key alone cannot prove a network remote: local and file remotes use the same shape. */
function shareableRemote(key: string, remote: string | null | undefined): remote is string {
  return /^repo-[0-9a-f]{32}$/.test(key) && !!remote && !remote.startsWith("file:") && !remote.startsWith("local:")
    && `repo-${sha(remote).slice(0, 32)}` === key;
}

export function shareable(key: string): boolean {
  return /^repo-[0-9a-f]{32}$/.test(key) && shareableRemote(key, recordedProjectRemote(key));
}

function forgeProjects(keys: readonly string[], remotes: Readonly<Record<string, string>>, resolve: (key: string) => string): ReadonlyMap<string, string> {
  const candidates = new Map<string, string>();
  for (const key of keys) {
    if (!shareableRemote(key, remotes[key])) continue;
    const source = resolve(key);
    if (Object.hasOwn(remotes, source)) candidates.set(source, remotes[source]!);
  }
  return candidates;
}

export function setShared(next: Shared): Shared {
  if (!sharedValid(next) || next.projects.length > 10_000 || next.projects.some((key) => !shareable(key))) throw new Error("cannot-share");
  const normalized: Shared = { v: 1, all: next.all, projects: [...new Set(next.projects)].sort() };
  const current = readShared();
  if (JSON.stringify(normalized) !== JSON.stringify(current)) atomicWrite(linkFile("shared"), normalized);
  if (normalized.all || normalized.projects.length) {
    const remotes = recordedProjectRemotes();
    const keys = normalized.all ? Object.keys(remotes) : normalized.projects;
    if (keys.length) scheduleSharedForgeRenames(forgeProjects(keys, remotes, projectAliasResolver(scopedProjectAliasSnapshot())));
  }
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

type Sharing = { projects: readonly SharedProject[]; digest: string; forge: ReadonlyMap<string, string> };
export type LinkDatabaseObservation = { file: string; stamp: string };
export function observeLinkDatabase(file: string): LinkDatabaseObservation {
  return { file, stamp: `${fileRevision(file)}|${fileRevision(`${file}-wal`)}` };
}
const emptyProjects: readonly SharedProject[] = Object.freeze([]);
const emptySharing: Sharing = { projects: emptyProjects, digest: sharedDigest(emptyProjects), forge: new Map() };
const sharingMemo = sharedLinkState("state.sharing", () => ({
  held: null as { settings: Shared; stamp: string; sources: string; sharing: Sharing } | null,
}));

// File names under one state directory, derived from the directory string alone.
type SharingFiles = { directory: string; shared: string; database: string; remotes: string; aliases: string };
let sharingFiles: SharingFiles | null = null;
function sharingFilesIn(directory: string): SharingFiles {
  if (sharingFiles?.directory !== directory) sharingFiles = { directory, shared: path.join(directory, "links/shared.json"),
    database: path.join(directory, "state.sqlite"), remotes: path.join(directory, "project-remotes.json"), aliases: path.join(directory, "project-aliases.json") };
  return sharingFiles;
}

// Paths cannot contain NUL, so the joined stamp stays unambiguous.
function sharingStamp(files: SharingFiles, database: LinkDatabaseObservation): string {
  return `${files.directory}\0${database.stamp}\0${fileRevision(files.remotes)}\0${fileRevision(files.aliases)}`;
}

function buildSharing(settings: Shared): Sharing {
  const remotes = recordedProjectRemotes();
  const keys = settings.all ? Object.keys(remotes) : settings.projects;
  if (!keys.length) return emptySharing;
  const resolve = projectAliasResolver(scopedProjectAliasSnapshot());
  const projects = Object.freeze(projectRows(keys, remotes, resolve).map(project => Object.freeze(project)));
  return { projects, digest: sharedDigest(projects), forge: forgeProjects(keys, remotes, resolve) };
}

/** Re-observe the sharing inputs at every guard. Unchanged collection
 * revisions keep unrelated SQLite writes off the projection path. */
export function sharedProjectSelection(): Pick<Sharing, "projects" | "digest"> & { database?: LinkDatabaseObservation } {
  const directory = stateDir();
  const files = sharingFilesIn(directory);
  const settings = currentShared.read(files.shared);
  if (!settings || !settings.all && !settings.projects.length) return emptySharing;
  const file = files.database;
  const database = observeLinkDatabase(file);
  const scoped = scopedProjectAliasSnapshot();
  const stamp = scoped ? null : sharingStamp(files, database);
  const held = sharingMemo.held;
  let sharing: Sharing;
  if (stamp !== null && held?.settings === settings && held.stamp === stamp) sharing = held.sharing;
  else {
    // A peer may have committed since another reader primed this turn's
    // stamp. Start the revision and document reads at the new observation.
    coalescedStateStamp(file, { refresh: true });
    const sources = stamp === null ? null : JSON.stringify([projectStoreSignature("project-remotes.json", directory),
      projectStoreSignature("project-aliases.json", directory), readStateCollectionRevision(file, WORKTREE_RECOVERY_COLLECTION),
      databaseFileIdentity(file)]);
    sharing = sources !== null && held?.settings === settings && held.sources === sources ? held.sharing : buildSharing(settings);
    if (stamp !== null && sources !== null && sharingStamp(files, observeLinkDatabase(file)) === stamp) {
      sharingMemo.held = { settings, stamp, sources, sharing };
    }
  }
  scheduleSharedForgeRenames(sharing.forge);
  return { projects: sharing.projects, digest: sharing.digest, database };
}

export function sharedProjects(): readonly SharedProject[] { return sharedProjectSelection().projects; }

export function knownProjects(): SharedProject[] {
  const remotes = recordedProjectRemotes();
  const keys = Object.keys(remotes);
  return keys.length ? projectRows(keys, remotes, projectAliasResolver(scopedProjectAliasSnapshot())) : [];
}

function projectRows(keys: readonly string[], remotes: Readonly<Record<string, string>>, resolve: (key: string) => string): SharedProject[] {
  const projects: SharedProject[] = [];
  for (const key of [...new Set(keys.map(resolve))].sort()) {
    const remote = remotes[key];
    if (shareableRemote(key, remote)) projects.push({ key, name: remote.split("/").at(-1)!.replace(/[\\\x00-\x1f\x7f]/g, "").slice(0, 64) || key });
  }
  return projects;
}

export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a), right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function grantView(grant: Grant) {
  const current = memoryCounts.get(`${linkFile("grants")}:${grant.id}`);
  const days = current?.days ?? grant.days ?? {};
  const now = Date.now();
  const today = new Date(now).toISOString().slice(0, 10);
  const oldest = new Date(now - 6 * 86_400_000).toISOString().slice(0, 10);
  return { id: grant.id, label: grant.label, scopes: Array.isArray(grant.scopes) ? [...grant.scopes] : grant.scopes, created: grant.created,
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
