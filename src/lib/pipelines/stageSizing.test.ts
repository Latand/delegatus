import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { afterAll, beforeEach, expect, test } from "bun:test";

/* docs/design/model-sizing-tiers.md §2 at the pipeline seams, on a throwaway
   state directory: who briefed a create or a graph edit decides whether a
   trivial or light stage is admitted. Nothing here launches a process. */
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-stage-sizing-"));
process.env.LLV_STATE_DIR = path.join(sandbox, "state");
process.env.LLV_STRUCTURED_HOSTS = "0";
process.env.HOME = path.join(sandbox, "home");
fs.mkdirSync(process.env.LLV_STATE_DIR, { recursive: true });
fs.mkdirSync(process.env.HOME, { recursive: true });
afterAll(() => fs.rmSync(sandbox, { recursive: true, force: true }));

const { createPipelineFromRequest, defaultPipelinePorts } = await import("./engine");
const { patchPipeline } = await import("./operatorPatch.fixture");
const { pipelineAcknowledgement } = await import("@/lib/mcp/compactAnswers");
const { savePipelines } = await import("./store");
const { ROLE_DEFAULTS } = await import("@/lib/roles/defaults");
type PipelinePorts = import("./engine").PipelinePorts;
type LaunchRuntime = import("@/lib/roles/sizing").LaunchRuntime;

const REPO = path.join(sandbox, "repo");
fs.mkdirSync(REPO, { recursive: true });
execFileSync("git", ["init", "--quiet", "-b", "main", REPO]);
execFileSync("git", ["commit", "--allow-empty", "--no-gpg-sign", "-m", "fixture"], {
  cwd: REPO,
  env: { ...process.env, GIT_AUTHOR_NAME: "Fixture", GIT_COMMITTER_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture", GIT_COMMITTER_EMAIL: "fixture", GIT_AUTHOR_DATE: "2026-11-11T00:00:00Z", GIT_COMMITTER_DATE: "2026-11-11T00:00:00Z" },
});

/* Two seats, told apart by the transcript they create from. */
const SONNET_SEAT = { src: path.join(sandbox, "sonnet-seat.jsonl"), conversationId: "conversation_sonnet_seat" };
const OPUS_SEAT = { src: path.join(sandbox, "opus-seat.jsonl"), conversationId: "conversation_opus_seat" };
const RUNTIMES: Record<string, LaunchRuntime> = {
  [SONNET_SEAT.conversationId]: { engine: "claude", model: "claude-sonnet-5" },
  [OPUS_SEAT.conversationId]: { engine: "claude", model: "opus" },
};

function ports(): PipelinePorts {
  return {
    ...defaultPipelinePorts(),
    preflightRepo: () => ({ ok: true, repoDir: REPO, gitCommonDir: path.join(REPO, ".git"), worktreeParent: sandbox }),
    projectForCwd: () => "project-atlas",
    allowedAccountIds: () => null,
    engineReadiness: () => "connected",
    sourcePathAllowed: (pathname) => pathname === SONNET_SEAT.src || pathname === OPUS_SEAT.src,
    conversationIdForPath: (pathname) => [SONNET_SEAT, OPUS_SEAT].find((seat) => seat.src === pathname)?.conversationId ?? null,
    conversationRuntime: (conversationId) => RUNTIMES[conversationId] ?? null,
    spawnAgent: async () => { throw new Error("no stage may spawn in this suite"); },
  };
}

type CreatePipelineRequest = import("./types").CreatePipelineRequest;
type StageInput = CreatePipelineRequest["stages"][number];

function trivialLane(src: string | undefined, overrides: { build?: Partial<StageInput>; review?: Partial<StageInput> } = {}): CreatePipelineRequest {
  const build: StageInput = { id: "build", kind: "run", role: { roleId: "builder", params: { size: "trivial", domain: "frontend" } }, prompt: "Change the label to Save", next: "review", ...overrides.build };
  return {
    task: "Fix the label on the settings button",
    repoDir: REPO,
    autoStart: false as const,
    ...(src ? { src } : {}),
    stages: [
      build,
      { id: "review", kind: "run", role: { roleId: "reviewer", params: { size: "trivial" } }, prompt: "Review the label change", next: null, onFail: { to: "review-fix", maxRounds: 1, onExhausted: "park" }, ...overrides.review },
      { id: "review-fix", kind: "run", role: { roleId: "builder", params: { ...build.role?.params, mode: "apply-fixes" } }, prompt: "Address the review findings", next: "review" },
    ],
  };
}

beforeEach(() => savePipelines([]));

/* #3902: the seat's short shape uses the normal runtime rows. These tests
   exercise creation and graph edits through the real controller; the durable
   creation-class fields belong to #3900. No stage is launched here. */
function narrowLane(ui: boolean): CreatePipelineRequest {
  const builder = ROLE_DEFAULTS.find((role) => role.id === "builder")!.config;
  return {
    task: "Correct the settings label",
    spec: "Class: narrow. Exact label and acceptance pinned; few expected lines; no money, access or data migration.",
    repoDir: REPO,
    autoStart: false,
    src: SONNET_SEAT.src,
    stages: [
      { id: "build", kind: "run", role: { roleId: "builder", params: { size: "normal", domain: ui ? "frontend" : "general" } }, ...builder, serviceTier: "standard", prompt: "Change the requested label and check its acceptance.", next: "review" },
      { id: "review", kind: "run", role: { roleId: "reviewer", params: { size: "normal" } }, ...(ui ? { engine: "claude" as const, model: "opus", effort: "high" } : {}), prompt: "Review the change against its acceptance.", next: ui ? "visual" : null },
      ...(ui ? [{ id: "visual", kind: "run" as const, role: { roleId: "visual-critic" as const }, prompt: "Lane declared narrow before launch. Check the changed label state on the phone in Ukrainian dark and desktop in English light.", next: null }] : []),
    ],
  };
}

for (const ui of [false, true]) {
  test(`a narrow ${ui ? "UI" : "non-UI"} shape keeps the standard builder and full reviewer without adding a brief or fix`, async () => {
    const created = await createPipelineFromRequest(narrowLane(ui), ports(), { briefer: { kind: "agent", conversationId: SONNET_SEAT.conversationId } });
    expect(created.error).toBeUndefined();
    const stages = created.pipeline!.stages;
    expect(stages.map((stage) => stage.role?.roleId)).toEqual(ui ? ["builder", "reviewer", "visual-critic"] : ["builder", "reviewer"]);
    expect(stages.map((stage) => stage.next)).toEqual(ui ? ["review", "visual", null] : ["review", null]);
    const builder = ROLE_DEFAULTS.find((role) => role.id === "builder")!.config;
    expect(stages[0]!.effectiveRole).toMatchObject({ ...builder, serviceTier: "standard", access: "read-write" });
    expect(stages[1]!.effectiveRole).toMatchObject(ui ? { engine: "claude", model: "opus", effort: "high", access: "read-only" } : { ...ROLE_DEFAULTS.find((role) => role.id === "reviewer")!.config, access: "read-only" });
    expect(stages.every((stage) => !stage.onFail)).toBe(true);
    if (ui) expect(stages[2]!.effectiveRole.access).toBe("read-only");
  });
}

test("shortening a lane does not admit a Sonnet normal-size reviewer", async () => {
  const request = narrowLane(false);
  Object.assign(request.stages[1]!, { engine: "claude", model: "sonnet", effort: "high" });
  const created = await createPipelineFromRequest(request, ports(), { briefer: { kind: "agent", conversationId: SONNET_SEAT.conversationId } });
  expect(created.pipeline).toBeUndefined();
  expect(created.status).toBe(400);
  expect(created.violations?.map((violation) => violation.field)).toEqual(["stages[1].role"]);
});

test("the seat can add the normal fix loop to the same short lane without a successor", async () => {
  const created = await createPipelineFromRequest(narrowLane(false), ports(), { briefer: { kind: "agent", conversationId: SONNET_SEAT.conversationId } });
  expect(created.error).toBeUndefined();
  const id = created.pipeline!.id;
  const actor = { kind: "agent" as const, role: "orchestrator", conversationId: OPUS_SEAT.conversationId };
  const added = await patchPipeline(id, {
    action: "add-stage",
    stage: { id: "fix", kind: "run", role: { roleId: "builder", params: { size: "normal", mode: "apply-fixes" } }, prompt: "Address the review findings.", next: "review" },
  }, ports(), actor);
  expect(added.error).toBeUndefined();
  const escalated = await patchPipeline(id, { action: "set-edge", stageId: "review", edge: "fail", to: "fix", maxRounds: 2, onExhausted: "park" }, ports(), actor);
  expect(escalated.error).toBeUndefined();
  expect(escalated.pipeline!.id).toBe(id);
  expect(escalated.pipeline!.stages.map((stage) => stage.id)).toEqual(["build", "review", "fix"]);
  expect(escalated.pipeline!.stages[1]!.onFail).toEqual({ to: "fix", maxRounds: 2, onExhausted: "park" });
  expect(escalated.pipeline!.stages[2]!.next).toBe("review");
});

test("a trivial lane briefed by a Sonnet-run agent is refused at create, its fix stage with it", async () => {
  const created = await createPipelineFromRequest(trivialLane(SONNET_SEAT.src), ports(), { briefer: { kind: "agent", conversationId: null } });
  expect(created.pipeline).toBeUndefined();
  expect(created.status).toBe(400);
  expect(created.violations?.map((violation) => violation.field)).toEqual(["stages[0].role", "stages[1].role", "stages[2].role"]);
  expect(created.violations?.[0]?.message).toBe("stage build: size=trivial runs a light model and needs a brief written by a large model (Claude Opus or Fable, or a large Codex model); this brief comes from claude/claude-sonnet-5.");
});

test("an Opus-run agent's trivial lane is admitted with size=trivial on its fix, and the answer states each runtime", async () => {
  const created = await createPipelineFromRequest(trivialLane(OPUS_SEAT.src), ports(), { briefer: { kind: "agent", conversationId: OPUS_SEAT.conversationId } });
  if (!created.pipeline) throw new Error(`create refused: ${created.error}`);
  const stages = created.pipeline.stages;
  expect(stages.map((stage) => [stage.id, stage.role?.roleId, stage.role?.params?.size, stage.effectiveRole.engine, stage.effectiveRole.model, stage.effectiveRole.effort])).toEqual([
    ["build", "builder", "trivial", "claude", "claude-sonnet-5-5", "high"],
    ["review", "reviewer", "trivial", "codex", "gpt-6-luna", "high"],
    ["review-fix", "builder", "trivial", "claude", "claude-sonnet-5-5", "high"],
  ]);
  const answer = pipelineAcknowledgement(created.pipeline);
  expect(answer.stages.map((stage) => [stage.id, stage.role, stage.variant])).toEqual([["build", "builder", "trivial"], ["review", "reviewer", "trivial"], ["review-fix", "builder", "trivial"]]);
  expect(answer.runtimeLine).toBe("build: builder·trivial claude/claude-sonnet-5-5/high · review: reviewer·trivial codex/gpt-6-luna/high · review-fix: builder·trivial claude/claude-sonnet-5-5/high");
});

test("the operator's own draft is admitted whatever it names", async () => {
  const created = await createPipelineFromRequest(trivialLane(undefined, { review: { role: { roleId: "reviewer" }, engine: "claude", model: "sonnet", effort: "high" } }), ports(), {
    allowOperatorDraftWithoutLineage: true,
    briefer: { kind: "operator" },
  });
  expect(created.error).toBeUndefined();
  expect(created.pipeline?.stages.find((stage) => stage.id === "review")?.effectiveRole.model).toBe("sonnet");
});

test("an explicit Sonnet builder runs at any size on a large model's brief and not on a Sonnet one; a full-size Sonnet reviewer is refused, a trivial one admitted", async () => {
  const opusBriefer = { briefer: { kind: "agent" as const, conversationId: OPUS_SEAT.conversationId } };
  const sonnetBuilder: { build: Partial<StageInput>; review: Partial<StageInput> } = { build: { role: { roleId: "builder" as const }, engine: "claude", model: "sonnet", effort: "high" }, review: { role: { roleId: "reviewer" as const } } };
  const admitted = await createPipelineFromRequest(trivialLane(OPUS_SEAT.src, sonnetBuilder), ports(), opusBriefer);
  expect(admitted.error).toBeUndefined();
  expect(admitted.pipeline?.stages.find((stage) => stage.id === "build")?.effectiveRole).toMatchObject({ engine: "claude", model: "sonnet" });

  /* The explicit fix stage runs its own fix row and copies no explicit
     runtime (docs/design/agent-prompt-contract.md §3 (a)), so only the
     builder that set Sonnet by hand is judged. */
  const lightBrief = await createPipelineFromRequest(trivialLane(SONNET_SEAT.src, sonnetBuilder), ports(), { briefer: { kind: "agent", conversationId: null } });
  expect(lightBrief.violations?.map((violation) => violation.field)).toEqual(["stages[0].role"]);
  expect(lightBrief.violations?.[0]?.message).toContain("a builder runs Claude Sonnet when a large model");

  const sonnetReviewer = await createPipelineFromRequest(trivialLane(OPUS_SEAT.src, {
    review: { role: { roleId: "reviewer" }, engine: "claude", model: "sonnet", effort: "high" },
  }), ports(), opusBriefer);
  expect(sonnetReviewer.violations).toEqual([expect.objectContaining({ field: "stages[1].role", message: expect.stringContaining("Sonnet does not run") })]);

  const trivialReviewer = await createPipelineFromRequest(trivialLane(OPUS_SEAT.src, {
    review: { role: { roleId: "reviewer", params: { size: "trivial" } }, engine: "claude", model: "claude-sonnet-5-5", effort: "medium" },
  }), ports(), opusBriefer);
  expect(trivialReviewer.error).toBeUndefined();
  expect(trivialReviewer.pipeline?.stages.find((stage) => stage.id === "review")?.effectiveRole).toMatchObject({ engine: "claude", model: "claude-sonnet-5-5" });
});

test("a create without a briefer (the Viewer's own) is not judged", async () => {
  const created = await createPipelineFromRequest(trivialLane(SONNET_SEAT.src), ports());
  expect(created.error).toBeUndefined();
});

test("override-stage and add-stage by an agent actor are checked, and by the operator they are not", async () => {
  const created = await createPipelineFromRequest({
    task: "Normal lane",
    repoDir: REPO,
    autoStart: false as const,
    src: OPUS_SEAT.src,
    stages: [{ id: "build", kind: "run" as const, role: { roleId: "builder" as const }, ["prompt"]: "Build it", next: null }],
  }, ports(), { briefer: { kind: "agent", conversationId: OPUS_SEAT.conversationId } });
  const id = created.pipeline?.id;
  if (!id) throw new Error(`create refused: ${created.error}`);
  const sonnetAgent = { kind: "agent" as const, role: "orchestrator", conversationId: SONNET_SEAT.conversationId };

  const byAgent = await patchPipeline(id, { action: "override-stage", stageId: "build", engine: "claude", model: "sonnet", effort: "high" }, ports(), sonnetAgent);
  expect(byAgent.status).toBe(400);
  expect(byAgent.error).toContain("a builder runs Claude Sonnet when a large model");
  const byOpusAgent = await patchPipeline(id, { action: "override-stage", stageId: "build", engine: "claude", model: "sonnet", effort: "high" }, ports(), { kind: "agent", role: "orchestrator", conversationId: OPUS_SEAT.conversationId });
  expect(byOpusAgent.error).toBeUndefined();
  const trivialByAgent = await patchPipeline(id, { action: "override-stage", stageId: "build", role: { roleId: "builder", params: { size: "trivial" } } }, ports(), sonnetAgent);
  expect(trivialByAgent.error).toContain("needs a brief written by a large model (Claude Opus or Fable, or a large Codex model)");

  const addedByAgent = await patchPipeline(id, {
    action: "add-stage",
    index: 1,
    stage: { id: "check", kind: "run", role: { roleId: "verifier", params: { claims: "the label reads Save" } }, engine: "claude", model: "haiku", effort: "low", ["prompt"]: "Check it", next: null },
  }, ports(), sonnetAgent);
  expect(addedByAgent.error).toContain("Haiku runs none of orchestrator, architect, reviewer or verifier");

  const byOperator = await patchPipeline(id, { action: "override-stage", stageId: "build", engine: "claude", model: "sonnet", effort: "high" }, ports());
  expect(byOperator.error).toBeUndefined();
  expect(byOperator.pipeline?.stages[0]?.effectiveRole).toMatchObject({ engine: "claude", model: "sonnet" });
});

test("a review gate that names a full-size Sonnet builder is reviewer work: refused at create and at override-stage for an agent, admitted for the operator; a size=trivial gate is admitted", async () => {
  const opusBriefer = { briefer: { kind: "agent" as const, conversationId: OPUS_SEAT.conversationId } };
  const builderReview = await createPipelineFromRequest(trivialLane(OPUS_SEAT.src, {
    review: { role: { roleId: "builder", params: { domain: "frontend" } } },
  }), ports(), opusBriefer);
  expect(builderReview.pipeline).toBeUndefined();
  expect(builderReview.violations).toEqual([expect.objectContaining({
    field: "stages[1].role",
    message: expect.stringContaining("stage review: a review gate is reviewer work whatever role it names: Sonnet does not run"),
  })]);
  const trivialGate = await createPipelineFromRequest(trivialLane(OPUS_SEAT.src, {
    review: { role: { roleId: "builder", params: { size: "trivial" } } },
  }), ports(), opusBriefer);
  expect(trivialGate.error).toBeUndefined();
  expect(trivialGate.pipeline?.stages.find((stage) => stage.id === "review")?.effectiveRole).toMatchObject({ engine: "claude", model: "claude-sonnet-5-5" });

  const created = await createPipelineFromRequest(trivialLane(OPUS_SEAT.src), ports(), opusBriefer);
  const id = created.pipeline?.id;
  if (!id) throw new Error(`create refused: ${created.error}`);
  expect(created.pipeline?.stages.find((stage) => stage.id === "review")?.onFail?.to).toBe("review-fix");
  const opusAgent = { kind: "agent" as const, role: "orchestrator", conversationId: OPUS_SEAT.conversationId };
  const overridden = await patchPipeline(id, { action: "override-stage", stageId: "review", role: { roleId: "builder", params: { domain: "frontend" } } }, ports(), opusAgent);
  expect(overridden.status).toBe(400);
  expect(overridden.error).toContain("a review gate is reviewer work whatever role it names");
  const trivialOverride = await patchPipeline(id, { action: "override-stage", stageId: "review", role: { roleId: "builder", params: { size: "trivial" } } }, ports(), opusAgent);
  expect(trivialOverride.error).toBeUndefined();

  /* The fix stage is no gate, and the operator's own edit is not judged. */
  const fixByAgent = await patchPipeline(id, { action: "override-stage", stageId: "review-fix", role: { roleId: "builder", params: { size: "trivial" } } }, ports(), opusAgent);
  expect(fixByAgent.error).toBeUndefined();
  const byOperator = await patchPipeline(id, { action: "override-stage", stageId: "review", role: { roleId: "builder", params: { domain: "frontend" } } }, ports());
  expect(byOperator.error).toBeUndefined();
  expect(byOperator.pipeline?.stages.find((stage) => stage.id === "review")?.effectiveRole).toMatchObject({ engine: "claude", model: "claude-sonnet-5-5" });
});

test("a fail edge set by an agent cannot turn a full-size Sonnet stage into a review gate, and turns a size=trivial one into one", async () => {
  const twoSteps = (params: Record<string, string>): CreatePipelineRequest => ({
    task: "Two steps",
    repoDir: REPO,
    autoStart: false as const,
    src: OPUS_SEAT.src,
    stages: [
      { id: "build", kind: "run" as const, role: { roleId: "builder" as const, params }, ["prompt"]: "Change the label", next: "check" },
      { id: "check", kind: "run" as const, role: { roleId: "builder" as const, params }, ["prompt"]: "Check the label", next: null },
    ],
  });
  const opusAgent = { kind: "agent" as const, role: "orchestrator", conversationId: OPUS_SEAT.conversationId };
  const edge = { action: "set-edge" as const, stageId: "check", edge: "fail" as const, to: "build", maxRounds: 2 };

  const full = await createPipelineFromRequest(twoSteps({ domain: "frontend" }), ports(), { briefer: { kind: "agent", conversationId: OPUS_SEAT.conversationId } });
  const fullId = full.pipeline?.id;
  if (!fullId) throw new Error(`create refused: ${full.error}`);
  const byAgent = await patchPipeline(fullId, edge, ports(), opusAgent);
  expect(byAgent.status).toBe(400);
  expect(byAgent.error).toContain("stage check: a review gate is reviewer work");
  const byOperator = await patchPipeline(fullId, edge, ports());
  expect(byOperator.error).toBeUndefined();

  const trivial = await createPipelineFromRequest(twoSteps({ size: "trivial" }), ports(), { briefer: { kind: "agent", conversationId: OPUS_SEAT.conversationId } });
  const trivialId = trivial.pipeline?.id;
  if (!trivialId) throw new Error(`create refused: ${trivial.error}`);
  expect((await patchPipeline(trivialId, edge, ports(), opusAgent)).error).toBeUndefined();
});

test("a Sonnet verifier stage with a fail edge is an admitted gate at create and at set-edge; a Haiku verifier gate and a Sonnet full-size reviewer gate stay refused", async () => {
  const lane = (verifier: Partial<StageInput>, withEdge: boolean): CreatePipelineRequest => ({
    task: "Verify the label",
    repoDir: REPO,
    autoStart: false as const,
    src: OPUS_SEAT.src,
    stages: [
      { id: "build", kind: "run" as const, role: { roleId: "builder" as const, params: { domain: "frontend" } }, ["prompt"]: "Change the label", next: "check" },
      { id: "check", kind: "run" as const, role: { roleId: "verifier" as const, params: { claims: "the label reads Save" } }, engine: "claude", model: "claude-sonnet-5-5", effort: "medium", ["prompt"]: "Check it", next: null, ...(withEdge ? { onFail: { to: "build", maxRounds: 2 } } : {}), ...verifier },
    ],
  });
  const opusBriefer = { briefer: { kind: "agent" as const, conversationId: OPUS_SEAT.conversationId } };
  const opusAgent = { kind: "agent" as const, role: "orchestrator", conversationId: OPUS_SEAT.conversationId };

  const created = await createPipelineFromRequest(lane({}, true), ports(), opusBriefer);
  expect(created.error).toBeUndefined();
  expect(created.pipeline?.stages.find((stage) => stage.id === "check")?.onFail?.to).toBe("build");

  const haikuGate = await createPipelineFromRequest(lane({ model: "haiku", effort: "low" }, true), ports(), opusBriefer);
  expect(haikuGate.pipeline).toBeUndefined();
  expect(haikuGate.violations?.[0]?.message).toContain("Haiku runs none of");

  const reviewerGate = await createPipelineFromRequest(lane({ role: { roleId: "reviewer" as const, params: {} } }, true), ports(), opusBriefer);
  expect(reviewerGate.violations?.[0]?.message).toContain("Sonnet does not run");

  const plain = await createPipelineFromRequest(lane({}, false), ports(), opusBriefer);
  const id = plain.pipeline?.id;
  if (!id) throw new Error(`create refused: ${plain.error}`);
  const edge = await patchPipeline(id, { action: "set-edge", stageId: "check", edge: "fail", to: "build", maxRounds: 2 }, ports(), opusAgent);
  expect(edge.error).toBeUndefined();
});
