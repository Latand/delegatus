import type { JournalRow } from "@/lib/state/journalCollection";
import type { LifecycleEventInput } from "./journal";

type Progress = Record<string, number | string>;

export function progress(get: (key: string) => unknown, source: string, checkpoints: JournalRow[]) {
  const shards = new Map<number, Map<string, Progress>>();
  const dirty = new Set<number>();
  const seen = new Set<string>();
  const shard = (index: number) => {
    let rows = shards.get(index);
    if (!rows) {
      rows = new Map();
      const saved = get(source + index);
      if (saved !== undefined) {
        if (!Array.isArray(saved)) throw new Error("invalid lifecycle source progress");
        for (const pair of saved) {
          if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || !pair[1]
            || typeof pair[1] !== "object" || Array.isArray(pair[1])
            || Object.values(pair[1]).some(v => typeof v !== "string" && !Number.isSafeInteger(v))) {
            throw new Error("invalid lifecycle source progress row");
          }
          rows.set(pair[0], pair[1]);
        }
      }
      shards.set(index, rows);
    }
    return rows;
  };
  return {
    visit(id: string, update: ((state: Progress) => void) | null) {
      let index = 0;
      for (let i = 0; i < id.length; i++) index = (31 * index + id.charCodeAt(i)) & 255;
      const rows = shard(index);
      if (!update) {
        if (rows.delete(id)) dirty.add(index);
        return;
      }
      seen.add(id);
      const state = rows.get(id) ?? {};
      const before = JSON.stringify(state);
      update(state);
      if (before !== JSON.stringify(state)) {
        rows.set(id, state);
        dirty.add(index);
      }
    },
    finish(full: boolean) {
      if (full) for (let i = 0; i < 256; i++) {
        const rows = shard(i);
        for (const id of rows.keys()) if (!seen.has(id)) { rows.delete(id); dirty.add(i); }
      }
      for (const index of dirty) checkpoints.push({ key: source + index, value: [...shard(index)] });
    },
  };
}

export function advance(state: Progress, slot: string, bit: number): boolean {
  const mask = Number(state[slot] ?? 0);
  state[slot] = mask | bit;
  return !(mask & bit);
}

/** Attempt numbers never change. Pause and resume each replace one register.
 * Recovery lists grow on their attempt and the cursor and run can name the
 * very same repair. No summaries, payloads or journal ids are retained. */
export function laneTransition(state: Progress, event: LifecycleEventInput): boolean {
  const slot = JSON.stringify([event.stageId, event.attempt]);
  const suffix = event.key.slice(`pipeline:${event.pipelineId}:`.length);
  switch (event.type) {
    case "stage_started": return advance(state, slot, 1);
    case "stage_completed": return advance(state, slot, 2);
    case "stage_failed": return advance(state, slot, 4);
    case "publication_language_hint": return advance(state, slot, 8);
    case "stage_blocked":
      if (suffix.endsWith(":needs_decision")) return advance(state, slot, 16);
      break;
    case "review_verdict": return advance(state, slot + suffix.slice(suffix.lastIndexOf(":")), 32);
    case "pipeline_merged": return advance(state, suffix, 1);
    case "stage_waiting":
    case "stage_relaunched":
    case "task_finished":
    case "repair_ready": return advance(state, suffix, 1);
  }
  const register = event.type === "stage_paused" || event.type === "stage_resumed" || suffix.startsWith("takeover:")
    ? event.type : slot + event.type;
  if (state[register] === suffix) return false;
  state[register] = suffix;
  return true;
}
