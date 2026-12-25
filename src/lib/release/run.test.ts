import fs from "node:fs";
import { execFileSync, execFile } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { ready } from "./policy.fixture";
import { productionReleaseController, releaseRequestDigest, ReleaseValidationRefusal, type ReleasePorts } from "./run";
import { releaseStages } from "./stages";
import type { AutoMergePorts } from "@/lib/forge/autoMerge";
import type { CreatePipelineRequest } from "@/lib/pipelines/types";
import { seedForgeCommitAccount } from "@/test-helpers/forgeCommitAccount";
import { readReleaseProject, mutateReleaseProject } from "./store";
import { defaultSeatTickSettings, effectiveSeatTickSettings } from "@/lib/monitor/seatTickSettings";
import type { SeatTickCheckInput } from "@/lib/monitor/types";

let directory: string; const originalState = process.env.LLV_STATE_DIR;
beforeEach(() => { directory = fs.mkdtempSync(path.join(os.tmpdir(), "release-run-test-")); process.env.LLV_STATE_DIR = directory; });
afterEach(() => { process.env.LLV_STATE_DIR = originalState; fs.rmSync(directory, { recursive: true, force: true }); });

test("two ticks and a restart replay one durable task and pipeline payload", async () => {
  const project = "restart-release";
  const input = { project, seat: { conversationId: "seat", seatEpoch: 1 }, settings: effectiveSeatTickSettings(defaultSeatTickSettings(project), 0, 60_000) } as SeatTickCheckInput;
  let admissions = 0; let failReceipt = true;
  const keys = new Set<string>();
  const ports: ReleasePorts = { taskDone: () => false, supersedingTag: async () => null, now: () => ready().now, settings: () => ({ enabled: true, askBeforePublish: true, minChanges: 30, minGapHours: 12, updatedAt: "2026-10-12T00:00:00Z", setBy: { kind: "gateway", project, conversationId: null, seatEpoch: null }, why: null }),
    observe: async () => ({ policy: ready(), repoDir: "/synthetic/repo", src: "seat-path" }),
    task: () => "release-task", pipeline: () => null,
    create: async (request, key) => { keys.add(key); admissions++; expect(request.baseRef).toBe("one"); expect(request.finishesTask).toBe(false); if (failReceipt) { failReceipt = false; throw new Error("lost receipt"); } return "release-lane"; } };
  const controller = productionReleaseController(ports);
  await expect(controller.launchIfDue(input)).rejects.toThrow("lost receipt");
  expect(readReleaseProject(project).live?.request).toBeDefined();
  await productionReleaseController(ports).reconcile(project);
  await Promise.all([controller.launchIfDue(input), productionReleaseController(ports).launchIfDue(input)]);
  expect(keys.size).toBe(1); expect(admissions).toBe(2);
  expect(readReleaseProject(project).live?.pipelineId).toBe("release-lane");
});

test("recovery holds a frozen cut that a later rollback removed from the six-hour chain", async () => {
  const project = "stale-release-cut";
  mutateReleaseProject(project, row => ({ ...row, live: {
    key: "saved-release", cut: "revision-a", lastTag: "v1.0.0", trigger: "requested", startedAt: 14,
    taskId: "task", pipelineId: null, request: { baseRef: "revision-a" } as never,
  } }));
  let creates = 0;
  const policy = { ...ready(), now: 24 * 3_600_000,
    deployments: [{ revision: "revision-c", at: 23 * 3_600_000 }, { revision: "revision-b", at: 16 * 3_600_000 }],
    isAncestor: (a: string, b: string) => a === b || a === "revision-b" && b === "revision-c" };
  const ports: ReleasePorts = { taskDone: () => false, supersedingTag: async () => null, settings: () => ({ enabled: true, askBeforePublish: true, minChanges: 30, minGapHours: 12,
    updatedAt: "2026-10-12T00:00:00Z", setBy: { kind: "gateway", project, conversationId: null, seatEpoch: null }, why: null }),
    now: () => policy.now, observe: async (_project, frozenCut) => { expect(frozenCut).toBe("revision-a"); return { policy, repoDir: "repo", src: "seat" }; },
    task: () => { creates++; return "task"; }, create: async () => { creates++; return "lane"; }, pipeline: () => null };
  await productionReleaseController(ports).reconcile(project);
  expect(creates).toBe(0);
  expect(readReleaseProject(project).live?.pipelineId).toBeNull();
});

test("an inapplicable observation retires its stale blocker and preserves the queued request", async () => {
  const project = "inapplicable-release";
  const actor = { kind: "gateway" as const, project, conversationId: null, seatEpoch: null };
  const request = { at: "2026-10-12T00:00:00Z", by: actor, why: "queued" };
  mutateReleaseProject(project, row => ({ ...row, request, blocked: { kind: 4, since: 1, episode: "stale-blocker" } }));
  let observations = 0;
  const ports: ReleasePorts = {
    now: () => 2, settings: () => ({ enabled: true, askBeforePublish: true, minChanges: 30, minGapHours: 12,
      updatedAt: "2026-10-12T00:00:00Z", setBy: actor, why: null }),
    observe: async () => { observations++; return null; }, taskDone: () => false, supersedingTag: async () => null,
    task: () => "unused", create: async () => "unused", pipeline: () => null,
  };
  const input = { project, seat: { conversationId: "seat", seatEpoch: 1 },
    settings: effectiveSeatTickSettings(defaultSeatTickSettings(project), 0, 60_000) } as SeatTickCheckInput;
  expect(await productionReleaseController(ports).launchIfDue(input)).toContain("not applicable");
  expect(observations).toBe(1);
  expect(readReleaseProject(project)).toMatchObject({ request, blocked: null });
});

test("publish settlement occurs once, retaining parked lanes until publication completes", async () => {
  const project = "settled-release";
  mutateReleaseProject(project, row => ({ ...row, live: { key: "release-key", phase: "publish", releasePipelineId: "preparation", cut: "one", lastTag: "v1.0.0", trigger: "amount", startedAt: 0, taskId: "task", pipelineId: "lane", request: {} as never } }));
  let state = "parked";
  const ports: ReleasePorts = { taskDone: () => false, supersedingTag: async () => null, settings: () => null, observe: async () => { throw new Error("unexpected observation"); }, task: () => { throw new Error("unexpected task"); }, create: async () => { throw new Error("unexpected creation"); }, now: () => 1, pipeline: () => ({ state, merged: false, declined: false }) };
  const c = productionReleaseController(ports);
  await c.reconcile(project); expect(readReleaseProject(project).live).not.toBeNull();
  state = "completed";
  await c.reconcile(project); await c.reconcile(project);
  expect(readReleaseProject(project).history.length).toBe(1);
  expect(readReleaseProject(project).history[0].outcome).toBe("published");
});

test("recovery of a requested release pauses repository checks while releases are off", async () => {
  const h = publishFixture();
  h.setting.enabled = false;
  mutateReleaseProject(h.project, row => ({ ...row, live: { ...row.live!, trigger: "requested", taskId: null } }));
  h.ports.observe = async () => { throw new Error("release observation ran while disabled"); };
  h.ports.supersedingTag = async () => { throw new Error("tag check ran while disabled"); };
  const controller = productionReleaseController(h.ports);
  expect(await controller.reconcile(h.project)).toBeNull();
  expect(readReleaseProject(h.project).live?.pipelineId).toBe("release");
  mutateReleaseProject(h.project, row => ({ ...row, live: { ...row.live!, pipelineId: null } }));
  expect(await controller.reconcile(h.project)).toBeNull();
  expect(h.requests).toEqual([]);
});

test("a hold set while admission observes safety prevents task and pipeline creation", async () => {
  const project = "late-hold";
  let releaseObservation!: () => void; let admitted!: () => void;
  const held = new Promise<void>(resolve => { releaseObservation = resolve; });
  const entered = new Promise<void>(resolve => { admitted = resolve; });
  let reads = 0; let creates = 0;
  const ports: ReleasePorts = { taskDone: () => false, supersedingTag: async () => null, now: () => ready().now,
    settings: () => ({ enabled: true, askBeforePublish: true, minChanges: 30, minGapHours: 12, updatedAt: "2026-10-12T00:00:00Z", setBy: { kind: "gateway", project, conversationId: null, seatEpoch: null }, why: null }),
    observe: async () => { if (++reads === 2) { admitted(); await held; } return { policy: ready(), repoDir: "/synthetic/repo", src: "seat-path" }; },
    task: () => { creates++; return "task"; }, create: async () => { creates++; return "lane"; }, pipeline: () => null };
  const launch = productionReleaseController(ports).launchIfDue({ project, seat: { conversationId: "seat", seatEpoch: 1 }, settings: effectiveSeatTickSettings(defaultSeatTickSettings(project), 0, 60_000) } as SeatTickCheckInput);
  await entered;
  mutateReleaseProject(project, row => ({ ...row, hold: { reason: "incident", at: "2026-10-12T00:00:00Z", by: { kind: "gateway", project, conversationId: null, seatEpoch: null } } }));
  releaseObservation(); await launch;
  expect(creates).toBe(0);
});

test("a request arriving after the launch claim survives its creation receipt", async () => {
  const project = "queued-request";
  let entered!: () => void; let finish!: () => void;
  const creating = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { finish = resolve; });
  const ports: ReleasePorts = { taskDone: () => false, supersedingTag: async () => null, now: () => ready().now,
    settings: () => ({ enabled: true, askBeforePublish: true, minChanges: 30, minGapHours: 12, updatedAt: "2026-10-12T00:00:00Z", setBy: { kind: "gateway", project, conversationId: null, seatEpoch: null }, why: null }),
    observe: async () => ({ policy: ready(), repoDir: "/synthetic/repo", src: "seat-path" }), task: () => "task", pipeline: () => null,
    create: async () => { entered(); await held; return "lane"; } };
  const launch = productionReleaseController(ports).launchIfDue({ project, seat: { conversationId: "seat", seatEpoch: 1 }, settings: effectiveSeatTickSettings(defaultSeatTickSettings(project), 0, 60_000) } as SeatTickCheckInput);
  await creating;
  mutateReleaseProject(project, row => ({ ...row, request: { at: "2026-10-12T01:00:00Z", why: "new urgent fix", by: { kind: "gateway", project, conversationId: null, seatEpoch: null } } }));
  finish(); await launch;
  expect(readReleaseProject(project).request?.why).toBe("new urgent fix");
});

function staleRunFixture() {
  const project = "automatic-release";
  const now = Date.parse("2026-10-22T23:30:00Z");
  const requestedAt = "2026-10-17T04:52:28.124Z";
  const actor = { kind: "gateway" as const, project: null, conversationId: null, seatEpoch: null };
  mutateReleaseProject(project, row => ({ ...row,
    request: { at: requestedAt, by: actor, why: "release requested" },
    live: { key: "old-release", cut: "old-cut", lastTag: "v1.13.0", trigger: "requested",
      startedAt: Date.parse("2026-10-17T05:14:25Z"), requestedAt, taskId: "finished-task", pipelineId: null,
      request: { baseRef: "old-cut" } as never },
    observation: { state: "due", blocker: null, reason: "requested", count: 56,
      cut: { revision: "old-cut", at: now - 7 * 24 * 3_600_000 }, at: now - 5 * 24 * 3_600_000,
      lastTag: "v1.13.0", nextEligibleAt: 0 },
  }));
  const policy = { ...ready(), now, mainVersion: "1.15.0",
    lastTag: { name: "v1.15.0", version: "1.15.0", at: Date.parse("2026-10-20T17:31:17Z") },
    deployments: [{ revision: "next-cut", at: now - 7 * 3_600_000 }] };
  let creates = 0;
  const ports: ReleasePorts = {
    now: () => now, settings: () => ({ enabled: true, askBeforePublish: true, minChanges: 30, minGapHours: 12,
      updatedAt: "2026-10-20T00:00:00Z", setBy: actor, why: null }),
    taskDone: (_project, id) => { expect(_project).toBe(project); return id === "finished-task"; },
    supersedingTag: async () => null,
    observe: async () => ({ policy, repoDir: "repo", src: "seat" }),
    task: (_project, run, adopted) => { expect(run.cut).toBe("next-cut"); expect(adopted).toBeUndefined(); return "next-task"; },
    create: async request => { creates++; expect(request.baseRef).toBe("next-cut");
      return "next-lane"; },
    pipeline: () => null,
  };
  const input = { project, seat: { conversationId: "seat", seatEpoch: 1 },
    settings: effectiveSeatTickSettings(defaultSeatTickSettings(project), now, 60_000) } as SeatTickCheckInput;
  return { project, now, ports, input, policy, creates: () => creates };
}

test("the copied stale shape settles a done task, consumes its request and releases the next amount run", async () => {
  const h = staleRunFixture();
  h.ports.lookup = () => null;
  await productionReleaseController(h.ports).reconcile(h.project);
  const settled = readReleaseProject(h.project);
  expect(settled.live).toBeNull();
  expect(settled.request).toBeNull();
  expect(settled.history).toHaveLength(1);
  expect(settled.history[0]).toMatchObject({ outcome: "completed", reason: "task-done", at: h.now });
  await productionReleaseController(h.ports).launchIfDue(h.input);
  expect(h.creates()).toBe(1);
  expect(readReleaseProject(h.project).live).toMatchObject({ cut: "next-cut", trigger: "amount", lastTag: "v1.15.0", pipelineId: "next-lane" });
  expect(readReleaseProject(h.project).observation).toMatchObject({ state: "due", reason: "amount", lastTag: "v1.15.0", count: 30 });
});

test.each(["running", "parked", "merging", "completed"])("a bound %s preparation only settles from publication after work ends", async state => {
  for (const signal of ["task-done", "covering-tag"] as const) {
    const h = staleRunFixture();
    mutateReleaseProject(h.project, row => ({ ...row, live: { ...row.live!, pipelineId: "active-lane" } }));
    h.ports.pipeline = id => {
      expect(id).toBe("active-lane");
      return { state: state === "merging" ? "completed" : state, mergeActive: state === "merging", merged: false, declined: false };
    };
    h.ports.taskDone = () => signal === "task-done";
    h.ports.supersedingTag = async () => signal === "covering-tag" ? "v1.15.0" : null;

    const result = await productionReleaseController(h.ports).reconcile(h.project);
    const saved = readReleaseProject(h.project);
    if (state === "completed" && signal === "covering-tag") {
      expect(result).toBe("release: superseded");
      expect(saved.live).toBeNull();
      expect(saved.history[0]).toMatchObject({ outcome: "superseded", reason: "published-tag: v1.15.0" });
    } else {
      expect(result).toBeNull();
      expect(saved.live).toMatchObject({ key: "old-release", cut: "old-cut", pipelineId: "active-lane" });
      expect(saved.history).toEqual([]);
    }
  }
});

test.each(["running", "parked", "completed", "unreadable"])("a lost creation receipt is recovered before %s lifecycle and stale signals", async state => {
  for (const signal of ["task-done", "covering-tag"] as const) {
    const h = staleRunFixture();
    h.ports.lookup = key => { expect(key).toBe("old-release"); return "existing-lane"; };
    h.ports.pipeline = id => {
      expect(id).toBe("existing-lane");
      return state === "unreadable" ? null : { state, merged: false, declined: false };
    };
    h.ports.taskDone = () => signal === "task-done";
    h.ports.supersedingTag = async () => signal === "covering-tag" ? "v1.15.0" : null;

    const result = await productionReleaseController(h.ports).reconcile(h.project);
    const saved = readReleaseProject(h.project);
    expect(saved.request).toBeNull();
    if (state === "completed" && signal === "covering-tag") {
      expect(result).toBe("release: superseded");
      expect(saved.live).toBeNull();
      expect(saved.history[0]).toMatchObject({ pipelineId: "existing-lane", outcome: "superseded" });
    } else {
      expect(result).toBe(state === "unreadable" ? "release: pipeline unreadable" : null);
      expect(saved.live).toMatchObject({ key: "old-release", cut: "old-cut", pipelineId: "existing-lane" });
      expect(saved.history).toEqual([]);
    }
  }
});

test("a completed preparation that resumes merging during the tag read keeps the release slot", async () => {
  const h = staleRunFixture();
  mutateReleaseProject(h.project, row => ({ ...row, live: { ...row.live!, pipelineId: "preparation" } }));
  let mergeActive = false;
  h.ports.pipeline = () => ({ state: "completed", mergeActive, merged: false, declined: false });
  h.ports.supersedingTag = async () => {
    mergeActive = true;
    return "v1.15.0";
  };
  expect(await productionReleaseController(h.ports).reconcile(h.project)).toBeNull();
  expect(mergeActive).toBe(true);
  expect(readReleaseProject(h.project).live?.pipelineId).toBe("preparation");
  expect(readReleaseProject(h.project).history).toEqual([]);
});

test("review: a recovered pipeline receipt with unreadable lifecycle retains its bound run", async () => {
  const h = staleRunFixture();
  mutateReleaseProject(h.project, row => ({ ...row, live: { ...row.live!, pipelineId: "recovered-lane" } }));
  h.ports.pipeline = () => null;
  h.ports.taskDone = () => true;
  h.ports.supersedingTag = async () => "v1.15.0";

  expect(await productionReleaseController(h.ports).reconcile(h.project)).toBe("release: pipeline unreadable");
  expect(readReleaseProject(h.project).live).toMatchObject({ key: "old-release", pipelineId: "recovered-lane" });
  expect(readReleaseProject(h.project).history).toEqual([]);
});

test("a published tag supersedes an unbound older cut", async () => {
  const h = staleRunFixture();
  h.ports.lookup = () => null;
  h.ports.taskDone = () => false;
  h.ports.supersedingTag = async (project, run) => { expect(project).toBe(h.project); expect(run.cut).toBe("old-cut"); return "v1.15.0"; };
  await productionReleaseController(h.ports).reconcile(h.project);
  expect(readReleaseProject(h.project).history[0]).toMatchObject({ outcome: "superseded", reason: "published-tag: v1.15.0" });
  expect(readReleaseProject(h.project).live).toBeNull();
  // Reopening the controller reads the durable settlement and can launch again.
  h.ports.supersedingTag = async () => null;
  await productionReleaseController(h.ports).launchIfDue(h.input);
  expect(h.creates()).toBe(1);
  expect(readReleaseProject(h.project).history).toHaveLength(1);
});


test.each(["hold", "soak", "gap", "changes", "disabled", "other-release"])("settling stale state keeps the %s gate", async gate => {
  const h = staleRunFixture();
  if (gate === "hold") mutateReleaseProject(h.project, row => ({ ...row, hold: { at: "2026-10-22T23:30:00Z", by: { kind: "gateway", project: null, conversationId: null, seatEpoch: null }, reason: "incident" } }));
  if (gate === "soak") h.policy.deployments[0].at = h.now - 3_600_000;
  if (gate === "gap") h.policy.lastTag.at = h.now - 3_600_000;
  if (gate === "changes") h.policy.changes.pop();
  if (gate === "disabled") h.ports.settings = () => null;
  if (gate === "other-release") h.policy.live = true;
  await productionReleaseController(h.ports).launchIfDue(h.input);
  expect(readReleaseProject(h.project).live).toBeNull();
  expect(readReleaseProject(h.project).history).toHaveLength(1);
  expect(h.creates()).toBe(0);
});

test("settlement preserves a newer explicit request", async () => {
  const h = staleRunFixture();
  mutateReleaseProject(h.project, row => ({ ...row, request: { ...row.request!, at: "2026-10-22T23:30:00Z" } }));
  await productionReleaseController(h.ports).reconcile(h.project);
  expect(readReleaseProject(h.project).request?.at).toBe("2026-10-22T23:30:00Z");
});

test("unreadable tag evidence retains the live record for retry", async () => {
  const h = staleRunFixture(); h.ports.taskDone = () => false;
  h.ports.supersedingTag = async () => { throw new Error("tags unavailable"); };
  await expect(productionReleaseController(h.ports).reconcile(h.project)).rejects.toThrow("tags unavailable");
  expect(readReleaseProject(h.project).live?.key).toBe("old-release");
  expect(readReleaseProject(h.project).history).toEqual([]);
  expect(h.creates()).toBe(0);
});

test("a replaced live claim is preserved across the asynchronous tag read", async () => {
  const h = staleRunFixture(); h.ports.taskDone = () => false;
  h.ports.supersedingTag = async () => {
    mutateReleaseProject(h.project, row => ({ ...row, live: { ...row.live!, key: "replacement", cut: "replacement-cut", pipelineId: "replacement-lane" } }));
    return "v1.15.0";
  };
  await productionReleaseController(h.ports).reconcile(h.project);
  expect(readReleaseProject(h.project).live?.key).toBe("replacement");
  expect(readReleaseProject(h.project).history).toEqual([]);
  expect(h.creates()).toBe(0);
});


test("a fresh process reads settlement and launches the next release from persisted state", async () => {
  const h = staleRunFixture();
  await productionReleaseController(h.ports).reconcile(h.project);
  const script = `
    const { productionReleaseController } = await import(${JSON.stringify(new URL("./run.ts", import.meta.url).href)});
    const { readReleaseProject } = await import(${JSON.stringify(new URL("./store.ts", import.meta.url).href)});
    const policy = ${JSON.stringify(h.policy)};
    policy.isAncestor = (a, b) => a === b;
    const ports = { now: () => policy.now, settings: () => (${JSON.stringify(h.ports.settings(h.project))}),
      taskDone: () => false, supersedingTag: async () => null,
      observe: async () => ({ policy, repoDir: "repo", src: "seat" }), task: () => "next-task",
      create: async () => "next-lane", pipeline: () => null };
    await productionReleaseController(ports).launchIfDue(${JSON.stringify(h.input)});
    const row = readReleaseProject(${JSON.stringify(h.project)});
    console.log(JSON.stringify({ cut: row.live?.cut, trigger: row.live?.trigger, lastTag: row.observation?.lastTag, history: row.history.length }));
  `;
  const { stdout } = await promisify(execFile)(process.execPath, ["-e", script], { env: { ...process.env }, timeout: 15_000 });
  expect(JSON.parse(stdout)).toEqual({ cut: "next-cut", trigger: "amount", lastTag: "v1.15.0", history: 1 });
});

test("task completion during a tag read settles without recovering admission", async () => {
  const h = staleRunFixture(); let done = false;
  h.ports.taskDone = () => done;
  h.ports.supersedingTag = async () => { done = true; return null; };
  await productionReleaseController(h.ports).reconcile(h.project);
  expect(readReleaseProject(h.project).history[0]).toMatchObject({ outcome: "completed", reason: "task-done" });
  expect(h.creates()).toBe(0);
});

test("a changed pipeline binding during a tag read is not overwritten", async () => {
  const h = staleRunFixture(); h.ports.taskDone = () => false;
  h.ports.supersedingTag = async () => {
    mutateReleaseProject(h.project, row => ({ ...row, live: { ...row.live!, pipelineId: "recovered-lane" } }));
    return "v1.15.0";
  };
  await productionReleaseController(h.ports).reconcile(h.project);
  expect(readReleaseProject(h.project).live?.pipelineId).toBe("recovered-lane");
  expect(readReleaseProject(h.project).history).toEqual([]);
});

function refusedRunFixture(trigger = "requested") {
  const h = staleRunFixture();
  h.ports.taskDone = () => false;
  h.ports.lookup = () => null;
  h.policy.deployments.push({ revision: "old-cut", at: h.now - 8 * 3_600_000 });
  h.policy.isAncestor = (a, b) => a === b || a === "old-cut" && b === "next-cut";
  const request: CreatePipelineRequest = { task: "Release fixture", repoDir: "repo", src: "seat", baseRef: "old-cut", autoStart: true,
    stages: releaseStages({ cut: "old-cut", lastTag: "v1.13.0", changes: [], askBeforePublish: true }) };
  request.stages[0].prompt = "x".repeat(16_350);
  mutateReleaseProject(h.project, row => ({ ...row, request: trigger === "requested" ? row.request : null,
    live: { ...row.live!, trigger, requestedAt: trigger === "requested" ? row.live!.requestedAt : null, request } }));
  return h;
}

test.each(["requested", "amount", "legacy-amount"])("a definitive %s refusal retains its reason and task, then recomposes for the current production cut", async trigger => {
  const h = refusedRunFixture(trigger === "legacy-amount" ? "amount" : trigger);
  if (trigger === "legacy-amount") mutateReleaseProject(h.project, row => {
    const live = { ...row.live! }; delete live.requestedAt; return { ...row, live };
  });
  const original = readReleaseProject(h.project);
  const submitted: { key: string; request: CreatePipelineRequest }[] = [];
  h.ports.create = async (request, key) => {
    submitted.push({ key, request });
    if (submitted.length === 1) throw new ReleaseValidationRefusal(releaseRequestDigest(request), "validation refused oversized input");
    expect(request.baseRef).toBe("next-cut");
    expect(request.taskIds).toEqual(["finished-task"]);
    return "next-lane";
  };
  let tasks = 0;
  h.ports.task = (_project, _run, adopted) => { tasks++; expect(adopted).toBe("finished-task"); return adopted!; };
  expect(await productionReleaseController(h.ports).reconcile(h.project)).toBe("release: refused");
  const retired = readReleaseProject(h.project);
  expect(retired.live).toBeNull();
  expect(retired.request).toEqual(original.request);
  expect(retired.history).toHaveLength(1);
  expect(retired.history[0]).toMatchObject({ outcome: "refused", reason: "validation refused oversized input", taskId: "finished-task", request: original.live!.request });
  await Promise.all([productionReleaseController(h.ports).launchIfDue(h.input), productionReleaseController(h.ports).launchIfDue(h.input)]);
  await productionReleaseController(h.ports).reconcile(h.project);
  expect(submitted).toHaveLength(2);
  expect(submitted[1].key).not.toBe(submitted[0].key);
  expect(tasks).toBe(1);
  expect(readReleaseProject(h.project).live).toMatchObject({ cut: "next-cut", taskId: "finished-task", pipelineId: "next-lane" });
});

test.each(["error", "timeout", "untyped-proof", "wrong-digest", "no-lookup"])("an unproven %s keeps the exact saved payload and replay key", async kind => {
  const h = refusedRunFixture();
  const original = readReleaseProject(h.project);
  if (kind === "no-lookup") delete h.ports.lookup;
  h.ports.create = async request => {
    if (kind === "error" || kind === "timeout") throw new Error(kind);
    if (kind === "untyped-proof") throw Object.assign(new Error("refused"), { digest: releaseRequestDigest(request) });
    throw new ReleaseValidationRefusal(kind === "wrong-digest" ? "other-payload" : releaseRequestDigest(request), "refused");
  };
  await expect(productionReleaseController(h.ports).reconcile(h.project)).rejects.toThrow(kind === "error" || kind === "timeout" ? kind : "refused");
  expect(readReleaseProject(h.project)).toEqual(original);
});

test("an unreadable receipt check after refusal leaves the saved claim intact", async () => {
  const h = refusedRunFixture();
  const original = readReleaseProject(h.project);
  h.ports.create = async request => {
    h.ports.lookup = () => { throw new Error("receipt unavailable"); };
    throw new ReleaseValidationRefusal(releaseRequestDigest(request), "refused");
  };
  await expect(productionReleaseController(h.ports).reconcile(h.project)).rejects.toThrow("receipt unavailable");
  expect(readReleaseProject(h.project)).toEqual(original);
});

test("completion of the refused task before recomposition consumes its request without dispatch", async () => {
  const h = refusedRunFixture();
  let attempts = 0;
  h.ports.create = async request => { attempts++; throw new ReleaseValidationRefusal(releaseRequestDigest(request), "refused"); };
  await productionReleaseController(h.ports).reconcile(h.project);
  h.ports.taskDone = (_project, task) => task === "finished-task";
  h.ports.task = () => { throw new Error("must not recreate completed task"); };
  expect(await productionReleaseController(h.ports).launchIfDue(h.input)).toBe("release: completed");
  expect(attempts).toBe(1);
  expect(readReleaseProject(h.project)).toMatchObject({ live: null, request: null });
  expect(readReleaseProject(h.project).history.at(-1)).toMatchObject({ outcome: "completed", reason: "task-done" });
});

test("a running release prevents even the refused saved launch from being dispatched or retired", async () => {
  const h = refusedRunFixture();
  h.policy.live = true;
  const original = readReleaseProject(h.project);
  h.ports.create = async () => { throw new Error("must not dispatch"); };
  expect(await productionReleaseController(h.ports).reconcile(h.project)).toBe("release: release-in-flight");
  expect(readReleaseProject(h.project)).toEqual(original);
});

test.each(["receipt", "key", "cut", "task", "payload", "binding"])("a %s arriving during refusal prevents retirement of a changed or admitted claim", async change => {
  const h = refusedRunFixture();
  h.ports.create = async request => {
    if (change === "receipt") h.ports.lookup = () => "admitted-lane";
    else mutateReleaseProject(h.project, row => ({ ...row, live: { ...row.live!,
      ...(change === "key" ? { key: "other-key" } : {}), ...(change === "cut" ? { cut: "other-cut" } : {}),
      ...(change === "task" ? { taskId: "other-task" } : {}), ...(change === "binding" ? { pipelineId: "admitted-lane" } : {}),
      ...(change === "payload" ? { request: { ...row.live!.request!, spec: "changed request" } } : {}),
    } }));
    throw new ReleaseValidationRefusal(releaseRequestDigest(request), "refused");
  };
  await productionReleaseController(h.ports).reconcile(h.project);
  expect(readReleaseProject(h.project).live).not.toBeNull();
  expect(readReleaseProject(h.project).history).toEqual([]);
  if (change === "receipt") {
    await productionReleaseController(h.ports).reconcile(h.project);
    expect(readReleaseProject(h.project).live?.pipelineId).toBe("admitted-lane");
  }
});

test.each([false, true])("a newer request keeps its own task choice when a refused launch is retired (named task: %s)", async namedTask => {
  const h = refusedRunFixture();
  let creates = 0;
  h.ports.create = async request => {
    if (++creates > 1) return "new-lane";
    mutateReleaseProject(h.project, row => ({ ...row, request: { ...row.request!, at: "2026-10-22T23:30:00Z", ...(namedTask ? { taskId: "new-task" } : {}) } }));
    throw new ReleaseValidationRefusal(releaseRequestDigest(request), "refused");
  };
  h.ports.task = (_project, _run, adopted) => { expect(adopted).toBe(namedTask ? "new-task" : undefined); return "new-task"; };
  await productionReleaseController(h.ports).launchIfDue(h.input);
  expect(readReleaseProject(h.project).live).toMatchObject({ taskId: "new-task", pipelineId: "new-lane", requestedAt: "2026-10-22T23:30:00Z" });
});

test.each(["hold", "disabled", "gap", "changes", "soak", "other-release", "tick-off", "merge-off", "checks", "draining", "deploying", "tools", "rollback"])("recomposing a refused automatic launch keeps the %s gate", async gate => {
  const h = refusedRunFixture("amount");
  let attempts = 0;
  h.ports.create = async request => { attempts++; throw new ReleaseValidationRefusal(releaseRequestDigest(request), "refused"); };
  await productionReleaseController(h.ports).reconcile(h.project);
  if (gate === "hold") mutateReleaseProject(h.project, row => ({ ...row, hold: { reason: "incident", at: "2026-10-22T23:30:00Z", by: { kind: "gateway", project: null, conversationId: null, seatEpoch: null } } }));
  if (gate === "disabled") h.ports.settings = () => null;
  if (gate === "gap") h.policy.lastTag.at = h.now - 3_600_000;
  if (gate === "changes") h.policy.changes.pop();
  if (gate === "soak") h.policy.deployments = [{ revision: "next-cut", at: h.now - 3_600_000 }];
  if (gate === "other-release") h.policy.live = true;
  if (gate === "tick-off") h.policy.tickEnabled = false;
  if (gate === "merge-off") h.policy.mergeEnabled = false;
  if (gate === "checks") h.policy.checks = "pending";
  if (gate === "draining") h.policy.draining = true;
  if (gate === "deploying") h.policy.deploying = true;
  if (gate === "tools") h.policy.tools = ["Chrome"];
  if (gate === "rollback") h.policy.isAncestor = (a, b) => a === b;
  h.ports.task = () => { throw new Error("must not create a task"); };
  await productionReleaseController(h.ports).launchIfDue(h.input);
  expect(attempts).toBe(1);
  expect(readReleaseProject(h.project).live).toBeNull();
  expect(readReleaseProject(h.project).history).toHaveLength(1);
});

test.each(["normal", "lost-reply", "busy"])("fresh processes retire a real validation refusal and dedupe storage admission across seats: %s", async outcome => {
  const loseReply = outcome === "lost-reply";
  const h = refusedRunFixture();
  const oldCut = "a".repeat(40), nextCut = "b".repeat(40);
  mutateReleaseProject(h.project, row => ({ ...row, live: { ...row.live!, cut: oldCut,
    request: { ...row.live!.request!, baseRef: oldCut } } }));
  const policy = { ...h.policy, deployments: [{ revision: nextCut, at: h.now - 7 * 3_600_000 }, { revision: oldCut, at: h.now - 8 * 3_600_000 }] };
  const script = `
    import fs from "node:fs";
    import path from "node:path";
    import crypto from "node:crypto";
    const [mode, worker] = process.argv.slice(1);
    let sequence = 0;
    crypto.randomUUID = () => worker + "0000000-0000-4000-8000-" + String(++sequence).padStart(12, "0");
    const { productionReleaseController, releaseRequestDigest } = await import(${JSON.stringify(new URL("./run.ts", import.meta.url).href)});
    const { readReleaseProject } = await import(${JSON.stringify(new URL("./store.ts", import.meta.url).href)});
    const { createReleasePipeline } = await import(${JSON.stringify(new URL("./production.ts", import.meta.url).href)});
    const { createPipelineFromRequest } = await import(${JSON.stringify(new URL("../pipelines/engine.ts", import.meta.url).href)});
    const { pipelineRoleLookup } = await import(${JSON.stringify(new URL("../pipelines/roles.ts", import.meta.url).href)});
    const { loadPipelines, pipelineDeliveryLookup } = await import(${JSON.stringify(new URL("../pipelines/store.ts", import.meta.url).href)});
    const { createTask } = await import(${JSON.stringify(new URL("../tasks/commands.ts", import.meta.url).href)});
    const { mutateTasksFile, loadTasks } = await import(${JSON.stringify(new URL("../tasks/store.ts", import.meta.url).href)});
    const project = ${JSON.stringify(h.project)}, policy = ${JSON.stringify(policy)};
    policy.isAncestor = (a, b) => a === b || a === ${JSON.stringify(oldCut)} && b === ${JSON.stringify(nextCut)};
    if (!loadTasks().length) mutateTasksFile(state => {
      const result = createTask(state.tasks, { project, text: "Release fixture", placement: "unplaced" }, state.recentCreates,
        { id: () => "finished-task", now: () => "2026-10-22T00:00:00Z" });
      if (!result.ok) throw new Error(result.error);
      return { state: { tasks: result.tasks, recentCreates: result.recentCreates }, result: null };
    });
    const enginePorts = { roleLookup: pipelineRoleLookup, projectForCwd: () => project, sourcePathAllowed: () => true,
      conversationIdForPath: () => "creator", now: () => "2026-10-22T23:30:00Z",
      preflightRepo: async () => ({ ok: true, repoDir: process.env.LLV_STATE_DIR, gitCommonDir: path.join(process.env.LLV_STATE_DIR, ".git"), worktreeParent: process.env.LLV_STATE_DIR }),
      exec: async (_file, args) => {
        if (args.length === 1 && args[0] === "remote") return { code: 0, stdout: "origin\\n", stderr: "" };
        if (args[0] === "-c" && args[2] === "remote" && args[3] === "-v") {
          const probe = /^remote\\.([^=]+)\\.url=(.*)$/.exec(args[1]);
          if (probe) return { code: 0, stdout: probe[1] + "\\t" + probe[2] + " (fetch)\\n" + probe[1] + "\\t" + probe[2] + " (push)\\n", stderr: "" };
        }
        return { code: 0, stdout: args[0] === "rev-parse" ? args.at(-1).replace(/\\^\\{commit\\}$/, "") : path.join(process.env.LLV_STATE_DIR, "remote.git"), stderr: "" };
      } };
    const dispatches = [];
    const ports = { now: () => policy.now, settings: () => (${JSON.stringify(h.ports.settings(h.project))}),
      taskDone: () => false, supersedingTag: async () => null,
      observe: async () => ({ policy, repoDir: process.env.LLV_STATE_DIR, src: "seat" }),
      task: (_project, _run, adopted) => {
        if (adopted !== "finished-task") throw new Error("lost task identity");
        fs.appendFileSync(path.join(process.env.LLV_STATE_DIR, "task-calls"), adopted + "\\n");
        return adopted;
      },
      create: async (request, key) => {
        dispatches.push({ key, digest: releaseRequestDigest(request) });
        if (mode === "busy") throw new Error("database is locked");
        const id = await createReleasePipeline(request, key, (req, _ports, options) => createPipelineFromRequest(req, enginePorts, options));
        if (mode === "lose") throw new Error("lost reply");
        return id;
      },
      lookup: key => pipelineDeliveryLookup({ requestKey: key })?.id ?? null,
      pipeline: id => { const lane = loadPipelines().find(p => p.id === id); return lane ? { state: lane.state, merged: false, declined: false } : null; } };
    let error = null;
    try {
      const controller = productionReleaseController(ports);
      if (mode === "retire" || mode === "reconcile") await controller.reconcile(project);
      else await controller.launchIfDue(${JSON.stringify(h.input)});
    } catch (caught) { error = caught.message; }
    const row = readReleaseProject(project), lanes = loadPipelines();
    console.log(JSON.stringify({ error, row, dispatches, lanes: lanes.map(lane => ({ id: lane.id, creationRequest: lane.creationRequest, taskIds: lane.taskIds, baseRef: lane.baseRef })),
      tasks: loadTasks().map(task => task.id), digest: row.live?.request ? releaseRequestDigest(row.live.request) : null }));
  `;
  const run = async (mode: string, worker: string) => {
    const child = await promisify(execFile)(process.execPath, ["-e", script, mode, worker], { env: { ...process.env }, timeout: 30_000 });
    const result = child.stdout.trim().split(/\r?\n/).at(-1) ?? "";
    try { return JSON.parse(result); }
    catch { throw new Error(`release child returned invalid JSON: ${child.stdout.slice(0, 500)} ${child.stderr.slice(0, 500)}`); }
  };
  const retired = await run("retire", "1");
  expect(retired.error).toBeNull();
  expect(retired.row.live).toBeNull();
  expect(retired.row.history[0].outcome).toBe("refused");
  expect(retired.lanes).toEqual([]);
  const attempts: { dispatches: { key: string; digest: string }[] }[] = [];
  if (outcome !== "normal") {
    const lost = await run(loseReply ? "lose" : "busy", "1");
    attempts.push(lost);
    expect(lost.error).toBe(loseReply ? "lost reply" : "database is locked");
    expect(lost.row.live.pipelineId).toBeNull();
    expect(lost.lanes).toHaveLength(loseReply ? 1 : 0);
    expect(lost.row.history).toHaveLength(1);
    expect(lost.dispatches).toEqual([{ key: lost.row.live.key, digest: lost.digest }]);
    if (loseReply) expect(lost.lanes[0].creationRequest).toEqual(lost.dispatches[0]);
  }
  const mode = outcome === "normal" ? "launch" : "reconcile";
  const results = await Promise.all([run(mode, "1"), run(mode, "2")]);
  attempts.push(...results);
  for (const result of results) expect([null, "database is locked"]).toContain(result.error);
  const final = await run("reconcile", "3");
  attempts.push(final);
  expect(final.error).toBeNull();
  expect(final.lanes).toHaveLength(1);
  expect(final.row.live).toMatchObject({ cut: nextCut, taskId: "finished-task", pipelineId: final.lanes[0].id });
  expect(final.lanes[0]).toMatchObject({ baseRef: nextCut, taskIds: ["finished-task"], creationRequest: { key: final.row.live.key, digest: final.digest } });
  expect(final.tasks).toEqual(["finished-task"]);
  for (const attempt of attempts) for (const dispatch of attempt.dispatches) expect(dispatch).toEqual(final.lanes[0].creationRequest);
  const adoptions = fs.readFileSync(path.join(directory, "task-calls"), "utf8").trim().split("\n");
  expect(new Set(adoptions)).toEqual(new Set(["finished-task"]));
  expect(outcome === "normal" ? [1, 2] : [1]).toContain(adoptions.length);
});


function publishFixture() {
  const policy = { ...ready(), mainVersion: "1.1.0" };
  const project = "two-phase-release";
  const commit = "b".repeat(40);
  const requests: { request: CreatePipelineRequest; key: string }[] = [];
  const setting = { enabled: true, askBeforePublish: true, minChanges: 30, minGapHours: 12,
    updatedAt: "2026-10-12T00:00:00Z", setBy: { kind: "gateway" as const, project, conversationId: null, seatEpoch: null }, why: null };
  const lanes: Record<string, ReturnType<ReleasePorts["pipeline"]>> = {
    release: { state: "completed", merged: true, mergeBy: "auto-merge", declined: false, mergeCommit: commit, pr: 7 },
    publish: { state: "running", merged: false, declined: false },
  };
  mutateReleaseProject(project, row => ({ ...row, live: { key: "release-key", cut: "one", lastTag: "v1.0.0", trigger: "amount", startedAt: 0,
    taskId: "task", pipelineId: "release", request: { task: "Release", repoDir: "repo", src: "seat", baseBranch: "main", publication: "remote-branch", stages: [] } } }));
  const ports: ReleasePorts = { now: () => policy.now, settings: () => setting, taskDone: () => true, supersedingTag: async () => null,
    observe: async (_project, cut) => {
      const lane = lanes.release;
      return { policy, repoDir: "repo", src: "seat", captureSeal: "llv-readme-test:" + "a".repeat(64), recoveryForPipeline: "release",
        recovery: cut && lane?.merged && lane.mergeCommit && lane.pr ? { commit: lane.mergeCommit, pr: lane.pr, cut } : null };
    },
    task: () => { throw new Error("must reuse task"); }, pipeline: id => lanes[id],
    create: async (request, key) => { requests.push({ request, key }); return "publish"; } };
  return { project, policy, commit, requests, ports, lanes, setting };
}

test("a missing capture retries observation before freezing the publisher request", async () => {
  const h = publishFixture();
  const observe = h.ports.observe;
  h.ports.observe = async (...args) => ({ ...(await observe(...args))!, captureSeal: undefined });
  expect(await productionReleaseController(h.ports).reconcile(h.project)).toContain("awaiting verified");
  expect(h.requests).toHaveLength(0);
  h.ports.observe = observe;
  await productionReleaseController(h.ports).reconcile(h.project);
  expect(h.requests).toHaveLength(1);
  expect(readReleaseProject(h.project).live?.verifiedCapture?.commit).toBe(h.commit);
});

test("a merged release hands off once, keeps its task and settles only after publication", async () => {
  const h = publishFixture();
  expect(await productionReleaseController(h.ports).reconcile(h.project)).toBe("release: launched");
  expect(h.requests).toHaveLength(1);
  expect(h.requests[0]).toMatchObject({ key: "release-key:publish", request: { baseRef: h.commit, finishesTask: true } });
  expect(h.requests[0].request.stages.map(stage => stage.id)).toEqual(["review", "publish"]);
  expect(readReleaseProject(h.project).live).toMatchObject({ phase: "publish", releasePipelineId: "release", pipelineId: "publish", taskId: "task" });
  await productionReleaseController(h.ports).reconcile(h.project);
  expect(readReleaseProject(h.project).history).toEqual([]);
  h.lanes.publish!.state = "completed";
  await productionReleaseController(h.ports).reconcile(h.project);
  expect(readReleaseProject(h.project).history).toHaveLength(1);
  expect(readReleaseProject(h.project).history[0].outcome).toBe("published");
  expect(h.requests).toHaveLength(1);
});

test("a closed publisher with an untagged version leaves an actionable blocker on the next tick", async () => {
  const h = publishFixture();
  await productionReleaseController(h.ports).reconcile(h.project);
  const input = { project: h.project, seat: { conversationId: "seat", seatEpoch: 1 },
    settings: effectiveSeatTickSettings(defaultSeatTickSettings(h.project), 0, 60_000) } as SeatTickCheckInput;
  h.lanes.publish!.state = "closed";
  h.policy.changes = [];
  const controller = productionReleaseController(h.ports);
  const blockedAt = h.policy.now;
  expect(await controller.launchIfDue(input)).toBe("release: release-version-mismatch");
  h.policy.now += 3_600_000;
  expect(await controller.launchIfDue(input)).toBe("release: release-version-mismatch");
  expect(readReleaseProject(h.project)).toMatchObject({
    live: null,
    history: [{ phase: "publish", outcome: "failed" }],
    observation: { state: "blocked", reason: "release-version-mismatch" },
    blocked: { kind: 11, since: blockedAt },
  });
  expect(h.requests).toHaveLength(1);

  h.policy.lastTag = { name: "v1.1.0", version: "1.1.0", at: h.policy.now };
  h.policy.registryHasTag = false;
  expect(await controller.launchIfDue(input)).toBe("release: release-in-flight");
  h.policy.registryHasTag = true;
  expect(await controller.launchIfDue(input)).toBe("release: gap");
  expect(readReleaseProject(h.project).blocked).toBeNull();
});

test("a cancelled preparation claim settles before two ticks record the actionable version blocker", async () => {
  const h = publishFixture();
  h.policy.live = false;
  h.lanes.release = { state: "completed", merged: false, declined: false, mergeCancelled: true };
  const input = { project: h.project, seat: { conversationId: "seat", seatEpoch: 1 },
    settings: effectiveSeatTickSettings(defaultSeatTickSettings(h.project), 0, 60_000) } as SeatTickCheckInput;
  const controller = productionReleaseController(h.ports);
  expect(await controller.launchIfDue(input)).toBe("release: release-version-mismatch");
  expect(readReleaseProject(h.project)).toMatchObject({
    live: null,
    history: [{ outcome: "failed", reason: "release-merge-cancelled" }],
    observation: { state: "blocked", reason: "release-version-mismatch" },
    blocked: { kind: 11 },
  });
  h.policy.now += 60_000;
  expect(await controller.launchIfDue(input)).toBe("release: release-version-mismatch");
  expect(readReleaseProject(h.project).history).toHaveLength(1);
  expect(h.requests).toEqual([]);
});

test("a completed preparation stopped by a closed PR settles to an actionable blocker", async () => {
  const h = publishFixture();
  h.policy.live = false;
  h.lanes.release = { state: "completed", merged: false, declined: false, mergeStopReason: "the PR was closed" };
  const input = { project: h.project, seat: { conversationId: "seat", seatEpoch: 1 },
    settings: effectiveSeatTickSettings(defaultSeatTickSettings(h.project), 0, 60_000) } as SeatTickCheckInput;
  const controller = productionReleaseController(h.ports);
  expect(await controller.launchIfDue(input)).toBe("release: release-version-mismatch");
  expect(readReleaseProject(h.project)).toMatchObject({ live: null,
    history: [{ outcome: "failed", reason: "release-merge-stopped: the PR was closed" }],
    observation: { state: "blocked", reason: "release-version-mismatch" }, blocked: { kind: 11 } });
  h.policy.now += 60_000;
  expect(await controller.launchIfDue(input)).toBe("release: release-version-mismatch");
  expect(readReleaseProject(h.project).history).toHaveLength(1);
});

test("a merged matching release PR recovers an untagged main version through publish-only stages", async () => {
  const project = "release-pr-recovery";
  const commit = "c".repeat(40), pr = 23;
  const policy = { ...ready(), mainVersion: "1.1.0", registryHasTag: false };
  let creates = 0;
  const setting = { enabled: true, askBeforePublish: true, minChanges: 30, minGapHours: 12,
    updatedAt: "2026-10-12T00:00:00Z", setBy: { kind: "gateway" as const, project, conversationId: null, seatEpoch: null }, why: null };
  const ports: ReleasePorts = { now: () => policy.now, settings: () => setting, taskDone: () => false, supersedingTag: async () => null,
    observe: async () => ({ policy, repoDir: "repo", src: "seat", captureSeal: "llv-readme-test:" + "a".repeat(64), recovery: { commit, pr, cut: "one" } }),
    task: (_project, run) => { expect(run.trigger).toBe("recovery"); return "recovery-task"; }, pipeline: () => null,
    create: async request => { creates++; expect(request.baseRef).toBe(commit); expect(request.finishesTask).toBe(true);
      expect(request.stages.map(stage => stage.id)).toEqual(["review", "publish"]);
      expect(request.stages[0]?.prompt).toContain(`PR ${pr}`); return "recovery-publisher"; } };
  const input = { project, seat: { conversationId: "seat", seatEpoch: 1 },
    settings: effectiveSeatTickSettings(defaultSeatTickSettings(project), 0, 60_000) } as SeatTickCheckInput;
  expect(await productionReleaseController(ports).launchIfDue(input)).toBe("release: launched");
  expect(creates).toBe(1);
  expect(readReleaseProject(project).live).toMatchObject({ trigger: "recovery", phase: "publish", pipelineId: "recovery-publisher", cut: "one" });
});

test("a merged release without a provable recorded cut remains an actionable blocker", async () => {
  const project = "release-recovery-cut-missing";
  const policy = { ...ready(), mainVersion: "1.1.0", registryHasTag: false };
  let creates = 0;
  const ports: ReleasePorts = { now: () => policy.now,
    settings: () => ({ enabled: true, askBeforePublish: true, minChanges: 30, minGapHours: 12, updatedAt: "2026-10-12T00:00:00Z",
      setBy: { kind: "gateway", project, conversationId: null, seatEpoch: null }, why: null }),
    observe: async () => ({ policy, repoDir: "repo", src: "seat", recovery: { commit: "e".repeat(40), pr: 25, cut: null } }),
    taskDone: () => false, supersedingTag: async () => null, task: () => "unused", pipeline: () => null,
    create: async () => { creates++; return "unexpected"; } };
  const input = { project, seat: { conversationId: "seat", seatEpoch: 1 },
    settings: effectiveSeatTickSettings(defaultSeatTickSettings(project), 0, 60_000) } as SeatTickCheckInput;
  expect(await productionReleaseController(ports).launchIfDue(input)).toBe("release: release-recovery-cut-unavailable");
  expect(readReleaseProject(project)).toMatchObject({ live: null, observation: { reason: "release-version-mismatch" }, blocked: { kind: 11 } });
  expect(creates).toBe(0);
});

test("an untagged version without merged release PR evidence stays a named blocker", async () => {
  const project = "release-recovery-without-pr";
  const policy = { ...ready(), mainVersion: "1.1.0", registryHasTag: false };
  let creates = 0;
  const ports: ReleasePorts = { now: () => policy.now,
    settings: () => ({ enabled: true, askBeforePublish: true, minChanges: 30, minGapHours: 12, updatedAt: "2026-10-12T00:00:00Z",
      setBy: { kind: "gateway", project, conversationId: null, seatEpoch: null }, why: null }),
    observe: async () => ({ policy, repoDir: "repo", src: "seat", recovery: null }), taskDone: () => false, supersedingTag: async () => null,
    task: () => "unused", pipeline: () => null, create: async () => { creates++; return "unexpected"; } };
  const input = { project, seat: { conversationId: "seat", seatEpoch: 1 },
    settings: effectiveSeatTickSettings(defaultSeatTickSettings(project), 0, 60_000) } as SeatTickCheckInput;
  expect(await productionReleaseController(ports).launchIfDue(input)).toBe("release: release-version-mismatch");
  expect(readReleaseProject(project)).toMatchObject({ live: null, blocked: { kind: 11 }, observation: { reason: "release-version-mismatch" } });
  expect(creates).toBe(0);
});

test("a recovery claim retires when merged PR evidence changes during admission", async () => {
  const project = "release-recovery-evidence-race", commit = "d".repeat(40), pr = 24;
  const policy = { ...ready(), mainVersion: "1.1.0", registryHasTag: false };
  let observations = 0, creates = 0;
  const ports: ReleasePorts = { now: () => policy.now,
    settings: () => ({ enabled: true, askBeforePublish: true, minChanges: 30, minGapHours: 12, updatedAt: "2026-10-12T00:00:00Z",
      setBy: { kind: "gateway", project, conversationId: null, seatEpoch: null }, why: null }),
    observe: async () => ({ policy, repoDir: "repo", src: "seat", captureSeal: "llv-readme-test:" + "a".repeat(64), recovery: ++observations === 1 ? { commit, pr, cut: "one" } : null }),
    taskDone: () => false, supersedingTag: async () => null, task: () => "recovery-task", pipeline: () => null,
    create: async () => { creates++; return "unexpected"; } };
  const input = { project, seat: { conversationId: "seat", seatEpoch: 1 },
    settings: effectiveSeatTickSettings(defaultSeatTickSettings(project), 0, 60_000) } as SeatTickCheckInput;
  expect(await productionReleaseController(ports).launchIfDue(input)).toBe("release: recovery-candidate-changed");
  expect(readReleaseProject(project)).toMatchObject({ live: null, history: [{ outcome: "failed", reason: "release-recovery-evidence-changed" }] });
  expect(creates).toBe(0);
  expect(await productionReleaseController(ports).launchIfDue(input)).toBe("release: release-version-mismatch");
  expect(readReleaseProject(project).blocked).toMatchObject({ kind: 11 });
});

test.each(["open", "running", "incomplete", "hold", "late-hold", "ancestry-hold", "disabled", "tick", "merge", "gap", "changes", "other", "red", "pending", "drain", "deploy", "rollback"])("publish admission retains %s barrier", async barrier => {
  const h = publishFixture();
  if (barrier === "open") h.lanes.release!.merged = false;
  if (barrier === "running") h.lanes.release!.state = "running";
  if (barrier === "incomplete") h.lanes.release!.mergeCommit = null;
  if (barrier === "disabled") h.setting.enabled = false;
  if (barrier === "tick") h.policy.tickEnabled = false;
  if (barrier === "merge") h.policy.mergeEnabled = false;
  if (barrier === "gap") h.policy.lastTag.at = h.policy.now - 3_600_000;
  if (barrier === "changes") h.policy.changes = [];
  if (barrier === "other") h.policy.live = true;
  if (barrier === "red" || barrier === "pending") h.policy.checks = barrier;
  if (barrier === "drain") h.policy.draining = true;
  if (barrier === "deploy") h.policy.deploying = true;
  if (barrier === "rollback") h.policy.deployments.push({ revision: "rolled-back", at: 1 });
  const hold = () => mutateReleaseProject(h.project, row => ({ ...row, hold: { reason: "incident", at: "2026-10-12T00:00:00Z", by: h.setting.setBy } }));
  if (barrier === "hold") hold();
  if (barrier === "ancestry-hold") h.policy.isAncestor = async () => { hold(); return true; };
  if (barrier === "late-hold") {
    const observe = h.ports.observe;
    h.ports.observe = async (...args) => { const result = await observe(...args); hold(); return result; };
  }
  await productionReleaseController(h.ports).reconcile(h.project);
  expect(h.requests).toEqual([]);
  expect(readReleaseProject(h.project).live).not.toBeNull();
  expect(readReleaseProject(h.project).history).toEqual([]);
});

test("a lost publish creation receipt replays the saved payload through a new controller", async () => {
  const h = publishFixture();
  const create = h.ports.create;
  h.ports.create = async (...args) => { await create(...args); throw new Error("lost receipt"); };
  await expect(productionReleaseController(h.ports).reconcile(h.project)).rejects.toThrow("lost receipt");
  const submitted = h.requests[0];
  h.ports.lookup = key => key === submitted.key ? "publish" : null;
  const script = `
    const {productionReleaseController} = await import(${JSON.stringify(new URL("./run.ts", import.meta.url).href)});
    const {readReleaseProject} = await import(${JSON.stringify(new URL("./store.ts", import.meta.url).href)});
    const {releaseStatus} = await import(${JSON.stringify(new URL("./answer.ts", import.meta.url).href)});
    const project = ${JSON.stringify(h.project)};
    await productionReleaseController({ lookup: key => key === ${JSON.stringify(submitted.key)} ? "publish" : null,
      pipeline: () => ({state: "running", merged: false, declined: false}) }).reconcile(project);
    console.log(JSON.stringify({row: readReleaseProject(project), status: releaseStatus(project)}));
  `;
  const restarted = JSON.parse((await promisify(execFile)(process.execPath, ["-e", script], { env: { ...process.env }, timeout: 30_000 })).stdout);
  expect(restarted.row.live.pipelineId).toBe("publish");
  expect(restarted.row.live.request).toEqual(submitted.request);
  expect(restarted.status.live).toMatchObject({ phase: "publish", releasePipelineId: "release", pipelineId: "publish" });
  expect(h.requests).toEqual([submitted]);
});


test("a refreshed release is blocked when product changes arrive after its cut and those changes remain changelog-eligible", async () => {
  seedForgeCommitAccount(directory);
  const { normalizeStages } = await import("@/lib/pipelines/engine");
  const { pipelineRoleLookup } = await import("@/lib/pipelines/roles");
  const { buildPipeline, assignPipelineDelivery } = await import("@/lib/pipelines/store");
  const { sweepAutoMerge, resetAutoMergeForTests } = await import("@/lib/forge/autoMerge");
  const { planBaseUpdate, pushBaseUpdate } = await import("@/lib/forge/baseUpdate");
  const { realExec } = await import("@/lib/workflows/provision");
  const { changesSinceRelease } = await import("./production");
  const { verifyRelease } = await import("../../../scripts/release-verify");
  resetAutoMergeForTests();
  seedForgeCommitAccount();
  const root = path.join(directory, "native-flow"); fs.mkdirSync(root);
  const env = { ...process.env, PATH: `/usr/bin:${process.env.PATH}`, GIT_CONFIG_COUNT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(root, "no-config"),
    GIT_AUTHOR_NAME: "Fixture", GIT_COMMITTER_NAME: "Fixture", GIT_AUTHOR_EMAIL: "noreply@example.invalid", GIT_COMMITTER_EMAIL: "noreply@example.invalid",
    GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const remote = path.join(root, "origin.git");
  git("init", "--bare", "--initial-branch=main", remote);
  git("init", "--initial-branch=main");
  fs.mkdirSync(path.join(root, ".git/info"), { recursive: true });
  fs.writeFileSync(path.join(root, ".git/info/exclude"), "/origin.git/\n");
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "package-example", version: "1.0.0" }));
  fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(root, "scripts/capture-readme-media.ts"), "export const generator = 'cut';\n");
  fs.writeFileSync(path.join(root, "scripts/readme-demo-state.ts"), "export const seed = 'cut';\n");
  git("add", "package.json", "scripts/capture-readme-media.ts", "scripts/readme-demo-state.ts"); git("commit", "-m", "production cut");
  const cut = git("rev-parse", "HEAD");
  git("remote", "add", "origin", remote); git("push", "origin", "main");
  git("tag", "-a", "v1.0.0", cut, "-m", "Delegatus 1.0.0"); git("push", "origin", "refs/tags/v1.0.0");
  fs.writeFileSync(path.join(root, "existing.ts"), "export const existing = true;\n");
  git("add", "existing.ts"); git("commit", "-m", "main advances after cut (#81)");
  git("push", "origin", "main");
  git("checkout", "--detach", cut);
  git("checkout", "-b", "release");
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "package-example", version: "1.1.0" }));
  fs.writeFileSync(path.join(root, "scripts/capture-readme-media.ts"), "export const generator = 'release reviewed';\n");
  fs.writeFileSync(path.join(root, "scripts/readme-demo-state.ts"), "export const seed = 'release reviewed';\n");
  fs.mkdirSync(path.join(root, "docs/media/readme"), { recursive: true });
  const { createHash } = await import("node:crypto");
  const assets = Array.from({ length: 8 }, (_, index) => {
    const asset = "frame-" + index + ".svg";
    const body = "<svg xmlns=\"http://www.w3.org/2000/svg\"><text>" + index + "</text></svg>\n";
    fs.writeFileSync(path.join(root, "docs/media/readme", asset), body);
    return { path: asset, sha256: createHash("sha256").update(body).digest("hex") };
  });
  const { readmeCaptureInputs, writeReadmeCaptureRecord } = await import("../../../scripts/capture-readme-media");
  writeReadmeCaptureRecord(directory, path.join(root, "docs/media/readme"), "llv-readme-sample", 0, readmeCaptureInputs(root), assets);
  git("add", "package.json", "scripts/capture-readme-media.ts", "scripts/readme-demo-state.ts", "docs/media/readme"); git("commit", "-m", "release version and capture fix");
  const reviewed = git("rev-parse", "HEAD");
  git("push", "origin", "release");
  const treeFile = path.join(root, "feature.ts");
  git("checkout", "main"); fs.writeFileSync(treeFile, "export const feature = true;\n");
  git("add", "feature.ts"); git("commit", "-m", "main advances after review (#82)");
  const main = git("rev-parse", "HEAD"); git("push", "origin", "main"); git("checkout", "release");
  const now = Date.parse("2026-10-22T00:00:00Z"); let clock = now;
  const normalized = normalizeStages(releaseStages({ cut, lastTag: "v1.0.0", changes: [], askBeforePublish: true }), pipelineRoleLookup);
  expect(normalized.error).toBeUndefined();
  const lane = buildPipeline({ id: "queue-release", task: "Release fixture", project: "queue-project", repoDir: root,
    stages: normalized.stages!, srcPath: null, srcConversationId: null, now: new Date(now - 1000).toISOString() });
  lane.worktreeDir = root; lane.lastPassedCommit = reviewed; lane.publishedCommit = reviewed;
  lane.state = "completed"; lane.closedAt = new Date(now - 1000).toISOString();
  assignPipelineDelivery(lane, { repository: lane.project, remote, branch: "refs/heads/release" }, false, () => null);
  lane.delivery!.active = false;
  for (const id of ["shots", "review"]) {
    const stage = lane.stages.find(stage => stage.id === id)!;
    lane.runs.find(run => run.stageId === id)!.attempts.push({ n: 1, state: "passed", effectiveRole: stage.effectiveRole, completedAt: lane.closedAt,
      outputBaseHead: reviewed } as never);
  }
  let merged: string | null = null; const writes: string[][] = [];
  const head = () => git("ls-remote", remote, "refs/heads/release").split(/\s+/)[0];
  const forgeRead: AutoMergePorts["run"] = async args => {
    if (args[0] === "pr" && args[1] === "view") return JSON.stringify({ state: merged ? "MERGED" : "OPEN", isDraft: false,
      headRefOid: head(), headRefName: "release", isCrossRepository: false, baseRefName: "main", mergeable: "MERGEABLE",
      mergeStateStatus: git("merge-base", main, head()) === main ? "CLEAN" : "BEHIND", reviewDecision: "APPROVED",
      mergeCommit: merged ? { oid: merged } : null, mergedAt: merged ? new Date(clock).toISOString() : null,
      statusCheckRollup: [{ __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "SUCCESS", startedAt: new Date(now).toISOString() }] });
    if (args[0] === "repo") return JSON.stringify({ squashMergeAllowed: true });
    if (args[1]?.includes("/reviews") || args[1]?.includes("/comments")) return "";
    if (args[1]?.includes("/rules/")) return "[]";
    if (args[1]?.includes("/compare/")) return git("merge-base", main, head());
    if (args[1]?.includes("/branches/")) return args.at(-1) === ".commit.sha" ? main : '[{"context":"ci","app_id":null}]';
    throw new Error(`unexpected forge read ${args.join(" ")}`);
  };
  const nativeExec: typeof realExec = (file, args, cwd, extra, options) => realExec(file, args, cwd, { ...env, ...extra }, options);
  const mergePorts: AutoMergePorts = { now: () => clock, run: forgeRead, loadPipelines: () => [structuredClone(lane)],
    mutate: async (_id, change) => change(lane), setting: () => ({ enabled: true, changedAt: new Date(now - 60_000).toISOString(), changedBy: "operator" }),
    pullRequestOf: () => ({ repository: "example/release-flow", number: 7 }), cachedState: () => null,
    updateBase: { plan: request => planBaseUpdate(request, nativeExec), push: request => pushBaseUpdate(request, nativeExec) },
    write: async (args, _repo, before) => {
      before?.(); writes.push(args); expect(args).not.toContain("--admin"); expect(args).toContain("--squash");
      expect(args[args.indexOf("--match-head-commit") + 1]).toBe(head());
      expect(git("merge-base", main, head())).toBe(main);
      merged = git("commit-tree", git("rev-parse", `${head()}^{tree}`), "-p", main, "-m", "squash release");
      git("push", "origin", `${merged}:refs/heads/main`); return "";
    } };
  for (let tick = 0; tick < 10 && !merged; tick++) { await sweepAutoMerge(mergePorts); clock += 60_000; }
  expect(lane.merge?.state, JSON.stringify(lane.merge)).toBe("merged");
  expect(writes).toHaveLength(1); expect(lane.merge?.updates).toHaveLength(1);
  expect(git("show", `${merged}:feature.ts`)).toBe("export const feature = true;");
  const h = publishFixture();
  h.lanes.release = { state: lane.state, merged: lane.merge?.state === "merged", mergeBy: lane.merge?.by,
    declined: false, mergeCommit: lane.merge?.mergeCommit, pr: lane.merge?.prNumber };
  mutateReleaseProject(h.project, row => ({ ...row, live: { ...row.live!, cut } }));
  h.policy.deployments = [{ revision: cut, at: 0 }];
  h.policy.isAncestor = (a, b) => { try { git("merge-base", "--is-ancestor", a, b); return true; } catch { return false; } };
  await productionReleaseController(h.ports).reconcile(h.project);
  expect(h.requests).toHaveLength(1);
  expect(h.requests[0].request.baseRef).toBe(merged!);
  // The publish checkout is the integrated main commit, reviewed separately.
  git("checkout", "--detach", merged!);
  expect(git("diff", "--name-only", cut, "HEAD").split("\n")).toEqual([
    "docs/media/readme/capture-run.json",
    ...Array.from({ length: 8 }, (_, index) => `docs/media/readme/frame-${index}.svg`),
    "docs/media/readme/provenance.json", "existing.ts", "feature.ts", "package.json",
    "scripts/capture-readme-media.ts", "scripts/readme-demo-state.ts",
  ]);
  const { verifyCapturedTree } = await import("../../../scripts/release-verify");
  const { approvedReadmeCapture } = await import("./production");
  const capture = lane.runs.find(run => run.stageId === "capture")!;
  const recapture = lane.runs.find(run => run.stageId === "shots-fix")!;
  expect(await approvedReadmeCapture(root, lane, merged!, directory)).toBeUndefined();
  const proof = { head: reviewed, uncommitted: [] as string[] };
  const passed = { state: "passed", report: { provenance: proof } };
  capture.attempts.push(passed as never);
  expect(await approvedReadmeCapture(root, lane, cut, directory)).toBeUndefined();
  expect(await approvedReadmeCapture(root, lane, merged!, path.join(directory, "absent"))).toBeUndefined();
  const seal = await approvedReadmeCapture(root, lane, merged!, directory);
  expect(seal).toMatch(/^llv-readme-sample:[a-f0-9]{64}$/);
  recapture.attempts.push({ state: "failed" } as never);
  expect(await approvedReadmeCapture(root, lane, merged!, directory)).toBeUndefined();
  recapture.attempts.push(passed as never);
  proof.uncommitted.push("docs/media/readme/frame-0.svg");
  expect(await approvedReadmeCapture(root, lane, merged!, directory)).toBeUndefined();
  proof.uncommitted.length = 0;
  expect(await approvedReadmeCapture(root, lane, merged!, directory)).toBe(seal);
  const ports = { now: () => 0, wait: async () => {}, registry: async () => null,
    readFileAt: async (revision: string, file: string) => execFileSync("git", ["show", `${revision}:${file}`], { cwd: root, env }),
    provenance: (inputs: { generatorSha256: string; seedSha256: string }, revision: string, approved?: string) =>
      verifyCapturedTree(root, revision, inputs, approved, directory),
    command: async (file: string, args: string[]) => {
      if (file === "git") return git(...args);
      expect(args.slice(0, 3)).toEqual(["pr", "view", "7"]);
      return JSON.stringify({ state: "MERGED", baseRefName: "main", headRefOid: reviewed, mergeCommit: { oid: merged } });
    } };
  expect(await verifyRelease("v1.1.0", cut, ports)).toEqual({ errors: ["release preflight requires --pr with the merged release PR number"] });
  expect((await verifyRelease("v1.1.0", cut, ports, "7")).errors.length).toBeGreaterThan(0);
  const result = await verifyRelease("v1.1.0", cut, ports, String(lane.merge?.prNumber), seal);
  expect(result.errors).toEqual([]);
  expect(result.nextStep).toBe("create-and-push");
  expect(git("tag", "--list", "v1.1.0")).toBe("");
  git("tag", "-a", "v1.1.0", merged!, "-m", "Delegatus 1.1.0", "-m", `Release-Cut: ${cut}`);
  git("push", "origin", "refs/tags/v1.1.0");
  const { latestReleaseTag } = await import("./production");
  const tag = await latestReleaseTag(root);
  expect(tag).toMatchObject({ name: "v1.1.0", boundary: cut });
  expect((await changesSinceRelease(root, "v1.0.0", merged!, undefined, tag.boundary)).map(change => change.subject))
    .toContain("main advances after cut (#81)");
  expect((await changesSinceRelease(root, "v1.0.0", merged!, undefined, tag.boundary)).map(change => change.subject))
    .toContain("main advances after review (#82)");
});

test.each([false, true])("legacy publisher restores capture proof across restart (bound %s)", async bound => {
  const h = publishFixture();
  await productionReleaseController(h.ports).reconcile(h.project);
  const original = h.requests.pop()!;
  for (const stage of original.request.stages) stage.prompt = stage.prompt?.replace(/ --capture-seal \S+/g, "");
  mutateReleaseProject(h.project, row => ({ ...row, live: { ...row.live!, request: original.request, verifiedCapture: undefined,
    pipelineId: bound ? "publish" : null } }));
  const observe = h.ports.observe;
  const reconcile = () => productionReleaseController(h.ports).reconcile(h.project);
  h.ports.observe = async (...args) => ({ ...(await observe(...args))!, captureSeal: undefined });
  await reconcile();
  expect(readReleaseProject(h.project).live?.verifiedCapture).toBeUndefined();
  expect(h.requests).toHaveLength(0);
  h.ports.observe = async (...args) => ({ ...(await observe(...args))!, recoveryForPipeline: "other" });
  if (bound) {
    await reconcile();
    expect(readReleaseProject(h.project).live?.verifiedCapture).toBeUndefined();
    h.ports.observe = async (...args) => ({ ...(await observe(...args))!,
      recovery: { commit: "c".repeat(40), pr: 7, cut: "one" } });
    await reconcile();
    expect(readReleaseProject(h.project).live?.verifiedCapture).toBeUndefined();
  }
  h.ports.observe = observe;
  await reconcile();
  await reconcile();
  expect(readReleaseProject(h.project).live?.verifiedCapture).toEqual({ commit: h.commit, seal: "llv-readme-test:" + "a".repeat(64) });
  expect(h.requests).toEqual(bound ? [] : [original]);
});
