import { firstLine } from "@/lib/done/candidates";
import type { DoneItemV1 } from "@/lib/done/types";
import { forgeCacheView } from "@/lib/forge/cache";
import { findPipelineRecord } from "@/lib/pipelines/store";
import { loadTasksByIds } from "@/lib/tasks/store";

import type { WorkspaceRecords } from "./workspaceRecords";

/*
 * A «Готово» row as a workspace member reads it. The row is projected once for
 * the installation: its sentence and icon come from the first task its lane
 * carries and its picture from any of them, and that task can belong to a
 * project the member does not read. A row that names only readable tasks is
 * answered as stored.
 */

function laneText(records: WorkspaceRecords, id: string | undefined): string | null {
  const lane = id ? findPipelineRecord(id) : null;
  if (!lane || !records.reads(lane.project)) return null;
  /* An archived lane's long text can refuse its read; the next source answers. */
  try { return lane.task; } catch { return null; }
}

/** The row for this reader, or null when none of it is theirs. */
export function readableDoneItem(records: WorkspaceRecords, row: DoneItemV1): DoneItemV1 | null {
  if (!records.reads(row.project)) return null;
  const ids = row.refs.taskIds ?? [];
  const readable = new Map(records.tasks(loadTasksByIds(new Set(ids))).map(task => [task.id, task] as const));
  if (ids.every(id => readable.has(id))) return row;
  if (row.kind === "task") return null;
  const tasks = ids.flatMap(id => readable.get(id) ?? []);
  const refs = { ...row.refs };
  delete refs.taskIds;
  const pr = refs.pr;
  const sources = [...tasks.map(task => () => task.text), () => laneText(records, refs.pipelineId),
    () => pr ? forgeCacheView().repository(pr.repository)?.pr(pr.number)?.title : null, () => pr ? `#${pr.number}` : null];
  let title = "";
  for (const source of sources) if ((title = firstLine(source()))) break;
  return { ...row, title, icon: tasks[0]?.icon ?? null,
    refs: { ...refs, ...(tasks.length ? { taskIds: tasks.map(task => task.id) } : {}) },
    /* The store keeps no word of which task a picture came from. */
    frame: null, look: row.look === "visible" ? row.kind === "pr" ? "technical" : "closed" : row.look };
}

/** A Done route's answer, its rows as the reader sees them. */
export async function readableDoneAnswer(records: WorkspaceRecords, response: Response): Promise<Response> {
  if (!response.ok) return response;
  const body = await response.json() as { items?: DoneItemV1[]; changed?: DoneItemV1[] };
  const rows = (list: readonly DoneItemV1[]) => list.flatMap(row => readableDoneItem(records, row) ?? []);
  return Response.json({ ...body, ...(body.items ? { items: rows(body.items) } : {}), ...(body.changed ? { changed: rows(body.changed) } : {}) },
    { headers: { "cache-control": "private, no-store" } });
}
