import { expect, test, fs, path, tickPipelines, createPipelineFromRequest, savePipelines, pipelineRevision, rawPatchPipeline, entry, engineModule, finishReported } from "./engine.fixture";
import { realExec } from "@/lib/workflows/provision";
import { stageGitReceiptDirectory } from "@/lib/git/stageAttemptGuard";
import { OPERATOR_PAUSE_RESUME_ACTOR } from "@/lib/pauseResumeActor";
import { pipelinePublicationFence } from "./git";
import { FORGE_PUSH_MINT_MARKER } from "../../../bin/forge-app-token.mjs";

import { current, fixture, stages, isolatePublicationGit } from "./publicationRecovery.fixture";

isolatePublicationGit();

test.each(["takeover", "explicit publish"])("%s records an unconsumed native remote refusal and reopens its history", async consumer => {
  const f = await fixture();
  try {
    const { publishPipelineBranch } = await import("./git");
    const { buildPipeline, createPipelineWithDelivery, takeoverPipelineDelivery, findPipelineRecord } = await import("./store");
    const accepted = await f.commit("accepted implementation");
    const owner = current();
    owner.lastPassedCommit = accepted;
    savePipelines([owner]);
    fs.writeFileSync(path.join(f.hooks, "pre-push"), "#!/bin/sh\necho 'pre-push: privacy' >&2\necho 'PRIVACY GATE: PASS' >&2\necho 'pre-push: verified completed checks for this publication; transport admitted' >&2\n", { mode: 0o700 });
    fs.writeFileSync(path.join(f.remote, "hooks", "pre-receive"), `#!/bin/sh\necho '${"diagnostic ".repeat(500)}' >&2\necho 'fatal error in commit_refs_rules' >&2\nexit 1\n`, { mode: 0o700 });
    const result = await publishPipelineBranch(owner, f.h.ports.exec, { acceptedSha: accepted });
    expect(result.ok).toBe(false);
    expect(current().publicationRecovery).toBeUndefined();
    let recordId = owner.id;
    if (consumer === "takeover") {
      const successor = await createPipelineWithDelivery(buildPipeline({ id: "refusal-successor", task: "Continue publication",
        project: owner.project, repoDir: f.repo, stages: owner.stages, srcPath: null, srcConversationId: null,
        now: "2026-11-06T10:00:00.000Z", state: "draft" }), owner.delivery!.target);
      const taken = await takeoverPipelineDelivery(successor.id, owner.id, owner.delivery!.epoch, "continue publication", null);
      expect(taken.error).toBeUndefined();
      recordId = successor.id;
    } else {
      // Explicit recovery records the old refusal before reserving another
      // operation. Do not execute that new reservation in this probe.
      const reserved = await rawPatchPipeline(owner.id, { action: "publish" }, f.h.ports, OPERATOR_PAUSE_RESUME_ACTOR);
      expect(reserved.error).toBeUndefined();
      expect(findPipelineRecord(owner.id)!.delivery!.operation!.state).toBe("pending");
    }
    const recovery = findPipelineRecord(recordId)!.publicationRecovery![accepted]!;
    expect(recovery).toMatchObject({ failures: 0, totalAttempts: 1, history: [{ cause: "remote-refusal", retryAt: null }] });
    expect(recovery.history[0]!.detail).toContain("remote: fatal error in commit_refs_rules");
    expect(findPipelineRecord(owner.id)!.publicationRecovery?.[accepted]).toEqual(recovery);
    const reopened = await realExec(process.execPath, ["-e", `
      const { findPipelineRecord } = await import("./src/lib/pipelines/store.ts");
      console.log(JSON.stringify(findPipelineRecord(${JSON.stringify(recordId)}).publicationRecovery));
    `], process.cwd(), { ...process.env }, { timeoutMs: 30_000 });
    expect(reopened.code, reopened.stderr).toBe(0);
    expect(JSON.parse(reopened.stdout)).toEqual({ [accepted]: recovery });
    expect(await f.git(f.lane(), "rev-parse", "HEAD")).toBe(accepted);
  } finally { f.close(); }
});


async function restartedAppController(clock: string, mode: "tick" | "reserve" | "expire after read" = "tick") {
  return realExec("bun", ["-e", `
    const { spyOn } = await import("bun:test");
    const git = await import("./src/lib/pipelines/git.ts");
    if (${JSON.stringify(mode)} === "reserve") spyOn(git, "publishPipelineBranch").mockImplementation(async () => process.exit(0));
    const { defaultPipelinePorts, tickPipelines } = await import("./src/lib/pipelines/engine.ts");
    const { loadPipelines } = await import("./src/lib/pipelines/store.ts");
    const { realExec } = await import("./src/lib/workflows/provision.ts");
    const ports = defaultPipelinePorts();
    let pushes = 0;
    let clock = ${JSON.stringify(clock)}, reads = 0;
    ports.now = () => clock;
    ports.structuredDeliveryPublication = () => "ready";
    ports.cpuAdmissionReconcile = async () => {};
    ports.drainHold = () => null;
    ports.deferStageGit = false;
    ports.scheduleTick = () => {};
    ports.conversationAgentActive = async () => false;
    ports.resumeSeveredTurn = async () => false;
    ports.exec = async (command, args, cwd, env, options) => {
      if (args.includes("push")) { pushes++; return { code: 1, stdout: "", stderr: ${JSON.stringify(`${FORGE_PUSH_MINT_MARKER}\nfatal: HTTP 403`)} }; }
      const result = await realExec(command, args, cwd, env, options);
      if (${JSON.stringify(mode)} === "expire after read" && args.includes("ls-remote")) {
        reads++;
        clock = "2026-10-27T09:20:00.000Z";
      }
      return result;
    };
    await tickPipelines([], ports);
    // Cross the reset window's first due time too: a recovered 08:00
    // refusal must never reserve a 09:21 push after a 09:20 restart.
    if (Date.parse(clock) >= Date.parse("2026-10-27T09:20:00.000Z")) {
      clock = "2026-10-27T09:21:00.000Z";
      await tickPipelines([], ports);
    }
    const pipeline = loadPipelines()[0];
    console.log(JSON.stringify({ state: pipeline.state, detail: pipeline.stateDetail, pushes, reads,
      since: pipeline.publicationRecovery?.[pipeline.lastPassedCommit]?.app403Since,
      operationId: pipeline.delivery?.operation?.id, accepted: pipeline.lastPassedCommit, repair: pipeline.runs[0].attempts[0].publicationRepair }));
  `], process.cwd(), { ...process.env }, { timeoutMs: 30_000 });
}

test.each(["recovers", "expires", "restarts late", "reserved retry", "legacy reserved retry", "legacy retry before deadline", "expires after admission", "unrecorded refusal"])("App git 403 publication %s after waiting with its accepted content intact", async outcome => {
  const f = await fixture();
  try {
    const start = Date.parse("2026-10-27T08:00:00.000Z");
    let clock = start, repairs = 0;
    f.h.ports.now = () => new Date(clock).toISOString();
    f.h.ports.resumeSeveredTurn = async () => { repairs++; return true; };
    const accepted = await f.commit("implementation");
    // The fake push transport supplies the helper's verified fresh-mint
    // receipt and Git's denial. No GitHub credential or network is used.
    fs.writeFileSync(path.join(f.hooks, "pre-push"), `#!/bin/sh\necho '${FORGE_PUSH_MINT_MARKER}' >&2\necho 'fatal: HTTP 403' >&2\necho 'Everything up-to-date' >&2\nexit 1\n`, { mode: 0o700 });
    await f.finish();
    expect(current().state).toBe("running");
    expect(current().stateDetail).toContain("waiting for GitHub to accept the App push");
    expect(current().runs[0]!.attempts[0]!.publicationRetry?.retryAt).toBe(new Date(start + 60_000).toISOString());
    expect(current().delivery!.operation!.result?.failure).toMatchObject({ retryableApp403: true, changedFiles: 1 });
    const restarted = await realExec("bun", ["-e", `
      const { loadPipelines } = await import("./src/lib/pipelines/store.ts");
      const { recordPublicationFailure, PUBLICATION_RETRY_DELAYS_MS } = await import("./src/lib/pipelines/publicationHistory.ts");
      const pipeline = loadPipelines()[0];
      pipeline.delivery.operation.id = "restarted-app-probe";
      const record = recordPublicationFailure(pipeline, undefined, { operationId: "restarted-app-probe", epoch: pipeline.delivery.epoch,
        at: "2026-10-27T09:00:00.000Z", cause: "app-git-403", detail: "App git access unavailable", recoverable: true }, PUBLICATION_RETRY_DELAYS_MS);
      console.log(JSON.stringify({ since: pipeline.publicationRecovery[pipeline.lastPassedCommit].app403Since, retryAt: record.retryAt }));
    `], process.cwd(), { ...process.env });
    expect(restarted.code, restarted.stderr).toBe(0);
    expect(JSON.parse(restarted.stdout)).toEqual({ since: new Date(start).toISOString(), retryAt: null });
    if (["restarts late", "reserved retry", "legacy reserved retry", "legacy retry before deadline", "expires after admission", "unrecorded refusal"].includes(outcome)) {
      const refusalId = current().delivery!.operation!.id;
      if (outcome === "reserved retry" || outcome === "legacy reserved retry" || outcome === "legacy retry before deadline" || outcome === "expires after admission") {
        // Exit a real controller after it durably reserves the 08:01 retry,
        // before the publisher acquires that reservation.
        const reserved = await restartedAppController("2026-10-27T08:01:00.000Z", "reserve");
        expect(reserved.code, reserved.stderr).toBe(0);
        expect(current().delivery!.operation).toMatchObject({ state: "pending", app403Deadline: "2026-10-27T09:00:00.000Z" });
        if (outcome === "legacy reserved retry" || outcome === "legacy retry before deadline") {
          const stored = current();
          delete stored.delivery!.operation!.app403Deadline;
          stored.delivery!.operation!.fence = pipelinePublicationFence(stored);
          savePipelines([stored]);
        }
      } else if (outcome === "unrecorded refusal") {
        const stored = current();
        // Keep the publisher's real durable result, at the crash boundary
        // before a controller has written retry history or an attempt counter.
        expect(stored.delivery!.operation!.result!.failure!.observedAt).toBe(new Date(start).toISOString());
        delete stored.publicationRecovery;
        delete stored.runs[0]!.attempts[0]!.publicationRetry;
        savePipelines([stored]);
      }
      const recovered = outcome === "legacy retry before deadline"
        ? await restartedAppController("2026-10-27T08:02:00.000Z")
        : outcome === "expires after admission"
        ? await restartedAppController("2026-10-27T08:59:00.000Z", "expire after read")
        : await restartedAppController("2026-10-27T09:20:00.000Z");
      expect(recovered.code, recovered.stderr).toBe(0);
      const result = JSON.parse(recovered.stdout);
      if (outcome === "legacy retry before deadline") {
        expect(result.state).toBe("running");
        expect(result.detail).toContain("waiting for GitHub to accept the App push");
        expect(result.pushes).toBe(1);
      } else {
        expect(result.state).toBe("needs_decision");
        expect(result.detail).toContain("the one-hour automatic retry window ended");
        expect(result.pushes).toBe(0);
      }
      if (outcome === "restarts late" || outcome === "unrecorded refusal") expect(result.operationId).toBe(refusalId);
      if (outcome === "expires after admission") expect(result.reads).toBeGreaterThan(0);
      expect(result.since).toBe(new Date(start).toISOString());
      expect(result.accepted).toBe(accepted);
      expect(result.repair).toBeUndefined();
      return;
    }
    // Before its due time no new push is reserved, including after reload.
    const operationId = current().delivery!.operation!.id;
    clock += 59_999;
    await tickPipelines([], f.h.ports);
    expect(current().delivery!.operation!.id).toBe(operationId);
    if (outcome === "recovers") fs.rmSync(path.join(f.hooks, "pre-push"));
    const delays = outcome === "recovers" ? [1] : [1, 300_000, 900_000, 900_000, 900_000, 540_000];
    for (const delay of delays) {
      clock += delay;
      for (let n = 0; n < 4; n++) await tickPipelines([], f.h.ports);
    }
    const result = current();
    expect(result.lastPassedCommit).toBe(accepted);
    expect(repairs).toBe(0);
    expect(result.runs[0]!.attempts[0]!.publicationRepair).toBeUndefined();
    if (outcome === "recovers") {
      expect(result.cursor?.stageId).toBe("review");
      expect(result.publishedCommit).toBe(accepted);
    } else {
      expect(clock).toBe(start + 60 * 60_000);
      expect(result.state).toBe("needs_decision");
      expect(result.stateDetail).toContain("waiting for GitHub to accept the App push; the one-hour automatic retry window ended");
      expect(result.stateDetail).toContain("fatal: HTTP 403");
      expect(result.publicationRecovery![accepted]!.history).toHaveLength(6);
    }
  } finally { f.close(); }
}, 30_000);

test.each(["undelivered", "legacy-failed", "gone", "unsettled", "stale-busy", "no-repair"] as const)("a %s publication repair remains recoverable in a new controller process", async kind => {
  const f = await fixture();
  try {
    let clock = Date.parse("2026-10-16T10:00:00.000Z");
    f.h.ports.now = () => new Date(clock).toISOString();
    f.h.ports.resumeSeveredTurn = async () => true;
    await f.commit("implementation"); f.refuse(); await f.finish();
    clock += 21 * 60_000;
    await tickPipelines([], f.h.ports);
    const parked = current();
    if (kind !== "undelivered") {
      const repair = parked.runs[0]!.attempts[0]!.publicationRepair!;
      delete repair.requestedAt;
      delete repair.sendingAt;
      delete repair.clientMessageId;
      delete repair.delivery;
      savePipelines([parked]);
    }
    if (kind === "no-repair") {
      delete parked.runs[0]!.attempts[0]!.publicationRepair;
    }
    delete parked.runs[0]!.attempts[0]!.publicationRepairAbandonment;
    savePipelines([parked]);
    const request = { action: "resolve-decision", clientRequestId: "restarted-expired-repair",
      answer: "Continue after the repair expired.", expectedStageId: "build", expectedAttempt: 1,
      expectedRevision: pipelineRevision(parked) };
    const script = `
      const { patchPipeline, defaultPipelinePorts } = await import(${JSON.stringify(path.join(import.meta.dir, "engine.ts"))});
      const ports = {
        ...defaultPipelinePorts(), now: () => ${JSON.stringify(new Date(clock).toISOString())},
        conversationAgentActive: async () => ${kind === "gone" ? "false" : "null"}, conversationDeliveryOutstanding: () => false,
        durableTurnEvidence: async () => ({ turn: ${JSON.stringify(kind === "stale-busy" ? "busy" : "terminal")}, message: null, lastRecordAt: ${clock - 21 * 60_000} }),
        stageRepairDelivery: async () => ({ operationId: "repair-delivery", state: ${JSON.stringify(kind === "unsettled" ? "in-flight" : kind === "gone" ? "unavailable" : "failed")}, safeToReplace: ${kind === "undelivered"} }),
      };
      const result = await patchPipeline(${JSON.stringify(parked.id)}, ${JSON.stringify(request)}, ports, { kind: "operator" });
      const replay = await patchPipeline(${JSON.stringify(parked.id)}, ${JSON.stringify(request)}, ports, { kind: "operator" });
      console.log(JSON.stringify({ error: result.error ?? null, attempts: result.pipeline?.runs[0]?.attempts.length,
        abandoned: !!result.pipeline?.runs[0]?.attempts[0]?.publicationRepairAbandonment,
        replayed: replay.replayed, replayAttempts: replay.pipeline?.runs[0]?.attempts.length }));`;
    const result = await realExec(process.execPath, ["-e", script], process.cwd(), {
      ...process.env, LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1",
    }, { timeoutMs: 30_000 });
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ error: null, attempts: 2, abandoned: true, replayed: true, replayAttempts: 2 });
  } finally { f.close(); }
}, 40_000);

test.each([{ admitted: false, uncertain: false }, { admitted: false, uncertain: true }, { admitted: true, uncertain: false }])(
  "a publication repair settles when delivery fails or admission never starts (admitted: $admitted, uncertain: $uncertain)", async ({ admitted, uncertain }) => {
  const f = await fixture();
  try {
    let clock = Date.parse("2026-10-16T10:00:00.000Z"), failed = false;
    const keys: string[] = [];
    f.h.ports.now = () => new Date(clock).toISOString();
    f.h.ports.conversationAgentActive = async () => null;
    f.h.ports.conversationDeliveryOutstanding = () => false;
    f.h.ports.resumeSeveredTurn = async input => { keys.push(input.clientMessageId); if (uncertain) input.onUncertain?.(); return admitted; };
    f.h.ports.stageRepairDelivery = async () => ({ operationId: admitted ? "repair-delivery" : null,
      state: admitted ? failed ? "failed" : "in-flight" : "unreserved", safeToReplace: !admitted || failed });
    await f.commit("implementation"); f.refuse(); await f.finish();
    failed = true;
    clock += admitted ? 1_000 : 21 * 60_000;
    await tickPipelines([], f.h.ports);
    const parked = current();
    expect(parked.state).toBe("needs_decision");
    expect(parked.runs[0]!.attempts[0]!.publicationRepair).toMatchObject({ outcome: { status: "rejected" }, settledAt: new Date(clock).toISOString() });
    const result = await rawPatchPipeline(parked.id, { action: "resolve-decision", clientRequestId: `failed-admission-${admitted}`,
      answer: "Continue after the repair could not be delivered.", expectedStageId: "build", expectedAttempt: 1,
      expectedRevision: pipelineRevision(parked) }, f.h.ports, OPERATOR_PAUSE_RESUME_ACTOR);
    expect(result.error).toBeUndefined();
    expect(new Set(keys).size).toBe(1);
  } finally { f.close(); }
});

test("a delayed repair delivery preflight loses permission at the original deadline", async () => {
  const f = await fixture();
  try {
    let clock = Date.parse("2026-10-16T10:00:00.000Z"), checked = false;
    f.h.ports.now = () => new Date(clock).toISOString();
    f.h.ports.resumeSeveredTurn = async input => {
      expect(input.policy).toBe("queue");
      expect(await input.continuationAllowed!()).toBe(true);
      clock += 20 * 60_000;
      expect(await input.continuationAllowed!()).toBe(false);
      checked = true;
      return false;
    };
    await f.commit("implementation"); f.refuse(); await f.finish();
    expect(checked).toBe(true);
    await tickPipelines([], f.h.ports);
    expect(current().runs[0]!.attempts[0]!.publicationRepair).toMatchObject({ outcome: { status: "rejected" } });
    expect(f.h.spawnInputs).toHaveLength(1);
  } finally { f.close(); }
});

test("a still-running repair names its operation and delivery state before the deadline", async () => {
  const f = await fixture();
  try {
    f.h.ports.now = () => "2026-10-16T10:00:00.000Z";
    f.h.ports.resumeSeveredTurn = async () => true;
    f.h.ports.stageRepairDelivery = async () => ({ operationId: "repair-delivery", state: "in-flight", safeToReplace: false });
    await f.commit("implementation"); f.refuse(); await f.finish();
    const running = current();
    for (const action of ["resolve-decision", "retry-stage"] as const) {
      const result = await rawPatchPipeline(running.id, { action, expectedStageId: "build", expectedAttempt: 1,
        ...(action === "resolve-decision" ? { clientRequestId: `pending-${action}`, answer: "Continue.", expectedRevision: pipelineRevision(running) } : {}),
      }, f.h.ports, OPERATOR_PAUSE_RESUME_ACTOR);
      expect(result.status, result.error).toBe(409);
      expect(result.error).toContain("operation repair-delivery; delivery in-flight");
    }
  } finally { f.close(); }
});

test("infrastructure deadline exhaustion parks without asking the producer to repair capacity", async () => {
  const f = await fixture();
  try {
    let clock = Date.parse("2026-10-16T10:00:00.000Z"), requests = 0;
    f.h.ports.now = () => new Date(clock).toISOString();
    f.h.ports.resumeSeveredTurn = async () => { requests++; return true; };
    await f.commit("implementation");
    fs.writeFileSync(path.join(f.hooks, "pre-push"), "#!/bin/sh\necho 'pre-push: touched tests: failed (124)' >&2\necho 'owned runner: deadline expired' >&2\nexit 1\n", { mode: 0o700 });
    await f.finish();
    for (const delay of [60_000, 5 * 60_000, 15 * 60_000]) {
      clock += delay;
      for (let n = 0; n < 4; n++) await tickPipelines([], f.h.ports);
    }
    const parked = current();
    expect(parked.state).toBe("needs_decision");
    expect(parked.runs[0]!.attempts[0]!.publicationRepair).toBeUndefined();
    expect(requests).toBe(0);
    expect(parked.publicationRecovery?.[parked.lastPassedCommit]).toMatchObject({ failures: 4, totalAttempts: 4 });
    expect(parked.stateDetail).toContain("after 3 automatic retries");
  } finally { f.close(); }
});

test.each(["failed", "unreserved", "live", "uncertain", "background", "outstanding"] as const)(
  "publication repair recovery respects delivery and producer evidence: %s", async kind => {
    const f = await fixture();
    try {
      let clock = Date.parse("2026-10-16T10:00:00.000Z");
      f.h.ports.now = () => new Date(clock).toISOString();
      f.h.ports.resumeSeveredTurn = async () => true;
      f.h.ports.conversationAgentActive = async () => null;
      f.h.ports.conversationDeliveryOutstanding = () => false;
      Object.assign(f.h.ports, { stageRepairDelivery: async () => ({ operationId: "repair-delivery",
        state: kind === "unreserved" ? "unreserved" : "failed", safeToReplace: kind !== "uncertain" }) });
      await f.commit("implementation"); f.refuse(); await f.finish();
      if (kind === "live") f.h.ports.conversationAgentActive = async () => true;
      clock += 21 * 60_000;
      await tickPipelines([], f.h.ports);
      if (kind === "background") f.h.ports.durableTurnEvidence = async () => ({ turn: "terminal", message: null,
        backgroundTasks: [{ id: "repair-background", kind: "command", startedAt: clock, expiresAt: null }] });
      if (kind === "outstanding") f.h.ports.conversationDeliveryOutstanding = () => true;
      const parked = current();
      const result = await rawPatchPipeline(parked.id, { action: "resolve-decision", clientRequestId: `delivery-${kind}`,
        answer: "Continue after the repair settled.", expectedStageId: "build", expectedAttempt: 1,
        expectedRevision: pipelineRevision(parked) }, f.h.ports, OPERATOR_PAUSE_RESUME_ACTOR);
      if (kind === "failed" || kind === "unreserved" || kind === "uncertain") expect(result.error).toBeUndefined();
      else {
        expect(result.status).toBe(409);
        expect(result.error).toContain("repair-delivery");
        expect(result.error).toContain("failed");
        expect(current().runs[0]!.attempts).toHaveLength(1);
      }
    } finally { f.close(); }
  });

test.each([false, true])("retry-stage checks the publication repair producer before retrying (live: %s)", async live => {
  const f = await fixture();
  try {
    let clock = Date.parse("2026-10-16T10:00:00.000Z");
    f.h.ports.now = () => new Date(clock).toISOString();
    f.h.ports.resumeSeveredTurn = async () => true;
    f.h.ports.conversationAgentActive = async () => null;
    f.h.ports.conversationDeliveryOutstanding = () => false;
    Object.assign(f.h.ports, { stageRepairDelivery: async () => ({ operationId: "repair-delivery", state: "failed", safeToReplace: true }) });
    await f.commit("implementation"); f.refuse(); await f.finish();
    if (live) f.h.ports.conversationAgentActive = async () => true;
    clock += 21 * 60_000;
    await tickPipelines([], f.h.ports);
    const result = await rawPatchPipeline(current().id, { action: "retry-stage" }, f.h.ports);
    if (live) {
      expect(result.status).toBe(409);
      expect(result.error).toContain("repair-delivery");
    } else expect(result.error).toBeUndefined();
  } finally { f.close(); }
});

test.each(["unrecorded", "hooks-off", "foreign"] as const)(
  "ordinary retry refuses a %s inherited head before publishing its receipted output", async origin => {
    const twoWritableStages = [
      { id: "build", kind: "run", role: { roleId: "builder" }, prompt: "Build", next: "retry" },
      { id: "retry", kind: "run", role: { roleId: "builder" }, prompt: "Retry", next: "review" },
      { id: "review", kind: "run", role: { roleId: "reviewer" }, access: "read-only", prompt: "Review", next: null },
    ];
    const f = await fixture(undefined, twoWritableStages);
    try {
      const accepted = await f.commit("first stage accepted output");
      await f.finish(1);
      await tickPipelines([], f.h.ports);
      expect(current()).toMatchObject({ lastPassedCommit: accepted, publishedCommit: accepted,
        cursor: { stageId: "retry", state: "running" } });
      const active = current();
      active.runs!.find(run => run.stageId === "retry")!.attempts[0]!.paneId = "ordinary-retry-pane";
      savePipelines([active]);
      await f.git(f.lane(), "reset", "--hard", current().baseRef);

      let divergent: string;
      if (origin === "foreign") {
        const foreign = path.join(f.root, "ordinary-retry-foreign");
        await f.git(f.lane(), "worktree", "add", "--detach", foreign, current().baseRef);
        await f.git(foreign, "commit", "--allow-empty", "-m", "foreign retry starting commit");
        divergent = await f.git(foreign, "rev-parse", "HEAD");
        await f.git(f.lane(), "fetch", foreign, divergent);
        await f.git(f.lane(), "reset", "--hard", divergent);
      } else {
        const args = ["commit", "--allow-empty", "-m", `${origin} retry starting commit`];
        const result = await f.execute("git", origin === "hooks-off" ? ["-c", "core.hooksPath=", ...args] : args,
          f.lane(), undefined);
        expect(result.code, result.stderr).toBe(0);
        divergent = await f.git(f.lane(), "rev-parse", "HEAD");
        if (origin === "unrecorded") {
          const attempt = current().runs!.find(run => run.stageId === "retry")!.attempts[0]!;
          fs.rmSync(path.join(stageGitReceiptDirectory(attempt.launchId!), "commits", divergent), { force: true });
        }
      }
      expect(await f.git(f.remote, "rev-parse", current().delivery!.target.branch)).toBe(accepted);
      await tickPipelines([f.h.finish("/codex/stage-2.jsonl", "fail", "retry this stage")], f.h.ports);
      expect((await rawPatchPipeline(current().id, { action: "retry-stage" }, f.h.ports)).error).toBeUndefined();
      await tickPipelines([], f.h.ports);
      expect(current().runs!.find(run => run.stageId === "retry")!.attempts[1]!.restartContext).toBeUndefined();
      await f.git(f.lane(), "merge", "--no-ff", "-m", "restore the accepted boundary", accepted);
      const output = await f.commit("receipted retry output");
      await tickPipelines([f.h.finish("/codex/stage-3.jsonl", "pass", "implemented")], f.h.ports);

      expect(current().state).toBe("needs_decision");
      expect(current().stateDetail).toContain(divergent);
      expect(current().lastPassedCommit).toBe(accepted);
      expect(await f.git(f.remote, "rev-parse", current().delivery!.target.branch)).toBe(accepted);
      expect(await f.git(f.lane(), "merge-base", "--is-ancestor", output, "HEAD")).toBe("");
    } finally { f.close(); }
  });

test.each([false, true])("a real refused pre-push admits one fresh decision attempt on the current head with refusal output (moved: %s)", async moved => {
  const f = await fixture();
  try {
    let head = await f.commit("implementation"); f.refuse(); await f.finish();
    if (moved) head = await f.commit("producer repair before decision");
    const parked = current();
    expect(parked.state).toBe("needs_decision");
    expect(parked.stateDetail).toContain("NEW file.test.ts");
    const original = structuredClone(parked.runs[0]!.attempts[0]!);
    const request = { action: "resolve-decision" as const, clientRequestId: "repair-publication", answer: "Repair the failing test and run the checks again.",
      expectedStageId: "build", expectedAttempt: 1, expectedRevision: pipelineRevision(parked) };
    const actor = OPERATOR_PAUSE_RESUME_ACTOR;
    f.h.setConversationActive(false);
    const accepted = await rawPatchPipeline(parked.id, request, f.h.ports, actor);
    expect(accepted.error).toBeUndefined();
    expect((await rawPatchPipeline(parked.id, request, f.h.ports, actor)).replayed).toBe(true);
    expect(current().runs[0]!.attempts).toHaveLength(2);
    const { publicationRepairAbandonment, ...retained } = current().runs[0]!.attempts[0]!;
    expect(retained).toEqual(original);
    expect(publicationRepairAbandonment?.reason).toContain("gone or idle");
    expect(await f.git(f.lane(), "rev-parse", "HEAD")).toBe(head);
    fs.unlinkSync(path.join(f.hooks, "pre-push"));
    await tickPipelines([], f.h.ports);
    expect(f.h.spawnInputs).toHaveLength(2);
    expect(f.h.spawnInputs[1]!.prompt).toContain("NEW file.test.ts");
    const repaired = await f.commit("repaired test"); await f.finish(2);
    expect(current()).toMatchObject({ state: "running", lastPassedCommit: repaired, publishedCommit: repaired,
      cursor: { stageId: "review", state: "pending" } });
  } finally { f.close(); }
});

test("a receipted producer commit after acceptance proceeds to review", async () => {
  const f = await fixture();
  try {
    await f.commit("implementation"); f.refuse(); await f.finish();
    expect(current().state).toBe("needs_decision");
    const repaired = await f.commit("producer repair");
    fs.unlinkSync(path.join(f.hooks, "pre-push"));
    expect((await rawPatchPipeline(current().id, { action: "retry-stage" }, f.h.ports)).error).toBeUndefined();
    await tickPipelines([], f.h.ports);
    expect(current().cursor).toMatchObject({ stageId: "build", state: "running" });
    expect(current().runs[0]!.attempts).toHaveLength(2);
    await f.finish(2);
    expect(current()).toMatchObject({ state: "running", lastPassedCommit: repaired, publishedCommit: repaired,
      cursor: { stageId: "review", state: "pending" } });
    expect(f.h.spawnInputs).toHaveLength(2);
  } finally { f.close(); }
});

test("a fresh attempt can finish after the controller accepted and committed dirty producer output", async () => {
  const f = await fixture();
  try {
    fs.writeFileSync(path.join(f.lane(), "file.txt"), "implementation output\n");
    f.refuse(); await f.finish();
    const accepted = await f.git(f.lane(), "rev-parse", "HEAD");
    expect(fs.existsSync(path.join(stageGitReceiptDirectory(current().runs[0]!.attempts[0]!.launchId!), "commits", accepted))).toBe(false);
    expect(current().state).toBe("needs_decision");
    f.h.setConversationActive(false);
    await rawPatchPipeline(current().id, { action: "resolve-decision", clientRequestId: "dirty-output-retry",
      answer: "Run the stage again.", expectedStageId: "build", expectedAttempt: 1,
      expectedRevision: pipelineRevision(current()) }, f.h.ports, OPERATOR_PAUSE_RESUME_ACTOR);
    fs.unlinkSync(path.join(f.hooks, "pre-push"));
    await tickPipelines([], f.h.ports);
    const repaired = await f.commit("fresh attempt repair"); await f.finish(2);
    expect(current()).toMatchObject({ state: "running", lastPassedCommit: repaired, publishedCommit: repaired,
      cursor: { stageId: "review", state: "pending" } });
  } finally { f.close(); }
});

test.each([
  { proof: "proved", writes: true }, { proof: "proved", writes: false },
  { proof: "unrecorded", writes: true }, { proof: "hooks-off", writes: false }, { proof: "foreign", writes: false },
])("a replacement checks the lost attempt's $proof commits (replacement writes: $writes)", async ({ proof, writes }) => {
  const f = await fixture();
  try {
    let first: string;
    if (proof === "foreign") {
      const foreign = path.join(f.root, "foreign-output");
      await f.git(f.lane(), "worktree", "add", "--detach", foreign, "HEAD");
      await f.git(foreign, "commit", "--allow-empty", "-m", "foreign output");
      first = await f.git(foreign, "rev-parse", "HEAD");
      await f.git(f.lane(), "merge", "--ff-only", first);
    } else if (proof === "hooks-off") {
      const made = await f.execute("git", ["-c", "core.hooksPath=", "commit", "--allow-empty", "-m", "unproved output"], f.lane());
      expect(made.code, made.stderr).toBe(0);
      first = await f.git(f.lane(), "rev-parse", "HEAD");
    } else first = await f.commit("lost attempt output");
    const old = current().runs[0]!.attempts[0]!;
    if (proof === "unrecorded") fs.unlinkSync(path.join(stageGitReceiptDirectory(old.launchId!), "commits", first));
    expect(fs.existsSync(path.join(stageGitReceiptDirectory(old.launchId!), "commits", first))).toBe(proof === "proved");
    f.h.durableTurns.set(old.agentPath!, { turn: "busy", message: null, lastRecordAt: Date.parse(old.startedAt!) + 1 });
    f.h.advanceWallClock(600_000);
    f.h.ports.conversationTurnInterrupted = async () => "dead";
    await tickPipelines([entry(old.agentPath!)], f.h.ports);
    await tickPipelines([], f.h.ports);
    expect(current().runs[0]!.attempts).toHaveLength(2);
    expect(current().runs[0]!.attempts[1]!.restartContext).toMatchObject({ previousAttempt: 1, cause: "host-lost" });
    expect(current().worktreeDir).toBe(f.lane());
    const head = writes ? await f.commit("replacement output") : first;
    await f.finish(2);
    if (proof === "proved") {
      expect(current()).toMatchObject({ lastPassedCommit: head, publishedCommit: head, cursor: { stageId: "review", state: "pending" } });
    } else {
      expect(current().state).toBe("needs_decision");
      expect(current().stateDetail).toContain(first);
      expect(current().publishedCommit).toBeNull();
    }
  } finally { f.close(); }
});

for (const proof of ["proved", "unrecorded", "hooks-off", "foreign"] as const) {
  test(`a replacement validates the already-published ${proof} prefix against attempt custody`, async () => {
    const f = await fixture();
    try {
      let prefix: string;
      if (proof === "foreign") {
        const foreign = path.join(f.root, "published-foreign-prefix");
        await f.git(f.lane(), "worktree", "add", "--detach", foreign, "HEAD");
        await f.git(foreign, "commit", "--allow-empty", "-m", "published foreign prefix");
        prefix = await f.git(foreign, "rev-parse", "HEAD");
        await f.git(f.lane(), "merge", "--ff-only", prefix);
      } else if (proof === "hooks-off") {
        const made = await f.execute("git", ["-c", "core.hooksPath=", "commit", "--allow-empty", "-m", "published hooks-off prefix"], f.lane());
        expect(made.code, made.stderr).toBe(0);
        prefix = await f.git(f.lane(), "rev-parse", "HEAD");
      } else prefix = await f.commit(`published ${proof} prefix`);

      const old = current().runs[0]!.attempts[0]!;
      if (proof === "unrecorded") fs.unlinkSync(path.join(stageGitReceiptDirectory(old.launchId!), "commits", prefix));
      if (proof === "proved") await f.agentGit(f.lane(), "push", "origin", `HEAD:${current().delivery!.target.branch}`);
      else {
        const pushed = await f.execute("git", ["-c", "core.hooksPath=", "push", "origin", `HEAD:${current().delivery!.target.branch}`], f.lane());
        expect(pushed.code, pushed.stderr).toBe(0);
      }
      expect(await f.git(f.remote, "rev-parse", current().delivery!.target.branch)).toBe(prefix);

      f.h.durableTurns.set(old.agentPath!, { turn: "busy", message: null, lastRecordAt: Date.parse(old.startedAt!) + 1 });
      f.h.advanceWallClock(600_000);
      f.h.ports.conversationTurnInterrupted = async () => "dead";
      await tickPipelines([entry(old.agentPath!)], f.h.ports);
      await tickPipelines([], f.h.ports);
      expect(current().runs[0]!.attempts[1]!.restartContext).toMatchObject({ previousAttempt: 1, cause: "host-lost" });
      const head = await f.commit("replacement suffix after published prefix");
      await f.finish(2);
      if (proof === "proved") {
        expect(current()).toMatchObject({ lastPassedCommit: head, publishedCommit: head, cursor: { stageId: "review", state: "pending" } });
      } else {
        expect(current().state).toBe("needs_decision");
        expect(current().stateDetail).toContain(prefix);
        expect(current().publishedCommit).toBeNull();
      }
    } finally { f.close(); }
  });
}

for (const proof of ["unrecorded", "hooks-off", "foreign"] as const) {
  test(`a replacement refuses an unaccepted ${proof} prefix already in its predecessor's starting head`, async () => {
    const f = await fixture(proof);
    try {
      const old = current().runs[0]!.attempts[0]!;
      const prefix = await f.git(f.lane(), "rev-parse", "HEAD");
      expect(fs.existsSync(path.join(stageGitReceiptDirectory(old.launchId!), "commits", prefix))).toBe(false);
      f.h.durableTurns.set(old.agentPath!, { turn: "busy", message: null, lastRecordAt: Date.parse(old.startedAt!) + 1 });
      f.h.advanceWallClock(600_000);
      f.h.ports.conversationTurnInterrupted = async () => "dead";
      await tickPipelines([entry(old.agentPath!)], f.h.ports);
      await tickPipelines([], f.h.ports);
      expect(current().runs[0]!.attempts[1]!.restartContext).toMatchObject({ previousAttempt: 1, cause: "host-lost" });
      const suffix = await f.commit("replacement suffix after unaccepted starting prefix");
      await f.finish(2);
      expect(current().state).toBe("needs_decision");
      expect(current().stateDetail).toContain(prefix);
      expect(current().publishedCommit).toBeNull();
      expect(current().lastPassedCommit).not.toBe(suffix);
    } finally { f.close(); }
  });
}

test.each(["publish", "diverged", "rewound-published", "foreign", "missing-ref", "ended", "idle", "idle-recent", "expired", "expired-recent", "running"] as const)(
  "a replacement amends unpublished history then recovers from the custody park (%s)", async recovery => {
    const f = await fixture();
    try {
      const initial = current();
      const remoteRef = initial.delivery!.target.branch;
      const remoteHead = await f.commit("published prefix");
      await f.git(f.repo, "push", "origin", `${remoteHead}:${remoteRef}`);
      const unpublished = await f.commit("unpublished accepted work");
      const producer = initial.runs[0]!.attempts[0]!;
      f.h.durableTurns.set(producer.agentPath!, { turn: "busy", message: null, lastRecordAt: Date.parse(producer.startedAt!) + 1 });
      f.h.advanceWallClock(600_000);
      f.h.ports.conversationTurnInterrupted = async () => "dead";
      await tickPipelines([entry(producer.agentPath!)], f.h.ports);
      await tickPipelines([], f.h.ports);
      const replacement = current();
      expect(replacement.runs[0]!.attempts[1]!.restartContext).toMatchObject({ previousAttempt: 1, cause: "host-lost" });
      replacement.lastPassedCommit = unpublished;
      replacement.publishedCommit = remoteHead;
      savePipelines([replacement]);

      if (recovery === "rewound-published") {
        const oldPublishedParent = await f.git(f.remote, "rev-parse", `${remoteHead}^`);
        await f.agentGit(f.lane(), "reset", "--hard", oldPublishedParent);
        fs.writeFileSync(path.join(f.lane(), "file.txt"), "replacement work omitting published history\n");
        await f.agentGit(f.lane(), "add", "file.txt");
        await f.agentGit(f.lane(), "commit", "-m", "replacement without published history");
      } else {
        fs.writeFileSync(path.join(f.lane(), "file.txt"), "revised unpublished work\n");
        await f.agentGit(f.lane(), "add", "file.txt");
        await f.agentGit(f.lane(), "commit", "--amend", "--no-edit");
      }
      const head = await f.git(f.lane(), "rev-parse", "HEAD");
      expect(await f.git(f.lane(), "rev-parse", "HEAD^")).toBe(recovery === "rewound-published"
        ? await f.git(f.remote, "rev-parse", `${remoteHead}^`) : remoteHead);
      expect(head).not.toBe(unpublished);
      expect(await f.git(f.lane(), "status", "--porcelain")).toBe("");
      // The delivery repository is local, so there is no forge to list PRs.
      f.h.ports.exec = (command, args, cwd, env, options) => command === "gh" && args[0] === "pr" && args[1] === "list"
        ? Promise.resolve({ code: 0, stdout: "[]", stderr: "" })
        : f.execute(command, args, cwd, env, options);
      const worker = replacement.runs[0]!.attempts[1]!;
      const report = await engineModule.reportStageCompletion({ verdict: "pass", summary: "Amended the unpublished commit." },
        { kind: "agent", role: "builder", conversationId: worker.conversationId! }, f.h.ports);
      expect(report.error).toBeUndefined();
      await tickPipelines([finishReported(f.h, worker.agentPath!, "pass", "Amended the unpublished commit.")], f.h.ports);

      const parked = current();
      const attempt = parked.runs[0]!.attempts[1]!;
      expect(parked).toMatchObject({ state: "needs_decision", lastPassedCommit: unpublished, publishedCommit: remoteHead });
      expect(parked.stateDetail).toContain(`settling the stage push: commit ${head} dropped the attempt's starting history`);
      expect(attempt.verdict?.status).toBe("pass");
      expect(attempt.report?.provenance).toMatchObject({ state: "complete", head });
      expect(await f.git(f.remote, "rev-parse", remoteRef)).toBe(remoteHead);

      if (["publish", "diverged", "rewound-published", "foreign", "missing-ref"].includes(recovery)) {
        let remoteTip = remoteHead;
        if (recovery === "diverged") {
          const divergentWorktree = path.join(f.root, "divergent-delivery-work");
          await f.git(f.lane(), "worktree", "add", "--detach", divergentWorktree, remoteHead);
          await f.git(divergentWorktree, "commit", "--allow-empty", "-m", "independent delivery work");
          remoteTip = await f.git(divergentWorktree, "rev-parse", "HEAD");
          await f.git(divergentWorktree, "push", "origin", `${remoteTip}:${remoteRef}`);
        }
        if (recovery === "rewound-published") {
          remoteTip = await f.git(f.remote, "rev-parse", `${remoteHead}^`);
          await f.git(f.remote, "update-ref", remoteRef, remoteTip);
        }
        let acceptedSha = head;
        if (recovery === "foreign") {
          const foreignWorktree = path.join(f.root, "foreign-passed-head");
          await f.git(f.lane(), "worktree", "add", "--detach", foreignWorktree, remoteHead);
          fs.writeFileSync(path.join(foreignWorktree, "file.txt"), "revised unpublished work\n");
          await f.git(foreignWorktree, "add", "file.txt");
          await f.git(foreignWorktree, "commit", "--allow-empty", "-m", "foreign work outside the passed attempt");
          acceptedSha = await f.git(foreignWorktree, "rev-parse", "HEAD");
          await f.git(f.lane(), "update-ref", `refs/heads/${parked.branch}`, acceptedSha);
        }
        if (recovery === "missing-ref") await f.git(f.remote, "update-ref", "-d", remoteRef);
        const result = await rawPatchPipeline(parked.id, { action: "publish", acceptedSha: recovery === "foreign" ? acceptedSha : head }, f.h.ports, OPERATOR_PAUSE_RESUME_ACTOR);
        if (["diverged", "rewound-published", "foreign", "missing-ref"].includes(recovery)) {
          if (recovery === "rewound-published") expect(result).toMatchObject({ status: 409, error: expect.stringContaining("last recorded published commit") });
          else if (recovery === "foreign") expect(result).toMatchObject({ status: 409, error: expect.stringContaining("server-captured clean lane head") });
          else if (recovery === "missing-ref") {
            expect(result).toMatchObject({ status: 409, error: expect.stringContaining("no exact commit SHA") });
            expect(parked.stateDetail).toContain("call resolve-decision after the current producer turn ends");
            f.h.setConversationActive(true);
            const held = await rawPatchPipeline(parked.id, { action: "resolve-decision", clientRequestId: "missing-ref-live-producer",
              answer: "Continue after checking the missing delivery ref.", expectedStageId: "build", expectedAttempt: 2,
              expectedRevision: pipelineRevision(parked) }, f.h.ports, OPERATOR_PAUSE_RESUME_ACTOR);
            expect(held).toMatchObject({ status: 409, error: expect.stringContaining("producer repair turn") });
            expect(current()).toEqual(parked);
            f.h.setConversationActive(false);
            f.h.ports.conversationTurnInterrupted = async () => "idle";
            const resumed = await rawPatchPipeline(parked.id, { action: "resolve-decision", clientRequestId: "missing-ref-ended-producer",
              answer: "Continue from the retained stage work.", expectedStageId: "build", expectedAttempt: 2,
              expectedRevision: pipelineRevision(parked) }, f.h.ports, OPERATOR_PAUSE_RESUME_ACTOR);
            expect(resumed.error).toBeUndefined();
            expect(current().runs[0]!.attempts).toHaveLength(3);
            expect(await f.git(f.lane(), "rev-parse", "HEAD")).toBe(head);
            return;
          } else expect(result).toMatchObject({ status: 409, error: expect.stringContaining("delivery branch") });
          expect(current()).toEqual(parked);
          expect(await f.git(f.remote, "rev-parse", remoteRef)).toBe(remoteTip);
          return;
        }
        expect(result.error).toBeUndefined();
        await tickPipelines([], f.h.ports);
        expect(current()).toMatchObject({ lastPassedCommit: head, publishedCommit: head, cursor: { stageId: "review" } });
        expect(current().runs[0]!.attempts).toHaveLength(2);
        expect(await f.git(f.remote, "rev-parse", remoteRef)).toBe(head);
      } else {
        f.h.setConversationActive(recovery === "running" ? true : null);
        f.h.ports.conversationTurnInterrupted = async () => recovery === "idle" || recovery === "idle-recent" ? "idle" : null;
        if (recovery !== "ended") f.h.ports.durableTurnEvidence = async () => null;
        if (recovery === "expired" || recovery === "expired-recent" || recovery === "running") f.h.advanceWallClock(20 * 60_000);
        if (recovery === "idle-recent" || recovery === "expired-recent") {
          const lastRecordAt = Date.parse(f.h.ports.now()) - 1_000;
          f.h.ports.durableTurnEvidence = async () => ({ turn: "busy", message: { text: "recent transcript record", ts: lastRecordAt }, lastRecordAt });
        }
        const result = await rawPatchPipeline(parked.id, { action: "resolve-decision", clientRequestId: `amended-custody-${recovery}`,
          answer: "Continue from the reviewed branch.", expectedStageId: "build", expectedAttempt: 2,
          expectedRevision: pipelineRevision(parked) }, f.h.ports, OPERATOR_PAUSE_RESUME_ACTOR);
        if (recovery === "running") {
          expect(result).toMatchObject({ status: 409, error: expect.stringContaining("producer repair turn") });
          expect(current()).toEqual(parked);
          return;
        }
        expect(result.error).toBeUndefined();
        expect(current().runs[0]!.attempts).toHaveLength(3);
        expect(current().lastPassedCommit).toBe(unpublished);
        expect(await f.git(f.remote, "rev-parse", remoteRef)).toBe(remoteHead);
      }
      expect(current().runs[0]!.attempts[1]!.report).toEqual(attempt.report);
      expect(current().runs[0]!.attempts[1]!.verdict).toEqual(attempt.verdict);
      expect(await f.git(f.lane(), "rev-parse", "HEAD")).toBe(head);
    } finally { f.close(); }
  });

test("a passed replacement's custody refusal can be answered without resetting its checkout", async () => {
  const f = await fixture();
  try {
    const head = await f.commit("lost attempt output");
    const old = current().runs[0]!.attempts[0]!;
    // Model a commit whose creation cannot be attributed to any launch.
    fs.unlinkSync(path.join(stageGitReceiptDirectory(old.launchId!), "commits", head));
    f.h.durableTurns.set(old.agentPath!, { turn: "busy", message: null, lastRecordAt: Date.parse(old.startedAt!) + 1 });
    f.h.advanceWallClock(600_000);
    f.h.ports.conversationTurnInterrupted = async () => "dead";
    await tickPipelines([entry(old.agentPath!)], f.h.ports);
    await tickPipelines([], f.h.ports);
    expect(current().runs[0]!.attempts[1]!.restartContext).toMatchObject({ previousAttempt: 1, cause: "host-lost" });
    await f.finish(2);
    const parked = current();
    expect(parked.state).toBe("needs_decision");
    expect(parked.stateDetail).toContain("not created in the attempt worktree");
    expect(parked.runs[0]!.attempts[1]!.verdict?.status).toBe("pass");
    f.h.setConversationActive(false);
    const request = { action: "resolve-decision" as const, clientRequestId: "answer-custody-refusal",
      answer: "Investigate the missing creation receipt while preserving the accepted history.",
      expectedStageId: "build", expectedAttempt: 2, expectedRevision: pipelineRevision(parked) };
    const result = await rawPatchPipeline(parked.id, request, f.h.ports, OPERATOR_PAUSE_RESUME_ACTOR);
    expect(result.error).toBeUndefined();
    expect(current().runs[0]!.attempts[1]!.report).toEqual(parked.runs[0]!.attempts[1]!.report);
    expect(current().runs[0]!.attempts[1]!.completedAt).toBe(current().decisionAnswers!.at(-1)!.at);
    expect((await rawPatchPipeline(parked.id, request, f.h.ports, OPERATOR_PAUSE_RESUME_ACTOR)).replayed).toBe(true);
    expect(await f.git(f.lane(), "rev-parse", "HEAD")).toBe(head);
    await tickPipelines([], f.h.ports);
    expect(f.h.spawnInputs[2]!.prompt).toContain("not created in the attempt worktree");
    await f.finish(3);
    // An answer starts repair work; it grants no creation proof of its own.
    expect(current().state).toBe("needs_decision");
    expect(current().publishedCommit).toBeNull();
    expect(await f.git(f.lane(), "rev-parse", "HEAD")).toBe(head);
  } finally { f.close(); }
});

test.each(["active", "unknown", "busy", "queued", "revision", "actor", "changed during read", "unrelated park"] as const)
("a custody decision retains its %s fence", async fence => {
  const f = await fixture();
  try {
    const head = await f.commit("unrecorded output");
    const attempt = current().runs[0]!.attempts[0]!;
    fs.unlinkSync(path.join(stageGitReceiptDirectory(attempt.launchId!), "commits", head));
    await f.finish();
    expect(current().stateDetail).toContain("not created in the attempt worktree");
    f.h.setConversationActive(false);
    if (fence === "active") f.h.setConversationActive(true);
    if (fence === "unknown") f.h.setConversationActive(null);
    if (fence === "busy") f.h.ports.durableTurnEvidence = async () => ({ turn: "busy", message: null });
    if (fence === "queued") f.h.ports.conversationDeliveryOutstanding = () => true;
    if (fence === "changed during read") f.h.ports.conversationAgentActive = async () => {
      const moved = current(); moved.state = "paused"; savePipelines([moved]); return false;
    };
    if (fence === "unrelated park") {
      const moved = current(); moved.stateDetail = "another settlement refusal"; savePipelines([moved]);
    }
    const parked = current();
    const result = await rawPatchPipeline(parked.id, { action: "resolve-decision", clientRequestId: `custody-fence-${fence}`,
      answer: "Investigate custody.", expectedStageId: "build", expectedAttempt: 1,
      expectedRevision: fence === "revision" ? "0".repeat(64) : pipelineRevision(parked) }, f.h.ports,
    fence === "actor" ? { kind: "agent", role: "builder", conversationId: "conversation_other" } : OPERATOR_PAUSE_RESUME_ACTOR);
    expect(result.status).toBe(fence === "actor" ? 403 : 409);
    expect(current().runs[0]!.attempts).toHaveLength(1);
    expect(current().publishedCommit).toBeNull();
    expect(await f.git(f.lane(), "rev-parse", "HEAD")).toBe(head);
  } finally { f.close(); }
});

test("a replacement inherits creation receipts for output adopted from the lost producer's scratch worktree", async () => {
  const f = await fixture();
  try {
    const scratch = path.join(f.root, "scratch-output");
    await f.git(f.lane(), "worktree", "add", "--detach", scratch, "HEAD");
    await f.agentGit(scratch, "commit", "--allow-empty", "-m", "lost producer scratch output");
    const lost = await f.git(scratch, "rev-parse", "HEAD");
    const old = current().runs[0]!.attempts[0]!;
    expect(fs.existsSync(path.join(stageGitReceiptDirectory(old.launchId!), "commits", lost))).toBe(true);
    f.h.durableTurns.set(old.agentPath!, { turn: "busy", message: null, lastRecordAt: Date.parse(old.startedAt!) + 1 });
    f.h.advanceWallClock(600_000); f.h.ports.conversationTurnInterrupted = async () => "dead";
    await tickPipelines([entry(old.agentPath!)], f.h.ports); await tickPipelines([], f.h.ports);
    expect(current().runs[0]!.attempts).toHaveLength(2);
    await f.git(f.lane(), "merge", "--ff-only", lost);
    const head = await f.commit("replacement completes scratch output"); await f.finish(2);
    expect(current().stateDetail).toBeNull();
    expect(current()).toMatchObject({ lastPassedCommit: head, publishedCommit: head, cursor: { stageId: "review", state: "pending" } });
  } finally { f.close(); }
});

test("a decision repair after replacement keeps the accepted proof boundary", async () => {
  const f = await fixture();
  try {
    const first = await f.commit("lost attempt output");
    const old = current().runs[0]!.attempts[0]!;
    f.h.durableTurns.set(old.agentPath!, { turn: "busy", message: null, lastRecordAt: Date.parse(old.startedAt!) + 1 });
    f.h.advanceWallClock(600_000); f.h.ports.conversationTurnInterrupted = async () => "dead";
    await tickPipelines([entry(old.agentPath!)], f.h.ports); await tickPipelines([], f.h.ports);
    expect(current().runs[0]!.attempts).toHaveLength(2);

    const accepted = await f.commit("replacement implementation");
    f.refuse(); await f.finish(2);
    expect(current().state).toBe("needs_decision");
    expect(current().lastPassedCommit).toBe(accepted);
    expect(accepted).not.toBe(first);

    f.h.setConversationActive(false);
    await rawPatchPipeline(current().id, { action: "resolve-decision", clientRequestId: "replacement-publication-repair",
      answer: "Repair the publication failure and retry.", expectedStageId: "build", expectedAttempt: 2,
      expectedRevision: pipelineRevision(current()) }, f.h.ports, OPERATOR_PAUSE_RESUME_ACTOR);
    fs.unlinkSync(path.join(f.hooks, "pre-push")); await tickPipelines([], f.h.ports);
    const repaired = await f.commit("decision repair output"); await f.finish(3);
    expect(current()).toMatchObject({ lastPassedCommit: repaired, publishedCommit: repaired,
      cursor: { stageId: "review", state: "pending" } });
  } finally { f.close(); }
});

test.each(["foreign", "main-only", "rewritten", "forged-reflog"])("publication preserves an accepted head when the moved producer head is %s", async shape => {
  const f = await fixture();
  try {
    const accepted = await f.commit("implementation"); f.refuse(); await f.finish();
    fs.unlinkSync(path.join(f.hooks, "pre-push"));
    let moved: string;
    if (shape === "rewritten") {
      await f.git(f.lane(), "commit", "--amend", "-m", "rewritten implementation");
      moved = await f.git(f.lane(), "rev-parse", "HEAD");
    } else if (shape === "main-only") {
      // A main fast-forward after a previously integrated accepted head must
      // not transfer a producer's pass to a head with no producer receipt.
      await f.git(f.repo, "merge", "--ff-only", accepted);
      await f.git(f.repo, "commit", "--allow-empty", "-m", "main after accepted");
      moved = await f.git(f.repo, "rev-parse", "HEAD");
      await f.git(f.repo, "push", "origin", "main");
      await f.git(f.lane(), "fetch", "origin", "main");
      await f.git(f.lane(), "merge", "--ff-only", moved);
    } else {
      const foreign = path.join(f.root, "foreign");
      await f.git(f.lane(), "worktree", "add", "--detach", foreign, accepted);
      await f.git(foreign, "commit", "--allow-empty", "-m", "foreign suffix");
      moved = await f.git(foreign, "rev-parse", "HEAD");
      const result = await f.execute("git", ["reset", "--hard", moved], f.lane(),
        { GIT_REFLOG_ACTION: shape === "forged-reflog" ? "commit" : undefined });
      expect(result.code).toBe(0);
    }
    expect(moved).not.toBe(accepted);
    expect((await rawPatchPipeline(current().id, { action: "retry-stage" }, f.h.ports)).error).toBeUndefined();
    await tickPipelines([], f.h.ports);
    expect(current().state).toBe("needs_decision");
    expect(current().lastPassedCommit).toBe(accepted);
    expect(current().publishedCommit).toBeNull();
    expect(await f.git(f.lane(), "rev-parse", "HEAD")).toBe(moved);
    // A manual retry of the unstarted repair retains the same custody gate.
    expect((await rawPatchPipeline(current().id, { action: "retry-stage" }, f.h.ports)).error).toBeUndefined();
    await tickPipelines([], f.h.ports);
    expect(current().state).toBe("needs_decision");
    expect(current().lastPassedCommit).toBe(accepted);
    expect(f.h.spawnInputs).toHaveLength(1);
  } finally { f.close(); }
});

test("a publication decision retains actor, revision, publisher and producer fences", async () => {
  const f = await fixture();
  try {
    await f.commit("implementation"); f.refuse(); await f.finish();
    const parked = current();
    const request = { action: "resolve-decision" as const, clientRequestId: "fenced-repair", answer: "Repair the refusal.",
      expectedStageId: "build", expectedAttempt: 1, expectedRevision: pipelineRevision(parked) };
    const before = structuredClone(parked);
    expect((await rawPatchPipeline(parked.id, request, f.h.ports,
      { kind: "agent", role: "builder", conversationId: "conversation_other" })).status).toBe(403);
    expect((await rawPatchPipeline(parked.id, { ...request, expectedRevision: "0".repeat(64) }, f.h.ports, OPERATOR_PAUSE_RESUME_ACTOR)).status).toBe(409);
    f.h.setConversationActive(true);
    expect((await rawPatchPipeline(parked.id, request, f.h.ports, OPERATOR_PAUSE_RESUME_ACTOR)).error).toContain("producer repair turn");
    f.h.setConversationActive(false);
    expect(current()).toEqual(before);
    const publishing = current(); publishing.delivery!.operation!.state = "running"; savePipelines([publishing]);
    const publisherRequest = { ...request, expectedRevision: pipelineRevision(current()) };
    expect((await rawPatchPipeline(parked.id, publisherRequest, f.h.ports, OPERATOR_PAUSE_RESUME_ACTOR)).status).toBe(409);
    expect(current().runs[0]!.attempts).toHaveLength(1);
    expect(f.h.spawnInputs).toHaveLength(1);
  } finally { f.close(); }
});

test.each(["unavailable", "unknown"] as const)("a publication decision stays parked when producer evidence is %s", async evidenceKind => {
  const f = await fixture();
  try {
    await f.commit("implementation"); f.refuse(); await f.finish();
    const parked = current();
    f.h.ports.conversationAgentActive = async () => null;
    f.h.ports.durableTurnEvidence = async () => {
      if (evidenceKind === "unavailable") throw new Error("transcript read failed");
      return { turn: "unknown", message: null };
    };
    const result = await rawPatchPipeline(parked.id, { action: "resolve-decision", clientRequestId: `unknown-producer-${evidenceKind}`,
      answer: "Retry after repairing publication.", expectedStageId: "build", expectedAttempt: 1,
      expectedRevision: pipelineRevision(parked) }, f.h.ports, OPERATOR_PAUSE_RESUME_ACTOR);
    expect(result.status).toBe(409);
    expect(result.error).toContain("producer repair turn");
    expect(current()).toEqual(parked);
    expect(current().runs[0]!.attempts).toHaveLength(1);
    expect(f.h.spawnInputs).toHaveLength(1);
  } finally { f.close(); }
});

test("terminal evidence for the repair turn permits a decision when activity is unavailable", async () => {
  const f = await fixture();
  try {
    await f.commit("implementation"); f.refuse(); await f.finish();
    const parked = current();
    const attempt = parked.runs[0]!.attempts[0]!;
    const requestedAt = f.h.ports.now();
    const responseAt = Date.parse(requestedAt) + 1;
    attempt.publicationRepair = { sha: parked.lastPassedCommit!, baseSha: parked.baseRef,
      operationId: parked.delivery!.operation!.id, stageId: "build", attempt: 1, refusedAt: requestedAt,
      detail: "pre-push refused", paths: [], messageTs: Date.parse(requestedAt) - 1,
      requestedAt, settledAt: requestedAt };
    savePipelines([parked]);
    f.h.ports.conversationAgentActive = async () => null;
    f.h.ports.durableTurnEvidence = async () => ({ turn: "terminal", message: { text: "repair response", ts: responseAt }, lastRecordAt: responseAt });
    const result = await rawPatchPipeline(parked.id, { action: "resolve-decision", clientRequestId: "terminal-repair-evidence",
      answer: "Retry after the producer finished its repair turn.", expectedStageId: "build", expectedAttempt: 1,
      expectedRevision: pipelineRevision(current()) }, f.h.ports, OPERATOR_PAUSE_RESUME_ACTOR);
    expect(result.error).toBeUndefined();
    expect(current().runs[0]!.attempts).toHaveLength(2);
  } finally { f.close(); }
});

test("producer reads stay outside the shared mutation lease and stale decisions are refused", async () => {
  const f = await fixture();
  const previousWait = process.env.LLV_PIPELINE_LOCK_WAIT_MS;
  let entered!: () => void;
  let release!: () => void;
  const reading = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  try {
    await f.commit("implementation"); f.refuse(); await f.finish();
    const parked = current();
    f.h.ports.conversationAgentActive = async () => { entered(); await held; return false; };
    process.env.LLV_PIPELINE_LOCK_WAIT_MS = "0";
    const request = { action: "resolve-decision" as const, clientRequestId: "held-producer-read",
      answer: "Retry after repairing publication.", expectedStageId: "build", expectedAttempt: 1,
      expectedRevision: pipelineRevision(parked) };
    const decision = rawPatchPipeline(parked.id, request, f.h.ports, OPERATOR_PAUSE_RESUME_ACTOR);
    await reading;

    const other = await createPipelineFromRequest({ task: "Unrelated lane mutation", repoDir: f.repo,
      baseRef: await f.git(f.repo, "rev-parse", "HEAD"), stages: stages as never }, f.h.ports);
    expect(other.error).toBeUndefined();
    const changed = await rawPatchPipeline(parked.id, { action: "pause" }, f.h.ports, OPERATOR_PAUSE_RESUME_ACTOR);
    expect(changed.error).toBeUndefined();
    release();
    const refused = await decision;
    expect(refused.code).toBe("STAGE_CHANGED");
    expect(current().runs[0]!.attempts).toHaveLength(1);
  } finally {
    release();
    if (previousWait === undefined) delete process.env.LLV_PIPELINE_LOCK_WAIT_MS;
    else process.env.LLV_PIPELINE_LOCK_WAIT_MS = previousWait;
    f.close();
  }
});

test.each(["status", "branch", "head"])("a producer repair head raced at its final %s observation stays unpublished", async observation => {
  const f = await fixture();
  try {
    const accepted = await f.commit("implementation"); f.refuse(); await f.finish();
    const repaired = await f.commit("producer repair");
    fs.unlinkSync(path.join(f.hooks, "pre-push"));
    await rawPatchPipeline(current().id, { action: "retry-stage" }, f.h.ports);
    const exec = f.h.ports.exec;
    let finalProof = false, raced = false;
    f.h.ports.exec = async (command, args, cwd, env, options) => {
      if (args[0] === "status" && args[1] === "--porcelain" && args.length === 2) finalProof = true;
      const matches = observation === "status" ? args[0] === "status" && args[1] === "--porcelain" && args.length === 2
        : observation === "branch" ? finalProof && args[0] === "branch" && args[1] === "--show-current"
        : finalProof && args[0] === "rev-parse" && args[1] === "HEAD";
      if (matches && !raced) {
        raced = true;
        await f.git(f.lane(), "reset", "--hard", accepted);
      }
      return exec(command, args, cwd, env, options);
    };
    await tickPipelines([], f.h.ports);
    expect(raced).toBe(true);
    expect(current().lastPassedCommit).toBe(accepted);
    expect(current().publishedCommit).toBeNull();
    expect(current().state).toBe("needs_decision");
    expect(repaired).not.toBe(accepted);
  } finally { f.close(); }
});
