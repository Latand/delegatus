import { createHash } from "node:crypto";
import type { FilesResponse } from "@/lib/types";
import type { RuntimeEvent, RuntimeSnapshot } from "@/lib/runtime/contracts";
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

export async function workspaceRuntime(scope: Scope, snapshot: RuntimeSnapshot, refresh?: () => Scope | null): Promise<RuntimeSnapshot> {
  if (scope.owner) return snapshot;
  const projects = new Map<string, string | null>();
  const admitted = new Set<string>();
  const resolve = await workspaceConversationResolver();
  for (const session of snapshot.sessions) projects.set(session.conversationId, resolve(session.conversationId));
  const latest = refresh ? refresh() : scope;
  for (const [id, project] of projects) if (latest?.access(project) !== "none" && latest) admitted.add(id);
  const sessions = snapshot.sessions.filter(row => admitted.has(row.conversationId));
  const snapshotSeq = workspaceSequence(sessions);
  scope = latest ?? { ...scope, access: () => "none" };
  return {
    ...snapshot,
    // A reconnect must not reveal changes to boards outside this scope.
    filesRevision: 0,
    snapshotSeq,
    workspaceCursor: workspaceCursor(scope, sessions),
    retentionFloorSeq: 0,
    sessions,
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
