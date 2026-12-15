import { requestWorkspaceScope, filterWorkspaceRows, workspaceRoute } from "@/lib/team/workspaceRoute";
import { scopeConversationCatalog, catalogEntryToFileEntry, conversationCatalogReady, conversationCatalogSnapshot, ExpiredConversationCatalogCursorError, loadConversationCatalogPage } from "@/lib/scanner/conversationCatalog";
import { conversationSearchProjection } from "@/lib/scanner/conversationSearchProjection";
import { searchTextForTranscript } from "@/lib/scanner/describe";
import { refreshConversationCatalog } from "@/lib/scanner/discover";
import { refreshFileCatalogMembership } from "@/lib/scanner/scanCache";
import { overlayConversationLineage } from "@/lib/agent/lineageMarkers";
import { deputyConversationRefs } from "@/lib/orchestrator/deputies";
import { overlaySessionProjects, overlaySessionTitles, searchSessionTitleProjector, sessionProjectProjection } from "@/lib/session/titleProjection";
import { cleanTitle } from "@/lib/title";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function pageLimit(value: string | null): number | undefined {
  if (!value || !/^\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

async function workspaceGET(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (!conversationCatalogReady()) await refreshConversationCatalog();
  // Cursor pages keep their frozen ordering. New reads reconcile membership
  // before selecting a page, without paying a full scan for transcript appends.
  if (!url.searchParams.get("cursor")) await refreshFileCatalogMembership();
  const query = url.searchParams.get("q")?.trim() || undefined;
  /* The orchestrator's parallel selves leave nothing in the conversation lists
     (docs/design/ghost-seat.md §5): each is a fork of the seat in the seat's
     own project, so the catalog holds one row per ask. They stay readable by
     id and searchable through search_transcripts. An unreadable deputy file
     hides nothing. */
  const deputies = deputyConversationRefs();
  const hiddenPaths = new Set(deputies?.paths ?? []);
  const hiddenIds = new Set(deputies?.conversationIds ?? []);
  const source = filterWorkspaceRows(requestWorkspaceScope(request), conversationCatalogSnapshot()).filter((entry) => !hiddenPaths.has(entry.path));
  const hydrateSearchText = (entry: (typeof source)[number]) => {
    if (entry.engine === "opencode") return entry;
    const text = searchTextForTranscript(entry.path, entry.size, entry.engine);
    return {
      ...entry,
      title: entry.kind === "session" && text.title ? cleanTitle(text.title, 120) : entry.title,
      firstPrompt: text.firstPrompt ?? "",
    };
  };
  const scope = requestWorkspaceScope(request);
  const options = {
    authorityScope: scope ? JSON.stringify([scope.memberId, scope.projectFilter]) : "",
    project: url.searchParams.get("project")?.trim() || undefined,
    query,
    cursor: url.searchParams.get("cursor"),
    limit: pageLimit(url.searchParams.get("limit")),
  };
  try {
    let page;
    if (options.cursor) {
      // The cursor owns its frozen ordering; do not rehydrate the corpus for
      // every page (including search pages). The final page overlay stays live.
      page = await loadConversationCatalogPage([], options, undefined, query ? undefined : hydrateSearchText);
      overlaySessionTitles(page.items);
    } else if (query) {
      // Registry ownership can move a row out of the caller's workspaces; the
      // page total is counted after that, so it never counts rows owned elsewhere.
      const scoped = filterWorkspaceRows(scope, scopeConversationCatalog(source, sessionProjectProjection().projectByPath, options.project));
      const projected = await conversationSearchProjection().search(scoped, query, {
        signal: request.signal,
        projectTitle: searchSessionTitleProjector(),
      });
      // Text stays in SQLite; only matching entries reach the sort and the
      // existing frozen cursor pages.
      page = await loadConversationCatalogPage(projected, { ...options, query: undefined });
      // The bounded final page re-runs the registry overlay: search projection
      // above carried only title/project, so without this the query branch
      // ships conversationId: null for registry-owned rows (#1040 review).
      overlaySessionTitles(page.items);
    } else {
      const projectEntries = source.map(catalogEntryToFileEntry);
      overlaySessionProjects(projectEntries);
      const projectByPath = new Map(projectEntries.map((entry) => [entry.path, entry.project]));
      const projected = filterWorkspaceRows(scope, source.map((entry) => ({ ...entry, project: projectByPath.get(entry.path) ?? entry.project })));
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
    return Response.json(page);
  } catch (error) {
    if (error instanceof ExpiredConversationCatalogCursorError) {
      return Response.json({ error: "conversation catalog cursor expired" }, { status: 409 });
    }
    throw error;
  }
}

export const GET = workspaceRoute("/api/conversations", workspaceGET, true);
