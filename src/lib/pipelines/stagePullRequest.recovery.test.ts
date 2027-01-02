import { expect, test } from "bun:test";
import { fs, path, engineModule, tickPipelines, loadPipelines, savePipelines, finishReported, pipelineRevision } from "./engine.fixture";
import { fixture, unsafeSummary, publicSummary, rewritingFixture } from "./stagePullRequest.fixture";

const neutralSummary = "Implementation completed; see the committed changes and checks.";
const fallbackProse = `Transcript detail.\n[Evidence](${unsafeSummary.split("Evidence: ")[1]}/proof.md)`;

async function addRepositoryGate(f: Awaited<ReturnType<typeof fixture>>) {
  const scripts = path.join(f.worktree, "scripts");
  fs.mkdirSync(scripts);
  fs.writeFileSync(path.join(scripts, "privacy-publication-gate.ts"), "// Controlled gate fixture.\n");
  fs.copyFileSync(path.join(process.cwd(), "scripts/privacy-known-value-fingerprints.json"),
    path.join(scripts, "privacy-known-value-fingerprints.json"));
  await f.git(f.worktree, "add", "scripts");
}

test.each([
  ["ordinary", "codex"], ["ordinary", "claude"], ["parked-retry", "codex"],
  ["parked-publish", "claude"], ["git-only", "codex"],
] as const)("a passed stage without a report recovers on its exact commit (%s, %s)", async (mode, engine) => {
  const f = await fixture(undefined, false, undefined, engine);
  try {
    let sends = 0;
    f.h.ports.resumeSeveredTurn = async () => { sends++; return false; };
    const exec = f.h.ports.exec;
    let pushes = 0;
    f.h.ports.exec = (...args) => {
      if (args[0] === "git" && args[1][0] === "push") pushes++;
      return exec(...args);
    };
    const read = () => loadPipelines().find(lane => lane.id === f.id)!;
    if (mode === "git-only") {
      const lane = read();
      lane.delivery!.target.remote = f.origin;
      savePipelines([lane]);
    }
    await f.commit();
    f.h.setConversationActive(false);
    f.setExpectedBody(neutralSummary);
    const parked = mode === "parked-publish" || mode === "parked-retry";
    if (parked) f.setRefused();
    const entry = finishReported(f.h, "/codex/stage-1.jsonl", "pass", fallbackProse);
    await tickPipelines([{ ...entry, engine, fmt: engine }], f.h.ports);
    const published = read();
    const passed = published.runs[0]!.attempts[0]!;
    expect(passed.effectiveRole.engine).toBe(engine);
    expect(passed.report).toBeFalsy();
    expect(passed.output).toContain(fallbackProse);
    if (parked) {
      expect(published.state).toBe("needs_decision");
      const detail = "publishing the passed stage: pull request publication privacy gate refused body [redacted]: staticSensitiveClasses (absolute-path)";
      published.stateDetail = detail;
      passed.publicationTextRepair = { sha: published.lastPassedCommit, stageId: "build", attempt: 1, rounds: 2, maxRounds: 2,
        state: mode === "parked-retry" ? "exhausted" : "pending", part: "body", reportSeq: null, detail, requestedAt: f.h.ports.now() };
      savePipelines([published]);
      f.setRefused(false);
      expect((await engineModule.patchPipeline(f.id, { action: mode === "parked-retry" ? "retry-stage" : "publish" }, f.h.ports, { kind: "operator" })).error).toBeUndefined();
      await tickPipelines([], f.h.ports);
    }
    const settled = read();
    expect(settled.cursor?.stageId).toBe("review");
    expect(settled.lastPassedCommit).toBe(published.lastPassedCommit);
    expect(settled.publishedCommit).toBe(published.lastPassedCommit);
    expect(await f.git(f.origin, "rev-parse", `refs/heads/${settled.branch}`)).toBe(published.lastPassedCommit);
    expect(settled.runs[0]!.attempts).toHaveLength(1);
    expect(settled.runs[0]!.attempts[0]!.report).toBeFalsy();
    expect(sends).toBe(0);
    expect(pushes).toBe(1);
    if (mode === "git-only") expect(f.calls).toEqual([]);
    else expect(f.body()).toBe(neutralSummary);
  } finally { f.close(); }
});

test.each(["publish", "seat replacement"] as const)("a missing report and settled producer recover the already published pass (%s)", async mode => {
  const f = await fixture();
  try {
    await addRepositoryGate(f);
    await f.commit();
    const read = () => loadPipelines().find(lane => lane.id === f.id)!;
    const checked: { part: string; text: string }[] = [];
    let rejectBody = true;
    let pushes = 0;
    let sends = 0;
    const exec = f.h.ports.exec;
    f.h.ports.exec = async (...input) => {
      const [command, args] = input;
      if (command === "git" && args[0] === "push") pushes++;
      if (command !== "bun" || !args[0]?.endsWith("privacy-publication-gate.ts")) return exec(...input);
      const file = args.at(-1)!;
      const part = path.basename(file);
      checked.push({ part, text: fs.readFileSync(file, "utf8") });
      return rejectBody && part === "body.md" ? { code: 1, stdout: "known_value: 1\n", stderr: "" }
        : { code: 0, stdout: "", stderr: "" };
    };
    f.h.ports.resumeSeveredTurn = async () => { sends++; return false; };
    f.h.ports.publicationRepairProducerState = async () => "gone";
    f.h.setConversationActive(false);
    await tickPipelines([finishReported(f.h, "/codex/stage-1.jsonl", "pass", fallbackProse)], f.h.ports);
    let parked = read();
    if (parked.state === "running") {
      // Older controllers leave the initial content refusal in the rewrite wait.
      f.h.advanceWallClock(10 * 60_000);
      await tickPipelines([], f.h.ports);
      parked = read();
    }
    const passed = parked.runs[0]!.attempts[0]!;
    const accepted = parked.lastPassedCommit;
    const delivery = parked.delivery!;
    expect(parked.publishedCommit).toBe(accepted);
    expect(delivery.operation).toMatchObject({ state: "settled", result: { ok: true, remote: "published", sha: accepted } });
    expect(parked.cursor).toMatchObject({ stageId: "build", state: "committing" });
    expect(parked.state).toBe("needs_decision");
    expect(passed.verdict?.status).toBe("pass");
    expect(passed.report).toBeFalsy();
    expect(passed.output).toContain(fallbackProse);
    expect(await f.git(f.origin, "rev-parse", delivery.target.branch)).toBe(accepted);

    // Load the historical snapshot after both rewrite requests went unanswered.
    const detail = "publishing the passed stage: pull request publication privacy gate refused body [redacted]: staticSensitiveClasses (absolute-path)";
    parked.stateDetail = `${detail}; summary rewrite did not finish within ten minutes`;
    passed.publicationTextRepair = { sha: accepted, stageId: "build", attempt: 1, rounds: 2, maxRounds: 2,
      state: "exhausted", part: "body", reportSeq: null, delivered: true, detail, requestedAt: f.h.ports.now() };
    savePipelines([parked]);
    f.h.setConversationActive(null);
    sends = 0;
    checked.length = 0;
    rejectBody = false;
    const body = mode === "publish" ? neutralSummary : publicSummary;
    f.setExpectedBody(body);
    f.setLost();
    const request = mode === "publish" ? { action: "publish" as const, acceptedSha: accepted }
      : { action: "publish" as const, expectedRevision: pipelineRevision(parked), prSummary: body };
    if (mode === "publish") {
      f.h.ports.conversationDeliveryOutstanding = () => true;
      expect((await engineModule.patchPipeline(f.id, request, f.h.ports, { kind: "operator" })).error).toBeUndefined();
      await tickPipelines([], f.h.ports);
      expect(read().stateDetail).toContain("previous summary turn is still live, queued or unverified");
      expect(read().delivery?.operation?.id).toBe(delivery.operation?.id);
      expect(checked).toEqual([]);
      expect(pushes).toBe(1);
      f.h.ports.conversationDeliveryOutstanding = () => false;
    }
    expect((await engineModule.patchPipeline(f.id, request, f.h.ports, { kind: "operator" })).error).toBeUndefined();
    await tickPipelines([], f.h.ports);
    f.h.setConversationActive(false);
    await tickPipelines([], f.h.ports);
    await tickPipelines([], f.h.ports);
    const recovered = read();
    expect(recovered.cursor?.stageId, recovered.stateDetail ?? undefined).toBe("review");
    expect(recovered.runs.find(run => run.stageId === "review")?.attempts.map(attempt => attempt.n)).toEqual([1]);
    expect(recovered.runs[0]!.attempts).toHaveLength(1);
    expect(recovered.runs[0]!.attempts[0]!.report).toBeFalsy();
    expect(recovered.stageReports ?? []).toEqual([]);
    expect(recovered.lastPassedCommit).toBe(accepted);
    expect(recovered.publishedCommit).toBe(accepted);
    expect(recovered.delivery).toMatchObject({ ownerId: delivery.ownerId, epoch: delivery.epoch, active: true,
      target: { ...delivery.target, pr: 17 }, operation: { id: delivery.operation!.id } });
    expect(await f.git(f.origin, "rev-parse", delivery.target.branch)).toBe(accepted);
    expect(checked).toEqual([{ part: "title.txt", text: parked.task }, { part: "body.md", text: body }]);
    expect(f.body()).toBe(body);
    expect(f.calls.filter(call => call[1] === "create")).toHaveLength(1);
    expect(pushes).toBe(1);
    expect(sends).toBe(0);
  } finally { f.close(); }
});

test("an accepted rewrite waits for terminal evidence without requesting the report again", async () => {
  const f = await rewritingFixture();
  try {
    const lane = f.read();
    const build = lane.runs[0]!.attempts[0]!;
    // The durable delivery acknowledgement was lost before the report arrived.
    delete build.publicationTextRepair!.delivered;
    savePipelines([lane]);
    const actor = { kind: "agent" as const, role: "builder", conversationId: build.conversationId! };
    expect((await engineModule.reportStageCompletion({ verdict: "pass", summary: publicSummary }, actor, f.h.ports)).error).toBeUndefined();
    f.h.setConversationActive(false);
    f.h.durableTurns.delete(build.agentPath!);
    await tickPipelines([], f.h.ports);
    expect(f.read().runs[0]!.attempts[0]!.publicationTextRepair?.state).toBe("answered");
    expect(f.sends).toHaveLength(1);
    f.h.advanceWallClock(10 * 60_000);
    await tickPipelines([], f.h.ports);
    const parked = f.read();
    expect(parked.stateDetail).toContain("terminal transcript evidence unavailable");
    const accepted = parked.runs[0]!.attempts[0]!.report;
    expect(accepted?.summary).toBe(publicSummary);
    f.setExpectedBody(publicSummary);
    finishReported(f.h, build.agentPath!, "pass", publicSummary);
    const resume = await engineModule.patchPipeline(f.id, { action: "publish", acceptedSha: parked.lastPassedCommit }, f.h.ports, { kind: "operator" });
    expect(resume.error).toBeUndefined();
    await tickPipelines([], f.h.ports);
    const recovered = f.read();
    expect(recovered.cursor?.stageId).toBe("review");
    expect(recovered.runs[0]!.attempts[0]!.report).toEqual(accepted);
    expect(f.calls.filter(call => call[1] === "create")).toHaveLength(1);
    expect(f.sends).toHaveLength(1);
  } finally { f.close(); }
});

test.each(["gone", "refused"] as const)("a settled producer escalates immediately (%s) and the seat resumes the same publication", async availability => {
  const f = await fixture();
  try {
    let sends = 0;
    f.h.ports.resumeSeveredTurn = async () => { sends++; return false; };
    f.h.ports.publicationRepairProducerState = async () => availability === "gone" ? "gone" : "idle";
    const repositoryRejected = "Public wording refused by the synthetic repository gate.";
    await addRepositoryGate(f);
    const exec = f.h.ports.exec;
    f.h.ports.exec = (...input) => {
      const [command, args] = input;
      if (command !== "bun" || !args[0]?.endsWith("privacy-publication-gate.ts")) return exec(...input);
      const hit = args.at(-1)?.endsWith("body.md") && fs.readFileSync(args.at(-1)!, "utf8").includes(repositoryRejected);
      return Promise.resolve({ code: hit ? 1 : 0, stdout: hit ? "known_value: 1\n" : "", stderr: "" });
    };
    await f.commit();
    const parked = await f.finish(unsafeSummary);
    expect(parked.state).toBe("needs_decision");
    expect(parked.stateDetail).toContain("absolute-path");
    expect(parked.stateDetail).toContain("publish(prSummary, expectedRevision)");
    expect(sends).toBe(availability === "gone" ? 0 : 1);
    expect((await engineModule.patchPipeline(f.id, { action: "retry-stage" }, f.h.ports)).error).toContain("prSummary");
    const { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } = await import("@/lib/orchestrator/seats");
    const intent = { project: parked.project, clientRequestId: `publication-seat-${availability}`, now: f.h.ports.now() };
    const conversationId = `fixture-seat-${availability}`;
    expect(beginOrchestratorSeatIntent({ ...intent, mode: "spawn", mandate: "Coordinate this fixture" }).kind).toBe("begun");
    expect(completeOrchestratorSeatIntent({ ...intent, conversationId, path: null }).kind).toBe("activated");
    const args = { action: "publish" as const, expectedRevision: pipelineRevision(parked), prSummary: publicSummary };
    const seat = { kind: "agent" as const, role: "orchestrator", conversationId };
    const operator = { kind: "operator" } as const;
    expect(await engineModule.patchPipeline(f.id, args, f.h.ports, operator, undefined, undefined, false)).toMatchObject({ status: 403 });
    expect(await engineModule.patchPipeline(f.id, args, f.h.ports, operator, undefined, "fixture-member")).toMatchObject({ status: 403 });
    expect(await engineModule.patchPipeline(f.id, { ...args, acceptedSha: parked.lastPassedCommit }, f.h.ports, seat)).toMatchObject({ status: 400 });
    expect(await engineModule.patchPipeline(f.id, args, f.h.ports, { ...seat, conversationId: "fixture-unrelated" })).toMatchObject({ status: 403 });
    expect(await engineModule.patchPipeline(f.id, { ...args, expectedRevision: "0".repeat(40) }, f.h.ports, seat)).toMatchObject({ status: 409, code: "STAGE_CHANGED" });
    const unsafe = await engineModule.patchPipeline(f.id, { ...args, prSummary: unsafeSummary }, f.h.ports, seat);
    expect(unsafe.status).toBe(400);
    expect(unsafe.error).toContain("absolute-path");
    expect(unsafe.error?.includes(unsafeSummary)).toBe(false);
    expect(f.calls.filter(call => call[1] === "create")).toHaveLength(0);
    expect((await engineModule.patchPipeline(f.id, { ...args, prSummary: repositoryRejected }, f.h.ports, seat)).error).toBeUndefined();
    await tickPipelines([], f.h.ports);
    const repositoryPark = loadPipelines().find(lane => lane.id === f.id)!;
    expect(repositoryPark.state).toBe("needs_decision");
    expect(repositoryPark.stateDetail).toContain("known-value");
    expect(repositoryPark.stateDetail).not.toContain(repositoryRejected);
    expect(f.calls.filter(call => call[1] === "create")).toHaveLength(0);
    args.expectedRevision = pipelineRevision(repositoryPark);
    f.setExpectedBody(publicSummary);
    f.setLost();
    const { viewerMcpBindings } = await import("@/lib/mcp/bindings");
    const { createMcpToolService, MemoryMcpReceiptStore } = await import("@/lib/mcp/server");
    let callerId = conversationId;
    const dependencies: Partial<import("@/lib/mcp/bindings").ViewerMcpDomainDependencies> = {
      readPipelineRecord: () => loadPipelines().find(lane => lane.id === f.id) ?? null,
      callerAttribution: () => ({ kind: "manager", conversationId: callerId, role: "orchestrator" }),
      patchPipeline: (id, request, _ports, actor, assertAuthority) => engineModule.patchPipeline(id, request, f.h.ports, actor, assertAuthority),
    };
    const service = createMcpToolService(viewerMcpBindings(undefined, undefined, dependencies as import("@/lib/mcp/bindings").ViewerMcpDomainDependencies), new MemoryMcpReceiptStore());
    const wire = { ...args, pipelineId: f.id, clientRequestId: "seat-publication-summary" };
    expect(await service.callTool("pipeline_action", wire)).toMatchObject({ ok: true, replayed: false });
    expect(await service.callTool("pipeline_action", wire)).toMatchObject({ ok: true, replayed: true });
    callerId = "fixture-unrelated";
    expect(await service.callTool("pipeline_action", wire)).toMatchObject({ ok: false });
    expect(await engineModule.patchPipeline(f.id, args, f.h.ports, seat)).toMatchObject({ status: 409, code: "STAGE_CHANGED" });
    await tickPipelines([], f.h.ports);
    const settled = loadPipelines().find(lane => lane.id === f.id)!;
    expect(settled.cursor?.stageId).toBe("review");
    expect(settled.lastPassedCommit).toBe(parked.lastPassedCommit);
    expect(settled.delivery?.operation?.id).toBe(parked.delivery?.operation?.id);
    expect(settled.delivery?.target).toEqual({ ...parked.delivery!.target, pr: 17 });
    expect(settled.runs[0]!.attempts).toHaveLength(1);
    expect(settled.runs[0]!.attempts[0]!.report).toEqual(parked.runs[0]!.attempts[0]!.report);
    expect(f.calls.filter(call => call[1] === "create")).toHaveLength(1);
    expect(sends).toBe(availability === "gone" ? 0 : 1);
  } finally { f.close(); }
});
