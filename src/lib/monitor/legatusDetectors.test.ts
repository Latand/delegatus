import { expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import type { DurableQuotaObservation } from "@/lib/accounts/migration/contracts";
import { hostStartIndex, recordedHostStarts } from "@/lib/agent/hostStartHealth";
import { diskWarningBytes, type DiskPressure } from "@/lib/state/diskPressure";
import { AgentRegistry } from "@/lib/agent/registry";
import { beginLegacySpawnFixture } from "@/lib/agent/registryTestFixtures";
import { setCodexAccountSpendCredits } from "@/lib/accounts/codex";
import { diskReportObservations, detectDisk, detectHeap, detectHostAuth, detectLoop, detectQuota, detectSeat, type Observation } from "./legatusDetectors";
import { activeIncidentVolumes, incidentLaneDue, incidentRef, nextIncidentLane, recordIncidentLane, recordIncidentObservations, visibleLegatusIncident } from "./legatusIncidents";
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

test.each(["off", "dual-write", "sqlite"] as const)("startup refusals and legacy completions through the %s registry", async sqliteMode => {
  const root = mkdtempSync(path.join(os.tmpdir(), "legatus-starts-"));
  const file = path.join(root, "agent-registry.json");
  const open = () => new AgentRegistry(file, undefined, undefined, { sqliteMode });
  let registry = new AgentRegistry(file, undefined, undefined, { sqliteMode: "off" });
  try {
    const { receipt } = beginLegacySpawnFixture(registry, { engine: "codex", cwd: "/repo", transport: "structured" });
    const snapshot = registry.snapshot();
    registry.close();
    snapshot.receipts = {};
    for (let i = 0; i < 128; i++) {
      const id = `finished-${i}`;
      snapshot.receipts[id] = { ...receipt, launchId: id, state: "completed", accountId: "previous", hostSetupStartedAt: new Date(start).toISOString() };
    }
    writeFileSync(file, JSON.stringify(snapshot));
    registry = open();
    for (const [engine, accountId, error] of [
      ["claude", "first", "Claude stream hosting requires a claude.ai subscription login"],
      ["codex", "second", "Codex app-server requires a ChatGPT subscription login"],
      ["codex", "third", "Connection timed out"],
    ] as const) {
      const { receipt: begun } = beginLegacySpawnFixture(registry, { engine, accountId, cwd: "/repo", transport: "structured" });
      registry.beginStructuredHostSetup(begun.launchId, begun.admissionOwner!, start + minute);
      registry.failSpawn(begun.launchId, error);
    }
    registry.recordQuotaObservation(quota);
    registry.close();
    registry = open();
    const snapshotRead = spyOn(registry, "readOnlySnapshot");
    for (let i = 0; i < 2; i++) {
      registry.recordQuotaObservation({ ...quota, observedAt: new Date(start + i * minute).toISOString() });
      snapshotRead.mockClear();
      const { starts, quotas } = await registry.incidentAccountReadings();
      expect(starts.map(row => [row.accountId, row.failed]).sort()).toEqual([["first", true], ["previous", false], ["second", true]]);
      expect(quotas).toHaveLength(1);
      expect(snapshotRead).not.toHaveBeenCalled();
    }
  } finally { registry.close(); rmSync(root, { recursive: true, force: true }); }
});

test("repaired or retired accounts and old failed starts supply no opening evidence", () => {
  const failure = { subject: "private-account", engine: "codex", accountId: "private-account", at: start, failed: true };
  const now = start + 10 * minute;
  expect(detectHostAuth(failure, now)?.text).toContain("sign in");
  expect(detectHostAuth(failure, now, start + minute)?.text).toBeNull();
  expect(detectHostAuth(failure, now, undefined, false)?.text).toBeNull();
  expect(detectHostAuth(failure, start + 24 * 60 * minute)).toBeNull();
});

test("incident detail, wake and investigation specification omit private lookup subjects", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "legatus-text-"));
  const file = path.join(root, "state.sqlite");
  const accountId = "identifying-label", project = "dir-private-project";
  try {
    for (const minutes of [0, 5, 10]) {
      const at = start + minutes * minute;
      await recordIncidentObservations([
        detectQuota({ ...quota, accountId }, at),
        detectHostAuth({ subject: accountId, accountId, engine: "codex", failed: true, at: start }, at),
        detectSeat(project, seat, at),
      ], () => true, file);
    }
    using db = new Database(file, { readonly: true });
    const texts = db.query<{ text: string }, []>(`SELECT detail AS text FROM legatus_incidents
      UNION ALL SELECT opening_detail FROM legatus_incidents UNION ALL SELECT text FROM seat_agenda WHERE pending=1`).all();
    expect(texts).toHaveLength(9);
    for (const { text } of texts) {
      expect(text.length).toBeGreaterThan(0);
      expect(text).not.toContain(accountId);
      expect(text).not.toContain(project);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test.each(["cache", "unavailable"] as const)("quota recovery withdraws the wake after a %s poll replaces the exhausted row", async source => {
  const root = mkdtempSync(path.join(os.tmpdir(), "legatus-reset-"));
  const file = path.join(root, "state.sqlite");
  const record = (row: DurableQuotaObservation, at: number) => recordIncidentObservations([detectQuota(row, at)], () => true, file);
  const spent = { ...quota, engine: "antigravity" as const, limitReached: true };
  try {
    await record(spent, start + 5 * minute);
    expect(visibleLegatusIncident(file)).toBeTruthy();
    const poll = { ...spent, provenance: { ...spent.provenance, source, reason: source === "cache" ? "probe failed" : "antigravity quota reset window elapsed" },
      ...(source === "unavailable" ? { limits: null, limitReached: false } : {}) };
    if (source === "cache") {
      await record(poll, start + 80 * minute);
      expect(visibleLegatusIncident(file)).toBeTruthy();
    }
    await record(poll, start + 90 * minute);
    expect(visibleLegatusIncident(file)).toBeNull();
    using db = new Database(file, { readonly: true });
    expect(db.query("SELECT pending FROM seat_agenda").all()).toEqual([{ pending: 0 }]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Codex capacity includes paid credits only with spending enabled", () => {
  const row = { ...quota, accountId: "default", limits: { ...quota.limits!, credits: { hasCredits: true, unlimited: false, balance: "4" } } };
  setCodexAccountSpendCredits("default", false);
  try {
    expect(detectQuota(row, start)?.text).toContain("100%");
    setCodexAccountSpendCredits("default", true);
    expect(detectQuota(row, start)?.text).toBeNull();
  } finally { setCodexAccountSpendCredits("default", false); }
});

test("a disk episode retains its lane through the recovery margin and clears when the device leaves", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "legatus-volume-"));
  const file = path.join(root, "state.sqlite");
  try {
    const threshold = diskWarningBytes();
    async function report(mins: number, episode: string | null, volumes: DiskPressure["volumes"]) {
      const at = start + mins * minute;
      const signals = diskReportObservations({ at: new Date(at).toISOString(), episode, volumes,
        consumers: [], criticalBytes: 0, warningBytes: threshold }, at, () => activeIncidentVolumes(file));
      await recordIncidentObservations(signals, () => true, file);
    }
    const volume = { volume: "fixture-device", level: "warning" as const, roles: ["state"], freeBytes: threshold - 1 };
    await report(0, "episode", [volume]);
    await report(5, "episode", [volume]);
    const opened = visibleLegatusIncident(file)!;
    await recordIncidentLane(opened, "fixture-lane", 0, file);
    await report(6, "episode", [{ ...volume, level: "ok", freeBytes: threshold + 1 }]);
    await report(10, "episode", [volume]);
    await report(15, "episode", [volume]);
    await report(20, null, [{ roles: ["state"], level: "unknown", freeBytes: null }]);
    expect(visibleLegatusIncident(file)).toMatchObject({ lane: "fixture-lane", episode: 1 });
    await report(25, null, [{ ...volume, volume: "replacement", freeBytes: 2 * threshold, level: "ok" }]);
    expect(visibleLegatusIncident(file)).toBeNull();
    expect(activeIncidentVolumes(file)).toEqual([]);
    using db = new Database(file, { readonly: true });
    expect(db.query("SELECT pending FROM seat_agenda").all()).toEqual([{ pending: 0 }]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("heap growth survives collection and ends after stabilization or a large drop", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "legatus-heap-"));
  const file = path.join(root, "state.sqlite");
  const sizes = [100, 150, 200, 250, 245, 295, 345, 395, 398, 392, 396];
  const rows = sizes.map((size, i) => ({ at: start + i * 10 * minute, uptimeSeconds: 2400 + 600 * i, pid: 1, heapSize: size * 1024 ** 2 }));
  try {
    for (const [i, row] of rows.entries()) {
      await recordIncidentObservations([detectHeap(rows.slice(0, i + 1), row.at)], () => true, file);
      if (i === 3) await recordIncidentLane(visibleLegatusIncident(file)!, "heap-lane", 0, file);
      if (i >= 3 && i < 10) expect(visibleLegatusIncident(file)).toMatchObject({ episode: 1, lane: "heap-lane" });
    }
    expect(visibleLegatusIncident(file)).toBeNull();
    const drop = { ...rows[4]!, heapSize: 110 * 1024 ** 2 };
    expect(detectHeap([...rows.slice(0, 4), drop], drop.at)?.text).toBeNull();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("measured loop blocks account for late samples and an unexplained gap interrupts continuity", () => {
  const rows = Array.from({ length: 6 }, (_, i) => ({ utcMs: start + 45_000 * i, gaps: { maxMs: 45_000 } }));
  const last = rows.at(-1)!;
  expect(detectLoop(rows, last.utcMs)?.text).toContain("minutes");
  expect(detectLoop([...rows.slice(0, 3), ...rows.slice(3).map(row => ({ ...row, utcMs: row.utcMs + 5 * minute }))],
    last.utcMs + 5 * minute)).toBeNull();
});

test("verified checking clears a seat stall and an unverified check remains inconclusive", () => {
  const activity = { ...seat.activity!, activity: { state: "checking" as const, check: "fixture", idleForMs: null } };
  expect(detectSeat("fixture", { ...seat, activity }, start)?.text).toBeNull();
  expect(detectSeat("fixture", { ...seat, activity: { ...activity, verified: false } }, start)).toBeNull();
});
