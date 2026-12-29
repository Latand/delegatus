import { randomUUID } from "node:crypto";

import { statePath } from "@/lib/configDir";
import { databaseFileIdentity } from "@/lib/state/currentDatabase";
import { initializeStateCollections, readStateCollectionRevision, SqliteStateCollection, stateCollectionsInitialized } from "@/lib/state/sqliteStateStore";
import { observeLinkDatabase, sharedDigest, type LinkDatabaseObservation, type SharedProject } from "./state";

/** A's task cursors for one link (M.3 "Link state"): what it has pulled from
    and pushed to the peer store named by `store`, and the linked projects
    whose rows have fully crossed each way. */
export type TaskCursor = { pull: [number] | [number, string] | null; pushed: [number] | [number, string] | null; pullCovered: string[]; pushCovered: string[]; boardReplayVersion?: number };
type BoardLink = { key: string; store: string; shared: SharedProject[]; cursor?: TaskCursor; taskWireVersion?: number; titleRepair?: 1; label?: string };
type RemoteBoard = { readonly store: string | null; readonly projects: readonly SharedProject[]; readonly digest: string };
const seed = { collection: "board_links", schemaVersion: 1, migrationId: "linked-boards-m1", key: (row: BoardLink) => row.key, loadRecords: (): BoardLink[] => [] };
const cache = new Map<string, SqliteStateCollection<BoardLink>>();

function collection(create: boolean): SqliteStateCollection<BoardLink> | null {
  const file = statePath("state.sqlite");
  const held = cache.get(file);
  if (held) return held;
  if (!create && !stateCollectionsInitialized(file, [seed])) return null;
  if (create) initializeStateCollections(file, [seed]);
  const opened = new SqliteStateCollection<BoardLink>(file, {
    collection: "board_links", schemaVersion: 1, busyMessage: "board links busy", key: (row) => row.key,
    decode: (value) => value && typeof value === "object" && typeof (value as BoardLink).key === "string" &&
      typeof (value as BoardLink).store === "string" && Array.isArray((value as BoardLink).shared) ? value as BoardLink : null,
    clone: structuredClone, strictDecode: true,
  });
  cache.set(file, opened);
  return opened;
}

/* Point reads are answered from memory while the collection revision holds.
   The database and WAL can change on an unrelated write. Read the collection
   clock then, and include the inode so a restored store gets a fresh view. */
const rows = new WeakMap<SqliteStateCollection<BoardLink>, { revision: string; rows: Map<string, BoardLink | null> }>();
let observed: { file: string; stamp: string; revision: string } | undefined;
function storeRevision(file: string, database?: LinkDatabaseObservation): string {
  const stamp = database?.file === file ? database.stamp : observeLinkDatabase(file).stamp;
  if (observed?.file === file && observed.stamp === stamp) return observed.revision;
  const revision = `${file}:${databaseFileIdentity(file)}:${readStateCollectionRevision(file, seed.collection)}`;
  observed = { file, stamp, revision };
  return revision;
}

function readRow(key: string, opened = collection(false), database?: LinkDatabaseObservation): BoardLink | null {
  if (!opened) return null;
  const revision = storeRevision(opened.filename, database);
  let held = rows.get(opened);
  if (held?.revision !== revision) { held = { revision, rows: new Map() }; rows.set(opened, held); }
  if (!held.rows.has(key)) {
    if (held.rows.size >= 256) held.rows.delete(held.rows.keys().next().value!);
    held.rows.set(key, opened.get(key));
  }
  return held.rows.get(key)!;
}

/** Changes whenever a link row does; the linked-project cache keys on it. */
export function boardLinksRevision(database?: LinkDatabaseObservation): string { return storeRevision(statePath("state.sqlite"), database); }

const emptyProjects: readonly SharedProject[] = Object.freeze([]);
const emptyBoard: RemoteBoard = { store: null, projects: emptyProjects, digest: sharedDigest(emptyProjects) };
const remoteBoards = new WeakMap<BoardLink, RemoteBoard>();

export function remoteBoard(id: string, database?: LinkDatabaseObservation): RemoteBoard {
  const row = readRow(`peer:${id}`, undefined, database);
  if (!row) return emptyBoard;
  const held = remoteBoards.get(row);
  if (held) return held;
  for (const project of row.shared) Object.freeze(project);
  const projects = Object.freeze(row.shared);
  const value = { store: row.store, projects, digest: sharedDigest(projects) };
  remoteBoards.set(row, value);
  return value;
}

export function remoteProjects(id: string): SharedProject[] {
  const row = readRow(`peer:${id}`);
  return row ? structuredClone(row.shared) : [];
}
export function remoteStore(id: string): string | null { return readRow(`peer:${id}`)?.store ?? null; }

/** The board store has its own identity, separate from the install's self.json id. */
export function ownBoardStoreId(database?: LinkDatabaseObservation): string {
  const opened = collection(true)!;
  const held = readRow("self", opened, database);
  if (held) return held.store;
  return opened.boundedPatch(2, (tx) => {
    const current = tx.get("self");
    if (current) return current.store;
    const store = randomUUID();
    tx.put({ key: "self", store, shared: [] });
    return store;
  });
}

/** The first exchange records the store; an identical idle exchange writes nothing. */
export function updateRemoteProjects(id: string, list: readonly SharedProject[], store: string, beforeWrite?: () => void): boolean {
  const key = `peer:${id}`;
  const current = readRow(key);
  if (current?.store === store && (current.shared === list || JSON.stringify(current.shared) === JSON.stringify(list))) return false;
  beforeWrite?.();
  const opened = collection(true)!;
  return opened.boundedPatch(2, (tx) => {
    const held = tx.get(key);
    if (held?.store === store && JSON.stringify(held.shared) === JSON.stringify(list)) return false;
    tx.put({ key, store, shared: [...list] });
    return true;
  });
}

export function dropRemoteProjects(id: string): void {
  const keys = [`peer:${id}`, `tasks:${id}`];
  const opened = collection(false);
  if (!keys.some((key) => readRow(key, opened))) return;
  opened!.boundedPatch(4, (tx) => { for (const key of keys) if (tx.get(key)) tx.delete(key); });
}

export function readTaskCursor(id: string, store: string): TaskCursor | null {
  const row = readRow(`tasks:${id}`);
  // Replay once even when both peers already advertised v3: a consumed log
  // cannot revisit a placeholder left by an older sender. Saved repaired
  // cursors make this bounded and idempotent, including across restarts.
  return row?.cursor && row.store === store && row.titleRepair === 1 ? structuredClone(row.cursor) : null;
}

/** The peer's task encoding is known only after it advertises it in a reply. */
export function readPeerTaskWireVersion(id: string, store: string): number {
  const row = readRow(`tasks:${id}`);
  return row?.store === store ? row.taskWireVersion ?? 0 : 0;
}

/** Writes only a changed cursor. */
export function writeTaskCursor(id: string, store: string, cursor: TaskCursor, peerTaskWireVersion: number): void {
  const key = `tasks:${id}`;
  const next: BoardLink = { key, store, shared: [], cursor, taskWireVersion: peerTaskWireVersion, titleRepair: 1 };
  const held = readRow(key);
  if (held && JSON.stringify(held) === JSON.stringify(next)) return;
  collection(true)!.boundedPatch(2, (tx) => {
    const current = tx.get(key);
    if (current && JSON.stringify(current) === JSON.stringify(next)) return;
    tx.put(next);
  });
}

/** Capability is persisted for MCP reads; idle exchanges change no row. */
export function peerSeatMessages(key: string): boolean { return readRow(`seat-messages:${key}`)?.taskWireVersion === 1; }
export function recordSeatMessages(key: string, capable: boolean): void {
  const rowKey = `seat-messages:${key}`;
  const prior = readRow(rowKey);
  if ((prior?.taskWireVersion === 1) === capable && (prior || !capable)) return;
  collection(true)!.boundedPatch(2, tx => {
    const held = tx.get(rowKey);
    if ((held?.taskWireVersion === 1) === capable && (held || !capable)) return;
    tx.put({ key: rowKey, store: "", shared: [], taskWireVersion: capable ? 1 : 0 });
  });
}


/** Keep a token-free tombstone so removal remains distinguishable from an
 * unknown machine. Live links win resolution, including after re-pairing. */
export function rememberRevokedSeatLink(side: "peer" | "grant", id: string, install: string, label: string): void {
  collection(true)!.boundedPatch(2, tx => { tx.put({ key: `revoked-seat-link:${side}:${id}`, store: install, label, shared: [] }); });
}
export function wasSeatLinkRevoked(machine: string): boolean {
  return collection(false)?.snapshot().some(row => row.key.startsWith("revoked-seat-link:")
    && [row.store, row.store.slice(0, 8), row.label?.toLowerCase()].includes(machine)) ?? false;
}
