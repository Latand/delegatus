import { afterEach, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { NextRequest } from "next/server";

// The command isolates HOME, config, state and TMPDIR before loading this graph.
const { harness, create, createPipelineFromRequest, closeAndDrain, RUN_STAGES, loadPipelines, savePipelines, tickPipelines, patchPipeline, setPipelineDismissal } = await import("@/lib/pipelines/engine.fixture");
const { archiveSettledPipelines, buildPipeline, findPipelineRecord, loadArchivedPipelines } = await import("@/lib/pipelines/store");
const { viewerMcpBindings, viewerMcpToolPolicy, productionDomainDependencies } = await import("./bindings");
const { createMcpToolService, MemoryMcpReceiptStore } = await import("./server");
const { setMcpHttpDependenciesForTests } = await import("./http");
const { POST } = await import("@/app/api/mcp/route");
const { buildMobileBoard, needsDecisionPipelineRows } = await import("@/components/mobile/mobileBoardModel");
const { laneNeed } = await import("@/components/attention/needReason");
const { mergeNeedsYou } = await import("@/components/pipelines/pipelineBlockModel");
import type { ViewerMcpDomainDependencies } from "./bindings";
import type { Pipeline } from "@/lib/pipelines/types";

const SEAT = "conversation_visibility_seat";
const CAPABILITY = "v".repeat(43);
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  setMcpHttpDependenciesForTests(null);
});

async function protocol(h: ReturnType<typeof harness>, beforeDismissalWrite?: () => Promise<unknown>) {
  const domain: ViewerMcpDomainDependencies = {
    ...productionDomainDependencies,
    callerAttribution: () => ({ kind: "manager", conversationId: SEAT, role: "orchestrator" }),
    attentionAuthority: () => ({ kind: "worker", conversationId: SEAT, role: "orchestrator" }),
    authorizedSeats: () => [{ conversationId: SEAT, path: "/seat.jsonl", project: "viewer" }],
    patchPipeline: (id, request) => patchPipeline(id, request, h.ports),
    dismissalPorts: {
      now: () => new Date(h.ports.now()), resolveConversation: () => null, task: () => null, releaseRound: () => {},
      pipelines: loadPipelines, pipeline: findPipelineRecord,
      setPipelineDismissal: async (id, dismiss, by, moved, note, assertCurrent) => {
        await beforeDismissalWrite?.();
        return setPipelineDismissal(id, dismiss, by, h.ports, moved, note, assertCurrent);
      },
      resolveReports: () => ({ resolved: [], alreadyClear: [], unknown: [] }),
    },
  };
  const service = createMcpToolService(viewerMcpBindings(undefined, undefined, domain), new MemoryMcpReceiptStore(), viewerMcpToolPolicy(domain));
  setMcpHttpDependenciesForTests({ service: async () => service, conversationForCapability: value => value === CAPABILITY ? SEAT : null });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => POST(new NextRequest(request)) });
  cleanups.push(() => server.stop(true));
  const client = new Client({ name: "pipeline-visibility", version: "1" });
  cleanups.push(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL("/api/mcp", server.url), { requestInit: { headers: { "x-llv-spawn-capability": CAPABILITY } } }));
  let serial = 0;
  return async (name: string, args: Record<string, unknown>) => {
    const response = await client.callTool({ name, arguments: { ...args, clientRequestId: `visibility-${++serial}` } });
    return { error: response.isError === true, data: response.structuredContent as Record<string, unknown>, raw: JSON.stringify(response) };
  };
}

function assertUi(pipeline: Pipeline, hidden: boolean) {
  const now = 1_000_000;
  if (pipeline.state === "completed" && pipeline.merge?.state === "blocked") {
    expect(mergeNeedsYou(pipeline)).toBe(!hidden);
  } else {
    expect(needsDecisionPipelineRows([pipeline], "viewer", now)).toHaveLength(hidden ? 0 : 1);
    expect(buildMobileBoard({ files: [], pipelines: [pipeline], project: "viewer", now }).attentionCount).toBe(hidden ? 0 : 1);
  }
  expect(Boolean(laneNeed(pipeline)?.cleared)).toBe(hidden);
}

for (const failure of ["base", "worktree"] as const) for (const check of ["visibility", "repark"] as const) test(`${check}: Hide and a roundless ${failure} re-park agree over HTTP MCP and the board`, async () => {
  const h = harness();
  const baseExec = h.ports.exec;
  h.ports.exec = (command, args, cwd, env, options) => {
    if ((failure === "base" && args[0] === "fetch") || (failure === "worktree" && args[0] === "worktree")) {
      return { code: 128, stdout: "", stderr: "fixture provisioning refused" };
    }
    if (failure === "worktree" && args[0] === "rev-parse" && args[1] === "--abbrev-ref" && cwd?.includes("-pipeline-")) {
      return { code: 128, stdout: "", stderr: "missing worktree" };
    }
    return baseExec(command, args, cwd, env, options);
  };
  const created = await create(h.ports);
  await tickPipelines([], h.ports);
  const parked = loadPipelines()[0]!;
  expect(parked.state).toBe("needs_decision");
  expect(parked.runs.flatMap(run => run.attempts)).toHaveLength(0);
  const call = await protocol(h);
  const action = async (action: string) => {
    const answer = await call("pipeline_action", { pipelineId: created.id, action });
    expect(answer.error, answer.raw).toBe(false);
  };
  const lists = async (hidden: boolean) => {
    const stored = loadPipelines()[0]!;
    for (const view of [{}, { compact: false }, { statusOnly: true }]) {
      const answer = await call("list_pipelines", { project: "viewer", ...view });
      expect(answer.error, answer.raw).toBe(false);
      expect(answer.data.pipelines).toEqual([expect.objectContaining({ id: created.id, dismissedAt: stored.dismissedAt ?? null, hiddenFromBoard: hidden })]);
    }
    const full = await call("list_pipelines", { project: "viewer", full: true });
    expect(full.error, full.raw).toBe(false);
    expect(full.data.pipelines).toEqual([expect.objectContaining({ id: created.id, dismissedAt: stored.dismissedAt ?? null })]);
    assertUi(stored, hidden);
  };
  await action("dismiss");
  const firstHide = loadPipelines()[0]!;
  expect(firstHide).toMatchObject({ state: parked.state, cursor: parked.cursor, runs: parked.runs });
  if (check === "visibility") await lists(true);
  else assertUi(loadPipelines()[0]!, true);
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.dismissedAt).toBe(firstHide.dismissedAt);
  await action("undismiss");
  if (check === "visibility") await lists(false);
  else assertUi(loadPipelines()[0]!, false);
  const hideAgain = await call("dismiss_attention", { target: { kind: "pipeline", pipelineId: created.id }, reason: "Current decision acknowledged" });
  expect(hideAgain.error, hideAgain.raw).toBe(false);
  expect(loadPipelines()[0]!.dismissedNote).toBe("Current decision acknowledged");
  await action("retry-stage");
  expect(loadPipelines()[0]!.state).toBe("provisioning");
  await tickPipelines([], h.ports);
  const reparked = loadPipelines()[0]!;
  expect(reparked).toMatchObject({ state: "needs_decision", dismissedAt: null });
  expect(reparked.dismissedBy).toBeUndefined();
  expect(reparked.dismissedNote).toBeUndefined();
  expect(reparked.runs).toEqual(parked.runs);
  await lists(false);
  await action("dismiss");
  await lists(true);
  expect(h.killedPanes).toEqual([]);
});

test("draft and closed lanes are already clear over MCP and retain their record", async () => {
  const h = harness();
  savePipelines([]);
  const draft = await createPipelineFromRequest({ task: "A hidden draft", repoDir: "/repo", stages: RUN_STAGES as never, autoStart: false }, h.ports);
  expect(draft.pipeline?.state).toBe("draft");
  const call = await protocol(h);
  for (const state of ["draft", "closed"] as const) {
    if (state === "closed") await closeAndDrain(draft.pipeline!.id, { action: "close" }, h.ports);
    const row = loadPipelines()[0]!;
    expect(row.state).toBe(state);
    for (const action of ["dismiss", "undismiss"]) {
      const before = loadPipelines();
      const answer = await call("pipeline_action", { pipelineId: row.id, action });
      expect(answer.error, answer.raw).toBe(false);
      expect(answer.data.dismissal).toMatchObject({ dismissed: false, alreadyClear: true });
      expect(answer.data.changedFields).toEqual([]);
      expect(loadPipelines()).toEqual(before);
    }
  }
});

test("a dismissed completed lane with a blocked merge is hidden consistently over HTTP MCP", async () => {
  const h = harness();
  const created = await create(h.ports);
  const blockedAt = "1970-01-01T00:00:00.000Z";
  const pipeline = {
    ...created,
    state: "completed",
    cursor: null,
    closedAt: blockedAt,
    dismissedAt: null,
    merge: {
      state: "blocked", by: null, repository: "owner/repo", prNumber: 12,
      policyChangedAt: blockedAt, reviewedHead: "head", chain: ["head"], updates: [],
      seenChecks: [], head: "head", headSeenAt: blockedAt, lastChecks: [], readAt: blockedAt,
      nextReadAt: null, readFailures: 0, requestedAt: blockedAt, mergedHead: null,
      mergeCommit: null, method: "squash", mergedAt: null, attempts: 0,
      reason: "required check failed", blockedAt, updatedAt: blockedAt,
    },
  } as Pipeline;
  savePipelines([pipeline]);
  const call = await protocol(h);
  const action = async (name: "dismiss" | "undismiss") => {
    const answer = await call("pipeline_action", { pipelineId: pipeline.id, action: name });
    expect(answer.error, answer.raw).toBe(false);
  };
  const lists = async (hidden: boolean) => {
    for (const view of [{}, { compact: false }, { statusOnly: true }]) {
      const answer = await call("list_pipelines", { project: "viewer", ...view });
      expect(answer.error, answer.raw).toBe(false);
      expect(answer.data.pipelines).toEqual([expect.objectContaining({ id: pipeline.id, hiddenFromBoard: hidden })]);
    }
    assertUi(loadPipelines()[0]!, hidden);
  };

  await lists(false);
  await action("dismiss");
  await lists(true);
  await action("undismiss");
  await lists(false);
  await action("dismiss");
  const dismissedAt = loadPipelines()[0]!.dismissedAt!;
  savePipelines([{ ...loadPipelines()[0]!, merge: { ...loadPipelines()[0]!.merge!, blockedAt: new Date(Date.parse(dismissedAt) + 1).toISOString() } }]);
  await lists(false);
});

function completedLane(id: string): Pipeline {
  const now = "2026-11-03T12:00:00.000Z";
  const draft = buildPipeline({ id, project: "viewer", task: "Completed design lane", spec: "Design notes\n".repeat(100),
    repoDir: "/repo", stages: [], state: "draft", srcPath: null, srcConversationId: null, now });
  return { ...draft, state: "completed", closedAt: now, cursor: null, dismissedAt: null };
}

test("an archived completed lane accepts dismissal by id and close reports archival", async () => {
  const h = harness();
  h.ports.now = () => "2026-11-08T12:00:00.000Z";
  const lane = completedLane("pipeline_archived");
  const foreign: Pipeline = { ...lane, id: "pipeline_foreign_archive", project: "foreign-project" };
  savePipelines([lane, foreign]);
  expect(await archiveSettledPipelines(Date.parse(h.ports.now()))).toBe(2);
  const call = await protocol(h);
  const action = (action: string, pipelineId = lane.id) => call("pipeline_action", { pipelineId, action });
  expect((await call("get_pipeline", { pipelineId: lane.id })).data).toMatchObject({ ok: true, pipelineId: lane.id, state: "completed" });
  expect((await call("list_pipelines", { ids: [lane.id, foreign.id], project: "viewer" })).data)
    .toMatchObject({ ok: true, total: 1, pipelines: [{ id: lane.id }] });
  expect((await action("close")).data).toMatchObject({ ok: false, code: "PIPELINE_ARCHIVED", retryable: false });
  expect((await action("dismiss", foreign.id)).data).toMatchObject({ ok: false, details: { code: "DISMISS_NOT_PERMITTED", refusedAs: "cross-project" } });
  expect(findPipelineRecord(foreign.id)?.dismissedAt).toBeNull();
  expect((await action("dismiss", "pipeline_missing")).data).toMatchObject({ ok: false, code: "PIPELINE_NOT_FOUND", retryable: false });
  expect((await action("dismiss")).data).toMatchObject({ ok: true, dismissal: { dismissed: true } });
  expect((await action("dismiss")).data).toMatchObject({ ok: true, dismissal: { alreadyClear: true } });
  expect(loadPipelines()).toEqual([]);
  expect(loadArchivedPipelines().find(row => row.id === lane.id)).toMatchObject({
    state: "completed", dismissedAt: h.ports.now(), spec: lane.spec, runs: lane.runs,
  });
  expect((await action("undismiss")).data).toMatchObject({ ok: true, dismissal: { dismissed: true } });
  expect(findPipelineRecord(lane.id)?.dismissedAt).toBeNull();
  expect(h.killedPanes).toEqual([]);
});

test("dismiss follows a completed lane archived after authorization", async () => {
  const h = harness();
  h.ports.now = () => "2026-11-08T12:00:00.000Z";
  const lane = completedLane("pipeline_archived_during_dismissal");
  savePipelines([lane]);
  const call = await protocol(h, async () => {
    expect(await archiveSettledPipelines(Date.parse(h.ports.now()))).toBe(1);
  });
  expect((await call("pipeline_action", { pipelineId: lane.id, action: "dismiss" })).data)
    .toMatchObject({ ok: true, dismissal: { dismissed: true } });
  expect(loadPipelines()).toEqual([]);
  expect(loadArchivedPipelines().find(row => row.id === lane.id)).toMatchObject({ dismissedAt: h.ports.now() });
});

test("dismiss acknowledges a finished lane that retained a prior decision dismissal", async () => {
  const h = harness();
  const lane = { ...completedLane("pipeline_resolved_after_dismissal"), dismissedAt: "2026-11-03T11:00:00.000Z" };
  h.ports.now = () => "2026-11-08T12:00:00.000Z";
  savePipelines([lane]);
  expect(await archiveSettledPipelines(Date.parse(h.ports.now()))).toBe(1);
  const call = await protocol(h);
  const dismiss = () => call("pipeline_action", { pipelineId: lane.id, action: "dismiss" });
  expect((await dismiss()).data).toMatchObject({ ok: true, dismissal: { dismissed: true } });
  expect(findPipelineRecord(lane.id)).toMatchObject({ dismissedAt: h.ports.now() });
  expect((await dismiss()).data).toMatchObject({ ok: true, dismissal: { alreadyClear: true } });
});

test("dismiss rechecks the lane's project after authorization", async () => {
  const h = harness();
  const lane = completedLane("pipeline_project_changed_during_dismissal");
  savePipelines([lane]);
  const call = await protocol(h, async () => {
    savePipelines([{ ...lane, project: "foreign-project" }]);
    expect(await archiveSettledPipelines(Date.parse("2026-11-08T12:00:00.000Z"))).toBe(1);
  });
  expect((await call("pipeline_action", { pipelineId: lane.id, action: "dismiss" })).data)
    .toMatchObject({ ok: false, code: "DISMISS_NOT_PERMITTED", retryable: false });
  expect(findPipelineRecord(lane.id)).toMatchObject({ project: "foreign-project", dismissedAt: null });
});
