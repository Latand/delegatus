/**
 * B's half of the `tasks` part of `boards/sync` (docs/design/linked-installs.md
 * M.5). B never calls out and holds no cursor: A names the position, B answers
 * one page after it, and applies A's push before it acknowledges it.
 */
import { linkedPeer, linkedContext } from "./linked";
import { applyTaskRows } from "./taskApply";
import { isPosition, PAGE_ROWS, type Position } from "./taskFeed";
import { readLogPageInWorker as readLogPage, readScanPageInWorker as readScanPage } from "./taskPageWorker";
import { decodeWireRow, MalformedRow, TASK_BOARD_WIRE_VERSION, TASK_PROTOTYPE_WIRE_VERSION } from "./taskWire";
import type { Grant } from "./state";
import { linkStoreStep } from "./syncFailure";

const SCAN_CURSOR = /^(t:[0-9a-f-]{36}|g:([0-9a-f-]{36})?)?$/;
const PROJECT = /^repo-[0-9a-f]{32}$/;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** `limit` names the check a malformed request failed. */
export type ServeOutcome = { error: "malformed" | "clock" | "quota" | "sharing-changed"; limit?: string } | { parts: Record<string, unknown>; moved: boolean };
const refused = (limit: string) => ({ error: "malformed" as const, limit });

/**
 * `agreed` says both sides hold each other's current shared list; until they
 * do, the two sides could disagree on what is linked, so no row moves.
 */
export async function serveTasks(grant: Grant, wire: Record<string, unknown>, agreed: boolean): Promise<ServeOutcome> {
  if (wire.tasks === undefined && wire.push === undefined) return { parts: {}, moved: false };
  const pull = wire.tasks;
  const push = wire.push;
  if (pull !== undefined && !(object(pull) && (pull.after === null || isPosition(pull.after)))) return refused("tasks");
  const scan = object(pull) ? pull.scan : undefined;
  if (scan !== undefined && !(object(scan) && Array.isArray(scan.p) && scan.p.length > 0 && scan.p.length <= 200
    && scan.p.every((key) => typeof key === "string" && PROJECT.test(key)) && typeof scan.after === "string" && SCAN_CURSOR.test(scan.after))) return refused("task-scan");
  if (object(push) && Array.isArray(push.rows) && push.rows.length > PAGE_ROWS) return refused("task-rows");
  if (push !== undefined && !(object(push) && Array.isArray(push.rows)
    && (isPosition(push.through) !== (push.scan !== undefined)) && (push.scan === undefined || push.scan === null || (typeof push.scan === "string" && SCAN_CURSOR.test(push.scan))))) return refused("push");
  if (!agreed) return { parts: { tasks: { wait: true } }, moved: false };
  const context = linkedContext();
  const link = linkedPeer("grant", grant.id);
  if (!context.self || !link) return { parts: { tasks: { wait: true } }, moved: false };
  const parts: Record<string, unknown> = {};
  let moved = false;
  if (object(push)) {
    let rows;
    try { rows = (push.rows as unknown[]).map(decodeWireRow); } catch (error) {
      if (error instanceof MalformedRow) return refused(`task-row.${error.field}`);
      throw error;
    }
    let outcome;
    try {
      outcome = await linkStoreStep("task-apply", () => {
        // The grant or its sharing can change while another writer is waited for.
        const current = linkedPeer("grant", grant.id);
        return current && current.install === grant.install
          ? applyTaskRows(rows, { key: `grant:${grant.id}`, install: grant.install, prefix: current.prefix, projects: current.projects }) : null;
      });
    }
    catch (error) {
      if (error instanceof MalformedRow) return refused(`task-row.${error.field}`);
      throw error;
    }
    if (!outcome) return { error: "sharing-changed" };
    if (outcome.refused) return { error: outcome.refused };
    // The commit above is durable before A reads this acknowledgement.
    parts.ack = { push: isPosition(push.through) ? push.through : push.scan };
    moved ||= rows.length > 0;
  }
  if (object(pull)) {
    const filter = { self: context.self, skipPrefix: link.prefix, peerTaskWireVersion: typeof wire.taskWireVersion === "number" ? wire.taskWireVersion : 0, includeBoard: typeof wire.taskWireVersion === "number" && wire.taskWireVersion >= TASK_BOARD_WIRE_VERSION, includePrototypeReview: typeof wire.taskWireVersion === "number" && wire.taskWireVersion >= TASK_PROTOTYPE_WIRE_VERSION };
    if (object(scan)) {
      const projects = new Set((scan.p as string[]).filter((key) => link.projects.has(key)));
      // The position a resync ends on is read before its first row.
      const page = await readScanPage(scan.after as string, { ...filter, projects, skipPrefix: null });
      const at = scan.after === "" ? page.at : undefined;
      parts.tasks = { cursor: pull.after, ...(page.rows.length ? { rows: page.rows } : {}), scan: page.next, ...(at ? { at } : {}) };
      moved ||= page.rows.length > 0;
    } else if (pull.after === null) {
      parts.tasks = { resync: true };
    } else {
      const page = await readLogPage(pull.after as Position, { ...filter, projects: link.projects });
      if (page.kind === "resync") parts.tasks = { resync: true };
      else {
        parts.tasks = { cursor: page.cursor, ...(page.rows.length ? { rows: page.rows } : {}), ...(page.more ? { more: true } : {}) };
        moved ||= page.rows.length > 0;
      }
    }
  }
  return { parts, moved };
}
