import { expect, test, fs, path, createPipelineFromRequest, harness, loadPipelines, ORIGIN_MAIN_SHA, patchPipeline, savePipelines, closeAndDrain } from "./engine.fixture";
import { findPipelineRecord } from "./store";
import { admitQueuedPipelineCreations, pipelineCreationQueueDir, queuePipelineCreation } from "./creationQueue";
import { pipelineRoleLookup } from "./roles";
import type { CreatePipelineRequest, PatchPipelineRequest, Pipeline, PipelineStageInput } from "./types";

const PROMPT = "prompt";
const run = (id: string, roleId: string, next: string | null, params?: Record<string, string>): PipelineStageInput =>
  ({ id, kind: "run", role: { roleId, ...(params ? { params } : {}) }, [PROMPT]: `Run ${id}`, next }) as PipelineStageInput;
const build = (next: string | null = "merge") => run("build", "builder", next);
const merge = (prs?: string, next: string | null = null) => run("merge", "merger", next, prs === undefined ? undefined : { prs });
const SHARED = "refs/heads/feature/shared";
const failsTo = (stage: PipelineStageInput, to: string): PipelineStageInput => ({ ...stage, onFail: { to, maxRounds: 1 } });
/** An internal lane that integrates an existing pull request, reviews the result and merges it. */
const integration = (): PipelineStageInput[] => [run("integrate", "merger", "review"), failsTo(run("review", "reviewer", "merge"), "fix"), merge(), run("fix", "builder", "review")];

function lanes(remote = true) {
  savePipelines([]);
  const h = harness();
  h.ports.roleLookup = pipelineRoleLookup;
  if (!remote) {
    const exec = h.ports.exec;
    h.ports.exec = (command, args, ...rest) => args[0] === "remote"
      ? args[1] === "get-url" ? { code: 2, stdout: "", stderr: "error: No such remote" } : { code: 0, stdout: "", stderr: "" }
      : exec(command, args, ...rest);
  }
  const create = (stages: PipelineStageInput[], extra: Partial<CreatePipelineRequest> = {}, options = {}) => createPipelineFromRequest(
    { task: "Ship the change", repoDir: "/repo", baseRef: ORIGIN_MAIN_SHA, src: "/codex/creator.jsonl", stages, ...extra }, h.ports, options);
  const stored = async (stages: PipelineStageInput[], extra: Partial<CreatePipelineRequest> = {}) => {
    const result = await create(stages, extra);
    if (!result.pipeline) throw new Error(result.error);
    return result.pipeline;
  };
  const nothingStarted = () => {
    expect(h.spawnInputs).toEqual([]);
    expect(h.calls.filter(call => call.includes("worktree add"))).toEqual([]);
  };
  return { h, create, stored, nothingStarted };
}

const comparisonText = (owner: string) => `stage merge is a merge stage, but this lane can never have a pull request of its own: lane ${owner} owns its delivery branch ${SHARED}, and a comparison lane never publishes. Give the merge stage to lane ${owner}, or publish this lane by creating it on a delivery branch of its own. A stage that merges pull requests of other lanes names them in its role parameter prs.`;
const internalText = (branch: string) => `stage merge is a merge stage, but this lane can never have a pull request of its own: its publication is internal, so its branch ${branch} is never pushed. Publish the lane by creating it without publication internal, or give the merge stage to the lane that owns the pull request. A stage that merges pull requests of other lanes names them in its role parameter prs.`;

test("creation refuses a merge stage when another lane owns the delivery branch", async () => {
  const f = lanes();
  const owner = await f.stored([build(null)], { delivery: { branch: SHARED } });
  for (const stages of [[build(), merge()], [merge()], [build(), merge("this lane's PR")]]) {
    for (const autoStart of [true, false]) {
      expect(await f.create(stages, { delivery: { branch: SHARED }, autoStart })).toEqual({ error: comparisonText(owner.id), status: 409 });
    }
  }
  expect(loadPipelines().map(lane => lane.id)).toEqual([owner.id]);
  f.nothingStarted();
});

test("creation refuses a merge stage in a comparison lane on a branch nobody owns", async () => {
  const f = lanes();
  const refused = await f.create([build(), merge()], { delivery: { branch: SHARED, comparison: true } });
  expect(refused).toMatchObject({ status: 409, error: expect.stringContaining("creating it without delivery.comparison") });
  expect(loadPipelines()).toEqual([]);
  f.nothingStarted();
});

test("creation refuses a merge stage that follows the work of an internal lane with a remote", async () => {
  const f = lanes();
  // A fail edge back to the builder leaves its work ahead of the merge.
  for (const stages of [
    [build(), merge()],
    [build(), failsTo(merge(), "build")],
    [run("verify", "reviewer", "build"), build(), merge()],
    // Work ahead of the first merger is the lane's own, whatever merges after it.
    [build("integrate"), run("integrate", "merger", "merge", { prs: "13" }), merge()],
  ]) {
    const refused = await f.create(stages, { publication: "internal", delivery: { branch: SHARED } });
    expect(refused).toEqual({ error: internalText(SHARED), status: 409 });
  }
  expect(loadPipelines()).toEqual([]);
  f.nothingStarted();
});

test("ownership claimed after the first read is refused where the delivery is assigned", async () => {
  const f = lanes();
  let owner: Pipeline | undefined;
  const refused = await f.create([build(), merge()], { delivery: { branch: SHARED } }, {
    beforeConversationCreate: async () => { owner ??= await f.stored([build(null)], { delivery: { branch: SHARED } }); },
  });
  expect(refused).toEqual({ error: comparisonText(owner!.id), status: 409 });
  expect(loadPipelines().map(lane => lane.id)).toEqual([owner!.id]);
  f.nothingStarted();
});

test("a queued creation whose branch was claimed meanwhile is refused with the same text", async () => {
  const f = lanes();
  const queued = await f.stored([build(), merge()], { delivery: { branch: SHARED } });
  const target = queued.delivery!.target;
  savePipelines([]);
  delete queued.delivery;
  const owner = await f.stored([build(null)], { delivery: { branch: SHARED } });
  queuePipelineCreation(queued, target, false, "store busy", f.h.ports.now());
  expect(await admitQueuedPipelineCreations()).toEqual([]);
  const record = JSON.parse(fs.readFileSync(path.join(pipelineCreationQueueDir(), `${queued.id}.refused.json`), "utf8")) as { error: string };
  expect(record.error).toBe(comparisonText(owner.id));
  expect(loadPipelines().map(lane => lane.id)).toEqual([owner.id]);
});

test.each(["comparison", "internal"] as const)("add-stage and override-stage refuse a merge stage in a stored %s lane", async kind => {
  const f = lanes();
  const owner = kind === "comparison" ? await f.stored([build(null)], { delivery: { branch: SHARED } }) : null;
  const lane = await f.stored([build("review"), run("review", "reviewer", null)],
    { delivery: { branch: SHARED }, ...(owner ? {} : { publication: "internal" as const }) });
  const text = owner ? comparisonText(owner.id) : internalText(SHARED);
  const before = findPipelineRecord(lane.id);
  // With `after` the stage is wired in; without it, it stands unwired.
  for (const after of ["review", undefined]) {
    expect(await patchPipeline(lane.id, { action: "add-stage", stage: merge(), ...(after ? { after } : {}) }, f.h.ports)).toEqual({ error: text, status: 409 });
  }
  expect(await patchPipeline(lane.id, { action: "override-stage", stageId: "review", role: { roleId: "merger" } }, f.h.ports))
    .toEqual({ error: text.replace("stage merge is", "stage review is"), status: 409 });
  expect(findPipelineRecord(lane.id)).toEqual(before);

  // Naming existing pull requests makes the same stage a merger of other lanes' work.
  const added = await patchPipeline(lane.id, { action: "add-stage", stage: merge("13,#14@abcdef1"), after: "review" }, f.h.ports);
  expect(added.error).toBeUndefined();
  expect(added.pipeline!.stages.map(stage => stage.id)).toEqual(["build", "review", "merge"]);
  // Dropping that scope turns it back into a merge of the lane's own work.
  expect(await patchPipeline(lane.id, { action: "override-stage", stageId: "merge", role: { roleId: "merger" } }, f.h.ports)).toEqual({ error: text, status: 409 });
});

test("a lane whose delivery another lane took over refuses a new merge stage", async () => {
  const f = lanes();
  const old = await f.stored([build(null)], { delivery: { branch: SHARED } });
  const next = await f.stored([build(null)], { delivery: { branch: SHARED } });
  const { takeoverPipelineDelivery } = await import("./store");
  expect((await takeoverPipelineDelivery(next.id, old.id, old.delivery!.epoch, "successor", null)).error).toBeUndefined();
  expect(await patchPipeline(old.id, { action: "add-stage", stage: merge(), after: "build" }, f.h.ports)).toEqual({ error: comparisonText(next.id), status: 409 });
  expect((await patchPipeline(next.id, { action: "add-stage", stage: merge(), after: "build" }, f.h.ports)).error).toBeUndefined();
});

type AllowedCase = { label: string; remote: boolean; stages: PipelineStageInput[]; extra: Partial<CreatePipelineRequest> };
const allowed: AllowedCase[] = [
  { label: "a lane that publishes by default", remote: true, stages: [build(), merge()], extra: {} },
  { label: "a lane that publishes explicitly", remote: true, stages: [build(), merge()], extra: { publication: "remote-branch" } },
  { label: "an internal batch merger without a scope", remote: true, stages: [merge()], extra: { publication: "internal" } },
  { label: "an internal batch merger behind a read-only stage", remote: true, stages: [run("verify", "reviewer", "merge"), merge()], extra: { publication: "internal" } },
  { label: "an internal batch merger followed by other work", remote: true, stages: [merge(undefined, "build"), build(null)], extra: { publication: "internal" } },
  { label: "an internal batch merger with a fix stage on its fail edge", remote: true, stages: [failsTo(merge(), "fix"), run("fix", "builder", "merge")], extra: { publication: "internal" } },
  { label: "an internal lane that repairs and merges the pull request an earlier merger integrated", remote: true, stages: integration(), extra: { publication: "internal" } },
  { label: "an internal lane whose merger names pull requests", remote: true, stages: [build(), merge("13@abcdef1, #14")], extra: { publication: "internal" } },
  { label: "a project without a remote", remote: false, stages: [build(), merge()], extra: {} },
  { label: "an internal lane without a remote", remote: false, stages: [build(), merge()], extra: { publication: "internal" } },
  { label: "a comparison lane without a remote", remote: false, stages: [build(), merge()], extra: { delivery: { branch: SHARED, comparison: true } } },
];
test.each(allowed)("creation, add-stage and override-stage allow $label", async ({ remote, stages, extra }) => {
  const f = lanes(remote);
  const lane = await f.stored(stages, extra);
  expect(lane.stages.map(stage => stage.id)).toEqual(stages.map(stage => stage.id!));
  expect(!!lane.delivery!.target.remote).toBe(remote);

  const rest = stages.filter(stage => stage.id !== "merge");
  const stage = stages.find(item => item.id === "merge")!;
  if (stages.indexOf(stage) > 0) {
    savePipelines([]);
    const other = await f.stored(rest.map(item => item.next === "merge" ? { ...item, next: null } : item), extra);
    const added = await patchPipeline(other.id, { action: "add-stage", stage, after: stages.find(item => item.next === "merge")!.id }, f.h.ports);
    expect(added.error).toBeUndefined();
    expect(added.pipeline!.stages.at(-1)).toMatchObject({ id: "merge", effectiveRole: { roleId: "merger" } });
  }
  savePipelines([]);
  const plain = await f.stored(stages.map(item => item.id === "merge" ? { ...item, role: { roleId: "reviewer" } } as PipelineStageInput : item), extra);
  const changed = await patchPipeline(plain.id, { action: "override-stage", stageId: "merge", role: stage.role! }, f.h.ports);
  expect(changed.error).toBeUndefined();
  expect(changed.pipeline!.stages.find(item => item.id === "merge")!.effectiveRole.roleId).toBe("merger");
});

test.each<{ label: string; stages: PipelineStageInput[]; edit: PatchPipelineRequest; draft?: true }>([
  { label: "add-stage of a builder ahead of it", stages: [run("verify", "reviewer", "merge"), merge()], edit: { action: "add-stage", stage: build(null), after: "verify" } },
  { label: "override-stage of the stage ahead of it", stages: [run("verify", "reviewer", "merge"), merge()], edit: { action: "override-stage", stageId: "verify", role: { roleId: "builder" } } },
  { label: "override-stage of the merger ahead of it", stages: integration(), edit: { action: "override-stage", stageId: "integrate", role: { roleId: "reviewer" } } },
  { label: "set-edge of a pass edge", stages: [run("verify", "reviewer", "merge"), merge(), build()], edit: { action: "set-edge", stageId: "verify", edge: "pass", to: "build" } },
  { label: "set-edge of a fail edge", stages: [run("verify", "reviewer", "merge"), merge(), run("fix", "builder", "verify")], edit: { action: "set-edge", stageId: "verify", edge: "fail", to: "fix" } },
  { label: "remove-stage of the merger ahead of it", stages: integration(), edit: { action: "remove-stage", stageId: "integrate" }, draft: true },
  { label: "reorder-stage that makes a builder the entry", stages: [run("verify", "reviewer", "merge"), merge(), build()], edit: { action: "reorder-stage", stageId: "build", toIndex: 0 }, draft: true },
])("an edit that makes a stored merge stage inadmissible is refused: $label", async ({ stages, edit, draft }) => {
  const f = lanes();
  const lane = await f.stored(stages, { publication: "internal", delivery: { branch: SHARED }, ...(draft ? { autoStart: false } : {}) });
  const before = findPipelineRecord(lane.id);
  expect(await patchPipeline(lane.id, edit, f.h.ports)).toEqual({ error: internalText(SHARED), status: 409 });
  expect(findPipelineRecord(lane.id)).toEqual(before);
});

test("a fix stage is added to an internal batch merger and wired to its fail edge", async () => {
  const f = lanes();
  const lane = await f.stored([run("verify", "reviewer", "merge"), merge()], { publication: "internal" });
  for (const edit of [
    { action: "add-stage", stage: run("fix", "builder", "merge") },
    { action: "set-edge", stageId: "merge", edge: "fail", to: "fix", maxRounds: 1 },
  ] satisfies PatchPipelineRequest[]) expect((await patchPipeline(lane.id, edit, f.h.ports)).error).toBeUndefined();
  expect(findPipelineRecord(lane.id)!.stages).toMatchObject([{ id: "verify" }, { id: "merge", onFail: { to: "fix" } }, { id: "fix", next: "merge" }]);
});

test("a lane stored with such a stage loads, is edited and is closed", async () => {
  const f = lanes();
  const lane = await f.stored([build(), merge()], { delivery: { branch: SHARED } });
  // The record an earlier release stored: the stage in an internal comparison lane.
  savePipelines([{ ...lane, publication: "internal", delivery: { ...lane.delivery!, disposition: "comparison", publish: "disabled", active: false, ownerId: "otherlane" } }]);
  expect(loadPipelines()[0]).toMatchObject({ id: lane.id, publication: "internal", delivery: { disposition: "comparison" }, stages: [{ id: "build" }, { id: "merge" }] });

  for (const edit of [
    { action: "override-stage", stageId: "merge", [PROMPT]: "Report what is left" },
    { action: "override-stage", stageId: "merge", effort: "medium" },
    { action: "override-stage", stageId: "merge", role: { roleId: "merger" } },
    { action: "add-stage", stage: run("review", "reviewer", null), after: "build" },
    { action: "set-edge", stageId: "review", edge: "fail", to: "build" },
    { action: "override-stage", stageId: "review", role: { roleId: "builder" } },
    { action: "override-stage", stageId: "review", role: { roleId: "reviewer" } },
    { action: "override-stage", stageId: "merge", role: { roleId: "reviewer" } },
  ] as const) expect((await patchPipeline(lane.id, edit as never, f.h.ports)).error).toBeUndefined();
  expect(findPipelineRecord(lane.id)!.stages.map(stage => stage.effectiveRole.roleId)).toEqual(["builder", "reviewer", "reviewer"]);
  expect((await closeAndDrain(lane.id, { action: "close" }, f.h.ports)).pipeline?.state).toBe("closed");
});
