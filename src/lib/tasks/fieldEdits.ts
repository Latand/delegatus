import { createHash } from "node:crypto";
import { firstLineTitle } from "./helpers";
import type { BoardTask } from "./types";

export type EditAuthor = "operator" | "agent" | "system" | "linked" | "unknown";
export interface FieldEdit {
  by: EditAuthor;
  at: string;
  conversationId?: string;
  seatEpoch?: number;
  valueHash: string;
  revision: number;
}
export type FieldEdits = Partial<Record<string, FieldEdit>>;
export type FieldValues = Record<string, string | number | boolean | null>;

export function readFieldEdits(raw: unknown, fields: readonly string[]): FieldEdits | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const result: FieldEdits = {};
  for (const field of fields) {
    const edit = (raw as FieldEdits)[field];
    if (!edit || !["operator", "agent", "system", "linked", "unknown"].includes(edit.by)
      || !Number.isSafeInteger(edit.revision) || edit.revision < 1
      || typeof edit.at !== "string" || !Number.isFinite(Date.parse(edit.at))
      || typeof edit.valueHash !== "string" || !/^[a-f0-9]{16}$/.test(edit.valueHash)) continue;
    result[field] = { by: edit.by, at: edit.at, valueHash: edit.valueHash, revision: edit.revision,
      ...(typeof edit.conversationId === "string" ? { conversationId: edit.conversationId } : {}),
      ...(Number.isSafeInteger(edit.seatEpoch) ? { seatEpoch: edit.seatEpoch } : {}) };
  }
  return Object.keys(result).length ? result : undefined;
}

export function fieldHash(value: FieldValues[string]): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);
}

export function taskFields(task: BoardTask): FieldValues {
  return {
    status: task.status,
    hold: task.hold ? JSON.stringify([task.hold.kind, fieldHash(task.hold.note ?? ""), task.hold.until ?? null]) : null,
    dueAt: task.dueAt ?? null,
    priority: task.priority ?? null,
    chosen: task.chosen === true,
    title: fieldHash(firstLineTitle(task.text)),
  };
}

export function changedFieldEdits(previous: FieldValues | null, next: FieldValues, held: FieldEdits | undefined,
  author: Omit<FieldEdit, "valueHash" | "revision">): FieldEdits | undefined {
  let edits = held;
  for (const [field, value] of Object.entries(next)) {
    if (previous && previous[field] === value) continue;
    if (edits === held) edits = { ...held };
    edits![field] = { ...author, valueHash: fieldHash(value), revision: (held?.[field]?.revision ?? 0) + 1 };
  }
  return edits;
}

export function recordTaskEdits(previous: BoardTask | null, task: BoardTask, at: string,
  writer: { actor?: EditAuthor; feedConversationId?: string; conversationId?: string; seatEpoch?: number }) {
  const conversationId = writer.feedConversationId ?? writer.conversationId;
  const author = { by: writer.actor ?? "system" as const, at,
    ...(conversationId ? { conversationId } : {}),
    ...(writer.seatEpoch !== undefined ? { seatEpoch: writer.seatEpoch } : {}) };
  const edits = changedFieldEdits(previous && taskFields(previous), taskFields(task), previous?.fieldEdits, author);
  if (edits) task.fieldEdits = edits;
}

/** Receipt and migration rows share the task collection. A direct writer may
 * have copied stale provenance, including a formerly valid value after a revert. */
export function beforeTaskUpsert(previous: unknown, next: unknown): void {
  const task = next as BoardTask;
  if (!task || typeof task.status !== "string" || typeof task.text !== "string") return;
  const prior = previous as BoardTask | null;
  const values = taskFields(task);
  const old = prior && taskFields(prior);
  let edits = task.fieldEdits;
  for (const [field, value] of Object.entries(values)) {
    const held = prior?.fieldEdits?.[field];
    if (old && old[field] === value) {
      // A replacement may omit extension fields that its writer never read.
      const submitted = edits?.[field];
      if (held && (!submitted || submitted.revision <= held.revision || submitted.valueHash !== fieldHash(value))) {
        if (held !== submitted) edits = { ...edits, [field]: held };
      }
      continue;
    }
    const edit = edits?.[field];
    const valueHash = fieldHash(value);
    if (edit?.valueHash === valueHash && (!held || edit.revision > held.revision)) continue;
    edits = { ...edits, [field]: { by: "unknown", at: new Date().toISOString(), valueHash, revision: (held?.revision ?? 0) + 1 } };
  }
  if (edits) task.fieldEdits = edits;
}
