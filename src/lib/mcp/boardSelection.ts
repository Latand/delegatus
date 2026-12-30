import { observeSqlite, parseSqliteJson } from "@/lib/sqliteReadAttribution";
import type { Database, SQLQueryBindings } from "bun:sqlite";
import { createHash } from "node:crypto";
import { canonicalProject, projectAliasSnapshot } from "@/lib/projects/aliases";
import { isStoredPipeline } from "@/lib/pipelines/storedRecord";
import { openArchivePredicate } from "@/lib/state/pipelineControllerSchedule";
import { LIST_ANSWER_BYTES } from "./listAnswers";

// History records admission with isStoredPipeline. Its triggers mark every
// changed row pending in the same transaction. Only those rows need parsing
// while the history projection catches up.
type Admission = { accepted: number | string; shadow: number | string | null };
function admissionSql(alias: string) {
  const key = `h.collection=${alias}.collection AND h.row_key=${alias}.row_key`;
  return `CASE WHEN EXISTS (SELECT 1 FROM history_pending h WHERE ${key}) THEN ${alias}.value_json
    ELSE EXISTS (SELECT 1 FROM history_inputs h WHERE ${key}) END`;
}
const pipelineAdmission = `${admissionSql("state_rows")} AS accepted,
  CASE WHEN collection='pipelines_archive' THEN (
    SELECT ${admissionSql("active")} FROM state_rows active
    WHERE active.collection='pipelines' AND active.row_key=state_rows.row_key
  ) END AS shadow`;
function admitted(row: Admission, source: Database) {
  const valid = (value: Admission["shadow"]) => typeof value === "string"
    ? isStoredPipeline(parseSqliteJson(value, source)) : value === 1;
  return valid(row.accepted) && !valid(row.shadow);
}

type Metadata = Admission & { id: string; time: string; project: string; status: string; placement: string; priority: string; hidden: number; text: string; links: string | null };
export type Source<T> = { filename: string; read: (id: string) => T | null; database?: Database | null };
export type BoardScope = { project: string; ids: string[]; query: string; updatedSince: string; queryIds?: string[];
  statuses?: string[]; states?: string[]; placement?: string; priorities?: string[]; openOnly?: boolean; includeClosed?: boolean };
export type ProjectSelection = { canonical: (project: string) => string; aliases: () => Record<string, string> };
const defaultProjects: ProjectSelection = { canonical: canonicalProject, aliases: () => projectAliasSnapshot().aliases };
const projections = new Map<string, BoardSelection>();

// Route configuration is also loaded by Node during next build. Resolve Bun's
// database only when a caller actually requests a selection index.
function sqliteDatabase(): typeof import("bun:sqlite").Database {
  const sqlite = process.getBuiltinModule?.("bun:sqlite") as typeof import("bun:sqlite") | undefined;
  if (!sqlite) throw new Error("Board selection requires the Bun runtime");
  return sqlite.Database;
}

/** One process-local scalar index per selection. Bootstrap reads selection
 * fields and validates pending pipelines. Later generations replay the
 * indexed SQLite change journal. Page records are fetched by primary key. */
export class BoardSelection {
  private db: Database;
  private readonly collections: readonly string[];
  private readonly revisions = new Map<string, number>();
  private readonly referenceCache = new Map<string, { revision: string; rows: unknown[] }>();
  private indexedProject = "";
  readonly work = { metadataRows: 0, recordReads: 0, rebuilds: 0 };
  constructor(private filename: string, private collection: "tasks" | "pipelines" | "flows",
    private projects: ProjectSelection = defaultProjects, private includeSettledArchive = false) {
    this.collections = collection === "pipelines" ? [collection, "pipelines_archive"] : [collection];
    const Database = sqliteDatabase();
    this.db = observeSqlite(new Database(":memory:"), "board-selection");
    this.db.exec(`CREATE TABLE rows(id TEXT PRIMARY KEY, time TEXT, project TEXT, status TEXT, placement TEXT, priority TEXT, hidden INTEGER, text TEXT);
      CREATE INDEX row_time ON rows(time DESC,id DESC);
      CREATE INDEX row_project ON rows(project,time DESC,id DESC);
      CREATE INDEX row_status ON rows(status,time DESC,id DESC);
      CREATE INDEX row_placement ON rows(placement,time DESC,id DESC);
      CREATE TABLE terms(term TEXT, id TEXT, PRIMARY KEY(term,id));
      CREATE INDEX terms_id ON terms(id);
      CREATE TABLE links(task TEXT, pipeline TEXT, PRIMARY KEY(task,pipeline));
      CREATE INDEX links_pipeline ON links(pipeline);`);
  }
  close() { this.db.close(); }
  // Keep the archive branch independently indexable for both metadata and
  // PR references. Both journals still advance the default board index.
  private sourceTable() {
    return this.collection === "pipelines" && !this.includeSettledArchive
      ? `(SELECT collection,row_key,value_json FROM state_rows WHERE collection='pipelines'
          UNION ALL SELECT collection,row_key,value_json FROM state_rows WHERE ${openArchivePredicate}) AS state_rows`
      : "state_rows";
  }
  private metadataSql(projects: readonly string[] = []) {
    const task = this.collection === "tasks";
    return `SELECT ${this.collection === "pipelines" ? pipelineAdmission : "1 AS accepted, NULL AS shadow"},
      json_extract(value_json,'$.id') AS id,
      json_extract(value_json,'$.${task ? "updatedAt" : "createdAt"}') AS time,
      json_extract(value_json,'$.project') AS project,
      json_extract(value_json,'$.${task ? "status" : "state"}') AS status,
      CASE WHEN COALESCE(json_extract(value_json,'$.placement'),'pinned') = 'pinned' AND json_type(value_json,'$.pos.x') IN ('integer','real') AND json_type(value_json,'$.pos.y') IN ('integer','real') THEN 'pinned' ELSE 'unplaced' END AS placement,
      CASE WHEN json_extract(value_json,'$.priority') IN ('high','low') THEN json_extract(value_json,'$.priority') ELSE 'normal' END AS priority,
      (json_extract(value_json,'$.${this.collection === "flows" ? "closedAt" : "hiddenAt"}') IS NOT NULL) AS hidden,
      ${this.collection === "flows" ? "''" : `json_extract(value_json,'$.${task ? "text" : "task"}')`} AS text,
      CASE WHEN json_type(value_json,'$.taskIds')='array' THEN json_extract(value_json,'$.taskIds') END AS links
      FROM ${this.sourceTable()} WHERE collection = ? ${task ? "AND row_key GLOB 't:*'" : ""}
      AND json_type(value_json,'$.id')='text'
      AND json_type(value_json,'$.project')='text'
      AND json_type(value_json,'$.${task ? "updatedAt" : "createdAt"}')='text'
      ${this.collection === "pipelines" ? "AND row_key=json_extract(value_json,'$.id')" : ""}
      ${projects.length ? `AND json_extract(value_json,'$.project') IN (${projects.map(() => "?").join(",")})` : ""}`;
  }
  private remove(id: string) {
    this.db.query("DELETE FROM rows WHERE id=?").run(id);
    this.db.query("DELETE FROM terms WHERE id=?").run(id);
    this.db.query("DELETE FROM links WHERE pipeline=?").run(id);
  }
  /** The task links of a row the record reader accepts, or null for a row it
   * rejects. A rejected active row falls back to the archive in that reader,
   * so it must never displace an archive candidate with the same id here. */
  private admit(row: Metadata, source: Database): string[] | null {
    this.work.metadataRows++;
    if (this.collection !== "pipelines") return [];
    if (!admitted(row, source) || row.links === null) return null;
    return parseSqliteJson(row.links, source) as string[];
  }
  private put(row: Metadata, taskIds: readonly string[]) {
    this.remove(row.id);
    const text = row.text.toLowerCase();
    const addLink = this.db.query("INSERT OR IGNORE INTO links VALUES (?,?)");
    for (const task of taskIds) addLink.run(task, row.id);
    this.db.query("INSERT INTO rows VALUES (?,?,?,?,?,?,?,?)").run(row.id, row.time, row.project, row.status, row.placement, row.priority, row.hidden, text);
    const add = this.db.query("INSERT OR IGNORE INTO terms VALUES (?,?)");
    for (const term of grams(text)) add.run(term, row.id);
  }
  sync(snapshot?: Database | null, project = "") {
    const Database = sqliteDatabase();
    const source = snapshot ?? observeSqlite(new Database(this.filename, { readonly: true }), "board-selection");
    try {
      if (!snapshot) source.exec("BEGIN");
      const readMeta = source.query<{ revision: number; change_floor: number }, [string]>("SELECT revision,change_floor FROM state_collections WHERE collection=?");
      const readChanges = source.query<{ row_key: string }, [string, number, number]>(
        "SELECT DISTINCT row_key FROM state_changes WHERE collection=? AND revision>? AND revision<=?"
      );
      const projectChanged = this.includeSettledArchive && this.indexedProject !== project;
      const updates = this.collections.flatMap(collection => {
        const meta = readMeta.get(collection);
        if (!meta) throw new Error(`missing ${collection} collection`);
        const previous = this.revisions.get(collection) ?? -1;
        if (meta.revision === previous && !projectChanged) return [];
        const reset = previous < 0 || previous > meta.revision || previous < meta.change_floor;
        const changes = reset ? [] : readChanges.all(collection, previous, meta.revision);
        return [{ collection, revision: meta.revision, changes: projectChanged ? [] : changes }];
      });
      if (!updates.length) return;
      this.db.transaction(() => {
        if (updates.some(update => !update.changes.length)) {
          this.work.rebuilds++;
          this.db.exec("DELETE FROM rows; DELETE FROM terms; DELETE FROM links;");
          // Hot pipelines share one index across project pages and unscoped task links.
          const indexedScope = this.collection === "pipelines" && !this.includeSettledArchive ? "" : project;
          const projectKeys = indexedScope ? [indexedScope, ...Object.keys(this.projects.aliases()).filter(key => this.projects.canonical(key) === indexedScope)] : [];
          const readRows = source.query<Metadata, SQLQueryBindings[]>(this.metadataSql(projectKeys));
          // Admitted active rows take precedence, as they do in the by-id reader.
          for (const collection of [...this.collections].reverse()) {
            for (const row of readRows.iterate(collection, ...projectKeys)) {
              const taskIds = this.admit(row, source);
              if (taskIds) this.put(row, taskIds);
            }
          }
        } else {
          const changedKeys = new Set(updates.flatMap(update => update.changes.map(change => change.row_key)));
          const readRow = source.query<Metadata, [string, string]>(`${this.metadataSql()} AND row_key=?`);
          // Archival changes both journals in one transaction. Resolve each
          // changed id once from the same snapshot across both collections.
          for (const key of changedKeys) {
            if (this.collection === "tasks" && !key.startsWith("t:")) continue;
            let admitted: { row: Metadata; taskIds: string[] } | null = null;
            for (const collection of this.collections) {
              const row = readRow.get(collection, key);
              const taskIds = row && this.admit(row, source);
              if (row && taskIds) { admitted = { row, taskIds }; break; }
            }
            if (admitted) this.put(admitted.row, admitted.taskIds);
            else this.remove(this.collection === "tasks" ? key.slice(2) : key);
          }
        }
      })();
      for (const update of updates) this.revisions.set(update.collection, update.revision);
      if (this.includeSettledArchive) this.indexedProject = project;
    } finally { if (!snapshot) source.close(); }
  }
  links(task: string): string[] {
    return this.withLinks(lookup => lookup(task));
  }
  /** A synchronous page observes one pipeline generation. Refresh once before
   * projecting its rows; the next request refreshes again. */
  withLinks<T>(read: (lookup: (task: string) => string[]) => T): T {
    this.sync();
    const links = this.db.query<{ pipeline: string }, [string]>("SELECT pipeline FROM links WHERE task=? ORDER BY pipeline");
    return read(task => links.all(task).map(row => row.pipeline));
  }
  projectKeys<T>(source: Source<T>): string[] {
    const Database = sqliteDatabase();
    const database = source.database ?? observeSqlite(new Database(this.filename, { readonly: true }), "board-selection");
    try {
      return database.query<{ project: string }, [string]>("SELECT DISTINCT json_extract(value_json,'$.project') AS project FROM state_rows WHERE collection=?")
        .all(this.collection).flatMap(row => typeof row.project === "string" ? [row.project] : []);
    } finally { if (!source.database) database.close(); }
  }
  /** Project directory counts read scalar fields without materializing tasks. */
  openTaskCounts<T>(source: Source<T>): Array<{ project: string; count: number }> {
    const Database = sqliteDatabase();
    const database = source.database ?? observeSqlite(new Database(this.filename, { readonly: true }), "board-selection");
    try {
      // Grouping the table itself sorts whole task payloads into temporary
      // files. Extract the two fields first, so only they reach the sorter.
      return database.query<{ project: string; count: number }, []>(`WITH task(project,open) AS MATERIALIZED (
          SELECT json_extract(value_json,'$.project'), json_extract(value_json,'$.status') IN ('inbox','assigned','blocked')
          FROM state_rows WHERE collection='tasks' AND row_key GLOB 't:*')
        SELECT project, SUM(CASE WHEN open THEN 1 ELSE 0 END) AS count FROM task GROUP BY project`).all();
    } finally { if (!source.database) database.close(); }
  }
  /** Project association fields in the authorized project. Pending pipelines
   * use the same admission check as ordinary selection. The forge cache
   * is joined at read time, so a cache refresh needs no registry revision. */
  referenceRecords<T>(source: Source<T>, project: string, ids?: readonly string[]): T[] {
    if (ids && !ids.length) return [];
    const Database = sqliteDatabase();
    const database = source.database ?? observeSqlite(new Database(this.filename, { readonly: true }), "board-selection");
    try {
      const projects = project ? [project, ...Object.keys(this.projects.aliases()).filter(key => this.projects.canonical(key) === project)] : [];
      const cacheKey = `${project}\0${ids?.join("\0") ?? "*"}`;
      const revision = database.query<{ collection: string; revision: number }, SQLQueryBindings[]>(
        `SELECT collection,revision FROM state_collections WHERE collection IN (${this.collections.map(() => "?").join(",")}) ORDER BY collection`
      ).all(...this.collections).map(row => `${row.collection}:${row.revision}`).join("|");
      const cached = this.referenceCache.get(cacheKey);
      if (cached?.revision === revision) return cached.rows as T[];
      const where = projects.length ? ` AND json_extract(value_json,'$.project') IN (${projects.map(() => "?").join(",")})` : "";
      const keys = ids ? ` AND row_key IN (${ids.map(() => "?").join(",")})` : "";
      const pipeline = this.collection === "pipelines";
      const columns = ["id", "project", pipeline ? "task" : "text", "workLinks", ...(pipeline ? ["taskIds", "branch", "createdAt", "closedAt"] : [])];
      const fields = columns.map(key => `'${key}', json_extract(value_json,'$.${key}')`).join(",");
      const provenance = pipeline ? `,'delivery', CASE WHEN json_type(value_json,'$.delivery.target') = 'object' THEN json_object('target', json_extract(value_json,'$.delivery.target')) ELSE NULL END,
        'runs', json_array(json_object('attempts', json(COALESCE((
        SELECT json_group_array(json_object('report', json_object('provenance', json_object('pullRequest', json_extract(attempt.value,'$.report.provenance.pullRequest')))))
        FROM json_each(state_rows.value_json,'$.runs') AS run, json_each(run.value,'$.attempts') AS attempt
        WHERE json_extract(attempt.value,'$.report.provenance.pullRequest.number') IS NOT NULL
      ),'[]'))))` : "";
      const collections = this.collections.map(() => "?").join(",");
      const admission = pipeline ? `${pipelineAdmission},` : "";
      const result = database.query<Admission & { value: string }, SQLQueryBindings[]>(`SELECT ${admission} json_object(${fields}${provenance}) AS value FROM ${this.sourceTable()}
        WHERE collection IN (${collections})${this.collection === "tasks" ? " AND row_key GLOB 't:*'" : ""}${where}${keys}`);
      const rows = [];
      for (const row of result.iterate(...this.collections, ...projects, ...(ids ?? []))) {
        if (!pipeline || admitted(row, database)) rows.push(parseSqliteJson(row.value, database));
      }
      if (rows.length <= 4096) {
        this.referenceCache.set(cacheKey, { revision, rows });
        while (this.referenceCache.size > 4) this.referenceCache.delete(this.referenceCache.keys().next().value!);
      }
      return rows;
    } finally { if (!source.database) database.close(); }
  }
  page<T, Row>(source: Source<T>, scope: BoardScope, cursor: unknown, limit: number, project: (record: T) => Row) {
    const hash = createHash("sha256").update(JSON.stringify(scope)).digest("hex").slice(0, 16);
    let boundary: { id: string; time: string } | null = null, cursorReset = false;
    if (cursor) try {
      const decoded = JSON.parse(Buffer.from(String(cursor).slice(0, 2048), "base64url").toString());
      if (decoded.scope !== hash || typeof decoded.id !== "string" || typeof decoded.time !== "string") throw new Error("scope");
      boundary = decoded;
    } catch { cursorReset = true; }
    let candidates: Array<{ id: string; time: string; project: string }>, total: number, remaining: number;
    const keyed = new Map<string, T>();
    if (scope.ids.length) {
      // A cold one-id read never bootstraps or traverses the board index.
      candidates = [];
      for (const id of scope.ids) {
        this.work.recordReads++;
        const record = source.read(id);
        if (!record) continue;
        const row = record as Record<string, any>;
        const time = String(this.collection === "tasks" ? row.updatedAt : row.createdAt);
        if (!matches(row, scope, this.collection, this.projects.canonical)) continue;
        keyed.set(id, record); candidates.push({ id, time, project: String(row.project ?? "") });
      }
      candidates.sort(compare);
      total = candidates.length;
      candidates = candidates.filter(row => !boundary || compare(row, boundary) > 0);
      remaining = candidates.length;
      candidates = candidates.slice(0, limit);
    } else {
      this.sync(source.database, scope.project);
      const { from, where, values } = this.where(scope);
      total = this.db.query<{ n: number }, SQLQueryBindings[]>(`SELECT count(*) AS n FROM ${from} WHERE ${where}`).get(...values)!.n;
      const after = boundary ? " AND (time < ? OR (time = ? AND id < ?))" : "";
      const bindings: SQLQueryBindings[] = boundary ? [...values, boundary.time, boundary.time, boundary.id] : values;
      remaining = boundary ? this.db.query<{ n: number }, SQLQueryBindings[]>(`SELECT count(*) AS n FROM ${from} WHERE ${where}${after}`).get(...bindings)!.n : total;
      candidates = this.db.query<{ id: string; time: string; project: string }, SQLQueryBindings[]>(`SELECT id,time,project FROM ${from} WHERE ${where}${after} ORDER BY time DESC,id DESC LIMIT ?`).all(...bindings, limit);
    }
    const rows: Row[] = [];
    let bytes = 2, last: { id: string; time: string } | undefined;
    for (const candidate of candidates) {
      let record = keyed.get(candidate.id);
      if (!record) { this.work.recordReads++; record = source.read(candidate.id) ?? undefined; }
      if (!record) continue;
      const sourceRow = record as Record<string, unknown>;
      // The pipeline store revives canonical project keys. Keep the guard
      // against archived fallbacks from a different project with the same id.
      const sameProject = sourceRow.project === candidate.project
        || (this.collection === "pipelines" && sourceRow.project === this.projects.canonical(candidate.project));
      if (sourceRow.id !== candidate.id || !sameProject
        || !matches(sourceRow, scope, this.collection, this.projects.canonical)) continue;
      const row = project(record), size = Buffer.byteLength(JSON.stringify(row)) + 1;
      if (rows.length && bytes + size > LIST_ANSWER_BYTES) break;
      rows.push(row); bytes += size; last = candidate;
    }
    const remainingCount = remaining - rows.length;
    return { rows, count: rows.length, total, remainingCount, hasMore: remainingCount > 0,
      nextCursor: remainingCount > 0 && last ? Buffer.from(JSON.stringify({ scope: hash, ...last })).toString("base64url") : null,
      omittedCount: total - rows.length, cursorReset };
  }
  private where(scope: BoardScope) {
    const clauses = ["1"], values: SQLQueryBindings[] = [];
    let from = "rows";
    const set = (column: string, items: string[]) => {
      if (items.length) { clauses.push(`${column} IN (${items.map(() => "?").join(",")})`); values.push(...items); }
    };
    if (scope.project) set("project", [scope.project, ...Object.keys(this.projects.aliases()).filter(key => this.projects.canonical(key) === scope.project)]);
    set("status", scope.statuses ?? expandStates(scope.states ?? []));
    if (scope.placement) set("placement", [scope.placement]);
    set("priority", scope.priorities ?? []);
    if (scope.openOnly) clauses.push("status != 'done'");
    if (this.collection !== "tasks" && !scope.includeClosed) clauses.push("status != 'closed' AND hidden=0");
    if (scope.updatedSince) { clauses.push("time >= ?"); values.push(scope.updatedSince); }
    if (scope.queryIds !== undefined) {
      set("id", scope.queryIds);
      if (!scope.queryIds.length) clauses.push("0");
    } else if (scope.query) {
      if (scope.project && this.collection === "pipelines" && !this.includeSettledArchive) {
        // The hot index spans projects. Seek the project's rows and aliases
        // before testing titles so unrelated projects add no search work.
        from = "rows INDEXED BY row_project";
      } else {
        const terms = [...grams(scope.query, Math.min(3, scope.query.length))];
        // Pick the narrowest indexed posting, then verify the exact substring.
        const term = terms.sort((a, b) => this.termCount(a) - this.termCount(b))[0]!;
        clauses.push("id IN (SELECT id FROM terms WHERE term=?)"); values.push(term);
      }
      clauses.push("instr(text,?) > 0"); values.push(scope.query);
    }
    return { from, where: clauses.join(" AND "), values };
  }
  private termCount(term: string) { return this.db.query<{ n: number }, [string]>("SELECT count(*) AS n FROM terms WHERE term=?").get(term)!.n; }
}
function grams(text: string, only?: number) {
  const result = new Set<string>();
  for (let n = only ?? 1; n <= (only ?? 3); n++) for (let i = 0; i + n <= text.length; i++) result.add(text.slice(i, i + n));
  return result;
}
function expandStates(states: string[]) { return [...new Set(states.flatMap(state => state === "open" ? ["draft", "provisioning", "running", "paused", "needs_decision", "needs_review"] : [state]))]; }
function matches(row: Record<string, any>, scope: BoardScope, collection: string, canonical: (project: string) => string) {
  const task = collection === "tasks", states = scope.statuses ?? expandStates(scope.states ?? []);
  return (!scope.project || canonical(row.project) === scope.project)
    && (!states.length || states.includes(task ? row.status : row.state))
    && (!scope.openOnly || row.status !== "done") && (!scope.placement || row.placement === scope.placement)
    && (!scope.priorities?.length || scope.priorities.includes(row.priority === "high" || row.priority === "low" ? row.priority : "normal"))
    && (task || scope.includeClosed || (row.state !== "closed" && !(collection === "flows" ? row.closedAt : row.hiddenAt)))
    && (!scope.updatedSince || (task ? row.updatedAt : row.createdAt) >= scope.updatedSince)
    && (scope.queryIds !== undefined ? scope.queryIds.includes(row.id) : !scope.query || (task ? row.text : row.task).toLowerCase().includes(scope.query));
}
function compare(a: { time: string; id: string }, b: { time: string; id: string }) { return a.time === b.time ? (a.id > b.id ? -1 : a.id === b.id ? 0 : 1) : a.time > b.time ? -1 : 1; }
export function boardSelection(filename: string, collection: "tasks" | "pipelines" | "flows", includeSettledArchive = false) {
  const key = `${filename}:${collection}:${includeSettledArchive}`;
  let projection = projections.get(key);
  if (!projection) { projection = new BoardSelection(filename, collection, defaultProjects, includeSettledArchive); projections.set(key, projection); }
  return projection;
}
