import { describe, expect, test } from "bun:test";

import { laneRouteKey } from "@/lib/attention/routeTypes";
import type { Pipeline } from "@/lib/pipelines/types";
import type { FileEntry } from "@/lib/types";

import type { MobileAttentionEntry } from "../attention/attentionQueue";
import type { ProjectSummary } from "../projectModel";
import { workingAgentCounts } from "../workingAgents";
import { fleetOf, fleetTone, readFleet, type Fleet } from "./fleet";
import { sidebarOrder } from "./projectOrder";

const NOW = 1_800_000_000;
const file = (project: string, over: Partial<FileEntry> = {}) => ({
  root: "claude-projects", engine: "claude", kind: "session", fmt: "claude", parent: null, mtime: NOW - 10, size: 1, proc: null, pid: null, model: null,
  waitingInput: null, activity: "idle", pendingQuestion: null, project, path: `/sessions/${project}-${over.name ?? "a"}.jsonl`, name: "a.jsonl", title: project, ...over,
}) as unknown as FileEntry;

const iso = (minutesAgo: number) => new Date((NOW - minutesAgo * 60) * 1000).toISOString();
const lane = (id: string, extra: Partial<Pipeline> = {}): Pipeline => ({
  id, task: `Lane ${id}`, taskIds: [], project: "atlas", state: "needs_decision", createdAt: iso(120), closedAt: null, stateDetail: null,
  stages: [{ id: "build", kind: "run", next: null, onFail: null }], cursor: { stageId: "build" }, srcConversationId: null,
  runs: [{ stageId: "build", attempts: [{ n: 1, state: "failed", startedAt: iso(40), completedAt: iso(30), error: "exit 1" }] }],
  ...extra,
}) as unknown as Pipeline;
const routed = (pipeline: Pipeline, owner: "seat" | "system"): Pipeline => ({ ...pipeline, attentionRoute: { key: laneRouteKey(pipeline, "lane-decision"), owner, ...(owner === "seat" ? { seat: "conversation_seat" } : {}) } });

describe("one count", () => {
  test("a project's working agents are the board's own, and the total is their sum", () => {
    const files = [file("atlas", { activity: "live", proc: "running", name: "a" }), file("atlas", { activity: "live", proc: "running", name: "b" }), file("orchard")];
    const fleet = readFleet(files, NOW, []);
    const board = workingAgentCounts(files, NOW);
    expect(fleetOf(fleet, "atlas").working).toBe(board.get("atlas") ?? 0);
    expect(fleetOf(fleet, "atlas").working).toBe(2);
    expect(fleet.working).toBe([...board.values()].reduce((sum, count) => sum + count, 0));
    expect(fleetOf(fleet, "orchard")).toEqual({ forms: 0, working: 0, stopped: 0 });
  });

  test("a form counts as a form and a stopped conversation as stopped, in the project and in the total", () => {
    const waits = [
      { kind: "conversation", item: { project: "atlas", file: file("atlas"), since: NOW - 60 } },
      { kind: "prototype", id: "p", notice: { id: "p", project: "orchard" } },
      { kind: "prototype", id: "sent", notice: { id: "sent", project: "orchard", undelivered: true } },
    ] as unknown as MobileAttentionEntry[];
    const fleet = readFleet([], NOW, waits);
    expect(fleetOf(fleet, "atlas")).toEqual({ forms: 0, working: 0, stopped: 1 });
    expect(fleetOf(fleet, "orchard")).toEqual({ forms: 1, working: 0, stopped: 0 });
    expect([fleet.forms, fleet.stopped]).toEqual([1, 1]);
    expect([...fleet.formsByProject]).toEqual([["orchard", 1]]);
  });

  test("a stop is one per task, whoever has it, and what was cleared or retries by itself is none", () => {
    const cleared = { ...lane("cleared"), dismissedAt: iso(1) } as Pipeline;
    const fleet = readFleet([], NOW, [], [
      routed(lane("held", { taskIds: ["t1"] }), "seat"), lane("held-too", { taskIds: ["t1"] }), lane("free"),
      routed(lane("retries"), "system"), cleared, lane("closing"), lane("runs", { state: "running" }),
    ], ["closing"]);
    expect(fleet.stops.map(({ id, holder }) => [id, holder]).sort()).toEqual([["lane:free", "nobody"], ["task:t1", "seat"]]);
    expect(fleetOf(fleet, "atlas").stopped).toBe(2);
    expect(fleet.stopped).toBe(2);
  });

  test("a stage's own conversation and its stopped lane are one stop", () => {
    const stage = file("atlas", { path: "/sessions/stage.jsonl", conversationId: "conversation_stage" });
    const waits = [{ kind: "conversation", item: { project: "atlas", file: stage, since: NOW - 60 } }] as unknown as MobileAttentionEntry[];
    const stopped = lane("free");
    stopped.runs[0]!.attempts[0]!.conversationId = "conversation_stage";
    expect(readFleet([stage], NOW, waits, [stopped]).stops.map(({ id }) => id)).toEqual(["lane:free"]);
  });

  test("a question outranks live work, live work a stop", () => {
    expect(fleetTone({ forms: 1, working: 3, stopped: 2 })).toBe("form");
    expect(fleetTone({ forms: 0, working: 3, stopped: 2 })).toBe("live");
    expect(fleetTone({ forms: 0, working: 0, stopped: 2 })).toBe("stopped");
    expect(fleetTone({ forms: 0, working: 0, stopped: 0 })).toBe("quiet");
  });
});

test("projects with a question first, then the pinned, then the rest by their latest work", () => {
  const row = (project: string, smt: number) => ({ project, displayName: project, smt }) as ProjectSummary;
  const asks = new Map([["old-asks", { forms: 1, working: 0, stopped: 0 }], ["new-asks", { forms: 2, working: 0, stopped: 0 }]]);
  const fleet = { forms: 3, working: 0, stopped: 0, byProject: asks, formsByProject: new Map(), workingByProject: new Map(), startedByProject: new Map(), stops: [] } as Fleet;
  const rows = [row("rest-old", 1_000), row("pin-b", 2_000), row("old-asks", 500), row("rest-new", 90_000), row("new-asks", 80_000), row("pin-a", 70_000)];
  const { first, rest } = sidebarOrder(rows, new Set(["pin-a", "pin-b", "old-asks"]), fleet);
  expect(first.map(({ project }) => project)).toEqual(["new-asks", "old-asks", "pin-a", "pin-b"]);
  expect(rest.map(({ project }) => project)).toEqual(["rest-new", "rest-old"]);
});

test("the latest work is the newest running turn, whatever was written last, and then the last activity", () => {
  const turn = (minutes: number) => ({ activity: "live", proc: "running", lastTurn: { startedAt: (NOW - minutes * 60) * 1000, endedAt: null } }) as Partial<FileEntry>;
  /* Quarry's agent wrote a moment ago; Kestrel's newest turn started later. */
  const files = [file("bramble", { ...turn(7), mtime: NOW - 1 }), file("kestrel", { ...turn(18), name: "old" }), file("kestrel", { ...turn(3), name: "new", mtime: NOW - 40 }), file("quarry", { ...turn(6), mtime: NOW - 1 }), file("atlas")];
  const smt = new Map([["atlas", NOW - 2], ["dune", NOW - 200], ["birch", NOW - 100]]);
  const rows = ["dune", "bramble", "atlas", "birch", "kestrel", "quarry"].map((project) => ({ project, displayName: project, smt: smt.get(project) ?? NOW }) as ProjectSummary);
  const order = (now: number, read = files) => sidebarOrder(rows, new Set(), readFleet(read, now, [])).rest.map(({ project }) => project);
  /* Birch and Dune, under two minutes apart, stand by time and never by name. */
  expect(order(NOW)).toEqual(["kestrel", "quarry", "bramble", "atlas", "birch", "dune"]);
  /* A poll later every agent has written again: no row moves. */
  expect(order(NOW + 30, files.map((entry, at) => ({ ...entry, mtime: NOW + 30 - at })))).toEqual(["kestrel", "quarry", "bramble", "atlas", "birch", "dune"]);
});
