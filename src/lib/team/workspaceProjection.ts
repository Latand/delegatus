import { createHash } from "node:crypto";
import { agentRegistry } from "@/lib/agent/registry";
import type { FilesResponse } from "@/lib/types";
import { RUNTIME_SNAPSHOT_INACTIVE_SESSION_LIMIT, type RuntimeEvent, type RuntimeSnapshot, type SessionHead } from "@/lib/runtime/contracts";
import { workspaceConversationProject, workspaceConversationResolver } from "./workspaceRoute";
import type { workspaceScope } from "./workspaceAccess";

type Scope = ReturnType<typeof workspaceScope>;

/** Explicit fields keep incidental installation metadata out of a member's board. */
export function workspaceFiles(scope: Scope, source: FilesResponse): FilesResponse {
  if (scope.owner) return source;
  const allowed = (project: string | null | undefined) => scope.access(project) !== "none";
  const files = source.files.filter(row => allowed(row.project));
  const paths = new Set(files.map(row => row.path));
  const ids = new Set(files.flatMap(row => row.conversationId ? [row.conversationId] : []));
  const keyed = <T>(rows: Record<string, T> | undefined) => Object.fromEntries(Object.entries(rows ?? {}).filter(([project]) => allowed(project)));
  const tasks = source.tasks.filter(row => allowed(row.project));
  const taskIds = new Set(tasks.map(row => row.id));
  return {
    files,
    tasks,
    flows: source.flows.filter(row => allowed(row.project)),
    /* A lane names the left-out tasks its conversations link by the task's
       project: a member gets the ids of the projects they read. */
    pipelines: source.pipelines.filter(row => allowed(row.project)).map((row) => {
      if (!row.boardLinkedTaskIds) return row;
      const { boardLinkedTaskIds, ...lane } = row;
      const linked = keyed(boardLinkedTaskIds);
      return Object.keys(linked).length ? { ...lane, boardLinkedTaskIds: linked } : lane;
    }),
    workflows: source.workflows.filter(row => allowed(row.project)),
    projectCatalog: source.projectCatalog?.filter(row => allowed(row.project)),
    projectCwds: keyed(source.projectCwds),
    projectDisplayNames: keyed(source.projectDisplayNames),
    projectAliases: Object.fromEntries(Object.entries(source.projectAliases ?? {}).filter(([from, to]) => allowed(from) && allowed(to))),
    crownedProjects: source.crownedProjects?.filter(allowed),
    archivedProjects: source.archivedProjects?.filter(allowed),
    pinOverlayPaths: source.pinOverlayPaths?.filter(path => paths.has(path)),
    conversationAliases: Object.fromEntries(Object.entries(source.conversationAliases ?? {}).filter(([, to]) => ids.has(to))),
    launchRoutes: Object.fromEntries(Object.entries(source.launchRoutes ?? {}).filter(([, to]) => ids.has(to))),
    prototypeReviewNotices: source.prototypeReviewNotices?.filter(row => row.taskId !== null && taskIds.has(row.taskId)),
    // Secret request notices stay on the owner board, even for shared projects.
    seatDecisions: source.seatDecisions?.filter(row => allowed(row.project)),
    systemHealth: {},
    ...(source.readProjection ? { readProjection: source.readProjection } : {}),
    /* The per-project counts of omitted tasks name activity, so a member gets
       only their projects' counts. */
    ...(source.boardWindow ? { boardWindow: { ...source.boardWindow, omitted: keyed(source.boardWindow.omitted) } } : {}),
  };
}

// A journal revision counts events of exactly one session. Adding only
// visible session heads gives a cursor independent of the installation.
export function workspaceSequence(sessions: readonly { revision: number }[]): number {
  return sessions.reduce((sum, session) => sum + session.revision, 0);
}

export function workspaceCursor(scope: Scope, sessions: readonly { conversationId: string }[]): string {
  return createHash("sha256").update(JSON.stringify([
    scope.memberId, scope.projectFilter.allowed, sessions.map(row => row.conversationId).sort(),
  ])).digest("base64url");
}

// Resolve a population against one registry and alias view, without a database read per id.
export function visibleSessions<T extends { conversationId: string }>(scope: Scope, rows: readonly T[],
  resolve: Awaited<ReturnType<typeof workspaceConversationResolver>>) {
  const registry = agentRegistry().readOnlySnapshot();
  return rows.filter(({ conversationId: id }) => {
    // The scope canonicalizes project keys. Aliases, paths and cwd fallbacks
    // still go through the full conversation resolver.
    const row = id.startsWith("conversation_") && !registry.conversationAliases[id]
      ? registry.conversations[id] : undefined;
    const project = row?.projectOwnership?.project?.trim() || row?.generations.at(-1)?.launchProfile?.project?.trim();
    return scope.access(project || resolve(id)) !== "none";
  });
}

/** Heads arrive newest first. Only the body request has a display limit. */
export function workspaceSessionIds(visible: readonly SessionHead[]): string[] {
  let ended = 0;
  return visible.filter(row => !row.inactive || ++ended <= RUNTIME_SNAPSHOT_INACTIVE_SESSION_LIMIT).map(row => row.conversationId);
}

export async function workspaceRuntime(scope: Scope, snapshot: RuntimeSnapshot, refresh?: () => Scope | null,
  heads: readonly Pick<SessionHead, "conversationId" | "revision">[] = snapshot.sessions): Promise<RuntimeSnapshot> {
  if (scope.owner) return snapshot;
  const resolve = await workspaceConversationResolver();
  const latest = refresh ? refresh() : scope;
  const visible = latest ? visibleSessions(latest, heads, resolve) : [];
  const admitted = new Set(visible.map(row => row.conversationId));
  scope = latest ?? { ...scope, access: () => "none" };
  return {
    ...snapshot,
    // A reconnect must not reveal changes to boards outside this scope.
    filesRevision: 0,
    snapshotSeq: workspaceSequence(visible),
    workspaceCursor: workspaceCursor(scope, visible),
    retentionFloorSeq: 0,
    sessions: snapshot.sessions.filter(row => admitted.has(row.conversationId)),
    attentions: snapshot.attentions.filter(row => admitted.has(row.conversationId)),
    recentOperations: snapshot.recentOperations.filter(row => admitted.has(row.conversationId)),
    edges: [],
    tasks: snapshot.tasks.filter(row => scope.access(row.value.project) !== "none"),
    flows: snapshot.flows.filter(row => scope.access(row.value.project) !== "none"),
    workflows: snapshot.workflows.filter(row => scope.access(row.value.project) !== "none"),
    deployments: [],
  };
}

export async function workspaceRuntimeEvent(scope: Scope, event: RuntimeEvent, refresh?: () => Scope | null): Promise<boolean> {
  // Events about system, accounts and deploys have installation-wide payloads.
  if (scope.owner) return true;
  if (event.scope.type !== "session") return false;
  const project = await workspaceConversationProject(event.scope.id);
  const latest = refresh ? refresh() : scope;
  return Boolean(latest && latest.access(project) !== "none");
}
