import { createHash } from "node:crypto";
import type { SQLQueryBindings } from "bun:sqlite";
import { databaseFileIdentity, databaseSwapInProgress } from "@/lib/state/currentDatabase";
import { pipelineTaskMembershipReady } from "@/lib/state/pipelineEvidenceIndex";
import { sharedStateReadonlyDatabase } from "@/lib/state/sqliteStateStore";
import { taskListFields, taskListIndex, taskListIndexCurrent, taskListSeekSql } from "@/lib/state/taskListIndexes";
import { parseSqliteJson } from "@/lib/sqliteReadAttribution";
import { canonicalProject, projectAliasKeys } from "@/lib/projects/aliases";
import { activeOperatorRequest } from "@/lib/tasks/operatorRequest";
import { taskPriority, type BoardTask } from "@/lib/tasks/types";
import { yieldToRuntime } from "@/lib/cooperative";
import type { BoardScope, Source } from "./boardSelection";
import { LIST_ANSWER_BYTES } from "./listAnswers";
import { McpToolRefusal } from "./server";

const SCAN_LIMIT = 256;
const LINK_LIMIT = 64;
const STATUSES = ["inbox", "assigned", "blocked", "done"];
const COUNTS = ["total", "remainingCount", "omittedCount"];
type Position = { id: string; time: string };
type Candidate = Position & { project: string; status: string };
type Partition = { key: string; state: string };
type Batch = { partition: Partition; rows: Candidate[]; hasMore: boolean };
type ReferenceTask = Pick<BoardTask, "id" | "project" | "text" | "workLinks">;
export type TaskReferenceMatcher = (task: ReferenceTask) => boolean | undefined;
type Metadata = { text?: string; placement?: string; priority?: string; workLinks?: string; marked?: number };
const compare = (a: Position, b: Position) => Buffer.compare(Buffer.from(b.time), Buffer.from(a.time))
  || Buffer.compare(Buffer.from(b.id), Buffer.from(a.id));

function scopeKey(scope: BoardScope) {
  return createHash("sha256").update(JSON.stringify(scope)).digest("hex").slice(0, 16);
}

export function deferredTaskPage() {
  return { rows: [], count: 0, hasMore: null, nextCursor: null, cursorReset: false, partial: true,
    omissions: ["taskPage", ...COUNTS], retryHint: "Retry the same filters without a cursor after the task index is available." };
}

function deferredDeadlineTaskPage(cursor?: string) {
  return { ...deferredTaskPage(), ...(cursor ? { hasMore: true, nextCursor: cursor } : {}),
    retryHint: "The task page time budget was exhausted; retry the same filters and cursor." };
}

/** Membership is maintained by the state store's fenced schema and triggers,
 * including writes that bypass the current process or change journal. */
export function taskListLinks(filename: string) {
  if (!databaseFileIdentity(filename) || databaseSwapInProgress(filename)) return undefined;
  const db = sharedStateReadonlyDatabase(filename);
  const names = new Set(db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE name GLOB 'pipeline_task_membership*'").all().map(row => row.name));
  if (!pipelineTaskMembershipReady(names)) return undefined;
  return (task: string) => {
    const rows = sharedStateReadonlyDatabase(filename).query<{ row_key: string }, [string, number]>(`
      SELECT row_key FROM pipeline_task_membership INDEXED BY pipeline_task_membership_lookup
      WHERE task_id=? AND collection='pipelines' ORDER BY row_key LIMIT ?`).all(task, LINK_LIMIT + 1);
    return rows.length > LINK_LIMIT ? undefined : rows.map(row => row.row_key);
  };
}

/** The PR matcher projects only lanes reached through the keyed membership. */
export function withTaskReferenceBudget<T>(filename: string, ids: readonly string[], read: (db: NonNullable<Source<T>["database"]>) => T): T | undefined {
  const db = sharedStateReadonlyDatabase(filename);
  return db.transaction(() => {
    const size = db.query<{ bytes: number }, string[]>(`SELECT sum(length(CAST(value_json AS BLOB))) AS bytes
      FROM state_rows WHERE collection='pipelines' AND row_key IN (${ids.map(() => "?").join(",")})`).get(...ids);
    if (!size || size.bytes > 2 * 1024 * 1024) return undefined;
    return read(db);
  })();
}

/** Each index seek is limited within a project/status partition, including at
 * deep cursors and ties. Merge only a bounded prefix, then check the other
 * filters. An empty sparse page can advance to the last inspected candidate. */
export async function indexedTaskPage<Row>(
  source: Source<BoardTask>, scope: BoardScope, cursor: unknown, limit: number,
  project: (task: BoardTask) => Row,
  { checkpoint, deadline, matchesReference, signal, now = () => performance.now() }: { checkpoint: () => void; deadline: number; matchesReference?: TaskReferenceMatcher; signal?: AbortSignal; now?: () => number },
) {
  const hash = scopeKey(scope);
  let boundary: Position | undefined, cursorReset = false;
  if (cursor) try {
    const decoded = JSON.parse(Buffer.from(String(cursor).slice(0, 2048), "base64url").toString());
    if (decoded.scope !== hash || typeof decoded.id !== "string" || typeof decoded.time !== "string") throw Error("cursor scope");
    boundary = decoded;
  } catch { cursorReset = true; }
  if (scope.ids.length > SCAN_LIMIT) return { ...deferredTaskPage(), retryHint: "Request at most 256 task ids at a time." };
  const identity = databaseFileIdentity(source.filename);
  const expired = () => now() >= deadline;
  const statuses = (scope.statuses?.length ? scope.statuses : STATUSES).filter(status => !scope.openOnly || status !== "done");
  const matchesText = (task: ReferenceTask) => matchesReference ? matchesReference(task)
    : !scope.query || task.text.toLowerCase().includes(scope.query);
  const matchesTask = (task: BoardTask) => (!scope.project || canonicalProject(task.project) === scope.project)
    && statuses.includes(task.status) && (!scope.placement || task.placement === scope.placement)
    && (!scope.priorities?.length || scope.priorities.includes(taskPriority(task)))
    && (!scope.operatorRequest || !!activeOperatorRequest(task))
    && task.updatedAt >= scope.updatedSince && matchesText(task);

  let started = now();
  const pause = async () => {
    if (now() - started < 8) return;
    await yieldToRuntime(signal);
    checkpoint();
    started = now();
  };
  const { project: storedProject, status, time } = taskListFields;
  const partitions: Partition[] = scope.ids.length || !statuses.length ? []
    : (scope.project ? projectAliasKeys(scope.project) : [""]).flatMap(key => statuses.map(state => ({ key, state })));
  const scan = async (after: Position | undefined, inspect: (candidate: Candidate) => void) => {
    // Keep one bounded batch per partition and inspect at most SCAN_LIMIT
    // candidates. The extra row in a seek distinguishes a full batch from EOF.
    const batchSize = Math.max(8, Math.ceil(SCAN_LIMIT / Math.max(1, partitions.length)));
    const readBatch = async (partition: Partition, position: Position | undefined) => {
      if (expired()) return null;
      const { key, state } = partition;
      const db = sharedStateReadonlyDatabase(source.filename);
      const seek = (phase: "head" | "tied" | "older", bindings: SQLQueryBindings[], cap: number) =>
        db.query<Candidate, SQLQueryBindings[]>(taskListSeekSql(!!key, phase)).all(...(key ? [key, state] : [state]), ...bindings, cap);
      // Separate seeks keep the id constraint indexed when thousands of rows
      // share the same timestamp as the cursor.
      const cap = batchSize + 1;
      const sameTime = position && position.time >= scope.updatedSince
        ? seek("tied", [position.time, position.id], cap) : [];
      const older = position && sameTime.length < cap
        ? seek("older", [position.time, scope.updatedSince], cap - sameTime.length)
        : position ? [] : seek("head", [scope.updatedSince], cap);
      const rows = [...sameTime, ...older];
      if (expired()) return null;
      await pause();
      const hasMore = rows.length > batchSize;
      if (hasMore) rows.pop();
      return { partition, rows: rows.reverse(), hasMore };
    };

    // Keep the newest available candidate at the end. A partition is refilled
    // only after its last buffered row wins the merge, before choosing again.
    const batches: Batch[] = [];
    const compareBatches = (a: Batch, b: Batch) => compare(b.rows.at(-1)!, a.rows.at(-1)!);
    for (const partition of partitions) {
      const batch = await readBatch(partition, after);
      if (!batch) return "deadline";
      if (batch.rows.length) batches.push(batch);
    }
    batches.sort(compareBatches);

    const seen = new Set<string>();
    while (batches.length) {
      if (seen.size === SCAN_LIMIT) return "capped";
      if (expired()) return "deadline";
      let batch = batches.pop()!;
      const row = batch.rows.pop()!;
      if (!seen.has(row.id)) {
        seen.add(row.id);
        inspect(row);
        await pause();
      }
      if (!batch.rows.length && batch.hasMore) {
        if (seen.size === SCAN_LIMIT) return "capped";
        const next = await readBatch(batch.partition, row);
        if (!next) return "deadline";
        batch = next;
      }
      if (!batch.rows.length) continue;
      let low = 0, high = batches.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (compareBatches(batches[mid]!, batch) < 0) low = mid + 1;
        else high = mid;
      }
      batches.splice(low, 0, batch);
    }
    return "complete";
  };

  const hasMetadataFilters = Boolean(scope.placement || scope.priorities?.length || scope.query || scope.operatorRequest);
  const matchCandidate = (candidate: Candidate) => {
    if (!hasMetadataFilters) return true;
    const db = sharedStateReadonlyDatabase(source.filename);
    const row = db.query<Metadata, [string, string, string, string]>(`
      SELECT ${scope.placement ? "CASE WHEN COALESCE(json_extract(value_json,'$.placement'),'pinned')='pinned' AND json_type(value_json,'$.pos.x') IN ('real','integer') AND json_type(value_json,'$.pos.y') IN ('real','integer') THEN 'pinned' ELSE 'unplaced' END" : "NULL"} AS placement,
        ${scope.priorities?.length ? "json_extract(value_json,'$.priority')" : "NULL"} AS priority,
        ${scope.query ? "json_extract(value_json,'$.text')" : "NULL"} AS text,
        ${matchesReference ? "json_extract(value_json,'$.workLinks')" : "NULL"} AS workLinks,
        ${scope.operatorRequest ? "json_type(value_json,'$.operatorRequest')='object' AND json_type(value_json,'$.operatorRequest.cleared') IS NULL" : "NULL"} AS marked
      FROM state_rows WHERE collection='tasks' AND row_key=? AND ${time}=? AND ${storedProject}=? AND ${status}=?
    `).get("t:" + candidate.id, candidate.time, candidate.project, candidate.status);
    return !!row && (!scope.placement || row.placement === scope.placement)
      && (!scope.priorities?.length || scope.priorities.includes(taskPriority(row)))
      && (!scope.operatorRequest || !!row.marked)
      && matchesText({ id: candidate.id, project: candidate.project, text: typeof row.text === "string" ? row.text : "",
        ...(row.workLinks ? { workLinks: parseSqliteJson(row.workLinks, db) } : {}) });
  };

  const keyed = new Map<string, BoardTask>();
  let referenceDeferred = false;
  const rows: Row[] = [];
  const tail: Candidate[] = [];
  let last: Position | undefined;
  let bytes = 2, skipped = false, pageFull = false;
  const matches = (candidate: Candidate) => scope.ids.length ? true : matchCandidate(candidate);
  const append = (candidate: Candidate) => {
    const task = keyed.get(candidate.id) ?? source.read(candidate.id);
    // The keyed payload may be newer than the seek. Recheck its scope and
    // cursor position before returning it.
    const current = task && task.updatedAt === candidate.time ? matchesTask(task) : false;
    if (current === undefined) referenceDeferred = true;
    if (task && current) {
      const row = project(task), size = Buffer.byteLength(JSON.stringify(row)) + 1;
      if (rows.length && bytes + size > LIST_ANSWER_BYTES) return false;
      rows.push(row);
      bytes += size;
    } else skipped = true;
    return true;
  };
  const inspect = (candidate: Candidate) => {
    if (tail.length) {
      tail.push(candidate);
      return;
    }
    const match = matches(candidate);
    if (match === undefined) referenceDeferred = true;
    // After filling the page, advance past confirmed misses up to the first
    // potential match. Leave that candidate on the far side of the cursor.
    if (pageFull ? match !== false : match && !append(candidate)) {
      pageFull = true;
      tail.push(candidate);
      return;
    }
    last = candidate;
    pageFull = rows.length === limit;
  };
  let outcome: Awaited<ReturnType<typeof scan>> = "complete";
  const resume = boundary && typeof cursor === "string" ? cursor : undefined;
  if (scope.ids.length) {
    for (const id of scope.ids) {
      if (expired()) return deferredDeadlineTaskPage(resume);
      const task = source.read(id);
      const matches = task ? matchesTask(task) : false;
      if (matches === undefined) referenceDeferred = true;
      if (task && matches) keyed.set(id, task);
      await pause();
    }
    const candidates = [...keyed.values()].map(task => ({ id: task.id, time: task.updatedAt, project: task.project, status: task.status })).sort(compare);
    for (const candidate of candidates) {
      if (boundary && compare(candidate, boundary) <= 0) continue;
      if (expired()) {
        outcome = "deadline";
        if (!last) return { ...deferredDeadlineTaskPage(resume), hasMore: true };
        break;
      }
      inspect(candidate);
      await pause();
    }
  } else {
    if (!identity || databaseSwapInProgress(source.filename)) return deferredTaskPage();
    const db = sharedStateReadonlyDatabase(source.filename);
    const index = scope.project ? taskListIndex.project : taskListIndex.installation;
    const definition = db.query<{ sql: string }, [string]>("SELECT sql FROM sqlite_master WHERE type='index' AND name=?").get(index)?.sql;
    if (!taskListIndexCurrent(index, definition)) return deferredTaskPage();
    outcome = await scan(boundary, inspect);
    if (outcome === "deadline" && !last) {
      checkpoint();
      throw new McpToolRefusal("The task page time budget ran out before the index scan could advance. Retry the same filters and cursor with a fresh request ID, or request known task ids.",
        { code: "task_page_budget_exhausted", retryable: true });
    }
  }

  // Count the buffered tail only when the bounded scan reached exhaustion.
  let deadlineHit = outcome === "deadline";
  const pageDeadlineHit = deadlineHit && !pageFull;
  const count = async (candidates: Candidate[], countingPage: boolean) => {
    let n = 0;
    for (const candidate of candidates) {
      if (expired()) { deadlineHit = true; return undefined; }
      const match = matches(candidate);
      if (match === undefined) {
        if (countingPage) referenceDeferred = true;
        return undefined;
      }
      if (match) n++;
      await pause();
    }
    return n;
  };
  const remainingCount = !skipped && !referenceDeferred && outcome === "complete" ? await count(tail, true) : undefined;
  let total: number | undefined;
  if (scope.ids.length && !referenceDeferred) total = keyed.size;
  else if (remainingCount !== undefined) {
    if (!boundary) total = rows.length + remainingCount;
    else {
      const head: Candidate[] = [];
      const headOutcome = await scan(undefined, candidate => { head.push(candidate); });
      if (headOutcome === "deadline") deadlineHit = true;
      else if (headOutcome === "complete") total = await count(head, false);
    }
  }
  const hasMore = remainingCount === undefined ? tail.length > 0 || outcome !== "complete" : remainingCount > 0;
  const nextCursor = hasMore && last ? Buffer.from(JSON.stringify({ scope: hash, id: last.id, time: last.time })).toString("base64url") : null;
  if (databaseFileIdentity(source.filename) !== identity || databaseSwapInProgress(source.filename)) return deferredTaskPage();
  checkpoint();
  const pageOmitted = pageDeadlineHit || referenceDeferred || hasMore && !last;
  const omissions = [...(pageOmitted ? ["taskPage"] : []), ...(total === undefined ? ["total"] : []),
    ...(remainingCount === undefined ? ["remainingCount"] : []), ...(total === undefined ? ["omittedCount"] : [])];
  // An exhausted empty continuation has a complete task result even when a
  // head recount cannot establish the full-query total.
  const emptyExhausted = !pageOmitted && !rows.length && remainingCount === 0;
  return {
    rows, count: rows.length, hasMore, nextCursor, cursorReset,
    ...(total === undefined ? {} : { total, omittedCount: total - rows.length }),
    ...(remainingCount === undefined ? {} : { remainingCount }),
    ...(omissions.length ? { omissions } : {}),
    ...(omissions.length && !emptyExhausted ? { partial: true as const } : {}),
    ...(deadlineHit ? { retryHint: nextCursor
      ? "The task page time budget was exhausted. Follow nextCursor with the same filters."
      : "The task page time budget was exhausted; retry the same filters and cursor." }
      : referenceDeferred ? { retryHint: "Look up the PR association on the relevant task or pipeline by id." }
      : hasMore && !nextCursor ? { retryHint: "Retry this page with the same filters." } : {}),
  };
}
