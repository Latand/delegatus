import type { LifecycleEvent } from "@/lib/lifecycle/journal";
import type { CachedPullRequest } from "@/lib/forge/workLinks";
import type { BoardTask } from "@/lib/tasks/types";
import type { WorkspaceRecords } from "@/lib/team/workspaceRecords";

/*
 * The observer tools (docs/design/observer-mcp-oauth.md §5): ten reads for a
 * person's own Claude connector. Each one is a thin wrapper over a read the
 * Viewer already serves, filtered by the consenting member's workspace reach.
 * None of them writes, launches, moves a cursor or answers anything.
 */

export const OBSERVER_TOOL_NAMES = [
  "list_projects",
  "list_cards",
  "get_card",
  "list_waiting_on_owner",
  "legatus_decisions",
  "legatus_status",
  "orchestrator_messages",
  "events_since",
  "deployments",
  "list_pull_requests",
] as const;
export type ObserverToolName = typeof OBSERVER_TOOL_NAMES[number];

/** The Viewer MCP reads these tools are built on; none of them is a mutation. */
export const OBSERVER_WRAPPED_MCP_TOOLS = ["list_tasks", "get_task", "get_orchestrator", "conversation_messages", "deployment_status"] as const;

export interface ObserverPrincipal {
  memberId: string;
  owner: boolean;
  /** What of a task, a lane or an account the member reads; the owner reads all of it. */
  records: WorkspaceRecords;
  /** Whether the member may read this project: `workspaceScope(member).access()`. */
  allows(project: string | null | undefined): boolean;
  /** Whether the member may read this project's orchestrator transcript. */
  readsTranscript(project: string): boolean;
}

export interface ObserverProjectRow {
  project: string;
  displayName: string;
  liveSeat: boolean;
  openTaskCount: number;
}

export interface ObserverSources {
  projects(): Promise<ObserverProjectRow[]>;
  listTasks(args: Record<string, unknown>): Promise<Record<string, unknown>>;
  getTask(args: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** The links of a card, from the lanes the reader sees. */
  workLinks(task: BoardTask, records: WorkspaceRecords): Promise<unknown>;
  needsYou(project: string, cursor: string | undefined, records: WorkspaceRecords): Promise<Record<string, unknown>>;
  tasks(): Promise<readonly BoardTask[]>;
  legatusDecisions(limit: number, before?: { at: string; reviewId: string }): Promise<{ decisions: Array<Record<string, unknown> & { at: string; reviewId: string; project: string | null }>; nextBefore: string | null }>;
  legatusScreen(allows: (project: string) => boolean, owner: boolean): Promise<unknown>;
  seatConversation(project: string): Promise<string | null>;
  conversationMessages(args: Record<string, unknown>): Promise<Record<string, unknown>>;
  journal(): Promise<{ events: readonly LifecycleEvent[]; lastSeq: number }>;
  deployments(args: Record<string, unknown>): Promise<Record<string, unknown>>;
  pullRequests(project: string): Promise<{ repository: string | null; pulls: CachedPullRequest[] }>;
}

/** A refusal the caller can act on; its message is the tool's answer. */
export class ObserverRefusal extends Error {}

const NOT_READABLE = "no such project, or it is outside your workspaces";

type Args = Record<string, unknown>;

function text(value: unknown, name: string, max = 512): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || value.length > max) throw new ObserverRefusal(`${name} must be a string of at most ${max} characters`);
  return value;
}

function limit(value: unknown, fallback: number, max: number): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) throw new ObserverRefusal("limit must be a positive integer");
  return Math.min(max, value);
}

function instant(value: unknown, name: string): string | undefined {
  const raw = text(value, name, 64);
  if (raw === undefined) return undefined;
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) throw new ObserverRefusal(`${name} must be an ISO-8601 time`);
  return new Date(parsed).toISOString();
}

function requireProject(principal: ObserverPrincipal, args: Args): string {
  const project = text(args.project, "project");
  if (!project) throw new ObserverRefusal("project is required; list_projects names the projects you can read");
  if (!principal.allows(project)) throw new ObserverRefusal(NOT_READABLE);
  return project;
}

const firstLine = (value: string, max = 160) => value.split("\n", 1)[0]!.slice(0, max);

type JoinedTask = BoardTask & { pipelineIds?: string[] };

/** A card as this reader sees it. The Viewer's own reads join it from every
    lane that carries it, whatever project the lane belongs to. */
function readable(task: JoinedTask, { records }: ObserverPrincipal): JoinedTask {
  return { ...records.task(task), ...(task.pipelineIds ? { pipelineIds: records.laneIds(task.pipelineIds) } : {}) };
}

/** The compact card row: list_tasks' row plus what a person asks about a card. */
export function cardRow(task: JoinedTask) {
  return {
    id: task.id,
    project: task.project,
    status: task.status,
    title: firstLine(task.text),
    updatedAt: task.updatedAt,
    board: task.board ?? "shown",
    ...(task.board === "hidden" || task.groupHidden ? { hidden: true } : {}),
    ...(task.hold ? { hold: { kind: task.hold.kind, note: task.hold.note, since: task.hold.since,
      ...(task.hold.until ? { until: task.hold.until } : {}), ...(task.hold.ref ? { ref: task.hold.ref } : {}) } } : {}),
    ...(task.dueAt ? { dueAt: task.dueAt } : {}),
    ...(task.statusBy ? { statusBy: task.statusBy } : {}),
    ...(task.priority ? { priority: task.priority } : {}),
    ...(task.progress ? { progress: task.progress.value } : {}),
    ...(task.note ? { note: task.note } : {}),
    ...(task.pipelineIds?.length ? { pipelineIds: task.pipelineIds.slice(0, 20) } : {}),
  };
}

const PAGE_FIELDS = ["nextCursor", "hasMore", "partial", "omissions"] as const;
function pageFields(payload: Record<string, unknown>) {
  return Object.fromEntries(PAGE_FIELDS.filter((key) => payload[key] !== undefined).map((key) => [key, payload[key]]));
}

export async function callObserverTool(name: ObserverToolName, args: Args, principal: ObserverPrincipal, sources: ObserverSources): Promise<unknown> {
  switch (name) {
    case "list_projects": {
      const projects = (await sources.projects()).filter((row) => principal.allows(row.project))
        .map((row) => ({ project: row.project, displayName: row.displayName, openTaskCount: row.openTaskCount, liveSeat: row.liveSeat }));
      return { projects, count: projects.length };
    }

    case "list_cards": {
      const project = args.project === undefined ? undefined : requireProject(principal, args);
      const statuses = args.statuses === undefined ? undefined : Array.isArray(args.statuses) && args.statuses.every((status) => ["inbox", "assigned", "blocked", "done"].includes(status as string))
        ? args.statuses : (() => { throw new ObserverRefusal("statuses may name inbox, assigned, blocked and done"); })();
      const payload = await sources.listTasks({
        ...(project ? { project } : {}), ...(statuses ? { statuses } : {}),
        ...(args.openOnly === true ? { openOnly: true } : {}),
        ...(text(args.query, "query", 200) ? { query: args.query } : {}),
        ...(instant(args.updatedSince, "updatedSince") ? { updatedSince: instant(args.updatedSince, "updatedSince") } : {}),
        ...(text(args.cursor, "cursor", 4096) ? { cursor: args.cursor } : {}),
        limit: limit(args.limit, 50, 200), full: true,
      });
      const tasks = Array.isArray(payload.tasks) ? payload.tasks as JoinedTask[] : [];
      /* The full rows are read so the card row can carry hold, dueAt and
         statusBy; a member never sees a row outside their workspaces. */
      const cards = tasks.filter((task) => principal.allows(task.project)).map((task) => cardRow(readable(task, principal)));
      return { cards, count: cards.length, ...pageFields(payload) };
    }

    case "get_card": {
      const taskId = text(args.taskId, "taskId", 128);
      if (!taskId) throw new ObserverRefusal("taskId is required");
      let payload: Record<string, unknown>;
      try { payload = await sources.getTask({ taskId }); }
      catch { throw new ObserverRefusal("no such card, or it is outside your workspaces"); }
      const task = payload.task as JoinedTask | undefined;
      if (!task || !principal.allows(task.project)) throw new ObserverRefusal("no such card, or it is outside your workspaces");
      const workLinks = principal.owner ? payload.workLinks : await sources.workLinks(task, principal.records);
      return { taskId, task: readable(task, principal), ...(workLinks ? { workLinks } : {}) };
    }

    case "list_waiting_on_owner": {
      const project = requireProject(principal, args);
      const needsYou = await sources.needsYou(project, text(args.cursor, "cursor", 512), principal.records);
      const heldByOwner = (await sources.tasks())
        .filter((task) => task.project === project && task.status !== "done" && task.hold?.kind === "operator")
        .map((task) => cardRow(readable(task, principal)));
      return { project, needsYou, heldByOwner, heldByOwnerCount: heldByOwner.length };
    }

    case "legatus_decisions": {
      const since = instant(args.since, "since");
      const pageSize = limit(args.limit, 20, 100);
      const cursor = text(args.cursor, "cursor", 512);
      let before: { at: string; reviewId: string } | undefined;
      if (cursor) {
        const split = cursor.indexOf("/");
        if (split < 1) throw new ObserverRefusal("cursor is malformed");
        before = { at: cursor.slice(0, split), reviewId: cursor.slice(split + 1) };
      }
      const decisions: Array<Record<string, unknown> & { at: string; reviewId: string }> = [];
      let exhausted = false;
      /* Filtering by reach and by `since` can thin a page; read on, a bounded number of pages. */
      for (let round = 0; round < 5 && decisions.length < pageSize && !exhausted; round++) {
        const page = await sources.legatusDecisions(pageSize, before);
        for (const row of page.decisions) {
          if (since && row.at < since) { exhausted = true; break; }
          before = { at: row.at, reviewId: row.reviewId };
          if (principal.owner || (row.project && principal.allows(row.project))) decisions.push(principal.records.answer(row.project, row, { id: row.taskId as string | null }));
          if (decisions.length >= pageSize) break;
        }
        if (!page.nextBefore) exhausted = true;
      }
      const last = decisions.at(-1);
      const nextCursor = exhausted && decisions.length < pageSize ? null : before ? `${before.at}/${before.reviewId}` : last ? `${last.at}/${last.reviewId}` : null;
      return { decisions, count: decisions.length, nextCursor };
    }

    case "legatus_status":
      return await sources.legatusScreen((project) => principal.allows(project), principal.owner);

    case "orchestrator_messages": {
      const project = requireProject(principal, args);
      if (!principal.readsTranscript(project)) throw new ObserverRefusal("this project's orchestrator transcript is visible to the owner only");
      const conversationId = await sources.seatConversation(project);
      if (!conversationId) return { project, conversationId: null, messages: [], note: "this project has no designated orchestrator" };
      const full = args.full === true;
      const payload = await sources.conversationMessages({ conversationId, limit: limit(args.limit, 20, 100), maxChars: full ? 16_000 : 600,
        kinds: ["message"], roles: ["user", "assistant"], ...(text(args.cursor, "cursor", 4096) ? { cursor: args.cursor } : {}) });
      return { project, conversationId, truncatedAt: full ? null : 600, ...principal.records.answer(project, payload, { own: [conversationId] }) };
    }

    case "events_since": {
      const since = instant(args.since, "since");
      const afterSeq = args.afterSeq === undefined ? 0 : typeof args.afterSeq === "number" && Number.isInteger(args.afterSeq) && args.afterSeq >= 0
        ? args.afterSeq : (() => { throw new ObserverRefusal("afterSeq must be a non-negative integer"); })();
      const project = args.project === undefined ? undefined : requireProject(principal, args);
      const pipelineId = text(args.pipelineId, "pipelineId", 128);
      const type = text(args.type, "type", 64);
      const pageSize = limit(args.limit, 50, 200);
      const journal = await sources.journal();
      /* A query only: no subscriber cursor is read or moved. */
      const matched = journal.events.filter((event) => event.seq > afterSeq && (!since || event.at >= since)
        && (!project || event.project === project) && (!pipelineId || event.pipelineId === pipelineId) && (!type || event.type === type)
        && (principal.owner || (event.project !== null && principal.allows(event.project))));
      const events = matched.slice(0, pageSize).map((event) => principal.records.answer(event.project, event, { id: event.pipelineId }));
      return { events, count: events.length, remaining: matched.length - events.length,
        nextAfterSeq: events.at(-1)?.seq ?? afterSeq, journalSeq: journal.lastSeq };
    }

    case "deployments": {
      if (!principal.owner) throw new ObserverRefusal("deployments are installation-wide and visible to the owner only");
      const deploymentId = text(args.deploymentId, "deploymentId", 200);
      return await sources.deployments(deploymentId ? { deploymentId, compact: true }
        : { limit: limit(args.limit, 10, 100), compact: true, ...(text(args.cursor, "cursor", 512) ? { cursor: args.cursor } : {}) });
    }

    case "list_pull_requests": {
      const state = args.state === undefined ? "open" : args.state;
      if (!["open", "draft", "merged", "closed", "all"].includes(state as string)) throw new ObserverRefusal("state may be open, draft, merged, closed or all");
      const projects = args.project === undefined
        ? (await sources.projects()).map((row) => row.project).filter((project) => principal.allows(project))
        : [requireProject(principal, args)];
      const byKey = new Map<string, Record<string, unknown> & { createdAt: string; number: number; repository: string; projects: string[] }>();
      for (const project of projects) {
        const { repository, pulls } = await sources.pullRequests(project);
        if (!repository) continue;
        for (const pull of pulls) {
          if (state !== "all" && pull.state !== state) continue;
          const key = `${repository}#${pull.number}`;
          const known = byKey.get(key);
          if (known) { if (!known.projects.includes(project)) known.projects.push(project); continue; }
          byKey.set(key, { repository, number: pull.number, title: pull.title ?? null, state: pull.state, url: pull.url, headRefName: pull.headRefName,
            createdAt: pull.createdAt, ...(pull.mergedAt ? { mergedAt: pull.mergedAt } : {}), checkedAt: pull.checkedAt, projects: [project] });
        }
      }
      const rows = [...byKey.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.repository.localeCompare(b.repository) || b.number - a.number);
      const offset = args.cursor === undefined ? 0 : Number(text(args.cursor, "cursor", 16));
      if (!Number.isInteger(offset) || offset < 0) throw new ObserverRefusal("cursor is malformed");
      const pageSize = limit(args.limit, 30, 100);
      const pullRequests = rows.slice(offset, offset + pageSize);
      return { pullRequests, count: pullRequests.length, nextCursor: offset + pageSize < rows.length ? String(offset + pageSize) : null,
        source: "forge cache: the PRs the Viewer's sweep has read; a PR newer than the last sweep may be missing" };
    }
  }
}
