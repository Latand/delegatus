import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { FileEntry } from "@/lib/types";

/* Decision continuation drives real settlement and activation. Every port is a mock and the state directory is private to this
   file, so nothing here reaches a host, an account or the operator's registry. */
process.env.LLV_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "llv-decision-continuation-"));
const { createPipelineFromRequest, reportStageCompletion, tickPipelines, patchPipeline } = await import("./engine");
const { registerPipelineTick } = await import("./controllerSignal");
const { loadPipelines, savePipelines, pipelineRevision } = await import("./store");
const { viewerMcpBindings } = await import("@/lib/mcp/bindings");
const { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } = await import("@/lib/orchestrator/seats");
const { clearStoredSeatRecord } = await import("@/lib/orchestrator/seatStoreFixture");
const { createMcpToolService, FileMcpReceiptStore } = await import("@/lib/mcp/server");
type McpReceiptStore = import("@/lib/mcp/server").McpReceiptStore;
type ViewerMcpDomainDependencies = import("@/lib/mcp/bindings").ViewerMcpDomainDependencies;
type PipelinePorts = import("./engine").PipelinePorts;
type StageCompletionRequest = import("./engine").StageCompletionRequest;
type Pipeline = import("./types").Pipeline;

registerPipelineTick(async () => {});
afterAll(async () => {
  try { await (await import("@/lib/links/taskPageWorker")).shutdownTaskPageWorker(); }
  finally { fs.rmSync(process.env.LLV_STATE_DIR!, { recursive: true, force: true }); }
});

const HEAD = "48c739bbcc87b3244aee7fb0e2d1b3f8e312548f";
const PULL_REQUEST = '[{"url":"https://forge.example/repo/pull/1730","number":1730,"state":"OPEN"}]';
const agent = (conversationId: string) => ({ kind: "agent", role: "builder", conversationId }) as const;

function entry(pathname: string): FileEntry {
  return {
    path: pathname, root: "codex-sessions", name: path.basename(pathname), project: "viewer", title: "stage", engine: "codex",
    kind: "session", fmt: "codex", parent: null, mtime: 2_000, size: 10, activity: "idle", proc: null, pid: null,
    model: null, pendingQuestion: null, waitingInput: null,
  };
}

function harness() {
  const messages = new Map<string, { text: string; ts: number }>();
  const spawnedStages: string[] = [];
  const prompts: string[] = [];
  /* What the mocked worktree answers the server's own provenance reads. */
  const worktree = { status: "", knownPaths: "docs/report.html\0", pullRequest: PULL_REQUEST };
  const execCalls: string[] = [];
  /* Runs once, while the server is reading provenance and holds no lease. */
  let duringProvenance: (() => void) | null = null;
  let clock = 1_000_000;
  const ports: PipelinePorts = {
    exec: async (command, rawArgs) => {
      execCalls.push([command, ...rawArgs].join(" "));
      if (command === "timeout") {
        const race = duringProvenance;
        duringProvenance = null;
        race?.();
        const bounded = rawArgs.slice(rawArgs.findIndex((argument) => argument === "git" || argument === "gh"));
        if (bounded[0] === "gh") return { code: 0, stdout: worktree.pullRequest, stderr: "" };
        return (await ports.exec("git", bounded.slice(1), ""));
      }
      const args = rawArgs;
      if (args[0] === "remote" && args[1] === "get-url") return { code: 0, stdout: "https://forge.example/repo.git\n", stderr: "" };
      if (args.length === 1 && args[0] === "remote") return { code: 0, stdout: "origin\n", stderr: "" };
      if (args[0] === "-c" && args[2] === "remote" && args[3] === "-v") {
        const probe = /^remote\.([^=]+)\.url=(.*)$/.exec(args[1]!);
        if (probe) return { code: 0, stdout: `${probe[1]}\t${probe[2]} (fetch)\n${probe[1]}\t${probe[2]} (push)\n`, stderr: "" };
      }
      if (args[0] === "ls-remote") return { code: 0, stdout: `${HEAD}\trefs/heads/${loadPipelines()[0]?.branch}\n`, stderr: "" };
      if (args[0] === "status" && args[1] === "--porcelain") return { code: 0, stdout: worktree.status, stderr: "" };
      if (args[0] === "ls-files") return { code: 0, stdout: worktree.knownPaths, stderr: "" };
      if (args[0] === "rev-parse" && args[1] === "--git-dir") return { code: 0, stdout: ".git\n", stderr: "" };
      if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return { code: 0, stdout: "main\n", stderr: "" };
      if (args[0] === "branch" && args[1] === "--show-current") return { code: 0, stdout: `${loadPipelines()[0]?.branch ?? ""}\n`, stderr: "" };
      if (args[0] === "rev-parse") return { code: 0, stdout: `${HEAD}\n`, stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
    preflightRepo: (repoDir) => ({ ok: true, repoDir, gitCommonDir: path.join(repoDir, ".git"), worktreeParent: path.dirname(repoDir) }),
    roleLookup: (roleId) => roleId === "builder"
      ? { engine: "codex", model: "gpt-5.6-sol", effort: "medium", access: "read-write", promptScaffold: "Builder guidance" }
      : null,
    spawnReceipt: () => null,
    claimSpawnRetry: () => "claimed",
    spawnAgent: async (input, onReserved) => {
      spawnedStages.push(input.membership.stageId ?? "");
      prompts.push(input.prompt);
      const n = spawnedStages.length;
      await onReserved({ launchId: `launch-${n}`, conversationId: `conversation_stage_${n}`, accountId: "account-a" });
      return { launchId: `launch-${n}`, conversationId: `conversation_stage_${n}`, sessionId: `session-${n}`, transcript: `/codex/stage-${n}.jsonl`, paneId: `%${n}`, accountId: "account-a" };
    },
    paneAgentAlive: async () => true,
    stopStageAgent: async () => ({ outcome: "not-running" }),
    stopStagePane: async () => ({ outcome: "stopped" }),
    stageHostResident: async () => false,
    monotonicNow: () => Date.now(),
    worktreePresent: () => true,
    conversationAgentActive: async () => null,
    durableTurnEvidence: async (_engine, pathname) => {
      const message = messages.get(pathname);
      return message ? { turn: "terminal", message, lastRecordAt: message.ts } : null;
    },
    headCwd: () => loadPipelines()[0]?.worktreeDir ?? null,
    lastMessage: (item) => messages.get(item.path) ?? null,
    pathForConversation: (id) => {
      const n = /^conversation_stage_(\d+)$/.exec(id)?.[1];
      return n ? `/codex/stage-${n}.jsonl` : null;
    },
    sourcePathAllowed: (pathname) => pathname.startsWith("/codex/") && pathname.endsWith(".jsonl"),
    conversationIdForPath: (pathname) => {
      if (pathname === "/codex/creator.jsonl") return "conversation_creator";
      const n = /stage-(\d+)\.jsonl$/.exec(pathname)?.[1];
      return n ? `conversation_stage_${n}` : null;
    },
    pipelineAdoptionCandidates: () => [],
    patchFlow: () => ({}),
    closeFlow: async () => ({}),
    getFlow: () => null,
    projectForCwd: () => "viewer",
    now: () => new Date((clock += 1_000)).toISOString(),
  };
  /** Ends the turn of the stage spawned `n`th with whatever it left behind. */
  const endTurn = (n: number, text: string) => {
    const pathname = `/codex/stage-${n}.jsonl`;
    messages.set(pathname, { text, ts: clock + 100_000 });
    return entry(pathname);
  };
  const report = (n: number, request: StageCompletionRequest) =>
    reportStageCompletion(request, agent(`conversation_stage_${n}`), ports);
  return {
    ports, worktree, spawnedStages, prompts, endTurn, report, execCalls,
    raceDuringProvenance: (race: () => void) => { duringProvenance = race; },
  };
}

const stage = (id: string, next: string | null, extra: Record<string, unknown> = {}) =>
  ({ id, kind: "run", role: { roleId: "builder" }, prompt: `Do ${id}`, next, ...extra });

async function started(ports: PipelinePorts, stages: unknown[]): Promise<string> {
  savePipelines([]);
  const created = await createPipelineFromRequest({ task: "Graph slice 2", publication: "internal", spec: "AC", repoDir: "/repo", stages: stages as never, src: "/codex/creator.jsonl" }, ports);
  if (!created.pipeline) throw new Error(created.error);
  await tickPipelines([], ports); // provision
  await tickPipelines([], ports); // spawn the entry stage
  return created.pipeline.id;
}

const current = () => loadPipelines()[0]!;
const attemptsOf = (stageId: string) => current().runs.find((run) => run.stageId === stageId)!.attempts;

const manager = agent("conversation_creator");
const drainBefore = process.env.LLV_PIPELINE_ACTIVATION_DRAIN;
afterEach(() => {
  if (drainBefore === undefined) delete process.env.LLV_PIPELINE_ACTIVATION_DRAIN;
  else process.env.LLV_PIPELINE_ACTIVATION_DRAIN = drainBefore;
  delete process.env.LLV_PIPELINE_RESOLVE_DECISION;
});

async function parked() {
  const h = harness();
  const id = await started(h.ports, [stage("build", "verify"), stage("verify", null)]);
  await h.report(1, { verdict: "needs_decision", summary: "Which output format should I use?" });
  await tickPipelines([h.endTurn(1, "Awaiting an answer.")], h.ports);
  expect(current().state).toBe("needs_decision");
  const request = {
    action: "resolve-decision" as const, clientRequestId: "answer-format", answer: "Use Markdown.",
    expectedStageId: "build", expectedAttempt: 1, expectedRevision: pipelineRevision(current()),
  };
  return { ...h, id, request };
}

test.each(["0", "1"])("settled question -> fenced answer -> fresh attempt -> final output (drain %s)", async (mode) => {
  process.env.LLV_PIPELINE_ACTIVATION_DRAIN = mode;
  const h = await parked();
  const original = structuredClone(attemptsOf("build")[0]);
  // Neither an expired launch receipt nor an absent old host is needed for a fresh attempt.
  h.ports.spawnReceipt = () => null;
  h.ports.stageHostResident = async () => { throw new Error("must not inspect the old host"); };
  h.ports.stopStageAgent = async () => { throw new Error("must not stop the old host"); };
  h.ports.stopStagePane = async () => { throw new Error("must not stop the old pane"); };
  const execCount = h.execCalls.length;
  const result = await patchPipeline(h.id, h.request, h.ports, manager);
  expect(result.error).toBeUndefined();
  expect(result.decisionAnswer).toMatchObject({ stageId: "build", attempt: 1, nextAttempt: 2, question: "Which output format should I use?", answer: "Use Markdown." });
  expect(h.execCalls.length).toBe(execCount);
  expect(h.spawnedStages).toEqual(["build"]);
  expect(attemptsOf("build")[0]).toEqual(original);
  expect(attemptsOf("build")[1]).toMatchObject({ n: 2, state: "pending", decisionAnswerId: "answer-format" });
  // The retired conversation remains terminal even before its replacement launches.
  expect((await h.report(1, { verdict: "pass" })).code).toBe("STAGE_REPORT_SETTLED");
  h.ports.stageHostResident = async () => false;
  // A spawn callback may acquire the pipeline lease in BOTH modes.
  const spawn = h.ports.spawnAgent;
  h.ports.spawnAgent = async (...args) => {
    const { withPipelineMutation } = await import("./store");
    await withPipelineMutation(() => undefined);
    return spawn(...args);
  };
  await tickPipelines([], h.ports);
  expect(h.spawnedStages).toEqual(["build", "build"]);
  expect(h.prompts[1]).toContain("Which output format should I use?");
  expect(h.prompts[1]).toContain("Use Markdown.");
  expect(attemptsOf("build")[1]!.conversationId).not.toBe(original!.conversationId);
  const accepted = await h.report(2, { verdict: "pass", summary: "The Markdown report is complete." });
  expect(accepted.error).toBeUndefined();
  await tickPipelines([h.endTurn(2, "Done.")], h.ports);
  expect(current().cursor?.stageId).toBe("verify");
  // Restore the ordinary spawn stub; legacy launches still follow their existing opt-in policy.
  h.ports.spawnAgent = spawn;
  await tickPipelines([], h.ports);
  expect(h.spawnedStages).toEqual(["build", "build", "verify"]);
  expect(h.prompts[2]).toContain("The Markdown report is complete.");
  expect(h.prompts[2]).not.toContain("Which output format should I use?");
  expect(attemptsOf("build")[0]).toEqual(original);
});

test("identical replay returns its durable answer after restart and rollback without a second attempt", async () => {
  const h = await parked();
  const first = await patchPipeline(h.id, h.request, h.ports, manager);
  savePipelines(loadPipelines());
  process.env.LLV_PIPELINE_RESOLVE_DECISION = "0";
  const replay = await patchPipeline(h.id, h.request, h.ports, manager);
  expect(replay).toMatchObject({ replayed: true, decisionAnswer: first.decisionAnswer });
  expect(current().decisionAnswers).toHaveLength(1);
  expect(attemptsOf("build")).toHaveLength(2);
  expect((await patchPipeline(h.id, { ...h.request, answer: "Use HTML." }, h.ports, manager)).status).toBe(409);
  // Rollback continues draining already admitted work.
  await tickPipelines([], h.ports);
  expect(h.spawnedStages).toEqual(["build", "build"]);
});

/** Leave a real file receipt claimed at either crash boundary, then reopen it. */
async function interruptedAnswer(boundary: "before-admission" | "after-answer", patch = {}) {
  const h = await parked();
  const args = { ...h.request, ...patch, pipelineId: h.id };
  const filename = path.join(process.env.LLV_STATE_DIR!, `receipts-${h.id}.json`);
  const receipts = new FileMcpReceiptStore(filename);
  let admissions = 0;
  const bindingsFor = (conversationId = manager.conversationId) => {
    const dependencies: Partial<ViewerMcpDomainDependencies> = {
      readPipelineRecord: () => current(),
      patchPipeline: async (id, request, _ports, actor) => {
        admissions += 1;
        return patchPipeline(id, request, h.ports, actor);
      },
      callerAttribution: () => ({ kind: "manager", conversationId, role: "orchestrator" }),
    };
    return viewerMcpBindings(undefined, undefined, dependencies as ViewerMcpDomainDependencies);
  };
  const stoppedReceipts: McpReceiptStore = {
    claim: async (...input) => {
      const claimed = await receipts.claim(...input);
      if (boundary === "before-admission") throw new Error("simulated process exit after claim");
      return claimed;
    },
    complete: async () => { throw new Error("simulated process exit before response persistence"); },
  };
  await expect(createMcpToolService(bindingsFor(), stoppedReceipts).callTool("pipeline_action", args))
    .rejects.toThrow("simulated process exit");
  expect(admissions).toBe(boundary === "before-admission" ? 0 : 1);
  expect(current().decisionAnswers?.length ?? 0).toBe(boundary === "before-admission" ? 0 : 1);
  return {
    ...h, args,
    receiptContents: () => fs.readFileSync(filename, "utf8"),
    reopen: (conversationId?: string) => createMcpToolService(bindingsFor(conversationId), new FileMcpReceiptStore(filename)),
  };
}

test.each(["before-admission", "after-answer"] as const)("MCP restart %s recovers one durable answer and continuation", async (boundary) => {
  const h = await interruptedAnswer(boundary);
  const original = structuredClone(attemptsOf("build")[0]);
  const service = h.reopen();
  // Digest conflicts must not consume or replace the interrupted original request.
  for (const patch of [{ answer: "Use HTML." }, { expectedStageId: "verify" }, { expectedAttempt: 2 }, { expectedRevision: "0".repeat(64) }]) {
    expect(await service.callTool("pipeline_action", { ...h.args, ...patch }))
      .toMatchObject({ ok: false, code: "idempotency_conflict" });
  }
  const answer = await service.callTool("pipeline_action", h.args);
  expect(answer).toMatchObject({ ok: true, decisionAnswer: { clientRequestId: h.request.clientRequestId, stageId: "build", attempt: 1, nextAttempt: 2 } });
  expect(current().decisionAnswers).toHaveLength(1);
  expect(current().decisionAnswers![0]).toMatchObject({ answer: h.request.answer, actor: { kind: "agent", conversationId: manager.conversationId } });
  expect(attemptsOf("build")).toHaveLength(2);
  expect(attemptsOf("build")[0]).toEqual(original);
  expect(h.spawnedStages).toEqual(["build"]);
  expect(await h.reopen().callTool("pipeline_action", h.args)).toEqual({ ...answer, replayed: true });
  await tickPipelines([], h.ports);
  expect(h.spawnedStages).toEqual(["build", "build"]);
  expect(h.prompts[1]).toContain(h.request.answer);
  expect(await h.reopen().callTool("pipeline_action", h.args)).toEqual({ ...answer, replayed: true });
  expect(current().decisionAnswers).toHaveLength(1);
  expect(attemptsOf("build")).toHaveLength(2);
});

test.each(["before-admission", "after-answer"] as const)("MCP restart %s rechecks the server-attributed actor", async (boundary) => {
  const h = await interruptedAnswer(boundary);
  const before = current();
  const receiptBefore = h.receiptContents();
  const result = await h.reopen("conversation_other").callTool("pipeline_action", h.args);
  expect(result).toMatchObject({ ok: false });
  expect(result.error).toContain("only the pipeline creator conversation");
  expect(current()).toEqual(before);
  expect(h.receiptContents()).toBe(receiptBefore);
  const recovered = await h.reopen().callTool("pipeline_action", h.args);
  expect(recovered).toMatchObject({ ok: true });
  expect(await h.reopen().callTool("pipeline_action", h.args)).toEqual({ ...recovered, replayed: true });
  expect(current().decisionAnswers).toHaveLength(1);
  expect(attemptsOf("build")).toHaveLength(2);
  await tickPipelines([], h.ports);
  expect(h.spawnedStages).toEqual(["build", "build"]);
});

test("MCP completed replay refuses another actor without replacing the creator receipt", async () => {
  const h = await interruptedAnswer("after-answer");
  const completed = await h.reopen().callTool("pipeline_action", h.args);
  expect(completed).toMatchObject({ ok: true });
  const before = current();
  const receiptBefore = h.receiptContents();
  const refused = await h.reopen("conversation_other").callTool("pipeline_action", h.args);
  expect(refused).toMatchObject({ ok: false });
  expect(refused.error).toContain("only the pipeline creator conversation");
  expect(current()).toEqual(before);
  expect(h.receiptContents()).toBe(receiptBefore);
  expect(await h.reopen().callTool("pipeline_action", h.args)).toEqual({ ...completed, replayed: true });
  expect(current().decisionAnswers).toHaveLength(1);
  expect(attemptsOf("build")).toHaveLength(2);
  // Changing creator lineage cannot transfer the original caller's receipt.
  const changedOwner = current();
  changedOwner.srcConversationId = "conversation_other";
  savePipelines([changedOwner]);
  const newOwnerReplay = await h.reopen("conversation_other").callTool("pipeline_action", h.args);
  expect(newOwnerReplay).toMatchObject({ ok: false });
  expect(newOwnerReplay.error).toContain("different decision answer");
  expect(h.receiptContents()).toBe(receiptBefore);
});

test.each([
  { expectedStageId: "verify" }, { expectedAttempt: 2 }, { expectedRevision: "0".repeat(64) },
])("MCP restart before admission retains the pipeline fence %j", async (patch) => {
  const h = await interruptedAnswer("before-admission", patch);
  const before = current();
  const result = await h.reopen().callTool("pipeline_action", h.args);
  expect(result).toMatchObject({ ok: false, code: "STAGE_CHANGED", retryable: false });
  expect(current()).toEqual(before);
});

test("concurrent answers admit one winner under the same revision", async () => {
  const h = await parked();
  const replies = await Promise.all([
    patchPipeline(h.id, h.request, h.ports, manager),
    patchPipeline(h.id, { ...h.request, clientRequestId: "other-answer", answer: "Use HTML." }, h.ports, manager),
  ]);
  expect(replies.filter((reply) => reply.pipeline)).toHaveLength(1);
  expect(replies.filter((reply) => reply.status === 409)).toHaveLength(1);
  expect(attemptsOf("build")).toHaveLength(2);
  expect(current().decisionAnswers).toHaveLength(1);
});

test("wrong actor, stage, attempt, revision and missing fences leave the question unchanged", async () => {
  const h = await parked();
  const before = current();
  for (const actor of [null, agent("conversation_stage_1"), { kind: "agent", role: "orchestrator", conversationId: "conversation_other" } as const]) {
    expect((await patchPipeline(h.id, h.request, h.ports, actor)).status).toBe(403);
  }
  for (const patch of [{ expectedStageId: "verify" }, { expectedAttempt: 2 }, { expectedRevision: "0".repeat(64) }]) {
    expect((await patchPipeline(h.id, { ...h.request, ...patch }, h.ports, manager)).status).toBe(409);
  }
  for (const patch of [{ expectedRevision: undefined }, { expectedAttempt: undefined }, { expectedStageId: undefined }, { answer: " " }, { answer: "x".repeat(12_001) }, { clientRequestId: undefined }]) {
    expect((await patchPipeline(h.id, { ...h.request, ...patch }, h.ports, manager)).status).toBe(400);
  }
  expect(current()).toEqual(before);
});

test("disable blocks fresh admission and operational parks are not answerable questions", async () => {
  const h = await parked();
  process.env.LLV_PIPELINE_RESOLVE_DECISION = "0";
  expect((await patchPipeline(h.id, h.request, h.ports, manager)).status).toBe(409);
  delete process.env.LLV_PIPELINE_RESOLVE_DECISION;
  const pipeline = current();
  pipeline.runs[0]!.attempts[0]!.verdict = null;
  savePipelines([pipeline]);
  expect((await patchPipeline(h.id, { ...h.request, expectedRevision: pipelineRevision(current()) }, h.ports, manager)).status).toBe(409);
  expect(current().decisionAnswers).toBeUndefined();
});


test("a second question appends another answer and retains the original input and both settled attempts", async () => {
  const h = await parked();
  const pipeline = current();
  pipeline.runs[0]!.attempts[0]!.input = "The report must cover all three scenarios.";
  savePipelines([pipeline]);
  const firstRequest = { ...h.request, expectedRevision: pipelineRevision(current()) };
  expect((await patchPipeline(h.id, firstRequest, h.ports, { kind: "operator" })).error).toBeUndefined();
  await tickPipelines([], h.ports);
  await h.report(2, { verdict: "needs_decision", summary: "Include the appendix?" });
  await tickPipelines([h.endTurn(2, "Awaiting the appendix decision.")], h.ports);
  const history = structuredClone(attemptsOf("build"));
  const second = { ...h.request, clientRequestId: "answer-appendix", answer: "Include it.", expectedAttempt: 2, expectedRevision: pipelineRevision(current()) };
  expect((await patchPipeline(h.id, second, h.ports, manager)).error).toBeUndefined();
  expect(current().decisionAnswers).toHaveLength(2);
  expect(attemptsOf("build").slice(0, 2)).toEqual(history);
  await tickPipelines([], h.ports);
  expect(h.prompts[2]).toContain("The report must cover all three scenarios.");
  expect(h.prompts[2]).toContain("Use Markdown.");
  expect(h.prompts[2]).toContain("Include the appendix?");
  expect(h.prompts[2]).toContain("Include it.");
});

test("a rotated seat's successor preserves the answer and resumes its predecessor's parked lane", async () => {
  const h = await parked();
  const original = structuredClone(attemptsOf("build")[0]);
  const project = current().project;
  const now = "2026-10-02T14:28:00.000Z";
  try {
    for (const conversationId of ["conversation_creator", "conversation_successor"]) {
      const clientRequestId = `rotate-${conversationId}`;
      expect(beginOrchestratorSeatIntent({ project, clientRequestId, mode: "spawn", mandate: "Run the project", now }).kind).toBe("begun");
      expect(completeOrchestratorSeatIntent({ project, clientRequestId, conversationId, path: null, now }).kind).toBe("activated");
    }
    expect((await patchPipeline(h.id, h.request, h.ports, manager)).status).toBe(403);
    const answered = await patchPipeline(h.id, h.request, h.ports, agent("conversation_successor"));
    expect(answered.error).toBeUndefined();
    expect(answered.decisionAnswer?.actor).toEqual(agent("conversation_successor"));
    expect(attemptsOf("build")[0]).toEqual(original);
    expect(attemptsOf("build")).toHaveLength(2);
    await tickPipelines([], h.ports);
    expect(h.prompts[1]).toContain(h.request.answer);
    expect(current().decisionAnswers).toHaveLength(1);
    expect((await patchPipeline(h.id, h.request, h.ports, agent("conversation_successor"))).replayed).toBe(true);
  } finally {
    clearStoredSeatRecord();
  }
});

test("short decision revisions are stored whole, stale reads refuse and full-form replays work", async () => {
  const h = await parked();
  const full = h.request.expectedRevision;
  expect(await patchPipeline(h.id, { ...h.request, expectedRevision: "ffffffff" }, h.ports, manager)).toMatchObject({ code: "STAGE_CHANGED" });
  const accepted = await patchPipeline(h.id, { ...h.request, expectedRevision: full.slice(0, 8).toUpperCase() }, h.ports, manager);
  expect(accepted.error).toBeUndefined(); expect(accepted.decisionAnswer!.expectedRevision).toBe(full);
  expect((await patchPipeline(h.id, h.request, h.ports, manager)).replayed).toBe(true);
});


for (const mode of ["member", "owner", "revoked-before-persist", "store-lost-before-patch"] as const) test(`human decision on an installation pipeline carries durable workspace authority: ${mode}`, async () => {
  const { NextRequest } = await import("next/server");
  const { PATCH } = await import("@/app/api/pipelines/[id]/route");
  const { teamStore, resetTeamStoreForTests, teamStoreFile } = await import("@/lib/team/store");
  const { createWorkspace } = await import("@/lib/team/workspaces");
  const { mintSession } = await import("@/lib/team/sessions");
  const { AgentRegistry, agentRegistry, setAgentRegistryForTests } = await import("@/lib/agent/registry");
  const previousRegistry = agentRegistry();
  const previous = process.env.LLV_STATE_DIR;
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "workspace-decision-"));
  process.env.LLV_STATE_DIR = state; resetTeamStoreForTests();
  const registry = new AgentRegistry(path.join(state, "registry.json"));
  setAgentRegistryForTests(registry);
  try {
    const h = await parked();
    const store = teamStore(), at = "2026-10-20T09:00:00.000Z", workspaceId = `w_${"d".repeat(32)}`;
    const owner = { id: "m_owner", name: "Owner", role: "owner" as const, status: "active" as const, color: "teal" as const,
      telegram: null, createdAt: at, createdBy: "claim", revokedAt: null };
    const member = { ...owner, id: "m_member", name: "Member", role: "member" as const };
    store.insertMember(owner); store.insertMember(member);
    createWorkspace(store, owner, { id: workspaceId, name: "Workspace", projects: ["viewer"] });
    store.putWorkspaceMember(workspaceId, member.id, "member", owner.id, at);
    expect(current().workspace).toBeUndefined();
    const human = mode === "owner" ? owner : member;
    if (mode === "revoked-before-persist") {
      const now = h.ports.now;
      h.ports.now = () => { store.removeWorkspaceMember(workspaceId, member.id); return now(); };
      await expect(patchPipeline(h.id, h.request, h.ports, { kind: "operator" }, undefined, member.id)).rejects.toThrow("workspace access denied");
      expect(current().workspace).toBeUndefined();
      expect(current().decisionAnswers ?? []).toEqual([]);
      expect(attemptsOf("build")).toHaveLength(1);
      return;
    }
    const cookie = mintSession(store, human.id, "claim", { surface: "desktop", browser: "chrome" }).value;
    const request = new NextRequest(`http://localhost/api/pipelines/${h.id}`, { method: "PATCH",
      headers: { host: "localhost", "content-type": "application/json", cookie: `llv_member=${cookie}` }, body: JSON.stringify(h.request),
    });
    if (mode === "store-lost-before-patch") {
      const read = request.json.bind(request);
      request.json = async () => {
        const value = await read(); resetTeamStoreForTests();
        fs.renameSync(teamStoreFile(), path.join(state, "saved-team.sqlite"));
        return value;
      };
    }
    const response = await PATCH(request, { params: Promise.resolve({ id: h.id }) });
    const answer = await response.json();
    if (mode === "store-lost-before-patch") {
      expect(response.status).toBe(503); expect(answer.code).toBe("team_store_unavailable");
      expect(current().workspace).toBeUndefined(); expect(current().decisionAnswers ?? []).toEqual([]);
      expect(attemptsOf("build")).toHaveLength(1);
      return;
    }
    expect(response.status).toBe(200);
    expect(answer.ok).toBe(true);
    const expected = mode === "owner" ? undefined : { memberId: member.id, workspaceId };
    expect(current().workspace).toEqual(expected);
    const origin: import("@/lib/runtime/messageOrigin").MessageOrigin = expected ? { kind: "operator", teammate: true, teammateId: member.id } : { kind: "operator" };
    expect(current().decisionAnswers?.at(-1)).toMatchObject({
      actor: expected ? { kind: "member", memberId: member.id } : { kind: "operator" }, origin,
    });
    const child = (await import("node:child_process")).spawnSync(process.execPath, ["-e",
      `import { findPipelineRecord } from ${JSON.stringify(path.resolve("src/lib/pipelines/store.ts"))}; console.log(JSON.stringify(findPipelineRecord(${JSON.stringify(h.id)}).workspace ?? null));`],
      { env: process.env, encoding: "utf8" });
    expect(child.status).toBe(0); expect(JSON.parse(child.stdout.trim())).toEqual(expected ?? null);
    const workspaces: unknown[] = [];
    const spawn = h.ports.spawnAgent;
    h.ports.spawnAgent = async (...args) => { workspaces.push(args[0].workspace); expect(args[0].promptOrigin).toMatchObject({ ...origin, kind: "agent", role: "pipeline" }); return spawn(...args); };
    await tickPipelines([], h.ports);
    expect(workspaces).toEqual([expected]);
    expect(attemptsOf("build")[1]?.decisionAnswerId).toBe(h.request.clientRequestId);
    if (mode === "member") {
      store.removeWorkspaceMember(workspaceId, member.id);
      await expect(patchPipeline(h.id, h.request, h.ports, { kind: "operator" }, undefined, member.id))
        .rejects.toThrow("workspace access denied");
    }
  } finally {
    setAgentRegistryForTests(previousRegistry); registry.close();
    resetTeamStoreForTests(); process.env.LLV_STATE_DIR = previous;
    fs.rmSync(state, { recursive: true, force: true });
  }
});

/* #5088: the board's answer panel reads the record this engine wrote, and the
   operator's answer takes the same fences with no live seat. The project's
   designated seat here is a conversation nothing runs: the operator's answer
   never consults it. */
test("the board reads the engine's question, the operator answers it while the seat is dead, and the delivery follows the continuation", async () => {
  const { laneAnswerDelivery, laneQuestion } = await import("@/components/pipelines/laneQuestion");
  const { OPERATOR_PAUSE_RESUME_ACTOR } = await import("@/lib/pauseResumeActor");
  const h = await parked();
  const project = current().project;
  const now = "2026-12-14T23:35:30.000Z";
  try {
    expect(beginOrchestratorSeatIntent({ project, clientRequestId: "dead-seat", mode: "spawn", mandate: "Run the project", now }).kind).toBe("begun");
    expect(completeOrchestratorSeatIntent({ project, clientRequestId: "dead-seat", conversationId: "conversation_dead_seat", path: null, now }).kind).toBe("activated");
    const asked = laneQuestion(current())!;
    expect(asked).toMatchObject({ pipelineId: h.id, stage: { id: "build" }, attempt: 1, text: "Which output format should I use?" });
    const board = { action: "resolve-decision" as const, answer: "Use Markdown.", expectedStageId: asked.stage.id, expectedAttempt: asked.attempt };

    /* Another write lands after the board read the lane: its revision is refused and nothing is recorded. */
    const seen = pipelineRevision(current());
    const touched = current();
    touched.stateDetail = "the stage asked a question";
    savePipelines([touched]);
    const stale = await patchPipeline(h.id, { ...board, clientRequestId: "board-answer-stale", expectedRevision: seen }, h.ports, OPERATOR_PAUSE_RESUME_ACTOR);
    expect(stale).toMatchObject({ status: 409, code: "STAGE_CHANGED", field: "expectedRevision" });
    expect(current().decisionAnswers).toBeUndefined();
    expect(laneQuestion(current())).toMatchObject({ stage: { id: "build" }, attempt: 1 });

    const answered = await patchPipeline(h.id, { ...board, clientRequestId: "board-answer-1", expectedRevision: pipelineRevision(current()) }, h.ports, OPERATOR_PAUSE_RESUME_ACTOR);
    expect(answered.error).toBeUndefined();
    expect(answered.decisionAnswer).toMatchObject({ stageId: "build", attempt: 1, nextAttempt: 2, answer: "Use Markdown.", actor: { kind: "operator" } });
    expect(laneQuestion(current())).toBeNull();
    expect(laneAnswerDelivery(current())).toMatchObject({ state: "waiting", answer: { clientRequestId: "board-answer-1" }, stage: { id: "build" } });

    let duringSpawn: string | null = null;
    const spawn = h.ports.spawnAgent;
    h.ports.spawnAgent = async (...args) => {
      duringSpawn = laneAnswerDelivery(current())?.state ?? null;
      return spawn(...args);
    };
    await tickPipelines([], h.ports);
    expect(duringSpawn as string | null).toBe("starting");
    expect(h.prompts[1]).toContain("Use Markdown.");
    expect(laneAnswerDelivery(current())).toBeNull();
  } finally {
    clearStoredSeatRecord();
  }
});

test("resolve-decision retains the earlier attempt's merge of a published PR branch", async () => {
  const { fixture, NOW } = await import("./stageAttemptPush.fixture");
  const { prepareStageGitGuard, stageGitReceiptDirectory } = await import("@/lib/git/stageAttemptGuard");
  const { realExec } = await import("@/lib/workflows/provision");
  const { settleStageAttemptPush } = await import("./stageAttemptPush");
  const f = await fixture();
  const launch = "stage-proof-decision-child";
  try {
    await f.git(f.foreign, "commit", "--allow-empty", "-m", "other branch ancestor");
    await f.git(f.foreign, "commit", "--allow-empty", "-m", "other branch tip");
    await f.git(f.foreign, "push", "origin", "HEAD:refs/heads/other");
    await f.own("fetch", "origin", "other");
    await f.commit("first attempt output");
    await f.own("merge", "--no-ff", "-m", "integrate other branch", "FETCH_HEAD");
    const merge = await f.own("rev-parse", "HEAD");

    const h = await parked();
    const result = await patchPipeline(h.id, h.request, h.ports, manager);
    expect(result.error).toBeUndefined();
    await tickPipelines([], h.ports);
    expect(h.spawnedStages).toEqual(["build", "build"]);
    const resumed = current();
    const run = resumed.runs.find(item => item.stageId === "build")!;
    const [parent, child] = run.attempts;
    expect(parent.verdict?.status).toBe("needs_decision");
    expect(child.decisionAnswerId).toBe(h.request.clientRequestId);
    // Bind the controller's two attempts to the real Git fixture launches.
    Object.assign(parent, f.attempt, { completedAt: "2026-10-16T09:30:00.000Z" });
    Object.assign(child, { launchId: launch, startedAt: "2026-10-16T10:00:00.000Z" });
    f.pipeline.runs = [run];
    f.pipeline.decisionAnswers = resumed.decisionAnswers;
    Object.assign(f.env, await prepareStageGitGuard(launch, f.lane, realExec, child.startedAt!, async () => {}));
    const head = await f.commit("second attempt output");
    expect(await f.own("rev-parse", "HEAD^")).toBe(merge);
    expect(await settleStageAttemptPush(f.pipeline, child, realExec, NOW)).toBeNull();
    expect(await f.own("rev-parse", "HEAD")).toBe(head);

    await f.git(f.foreign, "push", "origin", "--delete", "other");
    expect(await settleStageAttemptPush(f.pipeline, child, realExec, NOW)).toMatchObject({
      ok: false, error: expect.stringContaining("was not created in the attempt worktree"),
    });
  } finally {
    fs.rmSync(stageGitReceiptDirectory(launch), { recursive: true, force: true });
    await f.close();
  }
});

test.each(["advanced", "advanced and merged again", "stale sibling name", "rebased sibling"] as const)(
  "resolve-decision retains the earlier attempt's merge of a branch that changed while it waited (%s)", async shape => {
    const { fixture, NOW } = await import("./stageAttemptPush.fixture");
    const { prepareStageGitGuard, stageGitReceiptDirectory } = await import("@/lib/git/stageAttemptGuard");
    const { realExec } = await import("@/lib/workflows/provision");
    const { settleStageAttemptPush } = await import("./stageAttemptPush");
    const f = await fixture();
    const launch = `stage-proof-decision-${shape.replaceAll(" ", "-")}`;
    const advance = async (label: string, ...branches: string[]) => {
      await f.git(f.foreign, "commit", "--allow-empty", "-m", label);
      await f.git(f.foreign, "push", "origin", ...branches.map(branch => `HEAD:refs/heads/${branch}`));
    };
    try {
      await advance("other branch tip", "other", ...(shape === "stale sibling name" || shape === "rebased sibling" ? ["renamed-away"] : []));
      await f.own("fetch", "origin");
      await f.commit("first attempt output");
      await f.own("merge", "--no-ff", "-m", "integrate other branch", "origin/other");

      const h = await parked();
      expect((await patchPipeline(h.id, h.request, h.ports, manager)).error).toBeUndefined();
      await tickPipelines([], h.ports);
      const resumed = current();
      const run = resumed.runs.find(item => item.stageId === "build")!;
      const [parent, child] = run.attempts;
      expect(child.decisionAnswerId).toBe(h.request.clientRequestId);
      Object.assign(parent, f.attempt, { completedAt: "2026-10-16T09:30:00.000Z" });
      Object.assign(child, { launchId: launch, startedAt: "2026-10-16T10:00:00.000Z" });
      f.pipeline.runs = [run];
      f.pipeline.decisionAnswers = resumed.decisionAnswers;
      if (shape === "stale sibling name") await f.git(f.foreign, "push", "origin", "--delete", "renamed-away");
      else if (shape === "rebased sibling") await f.git(f.foreign, "push", "--force", "origin", "HEAD^:refs/heads/renamed-away");
      else await advance("other branch moves on", "other");
      Object.assign(f.env, await prepareStageGitGuard(launch, f.lane, realExec, child.startedAt!, async () => {}));
      if (shape === "advanced and merged again") {
        await f.own("fetch", "origin");
        await f.own("merge", "--no-ff", "-m", "integrate other branch again", "origin/other");
      }
      const head = await f.commit("second attempt output");
      expect(await settleStageAttemptPush(f.pipeline, child, realExec, NOW)).toBeNull();
      await f.push();
      expect(await settleStageAttemptPush(f.pipeline, child, realExec, NOW)).toEqual({ ok: true, sha: head });
    } finally {
      fs.rmSync(stageGitReceiptDirectory(launch), { recursive: true, force: true });
      await f.close();
    }
  });

test.each(["own", "foreign"] as const)("resolve-decision proves an earlier attempt's %s commit by its receipt alone", async origin => {
  const { fixture, NOW } = await import("./stageAttemptPush.fixture");
  const { prepareStageGitGuard, stageGitReceiptDirectory } = await import("@/lib/git/stageAttemptGuard");
  const { realExec } = await import("@/lib/workflows/provision");
  const { settleStageAttemptPush } = await import("./stageAttemptPush");
  const f = await fixture();
  const launch = `stage-proof-decision-${origin}`;
  try {
    let earlier: string;
    if (origin === "own") earlier = await f.commit("first attempt output");
    else {
      await f.git(f.foreign, "commit", "--allow-empty", "-m", "foreign output");
      earlier = await f.git(f.foreign, "rev-parse", "HEAD");
      await f.own("fetch", f.foreign, "HEAD");
      await f.own("merge", "--ff-only", "FETCH_HEAD");
    }
    const h = await parked();
    expect((await patchPipeline(h.id, h.request, h.ports, manager)).error).toBeUndefined();
    await tickPipelines([], h.ports);
    const resumed = current();
    const run = resumed.runs.find(item => item.stageId === "build")!;
    const [parent, child] = run.attempts;
    expect(child.decisionAnswerId).toBe(h.request.clientRequestId);
    Object.assign(parent, f.attempt, { completedAt: "2026-10-16T09:30:00.000Z" });
    Object.assign(child, { launchId: launch, startedAt: "2026-10-16T10:00:00.000Z" });
    f.pipeline.runs = [run];
    f.pipeline.decisionAnswers = resumed.decisionAnswers;
    Object.assign(f.env, await prepareStageGitGuard(launch, f.lane, realExec, child.startedAt!, async () => {}));
    const head = await f.commit("second attempt output");
    await f.push();
    expect(await settleStageAttemptPush(f.pipeline, child, realExec, NOW)).toMatchObject(origin === "own" ? { ok: true, sha: head }
      : { ok: false, error: expect.stringContaining(`commit ${earlier} was not created in the attempt worktree`) });
    expect(await f.own("rev-parse", "HEAD")).toBe(head);
    expect(await f.git(f.remote, "rev-parse", "refs/heads/pipeline/proof")).toBe(head);
  } finally {
    fs.rmSync(stageGitReceiptDirectory(launch), { recursive: true, force: true });
    await f.close();
  }
});

// Exercise the real lane engine, including the production launch reservation.
// Stop at onReserved so a test can never start an external agent.
for (const writer of ["member", "agent", "editor", "draft", "decision", "legacy edit", "legacy answer"] as const) {
  const legacy = writer === "legacy edit" || writer === "legacy answer";
  const histories = ["owner first", "member first", "tie", "missing", "rotated seat", "member seat", "member launch"];
  if (writer === "legacy answer") histories.push("reserved");
  for (const phase of legacy ? ["waiting"] : ["waiting", "booting", "recovered"])
  for (const history of legacy ? ["unchanged", ...histories] : ["unchanged"])
  test.each(legacy && history === "unchanged" ? ["revoke", "narrow", "keep", "owner"] : ["revoke", "narrow"])(
    `stage order by ${writer} survives activation and journal replay, ${phase}${history === "unchanged" ? "" : `, ${history}`}: %s`, async mode => {
    const { defaultPipelinePorts } = await import("./engine");
    const { accountManager } = await import("@/lib/accounts/manager");
    const { agentRegistry, setAgentRegistryForTests } = await import("@/lib/agent/registry");
    const { migrationDeliveryFixture } = await import("@/test-helpers/migrationDelivery");
    const { grantQueueWorkspace } = await import("@/test-helpers/queueWorkspace");
    const { bindStructuredDeliveryQueue } = await import("@/lib/runtime/structuredDeliveryController");
    const { kickStructuredDeliveryQueue } = await import("@/lib/runtime/structuredDeliverySignal");
    const { spawnMessageOrigin } = await import("@/lib/runtime/structuredSpawn");
    const { revokeMember } = await import("@/lib/team/members");
    const { resetTeamStoreForTests, teamStore } = await import("@/lib/team/store");
    const previous = process.env.LLV_STATE_DIR, priorRegistry = agentRegistry();
    const previousCli = process.env.LLV_CODEX_BINARY;
    const f = migrationDeliveryFixture("claude");
    process.env.LLV_STATE_DIR = path.join(f.root, "state");
    process.env.LLV_CODEX_BINARY = path.join(f.root, "codex");
    fs.writeFileSync(process.env.LLV_CODEX_BINARY, "#!/bin/sh\ntest \"$3 $4\" = 'mcp list' || exit 64\necho '[]'\n", { mode: 0o700 });
    resetTeamStoreForTests();
    setAgentRegistryForTests(f.registry);
    const resolve = spyOn(accountManager, "resolveProjectSpawn").mockImplementation(() => ({ kind: "available", account: {
      engine: "codex", accountId: "account-a", kind: "managed", home: f.root, transcriptRoot: f.root, env: { NODE_ENV: "test" },
    } }));
    try {
      const store = teamStore(), at = "2026-01-01T00:00:00.000Z";
      for (const role of ["member", "owner"] as const) store.insertMember({ id: "m_" + role, name: role,
        role, status: "active", color: "teal", telegram: null, createdAt: at, createdBy: "claim", revokedAt: null });
      grantQueueWorkspace(f.root);
      store.insertWorkspaceProject({ project: "viewer", workspaceId: "w_queue", addedAt: at, addedBy: "m_owner" });
      const confirm = history === "tie" || history === "missing" || history === "reserved";
      const owner = mode === "owner" || history === "owner first" || history === "rotated seat";
      if (confirm) {
        const { updateOperatorSettings } = await import("@/lib/operator/settings");
        updateOperatorSettings({ locale: mode === "revoke" ? "uk" : "en" }, at);
      }
      const author = owner ? "m_owner" : "m_member";
      const editorId = history === "rotated seat" ? "conversation_editor" : f.conversation.id;
      const recordHistory = (conversationId: string, written: string) => {
        const say = (memberId: string, clientMessageId: string, at: string) => {
          store.recordMessageAuthor({ clientMessageId, conversationId, memberId, at, textDigest: null });
          store.admitConversationMember(conversationId, memberId);
          store.recordTurnInput(conversationId, memberId !== "m_owner", memberId);
        };
        if (history === "missing" || history === "reserved") return;
        const workspace = { memberId: "m_member", workspaceId: "w_queue" };
        if (history === "member launch") {
          const lookup = f.registry.conversation.bind(f.registry);
          spyOn(f.registry, "conversation").mockImplementation(id => {
            const row = lookup(id === conversationId ? f.conversation.id : id);
            if (!row || id !== conversationId) return row;
            const bound = structuredClone(row);
            bound.generations.at(-1)!.launchProfile.workspace = workspace;
            return bound;
          });
        }
        if (history === "member seat" || history === "rotated seat") {
          const designate = (id: string, now: string) => {
            const intent = { project: "viewer", clientRequestId: id, conversationId: id, now };
            expect(beginOrchestratorSeatIntent({ ...intent, mandate: "Run the project", mode: "existing",
              ...(history === "member seat" ? { workspace } : {}) }).kind).toBe("begun");
            expect(completeOrchestratorSeatIntent({ ...intent, path: null }).kind).toBe("activated");
          };
          designate(conversationId, new Date(Date.parse(written) - 1).toISOString());
          if (history === "rotated seat") designate("conversation_successor", new Date(Date.parse(written) + 1).toISOString());
        }
        const other = owner ? "m_member" : "m_owner";
        const fixed = history === "member launch" || history === "member seat" || history === "rotated seat";
        say(fixed ? other : author, "first", written);
        if (!fixed && history !== "unchanged") say(other, "second",
          history === "tie" ? written : new Date(Date.parse(written) + 1).toISOString());
      };
      store.admitConversationMember(f.conversation.id, author);
      const decision = writer === "decision" || writer === "legacy answer" ? await parked() : null;
      const { ports } = decision ?? harness();
      const launches: Parameters<PipelinePorts["spawnAgent"]>[0][] = [];
      const simulate = ports.spawnAgent;
      ports.spawnAgent = async (...args) => { launches.push(args[0]); return simulate(...args); };
      if (writer === "legacy answer" && decision) {
        store.admitConversationMember(manager.conversationId, author);
        const answer = await patchPipeline(decision.id, decision.request, ports, manager);
        expect(answer.decisionAnswer?.actor).toEqual(manager);
        if (history === "reserved") {
          ports.structuredDeliveryPublication = () => attemptsOf("build").at(-1)?.activation ? "unbound" : "ready";
          await tickPipelines([], ports);
          ports.structuredDeliveryPublication = () => "ready";
          expect(attemptsOf("build").at(-1)?.activation?.phase).toBe("reserved");
        }
        const lane = structuredClone(current());
        recordHistory(manager.conversationId, lane.decisionAnswers![0]!.at);
        delete lane.decisionAnswers![0]!.origin;
        delete lane.cursor!.inputOrigin;
        const pending = lane.runs[0]!.attempts.at(-1)!;
        delete pending.inputOrigin;
        if (pending.activation) delete pending.activation.input.promptOrigin;
        savePipelines([lane]);
      } else if (decision) {
        const answer = await patchPipeline(decision.id, decision.request, ports, { kind: "operator" }, undefined, "m_member");
        expect(answer.decisionAnswer?.actor).toEqual({ kind: "member", memberId: "m_member" });
        expect(attemptsOf("build").at(-1)?.inputOrigin).toEqual(answer.decisionAnswer?.origin);
      } else {
        const result = await createPipelineFromRequest({ task: "Verify delivery", autoStart: writer !== "draft" && !legacy, publication: "internal", repoDir: "/repo",
          stages: [stage("build", "verify", { promptOrigin: { kind: "operator" } }), stage("verify", null)] as never,
          src: "/codex/creator.jsonl" }, ports, writer === "agent"
          ? { briefer: { kind: "agent", conversationId: f.conversation.id } }
          : { workspaceMemberId: writer === "member" ? "m_member" : "m_owner" });
        if (!result.pipeline) throw new Error(result.error);
        if (writer === "editor") {
          const edit = await patchPipeline(result.pipeline.id, { action: "override-stage", stageId: "build", prompt: "Check the edited order" },
            ports, { kind: "operator" }, undefined, "m_member");
          expect(edit.error).toBeUndefined();
          expect(current().stages[1]?.promptOrigin).toEqual({ kind: "operator" });
        }
        if (writer === "legacy edit") {
          const id = result.pipeline.id;
          expect((await patchPipeline(id, { action: "override-stage", stageId: "build", prompt: "Check the edited order" },
            ports, agent(editorId))).error).toBeUndefined();
          // A later runtime edit must not replace the author of the prompt.
          expect((await patchPipeline(id, { action: "override-stage", stageId: "build", effort: "high" },
            ports, { kind: "operator" })).error).toBeUndefined();
          const lane = structuredClone(current());
          recordHistory(editorId, lane.graphEdits![0]!.at);
          delete lane.stages[0]!.promptOrigin;
          savePipelines([lane]);
          expect((await patchPipeline(id, { action: "start" }, ports, { kind: "operator" })).error).toBeUndefined();
        } else if (writer === "draft") {
          const pipelineId = result.pipeline.id;
          expect((await patchPipeline(pipelineId, { action: "update-draft", spec: "Unattributed" }, ports)).status).toBe(403);
          const dependencies: Partial<ViewerMcpDomainDependencies> = {
            readPipelineRecord: () => current(),
            patchPipeline: (id, req, _ports, ...rest) => patchPipeline(id, req, ports, ...rest),
            callerAttribution: () => ({ kind: "worker", conversationId: f.conversation.id, role: "builder" }) as never,
          };
          await viewerMcpBindings(undefined, undefined, dependencies as ViewerMcpDomainDependencies).pipeline_action!(
            { pipelineId, action: "update-draft", spec: "Verify the edited spec", clientRequestId: "edit" } as never, undefined as never);
          expect(current().specOrigin?.teammateId).toBe("m_member");
          store.admitConversationMember(f.conversation.id, "m_owner");
          expect((await patchPipeline(pipelineId, { action: "start" }, ports, { kind: "operator" })).error).toBeUndefined();
        } else expect(current().stages[0]?.promptOrigin?.teammateId).toBe("m_member");
        await tickPipelines([], ports);
      }
      if (!legacy) store.admitConversationMember(f.conversation.id, "m_owner");
      for (let pass = 0; !launches.length && pass < 3; pass++) await tickPipelines([], ports);
      if (confirm) {
        const { laneQuestion } = await import("@/components/pipelines/laneQuestion");
        expect(launches).toHaveLength(0);
        const waiting = current(), question = laneQuestion(waiting);
        expect(question?.text).toContain(decision ? "Use Markdown." : "Check the edited order");
        expect(question?.text).not.toContain("\n");
        const answer = mode === "revoke" ? "Підтверджую" : "Confirm";
        expect(question?.text).toContain(answer);
        const request = { action: "resolve-decision" as const, answer, clientRequestId: "confirm-text",
          expectedStageId: "build", expectedAttempt: question!.attempt, expectedRevision: pipelineRevision(waiting) };
        const operator = { kind: "operator" as const };
        expect((await patchPipeline(waiting.id, request, ports, operator, undefined, "m_member")).status).toBe(403);
        expect((await patchPipeline(waiting.id, request, ports, manager)).status).toBe(403);
        expect((await patchPipeline(waiting.id, request, ports, operator, undefined, undefined, false)).status).toBe(403);
        expect((await patchPipeline(waiting.id, { ...request, answer: "No" }, ports, operator)).status).toBe(409);
        expect((await patchPipeline(waiting.id, { action: "retry-stage" }, ports, operator)).status).toBe(409);
        expect(launches).toHaveLength(0);
        expect(f.host.ledger.writes).toEqual([]);
        // The controller which accepts confirmation exits before the next tick.
        const child = Bun.spawn([process.execPath, "-e", `
          import { patchPipeline } from "./src/lib/pipelines/engine";
          const result = await patchPipeline(${JSON.stringify(waiting.id)}, ${JSON.stringify(request)},
            { now: () => "${ports.now()}" }, { kind: "operator" });
          if (!result.decisionAnswer || result.replayed) throw new Error(result.error ?? "confirmation missing");
        `], { stderr: "pipe" });
        const stderr = await new Response(child.stderr).text();
        expect(await child.exited, stderr).toBe(0);
        expect((await patchPipeline(waiting.id, request, ports, operator)).replayed).toBe(true);
        expect((await patchPipeline(waiting.id, { ...request, clientRequestId: "repeat" }, ports, operator)).status).toBe(409);
        for (let pass = 0; pass < 4; pass++) await tickPipelines([], ports);
        expect((await patchPipeline(waiting.id, request, ports, operator)).replayed).toBe(true);
      }
      expect(launches.length, JSON.stringify([current().state, current().stateDetail, current().cursor])).toBe(1);
      const input = launches[0]!;
      expect(input.promptOrigin).toMatchObject({ kind: "agent", role: "pipeline" });
      // The creator is back on an owner turn when the reservation reads its workspace.
      if (writer === "legacy answer") store.admitConversationMember(manager.conversationId, "m_owner");
      if (decision) expect(input.prompt).toContain("Use Markdown.");
      if (writer === "editor" || writer === "legacy edit") expect(input.prompt).toContain("Check the edited order");
      const adapter = defaultPipelinePorts();
      const stop = new Error("reservation recorded");
      await expect(adapter.spawnAgent({ ...input, cwd: f.root, parentPath: null }, () => { throw stop; })).rejects.toThrow(stop.message);
      const receipt = f.registry.spawnReceiptForClientAttempt(input.clientAttemptId)!;
      const origin = spawnMessageOrigin(receipt);
      expect(origin).toEqual(input.promptOrigin!);
      let busy = true;
      const health = f.host.health.bind(f.host);
      f.host.health = async () => ({ ...await health(), status: busy ? "active" : "idle", activeTurnRef: busy ? "busy" : null });
      const { runtimeJournalClient } = await import("@/lib/runtime/startupRecipient.fixture");
      const client = { ...f.client, ...runtimeJournalClient(f.journal) };
      const bind = () => bindStructuredDeliveryQueue([{ key: f.key, host: f.host }], { registry: f.registry, client,
        hostlessSettleIntervalMs: 0, watchdogIntervalMs: 0, settlementSweepMs: 0 });
      const lose = () => mode === "revoke" || mode === "owner"
        ? revokeMember(store, store.member("m_owner")!, store.member("m_member")!, Date.UTC(2026, 1, 1))
        : store.removeWorkspaceMember("w_queue", "m_member");
      if (phase === "booting") lose();
      await bind();
      const operations = ["stage"];
      f.journal.executeOperation({ kind: "send", text: input.prompt, origin, policy: "queue",
        conversationId: f.conversation.id, operationId: "stage", idempotencyKey: "stage" });
      if (writer === "decision") {
        const answer = current().decisionAnswers!.at(-1)!;
        const clients = await import("@/lib/runtime/client");
        const socket = process.env.LLV_RUNTIME_HOST_SOCKET;
        process.env.LLV_RUNTIME_HOST_SOCKET = path.join(f.root, "fixture.sock");
        const spy = spyOn(clients, "runtimeHostClient").mockReturnValue(client);
        try {
          const key = "continue-stage";
          expect(await adapter.resumeSeveredTurn!({ conversationId: f.conversation.id,
            transcriptPath: f.conversation.generations.at(-1)!.path, policy: "queue",
            clientMessageId: key, origin: answer.origin, text: answer.answer, cwd: f.root })).toBe(true);
          const held = f.registry.deliveryAdmissionForKey(f.conversation.id, key);
          if (held.outcome !== "admitted") throw new Error("missing continuation");
          const snapshot = f.registry.deliverySnapshotForOperation(held.operationId);
          expect(snapshot.deliveryOperationOwners[held.operationId].command.origin?.teammateId).toBe("m_member");
          operations.push(held.operationId);
        } finally {
          spy.mockRestore();
          if (socket === undefined) delete process.env.LLV_RUNTIME_HOST_SOCKET; else process.env.LLV_RUNTIME_HOST_SOCKET = socket;
        }
      }
      await kickStructuredDeliveryQueue();
      if (phase !== "booting") {
        for (const id of operations) expect(f.journal.operationResult(id)?.receipt.status).toBe("queued");
        if (phase === "recovered") await bindStructuredDeliveryQueue([], { client: null });
        if (mode !== "keep") lose();
      }
      busy = false;
      if (phase === "recovered") await bind();
      await kickStructuredDeliveryQueue();
      if (mode === "keep" || owner || confirm) {
        expect(f.journal.operationResult("stage")?.receipt.status).toBe("delivered");
        expect(f.host.ledger.writes).toHaveLength(1);
      } else {
        for (const id of operations) expect(f.journal.operationResult(id)?.receipt).toMatchObject({ status: "failed", reason: "message-author-access-lost" });
        expect(f.host.ledger.writes).toEqual([]);
      }
      if (writer === "draft") expect(input.promptOrigin?.contributors).toContain("m_member");
      else expect(input.promptOrigin?.teammateId).toBe(owner || confirm ? undefined : "m_member");
    } finally {
      resolve.mockRestore();
      if (previousCli === undefined) delete process.env.LLV_CODEX_BINARY; else process.env.LLV_CODEX_BINARY = previousCli;
      setAgentRegistryForTests(priorRegistry);
      resetTeamStoreForTests();
      process.env.LLV_STATE_DIR = previous;
      await f.cleanup();
    }
  }, 60000);
}
