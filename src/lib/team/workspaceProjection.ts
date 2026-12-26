import type { FilesResponse } from "@/lib/types";
import type { RuntimeEvent, RuntimeSnapshot } from "@/lib/runtime/contracts";
import { inOnePlacementView } from "./conversationProjects";
import { listedConversations, storedRecords, workspaceRecordsFor } from "./workspaceRecords";
import { workspaceConversationResolver } from "./workspaceRoute";
import type { workspaceScope } from "./workspaceAccess";

type Scope = ReturnType<typeof workspaceScope>;

/** Explicit fields keep incidental installation metadata out of a member's board. */
export function workspaceFiles(scope: Scope, source: FilesResponse): FilesResponse {
  if (scope.owner) return source;
  return inOnePlacementView(() => {
    const rows = memberFiles(scope, source);
    for (;;) { const step = rows.next(); if (step.done) return step.value; }
  });
}

/** How long one slice of a member's board may hold the event loop. */
const SLICE_MS = 5;

/** The same board, a slice at a time: everyone's requests, the owner's too,
    wait on this process while a member's rows are read. */
export async function workspaceFilesInSlices(scope: Scope, source: FilesResponse): Promise<FilesResponse> {
  if (scope.owner) return source;
  const rows = memberFiles(scope, source);
  for (;;) {
    const done = inOnePlacementView(() => {
      const until = performance.now() + SLICE_MS;
      do { const step = rows.next(); if (step.done) return step; } while (performance.now() < until);
      return null;
    });
    if (done) return done.value;
    await new Promise<void>(resolve => setImmediate(resolve));
  }
}

const ROWS_PER_STEP = 16;
function* stepped<T, R>(rows: readonly T[], read: (row: T) => R): Generator<void, R[]> {
  const seen: R[] = [];
  for (const row of rows) {
    seen.push(read(row));
    if (seen.length % ROWS_PER_STEP === 0) yield;
  }
  return seen;
}

function* memberFiles(scope: Scope, source: FilesResponse): Generator<void, FilesResponse> {
  const allowed = (project: string | null | undefined) => scope.access(project) !== "none";
  const records = workspaceRecordsFor(scope, {
    // The payload leaves out hidden, closed and archived records.
    tasks: () => [...source.tasks, ...storedRecords.tasks()], lanes: () => [...source.pipelines, ...storedRecords.lanes()],
  });
  const placed = listedConversations(source.files);
  const files = yield* stepped(source.files.filter(row => allowed(row.project)), row => records.file(row, placed));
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
  const tasks = yield* stepped(records.tasks(source.tasks), records.task);
  const pipelines = yield* stepped(records.lanes(source.pipelines), row => {
    const projected = records.lane(row);
    if (!projected.boardLinkedTaskIds) return projected;
    const { boardLinkedTaskIds, ...lane } = projected;
    const linked = keyed(boardLinkedTaskIds);
    return Object.keys(linked).length ? { ...lane, boardLinkedTaskIds: linked } : lane;
  });
  const taskIds = new Set(tasks.map(row => row.id));
  return {
    files,
    tasks,
    flows: source.flows.filter(row => allowed(row.project)).map(row => records.answer(row.project, row)),
    pipelines,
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
    prototypeReviewNotices: source.prototypeReviewNotices?.filter(row => row.taskId !== null && taskIds.has(row.taskId)).map(row => records.answer(row.project, row)),
    // Secret request notices stay on the owner board, even for shared projects.
    seatDecisions: source.seatDecisions?.filter(row => allowed(row.project)).map(row => records.answer(row.project, row)),
    systemHealth: {},
    ...(source.readProjection ? { readProjection: source.readProjection } : {}),
    /* The per-project counts of omitted tasks name activity, so a member gets
       only their projects' counts. */
    ...(source.boardWindow ? { boardWindow: { ...source.boardWindow, omitted: keyed(source.boardWindow.omitted) } } : {}),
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
    .map(row => records.answer(projects.get(row.conversationId), row, { own: [row.conversationId] }));
  // Named fields, as on the board: what the host adds beside them later stays
  // out of a member's snapshot until it is given a reading here.
  return inOnePlacementView(() => ({
    schemaVersion: snapshot.schemaVersion,
    snapshotSeq: snapshot.snapshotSeq,
    retentionFloorSeq: snapshot.retentionFloorSeq,
    serverTime: snapshot.serverTime,
    runtime: records.answer(null, snapshot.runtime),
    filesRevision: snapshot.filesRevision,
    sessions: seen(snapshot.sessions),
    attentions: seen(snapshot.attentions),
    recentOperations: seen(snapshot.recentOperations),
    edges: [],
    tasks: snapshot.tasks.filter(row => records.reads(row.value.project)).map(row => ({ ...row, value: records.task(row.value) })),
    flows: snapshot.flows.filter(row => records.reads(row.value.project)).map(row => records.answer(row.value.project, row)),
    workflows: snapshot.workflows.filter(row => records.reads(row.value.project)).map(row => records.answer(row.value.project, row)),
    deployments: [],
  }));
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
    return records.reads(project) ? records.answer(project, event, { own: [event.scope.id], engine }) : null;
  };
}

export async function workspaceRuntimeEvent(scope: Scope, event: RuntimeEvent, refresh?: () => Scope | null): Promise<boolean> {
  const resolve = await workspaceConversationResolver();
  return workspaceEventReader(refresh ? refresh() : scope, resolve)(event) !== null;
}
