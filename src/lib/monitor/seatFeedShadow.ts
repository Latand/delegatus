import fs from "node:fs";
import { initializeStateCollections, SqliteStateCollection } from "@/lib/state/sqliteStateStore";
import { runsHere } from "@/lib/links/linked";
import { waitForStateLock } from "@/lib/state/lockWait";
import type { BoardTask } from "@/lib/tasks/types";
import type { Pipeline } from "@/lib/pipelines/types";
import { compareKeys, feedAuthor, feedCaps, feedDiff, feedKey, laneEntity, orderUnits, renderFeed, settingsEntity, taskEntity,
  type FeedEntity, type FeedSeat, type FeedUnit } from "./seatFeed";
import type { FeedBoard } from "./seatFeedBoard";
import type { SeatTickProjectState } from "./types";
import type { SeatTickSettings } from "./seatTickSettings";
import { seatTickQueueSpan, seatTickWorkSignal } from "./seatTickWork";

type EntityRow = { key: string; kind: "entity"; base: FeedEntity | null; current: FeedEntity | null; units: FeedUnit[] };
type Plan = { key: string; kind: "plan"; sequence: number; changes: [string, FeedEntity | null][] };
type Marker = { key: string; kind: "marker"; sequence: number };
type Forecast = { key: string; kind: "forecast"; sequence: number; last: number; hour: number[]; day: number; daily: number; covered?: [number, number][] };
type Reservation = { key: string; kind: "reservation"; sequence: number; revision: number };
type Row = EntityRow | Plan | Marker | Forecast | Reservation;
export type FeedCounts = {
  tasks: number; lanes: number; settings: number; excludedTasks: number; excludedLanes: number;
  wouldWake?: "urgent" | "routine" | "backlog";
  pendingRows: number; pending: number; bytes: number; self: number; urgent: number; unknown: number;
};
export type ShadowObservation = { page: ReturnType<typeof renderFeed>; counts: FeedCounts; units: FeedUnit[]; forecast(lastWake: number, interval: number): Promise<FeedCounts["wouldWake"]>; freeze(reservation: SeatTickProjectState): Promise<number | undefined> };
const collection = "seat-feed";
const stores = new Map<string, { identity: string; store: ShadowStore }>();

export function shadowStore(filename: string) {
  const stat = fs.statSync(filename);
  const identity = stat.dev + "/" + stat.ino;
  const held = stores.get(filename);
  if (held?.identity === identity) return held.store;
  if (held) { held.store.close(); stores.delete(filename); }
  if (stores.size >= 4) {
    const [old, entry] = stores.entries().next().value!;
    entry.store.close();
    stores.delete(old);
  }
  const store = new ShadowStore(filename);
  stores.set(filename, { store, identity });
  return store;
}

const cachedTasks = new WeakMap<BoardTask, { count: number; entity: FeedEntity }>();
const cachedLanes = new WeakMap<Pipeline, FeedEntity>();
function facts(board: FeedBoard, settings: SeatTickSettings, held: Map<string, EntityRow>) {
  const entities = new Map<string, FeedEntity>();
  const admitted = { task: 0, lane: 0, settings: 1 };
  const reserved = { task: 0, lane: 0, settings: 0 };
  let activeTasks = 0;
  function addTask(task: BoardTask) {
    const count = board.laneCounts.get(task.id) ?? 0;
    let entity = board.immutableTasks ? cachedTasks.get(task) : undefined;
    if (!entity || entity.count !== count) {
      entity = { count, entity: taskEntity(task, count) };
      if (board.immutableTasks && Object.isFrozen(task)) cachedTasks.set(task, entity);
    }
    entities.set(feedKey(entity.entity), entity.entity);
    admitted.task++;
    if (task.status !== "done") activeTasks++;
  }
  function addLane(lane: Pipeline) {
    let entity = board.immutableLanes ? cachedLanes.get(lane) : undefined;
    if (!entity) {
      entity = laneEntity(lane);
      if (board.immutableLanes && Object.isFrozen(lane)) cachedLanes.set(lane, entity);
    }
    entities.set(feedKey(entity), entity);
    admitted.lane++;
  }
  for (const row of held.values()) {
    const entity = (row.current ?? row.base)!;
    reserved[entity.kind]++;
    if (entity.kind === "task") {
      const task = board.tasks.byId.get(entity.id);
      if (task && runsHere(task, board.linked)) addTask(task);
    } else if (entity.kind === "lane") {
      const lane = board.lanes.byId.get(entity.id);
      if (lane) addLane(lane);
    }
  }
  for (const task of board.tasks.newest) {
    if (reserved.task >= feedCaps.task) break;
    if (held.has(feedKey({ kind: "task", id: task.id }))) continue;
    addTask(task); reserved.task++;
  }
  for (const lane of board.lanes.newest) {
    if (reserved.lane >= feedCaps.lane) break;
    if (held.has(feedKey({ kind: "lane", id: lane.id }))) continue;
    addLane(lane); reserved.lane++;
  }
  const setting = settingsEntity(settings);
  entities.set(feedKey(setting), setting);
  return { entities, admitted, activeTasks };
}

export class ShadowStore {
  private readonly rows: SqliteStateCollection<Row>;
  private readonly projects = new Map<string, { sequence: number; rows: Map<string, EntityRow> }>();
  constructor(filename: string) {
    initializeStateCollections(filename, [{ collection, migrationId: "seat-feed-v1", schemaVersion: 1, loadRecords: () => [], key: (r: Row) => r.key }]);
    this.rows = new SqliteStateCollection<Row>(filename, { collection, schemaVersion: 1, key: r => r.key,
      clone: structuredClone, strictDecode: true, busyMessage: "seat feed busy",
      decode: raw => {
        const row = raw as Row | null;
        return row && typeof row.key === "string" && (row.kind === "entity" && (row.base || row.current) && Array.isArray(row.units)
          || row.kind === "reservation" && Number.isSafeInteger(row.revision) && Number.isSafeInteger(row.sequence)
          || (row.kind === "marker" || row.kind === "forecast" && Array.isArray(row.hour) || row.kind === "plan" && Array.isArray(row.changes)) && Number.isSafeInteger(row.sequence)) ? row : null;
      } });
  }
  close() { this.rows.close(); this.projects.clear(); }

  private marker(key: string) {
    const row = this.rows.get(key);
    return row?.kind === "marker" ? row.sequence : 0;
  }
  private readRows(prefix: string, sequence: number) {
    const cached = this.projects.get(prefix);
    if (cached?.sequence === sequence) return cached.rows;
    const rows = new Map<string, EntityRow>();
    let cursor = prefix;
    for (;;) {
      const page = this.rows.keyRange(cursor, prefix + "~", 256);
      for (const row of page) {
        if (row.kind !== "entity") throw new Error("invalid shadow entity");
        rows.set(row.key.slice(prefix.length), row);
      }
      if (page.length < 256) break;
      cursor = page.at(-1)!.key;
    }
    return rows;
  }

  observe(board: FeedBoard, settings: SeatTickSettings, seat: FeedSeat, now: number, landed?: number): ShadowObservation {
    const root = "s/" + encodeURIComponent(settings.project) + "/";
    const prefix = root + "e/";
    const seal = root + "seal";
    const version = this.marker(seal);
    const held = this.readRows(prefix, version);
    const plan = landed ? this.rows.get(root + "plan/" + landed) : null;
    const credit = plan?.kind === "plan" && plan.sequence === landed ? new Map(plan.changes) : null;
    const covered = new Map(held);
    for (const [id, base] of credit ?? []) {
      if (!base || base.kind === "task" && base.values.status === "done") covered.delete(id);
      else if (!covered.has(id)) covered.set(id, { key: prefix + id, kind: "entity", base, current: null, units: [] });
    }
    const { entities, admitted, activeTasks } = facts(board, settings, covered);
    const records: Row[] = [];
    const deletes: string[] = [];
    const reservations = root + "reservation/";
    const reservationKey = (seq: number) => reservations + String(seq).padStart(16, "0");
    if (credit && plan) deletes.push(plan.key, reservationKey(landed!));
    const keys = new Set([...held.keys(), ...entities.keys(), ...(credit?.keys() ?? [])]);
    const next = new Map<string, EntityRow>();
    const pending: FeedUnit[] = [];
    const changes: Plan["changes"] = [];
    const first = this.marker("i/seq");
    let sequence = first;
    const allocate = () => {
      if (!Number.isSafeInteger(++sequence)) throw new Error("seat feed sequence exhausted");
      return sequence;
    };
    for (const id of [...keys].sort(compareKeys)) {
      let row = held.get(id);
      const current = entities.get(id) ?? null;
      const credited = credit?.has(id);
      if (!row || credited || row.current !== current && JSON.stringify(row.current) !== JSON.stringify(current)) {
        let base = !version ? current : credited ? credit!.get(id)! : row?.base ?? null;
        // A landed completion frees its coverage slot. Keep its comparison
        // point outside the active range and look it up only on re-entry.
        const doneKey = root + "done/" + id;
        if (credited && base?.kind === "task" && base.values.status === "done" && !current) {
          records.push({ key: doneKey, kind: "entity", base, current: null, units: [] });
          base = null;
        } else if (!row && current?.kind === "task" && version && !credited) {
          const done = this.rows.get(doneKey);
          if (done?.kind === "entity") {
            if (done.base?.createdAt === current.createdAt) base = done.base;
            deletes.push(doneKey);
          }
        }
        if (!base && !current) {
          if (row) deletes.push(row.key);
          continue;
        }
        const units = base === current ? [] : feedDiff(base, current, row?.units ?? [], now, allocate);
        row = { key: prefix + id, kind: "entity", base, current, units };
        records.push(row);
      }
      next.set(id, row);
      if (row.units.length) {
        pending.push(...row.units);
        changes.push([id, current]);
      }
    }
    let generation = version;
    if (!version || records.length || deletes.length) {
      generation = allocate();
      records.push({ key: "i/seq", kind: "marker", sequence }, { key: seal, kind: "marker", sequence });
      this.rows.patchSync(() => {
        if (this.marker("i/seq") !== first || this.marker(seal) !== version) throw new Error("concurrent seat feed observation");
        return { records, deleteKeys: deletes };
      });
    }
    if (this.projects.size >= 16 && !this.projects.has(prefix)) this.projects.delete(this.projects.keys().next().value!);
    this.projects.set(prefix, { sequence: generation, rows: next });
    const units = orderUnits(pending);
    const page = renderFeed(units, seat, undefined, id => {
      const task = board.tasks.byId.get(id);
      return task && runsHere(task, board.linked) ? task.text : undefined;
    });
    const authors = units.map(unit => feedAuthor(unit, seat));
    const counts = { tasks: admitted.task, lanes: admitted.lane, settings: admitted.settings,
      excludedTasks: Math.max(0, board.tasks.count - activeTasks), excludedLanes: board.lanes.count - admitted.lane,
      pendingRows: changes.length, pending: units.length, bytes: page.bytes, self: page.self,
      unknown: authors.filter(a => a === "unknown").length, urgent: authors.filter(a => ["unknown", "linked", "operator"].includes(a)).length };
    const forecast = async (lastWake: number, interval: number): Promise<FeedCounts["wouldWake"]> => {
      if (!units.length || units.length === counts.self) return undefined;
      try {
        return await waitForStateLock("seat-tick.feed.forecast", () => this.rows.boundedPatch(3, tx => {
          const key = root + "forecast";
          const stored = tx.get(key);
          const prior = stored?.kind === "forecast" ? stored : null;
          if (prior && prior.sequence >= generation) return undefined;
          const day = Math.floor(now / 86_400_000);
          const daily = prior?.day === day ? prior.daily : 0;
          const hour = prior?.hour.filter(at => at > now - 3_600_000) ?? [];
          const covered = new Map(prior?.covered);
          const fresh = units.filter(unit => feedAuthor(unit, seat) !== "self" && covered.get(unit.sequence) !== (unit.version ?? 1));
          if (!fresh.length) return undefined;
          const oldest = fresh[0]!.since;
          const urgent = fresh.some(unit => ["unknown", "linked", "operator"].includes(feedAuthor(unit, seat)));
          const cause = urgent ? "urgent" : oldest < lastWake ? "backlog"
            : now - Math.max(lastWake || oldest, prior?.last ?? 0) >= interval ? "routine" : undefined;
          if (!cause || hour.length >= 4 || cause !== "urgent" && daily >= 6) return undefined;
          if ((tx.get(seal) as Marker | null)?.sequence !== generation) return undefined;
          tx.put({ key, kind: "forecast", sequence: generation, last: now, hour: [...hour, now], day, daily: daily + Number(cause !== "urgent"),
            covered: units.map(unit => [unit.sequence, unit.version ?? 1]) });
          return cause;
        }), { waitMs: 50, signal: seatTickWorkSignal() });
      } catch { return undefined; }
    };
    return { page, counts, units, forecast, freeze: async reservation => {
      const revision = reservation.accounting?.revision;
      if (!changes.length || revision === undefined) return undefined;
      try {
        return await waitForStateLock("seat-tick.feed.prepare", () => this.rows.boundedPatch(40, tx => {
          const latest = tx.get(seal);
          if (latest?.kind !== "marker" || latest.sequence !== generation) return undefined;
          // While the write transaction is held, the indexed reader sees the
          // last commit. An earlier revision can no longer admit or refresh a
          // wake. Only its outstanding or landed snapshot can still be spent.
          for (const prior of this.rows.keyRange(reservations, reservations + "~", 16)) {
            if (prior.kind !== "reservation" || prior.revision >= revision || prior.sequence === generation
              || prior.sequence === reservation.outstandingWake?.commit.shadowObservation || prior.sequence === reservation.shadowLanded) continue;
            tx.delete(prior.key);
            tx.delete(root + "plan/" + prior.sequence);
          }
          const key = reservationKey(generation);
          const prior = tx.get(key);
          if (prior?.kind !== "reservation") tx.put({ key: root + "plan/" + generation, kind: "plan", sequence: generation, changes });
          if (prior?.kind !== "reservation" || prior.revision < revision) tx.put({ key, kind: "reservation", sequence: generation, revision });
          return generation;
        }), { waitMs: 50, signal: seatTickWorkSignal() });
      } catch { return undefined; }
    } };
  }
}

export async function observeSeatFeed(filename: string, board: () => FeedBoard, settings: SeatTickSettings, seat: FeedSeat, now: number, landed?: number) {
  const end = seatTickQueueSpan("seat-tick.feed");
  try {
    return await waitForStateLock("seat-tick.feed", () => shadowStore(filename).observe(board(), settings, seat, now, landed),
      { waitMs: 50, signal: seatTickWorkSignal() });
  } catch (error) {
    console.error("[seat feed] shadow observation unavailable", error instanceof Error ? error.name : "unknown");
    return undefined;
  } finally { end(); }
}
