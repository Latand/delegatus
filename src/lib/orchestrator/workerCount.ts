import { workerOccupancy } from "@/lib/state/workerSlots";
import { agentRegistry } from "@/lib/agent/registry";
import type { ViewerConversationId } from "@/lib/accounts/migration/contracts";
import { statePath } from "@/lib/configDir";
import { sharedStateReadonlyDatabase } from "@/lib/state/sqliteStateStore";
import fs from "node:fs";
import { loadPipelinesForList } from "@/lib/pipelines/store";
import { seatProjectNow } from "./seatProjectIdentity";
import { activeOrchestratorSeats, canonicalOrchestratorProject, orchestratorRevocations } from "./seats";
import { deputyConversationRefs } from "./deputies";

export interface WorkerCountSources {
  pipelines: () => readonly { project: string; state: string; closedAt?: string | null; hiddenAt?: string | null; dismissedAt?: string | null }[];
  seats: () => readonly { project: string; conversationId: string | null }[];
  children: () => readonly { conversationId: string; parentConversationId: string; pipeline: boolean; deputy: boolean }[];
  deputies?: () => readonly string[];
}
function workerSeats(parentIds: ReadonlySet<string>) {
  const active = activeOrchestratorSeats();
  const registry = agentRegistry();
  const parentContexts = parentIds.size ? registry.workerSeatContexts([...parentIds]) : new Map<string, { conversationId: string; directories: string[] }>();
  const resolvedParents = new Set([...parentIds, ...[...parentContexts.values()].map(context => context.conversationId)]);
  const historical = orchestratorRevocations().filter(seat => resolvedParents.has(
    registry.canonicalConversationId(seat.conversationId as ViewerConversationId),
  ));
  const ids = [...new Set([...active.flatMap(seat => seat.conversationId ? [seat.conversationId] : []), ...historical.map(seat => seat.conversationId)])];
  const contexts = ids.length ? registry.workerSeatContexts(ids) : new Map<string, { conversationId: string; directories: string[] }>();
  const cwdOf = (id: string) => contexts.get(id)?.directories.find(directory => {
    try { return fs.statSync(directory).isDirectory(); } catch { return false; }
  }) ?? null;
  return [
    ...active.map(seat => ({ project: seatProjectNow(seat, cwdOf), conversationId: seat.conversationId ? contexts.get(seat.conversationId)?.conversationId ?? seat.conversationId : null })),
    ...historical.map(seat => ({ project: canonicalOrchestratorProject(seat.project), conversationId: contexts.get(seat.conversationId)?.conversationId ?? seat.conversationId })),
  ];
}
/** The governor reads the seat rows of live parents and children by conversation
 * identity. Child seat rows exclude a designated seat from the worker count. */
function liveWorkerSeats(parents: ReadonlySet<string>, children: readonly string[]) {
  const aliases = agentRegistry().workerConversationAliases([...new Set([...parents, ...children])]);
  const db = sharedStateReadonlyDatabase(statePath("state.sqlite"));
  const rows = db.query<{ id: string; project: string; row_key: string }, [string]>(`SELECT
    json_extract(value_json,'$.value.conversationId') AS id, json_extract(value_json,'$.value.project') AS project, row_key
    FROM state_rows INDEXED BY capacity_worker_seat WHERE collection='orchestrator_seats'
    AND (row_key GLOB 'seat:*' OR row_key GLOB 'revocation:*')
    AND json_extract(value_json,'$.value.conversationId') IN (SELECT value FROM json_each(?))
    ORDER BY row_key`).all(JSON.stringify([...aliases.keys()]));
  return rows.flatMap(row => {
    const conversationId = aliases.get(row.id);
    return conversationId && (parents.has(conversationId) || row.row_key.startsWith("seat:"))
      ? [{ project: row.project, conversationId }] : [];
  });
}
export function projectWorkerCounts(sources: Partial<WorkerCountSources> = {}, { resolveSeatDirectories = true } = {}) {
  if (!Object.keys(sources).length) return workerOccupancy();
  const byProject = new Map<string, number>();
  const add = (project: string) => {
    const key = canonicalOrchestratorProject(project);
    byProject.set(key, (byProject.get(key) ?? 0) + 1);
  };
  for (const lane of (sources.pipelines ?? loadPipelinesForList)()) {
    if (!lane.closedAt && !lane.hiddenAt && !lane.dismissedAt && (lane.state === "running" || lane.state === "provisioning")) add(lane.project);
  }
  const children = (sources.children ?? (() => agentRegistry().liveWorkerChildren()))().filter(child => !child.pipeline && !child.deputy);
  const total = () => ({ byProject, machine: [...byProject.values()].reduce((sum, count) => sum + count, 0) });
  if (!children.length) return total();
  const parentIds = new Set(children.map(child => child.parentConversationId));
  const rows = sources.seats ? sources.seats() : resolveSeatDirectories
    ? workerSeats(parentIds) : liveWorkerSeats(parentIds, children.map(child => child.conversationId));
  const seats = new Map(rows.flatMap(seat => seat.conversationId ? [[seat.conversationId, seat.project] as const] : []));
  const counted = new Set<string>();
  const deputies = new Set(sources.deputies ? sources.deputies() : deputyConversationRefs()?.conversationIds ?? []);
  for (const child of children) {
    const project = seats.get(child.parentConversationId);
    if (!project || deputies.has(child.conversationId) || seats.has(child.conversationId) || counted.has(child.conversationId)) continue;
    counted.add(child.conversationId);
    add(project);
  }
  return total();
}
