import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import type { DurableQuotaObservation } from "@/lib/accounts/migration/contracts";
import { hostStartIndex, recordedHostStarts } from "@/lib/agent/hostStartHealth";
import { detectDisk, detectHeap, detectHostAuth, detectLoop, detectQuota, detectSeat, type Observation } from "./legatusDetectors";
import { incidentLaneDue, incidentRef, nextIncidentLane, recordIncidentLane, recordIncidentObservations, visibleLegatusIncident } from "./legatusIncidents";
import { reconcileIncidentLane } from "./legatusIncidentLane";
import type { SeatTickSeatInput } from "./types";

const start = Date.UTC(2026, 0, 1);
const minute = 60_000;
const quota: DurableQuotaObservation = { engine: "codex", accountId: "fixture", bootId: "fixture", authenticated: true,
  observedAt: new Date(start).toISOString(), authCheckedAt: new Date(start).toISOString(),
  provenance: { source: "live", reason: null, staleSince: null },
  limits: { session: { usedPercent: 100, resetsAt: (start + 90 * minute) / 1000 }, weekly: null, plan: null, capturedAt: start / 1000 } };
const seat: SeatTickSeatInput = { conversationId: "fixture-seat", seatEpoch: 1, path: null, designatedAt: null, turn: "busy",
  activity: { verified: true, turnState: "busy", lifecycle: "stalled", reason: "silent" } };

function fixtures(minutes: number, recovered = false) {
  const now = start + minutes * minute;
  const heap = Array.from({ length: Math.floor(minutes / 10) + 1 }, (_, i) => ({
    at: start + i * 10 * minute, pid: 1, uptimeSeconds: i * 600, heapSize: (100 + i * 50) * 1024 ** 2,
  }));
  if (recovered) heap.at(-1)!.heapSize = 100;
  const loop = Array.from({ length: Math.min(minutes * 4 + 1, 21) }, (_, i) => ({
    utcMs: now - (Math.min(minutes * 4, 20) - i) * 15_000, gaps: { maxMs: recovered ? 0 : 1250 },
  }));
  return [
    detectHeap(heap, now), detectLoop(loop, now),
    detectSeat("fixture-project", recovered ? { ...seat, turn: "idle" } : seat, now),
    detectDisk({ volume: "fixture-volume", roles: ["state"], freeBytes: (recovered ? 30 : 1) * 1024 ** 3,
      level: recovered ? "ok" : "warning" }, now, now),
    detectHostAuth({ subject: "fixture-host", engine: "codex", accountId: "first", failed: !recovered, at: start }, now),
    detectQuota(recovered ? { ...quota, limits: null, limitReached: false, observedAt: new Date(now).toISOString() } : quota, now),
  ];
}

test("six sustained problems each own one wake and lane across a process restart, and close on recovery", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "legatus-detectors-"));
  const file = path.join(root, "state.sqlite");
  try {
    const record = (signals: (Observation | null)[]) => recordIncidentObservations(signals, () => true, file);
    await record(fixtures(0));
    await record(fixtures(1));
    expect(visibleLegatusIncident(file)).toBeNull();
    for (const minutes of [5, 10, 15, 20, 25, 30]) await record(fixtures(minutes));
    using db = new Database(file, { readonly: true });
    const open = () => db.query<{ problem: string; episode: number; lane: string | null }, []>(
      "SELECT problem,episode,lane FROM legatus_incidents WHERE opened IS NOT NULL AND closed IS NULL ORDER BY problem").all();
    const agenda = () => db.query<{ ref: string; pending: number }, []>(
      "SELECT ref,pending FROM seat_agenda WHERE kind='legatus-incident' ORDER BY ref").all();
    expect(open()).toHaveLength(6);
    expect(agenda().map(row => row.ref)).toEqual(open().map(incidentRef));
    const created: string[] = [];
    let enabled = false;
    const run = () => reconcileIncidentLane(start + 35 * minute, {
      enabled: () => enabled, next: now => nextIncidentLane(now, file), current: row => incidentLaneDue(row, file),
      create: async (row, guard) => { guard(); created.push(incidentRef(row)); return "lane-" + row.problem; },
      record: (row, lane, retry) => recordIncidentLane(row, lane, retry, file),
    });
    await run();
    expect(created).toEqual([]);
    enabled = true;
    for (let i = 0; i < 7; i++) await run();
    expect(new Set(created).size).toBe(6);
    expect(created).toHaveLength(6);
    const before = open();
    const child = spawnSync(process.execPath, ["--eval", `
      import { recordIncidentObservations, nextIncidentLane } from "./src/lib/monitor/legatusIncidents";
      await recordIncidentObservations(JSON.parse(process.env.FIXTURE_READINGS));
      console.log(JSON.stringify(nextIncidentLane(Number(process.env.FIXTURE_NOW))));
    `], { encoding: "utf8", timeout: 10_000, env: { ...process.env, HOME: root, TMPDIR: root, XDG_CONFIG_HOME: root,
      LLV_STATE_DIR: root, FIXTURE_READINGS: JSON.stringify(fixtures(35)), FIXTURE_NOW: String(start + 35 * minute) } });
    expect(child.status).toBe(0);
    expect(child.stdout.trim()).toBe("null");
    expect(open()).toEqual(before);
    expect(agenda()).toHaveLength(6);
    await record(fixtures(40, true));
    expect(open()).toEqual([]);
    expect(agenda().every(row => row.pending === 0)).toBe(true);
    expect(nextIncidentLane(start + 45 * minute, file)).toBeNull();
    const disk = fixtures(45).find(signal => signal?.kind === "disk")!;
    await record([disk]);
    expect(visibleLegatusIncident(file)).toBeNull();
    await record([{ ...disk, at: start + 50 * minute }]);
    const recurrence = visibleLegatusIncident(file)!;
    expect(recurrence.episode).toBe(2);
    expect(recurrence.lane).toBeNull();
    expect(agenda().filter(row => row.pending)).toEqual([{ ref: incidentRef(recurrence), pending: 1 }]);
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 30_000);

test("absent, stale, settled or unchecked readings raise nothing", () => {
  expect(detectHeap([], start)).toBeNull();
  expect(detectLoop([], start)).toBeNull();
  expect(detectDisk({ roles: [], freeBytes: null, level: "unknown" }, start, start)).toBeNull();
  expect(detectSeat("fixture", null, start)).toBeNull();
  expect(detectSeat("fixture", { ...seat, activity: null }, start)).toBeNull();
  expect(detectSeat("fixture", { ...seat, activity: { ...seat.activity!, turnState: "idle" } }, start)?.text).toBeNull();
  expect(detectHostAuth({ subject: "fixture", engine: "codex", accountId: null, failed: true, at: NaN }, start)).toBeNull();
  expect(detectQuota({ ...quota, limits: null }, start)).toBeNull();
  expect(detectQuota({ ...quota, provenance: { ...quota.provenance, source: "unavailable" } }, start)).toBeNull();
  expect(detectQuota(quota, start + 90 * minute)?.text).toBeNull();
  const heap = [1, 2, 3, 4].map((pid, i) => ({ at: start + i * 10 * minute, uptimeSeconds: 100, pid, heapSize: i * 100 * 1024 ** 2 }));
  expect(detectHeap(heap, heap[3]!.at)?.text).toBeNull();
});

test("host startup receipts select the latest conclusive result for each account", () => {
  using db = new Database(":memory:");
  db.exec("CREATE TABLE registry_rows(collection TEXT,row_key TEXT,value_json TEXT,PRIMARY KEY(collection,row_key))");
  db.exec(hostStartIndex);
  const put = (id: string, accountId: string, at: number, state: string, error: string | null, started = true) => {
    db.query("INSERT INTO registry_rows VALUES ('receipts',?,?)").run(id, JSON.stringify({
      engine: "codex", accountId, transport: "structured", hostSetupStartedAt: started ? new Date(at).toISOString() : null, state, error,
    }));
  };
  put("a", "first", start, "failed", "Authentication required");
  put("b", "first", start + minute, "failed", "Connection timed out");
  put("c", "second", start, "failed", "Unauthorized", false);
  expect(recordedHostStarts(db)).toEqual([{ engine: "codex", accountId: "first", subject: JSON.stringify(["codex", "first"]), at: start, failed: true }]);
  put("d", "first", start + 2 * minute, "completed", null);
  put("e", "second", start + minute, "failed", "AUTH_REQUIRED");
  expect(recordedHostStarts(db).sort((a, b) => a.subject.localeCompare(b.subject)).map(row => row.failed)).toEqual([false, true]);
});
