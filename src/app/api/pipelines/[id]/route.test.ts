import { afterAll, expect, mock, spyOn, test } from "bun:test";

import { NextRequest } from "next/server";
import type { BriefWarning } from "@/lib/pipelines/briefWarnings";
import { soloBrowserSession } from "@/lib/agent/operatorSession";
import { internalServiceHeaders } from "@/lib/agent/operatorAuthority";
import { agentRegistry } from "@/lib/agent/registry";
import { emptyRepositoryEntry, updateForgeCache } from "@/lib/forge/cache";
import { laneState } from "@/components/kanban/cardState";
import { laneSummary } from "@/lib/boardSummary";
import { pipelineStateLabel } from "@/components/pipelines/pipelineModel";
import { translate } from "@/lib/i18n";

const pipeline = {
  id: "pipeline-1",
  project: "project-a",
  task: "read one pipeline",
  spec: "Return the full durable record.",
  stages: [{ id: "build", kind: "run", prompt: "Build the route", next: null, effectiveRole: { roleId: null, engine: "codex", model: null, effort: null, access: "read-write", promptScaffold: null } }],
  runs: [{
    stageId: "build",
    attempts: [{ attempt: 1, input: "Implement", output: "Complete", verdict: { status: "pass", findings: [] },
      effectiveRole: { roleId: "builder", engine: "codex", model: "historical-model", effort: "high", access: "read-write",
        promptScaffold: "Frozen instructions remain available in the full detail response." } }],
  }],
};
let detail = pipeline;
const closeReport = {
  status: "pending",
  stopped: [],
  pending: [{ stageId: "build", attempt: 1, conversationId: "conversation_stage_1", agentPath: null, paneId: null }],
  alreadyStopped: [],
  unconfirmed: [],
  acknowledged: [],
  reviewers: [],
  stillRunning: [],
  worktree: { dir: "/repo-pipeline-1", uncommitted: ["notes.md"], truncated: false },
};
const refusedClose = {
  ...closeReport,
  status: "settled",
  pending: [],
  stopped: [],
  stillRunning: [{ stageId: "build", attempt: 1, conversationId: "conversation_stage_1", agentPath: null, paneId: null, error: "host is unreachable" }],
};
let forwardedActor: unknown;
let patchCalls = 0;
let briefWarnings: BriefWarning[] = [];
mock.module("@/lib/pipelines/engine", () => ({
  getPipelines: () => ({ pipelines: [pipeline] }),
  getPipeline: (id: string) => {
    if (id === "pipeline-unreadable") throw new Error("pipeline registry unreadable");
    return id === pipeline.id ? detail : null;
  },
  createPipelineFromRequest: () => ({ pipeline, briefWarnings }),
  tickPipelines: async () => ({ pipelines: [], changed: false }),
  patchPipeline: async (id: string, body: unknown, _ports: unknown, actor: unknown) => {
    patchCalls++;
    forwardedActor = actor;
    if (id !== pipeline.id) return { error: "pipeline not found", status: 404 };
    if ((body as { repoDir?: string }).repoDir === "/blocked") {
      return { error: "Git metadata is not writable: /blocked/.git", status: 403, code: "git_metadata_unwritable", field: "repoDir", path: "/blocked/.git" };
    }
    if ((body as { expectedAttempt?: unknown }).expectedAttempt === -1) {
      return { error: "expectedAttempt must be an attempt number, or 0 for a stage with no attempt of its own yet", status: 400, field: "expectedAttempt" };
    }
    if ((body as { expectedStageDigest?: string }).expectedStageDigest === "0".repeat(64)) {
      return { error: "the stage changed since it was read; read it again before overriding it", status: 409, code: "STAGE_CHANGED", field: "expectedStageDigest" };
    }
    if ((body as { action?: string }).action === "close") {
      if ((body as { stageId?: string }).stageId === "stuck") {
        return { error: "could not stop stage build attempt 1", status: 409, close: refusedClose };
      }
      return { pipeline: { ...pipeline, body }, close: closeReport };
    }
    return { pipeline: { ...pipeline, body }, briefWarningCount: briefWarnings.length };
  },
}));

const { DELETE, GET, PATCH } = await import("./route");
const { pipelineRevision } = await import("@/lib/pipelines/store");
const { graphDigest, stageDigest } = await import("@/lib/pipelines/stageDigest");
const { GET: GET_COLLECTION, POST: POST_COLLECTION } = await import("../route");
const { registerPipelineTick } = await import("@/lib/pipelines/controllerSignal");
afterAll(registerPipelineTick(async () => {}));

test("pipeline GET returns the full record for a known id", async () => {
  const response = await GET(
    new NextRequest("http://127.0.0.1/api/pipelines/pipeline-1"),
    { params: Promise.resolve({ id: "pipeline-1" }) },
  );
  expect(response.status).toBe(200);
  /* #1695 C7 and graph slice 1: the stage digests and the plan's digest ride along, for guarded graph edits. */
  expect(await response.json()).toEqual({ ok: true, pipeline, revision: pipelineRevision(pipeline as never), stageDigests: { build: stageDigest(pipeline.stages[0] as never) }, graphDigest: graphDigest(pipeline.stages as never) });
});

test("the card and lane clear the publication wait only for a merged PR carrying the accepted head", async () => {
  const repository = "acme/widgets";
  const at = "2026-09-25T10:00:00Z";
  const head = "a".repeat(40);
  detail = Object.assign({}, pipeline, { state: "completed", createdAt: at, closedAt: at, taskIds: ["search"],
    baseRef: "b".repeat(40), lastPassedCommit: head, publication: "internal",
    workLinks: [{ kind: "pr", repository, number: 7, addedAt: at, addedBy: "operator" }] });
  try {
    for (const [state, headRefOid, delivered] of [["draft", head, false], ["merged", "c".repeat(40), false], ["merged", head, true]] as const) {
      updateForgeCache(cache => {
        cache.repositories[repository] = { ...emptyRepositoryEntry(), canonical: repository, prs: {
          "7": { state, headRefOid, url: `https://github.com/${repository}/pull/7`, headRefName: "topic", createdAt: at, checkedAt: at, closes: [] },
        } };
      });
      const response = await GET(new NextRequest(`http://127.0.0.1/api/pipelines/${pipeline.id}`), { params: Promise.resolve({ id: pipeline.id }) });
      expect(response.status).toBe(200);
      const row = (await response.json()).pipeline;
      expect(row.publishedCommit).toBeUndefined();
      expect(row.merge).toBeUndefined();
      expect(laneState(laneSummary(row)).owner).toBe(delivered ? "done" : "waiting");
      expect(pipelineStateLabel((key, params) => translate("en", key, params), row))
        .toBe(translate("en", delivered ? "pipelineState.completed" : "taskHistory.unpublished"));
    }
  } finally {
    detail = pipeline;
    updateForgeCache(cache => { delete cache.repositories[repository]; });
  }
});

test("pipeline GET only includes the publication retry challenge for a proven decision maker", async () => {
  const sha = "a".repeat(40);
  detail = Object.assign({}, pipeline, {
    srcConversationId: "conversation_creator", lastPassedCommit: sha, publicationRetryGate: { after: "failed" },
    delivery: { ownerId: pipeline.id, epoch: 1, target: { repository: pipeline.project, remote: "origin", branch: "topic" } },
  });
  const read = async (headers: Record<string, string>, query = "") => {
    const response = await GET(new NextRequest(`http://127.0.0.1/api/pipelines/${pipeline.id}${query}`, { headers }),
      { params: Promise.resolve({ id: pipeline.id }) });
    expect(response.status).toBe(200);
    return response.json();
  };
  const capability = { "x-llv-spawn-capability": "C".repeat(43) };
  const authenticated = spyOn(agentRegistry(), "conversationIdForSpawnCapabilityDigest").mockReturnValue(null);
  try {
    const operator = await read({ cookie: `llv_operator=${soloBrowserSession()}` });
    const { publicationRetryChallenge, ...ordinary } = operator;
    expect(publicationRetryChallenge).toMatch(/^[a-f0-9]{64}$/);
    const query = `?publicationRetrySha=${sha}`;
    for (const headers of [{}, internalServiceHeaders("mcp"), capability]) {
      expect(await read(headers, query)).toEqual(ordinary);
    }
    authenticated.mockReturnValue("conversation_other");
    expect(await read(capability)).toEqual(ordinary);
    authenticated.mockReturnValue("conversation_creator");
    expect(await read(capability, query)).toEqual(operator);
  } finally {
    authenticated.mockRestore();
    detail = pipeline;
  }
});

test("pipeline PATCH forwards a malformed guard's field without a code", async () => {
  const response = await PATCH(
    new NextRequest("http://127.0.0.1/api/pipelines/pipeline-1", {
      method: "PATCH",
      headers: { host: "127.0.0.1" },
      body: JSON.stringify({ action: "retry-stage", expectedStageId: "build", expectedAttempt: -1 }),
    }),
    { params: Promise.resolve({ id: "pipeline-1" }) },
  );
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({
    error: "expectedAttempt must be an attempt number, or 0 for a stage with no attempt of its own yet",
    field: "expectedAttempt",
  });
});

test("pipeline PATCH forwards a guard refusal's code and field", async () => {
  const response = await PATCH(
    new NextRequest("http://127.0.0.1/api/pipelines/pipeline-1", {
      method: "PATCH",
      headers: { host: "127.0.0.1" },
      body: JSON.stringify({ action: "override-stage", stageId: "build", prompt: "x", expectedStageDigest: "0".repeat(64) }),
    }),
    { params: Promise.resolve({ id: "pipeline-1" }) },
  );
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({
    error: "the stage changed since it was read; read it again before overriding it",
    code: "STAGE_CHANGED",
    field: "expectedStageDigest",
  });
});

test("pipeline GET returns 404 for an unknown id", async () => {
  const response = await GET(
    new NextRequest("http://127.0.0.1/api/pipelines/pipeline-missing"),
    { params: Promise.resolve({ id: "pipeline-missing" }) },
  );
  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ error: "pipeline not found" });
});

test("pipeline GET record matches the same id in the collection response", async () => {
  const store = await import("@/lib/pipelines/store");
  const list = spyOn(store, "loadPipelinesForList").mockReturnValue([pipeline] as never);
  try {
    const collection = await (await GET_COLLECTION(new NextRequest("http://127.0.0.1/api/pipelines"))).json() as { pipelines: Array<{ id: string }> };
    const response = await GET(
      new NextRequest("http://127.0.0.1/api/pipelines/pipeline-1"),
      { params: Promise.resolve({ id: "pipeline-1" }) },
    );
    const body = await response.json() as { pipeline: unknown };
    expect(body.pipeline).toEqual(collection.pipelines.find((candidate) => candidate.id === pipeline.id));
  } finally { list.mockRestore(); }
});

test("pipeline GET returns 500 when the registry is unreadable", async () => {
  const response = await GET(
    new NextRequest("http://127.0.0.1/api/pipelines/pipeline-unreadable"),
    { params: Promise.resolve({ id: "pipeline-unreadable" }) },
  );
  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({ error: "pipeline registry unreadable" });
});

test("pipeline PATCH accepts control and task-link actions", async () => {
  let ticks = 0;
  const unregister = registerPipelineTick(async () => { ticks += 1; });
  for (const action of ["start", "update-draft", "set-position", "add-stage", "remove-stage", "reorder-stage", "set-edge", "pause", "resume", "retry-stage", "skip-stage", "resolve-decision", "override-stage", "link-task", "unlink-task", "set-src", "delete", "close"]) {
    const response = await PATCH(
      new NextRequest("http://127.0.0.1/api/pipelines/pipeline-1", { method: "PATCH", headers: { host: "127.0.0.1" }, body: JSON.stringify({ action }) }),
      { params: Promise.resolve({ id: "pipeline-1" }) },
    );
    expect(response.status).toBe(200);
    await Promise.resolve();
  }
  expect(ticks).toBe(5);
  unregister();
});

test("pipeline DELETE discards a draft through the delete action", async () => {
  const response = await DELETE(
    new NextRequest("http://127.0.0.1/api/pipelines/pipeline-1", { method: "DELETE", headers: { host: "127.0.0.1" } }),
    { params: Promise.resolve({ id: "pipeline-1" }) },
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true, pipeline: { ...pipeline, body: { action: "delete" } } });
});

test("pipeline close forwards its host-teardown report on success and on refusal (#670)", async () => {
  const response = await PATCH(
    new NextRequest("http://127.0.0.1/api/pipelines/pipeline-1", { method: "PATCH", headers: { host: "127.0.0.1" }, body: JSON.stringify({ action: "close" }) }),
    { params: Promise.resolve({ id: "pipeline-1" }) },
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ ok: true, close: closeReport });

  const refused = await PATCH(
    new NextRequest("http://127.0.0.1/api/pipelines/pipeline-1", { method: "PATCH", headers: { host: "127.0.0.1" }, body: JSON.stringify({ action: "close", stageId: "stuck" }) }),
    { params: Promise.resolve({ id: "pipeline-1" }) },
  );
  expect(refused.status).toBe(409);
  expect(await refused.json()).toEqual({ error: "could not stop stage build attempt 1", close: refusedClose });
});

test("pipeline PATCH rejects unknown actions", async () => {
  const response = await PATCH(
    new NextRequest("http://127.0.0.1/api/pipelines/pipeline-1", { method: "PATCH", headers: { host: "127.0.0.1" }, body: JSON.stringify({ action: "branch" }) }),
    { params: Promise.resolve({ id: "pipeline-1" }) },
  );
  expect(response.status).toBe(400);
});

test("pipeline PATCH rejects non-object JSON", async () => {
  for (const body of ["null", "[]"]) {
    const response = await PATCH(
      new NextRequest("http://127.0.0.1/api/pipelines/pipeline-1", { method: "PATCH", headers: { host: "127.0.0.1" }, body }),
      { params: Promise.resolve({ id: "pipeline-1" }) },
    );
    expect(response.status).toBe(400);
  }
});

test.each(["resolve-decision", "skip-stage"])("%s PATCH attributes a verified browser session to the operator", async action => {
  forwardedActor = undefined;
  const response = await PATCH(
    new NextRequest("http://127.0.0.1/api/pipelines/pipeline-1", {
      method: "PATCH",
      headers: { host: "127.0.0.1", cookie: `llv_operator=${soloBrowserSession()}` },
      body: JSON.stringify({ action, actor: { kind: "agent", conversationId: "spoofed" } }),
    }),
    { params: Promise.resolve({ id: "pipeline-1" }) },
  );
  expect(response.status).toBe(200);
  expect(forwardedActor).toEqual({ kind: "operator" });
});

test.each(["anonymous", "service"])("skip PATCH without operator proof forwards no operator authority (%s)", async kind => {
  forwardedActor = undefined;
  const extraHeaders = kind === "service" ? internalServiceHeaders("mcp") : {};
  const response = await PATCH(new NextRequest("http://127.0.0.1/api/pipelines/pipeline-1", {
    method: "PATCH", headers: { host: "127.0.0.1", ...extraHeaders },
    body: JSON.stringify({ action: "skip-stage", actor: { kind: "operator" }, operatorCriticSkip: true }),
  }), { params: Promise.resolve({ id: "pipeline-1" }) });
  expect(response.status).toBe(200);
  expect(forwardedActor).toBeNull();
});

test("publish passes the admitted caller, which a custody acceptance authorizes", async () => {
  forwardedActor = undefined;
  const response = await PATCH(new NextRequest("http://127.0.0.1/api/pipelines/pipeline-1", { method: "PATCH", headers: { host: "127.0.0.1" },
    body: JSON.stringify({ action: "publish", acceptedSha: "a".repeat(40) }) }), { params: Promise.resolve({ id: "pipeline-1" }) });
  expect(response.status).toBe(200);
  expect(forwardedActor).toEqual({ kind: "operator" });
});

test.each(["anonymous", "service", "operator"])("replacement PR summary needs attributed HTTP authority (%s)", async kind => {
  const before = patchCalls;
  const headers = kind === "service" ? internalServiceHeaders("mcp")
    : kind === "operator" ? { cookie: `llv_operator=${soloBrowserSession()}` } : {};
  const response = await PATCH(new NextRequest("http://127.0.0.1/api/pipelines/pipeline-1", {
    method: "PATCH", headers: { host: "127.0.0.1", ...headers },
    body: JSON.stringify({ action: "publish", prSummary: "Summarize the fixture.", expectedRevision: "12345678" }),
  }), { params: Promise.resolve({ id: "pipeline-1" }) });
  expect(response.status).toBe(kind === "operator" ? 200 : 403);
  expect(patchCalls).toBe(before + (kind === "operator" ? 1 : 0));
});

test("skip PATCH preserves the authenticated agent despite a submitted operator claim", async () => {
  const authenticated = spyOn(agentRegistry(), "conversationIdForSpawnCapabilityDigest").mockReturnValue("conversation_skip_agent");
  forwardedActor = undefined;
  try {
    const response = await PATCH(new NextRequest("http://127.0.0.1/api/pipelines/pipeline-1", {
      method: "PATCH", headers: { host: "127.0.0.1", "x-llv-spawn-capability": "A".repeat(43) },
      body: JSON.stringify({ action: "skip-stage", actor: { kind: "operator" }, operatorCriticSkip: true }),
    }), { params: Promise.resolve({ id: "pipeline-1" }) });
    expect(response.status).toBe(200);
    expect(forwardedActor).toEqual({ kind: "agent", conversationId: "conversation_skip_agent", role: null });
  } finally { authenticated.mockRestore(); }
});

test.each([true, false])("skip PATCH attributes the HTTP caller by designated seat identity (seat=%s)", async isSeat => {
  const seatModule = await import("@/lib/orchestrator/seats");
  const seats = spyOn(seatModule, "activeOrchestratorSeats").mockReturnValue(isSeat
    ? [{ project: "project-a", conversationId: "conversation_http_actor", state: "active" } as never]
    : []);
  const authenticated = spyOn(agentRegistry(), "conversationIdForSpawnCapabilityDigest").mockReturnValue("conversation_http_actor");
  forwardedActor = undefined;
  try {
    const response = await PATCH(new NextRequest("http://127.0.0.1/api/pipelines/pipeline-1", {
      method: "PATCH", headers: { host: "127.0.0.1", "x-llv-spawn-capability": "B".repeat(43) },
      body: JSON.stringify({ action: "skip-stage" }),
    }), { params: Promise.resolve({ id: "pipeline-1" }) });
    expect(response.status).toBe(200);
    expect(forwardedActor).toEqual({ kind: "agent", conversationId: "conversation_http_actor", role: isSeat ? "orchestrator" : null,
      ...(isSeat ? { designatedSeat: true } : {}) });
  } finally { authenticated.mockRestore(); seats.mockRestore(); }
});

test("pipeline PATCH forwards repository-admission fields from final revalidation", async () => {
  const response = await PATCH(
    new NextRequest("http://127.0.0.1/api/pipelines/pipeline-1", {
      method: "PATCH",
      headers: { host: "127.0.0.1", cookie: `llv_operator=${soloBrowserSession()}` },
      body: JSON.stringify({ action: "update-draft", repoDir: "/blocked" }),
    }),
    { params: Promise.resolve({ id: "pipeline-1" }) },
  );
  expect(response.status).toBe(403);
  expect(await response.json()).toEqual({
    error: "Git metadata is not writable: /blocked/.git",
    code: "git_metadata_unwritable",
    field: "repoDir",
    path: "/blocked/.git",
  });
});

test("pipeline close forwards the operator's host acknowledgement to the engine (#670)", async () => {
  const response = await PATCH(
    new NextRequest("http://127.0.0.1/api/pipelines/pipeline-1", {
      method: "PATCH",
      headers: { host: "127.0.0.1" },
      body: JSON.stringify({ action: "close", acknowledgeHosts: true }),
    }),
    { params: Promise.resolve({ id: "pipeline-1" }) },
  );
  expect(response.status).toBe(200);
  /* The dismissal has to survive the route, or the operator's only way out of
     an unidentifiable pane never reaches the close. */
  expect(await response.json()).toMatchObject({
    ok: true,
    pipeline: { body: { action: "close", acknowledgeHosts: true } },
  });
});

test("apply-now passes the admitted operator actor into the pipeline mutation", async () => {
  const response = await PATCH(new NextRequest("http://127.0.0.1/api/pipelines/pipeline-1", { method: "PATCH", headers: { host: "127.0.0.1", "content-type": "application/json" }, body: JSON.stringify({ action: "override-stage", stageId: "build", model: "gpt-6.1-sol", applyNow: true }) }), { params: Promise.resolve({ id: "pipeline-1" }) });
  expect(response.status).toBe(200);
  expect(forwardedActor).toEqual({ kind: "operator" });
});


test("changing a draft root requires a session or verified MCP dispatch before the engine runs", async () => {
  const untrustedHeaders: Record<string, string>[] = [{}, { "sec-fetch-site": "same-origin" }, { "x-llv-internal-service": "mcp.invalid" }];
  for (const headers of untrustedHeaders) {
    const before = patchCalls;
    const response = await PATCH(new NextRequest("http://127.0.0.1/api/pipelines/pipeline-1", {
      method: "PATCH", headers: { host: "127.0.0.1", ...headers },
      body: JSON.stringify({ action: "update-draft", repoDir: "/private" }),
    }), { params: Promise.resolve({ id: "pipeline-1" }) });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining("verified session") });
    expect(patchCalls).toBe(before);
  }
  for (const headers of [{ cookie: `llv_operator=${soloBrowserSession()}` }, internalServiceHeaders("mcp")]) {
    const response = await PATCH(new NextRequest("http://127.0.0.1/api/pipelines/pipeline-1", {
      method: "PATCH", headers: { host: "127.0.0.1", ...headers },
      body: JSON.stringify({ action: "update-draft", repoDir: "/project" }),
    }), { params: Promise.resolve({ id: "pipeline-1" }) });
    expect(response.status).toBe(200);
  }
});

test("a draft root edit rechecks session authority after resolving route parameters", async () => {
  const previous = process.env.LLV_TOKEN;
  const request = new NextRequest("http://127.0.0.1/api/pipelines/pipeline-1", {
    method: "PATCH", headers: { host: "127.0.0.1", cookie: `llv_operator=${soloBrowserSession()}` },
    body: JSON.stringify({ action: "update-draft", repoDir: "/project" }),
  });
  // Resolve only when the handler awaits params, after its body has been read.
  const params = {
    then(resolve: (value: { id: string }) => void) {
      process.env.LLV_TOKEN = "changed-fixture-generation";
      resolve({ id: "pipeline-1" });
    },
  } as Promise<{ id: string }>;
  const before = patchCalls;
  try {
    const response = await PATCH(request, { params });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining("verified session") });
    expect(patchCalls).toBe(before);
  } finally {
    if (previous === undefined) delete process.env.LLV_TOKEN; else process.env.LLV_TOKEN = previous;
  }
});


test("pipeline PATCH only counts existing advisory reasons with a successful start", async () => {
  const restoreTick = registerPipelineTick(async () => {});
  briefWarnings = [{ stageId: "build", source: "prompt", reason: "acceptance-conflict", criterion: "tests pass", restriction: "tests excluded", message: "Assign the test dependency." }];
  try {
    const response = await PATCH(new NextRequest("http://127.0.0.1/api/pipelines/pipeline-1", {
      method: "PATCH", headers: { host: "127.0.0.1" }, body: JSON.stringify({ action: "start" }),
    }), { params: Promise.resolve({ id: "pipeline-1" }) });
    expect(response.status).toBe(200);
    const answer = await response.json();
    expect(answer).toMatchObject({ briefWarningCount: 1 });
    expect(answer).not.toHaveProperty("briefWarnings");
  } finally { briefWarnings = []; restoreTick(); }
});


test("pipeline POST carries advisory reasons with a successful draft admission", async () => {
  const restoreTick = registerPipelineTick(async () => {});
  briefWarnings = [{ stageId: "build", source: "prompt", reason: "acceptance-conflict", criterion: "tests pass", restriction: "tests excluded", message: "Assign the test dependency." }];
  try {
    const response = await POST_COLLECTION(new NextRequest("http://127.0.0.1/api/pipelines", {
      method: "POST", headers: { host: "127.0.0.1", cookie: `llv_operator=${soloBrowserSession()}` },
      body: JSON.stringify({ task: "Draft with advisory", autoStart: false, repoDir: "/repo", stages: [] }),
    }));
    expect(response.status).toBe(201);
    const answer = await response.json();
    expect(answer.briefWarnings).toEqual([{ stageId: "build", source: "prompt", reason: "acceptance-conflict",
      criterion: "tests pass", restriction: "tests excluded", messageIndex: 0 }]);
    expect(answer.briefWarningMessages).toEqual(["Assign the test dependency."]);
  } finally { briefWarnings = []; restoreTick(); }
});
