import { createHash } from "node:crypto";
import { fieldHash, readFieldEdits, taskFields, type FieldEdit, type FieldEdits, type FieldValues } from "@/lib/tasks/fieldEdits";
import type { BoardTask } from "@/lib/tasks/types";
import { PIPELINE_CONTROLLER_ROLE, type Pipeline } from "@/lib/pipelines/types";
import type { SeatTickSettings } from "./seatTickSettings";
import { settingFields } from "./seatFeedSettings";
import { redactMonitorText } from "./redact";

export const feedCaps = { task: 1000, lane: 500, settings: 1 };
// The measured wake text averages about 2.2 bytes per token.
export const feedSectionBytes = 33_000;
export type FeedSeat = { conversationId: string; seatEpoch: number };
export type FeedEntity = { kind: keyof typeof feedCaps; id: string; values: FieldValues; createdAt?: string; edits?: FieldEdits };
export type FeedUnit = { kind: FeedEntity["kind"]; id: string; field: string; value: FieldValues[string];
  restored: boolean; edit?: FieldEdit; sequence: number; since: number; version?: number };
export const feedKey = (entity: Pick<FeedEntity, "id" | "kind">) => entity.kind + "/" + encodeURIComponent(entity.id);
export const compareKeys = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

export function feedText(value: string, bytes: number) {
  const clean = redactMonitorText(value).replace(/(?<![a-zA-Z0-9])@[a-zA-Z0-9-]{1,39}/g, "@…")
    .replace(new RegExp("[\\p{Cc}\\p{Zl}\\p{Zp}]", "gu"), " ").trim();
  const buffer = Buffer.from(clean);
  let end = bytes;
  if (buffer.length <= end) return clean;
  while (end && (buffer[end]! & 0xc0) === 0x80) end--;
  return buffer.subarray(0, end).toString();
}

export function taskEntity(task: BoardTask, openLanes: number): FeedEntity {
  const fields = taskFields(task);
  return { kind: "task", id: task.id, createdAt: task.createdAt, values: { ...fields, openLanes }, edits: readFieldEdits(task.fieldEdits, Object.keys(fields)) };
}

export function laneEntity(lane: Pipeline): FeedEntity {
  const pause = lane.state === "paused" ? lane.pause : null;
  const values: FieldValues = { state: lane.state, stage: lane.cursor?.stageId ?? null,
    pauseAuthor: pause?.actor?.kind === "agent" ? pause.actor.via?.deputy ?? pause.actor.conversationId : pause?.actor?.kind ?? null,
    condition: pause?.resumeCondition?.kind ?? null, pr: lane.delivery?.target.pr ?? null };
  for (const run of lane.runs ?? []) for (const attempt of run.attempts) {
    if (attempt.completedAt) values[`attempt/${encodeURIComponent(run.stageId)}/${attempt.n}`] = attempt.verdict?.status ?? attempt.state;
  }
  const actor = pause?.actor;
  const edits: FieldEdits = {};
  if (actor?.kind === "operator" || actor?.kind === "agent" && actor.role !== PIPELINE_CONTROLLER_ROLE) {
    const conversationId = actor.kind === "agent" ? actor.via?.deputy ?? actor.conversationId : null;
    const seatEpoch = actor.kind === "agent" && !actor.via ? actor.seatEpoch : undefined;
    for (const field of ["state", "pauseAuthor", "condition"]) {
      edits[field] = { by: actor.kind, at: lane.pausedAt ?? lane.createdAt, revision: 1,
        valueHash: fieldHash(values[field]!), ...(conversationId ? { conversationId } : {}),
        ...(seatEpoch !== undefined ? { seatEpoch } : {}) };
    }
  }
  return { kind: "lane", id: lane.id, values, edits };
}

export function settingsEntity(settings: SeatTickSettings): FeedEntity {
  return { kind: "settings", id: settings.project, values: settingFields(settings), edits: settings.fieldEdits && structuredClone(settings.fieldEdits) };
}

export function feedDiff(base: FeedEntity | null, current: FeedEntity | null, previous: readonly FeedUnit[], now: number,
  nextSequence: () => number): FeedUnit[] {
  const entity = (current ?? base)!;
  const pending = new Map(previous.map(unit => [unit.field, unit]));
  const result: FeedUnit[] = [];
  function add(field: string, value: FieldValues[string], restored: boolean, edit?: FieldEdit) {
    const held = pending.get(field);
    const sameVersion = held && held.value === value && JSON.stringify(held.edit) === JSON.stringify(edit);
    const version = held ? (held.version ?? 1) + Number(!sameVersion) : 1;
    result.push({ kind: entity.kind, id: entity.id, field, value, restored, ...(edit ? { edit } : {}), version,
      sequence: held?.sequence ?? nextSequence(), since: held?.since ?? now });
  }
  if (!current) {
    add("absent", true, false);
  } else if (!base) {
    // All recorded task fields start at revision one in the creation write.
    // Keep that author on presence and show any later field write separately.
    const fields = Object.keys(current.values).sort(compareKeys);
    const initial = (field: string) => {
      const edit = current.edits?.[field];
      return edit?.revision === 1 && edit.at === current.createdAt && edit.valueHash === fieldHash(current.values[field]!) ? edit : undefined;
    };
    const creation = current.kind === "task" ? fields.map(initial).find(edit => edit !== undefined) : undefined;
    add("present", true, false, creation && { ...creation, valueHash: fieldHash(true) });
    for (const field of fields) {
      const value = current.values[field]!;
      const edit = current.edits?.[field];
      if (current.kind === "task") {
        if (field === "openLanes") continue;
        const original = initial(field);
        if (!edit && !creation) continue;
        if (original && creation && original.by === creation.by && original.conversationId === creation.conversationId
          && original.seatEpoch === creation.seatEpoch) continue;
      } else if (!field.startsWith("attempt/") && (!edit || value === null)) continue;
      add(field, value, false, edit?.valueHash === fieldHash(value) ? edit : undefined);
    }
  } else {
    const reopened = current.kind === "task" && base.values.status === "done" && current.values.status !== "done";
    if (reopened) {
      const status = current.edits?.status;
      const valid = status && status.revision > (base.edits?.status?.revision ?? 0)
        && status.valueHash === fieldHash(current.values.status!);
      add("present", true, false, valid ? { ...status, valueHash: fieldHash(true) } : undefined);
    }
    for (const field of Object.keys(current.values).sort(compareKeys)) {
      if (reopened && field === "status") continue;
      const value = current.values[field]!;
      const entry = current.edits?.[field];
      const prior = base.edits?.[field];
      const restored = value === base.values[field];
      if (restored && (entity.kind === "lane" || !entry || (entry.revision === prior?.revision && entry.at === prior?.at))) continue;
      const edit = entry && entry.valueHash === fieldHash(value) && (entity.kind === "lane" || !prior || entry.revision > prior.revision) ? entry : undefined;
      add(field, value, restored, edit);
    }
  }
  return result;
}

export function feedAuthor(unit: FeedUnit, seat: FeedSeat) {
  const edit = unit.edit;
  if (!edit) return unit.kind === "lane" || unit.field === "openLanes" ? "system" : "unknown";
  if (edit.by === "agent" && edit.conversationId === seat.conversationId && edit.seatEpoch === seat.seatEpoch) return "self";
  return edit.by;
}

export function feedPointer(unit: FeedUnit) {
  if (unit.kind === "task") return `get_task ${JSON.stringify({ taskId: unit.id })}`;
  if (unit.kind === "settings") return `seat_tick_settings ${JSON.stringify({ project: unit.id, verbose: true })}`;
  const parts = unit.field.startsWith("attempt/") ? unit.field.split("/") : undefined;
  return `get_pipeline ${JSON.stringify({ pipelineId: unit.id,
    ...(unit.field === "pauseAuthor" || unit.field === "condition" ? { full: true } : {}),
    ...(parts ? { stageId: decodeURIComponent(parts[1]!), attempt: Number(parts[2]) } : {}) })}`;
}

export function orderUnits(units: FeedUnit[]) {
  return units.sort((a, b) => a.sequence - b.sequence || compareKeys(feedKey(a), feedKey(b)) || compareKeys(a.field, b.field));
}

/** The shadow owns its continuation reads. A later delivery adapter can
 * expose them without crediting a pointer as a displayed change. */
export function renderFeed(units: readonly FeedUnit[], seat: FeedSeat, budget = feedSectionBytes, title?: (id: string) => string | undefined) {
  const ordered = orderUnits([...units]);
  const visible: { sequence: number; lineHash: string }[] = [];
  const heading = "\nChanges since your last wake\n";
  let text = units.length && Buffer.byteLength(heading) <= budget ? heading : "";
  let bytes = Buffer.byteLength(text);
  const listed = ordered.filter(unit => feedAuthor(unit, seat) !== "self");
  const self = ordered.length - listed.length;
  const first = listed.slice(0, 5);
  const rest = listed.slice(first.length);
  const urgent = (unit: FeedUnit) => ["operator", "unknown", "linked"].includes(feedAuthor(unit, seat));
  const rows = [...first, ...rest.filter(urgent), ...rest.filter(unit => !urgent(unit))].map(unit => {
    const pointer = feedPointer(unit);
    return { unit, pointer, size: Buffer.byteLength("- " + pointer + "\n") };
  });
  const omitted = ordered.filter(unit => feedAuthor(unit, seat) === "self");
  const selfLine = self ? `(${self} changes you made.)\n` : "";
  // Reserve one read per unit until the details are chosen. Grouping
  // afterward can recover space even when the individual reads cannot fit.
  let reserved = Buffer.byteLength(selfLine) + rows.reduce((total, row) => total + row.size, 0)
    + omitted.reduce((total, unit) => total + Buffer.byteLength(feedPointer(unit)) + 3, 0);
  const continuation = (page: number) => `- readFeedPage ${JSON.stringify({ page })}\n`;
  const linkBytes = Buffer.byteLength(continuation(units.length + 1));
  for (const { unit, pointer, size: short } of rows) {
    if (!first.includes(unit) && bytes + reserved > budget) {
      omitted.push(unit);
      continue;
    }
    const author = feedAuthor(unit, seat);
    const name = unit.kind === "task" ? title?.(unit.id) : undefined;
    const caption = name ? " " + feedText(name.split("\n", 1)[0]!, 80) : "";
    const label = author === "linked" ? "another machine" : author === "unknown" ? "author unknown"
      : author === "agent" ? unit.edit?.conversationId ?? "agent" : author;
    const value = unit.field === "title" || unit.field === "monitorPrompt" ? "edited"
      : unit.field === "hold" ? unit.value === null ? "cleared" : "changed" : JSON.stringify(unit.value);
    const line = `- ${pointer}${caption} · ${unit.field} ${unit.restored ? "edited and restored" : value} (${label})\n`;
    const size = Buffer.byteLength(line);
    if (bytes + size + reserved - short <= budget || first.includes(unit) && bytes + size + linkBytes <= budget) {
      reserved -= short;
      text += line;
      bytes += size;
      visible.push({ sequence: unit.sequence, lineHash: createHash("sha256").update(line).digest("hex") });
    } else {
      omitted.push(unit);
    }
  }
  const lines: string[] = [];
  // A full board read includes all fields and attempts for the selected ids.
  // Keep the argument lists small enough for a single list page.
  for (const kind of ["settings", "task", "lane"] as const) {
    const group = omitted.filter(unit => unit.kind === kind);
    const ids = [...new Set(group.map(unit => unit.id))];
    if (kind === "settings" || group.length === 1) {
      for (const unit of group) lines.push("- " + feedPointer(unit) + "\n");
    } else {
      const tool = kind === "task" ? "list_tasks" : "list_pipelines";
      for (let i = 0; i < ids.length;) {
        const batch = ids.slice(i, i + 50);
        const line = () => `- ${tool} ${JSON.stringify({ ids: batch, full: true, limit: 50 })}\n`;
        while (batch.length > 1 && Buffer.byteLength(line()) + linkBytes > budget) batch.pop();
        lines.push(line());
        i += batch.length;
      }
    }
  }
  if (self) lines.push(selfLine);
  const pages: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const size = Buffer.byteLength(line);
    const next = continuation(pages.length + 1);
    if (bytes + size + (i + 1 < lines.length ? Buffer.byteLength(next) : 0) > budget) {
      if (bytes + Buffer.byteLength(next) > budget || size > budget) throw new RangeError("feed budget cannot hold a read");
      pages.push(text + next);
      text = "";
      bytes = 0;
    }
    text += line;
    bytes += size;
  }
  pages.push(text);
  const readFeedPage = ({ page }: { page: number }) => pages[page];
  text = pages[0]!;
  return { text, bytes: Buffer.byteLength(text), self, visible, readFeedPage };
}
