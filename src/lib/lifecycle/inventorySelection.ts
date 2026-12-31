import { completedFileScan, lastScannedFiles, lastScannedProjectCatalog, type CachedFileScan, type FileScanSnapshot } from "@/lib/scanner/scanCache";
import type { FileEntry } from "@/lib/types";

/**
 * #860 — bounded selection for project-scoped catalog reads.
 *
 * The stall this exists to remove: `agent_activity(project, liveOnly, limit:10)`
 * ran `listFiles({ fresh: true, persist: false })` first — root discovery, a
 * process-table refresh, a tmux pane map and a tail read for every transcript in
 * the corpus — and only then applied `project`, `liveOnly` and `limit`. Ten rows
 * of answer cost one whole-corpus sweep, and a caller that gave up left the
 * sweep running.
 *
 * Two primitives replace it, both usable by any catalog surface (`agent_activity`
 * today, `list_conversations` next):
 *
 * 1. `selectConversationEntries` — pure. Filters and limits rows from ONE already
 *    completed scanner generation, so the cost of selection is a pass over
 *    metadata the process already holds.
 * 2. `hydrateWithBudget` — everything after selection (a transcript tail per
 *    selected row) runs at bounded concurrency under byte and time budgets and
 *    stops the moment its caller cancels.
 *
 * Neither ever starts a scan of its own. `completedGenerationSelection` reads the
 * published generation through `completedFileScan`, which joins the process-wide
 * single-generation lease rather than opening a private one.
 *
 * `list_conversations` reads the completed generation already but still filters
 * and slices the whole cloned corpus inline in `mcp/bindings.ts`. Its adoption is
 * one call — the filters below are the same set it applies:
 *
 * ```ts
 * const selection = await completedGenerationSelection(
 *   { project, query, limit },
 *   { completedFileScan, signal: deadline.signal },
 * );
 * ```
 *
 * That file belongs to another lane at the time of writing (#859), so the
 * adoption lands with it; nothing here needs to change for it.
 */

export type ConversationEngine = "claude" | "codex";

export interface ConversationSelectionCatalog {
  files: readonly FileEntry[];
  projectCatalog: readonly FileScanSnapshot["projectCatalog"][number][];
}

export interface ConversationSelectionRequest {
  project?: string;
  /** Resolve scope from the exact retained generation before filtering rows. */
  prepareProjectMatches?(catalog: ConversationSelectionCatalog): Promise<void>;
  /** A caller with canonical project resolution shares it with selection. */
  projectMatches?(entry: Pick<FileEntry, "project" | "path">): boolean;
  /** Restrict to rows the scan projects as live or a verified owner hosts. */
  liveOnly?: boolean;
  /** Admit recent work for tail verification even after the scanner's shorter live window. */
  recentWorkAfterMs?: number;
  /** Case-insensitive substring over title, project and path. */
  query?: string;
  limit: number;
  /**
   * Transcript paths the injected registry/runtime projection currently hosts.
   *
   * A completed generation can predate a launch by up to its refresh cadence, so
   * liveness filtered on the scan projection alone would drop a conversation
   * whose row the scan still projects as idle. Carrying the runtime's own answer
   * here is what makes serving `liveOnly` from a completed generation correct
   * instead of merely fast.
   *
   * This rescues only rows the generation HAS. A launch newer than the
   * generation has no row at all; `hostedSeen` in the result tells the caller
   * which hosted paths were missing so it can recover them by identity.
   */
  hostedPaths?: ReadonlySet<string>;
}

export interface ConversationSelection {
  /** At most `limit` rows, owners first, preserving generation order per group. */
  entries: FileEntry[];
  /** Rows matching every filter, before the limit truncated them. */
  matched: number;
  /** Conversation rows in the generation. */
  scanned: number;
  /**
   * Which `hostedPaths` the generation actually contains, whatever the filters
   * did with them.
   *
   * Widening the liveness filter can only rescue a row the generation already
   * has. A launch NEWER than the generation has no row to widen onto, and the
   * caller has to recover it by identity. This set is how the caller knows
   * which ones those are without a second pass over the corpus.
   */
  hostedSeen: ReadonlySet<string>;
  /** Null when the budget ended the wait: the rows, if any, are the last
      completed ones and their generation was not read. */
  generation: number | null;
  /** `pending`: no generation has completed in this process and the budget
      ended the wait for the first one, so there are no rows to select from. */
  cacheStatus: CachedFileScan["cacheStatus"] | "pending";
  /** Always false: a selection consumes a completed generation, never a sweep. */
  freshScan: boolean;
  selectionMs: number;
}

function abortError(reason?: unknown): Error {
  if (reason instanceof Error && reason.name === "AbortError") return reason;
  return new DOMException("catalog selection cancelled", "AbortError");
}

function isConversationRow(entry: FileEntry): boolean {
  return entry.engine === "claude" || entry.engine === "codex" || entry.engine === "copilot";
}

/**
 * Project/liveness/query filters and the row limit, applied to a completed
 * generation's rows. Pure: one walk, retaining at most `limit` rows per priority
 * group while counting every match.
 *
 * This function copies nothing, but the read that feeds it does:
 * `completedFileScan` hands every caller a `structuredClone` of the snapshot,
 * so twenty concurrent readers deep-copy the corpus twenty times. That clone
 * dominates the warm cost of a project read and is the next lever if the bar
 * tightens; it is not something selection can avoid from here.
 */
export function selectConversationEntries(
  files: readonly FileEntry[],
  request: ConversationSelectionRequest,
): Pick<ConversationSelection, "entries" | "matched" | "scanned" | "hostedSeen"> {
  const limit = Math.max(0, Math.floor(request.limit));
  const query = request.query ? request.query.toLocaleLowerCase() : "";
  const owned: FileEntry[] = [];
  const scanLive: FileEntry[] = [];
  const recentWork: FileEntry[] = [];
  const hostedSeen = new Set<string>();
  let matched = 0;
  let scanned = 0;
  for (const entry of files) {
    if (!isConversationRow(entry)) continue;
    scanned += 1;
    /* Recorded before the filters: a hosted row this generation holds under a
       different project is still a row the caller need not recover. */
    if (request.hostedPaths?.has(entry.path)) hostedSeen.add(entry.path);
    const currentlyOwned = request.hostedPaths?.has(entry.path) ?? false;
    const extra = request.liveOnly && entry.activity !== "live" && !currentlyOwned;
    if (extra) {
      if (request.recentWorkAfterMs == null || entry.activityReason === "jsonl_turn_completed"
        || !((entry.lastAgentWorkAt ?? 0) > request.recentWorkAfterMs
          || ((entry.activityReason === "mtime_recent" || entry.activityReason === "mtime_old"
            || entry.activityReason === "jsonl_turn_stalled") && entry.mtime * 1000 > request.recentWorkAfterMs))) continue;
    }
    if (request.projectMatches ? !request.projectMatches(entry) : request.project && entry.project !== request.project) continue;
    if (query && !`${entry.title}\n${entry.project}\n${entry.path}`.toLocaleLowerCase().includes(query)) continue;
    matched += 1;
    /* The completed scan can call a dead transcript `live` until its next
       refresh. Verified current owners must therefore take the bounded slots
       first; scan-only activity remains useful after them. */
    const group = currentlyOwned ? owned : extra ? recentWork : scanLive;
    if (group.length < limit) group.push(entry);
  }
  const entries = [...owned, ...scanLive, ...recentWork].slice(0, limit);
  return { entries, matched, scanned, hostedSeen };
}

export type CompletedGenerationRead = (
  options?: { revalidate?: boolean; signal?: AbortSignal | null },
) => Promise<CachedFileScan>;

export interface CompletedGenerationSelectionDependencies {
  completedFileScan: CompletedGenerationRead;
  signal?: AbortSignal | null;
  /**
   * The longest this selection waits for the generation. A process that holds
   * no generation waits for a whole-corpus scan otherwise: 2.9 s over 2,500
   * transcripts. Past the budget the selection answers from the last completed
   * rows as `stale`, or as `pending` with none, and the wait is left subscribed
   * so the scan finishes for the next read. `signal` keeps reaching that wait
   * until the scan settles.
   */
  budgetMs?: number;
  /** The last completed rows, never starting a scan. */
  lastCompletedFiles?: () => readonly FileEntry[] | null;
}

const BUDGET_SPENT = Symbol("catalog-budget-spent");

/** The generation, or `BUDGET_SPENT` when the budget ended first. A spent
    budget keeps the subscription, so the scan finishes for the next read. The
    caller's cancellation still reaches it for as long as the scan runs: the
    call that goes on to read its hosts after a spent budget can be cancelled,
    and that releases this subscription and no other. */
async function generationWithinBudget(
  dependencies: CompletedGenerationSelectionDependencies,
  budgetMs: number,
): Promise<CachedFileScan | typeof BUDGET_SPENT> {
  const caller = dependencies.signal ?? null;
  const subscription = new AbortController();
  const read = dependencies.completedFileScan({ signal: subscription.signal });
  const forward = () => subscription.abort(caller?.reason);
  caller?.addEventListener("abort", forward, { once: true });
  const settled = () => caller?.removeEventListener("abort", forward);
  void read.then(settled, settled);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      read,
      new Promise<typeof BUDGET_SPENT>((resolve) => { timer = setTimeout(() => resolve(BUDGET_SPENT), Math.max(0, budgetMs)); }),
      new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(abortError(caller?.reason));
        caller?.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) caller?.removeEventListener("abort", onAbort);
  }
}

/**
 * The seam a catalog surface consumes: one completed generation, filtered and
 * limited before anything opens a transcript. Cancellation reaches the scanner,
 * so a caller that gives up releases the generation it was waiting on.
 */
export async function completedGenerationSelection(
  request: ConversationSelectionRequest,
  dependencies: CompletedGenerationSelectionDependencies = { completedFileScan },
): Promise<ConversationSelection> {
  const startedAt = performance.now();
  if (dependencies.signal?.aborted) throw abortError(dependencies.signal.reason);
  const scan = dependencies.budgetMs === undefined
    ? await dependencies.completedFileScan({ signal: dependencies.signal ?? null })
    : await generationWithinBudget(dependencies, dependencies.budgetMs);
  if (dependencies.signal?.aborted) throw abortError(dependencies.signal.reason);
  if (scan === BUDGET_SPENT) {
    const completed = (dependencies.lastCompletedFiles ?? lastScannedFiles)();
    await request.prepareProjectMatches?.({ files: completed ?? [], projectCatalog: lastScannedProjectCatalog() ?? [] });
    if (dependencies.signal?.aborted) throw abortError(dependencies.signal.reason);
    return {
      ...selectConversationEntries(completed ?? [], request),
      generation: null,
      cacheStatus: completed ? "stale" : "pending",
      freshScan: false,
      selectionMs: performance.now() - startedAt,
    };
  }
  await request.prepareProjectMatches?.(scan.snapshot);
  if (dependencies.signal?.aborted) throw abortError(dependencies.signal.reason);
  const selected = selectConversationEntries(scan.snapshot.files, request);
  return {
    ...selected,
    generation: scan.generation,
    cacheStatus: scan.cacheStatus,
    freshScan: false,
    selectionMs: performance.now() - startedAt,
  };
}

export interface HydrationBudget {
  /** Reads in flight at once. */
  concurrency: number;
  /** Ceiling on the bytes this pass may charge itself across all reads. */
  maxBytes: number;
  /** Epoch milliseconds after which no further read starts; null for none. */
  deadlineAt: number | null;
  signal?: AbortSignal | null;
  now?: () => number;
}

export interface HydrationOutcome<R> {
  /** Hydrated values by their index in the input, so skipped rows stay absent
      rather than being represented by a fabricated value. */
  results: Map<number, R>;
  hydrated: number;
  skipped: number;
  bytes: number;
  stopped: "complete" | "byte_budget" | "deadline";
}

/**
 * Runs `hydrate` over `items` at bounded concurrency until the byte budget or
 * the deadline is reached, then reports what it refused instead of silently
 * finishing the list. A caller abort rejects: the work has no consumer left.
 */
export async function hydrateWithBudget<T, R>(
  items: readonly T[],
  cost: (item: T) => number,
  hydrate: (item: T, signal: AbortSignal | null) => Promise<R>,
  budget: HydrationBudget,
): Promise<HydrationOutcome<R>> {
  const now = budget.now ?? Date.now;
  const signal = budget.signal ?? null;
  const results = new Map<number, R>();
  let cursor = 0;
  let bytes = 0;
  let stopped: HydrationOutcome<R>["stopped"] = "complete";

  if (signal?.aborted) throw abortError(signal.reason);

  const worker = async (): Promise<void> => {
    while (true) {
      if (signal?.aborted) throw abortError(signal.reason);
      if (stopped !== "complete") return;
      if (cursor >= items.length) return;
      if (budget.deadlineAt !== null && now() >= budget.deadlineAt) {
        stopped = "deadline";
        return;
      }
      const index = cursor;
      const item = items[index]!;
      const charge = Math.max(0, cost(item));
      if (bytes + charge > budget.maxBytes) {
        stopped = "byte_budget";
        return;
      }
      cursor = index + 1;
      bytes += charge;
      results.set(index, await hydrate(item, signal));
    }
  };

  /* Settled, not raced: when one worker throws on the caller's abort, the others
     are mid-read. Rejecting on the first would leave their rejections without a
     handler — an unhandled rejection per cancelled call. Every worker is
     collected, then the first failure is rethrown. */
  const settled = await Promise.allSettled(Array.from(
    /* Never zero workers: `Array.from({ length: NaN })` is empty, which would
       skip every row while still reporting the pass as complete. */
    { length: Number.isFinite(budget.concurrency)
      ? Math.max(1, Math.min(Math.floor(budget.concurrency), items.length || 1))
      : 1 },
    () => worker(),
  ));
  const failure = settled.find((result) => result.status === "rejected");
  if (failure?.status === "rejected") throw failure.reason;

  return { results, hydrated: results.size, skipped: items.length - results.size, bytes, stopped };
}
