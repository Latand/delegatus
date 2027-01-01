import { listedConversations, workspaceRecords } from "@/lib/team/workspaceRecords";
import { requestWorkspaceScope, filterWorkspaceRows, workspaceDenied, workspaceRoute } from "@/lib/team/workspaceRoute";
import { compareConversationCatalogEntries, continueConversationSearch, conversationCatalogEntry, scopeConversationCatalog, catalogEntryToFileEntry, conversationCatalogReady, conversationCatalogSnapshot, ExpiredConversationCatalogCursorError, loadConversationCatalogPage, type ConversationCatalogEntry } from "@/lib/scanner/conversationCatalog";
import { conversationSearchProjection } from "@/lib/scanner/conversationSearchProjection";
import { searchTextForTranscript } from "@/lib/scanner/describe";
import { refreshConversationCatalog } from "@/lib/scanner/discover";
import { refreshFileCatalogMembership } from "@/lib/scanner/scanCache";
import { overlayConversationLineage } from "@/lib/agent/lineageMarkers";
import { deputyConversationRefs } from "@/lib/orchestrator/deputies";
import { overlaySessionProjects, overlaySessionTitles, searchSessionTitleProjector, sessionProjectProjection } from "@/lib/session/titleProjection";
import { projectAliasKeys } from "@/lib/projects/aliases";
import { projectRemoval } from "@/lib/projects/curation";
import { isDeletableProjectTranscript } from "@/lib/scanner/deleteSafety";
import { deletionRevision } from "../log/project-delete/revision";
import { cleanTitle } from "@/lib/title";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function pageLimit(value: string | null): number | undefined {
  if (!value || !/^\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

/* A full scan of a large corpus takes longer than an MCP control attempt lasts
   (15 s), and new conversations keep starting scans. A search therefore waits
   for a quick one only, then answers from the last completed catalog. */
const SEARCH_REFRESH_WAIT_MS = 2_000;
const SEARCH_BUDGET_MS = 6_000;
/** Kept back from the caller's deadline for the page itself and a busy loop. */
const ANSWER_RESERVE_MS = 2_500;

/** Time a search has left for waiting and matching. Only a caller that gives up at a known
 * moment (the MCP control client) sends one; it can shorten a wait, never extend it. */
function readBudget(request: Request): () => number | undefined {
  const deadlineAt = Number(request.headers.get("x-llv-read-deadline"));
  if (!Number.isFinite(deadlineAt) || deadlineAt <= 0) return () => undefined;
  return () => Math.max(0, deadlineAt - Date.now() - ANSWER_RESERVE_MS);
}

let catalogLoad: Promise<void> | undefined;
/** The first catalog of this process; concurrent readers share one discovery. */
async function firstCatalogReady(waitMs: number | undefined): Promise<boolean> {
  if (conversationCatalogReady()) return true;
  const load = catalogLoad ??= refreshConversationCatalog().finally(() => { catalogLoad = undefined; });
  if (waitMs === undefined) { await load; return true; }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([load, new Promise<void>(resolve => { timer = setTimeout(resolve, waitMs); })]);
  } finally {
    clearTimeout(timer);
    void load.catch(() => undefined);
  }
  return conversationCatalogReady();
}

async function workspaceGET(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const query = url.searchParams.get("q")?.trim() || undefined;
  // Only a search is bounded. A list waits for the complete catalog.
  const budget = query ? readBudget(request) : () => undefined;
  if (!await firstCatalogReady(budget())) {
    return Response.json({
      error: "the conversation catalog is still being read after a start; retry in a few seconds",
      code: "CONVERSATION_CATALOG_LOADING",
    }, { status: 503 });
  }
  // Cursor pages keep their frozen ordering. New reads reconcile membership
  // before selecting a page, without paying a full scan for transcript appends.
  const waitMs = query ? Math.min(SEARCH_REFRESH_WAIT_MS, budget() ?? Infinity) : undefined;
  const covered = Boolean(url.searchParams.get("cursor")) || await refreshFileCatalogMembership({ waitMs });
  const catalogRefreshing = Boolean(query) && !covered;
  /* The orchestrator's parallel selves leave nothing in the conversation lists
     (docs/design/ghost-seat.md §5): each is a fork of the seat in the seat's
     own project, so the catalog holds one row per ask. They stay readable by
     id and searchable through search_transcripts. An unreadable deputy file
     hides nothing. */
  const deputies = deputyConversationRefs();
  const hiddenPaths = new Set(deputies?.paths ?? []);
  const hiddenIds = new Set(deputies?.conversationIds ?? []);
  const scope = requestWorkspaceScope(request);
  const visible = (entries: readonly ConversationCatalogEntry[]) => filterWorkspaceRows(scope, entries).filter((entry) => !hiddenPaths.has(entry.path));
  const hydrateSearchText = (entry: ConversationCatalogEntry) => {
    if (entry.engine === "opencode") return entry;
    const text = searchTextForTranscript(entry.path, entry.size, entry.engine);
    return {
      ...entry,
      title: entry.kind === "session" && text.title ? cleanTitle(text.title, 120) : entry.title,
      firstPrompt: text.firstPrompt ?? "",
    };
  };
  const options = {
    authorityScope: scope ? JSON.stringify([scope.memberId, scope.projectFilter]) : "",
    project: url.searchParams.get("project")?.trim() || undefined,
    query,
    cursor: url.searchParams.get("cursor"),
    limit: pageLimit(url.searchParams.get("limit")),
  };
  // Registry ownership can move a row out of the caller's workspaces; the
  // page total is counted after that, so it never counts rows owned elsewhere.
  const searchable = (entries: readonly ConversationCatalogEntry[]) =>
    filterWorkspaceRows(scope, scopeConversationCatalog(visible(entries), sessionProjectProjection().projectByPath, options.project));
  const search = async (candidates: readonly ConversationCatalogEntry[], text: string) => {
    const { matches, examined } = await conversationSearchProjection().searchWithin(candidates, text,
      Math.min(SEARCH_BUDGET_MS, budget() ?? Infinity), { signal: request.signal, projectTitle: searchSessionTitleProjector() });
    return { matches, unsearched: examined < candidates.length
      ? { query: text, paths: candidates.slice(examined).map((entry) => entry.path) } : undefined };
  };
  try {
    let page;
    let revision: string | null = null;
    let projectTotal: number | undefined;
    if (options.cursor) {
      // The cursor owns its frozen ordering; do not rehydrate the corpus for
      // every page (including search pages). The final page overlay stays live.
      // An interrupted search first examines more of what it left, read from
      // the current catalog under the current permissions.
      await continueConversationSearch(options, ({ query: text, paths }) =>
        search(searchable(paths.flatMap((path) => conversationCatalogEntry(path) ?? [])), text));
      page = await loadConversationCatalogPage([], options, undefined, query ? undefined : hydrateSearchText);
      overlaySessionTitles(page.items);
    } else if (query) {
      // Newest first before matching, so a search cut by its budget has read
      // the most recent conversations and can continue in the same order.
      const candidates = searchable(conversationCatalogSnapshot()).toSorted(compareConversationCatalogEntries);
      const { matches, unsearched } = await search(candidates, query);
      if (options.project) projectTotal = candidates.length;
      // Text stays in SQLite; only matching entries reach the existing frozen
      // cursor pages.
      page = await loadConversationCatalogPage(matches, { ...options, query: undefined, unsearched });
      // The bounded final page re-runs the registry overlay: search projection
      // above carried only title/project, so without this the query branch
      // ships conversationId: null for registry-owned rows (#1040 review).
      overlaySessionTitles(page.items);
    } else {
      const source = visible(conversationCatalogSnapshot());
      const projectEntries = source.map((entry) => catalogEntryToFileEntry(entry));
      overlaySessionProjects(projectEntries);
      const projectByPath = new Map(projectEntries.map((entry) => [entry.path, entry.project]));
      const projected = filterWorkspaceRows(scope, source.map((entry) => ({ ...entry, project: projectByPath.get(entry.path) ?? entry.project })));
      // Resolve only after checking both original and registry ownership.
      // Never let an alias grant access to an otherwise hidden transcript.
      if (options.project) {
        const keys = projectAliasKeys(options.project);
        const members = new Set(keys);
        for (const entry of projected) if (members.has(entry.project)) entry.project = options.project;
        if (url.searchParams.get("deletion") === "1") {
          if (scope && keys.some(key => !scope.canAct(key))) return workspaceDenied();
          const targets = projected.filter(entry => entry.project === options.project && isDeletableProjectTranscript(entry));
          revision = await deletionRevision(projectRemoval(keys).revision, targets.map(entry => entry.path));
          if (!revision) return Response.json({ error: "conversation changed" }, { status: 409 });
        }
      }
      page = await loadConversationCatalogPage(projected, options, undefined, hydrateSearchText);
      overlaySessionTitles(page.items);
    }
    // A superseded round or an archived predecessor says so here as it does in
    // the files response, so a list that continues the board drops it (#1671).
    overlayConversationLineage(page.items);
    /* A cursor page reads the ordering frozen at its first page, and a row
       can be addressed by another path than the one the record holds: its
       conversation id catches both. */
    const shown = filterWorkspaceRows(requestWorkspaceScope(request), page.items).filter((item) => !hiddenPaths.has(item.path) && !(item.conversationId && hiddenIds.has(item.conversationId)));
    if (shown.length !== page.items.length) page = { ...page, items: shown, total: Math.max(0, page.total - (page.items.length - shown.length)) };
    // A row can name a conversation of a project the caller does not read.
    const records = workspaceRecords(request), placed = listedConversations(page.items);
    return Response.json({
      ...page,
      items: page.items.map((item) => records.file(item, placed)),
      ...(revision ? { revision } : {}),
      // Conversations started since the last completed scan may be missing.
      ...(catalogRefreshing ? { catalogRefreshing } : {}),
      // Lets a caller tell an empty search from an unknown project without a
      // second read.
      ...(projectTotal === undefined ? {} : { projectTotal }),
    });
  } catch (error) {
    if (error instanceof ExpiredConversationCatalogCursorError) {
      return Response.json({ error: "conversation catalog cursor expired" }, { status: 409 });
    }
    throw error;
  }
}

export const GET = workspaceRoute("/api/conversations", workspaceGET, true);
