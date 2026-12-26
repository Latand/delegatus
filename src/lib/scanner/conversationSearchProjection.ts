import type { Database } from "bun:sqlite";
import fs from "node:fs/promises";
import path from "node:path";

import { stateDir } from "@/lib/configDir";
import { assertStateStartupMutation } from "@/lib/stateOwnership";
import { declaredIndexes } from "@/lib/state/declaredIndexes";
import { FileTransactionBusyError } from "@/lib/state/fileTransaction";
import { stateDatabaseBusy, StateLockDeferredError, waitForStateLock } from "@/lib/state/lockWait";
import { cleanTitle } from "@/lib/title";
import type { FileEntry } from "@/lib/types";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { catalogEntryToFileEntry, type ConversationCatalogEntry } from "./conversationCatalog";
import { conversationSearchText, type ConversationSearchText } from "./describe";
import { HEAD_READ_CHUNK_BYTES } from "./head";

const BATCH = 24;
const MAX_ENTRIES = 100_000;
const MAX_BYTES = 1536 * 1024 * 1024;
/** 2 GiB of 4 KiB pages: the text above plus page overhead and indexes. */
const MAX_PAGES = 524_288;
// Stop net growth with one batch of transcript heads left for replacements.
const PAGE_RESERVE = BATCH * Math.ceil(HEAD_READ_CHUNK_BYTES / 4096);
const WAIT_MS = 4_000;
const SEARCH_MS = 11_000;
const PREPARE_MS = 120_000;
const searchIndexes = declaredIndexes([
  "CREATE INDEX IF NOT EXISTS text_eviction ON texts(seq,path)",
]);
type Entry = ConversationCatalogEntry;
type Metadata = { path: string; size: number; mtime: number; engine: string; sourceTitle: string; kind: string; title: string; displayed: string; project: string };
type Hydrated = { at: number; entry: Entry; text: ConversationSearchText };
type TextRow = { at: number; entry: Entry; title: string; displayed: string; displayFold: string; promptFold: string; projectFold: string; bytes: number };
/** Newest first. The offset includes warm rows skipped by hydration. */
interface PreparationPass { newest: readonly Entry[]; victims: AsyncGenerator<{ path: string; at: number }>; offset: number; full: boolean }
class ProjectionChanged extends Error {}
interface SearchOptions {
  signal?: AbortSignal;
  projectTitle?: (entry: FileEntry) => void;
  readText?: (entry: Entry) => Promise<ConversationSearchText>;
  pass?: PreparationPass;
}
/** `examined` counts the leading catalog entries that were matched; the rest
 * still have to be searched. */
export interface ConversationSearchProgress { matches: Entry[]; examined: number }

export function conversationSearchMatchSql(count: number, overlay = false): string {
  return `SELECT path,size,mtime,engine,sourceTitle,kind,title,displayed,project,
    NOT EXISTS(SELECT 1 FROM json_each(?) AS term WHERE instr(${overlay ? "?" : "displayFold"} || char(10) || promptFold || char(10) || ${overlay ? "?" : "projectFold"},term.value)=0) AS matched
    FROM texts WHERE path IN (${Array.from({ length: count }, () => "?").join(",")})`;
}

async function readText(entry: Entry): Promise<ConversationSearchText> {
  if (entry.engine === "opencode") return { title: null, firstPrompt: null };
  const engine = entry.engine;
  let file;
  try {
    file = await fs.open(entry.path, "r");
    const buffer = Buffer.alloc(Math.min(entry.size, HEAD_READ_CHUNK_BYTES));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    return withViewerOperation("catalog.search", () => conversationSearchText(buffer.toString("utf8", 0, bytesRead), engine));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { title: null, firstPrompt: null };
    throw error;
  } finally { await file?.close(); }
}

/** Derived text only: never an authority for catalog membership or ownership.
 * Reads decode at most one metadata batch; prompt strings stay in SQLite.
 * Every scope is filtered before it reaches this store.
 *
 * A catalog larger than the cache keeps its newest conversations here. Only a
 * preparation pass knows the whole catalog, so only it evicts: conversations
 * that left the catalog, then ones older than the row being stored. A row that
 * finds no room is matched from its transcript and never written, so repeated
 * passes over an unchanged catalog write nothing. */
export class ConversationSearchProjection {
  private db?: Database;
  private tail: Promise<unknown> = Promise.resolve();
  private pending = 0;
  private retiring = false;
  private preparation?: Promise<void>;
  /** The last pass left conversations out; a search must not take their room. */
  private full = false;
  private pageBudget?: number;
  constructor(private filename: string, private limits: { entries: number; bytes: number; pages?: number } = { entries: MAX_ENTRIES, bytes: MAX_BYTES }) {}

  /** Searches the whole catalog or rejects. */
  search(catalog: readonly Entry[], query: string, options: SearchOptions = {}): Promise<Entry[]> {
    return this.run(catalog, query, options, progress => progress.matches);
  }

  /** Searches in catalog order until the budget runs out and reports how far it
   * got. The budget covers the queue, the writer lock and the matching. A search
   * that reached its turn examines at least one batch, so a caller that resumes
   * from `examined` always advances. */
  searchWithin(catalog: readonly Entry[], query: string, budgetMs: number, options: Omit<SearchOptions, "pass"> = {}): Promise<ConversationSearchProgress> {
    return this.run(catalog, query, options, progress => progress, Math.max(0, budgetMs));
  }

  private run<T>(catalog: readonly Entry[], query: string, options: SearchOptions, answer: (progress: ConversationSearchProgress) => T, budgetMs?: number): Promise<T> {
    if (this.retiring) return Promise.reject(new Error("conversation search projection retired"));
    if (this.pending >= 64) return Promise.reject(new Error("conversation search queue is full"));
    this.pending++;
    const signal = AbortSignal.any([AbortSignal.timeout(options.pass ? PREPARE_MS : SEARCH_MS), ...(options.signal ? [options.signal] : [])]);
    const cutAt = budgetMs === undefined ? Number.POSITIVE_INFINITY : performance.now() + budgetMs;
    let started = false;
    let abandoned = false;
    let examined = 0;
    const matches: Entry[] = [];
    const result = this.tail.then(() => withViewerOperation("catalog.search", async () => {
      if (abandoned) return { matches, examined };
      started = true;
      try {
        signal.throwIfAborted();
        await this.open(signal);
        const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
        let attempted = false;
        for (let start = 0; start < catalog.length; start += BATCH) {
          if (attempted && performance.now() >= cutAt) break;
          attempted = true;
          signal.throwIfAborted();
          try {
            const batch = catalog.slice(start, start + BATCH);
            const placeholders = batch.map(() => "?").join(",");
            const version = this.dataVersion();
            const previous = new Map(this.db!.query<Metadata, string[]>(`SELECT path,size,mtime,engine,sourceTitle,kind,title,displayed,project FROM texts WHERE path IN (${placeholders})`).all(...batch.map(entry => entry.path)).map(row => [row.path, row]));
            const hydration = await Promise.allSettled(batch.map(async (entry, index) => {
              const old = previous.get(entry.path);
              const valid = old && old.size === entry.size && old.mtime === entry.mtime && old.engine === entry.engine && old.sourceTitle === entry.title && old.kind === entry.kind;
              return valid ? null : { at: (options.pass?.offset ?? 0) + index, entry, text: await (options.readText ?? readText)(entry) };
            }));
            // Await every owned file read/close before rejecting a failed batch.
            const failure = hydration.find(result => result.status === "rejected");
            if (failure?.status === "rejected") throw failure.reason;
            const hydrated = hydration.map(result => (result as PromiseFulfilledResult<Hydrated | null>).value);
            signal.throwIfAborted();
            const changed = hydrated.filter((row): row is Hydrated => row !== null);
            const textByPath = new Map(changed.map(row => [row.entry.path, row.text]));
            const baseTitles = new Map<string, string>();
            const displayed = new Map<string, string>();
            for (const entry of batch) {
              const old = previous.get(entry.path);
              const text = textByPath.get(entry.path);
              const title = text ? (entry.kind === "session" && text.title ? cleanTitle(text.title, 120) : entry.title) : old!.title;
              baseTitles.set(entry.path, title);
              const display = catalogEntryToFileEntry({ ...entry, title });
              options.projectTitle?.(display);
              displayed.set(entry.path, display.title);
            }
            // Search applies registry titles and projects that a pass does not
            // know. A pass must not put the catalog's own values back.
            const updated = options.pass ? [] : batch.filter(entry => {
              const old = previous.get(entry.path);
              return !textByPath.has(entry.path) && (old!.displayed !== displayed.get(entry.path) || old!.project !== entry.project);
            }).map(entry => {
              const old = previous.get(entry.path)!;
              const display = displayed.get(entry.path)!;
              const delta = 2 * (Buffer.byteLength(display) - Buffer.byteLength(old.displayed)
                + Buffer.byteLength(entry.project) - Buffer.byteLength(old.project));
              return { entry, display, delta };
            });
            const texts = changed.map(({ at, entry, text }): TextRow => {
              const title = baseTitles.get(entry.path)!;
              const display = displayed.get(entry.path)!;
              const promptFold = (text.firstPrompt ?? "").toLocaleLowerCase();
              return { at, entry, title, displayed: display, displayFold: display.toLocaleLowerCase(), promptFold, projectFold: entry.project.toLocaleLowerCase(),
                bytes: Buffer.byteLength(promptFold) + 2 * Buffer.byteLength(entry.path + entry.title + title + display + entry.project) + 256 };
            });
            const { stored, evicted, remaining } = await this.admit(texts, updated.length > 0, signal, options.pass);
            let room = remaining;
            const accepted = updated.filter(({ delta }) => {
              if (delta > room) return false;
              room -= delta;
              return true;
            });
            const select = (written: boolean) => {
              if (options.pass) return [];
              const unstored = new Map(texts.slice(written ? stored.length : 0).map(row => [row.entry.path, row]));
              const overlay = updated.filter(update => !written || !accepted.includes(update));
              const overridden = new Set(overlay.map(update => update.entry.path));
              const cached = batch.filter(entry => !unstored.has(entry.path) && !overridden.has(entry.path));
              const rows = cached.length ? this.db!.query<Metadata & { matched: number }, string[]>(conversationSearchMatchSql(cached.length)).all(JSON.stringify(terms), ...cached.map(entry => entry.path)) : [];
              // Match a refused overlay against the cached prompt without
              // reading it into JS or matching the superseded title/project.
              for (const { entry, display } of overlay) {
                const row = this.db!.query<Metadata & { matched: number }, string[]>(conversationSearchMatchSql(1, true))
                  .get(JSON.stringify(terms), display.toLocaleLowerCase(), entry.project.toLocaleLowerCase(), entry.path);
                if (!row) throw new ProjectionChanged();
                rows.push(row);
              }
              // Another Viewer generation may have replaced a row while hydration
              // or async writer admission yielded. Validate in the same statement
              // that matches the text; never return that other version's result.
              const current = new Map(rows.map(row => [row.path, row]));
              for (const entry of batch) {
                if (unstored.has(entry.path)) continue;
                const row = current.get(entry.path);
                if (!row || row.size !== entry.size || row.mtime !== entry.mtime || row.engine !== entry.engine || row.sourceTitle !== entry.title || row.kind !== entry.kind || row.title !== baseTitles.get(entry.path)) throw new ProjectionChanged();
                if (!overridden.has(entry.path) && (row.displayed !== displayed.get(entry.path) || row.project !== entry.project)) throw new ProjectionChanged();
              }
              const paths = new Set(rows.filter(row => row.matched).map(row => row.path));
              for (const row of unstored.values()) {
                const text = `${row.displayFold}\n${row.promptFold}\n${row.projectFold}`;
                if (terms.every(term => text.includes(term))) paths.add(row.entry.path);
              }
              return batch.filter(entry => paths.has(entry.path)).map(entry => ({ ...entry, title: displayed.get(entry.path)!, firstPrompt: "" }));
            };
            let written = false;
            if (stored.length || accepted.length) {
              written = await this.write(signal, () => {
                // Capacity and victim choices must still describe the file
                // after waiting for another generation to release the writer.
                if (version !== this.dataVersion()) {
                  if (options.pass) {
                    options.pass.victims = this.victims(options.pass.newest);
                    options.pass.full = false;
                  }
                  throw new ProjectionChanged();
                }
                for (const pathname of evicted) this.db!.query("DELETE FROM texts WHERE path=?").run(pathname);
                for (const { entry, title, displayed: display, displayFold, promptFold, projectFold, bytes } of stored) {
                  this.db!.query(`INSERT INTO texts(path,size,mtime,engine,sourceTitle,kind,title,displayed,project,displayFold,promptFold,projectFold,bytes,seq)
                    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,(SELECT sequence FROM meta)) ON CONFLICT(path) DO UPDATE SET
                    size=excluded.size,mtime=excluded.mtime,engine=excluded.engine,sourceTitle=excluded.sourceTitle,kind=excluded.kind,title=excluded.title,
                    displayed=excluded.displayed,project=excluded.project,displayFold=excluded.displayFold,promptFold=excluded.promptFold,projectFold=excluded.projectFold,bytes=excluded.bytes,seq=excluded.seq`)
                    .run(entry.path, entry.size, entry.mtime, entry.engine, entry.title, entry.kind, title, display, entry.project, displayFold, promptFold, projectFold, bytes);
                  this.db!.exec("UPDATE meta SET sequence=sequence+1");
                }
                for (const { entry, display, delta } of accepted) {
                  this.db!.query("UPDATE texts SET bytes=bytes+?,displayed=?,displayFold=?,project=?,projectFold=? WHERE path=?")
                    .run(delta, display, display.toLocaleLowerCase(), entry.project, entry.project.toLocaleLowerCase(), entry.path);
                }
              });
              if (!written && options.pass) options.pass.full = true;
            }
            matches.push(...withViewerOperation("catalog.search", () => select(written)));
            examined = start + batch.length;
            // Hydration and SQLite both have bounded slices, even on a warm cache.
            await new Promise<void>(resolve => setImmediate(resolve));
          } catch (error) {
            if (!(error instanceof ProjectionChanged)) throw error;
            start -= BATCH;
            await new Promise<void>(resolve => setImmediate(resolve));
          }
        }
        signal.throwIfAborted();
        return { matches, examined };
      } catch (error) {
        // A budgeted search keeps what it matched when a lock or its own deadline
        // stops it. The caller's cancellation and real failures still reject.
        if (budgetMs !== undefined && !options.signal?.aborted
          && (error instanceof FileTransactionBusyError || signal.aborted)) return { matches, examined };
        throw error;
      }
    })).finally(() => { this.pending--; });
    this.tail = result.catch(() => undefined);
    return new Promise((resolve, reject) => {
      const aborted = () => {
        // A queued cancellation answers immediately. An active batch first
        // closes all its owned reads, then rejects through result below.
        if (!started) { cleanup(); reject(signal.reason); }
      };
      // The turn never came within the budget: nothing was examined.
      const cut = budgetMs === undefined ? undefined : setTimeout(() => {
        if (started) return;
        abandoned = true;
        cleanup();
        resolve(answer({ matches: [], examined: 0 }));
      }, budgetMs);
      const cleanup = () => { clearTimeout(cut); signal.removeEventListener("abort", aborted); };
      signal.addEventListener("abort", aborted, { once: true });
      void result.then(value => { cleanup(); resolve(answer(value)); }, error => { cleanup(); reject(error); });
      if (signal.aborted) aborted();
    });
  }

  /** Publication hydrates in queue-sized batches. Each batch yields the search
   * queue before the next is admitted, so foreground reads can make progress
   * during bootstrap and only hydrate the scope they actually need. */
  prepare(catalog: readonly Entry[], options: {
    projectTitle?: (entry: FileEntry) => void;
    readText?: (entry: Entry) => Promise<ConversationSearchText>;
  } = {}): Promise<void> {
    if (this.retiring) return Promise.reject(new Error("conversation search projection retired"));
    if (this.preparation) return this.preparation;
    const job = (async () => {
      const failures: unknown[] = [];
      const newest = catalog.toSorted((left, right) => right.mtime - left.mtime);
      const pass: PreparationPass = { newest, victims: this.victims(newest), offset: 0, full: false };
      for (let offset = 0; offset < newest.length; offset += BATCH) {
        pass.offset = offset;
        try {
          await this.search(newest.slice(offset, offset + BATCH), "", { ...options, pass });
        } catch (error) {
          failures.push(error);
        }
      }
      this.full = pass.full;
      if (failures.length) throw new AggregateError(failures, "conversation search projection preparation failed");
    })();
    this.preparation = job;
    void job.then(
      () => { if (this.preparation === job) this.preparation = undefined; },
      () => { if (this.preparation === job) this.preparation = undefined; },
    );
    return job;
  }

  close(): void { this.db?.close(); this.db = undefined; this.pageBudget = undefined; this.full = false; }

  retire(): void {
    this.retiring = true;
    void this.tail.finally(() => this.close());
  }

  private async open(signal: AbortSignal): Promise<void> {
    if (this.db) return;
    assertStateStartupMutation(path.dirname(this.filename), "conversation search projection");
    await fs.mkdir(path.dirname(this.filename), { recursive: true });
    await waitForStateLock("catalog.search.open", () => {
      let db: Database | undefined;
      try {
        // Keep the Bun-only module out of Next's static import graph, as the
        // other first-party SQLite stores do.
        const Sqlite = (process.getBuiltinModule?.("bun:sqlite") as typeof import("bun:sqlite") | undefined)?.Database;
        if (!Sqlite) throw new Error("conversation search requires Bun SQLite");
        db = new Sqlite(this.filename, { create: true });
        db.exec("PRAGMA busy_timeout=0");
        db.exec("PRAGMA journal_mode=WAL");
        // This is a reconstructible projection, so a lost cache transaction
        // after power loss needs no synchronous flush on every small batch.
        db.exec("PRAGMA synchronous=NORMAL");
        // Bound allocated disk pages as well as the live text payload.
        db.exec(`PRAGMA max_page_count=${this.limits.pages ?? MAX_PAGES}`);
        const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
        if (version !== 0 && version !== 1) throw new Error("unsupported conversation search projection version");
        if (version === 1) {
          searchIndexes.install(db, path.dirname(this.filename));
          // Validate the persisted artifact without taking a writer lock.
          db.query("SELECT path,size,mtime,engine,sourceTitle,kind,title,displayed,project,displayFold,promptFold,projectFold,bytes,seq FROM texts LIMIT 0").all();
          if (db.query<{ count: number }, []>("SELECT count(*) AS count FROM meta WHERE rows>=0 AND bytes>=0 AND sequence>=0").get()!.count !== 1) throw new Error("invalid conversation search projection metadata");
          if (db.query<{ count: number }, []>("SELECT count(*) AS count FROM sqlite_master WHERE name IN ('text_eviction','text_insert','text_update','text_delete')").get()!.count !== 4) throw new Error("incomplete conversation search projection schema");
          this.db = db;
          return;
        }
        db.exec("BEGIN IMMEDIATE");
        db.exec("CREATE TABLE IF NOT EXISTS meta(rows INTEGER NOT NULL,bytes INTEGER NOT NULL,sequence INTEGER NOT NULL)");
        db.exec("INSERT INTO meta SELECT 0,0,0 WHERE NOT EXISTS (SELECT 1 FROM meta)");
        db.exec("CREATE TABLE IF NOT EXISTS texts(path TEXT PRIMARY KEY,size INTEGER,mtime REAL,engine TEXT,sourceTitle TEXT,kind TEXT,title TEXT,displayed TEXT,project TEXT,displayFold TEXT,promptFold TEXT,projectFold TEXT,bytes INTEGER,seq INTEGER)");
        searchIndexes.install(db, path.dirname(this.filename));
        db.exec("CREATE TRIGGER IF NOT EXISTS text_insert AFTER INSERT ON texts BEGIN UPDATE meta SET rows=rows+1,bytes=bytes+NEW.bytes; END");
        db.exec("CREATE TRIGGER IF NOT EXISTS text_update AFTER UPDATE ON texts BEGIN UPDATE meta SET bytes=bytes+NEW.bytes-OLD.bytes; END");
        db.exec("CREATE TRIGGER IF NOT EXISTS text_delete AFTER DELETE ON texts BEGIN UPDATE meta SET rows=rows-1,bytes=bytes-OLD.bytes; END");
        db.exec("PRAGMA user_version=1");
        db.exec("COMMIT");
        this.db = db;
      } catch (error) {
        db?.close();
        if (stateDatabaseBusy(error)) throw new StateLockDeferredError("catalog.search.open");
        throw error;
      }
    }, { signal, waitMs: WAIT_MS });
  }

  private dataVersion(): number {
    return this.db!.query<{ data_version: number }, []>("PRAGMA data_version").get()!.data_version;
  }

  private write(signal: AbortSignal, work: () => void): Promise<boolean> {
    return waitForStateLock("catalog.search.update", () => withViewerOperation("catalog.search", () => {
      signal.throwIfAborted();
      try { this.db!.exec("BEGIN IMMEDIATE"); }
      catch (error) {
        if (stateDatabaseBusy(error)) throw new StateLockDeferredError("catalog.search.update");
        throw error;
      }
      try {
        work();
        this.db!.exec("COMMIT");
        return true;
      } catch (error) {
        // SQLITE_FULL can roll the transaction back itself.
        if (this.db!.inTransaction) this.db!.exec("ROLLBACK");
        if ((error as NodeJS.ErrnoException).code !== "SQLITE_FULL") throw error;
        this.pageBudget = this.db!.query<{ bytes: number }, []>("SELECT bytes FROM meta").get()!.bytes;
        return false;
      }
    }), { signal, waitMs: WAIT_MS });
  }

  /** What a pass may evict, in order: conversations that left the catalog, then
   * the oldest ones. Reads one page at a time and starts at the first need. */
  private async *victims(newest: readonly Entry[]): PreparationPass["victims"] {
    const live = new Set(newest.map(entry => entry.path));
    let last = { seq: -1, path: "" };
    for (;;) {
      const page = this.db!.query<{ seq: number; path: string }, [number, string]>("SELECT seq,path FROM texts WHERE (seq,path)>(?,?) ORDER BY seq,path LIMIT 500").all(last.seq, last.path);
      for (const row of page) if (!live.has(row.path)) yield { path: row.path, at: Number.POSITIVE_INFINITY };
      if (page.length < 500) break;
      last = page.at(-1)!;
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    for (let at = newest.length - 1; at >= 0; at--) {
      if (at % 500 === 0) await new Promise<void>(resolve => setImmediate(resolve));
      yield { path: newest[at]!.path, at };
    }
  }

  /** The leading rows that fit, and what has to be evicted for them. */
  private async admit(rows: readonly TextRow[], overlays: boolean, signal: AbortSignal, pass?: PreparationPass): Promise<{ stored: readonly TextRow[]; evicted: string[]; remaining: number }> {
    if (!overlays && (!rows.length || (pass ? pass.full : this.full))) return { stored: [], evicted: [], remaining: 0 };
    const cachedBytes = (pathname: string) => this.db!.query<{ bytes: number }, [string]>("SELECT bytes FROM texts WHERE path=?").get(pathname)?.bytes;
    const total = this.db!.query<{ rows: number; bytes: number }, []>("SELECT rows,bytes FROM meta").get()!;
    // Leave space for a batch of transcript heads and index splits. A
    // reopened file near the page limit can still replace older rows, but
    // cannot keep growing just because its accounted text is small.
    const { used } = this.db!.query<{ used: number }, []>("SELECT page_count - freelist_count AS used FROM pragma_page_count, pragma_freelist_count").get()!;
    const pages = this.limits.pages ?? MAX_PAGES;
    const limit = Math.min(this.limits.bytes, this.pageBudget ?? Infinity, used + PAGE_RESERVE >= pages ? total.bytes : Infinity);
    let remaining = limit - total.bytes;
    if (pass ? pass.full : this.full) return { stored: [], evicted: [], remaining };
    const candidates = new Set<string>();
    let evictions = 0;
    let stored = 0;
    for (const row of rows) {
      const replaced = candidates.has(row.entry.path) ? undefined : cachedBytes(row.entry.path);
      total.rows += replaced === undefined ? 1 : 0;
      total.bytes += row.bytes - (replaced ?? 0);
      while (total.rows > this.limits.entries || total.bytes > limit) {
        signal.throwIfAborted();
        const victim = (await pass?.victims.next())?.value;
        if (!victim || victim.at <= row.at) {
          if (pass) pass.full = true;
          return { stored: rows.slice(0, stored), evicted: [...candidates].slice(0, evictions), remaining };
        }
        const bytes = cachedBytes(victim.path);
        if (bytes === undefined) continue;
        candidates.add(victim.path);
        total.rows--;
        total.bytes -= bytes;
      }
      remaining = limit - total.bytes;
      evictions = candidates.size;
      stored++;
    }
    return { stored: rows, evicted: [...candidates], remaining };
  }
}

const shared = globalThis as typeof globalThis & { __llvSearchProjection?: { filename: string; store: ConversationSearchProjection } };
export function conversationSearchProjection(): ConversationSearchProjection {
  const filename = path.join(stateDir(), "conversation-search-v1.sqlite");
  if (shared.__llvSearchProjection?.filename !== filename) {
    shared.__llvSearchProjection?.store.retire();
    shared.__llvSearchProjection = { filename, store: new ConversationSearchProjection(filename) };
  }
  return shared.__llvSearchProjection.store;
}
