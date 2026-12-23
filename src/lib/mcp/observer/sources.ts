import { NextRequest } from "next/server";

import { githubRepositoryOfRemote, type CachedPullRequest } from "@/lib/forge/workLinks";
import { McpToolRefusal } from "@/lib/mcp/server";
import { recordedProjectRemote } from "@/lib/projects/aliases";
import type { TeamStore } from "@/lib/team/store";
import { memberTranscriptProject, workspaceScope } from "@/lib/team/workspaceAccess";
import { workspaceRecordsFor } from "@/lib/team/workspaceRecords";

import type { ObserverPrincipal, ObserverSources } from "./tools";

/*
 * The production side of the observer tools (docs/design/observer-mcp-oauth.md
 * §5): the consenting member's reach, and the in-process reads the tools wrap.
 * Every read is one the Viewer already serves to the board, the Legatus screen
 * or the Viewer MCP; nothing here writes, launches or moves a cursor.
 */

/**
 * The member's reach for one request, read fresh from the team store:
 * `workspaceScope(member).access()` decides every project. `canAct` is never
 * consulted, because nothing here acts. `records` is the reader every HTTP
 * route projects a member's records with, so both surfaces answer the same.
 */
export function observerPrincipal(store: TeamStore, memberId: string): ObserverPrincipal {
  const scope = workspaceScope(store, memberId);
  return {
    memberId,
    owner: scope.owner,
    records: workspaceRecordsFor(scope),
    allows: (project) => scope.access(project) !== "none",
    /* The seat transcript route's rule: the owner, or a member who can read
       the project's files, and never the Legatus seat, whose records quote
       forms from every project. */
    readsTranscript: (project) => scope.owner || (memberTranscriptProject(project) && scope.canReadFile(project)),
  };
}

/** Read a Viewer route in this process, the way the Viewer MCP reads it over
    its control hop. A non-2xx answer stands as the route's own refusal. */
async function routeJson(response: Response): Promise<Record<string, unknown>> {
  const body = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok) {
    throw new McpToolRefusal(typeof body.error === "string" ? body.error : `the read answered ${response.status}`, { status: response.status });
  }
  return body;
}

async function deploymentControlGet(pathname: string): Promise<Record<string, unknown>> {
  const url = new URL(pathname, "http://127.0.0.1");
  const single = /^\/api\/runtime\/deployments\/([^/?]+)$/.exec(url.pathname);
  if (single && single[1] !== "capabilities") {
    const route = await import("@/app/api/runtime/deployments/[deploymentId]/route");
    return routeJson(await route.GET(new NextRequest(url), { params: Promise.resolve({ deploymentId: decodeURIComponent(single[1]!) }) }));
  }
  if (url.pathname === "/api/runtime/deployments") {
    const route = await import("@/app/api/runtime/deployments/route");
    return routeJson(await route.GET(new NextRequest(url)));
  }
  throw new McpToolRefusal("this read is not served to the observer", { status: 404 });
}

/** Every cached pull request of a project's GitHub repository, from the forge
    cache the Viewer's sweep keeps. No forge call is made. */
async function cachedPullRequests(project: string): Promise<{ repository: string | null; pulls: CachedPullRequest[] }> {
  const repository = githubRepositoryOfRemote(recordedProjectRemote(project));
  if (!repository) return { repository: null, pulls: [] };
  const { forgeCacheView } = await import("@/lib/forge/cache");
  const view = forgeCacheView().repository(repository);
  return { repository: view?.canonical ?? repository, pulls: [...(view?.pulls?.() ?? [])] };
}

export function productionObserverSources(): ObserverSources {
  type BoardPaths = ReturnType<typeof import("@/lib/voiceCompanion/readPaths").createCompanionBoardReadPaths>;
  let board: Promise<BoardPaths> | null = null;
  /* The voice companion's in-process board reads: the same list_tasks,
     get_task, conversation_messages and project directory the Viewer MCP
     serves, without receipts and without lifecycle-journal writes. */
  const paths = () => board ??= import("@/lib/voiceCompanion/readPaths").then((module) => module.createCompanionBoardReadPaths());
  return {
    projects: async () => ((await paths()).projects?.() ?? []).map((row) => ({ project: row.project, displayName: row.displayName,
      liveSeat: row.liveSeat, openTaskCount: row.openTaskCount })),
    listTasks: async (args) => (await paths()).call("list_tasks", args),
    getTask: async (args) => (await paths()).call("get_task", args),
    workLinks: async (task, records) => {
      const [{ taskWorkLinks }, { loadPipelinesForList }] = await Promise.all([import("@/lib/forge/resolve"), import("@/lib/pipelines/store")]);
      return taskWorkLinks(task, records.lanes(loadPipelinesForList()));
    },
    needsYou: async (project, cursor, records) => {
      const [{ readNeedsYou }, { needsYouSources }] = await Promise.all([import("@/lib/attention/needsYouRead"), import("@/lib/team/workspaceNeedsYou")]);
      return { ...await readNeedsYou(project, cursor ? { cursor } : {}, "panel", needsYouSources(records)) } as unknown as Record<string, unknown>;
    },
    tasks: async () => (await import("@/lib/tasks/store")).loadTasksForList(),
    legatusDecisions: async (limit, before) => (await import("@/lib/prototypeReview/legatusDecisions")).readLegatusDecisions(limit, before),
    legatusScreen: async (allows, owner) => (await import("@/lib/orchestrator/legatusScreen")).legatusScreenRead(allows, owner),
    seatConversation: async (project) => (await import("@/lib/orchestrator/seats")).orchestratorSeatFor(project).active?.conversationId ?? null,
    conversationMessages: async (args) => (await paths()).call("conversation_messages", args),
    journal: async () => {
      const journal = (await import("@/lib/lifecycle/journal")).readLifecycleJournal();
      return { events: journal.events, lastSeq: journal.lastSeq };
    },
    deployments: async (args) => {
      const { viewerReadTools, productionDomainDependencies } = await import("@/lib/mcp/bindings");
      return viewerReadTools(productionDomainDependencies, { get: deploymentControlGet, post: async () => {
        throw new McpToolRefusal("the observer writes nothing", { status: 403 });
      } }).deployment_status(args) as Promise<Record<string, unknown>>;
    },
    pullRequests: cachedPullRequests,
  };
}
