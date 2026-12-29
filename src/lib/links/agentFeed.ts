import { sharedLinkState } from "./runtimeState";
/** Ephemeral, bounded agent summaries for one linked-board connection (M.6). */
import { createHash, randomBytes } from "node:crypto";
import path from "node:path";

import { agentRegistry, type RegistryFile } from "@/lib/agent/registry";
import { registryConversationsForPath, registryHasPathIndex } from "@/lib/agent/sqliteRegistryStore";
import { projectAliasResolver } from "@/lib/projects/aliases";
import { activeOrchestratorSeats } from "@/lib/orchestrator/seats";
import { orchestratorSeatStoreSignature, ORCHESTRATOR_SEATS_FILE_NAME } from "@/lib/orchestrator/seatStore";
import { lastScannedFiles } from "@/lib/scanner/scanCache";
import { loadTasksForList, TASKS_FILE } from "@/lib/tasks/store";
import { loadPipelinesForList } from "@/lib/pipelines/store";
import { stateDir } from "@/lib/configDir";
import { coalescedStateStamp } from "@/lib/state/stateStamp";
import { fileRevision } from "@/lib/state/cachedJsonFile";
import type { Pipeline } from "@/lib/pipelines/types";
import type { Engine, FileEntry } from "@/lib/types";
import { decodeLaneRow, isLaneKey, laneRowsFor, MAX_LANE_ROWS, type LaneRow } from "./laneFeed";
import { linkedContext, runsHere } from "./linked";
import { observeLinkDatabase, type LinkDatabaseObservation } from "./state";

export type AgentRow = { k: string; p: string; t: string; e: string; m: string; st: "working" | "waiting" | "done"; task?: string; ro?: string; seat?: 1; at: number; pl?: { id: string; state: string; stage: string; stageState: string } };
// The complete chosen title stays beside the row; the wire carries it cut to its length.
const chosenTitle = Symbol.for("delegatus.agent-feed.chosen-title");
const titleToFilter = (row: object) => (row as { [chosenTitle]?: string })[chosenTitle];
type Change = AgentRow | LaneRow | { k: string; gone: true };
type Versioned = { row: AgentRow | LaneRow; version: number };
type Marker = { k: string; version: number; at: number };
export type Cursor = { epoch: string; version: number };
type Part = { after: Cursor | null; rows?: Change[]; reset?: true; more?: true; cursor: Cursor };
const PROJECT = /^repo-[0-9a-f]{32}$/;
const AGENT_ENGINES: ReadonlySet<Engine> = new Set(["claude", "codex", "copilot", "openclaw"]);
const feeds = sharedLinkState("agentFeed.feeds", () => new Map<string, AgentFeed>());
type Received = { rows: Map<string, AgentRow>; lanes: Map<string, LaneRow>; at: number; projectsKey?: string; reset?: { cursor: Cursor; rows: Map<string, AgentRow>; lanes: Map<string, LaneRow> } };
const received = sharedLinkState("agentFeed.received", () => new Map<string, Received>());
/** A page stops at 50 entries, which every receiver enforces, and before an
    entry that would take the part past this many encoded bytes. */
const PAGE_ENTRIES = 50;
const PAGE_BYTES = 80_000;

function safeId(value: unknown): string | null { return typeof value === "string" && /^[a-zA-Z0-9._-]{1,64}$/.test(value) ? value : null; }
type FeedSnapshot = Pick<RegistryFile, "conversations" | "memberships" | "lineageEdges">;
type FeedSources = {
  snapshot?: () => FeedSnapshot;
  seats?: () => readonly { project: string; conversationId: string }[];
  canonical?: (project: string) => string;
  seatRevision?: () => string;
  revision?: (database?: LinkDatabaseObservation) => string | null;
};
type FeedTask = ReturnType<typeof loadTasksForList>[number];
type TaskMatch = { task: FeedTask; order: number };
type PipelineAttemptMatch = { pipeline: Pipeline; stageId: string; attempt: Pipeline["runs"][number]["attempts"][number] };
const firstTask = (left: TaskMatch | undefined, right: TaskMatch | undefined) =>
  !left ? right : !right || left.order < right.order ? left : right;

/** Preserve tasks.find order for id/path ties and pipeline task bindings. */
function taskLookup(tasks: readonly FeedTask[]) {
  const conversations = new Map<string, TaskMatch>();
  const paths = new Map<string, TaskMatch>();
  const ids = new Map<string, TaskMatch>();
  tasks.forEach((task, order) => {
    const match = { task, order };
    if (!ids.has(task.id)) ids.set(task.id, match);
    for (const assignment of task.assignments) {
      if (typeof assignment.conversationId === "string" && !conversations.has(assignment.conversationId)) conversations.set(assignment.conversationId, match);
      if (typeof assignment.path === "string" && !paths.has(assignment.path)) paths.set(assignment.path, match);
    }
  });
  const bound = new Map<Pipeline, FeedTask | undefined>();
  return {
    assigned: (id: string | undefined, path: string) => firstTask(id === undefined ? undefined : conversations.get(id), paths.get(path))?.task,
    pipeline: (pipeline: Pipeline) => {
      if (!bound.has(pipeline)) {
        let first: TaskMatch | undefined;
        for (const id of pipeline.taskIds) first = firstTask(first, ids.get(id));
        bound.set(pipeline, first?.task);
      }
      return bound.get(pipeline);
    },
  };
}

function pipelineAttemptLookup(pipelines: readonly Pipeline[]) {
  const conversations = new Map<string, PipelineAttemptMatch>();
  const paths = new Map<string, PipelineAttemptMatch>();
  for (const pipeline of pipelines) for (const run of pipeline.runs) for (const attempt of run.attempts) {
    const match = { pipeline, stageId: run.stageId, attempt };
    if (typeof attempt.conversationId === "string" && !conversations.has(attempt.conversationId)) conversations.set(attempt.conversationId, match);
    if (typeof attempt.agentPath === "string" && !paths.has(attempt.agentPath)) paths.set(attempt.agentPath, match);
  }
  return (conversationId: string | undefined, path: string) =>
    conversationId === undefined ? paths.get(path) : conversations.get(conversationId) ?? paths.get(path);
}

/** SQLite selects only requested paths; plain snapshots build one path map.
    Last owner wins as before, while any owner's newest generation makes a
    path current for duplicate-transcript selection. */
function conversationLookup(snapshot: FeedSnapshot) {
  type Match = { conversation: RegistryFile["conversations"][string] | undefined; current: boolean };
  const byPath = new Map<string, Match>();
  const indexed = registryHasPathIndex(snapshot);
  if (!indexed) for (const conversation of Object.values(snapshot.conversations)) {
    const current = conversation.generations.at(-1)?.path;
    for (const path of [...conversation.generations.map(generation => generation.path), ...conversation.continuityPaths ?? []]) {
      byPath.set(path, { conversation, current: path === current || byPath.get(path)?.current === true });
    }
  }
  return (path: string): Match => {
    let match = byPath.get(path);
    if (!match) {
      const owners = indexed ? registryConversationsForPath(snapshot, path) : [];
      match = { conversation: owners.at(-1), current: owners.some(owner => owner.generations.at(-1)?.path === path) };
      byPath.set(path, match);
    }
    return match;
  };
}

function rowFor(file: FileEntry, tasks: ReturnType<typeof taskLookup>, projects: ReadonlySet<string>,
  snapshot: FeedSnapshot, conversation: RegistryFile["conversations"][string] | undefined,
  pipelines: ReadonlyMap<string, Pipeline>, attemptFor: ReturnType<typeof pipelineAttemptLookup>, seats: ReadonlyMap<string, string>, canonical: (project: string) => string): AgentRow | null {
  if (!AGENT_ENGINES.has(file.engine)) return null;
  const conversationId = conversation?.id ?? file.conversationId;
  const identity = conversationId ?? file.path;
  if (!identity) return null;
  const task = tasks.assigned(conversationId, file.path);
  const membership = (conversationId ? snapshot.memberships[conversationId] : undefined)?.find((item) => item.kind === "pipeline" && item.containerId && item.stageId);
  const attemptMatch = membership ? undefined : attemptFor(conversationId, file.path);
  const pipeline = membership ? pipelines.get(membership.containerId!) : attemptMatch?.pipeline;
  const stageId = membership?.stageId ?? attemptMatch?.stageId;
  const boundTask = task ?? (pipeline ? tasks.pipeline(pipeline) : undefined);
  const p = canonical(boundTask?.project ?? file.project);
  const seat = !!conversationId && seats.get(p) === conversationId;
  const role = safeId(conversation?.agentRole ?? (conversationId ? snapshot.lineageEdges[conversationId]?.role : undefined));
  if (!projects.has(p) || !PROJECT.test(p)) return null;
  const at = file.lastAgentWorkAt ?? file.mtime * 1000;
  if (!seat && file.proc !== "running" && Date.now() - at > 86_400_000) return null;
  const engine = safeId(file.engine)!;
  const model = safeId(file.launchModel) ?? safeId(file.model) ?? "unknown";
  const stage = pipeline?.stages.find((item) => item.id === stageId);
  const attempt = attemptMatch && attemptMatch.pipeline === pipeline && attemptMatch.stageId === stageId ? attemptMatch.attempt
    : pipeline?.runs.find((run) => run.stageId === stage?.id)?.attempts.find((item) => typeof conversationId === "string" && typeof item.conversationId === "string" && item.conversationId === conversationId || item.agentPath === file.path);
  /* The whole first line is kept here and cut when the row is sent. */
  const title = seat ? "orchestrator" : boundTask?.chosen ? boundTask.text.split(/\r?\n|\r/, 1)[0]!
    : stage ? `${safeId(stage.id) ?? "Pipeline"} stage` : `${role ?? engine} agent`;
  const working = file.proc === "running" && (file.activity === "live" || file.activity === "recent");
  const st = file.pendingQuestion || file.waitingInput || file.pendingPermission ? "waiting" : working ? "working" : "done";
  const row: AgentRow = { k: `a:${createHash("sha256").update(identity).digest("hex").slice(0, 16)}`, p, t: title.slice(0, 120),
    e: engine, m: model, st, ...(role ? { ro: role } : {}), ...(seat ? { seat: 1 as const } : {}), ...(boundTask ? { task: boundTask.id } : {}), at,
    ...(pipeline && stage ? { pl: { id: safeId(pipeline.id) ?? "pipeline", state: safeId(pipeline.state) ?? "unknown", stage: safeId(stage.id) ?? "stage", stageState: safeId(attempt?.state) ?? "unknown" } } : {}) };
  if (!seat && boundTask?.chosen) Object.defineProperty(row, chosenTitle, { value: title });
  return row;
}

export function decodeAgentRow(value: unknown, projects: ReadonlySet<string>): AgentRow | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as AgentRow;
  if (!/^a:[0-9a-f]{16}$/.test(row.k) || !PROJECT.test(row.p) || !projects.has(row.p) || typeof row.t !== "string" || row.t.length > 120 || /[\r\n]/.test(row.t)
    || !safeId(row.e) || !safeId(row.m) || !["working", "waiting", "done"].includes(row.st)
    || !Number.isSafeInteger(row.at) || row.at < 0 || row.at > 8_640_000_000_000_000 || row.task !== undefined && !safeId(row.task)
    || row.ro !== undefined && !safeId(row.ro) || row.seat !== undefined && row.seat !== 1
    || row.pl !== undefined && (!row.pl || typeof row.pl !== "object" || !safeId(row.pl.id) || !safeId(row.pl.state) || !safeId(row.pl.stage) || !safeId(row.pl.stageState))
    || Buffer.byteLength(JSON.stringify(row)) > 1536) return null;
  return { k: row.k, p: row.p, t: row.t, e: row.e, m: row.m, st: row.st,
    ...(row.task ? { task: row.task } : {}), ...(row.ro ? { ro: row.ro } : {}), ...(row.seat === 1 ? { seat: 1 as const } : {}), at: row.at,
    ...(row.pl ? { pl: { id: row.pl.id, state: row.pl.state, stage: row.pl.stage, stageState: row.pl.stageState } } : {}) };
}

export class AgentFeed {
  private readonly epoch = randomBytes(8).toString("hex");
  private rows = new Map<string, Versioned>();
  private markers: Marker[] = [];
  private version = 0;
  private scanned: readonly FileEntry[] | null = null;
  private seenTasks: readonly unknown[] | null = null;
  private seenPipelines: readonly Pipeline[] | null = null;
  // One index per feed, built on demand and released when its immutable source changes.
  private attemptLookup: ReturnType<typeof pipelineAttemptLookup> | null = null;
  private owned = false;
  private projectsKey = "";
  private seatRevision = "";
  private resetSnapshot: { key: string; rows: Array<AgentRow | LaneRow>; cursor: Cursor } | null = null;
  private floor = 0;
  private expiresAt = Infinity;
  private sourceRevision: string | null = null;
  constructor(readonly id: string, private readonly source: () => readonly FileEntry[] | null = lastScannedFiles,
    private readonly tasks: () => ReturnType<typeof loadTasksForList> = loadTasksForList,
    private readonly pipelines: () => readonly Pipeline[] = loadPipelinesForList,
    /** Which tasks this machine runs, fixed for one refresh: one context read, not one per task. */
    private readonly ownership: () => Parameters<typeof laneRowsFor>[3] = () => { const context = linkedContext(); return (task) => runsHere(task, context); },
    private readonly registrySources: FeedSources = {}) {}

  refresh(projects: ReadonlySet<string>, database?: LinkDatabaseObservation): void {
    const files = this.source();
    const projectsKey = [...projects].sort().join("|");
    const revision = this.registrySources.revision?.(database) ?? null;
    if (revision !== null && revision === this.sourceRevision && files === this.scanned
      && projectsKey === this.projectsKey && Date.now() < this.expiresAt) {
      this.pruneMarkers();
      return;
    }
    this.sourceRevision = null;
    // A peer may have changed aliases since this turn first read them.
    // Rebuild membership against the database version we are about to cache.
    if (revision !== null) coalescedStateStamp(path.join(stateDir(), "state.sqlite"), { refresh: true });
    this.refreshRows(files, projects, projectsKey);
    if (revision !== null && this.registrySources.revision?.() === revision) this.sourceRevision = revision;
  }

  private refreshRows(files: readonly FileEntry[] | null, projects: ReadonlySet<string>, projectsKey: string): void {
    const tasks = this.tasks();
    const seatRevision = projects.size === 0 ? "" : this.registrySources.seatRevision?.()
      ?? (this.registrySources.seats ? "injected" : orchestratorSeatStoreSignature() ?? "unreadable");
    /* Cached pipeline records also attribute scanned agents whose raw entries
       carry no membership. An unchanged registry retains this array identity. */
    let owns: ReturnType<AgentFeed["ownership"]> | undefined;
    if (projects.size === 0) this.owned = false;
    else if (tasks !== this.seenTasks || projectsKey !== this.projectsKey) {
      const currentOwnership = this.ownership();
      owns = currentOwnership;
      this.owned = tasks.some((task) => projects.has(task.project) && currentOwnership(task));
    }
    const pipelines = this.owned || (projects.size > 0 && !!files?.length) ? this.pipelines() : null;
    if (files === this.scanned && tasks === this.seenTasks && pipelines === this.seenPipelines && projectsKey === this.projectsKey && seatRevision === this.seatRevision && Date.now() < this.expiresAt) { this.pruneMarkers(); return; }
    if (projectsKey !== this.projectsKey) this.resetSnapshot = null;
    this.scanned = files;
    this.seenTasks = tasks;
    if (pipelines !== this.seenPipelines) this.attemptLookup = null;
    this.seenPipelines = pipelines;
    this.projectsKey = projectsKey;
    this.seatRevision = seatRevision;
    this.expiresAt = Infinity;
    // Registry and seat storage are consulted only past the refresh cache fence.
    const seatRows = projects.size > 0
      ? this.registrySources.seats?.() ?? activeOrchestratorSeats()
      : [];
    const snapshot = projects.size > 0 && (files?.length || seatRows.length)
      ? this.registrySources.snapshot?.() ?? agentRegistry().readOnlySnapshot()
      : { conversations: {}, memberships: {}, lineageEdges: {} };
    const canonical = this.registrySources.canonical ?? (projects.size ? projectAliasResolver() : (project: string) => project);
    const resolvePath = conversationLookup(snapshot);
    const seats = new Map<string, string>(seatRows.flatMap(seat => typeof seat.conversationId === "string" ? [[canonical(seat.project), seat.conversationId] as [string, string]] : []));
    const seatIds = new Set([...seats].filter(([project]) => projects.has(project)).map(([, id]) => id));
    const seatPaths = new Set<string>();
    for (const id of seatIds) {
      const conversation = snapshot.conversations[id];
      if (conversation) for (const path of [...conversation.generations.map(generation => generation.path), ...conversation.continuityPaths ?? []]) seatPaths.add(path);
    }
    const candidates = projects.size ? (files ?? []).filter(file => {
      if (!AGENT_ENGINES.has(file.engine)) return false;
      const at = file.lastAgentWorkAt ?? file.mtime * 1000;
      return !(file.proc !== "running" && Date.now() - at > 86_400_000
        && !seatIds.has(file.conversationId ?? "") && !seatPaths.has(file.path));
    }) : [];
    const taskFor = taskLookup(candidates.length ? tasks : []);
    const pipelineById = new Map<string, Pipeline>();
    for (const pipeline of pipelines ?? []) if (!pipelineById.has(pipeline.id)) pipelineById.set(pipeline.id, pipeline);
    const attemptFor = (conversationId: string | undefined, path: string) =>
      (this.attemptLookup ??= pipelineAttemptLookup(pipelines ?? []))(conversationId, path);
    const next = new Map<string, AgentRow>();
    const selectedPaths = new Map<string, string>();
    for (const file of candidates) {
      const matched = resolvePath(file.path);
      const conversation = matched.conversation ?? (file.conversationId ? snapshot.conversations[file.conversationId] : undefined);
      const row = rowFor(file, taskFor, projects, snapshot, conversation, pipelineById, attemptFor, seats, canonical);
      if (row) {
        const previous = next.get(row.k);
        const previousPath = selectedPaths.get(row.k);
        const previousCurrent = previousPath === undefined ? false : resolvePath(previousPath).current;
        if (!previous || Number(matched.current) > Number(previousCurrent)
          || matched.current === previousCurrent && row.at > previous.at) {
          next.set(row.k, row); selectedPaths.set(row.k, file.path);
        }
        if (file.proc !== "running" && !row.seat) this.expiresAt = Math.min(this.expiresAt, row.at + 86_400_000);
      }
    }
    // Designation is presence evidence even before the next completed scan.
    for (const [project, id] of seats) {
      const conversation = snapshot.conversations[id];
      if (!projects.has(project) || !conversation || !AGENT_ENGINES.has(conversation.engine)) continue;
      const k = `a:${createHash("sha256").update(id).digest("hex").slice(0, 16)}`;
      if (next.has(k)) continue;
      const generation = conversation.generations.at(-1);
      const observed = Date.parse(conversation.turn?.observedAt ?? generation?.createdAt ?? "");
      next.set(k, { k, p: project, t: "orchestrator", e: conversation.engine,
        m: safeId(generation?.launchProfile.model) ?? "unknown", st: conversation.turn?.state === "busy" ? "working" : "done", ro: "orchestrator", seat: 1,
        at: Number.isFinite(observed) && observed >= 0 ? observed : 0 });
    }
    const selected = [...next.values()].sort((a, b) => Number(!!b.seat) - Number(!!a.seat) || b.at - a.at || a.k.localeCompare(b.k));
    const perProject = new Map<string, number>();
    const wanted = new Map<string, AgentRow | LaneRow>();
    for (const row of selected) {
      if (wanted.size === 200) break;
      const count = perProject.get(row.p) ?? 0;
      if (count >= 50) continue;
      perProject.set(row.p, count + 1);
      wanted.set(row.k, row);
    }
    if (this.owned && pipelines) for (const lane of laneRowsFor(() => pipelines, tasks, projects, owns ?? this.ownership())) wanted.set(lane.k, lane);
    for (const [key] of this.rows) if (!wanted.has(key)) {
      this.rows.delete(key);
      this.markers.push({ k: key, version: ++this.version, at: Date.now() });
    }
    for (const [key, row] of wanted) {
      const previous = this.rows.get(key);
      if (!previous || titleToFilter(previous.row) !== titleToFilter(row)
        || JSON.stringify(previous.row) !== JSON.stringify(row)) this.rows.set(key, { row, version: ++this.version });
    }
    this.pruneMarkers();
  }

  private pruneMarkers(): void {
    if (!this.markers.length) return;
    const kept = this.markers.filter((item) => Date.now() - item.at < 3_600_000).slice(-200);
    for (const marker of this.markers.slice(0, this.markers.length - kept.length)) this.floor = Math.max(this.floor, marker.version);
    this.markers = kept;
  }

  sizes() { return { rows: this.rows.size, markers: this.markers.length }; }

  /** The longest run of entries from `start` that keeps to one page: at most
      50 entries and, past the first, at most 80 KB encoded. */
  private static cut<T>(items: readonly T[], start: number): T[] {
    const taken: T[] = [];
    let size = 0;
    for (const item of items.slice(start, start + PAGE_ENTRIES)) {
      size += Buffer.byteLength(JSON.stringify(item)) + 1;
      if (taken.length && size > PAGE_BYTES) break;
      taken.push(item);
    }
    return taken;
  }

  page(after: Cursor | null, projects: ReadonlySet<string>, offset = 0, database?: LinkDatabaseObservation): Part {
    this.refresh(projects, database);
    const reset = !after || after.epoch !== this.epoch || after.version < this.floor || after.version > this.version;
    if (reset) {
      const key = after ? `${after.epoch}:${after.version}` : "initial";
      const changedSnapshot = !this.resetSnapshot || this.resetSnapshot.key !== key;
      if (changedSnapshot) this.resetSnapshot = {
        key, rows: [...this.rows.values()].sort((a, b) => Number(isLaneKey(a.row.k)) - Number(isLaneKey(b.row.k)) || b.row.at - a.row.at).map((item) => item.row), cursor: { epoch: this.epoch, version: this.version },
      };
      const snapshot = this.resetSnapshot!;
      const start = changedSnapshot ? 0 : offset;
      const rows = AgentFeed.cut(snapshot.rows, start);
      const more = start + rows.length < snapshot.rows.length;
      if (!more) this.resetSnapshot = null;
      return { after, rows, ...(start === 0 ? { reset: true as const } : {}), ...(more ? { more: true as const } : {}), cursor: snapshot.cursor };
    }
    this.resetSnapshot = null;
    if (after.version === this.version) return { after, cursor: after };
    const changes = [...this.rows.values()].filter((item) => item.version > after.version).map((item) => ({ version: item.version, row: item.row as Change }))
      .concat(this.markers.filter((item) => item.version > after.version).map((item) => ({ version: item.version, row: { k: item.k, gone: true } as Change })))
      .sort((a, b) => a.version - b.version);
    const page = AgentFeed.cut(changes, 0);
    return { after, ...(page.length ? { rows: page.map((item) => item.row) } : {}), ...(changes.length > page.length ? { more: true as const } : {}),
      cursor: { epoch: this.epoch, version: page.at(-1)?.version ?? this.version } };
  }
}

function observedAgentSources(database?: LinkDatabaseObservation): string | null {
  const directory = stateDir();
  // The committed task, pipeline and recovery views share SQLite. Keep the
  // legacy inputs in the key while installations can still read them.
  if (path.dirname(TASKS_FILE) !== directory) return null;
  try {
    const file = path.join(directory, "state.sqlite");
    const revision = database?.file === file ? database.stamp : observeLinkDatabase(file).stamp;
    // Paths cannot contain NUL, so the joined key stays unambiguous.
    return `${directory}\0${revision}\0${fileRevision(TASKS_FILE)}\0${fileRevision(path.join(directory, "pipelines.json"))}`
      + `\0${fileRevision(path.join(directory, "project-aliases.json"))}\0${fileRevision(path.join(directory, ORCHESTRATOR_SEATS_FILE_NAME))}`;
  } catch { return null; }
}

export function agentFeed(id: string): AgentFeed {
  let feed = feeds.get(id);
  if (!feed) {
    feed = new AgentFeed(id, lastScannedFiles, loadTasksForList, loadPipelinesForList, undefined, { revision: observedAgentSources });
    feeds.set(id, feed);
  }
  return feed;
}
const cursors = sharedLinkState("agentFeed.cursors", () => new Map<string, { pull: Cursor | null; pushed: Cursor | null; pullOffset: number; pushOffset: number; projectsKey: string }>());
export function agentCursors(id: string): { pull: Cursor | null; pushed: Cursor | null; pullOffset: number; pushOffset: number; projectsKey: string } {
  let state = cursors.get(id);
  if (!state) { state = { pull: null, pushed: null, pullOffset: 0, pushOffset: 0, projectsKey: "" }; cursors.set(id, state); }
  return state;
}
export function encodeCursor(cursor: Cursor | null): string | null { return cursor ? `${cursor.epoch}:${cursor.version.toString(36)}` : null; }
export function decodeCursor(value: unknown): Cursor | null | undefined {
  if (value === null) return null;
  if (typeof value !== "string") return undefined;
  const match = value.match(/^([0-9a-f]{16}):([0-9a-z]{1,10})$/);
  if (!match) return undefined;
  const version = parseInt(match[2]!, 36);
  return Number.isSafeInteger(version) ? { epoch: match[1]!, version } : undefined;
}
export function agentPart(id: string, after: Cursor | null, projects: ReadonlySet<string>, offset = 0, database?: LinkDatabaseObservation) {
  const { rows, reset, more, cursor } = agentFeed(id).page(after, projects, offset, database);
  // A linked installation is the same operator's: titles leave as written, at their wire length.
  const safeRows = rows?.map(row => "t" in row ? { ...row, t: row.t.slice(0, 120) } : row);
  return { ...(safeRows?.length ? { rows: safeRows } : {}), ...(reset ? { reset } : {}), ...(more ? { more } : {}), cursor: encodeCursor(cursor) };
}
export function dropAgents(id: string): void { feeds.delete(id); received.delete(id); cursors.delete(id); }
export function receivedAgentRows(id: string): readonly AgentRow[] { return [...(received.get(id)?.rows.values() ?? [])]; }
export function receivedLaneRows(id: string): readonly LaneRow[] { return [...(received.get(id)?.lanes.values() ?? [])]; }
export function touchAgents(id: string): void { const state = received.get(id); if (state) state.at = Date.now(); }
export function remoteAgents(project: string, taskId?: string): Array<AgentRow & { peer: string; install: string; stale: boolean; asOf: number }> {
  const context = linkedContext();
  return context.links.flatMap((link) => {
    const state = received.get(link.key);
    if (!state || !link.projects.has(project)) return [];
    return [...state.rows.values()].filter((row) => row.p === project && (taskId === undefined || row.task === taskId))
      .map((row) => ({ ...row, peer: link.label, install: link.install, stale: Date.now() - state.at > 900_000, asOf: state.at }));
  });
}
/** The lanes of one project that linked peers published, each with the peer
    that sent it (docs/design/synced-task-card.md §4). A lane only ever draws on
    a task its sender owns; the caller checks that against the task's machine. */
export function remoteLanes(project?: string): Array<LaneRow & { peer: string; install: string; stale: boolean; asOf: number }> {
  const context = linkedContext();
  return context.links.flatMap((link) => {
    const state = received.get(link.key);
    if (!state) return [];
    return [...state.lanes.values()].filter((row) => link.projects.has(row.p) && (project === undefined || row.p === project))
      .map((row) => ({ ...row, peer: link.label, install: link.install, stale: Date.now() - state.at > 900_000, asOf: state.at }));
  });
}

export function acceptAgents(id: string, part: unknown, projects: ReadonlySet<string>): boolean {
  if (!part || typeof part !== "object" || Array.isArray(part)) return false;
  const wire = part as Partial<Part>;
  const cursor = decodeCursor(wire.cursor);
  if (!cursor || !Array.isArray(wire.rows) && wire.rows !== undefined || (wire.rows?.length ?? 0) > PAGE_ENTRIES) return false;
  const held = received.get(id) ?? { rows: new Map<string, AgentRow>(), lanes: new Map<string, LaneRow>(), at: 0 };
  const projectsKey = [...projects].sort().join("|");
  if (!wire.reset && !held.reset && !wire.rows?.length && held.projectsKey === projectsKey) {
    held.at = Date.now();
    return true;
  }
  if (!wire.reset && held.reset && (held.reset.cursor.epoch !== cursor.epoch || held.reset.cursor.version !== cursor.version)) return false;
  if (wire.reset) held.reset = { cursor, rows: new Map(), lanes: new Map() };
  const target = held.reset?.rows ?? held.rows;
  const lanes = held.reset?.lanes ?? held.lanes;
  for (const value of wire.rows ?? []) {
    const gone = value && typeof value === "object" && "gone" in value && (value as { gone?: unknown }).gone === true;
    const key = (value as { k?: string } | null)?.k ?? "";
    if (gone && /^a:[0-9a-f]{16}$/.test(key)) target.delete(key);
    else if (gone && isLaneKey(key)) lanes.delete(key);
    else if (isLaneKey(key)) {
      const lane = decodeLaneRow(value, projects);
      if (lane) lanes.set(lane.k, lane);
    } else {
      const row = decodeAgentRow(value, projects);
      if (row) target.set(row.k, row);
    }
  }
  if (target.size > 50) {
    const counts = new Map<string, number>();
    const kept = [...target.values()].sort((a, b) => Number(!!b.seat) - Number(!!a.seat) || b.at - a.at).filter((row) => {
      const count = counts.get(row.p) ?? 0;
      if (count >= 50) return false;
      counts.set(row.p, count + 1);
      return true;
    }).slice(0, 200);
    target.clear();
    for (const row of kept) target.set(row.k, row);
  }
  if (lanes.size > MAX_LANE_ROWS) {
    const kept = [...lanes.values()].sort((a, b) => b.at - a.at || a.k.localeCompare(b.k)).slice(0, MAX_LANE_ROWS);
    lanes.clear();
    for (const row of kept) lanes.set(row.k, row);
  }
  if (!wire.more && held.reset) { held.rows = held.reset.rows; held.lanes = held.reset.lanes; delete held.reset; }
  for (const [key, row] of held.rows) if (!projects.has(row.p)) held.rows.delete(key);
  for (const [key, row] of held.lanes) if (!projects.has(row.p)) held.lanes.delete(key);
  held.projectsKey = projectsKey;
  held.at = Date.now();
  received.set(id, held);
  return true;
}
