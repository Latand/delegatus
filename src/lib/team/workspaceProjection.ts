import type { FileEntry, FilesResponse } from "@/lib/types";
import type { RuntimeEvent, RuntimeSnapshot } from "@/lib/runtime/contracts";
import { workspaceRecordsFor } from "./workspaceRecords";
import { workspaceConversationResolver } from "./workspaceRoute";
import type { workspaceScope } from "./workspaceAccess";

type Scope = ReturnType<typeof workspaceScope>;

/** The fields of a conversation row that name an account, projected for the
 * member; every other field of the row is the conversation's own. */
export function memberFile(row: FileEntry, accounts: MemberAccounts): FileEntry {
  const { spawn, launch, rateLimit, switchHold, migration, predecessorLabel } = row;
  if (!spawn && !launch && !rateLimit && !switchHold && !migration && !predecessorLabel) return row;
  const shown = { ...row, ...accounts.project({ spawn, launch, rateLimit, switchHold, migration }, row.engine) };
  // These labels are account ids.
  if (predecessorLabel && !accounts.shows(row.engine, predecessorLabel)) delete shown.predecessorLabel;
  if (shown.migration) {
    const { targetLabel, sourceLabel } = shown.migration;
    if (targetLabel && !accounts.shows(row.engine, targetLabel)) delete shown.migration.targetLabel;
    if (sourceLabel && !accounts.shows(row.engine, sourceLabel)) delete shown.migration.sourceLabel;
  }
  return shown;
}

/** Explicit fields keep incidental installation metadata out of a member's board. */
export function workspaceFiles(scope: Scope, source: FilesResponse): FilesResponse {
  if (scope.owner) return source;
  const allowed = (project: string | null | undefined) => scope.access(project) !== "none";
  const records = workspaceRecordsFor(scope, { tasks: () => source.tasks, lanes: () => source.pipelines });
  const files = source.files.filter(row => allowed(row.project)).map(row => memberFile(row, records.accounts(row.project)));
  const paths = new Set(files.map(row => row.path));
  const ids = new Set(files.flatMap(row => row.conversationId ? [row.conversationId] : []));
  const keyed = <T>(rows: Record<string, T> | undefined) => Object.fromEntries(Object.entries(rows ?? {}).filter(([project]) => allowed(project)));
  // A workspace placement survives a cold or capped transcript inventory.
  // Keep the project navigable even before the first conversation is scanned.
  const projectCatalog = source.projectCatalog?.filter(row => allowed(row.project)) ?? [];
  const listed = new Set(projectCatalog.map(row => row.project));
  for (const workspace of scope.workspaces) {
    for (const project of workspace.projects) {
      if (!listed.has(project) && allowed(project)) {
        projectCatalog.push({ project, conversations: 0, smt: 0 });
        listed.add(project);
      }
    }
  }
  const tasks = records.tasks(source.tasks).map(records.task);
  const taskIds = new Set(tasks.map(row => row.id));
  return {
    files,
    tasks,
    flows: source.flows.filter(row => allowed(row.project)).map(row => records.answer(row.project, row)),
    pipelines: records.lanes(source.pipelines).map(records.lane),
    workflows: source.workflows.filter(row => allowed(row.project)).map(row => records.answer(row.project, row)),
    projectCatalog,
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
  };
}

export async function workspaceRuntime(scope: Scope, snapshot: RuntimeSnapshot, refresh?: () => Scope | null): Promise<RuntimeSnapshot> {
  if (scope.owner) return snapshot;
  const projects = new Map<string, string | null>();
  const admitted = new Set<string>();
  const resolve = await workspaceConversationResolver();
  for (const session of snapshot.sessions) projects.set(session.conversationId, resolve(session.conversationId));
  const latest = refresh ? refresh() : scope;
  for (const [id, project] of projects) if (latest?.access(project) !== "none" && latest) admitted.add(id);
  scope = latest ?? { ...scope, access: () => "none" };
  const records = workspaceRecordsFor(scope);
  const seen = <T extends { conversationId: string }>(rows: readonly T[]): T[] => rows.filter(row => admitted.has(row.conversationId))
    .map(row => records.answer(projects.get(row.conversationId), row));
  return {
    ...snapshot,
    sessions: seen(snapshot.sessions),
    attentions: seen(snapshot.attentions),
    recentOperations: seen(snapshot.recentOperations),
    edges: [],
    tasks: snapshot.tasks.filter(row => records.reads(row.value.project)).map(row => ({ ...row, value: records.task(row.value) })),
    flows: snapshot.flows.filter(row => records.reads(row.value.project)).map(row => records.answer(row.value.project, row)),
    workflows: snapshot.workflows.filter(row => records.reads(row.value.project)).map(row => records.answer(row.value.project, row)),
    deployments: [],
  };
}

/** Reads one batch of live events for a caller: the event as they may see it,
 * or null for one they may not. One reader serves one batch, so a membership or
 * a list that changed is read again with the next. */
export function workspaceEventReader(scope: Scope | null, resolve: (conversation: string) => string | null): (event: RuntimeEvent) => RuntimeEvent | null {
  if (!scope) return () => null;
  if (scope.owner) return event => event;
  const records = workspaceRecordsFor(scope);
  return event => {
    // Events about system, accounts and deploys have installation-wide
    // payloads, and a limits event carries an account's windows.
    if (event.scope.type !== "session" || event.kind === "limits") return null;
    const project = resolve(event.scope.id);
    // A payload may name an account without its engine; the host kind does.
    const engine = /^(?:claude|codex|copilot|antigravity)/.exec(event.producer.kind)?.[0] ?? null;
    return records.reads(project) ? records.accounts(project).project(event, engine) : null;
  };
}

export async function workspaceRuntimeEvent(scope: Scope, event: RuntimeEvent, refresh?: () => Scope | null): Promise<boolean> {
  const resolve = await workspaceConversationResolver();
  return workspaceEventReader(refresh ? refresh() : scope, resolve)(event) !== null;
}
