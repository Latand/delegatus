import { expect, test } from "bun:test";

import type { LinkedContext } from "@/lib/links/linked";

import { defaultSeatTickSettings, type SeatTickSettings } from "@/lib/monitor/seatTickSettings";
import { emptySeatTickState } from "@/lib/monitor/types";
import { taskRevision, type TaskWithRevision } from "@/lib/tasks/revision";
import type { BoardTask } from "@/lib/tasks/types";

import { legatusScreenRead, seatTickSummaries, type LegatusScreenSources } from "./legatusScreen";
import type { OrchestratorSeat } from "./seatRecords";

/*
 * The Legatus screen's read (docs/design/legatus/build-plan.md, slice 4): the
 * Legatus seat, one card per orchestrator seat here and on linked machines,
 * filtered by the caller's workspace reach. Sources are injected, so the test
 * names every seat and every peer row it reads.
 */

const LEGATUS = "legatus:install-1";
const seat = (project: string, over: Partial<OrchestratorSeat> = {}): OrchestratorSeat => ({
  project, seatEpoch: 1, conversationId: `conversation_${project}`, path: `/sessions/${project}.jsonl`, engine: "codex", model: "gpt-6.2-sol",
  designatedAt: "2026-12-01T10:00:00.000Z", ...over,
}) as OrchestratorSeat;
const context: LinkedContext = {
  self: { id: "install-1", prefix: "i1" },
  all: new Set(["repo-shared", "repo-private"]),
  links: [],
  labels: new Map(),
};
const peerRow = (project: string, install: string, peer: string, over: Record<string, unknown> = {}) => ({
  k: `peer-${project}`, p: project, t: "orchestrator", e: "claude", m: "opus", st: "working" as const, seat: 1 as const, at: 1,
  peer, install, stale: false, asOf: 1, ...over,
});

function sources(over: Partial<LegatusScreenSources> = {}): LegatusScreenSources {
  return {
    tasks: () => [],
    legatusProject: () => LEGATUS,
    seatFor: (project) => ({ active: project === LEGATUS ? seat(LEGATUS, { engine: "codex" }) : null, pending: null }),
    seats: () => [seat(LEGATUS), seat("repo-ledger"), seat("repo-private")],
    linked: () => context,
    remoteSeats: (project) => project === "repo-shared"
      ? [peerRow("repo-shared", "install-pc", "PC"), peerRow("repo-shared", "install-staging", "staging", { st: "waiting", stale: true })]
      : [peerRow("repo-private", "install-pc", "PC")],
    peerUrls: () => new Map([["install-pc", "https://pc.example.test/"]]),
    capacityGauge: () => null,
    machineWorkers: () => ({ running: 14, limit: 30 }),
    ticks: () => () => null,
    ...over,
  };
}

test("the owner reads the Legatus seat and every orchestrator here and on linked machines, Legatus's own seat excluded", () => {
  const read = legatusScreenRead(() => true, true, sources());
  expect(read.project).toBe(LEGATUS);
  expect(read.seat).toMatchObject({ conversationId: `conversation_${LEGATUS}`, engine: "codex" });
  expect(read.pending).toBe(false);
  expect(read.owner).toBe(true);
  expect(read.workers).toEqual({ running: 14, limit: 30 });
  expect(read.orchestrators.map((card) => [card.project, card.remote, card.machine])).toEqual([
    ["repo-ledger", false, null],
    ["repo-private", false, null],
    ["repo-private", true, "PC"],
    ["repo-shared", true, "PC"],
    ["repo-shared", true, "staging"],
  ]);
  /* A remote card carries its machine's address when this machine dials it, and its state as published. */
  const staging = read.orchestrators.find((card) => card.machine === "staging")!;
  expect(staging).toMatchObject({ state: "waiting", stale: true, url: null, conversationId: null });
  expect(read.orchestrators.find((card) => card.machine === "PC" && card.project === "repo-shared")!.url).toBe("https://pc.example.test/");
});

test("only the owner's screen loads service tasks and rotation keeps the same project list", () => {
  const keys: string[] = [];
  const tasks: LegatusScreenSources["tasks"] = project => {
    keys.push(project);
    return [{ id: "local-task", project, text: "Review work", status: "inbox", placement: "unplaced",
      assignments: [], createdAt: "2026-12-01T10:00:00Z", updatedAt: "2026-12-01T10:00:00Z" }];
  };
  for (const seatEpoch of [1, 2]) {
    const source = sources({ tasks, seatFor: project => ({ active: seat(project, { seatEpoch }), pending: null }) });
    expect(legatusScreenRead(() => true, true, source, true).tasks).toMatchObject([{ id: "local-task", project: LEGATUS }]);
    expect(legatusScreenRead(() => true, false, source).tasks).toEqual([]);
    expect(legatusScreenRead(() => true, true, source, false).tasks).toEqual([]);
  }
  expect(keys).toEqual([LEGATUS, LEGATUS]);
});

test("the owner's task summaries carry the ordinary update token for stamped and legacy tasks", () => {
  const legacy: BoardTask = {
    id: "legacy", project: LEGATUS, text: "Review work", details: "Full task details",
    status: "inbox", placement: "unplaced", assignments: [],
    createdAt: "2026-12-01T10:00:00Z", updatedAt: "2026-12-01T10:00:00Z",
  };
  const stamped: TaskWithRevision = {
    ...legacy, id: "stamped", revision: ["task-v1:00000000", "0000", "4000", "8000", "000000000001"].join("-"),
  };
  const read = legatusScreenRead(() => true, true, sources({ tasks: () => [legacy, stamped] }), true);
  expect(read.tasks?.map(task => [task.id, task.revision])).toEqual([
    [legacy.id, taskRevision(legacy)], [stamped.id, stamped.revision],
  ]);
});

test("a member reads only the projects in reach, local and remote, without the peers' addresses or the Legatus seat", () => {
  const reach = (project: string) => project === "repo-shared" || project === "repo-ledger";
  const read = legatusScreenRead(reach, false, sources());
  expect(read.orchestrators.map((card) => `${card.project}@${card.machine ?? "here"}`)).toEqual(["repo-ledger@here", "repo-shared@PC", "repo-shared@staging"]);
  expect(read.orchestrators.every((card) => !("url" in card))).toBe(true);
  /* The machine's worker count is the owner's. */
  expect(read.workers).toBeNull();
  /* The service project is not in the member's reach, and the read says the caller is no owner,
     so the screen names the owner instead of claiming Legatus is stopped. */
  expect(read.seat).toBeNull();
  expect(read.pending).toBe(false);
  expect(read.owner).toBe(false);
});

test("not started: no seat, no designation under way; a pending designation reads as starting", () => {
  const none = legatusScreenRead(() => true, true, sources({ seatFor: () => ({ active: null, pending: null }) }));
  expect(none).toMatchObject({ project: LEGATUS, seat: null, pending: false });
  const starting = legatusScreenRead(() => true, true, sources({ seatFor: () => ({ active: null, pending: seat(LEGATUS) }) }));
  expect(starting).toMatchObject({ seat: null, pending: true });
  /* A worker count that cannot be read leaves the fact out; the screen still answers. */
  expect(legatusScreenRead(() => true, true, sources({ machineWorkers: () => { throw new Error("registry busy"); } })).workers).toBeNull();
});

test("an installation with no identity yet has no Legatus project, and still lists its orchestrators", () => {
  const read = legatusScreenRead(() => true, true, sources({ legatusProject: () => null, seats: () => [seat("repo-ledger")], linked: () => ({ ...context, all: new Set() }) }));
  expect(read).toMatchObject({ project: null, seat: null, pending: false });
  expect(read.orchestrators.map((card) => card.project)).toEqual(["repo-ledger"]);
});

const NOW = Date.parse("2026-12-02T08:00:00.000Z");
const MINUTE = 60_000;
const settings = (project: string, over: Partial<SeatTickSettings>): SeatTickSettings => ({
  ...defaultSeatTickSettings(project), updatedAt: new Date(NOW - 5 * MINUTE).toISOString(), ...over,
});
const ports = { now: () => NOW, policy: () => null, readState: () => emptySeatTickState(), records: () => [] };

test("the settings file is read once per request, however many seats the screen lists, and each card carries its own summary", () => {
  let reads = 0;
  const file = {
    "repo-ledger": settings("repo-ledger", { wakeIntervalMinutes: 10 }),
    "repo-private": settings("repo-private", { enabled: false }),
  };
  const summaries = seatTickSummaries(() => { reads += 1; return file; }, ports);
  const read = legatusScreenRead(() => true, true, sources({ ticks: () => summaries, seats: () => [seat("repo-ledger"), seat("repo-private"), seat("repo-new")] }));
  const local = read.orchestrators.filter((card) => !card.remote);
  expect(reads).toBe(1);
  expect(local.map((card) => [card.project, card.tick?.view, card.tick?.effective.enabled, card.tick?.effective.wakeIntervalMinutes]))
    .toEqual([["repo-ledger", "summary", true, 10], ["repo-private", "summary", false, 60], ["repo-new", "summary", true, 60]]);
  /* A remote seat carries no tick, only the activity time its machine published. */
  const remote = read.orchestrators.filter((card) => card.remote);
  expect(remote.every((card) => card.tick === undefined && card.at === 1)).toBe(true);
});

test("only the owner's cards carry a tick: a member's read opens no tick source and holds none of its facts", () => {
  let opened = 0;
  const file = { "repo-ledger": settings("repo-ledger", { wakeIntervalMinutes: 10, reason: "owner's private note" }) };
  const ticks = () => { opened += 1; return seatTickSummaries(() => file, ports); };
  const reach = (project: string) => project === "repo-ledger" || project === "repo-shared";
  const member = legatusScreenRead(reach, false, sources({ ticks }));
  expect(member.orchestrators.map((card) => `${card.project}@${card.machine ?? "here"}`)).toEqual(["repo-ledger@here", "repo-shared@PC", "repo-shared@staging"]);
  expect(member.orchestrators.every((card) => !("tick" in card))).toBe(true);
  expect(JSON.stringify(member)).not.toContain("owner's private note");
  expect(opened).toBe(0);
  const owner = legatusScreenRead(reach, true, sources({ ticks }));
  expect(owner.orchestrators.find((card) => card.project === "repo-ledger" && !card.remote)?.tick?.settings.reason).toBe("owner's private note");
  expect(opened).toBe(1);
});

test("no local seat, no read: a screen of remote cards never opens the settings", () => {
  let opened = 0;
  legatusScreenRead(() => true, true, sources({ seats: () => [], ticks: () => { opened += 1; return () => null; } }));
  expect(opened).toBe(0);
});

test("a tick the seat itself would read as lapsed or default shows its effective interval, the one the control shows", () => {
  const file = {
    /* A five-minute setting whose expiry has passed is the default again: on, at the default interval. */
    "repo-lapsed": settings("repo-lapsed", { wakeIntervalMinutes: 5, until: new Date(NOW - MINUTE).toISOString() }),
    "repo-quiet": settings("repo-quiet", { wakeIntervalMinutes: 5, until: new Date(NOW + 30 * MINUTE).toISOString() }),
  };
  const summaries = seatTickSummaries(() => file, ports);
  expect(summaries("repo-lapsed")?.effective).toMatchObject({ enabled: true, wakeIntervalMinutes: 60, lapsed: true });
  expect(summaries("repo-quiet")?.effective).toMatchObject({ enabled: true, wakeIntervalMinutes: 5, lapsed: false });
  /* A seat nobody configured is on at the default. */
  expect(summaries("repo-never")?.effective).toMatchObject({ enabled: true, wakeIntervalMinutes: 60, isDefault: true });
});

test("an unreadable settings store leaves the cards without a tick and the screen still answers", () => {
  const summaries = seatTickSummaries(() => { throw new Error("store busy"); }, ports);
  const read = legatusScreenRead(() => true, true, sources({ ticks: () => summaries }));
  expect(read.orchestrators.filter((card) => !card.remote).every((card) => card.tick === undefined)).toBe(true);
});

test("the owner sees the last capacity sample and a member never opens the machine gauge", () => {
  const gauge = { at: NOW, targetPercent: { min: 75, max: 80 }, cpuPercent: 79, memoryPercent: 75, availableBytes: 4 * 1024 ** 3,
    swapPercent: 5, userPercent: 10, psi: 30, temperatureC: 70, decision: "hold" as const,
    reason: "In target band", criticalSince: null, limitHold: null };
  let reads = 0;
  const local = sources({ capacityGauge: () => { reads++; return gauge; } });
  expect(legatusScreenRead(() => true, false, local).capacity).toBeNull();
  expect(reads).toBe(0);
  expect(legatusScreenRead(() => true, true, local).capacity).toEqual(gauge);
  expect(reads).toBe(1);
});

test("Legatus's own recovery alarm rides the owner's read for that very seat, and a member's read carries none", () => {
  const alarm = {
    kind: "replacement-failed" as const, role: "legatus" as const, projectName: "", conversationId: `conversation_${LEGATUS}`, seatEpoch: 1,
    since: "2026-12-05T09:23:00.000Z", lastUnresponsiveAt: null, recovered: false, unconfirmed: null, waiting: 2, nextAttemptAt: null,
  };
  const asked: Array<[string, string | null]> = [];
  const withAlarm = sources({ recoveryAlarm: (project, held) => { asked.push([project, held.conversationId]); return alarm; } });
  expect(legatusScreenRead(() => true, true, withAlarm).recoveryAlarm).toEqual(alarm);
  expect(asked).toEqual([[LEGATUS, `conversation_${LEGATUS}`]]);
  /* A member never sees Legatus's seat, so the alarm's source is not even read for them. */
  expect("recoveryAlarm" in legatusScreenRead(() => true, false, withAlarm)).toBe(false);
  expect(asked).toHaveLength(1);
  /* No seat, no alarm; an unreadable alarm leaves the read answering without one. */
  expect("recoveryAlarm" in legatusScreenRead(() => true, true, sources({ ...withAlarm, seatFor: () => ({ active: null, pending: null }) }))).toBe(false);
  expect(legatusScreenRead(() => true, true, sources({ recoveryAlarm: () => { throw new Error("tick state unreadable"); } })).recoveryAlarm).toBeNull();
});
