import { MeasuredCache } from "@/lib/cacheTelemetry";
import { stat } from "node:fs/promises";

import type { ConversationRoot, FileEntry, Fmt, TranscriptEngine } from "../types";

export interface ConversationCatalogEntry {
  path: string;
  root: ConversationRoot;
  name: string;
  project: string;
  projectName?: string;
  projectUnresolved?: true;
  worktree?: string;
  title: string;
  firstPrompt: string;
  engine: TranscriptEngine | "opencode";
  kind: string;
  fmt: Fmt;
  /** Unix seconds. */
  mtime: number;
  size: number;
}

interface PageState {
  nextCursor: string | null;
  total: number;
  /** The search stopped at its time budget. `total` counts the matches found so
   * far, and `nextCursor` searches the rest, even after a page with no rows. */
  partial?: true;
}

export interface ConversationCatalogPage extends PageState {
  items: ConversationCatalogEntry[];
}

export interface ConversationListPage extends PageState {
  items: FileEntry[];
}

export type ConversationStat = (pathname: string) => Promise<{ size: number; mtimeMs: number }>;
export type ConversationMetadataHydrator = (entry: ConversationCatalogEntry) => ConversationCatalogEntry | Promise<ConversationCatalogEntry>;

export interface ConversationCatalogQuery {
  project?: string;
  query?: string;
  cursor?: string | null;
  limit?: number;
  /** A server-derived member and permission signature; never a query parameter. */
  authorityScope?: string;
  /** What a search that ran out of time left unread, in result order. */
  unsearched?: UnsearchedConversations;
}

export interface UnsearchedConversations {
  query: string;
  paths: readonly string[];
}

interface Cursor {
  snapshot: number;
  offset: number;
}

interface CatalogPaginationSnapshot {
  authorityScope: string;
  items: ConversationCatalogEntry[];
  total: number;
  unsearched?: UnsearchedConversations;
}

const DEFAULT_PAGE_SIZE = 40;
const MAX_PAGE_SIZE = 100;
const catalogStore = globalThis as typeof globalThis & {
  __llvConversationCatalog?: ConversationCatalogEntry[];
  __llvConversationByPath?: ReadonlyMap<string, ConversationCatalogEntry>;
  __llvConversationProjects?: ReadonlySet<string>;
  __llvConversationCatalogGeneration?: number;
  __llvConversationPagination?: Map<number, CatalogPaginationSnapshot>;
  __llvConversationPaginationSequence?: number;
};
const MAX_PAGINATION_SNAPSHOTS = 16;
const MAX_PAGINATION_ROWS = 20_000;
/* Paths only, and only for searches still in progress. */
const MAX_UNSEARCHED_PATHS = 200_000;

export class ExpiredConversationCatalogCursorError extends Error {
  constructor() {
    super("conversation catalog cursor expired");
    this.name = "ExpiredConversationCatalogCursorError";
  }
}

export function replaceConversationCatalog(entries: ConversationCatalogEntry[]): void {
  catalogStore.__llvConversationCatalog = entries;
  catalogStore.__llvConversationByPath = new Map(entries.map(entry => [entry.path, entry]));
  catalogStore.__llvConversationProjects = new Set(entries.map(entry => entry.project));
  catalogStore.__llvConversationCatalogGeneration = (catalogStore.__llvConversationCatalogGeneration ?? 0) + 1;
}

export function conversationCatalogEntry(path: string): ConversationCatalogEntry | null {
  return catalogStore.__llvConversationByPath?.get(path) ?? null;
}

export function conversationCatalogSnapshot(): readonly ConversationCatalogEntry[] {
  return catalogStore.__llvConversationCatalog ?? [];
}

/** Project membership is precomputed at publication so hot project resolution
 * does not walk every retained conversation for each short-key request. */
export function conversationCatalogProjectsSnapshot(): ReadonlySet<string> {
  return catalogStore.__llvConversationProjects ?? new Set(conversationCatalogSnapshot().map(entry => entry.project));
}

export function conversationCatalogGeneration(): number {
  return catalogStore.__llvConversationCatalogGeneration ?? 0;
}

export function conversationCatalogReady(): boolean {
  return catalogStore.__llvConversationCatalog !== undefined;
}

function paginationSnapshots(): Map<number, CatalogPaginationSnapshot> {
  return catalogStore.__llvConversationPagination ??= new MeasuredCache("pagination", "scanner/conversationCatalog");
}

function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

function decodeCursor(value: string | null | undefined): Cursor | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Partial<Cursor>;
    if (!Number.isSafeInteger(parsed.snapshot) || !Number.isSafeInteger(parsed.offset) || parsed.offset! < 0) return null;
    return { snapshot: parsed.snapshot!, offset: parsed.offset! };
  } catch {
    return null;
  }
}

function rememberPagination(items: ConversationCatalogEntry[], authorityScope = "", unsearched?: UnsearchedConversations): number {
  const id = (catalogStore.__llvConversationPaginationSequence ?? 0) + 1;
  catalogStore.__llvConversationPaginationSequence = id;
  retainPagination(id, { items: [...items], total: items.length, authorityScope, unsearched });
  return id;
}

/** Stores a snapshot as the newest one and evicts the oldest over the bounds. */
function retainPagination(id: number, snapshot: CatalogPaginationSnapshot): void {
  const snapshots = paginationSnapshots();
  snapshots.delete(id);
  snapshots.set(id, snapshot);
  let rows = 0;
  let paths = 0;
  for (const page of snapshots.values()) { rows += page.items.length; paths += page.unsearched?.paths.length ?? 0; }
  while ((snapshots.size > MAX_PAGINATION_SNAPSHOTS || rows > MAX_PAGINATION_ROWS || paths > MAX_UNSEARCHED_PATHS) && snapshots.size > 1) {
    const oldest = snapshots.keys().next().value!;
    const evicted = snapshots.get(oldest)!;
    rows -= evicted.items.length;
    paths -= evicted.unsearched?.paths.length ?? 0;
    snapshots.delete(oldest);
  }
}

function pageSize(limit: number | undefined): number {
  return Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(limit ?? DEFAULT_PAGE_SIZE)));
}

/** Catalog order: newest first, then by path. */
export function compareConversationCatalogEntries(left: ConversationCatalogEntry, right: ConversationCatalogEntry): number {
  return right.mtime - left.mtime || left.path.localeCompare(right.path);
}

/** Extends the results behind a cursor of an interrupted search until its page
 * can be served. Rows already found keep their positions, so the cursor stays
 * repeatable. `search` returns what it left unread, undefined at the end. */
export async function continueConversationSearch(
  options: Pick<ConversationCatalogQuery, "cursor" | "limit" | "authorityScope">,
  search: (unsearched: UnsearchedConversations) => Promise<{ matches: ConversationCatalogEntry[]; unsearched?: UnsearchedConversations }>,
): Promise<void> {
  const cursor = decodeCursor(options.cursor);
  const snapshot = cursor ? paginationSnapshots().get(cursor.snapshot) : undefined;
  if (!cursor || !snapshot?.unsearched || snapshot.authorityScope !== (options.authorityScope ?? "")) return;
  if (cursor.offset + pageSize(options.limit) <= snapshot.items.length) return;
  const from = snapshot.unsearched;
  const found = await search(from);
  // A concurrent read of the same cursor already recorded this stretch, or the
  // snapshot was evicted while the search ran.
  if (paginationSnapshots().get(cursor.snapshot) !== snapshot || snapshot.unsearched !== from) return;
  snapshot.items = snapshot.items.concat(found.matches);
  snapshot.total = snapshot.items.length;
  snapshot.unsearched = found.unsearched;
  retainPagination(cursor.snapshot, snapshot);
}

function matchesQuery(entry: ConversationCatalogEntry, query: string): boolean {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return true;
  const haystack = `${entry.title}\n${entry.firstPrompt}\n${entry.project}`.toLocaleLowerCase();
  return terms.every((term) => haystack.includes(term));
}

/**
 * Stable cursor pagination over the complete lightweight conversation catalog.
 * The catalog is independent of the scheme shortlist, so callers can traverse
 * every matching conversation while hydrating filesystem metadata one page at
 * a time.
 */
export function paginateConversationCatalog(
  catalog: readonly ConversationCatalogEntry[],
  options: ConversationCatalogQuery = {},
): ConversationCatalogPage {
  const limit = pageSize(options.limit);
  const cursor = decodeCursor(options.cursor);
  if (options.cursor && !cursor) throw new ExpiredConversationCatalogCursorError();
  let snapshotId: number;
  let offset: number;
  let snapshot: CatalogPaginationSnapshot;
  if (cursor) {
    const remembered = paginationSnapshots().get(cursor.snapshot);
    if (remembered && remembered.authorityScope === (options.authorityScope ?? "")) {
      snapshotId = cursor.snapshot;
      offset = cursor.offset;
      snapshot = remembered;
    } else {
      throw new ExpiredConversationCatalogCursorError();
    }
  } else {
    const matching = catalog
      .filter((entry) => !options.project || entry.project === options.project)
      .filter((entry) => matchesQuery(entry, options.query ?? ""))
      .sort(compareConversationCatalogEntries)
      .map((entry) => entry.firstPrompt ? { ...entry, firstPrompt: "" } : entry);
    snapshotId = rememberPagination(matching, options.authorityScope, options.unsearched);
    offset = 0;
    snapshot = paginationSnapshots().get(snapshotId)!;
  }
  const items = snapshot.items.slice(offset, offset + limit);
  const nextOffset = offset + items.length;
  const partial = snapshot.unsearched !== undefined;
  const hasMore = nextOffset < snapshot.total || partial;
  if (!hasMore) paginationSnapshots().delete(snapshotId);
  return {
    items,
    nextCursor: hasMore ? encodeCursor({ snapshot: snapshotId, offset: nextOffset }) : null,
    total: snapshot.total,
    ...(partial ? { partial } : {}),
  };
}

/** Minimal FileEntry used by list/search results before a pin hydrates the
 * conversation through the full scheme scanner. Activity carries only the
 * scanner's own no-process-evidence tier (mtime_recent, activity.ts): a fresh
 * transcript reads "recent", never a false "idle"; "live"/"stalled" need
 * process and tail evidence the lightweight catalog deliberately skips. */
export function catalogEntryToFileEntry(entry: ConversationCatalogEntry, nowMs: number = Date.now()): FileEntry {
  return {
    path: entry.path,
    root: entry.root,
    name: entry.name,
    project: entry.project,
    worktree: entry.worktree,
    title: entry.title,
    engine: entry.engine,
    kind: entry.kind,
    fmt: entry.fmt,
    parent: null,
    mtime: entry.mtime,
    size: entry.size,
    activity: nowMs / 1000 - entry.mtime < 900 ? "recent" : "idle",
    proc: null,
    pid: null,
    model: null,
    pendingQuestion: null,
    waitingInput: null,
  };
}

/** Hydrates one catalog page with current filesystem metadata. Directory
 * traversal and transcript parsing remain in the recurring discovery pass;
 * opening the list adds one stat per rendered row. */
export async function loadConversationCatalogPage(
  catalog: readonly ConversationCatalogEntry[],
  options: ConversationCatalogQuery = {},
  statFile: ConversationStat = stat,
  hydrateMetadata?: ConversationMetadataHydrator,
): Promise<ConversationListPage> {
  const page = paginateConversationCatalog(catalog, options);
  const items = await Promise.all(page.items.map(async (entry) => {
    const hydrated = hydrateMetadata ? await hydrateMetadata(entry) : entry;
    if (hydrated.engine === "opencode") return catalogEntryToFileEntry(hydrated);
    try {
      const current = await statFile(hydrated.path);
      return catalogEntryToFileEntry({
        ...hydrated,
        mtime: current.mtimeMs / 1000,
        size: current.size,
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }));
  return {
    items: items.filter((item): item is FileEntry => item !== null),
    nextCursor: page.nextCursor,
    total: page.total,
    ...(page.partial ? { partial: page.partial } : {}),
  };
}


type ScopedCatalogCache = WeakMap<readonly ConversationCatalogEntry[], WeakMap<ReadonlyMap<string, string>, Map<string, ConversationCatalogEntry[]>>>;
const scopeStore = globalThis as typeof globalThis & { __llvScopedCatalogs?: ScopedCatalogCache };
const scopedCatalogs = scopeStore.__llvScopedCatalogs ??= new WeakMap();
/** Stable project slices let the bounded search projection survive keystrokes.
 * Both discovery and registry ownership revisions invalidate the slice. */
export function scopeConversationCatalog(source: readonly ConversationCatalogEntry[], projects: ReadonlyMap<string, string>, project?: string): ConversationCatalogEntry[] {
  let byOwnership = scopedCatalogs.get(source);
  if (!byOwnership) scopedCatalogs.set(source, byOwnership = new WeakMap());
  let scopes = byOwnership.get(projects);
  if (!scopes) byOwnership.set(projects, scopes = new MeasuredCache("scopes", "scanner/conversationCatalog"));
  const key = project ?? "";
  const existing = scopes.get(key);
  if (existing) return existing;
  const scoped = source.flatMap(entry => {
    const owner = projects.get(entry.path) ?? entry.project;
    return !project || owner === project ? [owner === entry.project ? entry : { ...entry, project: owner }] : [];
  });
  scopes.set(key, scoped);
  if (scopes.size > 8) scopes.delete(scopes.keys().next().value!);
  return scoped;
}
