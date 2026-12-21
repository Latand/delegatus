import { pipelineRoleLookup } from "./roles";
import { expect, spyOn, test, spawn, spawnSync, fs, os, path, Database, selectProjectAccount, CONTROLLER_ARTIFACT_GIT_PATHS, engineModule, defaultPipelinePorts, tickPipelines, AgentRegistry, setAgentRegistryForTests, createPipelineFromRequest, loadPipelines, savePipelines, durableStageTurnEvidence, edgeRoundsUsed, patchPipeline, closeAndDrain, RUN_STAGES, ORIGIN_MAIN_SHA, entry, harness, REMOTE_BRANCH, create, exhaustVerdictRecovery, provisionRetryClock, STAGE_HEAD, PASS_TEXT, runningStructuredStage, networkDown, PROVIDER_LIMIT_NOTICE, LIMITED_ACCOUNT, SPARE_ACCOUNT, LIMITED_ACCOUNT_LABEL, stageTranscript, limitInterruptedTranscript, codexUsageLimitTranscript, readFixtures, stampPipelinePrompt, severedToolTranscript, truncatedMidTurnTranscript, usageLimitPorts, usageLimitStage } from "./engine.fixture";
import type { AgentRegistryType, DurableQuotaObservation, PipelinePorts } from "./engine.fixture";

test("an internal terminal pass an older build left waiting on publication closes without the network (#1692)", async () => {
  const h = harness();
  await create(h.ports, [{ id: "build", kind: "run", prompt: "build", next: null }] as never, REMOTE_BRANCH);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  const { remoteCalls } = networkDown(h);
  const waiting = loadPipelines()[0]!;
  const accepted = waiting.lastPassedCommit!;
  const at = h.ports.now();
  Object.assign(waiting.runs[0]!.attempts[0]!, { state: "passed", verdict: { status: "pass", findings: [] }, completedAt: at });
  waiting.cursor!.state = "committing";
  waiting.stateDetail = "passed but unpublished: the delivery remote is unavailable";
  const delivery = waiting.delivery!;
  delivery.operation = { id: "legacy-publication", epoch: delivery.epoch, sha: accepted, state: "settled",
    passedStage: true, result: { ok: true, remote: "unavailable", sha: accepted } };

  /* An explicitly internal lane can settle a previously waiting pass locally. */
  waiting.publication = "internal";
  savePipelines([waiting]);
  await tickPipelines([], h.ports);

  const completed = loadPipelines()[0]!;
  expect(completed.state).toBe("completed");
  expect(completed.runs[0]!.attempts[0]).toMatchObject({ state: "passed", error: null });
  expect(remoteCalls).toEqual([]);
});

test("an internal pipeline pinned to a baseRef is created and provisioned with the network unreachable (#1692)", async () => {
  const h = harness();
  const { remoteCalls } = networkDown(h);
  const exec = spyOn(h.ports, "exec");
  const { scheduled, advance } = provisionRetryClock(h);
  savePipelines([]);

  const created = await createPipelineFromRequest({ task: "Pinned offline", repoDir: "/repo", baseRef: ORIGIN_MAIN_SHA, stages: RUN_STAGES as never }, h.ports);
  expect(created.pipeline).toMatchObject({ state: "provisioning", baseRef: ORIGIN_MAIN_SHA });
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]).toMatchObject({ state: "running", baseRef: ORIGIN_MAIN_SHA, lastPassedCommit: ORIGIN_MAIN_SHA });
  expect(remoteCalls).toEqual([]);

  /* Without a pin the base is the CONTROLLER's to resolve (#1799), so the
     create itself still touches no remote; the remote that cannot answer is
     asked again on a bounded backoff (#2220), and then parks the admitted
     lane rather than letting it guess a base. */
  savePipelines([]);
  const unpinned = await createPipelineFromRequest({ task: "Unpinned offline", repoDir: "/repo", stages: RUN_STAGES as never }, h.ports);
  expect(unpinned.pipeline).toMatchObject({ state: "provisioning", baseBranch: "main", baseRef: "" });
  expect(remoteCalls).toEqual([]);

  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]).toMatchObject({ state: "provisioning", baseRef: "" });
  expect(loadPipelines()[0]!.stateDetail).toStartWith("provisioning deferred: the network connection failed (fetching origin/main: ssh: connect to host example.invalid port 22: Connection timed out");
  for (let pass = 0; pass < 20 && loadPipelines()[0]!.state === "provisioning"; pass += 1) {
    advance(scheduled.at(-1)!);
    await tickPipelines([], h.ports);
  }

  const parked = loadPipelines()[0]!;
  expect(parked.state).toBe("needs_decision");
  expect(parked.stateDetail).toContain("fetching origin/main: ssh: connect to host example.invalid port 22: Connection timed out");
  expect(parked.baseRef).toBe("");
  expect(new Set(remoteCalls)).toEqual(new Set(["git fetch --no-tags origin +refs/heads/main:refs/remotes/origin/main"]));
  expect(remoteCalls).toHaveLength(scheduled.length + 1);
  expect(exec.mock.calls.filter(([command, args]) => command === "git" && args[0] === "fetch")).toEqual(
    remoteCalls.map(() => ["git", ["fetch", "--no-tags", "origin", "+refs/heads/main:refs/remotes/origin/main"], "/repo", undefined, { timeoutMs: 60_000, signal: expect.any(AbortSignal), inheritFd: undefined, additionalInheritedFds: undefined }]),
  );
});

test("pipeline creation accepts the two publication policies and refuses anything else (#1692)", async () => {
  const h = harness();
  expect((await create(h.ports, RUN_STAGES as never, REMOTE_BRANCH)).publication).toBe("remote-branch");
  expect((await create(h.ports, RUN_STAGES as never, { publication: "internal" })).publication).toBe("internal");
  savePipelines([]);
  const refused = await createPipelineFromRequest({ task: "Ship", repoDir: "/repo", stages: RUN_STAGES as never, publication: "github" as never }, h.ports);
  expect(refused.status).toBe(400);
  expect(refused.violations).toContainEqual(expect.objectContaining({ field: "publication", message: "publication must be internal or remote-branch" }));
});

test("failed stages park and retry without discarding checkout work", async () => {
  const h = harness();
  const pipeline = await create(h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([h.finish("/codex/stage-1.jsonl", "fail", "blocked")], h.ports);
  const parked = loadPipelines()[0]!;
  expect(parked.state).toBe("needs_decision");
  expect(parked.cursor).toEqual({ stageId: "plan", state: "pending", input: null, activatedBy: null, admittedAt: pipeline.createdAt });
  expect(parked.runs[0]!.attempts[0]).toMatchObject({ state: "failed", verdict: { status: "fail" } });
  await patchPipeline(pipeline.id, { action: "retry-stage" }, h.ports);
  expect(h.calls.some((call) => call.includes("reset --hard") || call.includes("clean -fd"))).toBe(false);
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.runs[0]!.attempts).toHaveLength(2);
});

test("issue 533: receipt retry validates the current stage and failed launch identity", async () => {
  const h = harness();
  const pipeline = await create(h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([h.finish("/codex/stage-1.jsonl", "fail", "blocked")], h.ports);
  const parked = loadPipelines()[0]!;
  const attempt = parked.runs[0]!.attempts[0]!;
  expect(attempt.launchId).toBeString();
  const launchId = attempt.launchId!;
  h.ports.spawnReceipt = (candidate) => candidate === launchId ? {
    state: "failed", launchId, conversationId: attempt.conversationId!, sessionId: attempt.sessionId,
    "transcript": attempt.agentPath, paneId: attempt.paneId,
  } : null;

  expect(await patchPipeline(pipeline.id, {
    action: "retry-stage",
    stageId: "build",
    launchId,
  }, h.ports)).toMatchObject({ status: 409, error: expect.stringContaining("stage") });
  expect(await patchPipeline(pipeline.id, {
    action: "retry-stage",
    stageId: "plan",
    launchId: "launch-stale-history",
  }, h.ports)).toMatchObject({ status: 409, error: expect.stringContaining("launch") });
  expect(h.calls.some((call) => call.includes("reset --hard"))).toBe(false);

  expect((await patchPipeline(pipeline.id, {
    action: "retry-stage",
    stageId: "plan",
    launchId,
  }, h.ports)).pipeline?.state).toBe("running");
  expect(await patchPipeline(pipeline.id, {
    action: "retry-stage",
    stageId: "plan",
    launchId,
  }, h.ports)).toMatchObject({ status: 409 });
});

test("issue 533: a matching receipt that settles late cannot spawn a retry", async () => {
  const h = harness();
  const pipeline = await create(h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  const parked = loadPipelines()[0]!;
  const attempt = parked.runs[0]!.attempts[0]!;
  expect(attempt.launchId).toBeString();
  const launchId = attempt.launchId!;
  attempt.state = "needs_decision";
  attempt.sessionId = null;
  attempt.agentPath = null;
  attempt.paneId = null;
  attempt.error = "stage spawn cannot recover from receipt state failed";
  parked.state = "needs_decision";
  parked.stateDetail = attempt.error;
  savePipelines([parked]);
  const spawnCount = h.calls.filter((call) => call.startsWith("spawn:")).length;
  h.ports.spawnReceipt = (candidate) => candidate === launchId ? {
    state: "completed",
    launchId,
    conversationId: attempt.conversationId!,
    sessionId: "late-success",
    "transcript": "/codex/stage-1.jsonl",
    paneId: null,
  } : null;

  expect(await patchPipeline(pipeline.id, {
    action: "retry-stage",
  }, h.ports)).toMatchObject({ status: 409, error: expect.stringContaining("settled") });
  expect(h.calls.some((call) => call.includes("reset --hard"))).toBe(false);

  await tickPipelines([], h.ports);
  expect(h.calls.filter((call) => call.startsWith("spawn:")).length).toBe(spawnCount);
  const afterTick = loadPipelines()[0]!;
  expect(afterTick).toMatchObject({
    state: "running",
    stateDetail: null,
    cursor: { stageId: "plan", state: "running" },
  });
  expect(afterTick.runs[0]!.attempts).toEqual([
    expect.objectContaining({
      state: "running",
      launchId,
      conversationId: attempt.conversationId,
      sessionId: "late-success",
      agentPath: "/codex/stage-1.jsonl",
      error: null,
    }),
  ]);
});

test("issue 533: a cross-process late recovery loses atomically to a claimed retry", async () => {
  const h = harness();
  const pipeline = await create(h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([h.finish("/codex/stage-1.jsonl", "fail", "blocked")], h.ports);
  const registryPath = path.join(process.env.LLV_STATE_DIR!, `retry-race-${pipeline.id}.json`);
  const retryRegistry = new AgentRegistry(registryPath, undefined, undefined, { sqliteMode: "off" });
  const competingRegistry = new AgentRegistry(registryPath, undefined, undefined, { sqliteMode: "off" });
  const begun = retryRegistry.beginSpawnRequest({
    engine: "codex",
    cwd: pipeline.worktreeDir,
    transport: "structured",
    accountId: "work",
    launchProfile: { title: "Recover claimed pipeline retry" },
  });
  if (begun.kind !== "created") throw new Error("spawn receipt was unavailable");
  const key = { engine: "codex" as const, sessionId: `retry-race-${pipeline.id}` };
  const artifactPath = path.join(pipeline.worktreeDir, "late-original.jsonl");
  retryRegistry.stageStructuredSpawn(begun.receipt.launchId, {
    key, artifactPath, cwd: pipeline.worktreeDir, accountId: "work", status: "dead",
    host: null, structuredHost: null, claimEpoch: 0, claimOwner: null, pendingAction: null,
  });
  retryRegistry.failStructuredSpawn(begun.receipt.launchId, "host loss confirmed");
  const persisted = loadPipelines()[0]!;
  const attempt = persisted.runs[0]!.attempts[0]!;
  attempt.launchId = begun.receipt.launchId;
  attempt.conversationId = begun.receipt.conversationId;
  attempt.sessionId = key.sessionId;
  attempt.agentPath = artifactPath;
  attempt.paneId = null;
  // Receipt claims protect launches that never settled. A verdict and
  // completion time instead authorize a stage retry without a launch claim.
  attempt.verdict = null;
  attempt.completedAt = null;
  savePipelines([persisted]);
  h.ports.spawnReceipt = (launchId) => {
    const receipt = retryRegistry.readOnlySnapshot().receipts[launchId];
    return receipt ? {
      state: receipt.state, launchId, conversationId: receipt.conversationId,
      sessionId: receipt.key?.sessionId ?? null, "transcript": receipt.artifactPath, paneId: null,
    } : null;
  };
  let lateRecovery: ReturnType<AgentRegistryType["recoverStructuredSpawnFromEvidence"]> | null = null;
  h.ports.claimSpawnRetry = (launchId, claimId) => {
    const claim = retryRegistry.claimFailedSpawnForRetry(launchId, claimId);
    lateRecovery = competingRegistry.recoverStructuredSpawnFromEvidence(launchId, {
      key, artifactPath, cwd: pipeline.worktreeDir, accountId: "work",
      launchProfile: begun.receipt.launchProfile, status: "live", host: null, structuredHost: null,
      claimEpoch: 0, claimOwner: null, pendingAction: null,
    });
    return claim.kind;
  };
  const spawnCount = h.calls.filter((call) => call.startsWith("spawn:")).length;

  expect((await patchPipeline(pipeline.id, {
    action: "retry-stage",
  }, h.ports)).pipeline?.state).toBe("running");
  expect(lateRecovery).toMatchObject({ kind: "conflict" });
  expect(competingRegistry.snapshot().receipts[begun.receipt.launchId]).toMatchObject({
    state: "failed",
    retryClaim: { claimId: expect.any(String) },
  });
  await tickPipelines([], h.ports);
  expect(h.calls.filter((call) => call.startsWith("spawn:")).length).toBe(spawnCount + 1);
});

test("a stage retry supersedes the prior attempt's conversation and numbers its round (#383)", async () => {
  const h = harness();
  const pipeline = await create(h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  expect(h.calls).toContain(`spawn:pipeline_${pipeline.id}_plan_1:parent=/codex/creator.jsonl:supersedes=none`);

  await tickPipelines([h.finish("/codex/stage-1.jsonl", "fail", "blocked")], h.ports);
  await patchPipeline(pipeline.id, { action: "retry-stage" }, h.ports);
  await tickPipelines([], h.ports);

  /* Attempt 2 chains onto attempt 1's conversation; the durable membership
     carries the round so decks number chained recoveries. */
  expect(h.calls).toContain(`spawn:pipeline_${pipeline.id}_plan_2:parent=/codex/creator.jsonl:supersedes=conversation_stage_1`);
  expect(h.calls).toContain(`membership:pipeline:${pipeline.id}:plan:2:architect:0:round=2`);

  /* A second failure and retry chains again from attempt 2, never re-naming
     attempt 1 — chains stay linear across repeated recovery. */
  await tickPipelines([h.finish("/codex/stage-2.jsonl", "fail", "still blocked")], h.ports);
  await patchPipeline(pipeline.id, { action: "retry-stage" }, h.ports);
  await tickPipelines([], h.ports);
  expect(h.calls).toContain(`spawn:pipeline_${pipeline.id}_plan_3:parent=/codex/creator.jsonl:supersedes=conversation_stage_2`);
});

test("issue 533: retry replays the pipeline launch contract from durable stage state", async () => {
  const h = harness();
  const launches: Array<Parameters<PipelinePorts["spawnAgent"]>[0]> = [];
  const spawn = h.ports.spawnAgent;
  h.ports.spawnAgent = async (input, onReserved) => {
    launches.push(structuredClone(input));
    return spawn(input, onReserved);
  };
  const pipeline = await create(h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([h.finish("/codex/stage-1.jsonl", "fail", "blocked")], h.ports);
  const firstAttempt = loadPipelines()[0]!.runs[0]!.attempts[0]!;
  expect(firstAttempt.launchId).toBeString();
  h.ports.spawnReceipt = (candidate) => candidate === firstAttempt.launchId ? {
    state: "failed", launchId: firstAttempt.launchId!, conversationId: firstAttempt.conversationId!,
    sessionId: firstAttempt.sessionId, "transcript": firstAttempt.agentPath, paneId: firstAttempt.paneId,
  } : null;
  expect((await patchPipeline(pipeline.id, { action: "takeover", expectedOwner: pipeline.id, expectedEpoch: 1, reason: "resume the original publication lane" }, h.ports)).pipeline?.delivery?.active).toBe(true);
  await patchPipeline(pipeline.id, {
    action: "retry-stage", stageId: "plan", launchId: firstAttempt.launchId!,
  }, h.ports);
  await tickPipelines([], h.ports);

  const [first, retry] = launches;
  expect(retry).toMatchObject({
    role: first!.role,
    cwd: first!.cwd,
    "prompt": first!.prompt,
    parentPath: first!.parentPath,
    creatorConversationId: first!.creatorConversationId,
    membership: {
      kind: "pipeline", containerId: pipeline.id, role: first!.membership.role,
      stageId: "plan", stageOrder: 0, parentConversationId: null,
    },
    supersedes: "conversation_stage_1",
  });
  expect(retry!.membership.slot).toBe("plan:2");
  expect(retry!.membership.round).toBe(2);
});

test("a retried attempt whose predecessor never reserved a conversation records nothing (#383)", async () => {
  const h = harness();
  const pipeline = await create(h.ports);
  h.ports.spawnAgent = async (input, onReserved) => {
    h.calls.push(`spawn:${input.clientAttemptId}:supersedes=${input.supersedes ?? "none"}`);
    if (input.clientAttemptId.endsWith("_1")) throw new Error("spawn transport unavailable");
    await onReserved({ launchId: "launch-late", conversationId: "conversation_stage_late" });
    return { launchId: "launch-late", conversationId: "conversation_stage_late", sessionId: "session-late", transcript: "/codex/stage-late.jsonl", paneId: "%9" };
  };
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.state).toBe("needs_decision");

  await patchPipeline(pipeline.id, { action: "retry-stage" }, h.ports);
  await tickPipelines([], h.ports);
  expect(h.calls).toContain(`spawn:pipeline_${pipeline.id}_plan_2:supersedes=none`);
});

test("skip-stage cannot send a failed review to release publication, even with an accepted SHA", async () => {
  const h = harness();
  h.ports.roleLookup = pipelineRoleLookup;
  const pipeline = await create(h.ports, [
    { id: "review", kind: "run", role: { roleId: "reviewer" }, prompt: "Review", next: "publish" },
    { id: "publish", kind: "run", role: { roleId: "deployer", params: { mode: "release" } }, prompt: "Publish", next: null },
  ] as never, REMOTE_BRANCH);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([h.finish("/codex/stage-1.jsonl", "fail", "changes required")], h.ports);

  const parked = loadPipelines()[0]!;
  expect(parked.state).toBe("needs_decision");
  for (const acceptedSha of [undefined, parked.lastPassedCommit]) {
    const result = await engineModule.patchPipeline(pipeline.id, { action: "skip-stage", acceptedSha }, h.ports);
    expect(result.status).toBe(409);
    expect(result.error).toMatch(/accepted review checkpoint for the exact published head.*Retry the review.*accept-head/);
  }
  await tickPipelines([], h.ports);
  const after = loadPipelines()[0]!;
  expect(after.cursor?.stageId).toBe("review");
  expect(after.remoteAction).toEqual(parked.remoteAction);
  expect(after.runs).toEqual(parked.runs);
});

test("skip-stage advances from the current clean head without cleaning", async () => {
  const h = harness();
  const pipeline = await create(h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([h.finish("/codex/stage-1.jsonl", "needs_decision", "operator choice")], h.ports);
  const result = await patchPipeline(pipeline.id, { action: "skip-stage" }, h.ports);
  expect(result.pipeline?.cursor?.stageId).toBe("build");
  expect(h.calls.some((call) => call.includes("reset --hard") || call.includes("clean -fd"))).toBe(false);
});

test("a corrupt SQLite pipeline row skips the tick without escalating", async () => {
  const h = harness();
  await create(h.ports);
  const database = new Database(path.join(process.env.LLV_STATE_DIR!, "state.sqlite"), { strict: true });
  const row = database.query<{ row_key: string; value_json: string }, []>(
    "SELECT row_key, value_json FROM state_rows WHERE collection = 'pipelines' LIMIT 1",
  ).get()!;
  const writeRow = (value: string) => {
    database.exec("BEGIN IMMEDIATE");
    try {
      const revision = database.query<{ revision: number }, []>(
        "SELECT revision FROM state_collections WHERE collection = 'pipelines'",
      ).get()!.revision + 1;
      database.query("UPDATE state_rows SET value_json = ?, row_revision = ? WHERE collection = 'pipelines' AND row_key = ?")
        .run(value, revision, row.row_key);
      database.query("UPDATE state_collections SET revision = ? WHERE collection = 'pipelines'").run(revision);
      database.query("INSERT INTO state_changes(collection, revision, row_key, operation) VALUES ('pipelines', ?, ?, 'upsert')")
        .run(revision, row.row_key);
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  };
  try {
    writeRow("{}");
    expect(await tickPipelines([], h.ports)).toEqual({ pipelines: [], changed: false });
  } finally {
    // Malformed rows deliberately survive savePipelines([]). Restore this
    // fixture's row and invalidate readers before another case can tick.
    try { writeRow(row.value_json); } finally { database.close(); }
  }
});

test("retry preserves dirty work and skip requires a clean accepted head after verdict exhaustion (#879)", async () => {
  const exhaust = async (h: ReturnType<typeof harness>) => {
    const pipeline = await create(h.ports);
    await tickPipelines([], h.ports);
    await tickPipelines([], h.ports);
    h.messages.set("/codex/stage-1.jsonl", { text: "narrative without a JSON verdict", ts: 2_000_000 });
    const entries = [entry("/codex/stage-1.jsonl")];
    await tickPipelines(entries, h.ports);
    await exhaustVerdictRecovery(h, entries);
    expect(loadPipelines()[0]!.state).toBe("needs_decision");
    return pipeline;
  };

  for (const action of ["retry-stage", "skip-stage"] as const) {
    const clean = harness();
    const cleanPipeline = await exhaust(clean);
    clean.setPaneAlive(false);

    const recovered = await patchPipeline(cleanPipeline.id, { action }, clean.ports);

    expect(recovered.error).toBeUndefined();
    expect(clean.calls.some((call) => call.includes("reset --hard") || call.includes("clean -fd"))).toBe(false);

    const dirty = harness();
    const dirtyPipeline = await exhaust(dirty);
    const baseExec = dirty.ports.exec;
    dirty.ports.exec = (command, args, cwd) => command === "git" && args[0] === "status"
      ? { code: 0, stdout: " M src/lib/example.ts\n", stderr: "" }
      : baseExec(command, args, cwd);

    const refused = await patchPipeline(dirtyPipeline.id, { action }, dirty.ports);

    if (action === "retry-stage") expect(refused.error).toBeUndefined();
    else {
      expect(refused.status).toBe(409);
      expect(refused.error).toContain("commit the stage's work or retry it");
    }
    expect(dirty.calls.some((call) => call.includes("reset --hard") || call.includes("clean -fd"))).toBe(false);

    const publishedAhead = harness();
    const publishedAheadPipeline = await exhaust(publishedAhead);
    const publishedAheadHead = "a".repeat(40);
    const publishedAheadExec = publishedAhead.ports.exec;
    publishedAhead.ports.exec = (command, rawArgs, cwd) => {
      /* The bounded remote read runs `git` under `timeout`, so the probe has to
         look past that wrapper exactly as the harness's own exec does. */
      const args = command === "timeout" ? rawArgs.slice(rawArgs.indexOf("git") + 1) : rawArgs;
      if (args[0] === "rev-parse" && args[1] === "HEAD") {
        return { code: 0, stdout: `${publishedAheadHead}\n`, stderr: "" };
      }
      if (args[0] === "ls-remote") {
        return { code: 0, stdout: `${publishedAheadHead}\trefs/heads/${publishedAheadPipeline.branch}\n`, stderr: "" };
      }
      return publishedAheadExec(command, rawArgs, cwd);
    };

    const ahead = await patchPipeline(publishedAheadPipeline.id, { action }, publishedAhead.ports);

    if (action === "retry-stage") {
      expect(ahead.error).toBeUndefined();
      expect(publishedAhead.calls.some((call) => call.includes("reset --hard") || call.includes("clean -fd"))).toBe(false);
    } else {
      /* The skip accepts the current descendant without moving the checkout. */
      expect(ahead.error).toBeUndefined();
      expect(loadPipelines()[0]!.lastPassedCommit).toBe(publishedAheadHead);
      expect(publishedAhead.calls.some((call) => call.includes("reset --hard") || call.includes("clean -fd"))).toBe(false);
    }
  }
});

test("retry and skip recover a completed pane-hosted semantic contradiction", async () => {
  for (const action of ["retry-stage", "skip-stage"] as const) {
    const h = harness();
    const pipeline = await create(h.ports);
    await tickPipelines([], h.ports);
    await tickPipelines([], h.ports);
    h.messages.set("/codex/stage-1.jsonl", {
      text: [
        "VERDICT: REQUEST_CHANGES",
        "",
        "```json",
        '{"status":"pass"}',
        "```",
      ].join("\n"),
      ts: 5_000_000,
    });
    await tickPipelines([entry("/codex/stage-1.jsonl")], h.ports);

    const parkedAttempt = loadPipelines()[0]!.runs[0]!.attempts[0]!;
    expect(parkedAttempt).toMatchObject({
      state: "needs_decision",
      paneId: "%1",
      verdict: null,
      error: 'contradictory stage verdict: prose marker "REQUEST_CHANGES" disagrees with JSON status "pass"',
    });
    expect(parkedAttempt.completedAt).toBeTruthy();

    const recovered = await patchPipeline(pipeline.id, { action }, h.ports);
    expect(recovered.error).toBeUndefined();
    expect(recovered.pipeline?.state).toBe("running");
    expect(recovered.pipeline?.cursor).toEqual({
      admittedAt: expect.any(String),
      ...(action === "retry-stage" ? { repeatReason: "unknown" } : {}),
      stageId: action === "retry-stage" ? "plan" : "build",
      state: "pending",
      input: action === "retry-stage" ? null : "Skipped by operator.",
      activatedBy: action === "retry-stage" ? null : { stageId: "plan", attempt: 1, edge: "pass" },
      /* The hand that put the cursor there, for the attempt it launches. */
      launchedBy: { actor: { kind: "operator" }, at: expect.any(String) },
    });
  }
});

test("closing a mid-run or parked pipeline persists a record that loads back", async () => {
  const h = harness();
  /* No host and no live pane behind these stages: the close has nothing to stop
     and records the closed pipeline. A live pane is covered separately (#670). */
  h.setPaneAlive(false);
  const running = await create(h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.cursor).not.toBeNull();
  const closed = await closeAndDrain(running.id, { action: "close" }, h.ports);
  expect(closed.pipeline?.state).toBe("closed");
  expect(closed.pipeline?.cursor).toBeNull();
  expect(loadPipelines()[0]!.state).toBe("closed");

  /* The second spawn in this harness lands in stage-2.jsonl. */
  const parked = await create(h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([h.finish("/codex/stage-2.jsonl", "fail", "blocked")], h.ports);
  expect(loadPipelines()[0]!.state).toBe("needs_decision");
  await closeAndDrain(parked.id, { action: "close" }, h.ports);
  expect(loadPipelines()[0]!).toMatchObject({ state: "closed", cursor: null });
});

test("closing a running pipeline terminates its stage host and reports the stop (#670)", async () => {
  const h = harness();
  const pipeline = await create(h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  h.setStageHost("conversation_stage_1", { outcome: "stopped" });

  const closed = await closeAndDrain(pipeline.id, { action: "close" }, h.ports);

  expect(h.calls).toContain("stop-host:plan:1:conversation_stage_1");
  expect(closed.error).toBeUndefined();
  expect(closed.close).toMatchObject({
    stopped: [{ stageId: "plan", attempt: 1, conversationId: "conversation_stage_1", agentPath: "/codex/stage-1.jsonl" }],
    alreadyStopped: [],
    stillRunning: [],
  });
  expect(loadPipelines()[0]).toMatchObject({
    state: "closed",
    cursor: null,
    stateDetail: "closed; stopped 1 stage host",
  });
});

test("closing probes every host the pipeline launched, settled rounds included (#670)", async () => {
  const h = harness();
  const pipeline = await create(h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  /* A settled round's attempt state says nothing about its host: the passed
     round below is still resident, and a close that trusted the state machine
     would leave it burning quota. */
  const stored = loadPipelines();
  const buildRun = stored[0]!.runs.find((run) => run.stageId === "build")!;
  const template = stored[0]!.runs[0]!.attempts[0]!;
  buildRun.attempts.push(
    { ...structuredClone(template), n: 1, state: "passed", verdict: { status: "pass" }, conversationId: "conversation_stage_settled", agentPath: "/codex/stage-settled.jsonl", completedAt: h.ports.now() },
    { ...structuredClone(template), accounting: { ...template.accounting!, repeatReason: "unknown" }, n: 2, state: "running", conversationId: "conversation_stage_2", agentPath: "/codex/stage-2.jsonl" },
  );
  savePipelines(stored);
  h.setStageHost("conversation_stage_1", { outcome: "stopped" });
  h.setStageHost("conversation_stage_settled", { outcome: "stopped" });
  h.setStageHost("conversation_stage_2", { outcome: "stopped" });

  const closed = await closeAndDrain(pipeline.id, { action: "close" }, h.ports);

  expect(h.calls).toContain("stop-host:build:1:conversation_stage_settled");
  expect(closed.close?.stopped.map((item) => `${item.stageId}:${item.attempt}`)).toEqual(["plan:1", "build:1", "build:2"]);
  expect(loadPipelines()[0]!.stateDetail).toBe("closed; stopped 3 stage hosts");
});

test("a parked stage whose host is still resident is stopped, not read as terminal (#670)", async () => {
  const h = harness();
  const pipeline = await create(h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  /* park() writes needs_decision while the agent process is still there — the
     7.5-hour orphans of #670 were exactly this shape. */
  await tickPipelines([h.finish("/codex/stage-1.jsonl", "needs_decision", "operator choice")], h.ports);
  const parked = loadPipelines()[0]!.runs[0]!.attempts[0]!;
  expect(parked.state).toBe("needs_decision");
  h.setStageHost("conversation_stage_1", { outcome: "stopped" });

  const closed = await closeAndDrain(pipeline.id, { action: "close" }, h.ports);

  expect(h.calls).toContain("stop-host:plan:1:conversation_stage_1");
  expect(closed.close?.stopped).toMatchObject([{ stageId: "plan", attempt: 1, conversationId: "conversation_stage_1" }]);
  expect(loadPipelines()[0]).toMatchObject({ state: "closed", stateDetail: "closed; stopped 1 stage host" });
});

test("a parked stage with no resident host still reports nothing was running (#670)", async () => {
  const h = harness();
  h.setPaneAlive(false);
  const pipeline = await create(h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([h.finish("/codex/stage-1.jsonl", "needs_decision", "operator choice")], h.ports);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.state).toBe("needs_decision");

  const closed = await closeAndDrain(pipeline.id, { action: "close" }, h.ports);

  expect(closed.close).toMatchObject({
    stopped: [],
    alreadyStopped: [{ stageId: "plan", attempt: 1, conversationId: "conversation_stage_1" }],
    stillRunning: [],
  });
  expect(loadPipelines()[0]).toMatchObject({ state: "closed", stateDetail: null });
});

test("closing a pipeline whose host is already gone reports that nothing was running (#670)", async () => {
  const h = harness();
  h.setPaneAlive(false);
  h.setPaneStop({ outcome: "not-running" });
  const pipeline = await create(h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);

  const closed = await closeAndDrain(pipeline.id, { action: "close" }, h.ports);

  expect(closed.close).toMatchObject({
    stopped: [],
    alreadyStopped: [{ stageId: "plan", attempt: 1, conversationId: "conversation_stage_1" }],
    unconfirmed: [],
    stillRunning: [],
  });
  /* "closed, nothing was running" carries no stop claim of any kind. */
  expect(loadPipelines()[0]).toMatchObject({ state: "closed", stateDetail: null });
});

test("an accepted but unconfirmed kill never counts as a clean stop (#670)", async () => {
  const h = harness();
  const pipeline = await create(h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  h.setStageHost("conversation_stage_1", {
    outcome: "unconfirmed",
    operationId: "kill-op-1",
    detail: "kill accepted as queued but termination was not confirmed",
  });

  const closed = await closeAndDrain(pipeline.id, { action: "close" }, h.ports);

  /* A queued receipt is the normal first answer, so this still closes — but it
     records no stop and names the operation that may have left a survivor. */
  expect(closed.error).toBeUndefined();
  expect(closed.close).toMatchObject({
    stopped: [],
    stillRunning: [],
    unconfirmed: [{ stageId: "plan", attempt: 1, operationId: "kill-op-1" }],
  });
  expect(loadPipelines()[0]!.stateDetail).toBe(
    "closed; kill accepted as queued but termination was not confirmed for stage plan attempt 1 (conversation_stage_1) (operation kill-op-1)",
  );
  /* The possible survivor stays addressable: the lane is not hidden, and the
     durable record names the operation to chase. */
  const parked = loadPipelines()[0]!;
  expect(parked.hiddenAt).toBeNull();
  expect(parked.unconfirmedHosts).toMatchObject([{ stageId: "plan", attempt: 1, operationId: "kill-op-1" }]);

  /* Closing again once the kill is confirmed settles the lane and hides it. */
  h.setStageHost("conversation_stage_1", { outcome: "stopped" });
  const settled = await closeAndDrain(pipeline.id, { action: "close" }, h.ports);
  expect(settled.close?.unconfirmed).toEqual([]);
  expect(loadPipelines()[0]!.unconfirmedHosts).toBeUndefined();
  expect(loadPipelines()[0]!.hiddenAt).toBe(loadPipelines()[0]!.closedAt);
});

test("a teardown that runs out of budget reports the hosts it never probed (#670)", async () => {
  const h = harness();
  const pipeline = await create(h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  const stored = loadPipelines();
  const buildRun = stored[0]!.runs.find((run) => run.stageId === "build")!;
  const template = stored[0]!.runs[0]!.attempts[0]!;
  buildRun.attempts.push({ ...structuredClone(template), n: 1, state: "running", conversationId: "conversation_stage_2", agentPath: "/codex/stage-2.jsonl", paneId: "%2" });
  savePipelines(stored);
  h.setStageHost("conversation_stage_1", { outcome: "stopped" });
  h.setStageHost("conversation_stage_2", { outcome: "stopped" });
  /* The clock jumps past the drain budget after the first host. Remaining
     targets retain their pending custody for the next controller pass. */
  let reading = 0;
  h.setMonotonicClock(() => (reading += 60_000));

  const closed = await closeAndDrain(pipeline.id, { action: "close" }, h.ports);

  expect(closed.error).toBeUndefined();
  expect(closed.close?.stopped).toMatchObject([{ stageId: "plan", attempt: 1 }]);
  /* The unprobed host stays named and visible until the next drain pass. */
  expect(closed.close?.pending).toMatchObject([{ stageId: "build", attempt: 1 }]);
  expect(h.calls).not.toContain("stop-host:build:1:conversation_stage_2");
  const record = loadPipelines()[0]!;
  expect(record.hiddenAt).toBeNull();
  expect(record.closeReport?.status).toBe("pending");
  h.setMonotonicClock(() => 0);
  await engineModule.drainStageActivations(h.ports);
  expect(loadPipelines()[0]!.closeReport?.stopped).toHaveLength(2);
});

test("an unconfirmed host record retires once its host is demonstrably gone (#670)", async () => {
  const h = harness();
  h.setPaneAlive(false);
  const pipeline = await create(h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  h.setStageHost("conversation_stage_1", {
    outcome: "unconfirmed",
    operationId: "kill-op-1",
    detail: "kill accepted as queued but termination was not confirmed",
  });
  await closeAndDrain(pipeline.id, { action: "close" }, h.ports);
  expect(loadPipelines()[0]!.unconfirmedHosts).toHaveLength(1);

  /* Still resident: the lane keeps its record and stays on the board. */
  h.setHostsResident(true);
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]).toMatchObject({ hiddenAt: null });
  expect(loadPipelines()[0]!.unconfirmedHosts).toHaveLength(1);

  /* Gone: the record retires and the closed lane hides like any other. */
  h.setHostsResident(false);
  await tickPipelines([], h.ports);
  const settled = loadPipelines()[0]!;
  expect(settled.unconfirmedHosts).toBeUndefined();
  expect(settled.hiddenAt).toBe(settled.closedAt);
  /* The probe never kills anything — it only reads. */
  expect(h.calls.filter((call) => call.startsWith("stop-host:")).length).toBe(1);
});

test("an adopted stage child is stopped and counted, never silently left running (#670)", async () => {
  const h = harness();
  const pipeline = await create(h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  /* The build agent spawned a helper through the viewer; adoptAttempt seats it
     on the stage run as historical and running, with its own live host. */
  const stored = loadPipelines();
  const run = stored[0]!.runs[0]!;
  run.attempts.push({
    ...structuredClone(run.attempts[0]!),
    accounting: { ...run.attempts[0]!.accounting!, repeatReason: "unknown" },
    n: 2,
    historical: true,
    state: "running",
    conversationId: "conversation_helper",
    agentPath: "/codex/helper.jsonl",
    paneId: "%9",
  });
  savePipelines(stored);
  h.setHostsResident(true);
  h.setStageHost("conversation_stage_1", { outcome: "stopped" });
  h.setStageHost("conversation_helper", { outcome: "stopped" });

  const closed = await closeAndDrain(pipeline.id, { action: "close" }, h.ports);

  expect(h.calls).toContain("stop-host:plan:2:conversation_helper");
  expect(closed.close?.stopped).toMatchObject([
    { attempt: 1, conversationId: "conversation_stage_1" },
    { attempt: 2, conversationId: "conversation_helper", adopted: true },
  ]);
  expect(loadPipelines()[0]!.stateDetail).toBe("closed; stopped 1 stage host; stopped 1 adopted agent");
});

test("a completed two-stage pipeline reaps its final stage host too (#1728)", async () => {
  const h = harness();
  await create(h.ports);
  h.setHostsResident(true);
  h.setStageHost("conversation_stage_1", { outcome: "stopped" });
  h.setStageHost("conversation_stage_2", { outcome: "stopped" });
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([h.finish("/codex/stage-1.jsonl", "pass")], h.ports);
  /* The plan host is reaped while build runs, and that clean round settles
     the reap before the final stage has produced anything. */
  await tickPipelines([], h.ports);
  expect(h.calls).toContain("stop-host:plan:1:conversation_stage_1");
  expect(loadPipelines()[0]!.terminalReap?.settledAt).toEqual(expect.any(String));

  await tickPipelines([h.finish("/codex/stage-2.jsonl", "pass")], h.ports);
  expect(loadPipelines()[0]!.state).toBe("completed");
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);

  expect(h.calls.filter((call) => call.startsWith("stop-host:"))).toEqual([
    "stop-host:plan:1:conversation_stage_1",
    "stop-host:build:1:conversation_stage_2",
  ]);
  const completed = loadPipelines()[0]!;
  expect(completed.terminalReap).toMatchObject({ stopped: 2, settledAttempts: ["plan:1", "build:1"] });
  expect(completed.terminalReap!.settledAt).toEqual(expect.any(String));
});

test("an adopted child that cannot be stopped keeps the lane visible (#670)", async () => {
  const h = harness();
  const pipeline = await create(h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  const stored = loadPipelines();
  const run = stored[0]!.runs[0]!;
  run.attempts.push({
    ...structuredClone(run.attempts[0]!),
    accounting: { ...run.attempts[0]!.accounting!, repeatReason: "unknown" },
    n: 2,
    historical: true,
    state: "running",
    conversationId: "conversation_helper",
    agentPath: "/codex/helper.jsonl",
    paneId: null,
  });
  savePipelines(stored);
  h.setHostsResident(true);
  h.setStageHost("conversation_stage_1", { outcome: "stopped" });
  h.setStageHost("conversation_helper", { outcome: "failed", error: "structured host ownership is unavailable" });

  const refused = await closeAndDrain(pipeline.id, { action: "close" }, h.ports);

  expect(refused.error).toBeUndefined();
  expect(refused.pipeline?.stateDetail).toContain("adopted agent of stage plan attempt 2");
  expect(loadPipelines()[0]!.state).toBe("closed");
  expect(loadPipelines()[0]!.hiddenAt).toBeNull();
});

test("an unidentifiable pane can be dismissed by the operator once judged (#670)", async () => {
  const h = harness();
  const pipeline = await create(h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  h.setPaneAlive(true);
  h.setPaneStop({
    outcome: "unknown",
    detail: "pane %1 now runs codex in window other and cannot be identified as this stage's agent",
  });

  const pinned = await closeAndDrain(pipeline.id, { action: "close" }, h.ports);
  expect(pinned.close?.unconfirmed).toHaveLength(1);
  expect(loadPipelines()[0]!.hiddenAt).toBeNull();
  /* The detail names what the pane actually shows, so the operator can find it. */
  expect(loadPipelines()[0]!.stateDetail).toContain("now runs codex in window other");

  /* Their judgement is the way out: the lane stops claiming a host it could
     never identify, and leaves the board. */
  const dismissed = await closeAndDrain(pipeline.id, { action: "close", acknowledgeHosts: true }, h.ports);

  expect(dismissed.error).toBeUndefined();
  expect(dismissed.close?.acknowledged).toMatchObject([{ stageId: "plan", attempt: 1, paneId: "%1" }]);
  expect(dismissed.close?.unconfirmed).toEqual([]);
  const settled = loadPipelines()[0]!;
  expect(settled.unconfirmedHosts).toBeUndefined();
  expect(settled.hiddenAt).toBe(settled.closedAt);
  expect(settled.stateDetail).toContain("dismissed 1 unconfirmed host");
});

test("an acknowledgement never dismisses a host that is provably still running (#670)", async () => {
  const h = harness();
  const pipeline = await create(h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  h.setHostsResident(true);
  h.setStageHost("conversation_stage_1", { outcome: "failed", error: "structured host ownership is unavailable" });

  const refused = await closeAndDrain(pipeline.id, { action: "close", acknowledgeHosts: true }, h.ports);

  expect(refused.error).toBeUndefined();
  expect(refused.close?.acknowledged).toEqual([]);
  expect(loadPipelines()[0]!.state).toBe("closed");
  expect(loadPipelines()[0]!.hiddenAt).toBeNull();
});

test("a worktree removed after a merge closes tidily, with no error text (#670)", async () => {
  const h = harness();
  h.setPaneAlive(false);
  h.setPaneStop({ outcome: "not-running" });
  const baseExec = h.ports.exec;
  h.ports.exec = (command, args, cwd) => {
    /* What realExec answers for a missing cwd. It must never be reached. */
    if (command === "git" && args[0] === "status") return { code: 1, stdout: "", stderr: "spawnSync git ENOENT" };
    return baseExec(command, args, cwd);
  };
  const pipeline = await create(h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  h.setWorktreePresent(false);

  const closed = await closeAndDrain(pipeline.id, { action: "close" }, h.ports);

  expect(closed.close?.worktree).toBeNull();
  expect(loadPipelines()[0]).toMatchObject({ state: "closed", stateDetail: null });
});

test("a settled attempt with an idle CLI in its pane does not block the close (#670)", async () => {
  const h = harness();
  const pipeline = await create(h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  /* A verdict means the turn ended, so what is left in the pane is an idle CLI —
     the exemption orphanAgentPane applies to a retry. The pane stays alive here. */
  await tickPipelines([h.finish("/codex/stage-1.jsonl", "pass")], h.ports);
  const settled = loadPipelines()[0]!.runs[0]!.attempts[0]!;
  expect(settled.verdict).toMatchObject({ status: "pass" });
  expect(settled.paneId).toBe("%1");

  const closed = await closeAndDrain(pipeline.id, { action: "close" }, h.ports);

  expect(closed.error).toBeUndefined();
  expect(closed.close?.stillRunning).toEqual([]);
  expect(closed.close?.alreadyStopped).toMatchObject([{ stageId: "plan", attempt: 1 }]);
  expect(loadPipelines()[0]!.state).toBe("closed");
});

test("a pane the teardown can identify as this stage's is stopped, not refused (#670)", async () => {
  const h = harness();
  const pipeline = await create(h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  /* The registry has no resident host but the pane's recorded identity still
     matches, so the orphan is stopped instead of handed back to the operator. */
  h.setPaneAlive(true);
  h.setPaneStop({ outcome: "stopped" });

  const closed = await closeAndDrain(pipeline.id, { action: "close" }, h.ports);

  expect(closed.error).toBeUndefined();
  expect(h.calls).toContain("stop-pane:plan:1:%1");
  expect(h.killedPanes).toEqual(["%1"]);
  expect(closed.close?.stopped).toMatchObject([{ stageId: "plan", attempt: 1, paneId: "%1" }]);
  expect(loadPipelines()[0]).toMatchObject({ state: "closed", stateDetail: "closed; stopped 1 stage host" });
});

test("close terminalizes a running attempt after confirmed host and pane absence (#1047, #988)", async () => {
  for (const absent of ["structured-host", "pane"] as const) {
    const h = harness();
    const pipeline = await create(h.ports);
    await tickPipelines([], h.ports);
    await tickPipelines([], h.ports);
    const stored = loadPipelines()[0]!;
    const attempt = stored.runs[0]!.attempts[0]!;
    expect(attempt).toMatchObject({ state: "running", completedAt: null });
    if (absent === "structured-host") attempt.paneId = null;
    else h.setPaneStop({ outcome: "not-running" });
    savePipelines([stored]);

    const closed = await closeAndDrain(pipeline.id, { action: "close" }, h.ports);

    expect(closed.error).toBeUndefined();
    expect(closed.close?.alreadyStopped).toMatchObject([{ stageId: "plan", attempt: 1 }]);
    expect(loadPipelines()[0]!.runs[0]!.attempts[0]).toMatchObject({
      state: "failed",
      completedAt: expect.any(String),
    });
  }
});

test("a pane that cannot be identified is reported, never killed (#670)", async () => {
  const h = harness();
  const pipeline = await create(h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  h.setPaneAlive(true);
  h.setPaneStop({ outcome: "unknown", detail: "pane %1 runs an agent that cannot be identified as this stage's" });

  const closed = await closeAndDrain(pipeline.id, { action: "close" }, h.ports);

  /* Unidentifiable is neither a stop nor a silent pass: nothing was signalled,
     and the lane stays visible with the pane named. */
  expect(h.killedPanes).toEqual([]);
  expect(closed.close?.stopped).toEqual([]);
  expect(closed.close?.unconfirmed).toMatchObject([{ stageId: "plan", attempt: 1, paneId: "%1", operationId: null }]);
  expect(loadPipelines()[0]!.hiddenAt).toBeNull();
  expect(loadPipelines()[0]!.stateDetail).toContain("cannot be identified");
});

test("an unreadable worktree is reported instead of closing as if nothing was left (#670)", async () => {
  const h = harness();
  h.setPaneAlive(false);
  h.setPaneStop({ outcome: "not-running" });
  const baseExec = h.ports.exec;
  let failStatus = false;
  h.ports.exec = (command, args, cwd) => {
    if (failStatus && command === "git" && args[0] === "status") {
      return { code: 128, stdout: "", stderr: "fatal: not a git repository" };
    }
    return baseExec(command, args, cwd);
  };
  const pipeline = await create(h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  failStatus = true;

  const closed = await closeAndDrain(pipeline.id, { action: "close" }, h.ports);

  expect(closed.error).toBeUndefined();
  expect(closed.close?.worktree).toMatchObject({ uncommitted: [], error: "checking the pipeline worktree: fatal: not a git repository" });
  /* An unreadable worktree must not look like a verified-clean one. */
  expect(loadPipelines()[0]!.stateDetail).toBe(
    `closed; could not read the worktree at ${loadPipelines()[0]!.worktreeDir}: checking the pipeline worktree: fatal: not a git repository`,
  );
});

test("a stage host that cannot be stopped stays visible after close (#670)", async () => {
  const h = harness();
  const pipeline = await create(h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  h.setHostsResident(true);
  h.setStageHost("conversation_stage_1", { outcome: "failed", error: "structured host ownership is unavailable" });

  const refused = await closeAndDrain(pipeline.id, { action: "close" }, h.ports);

  expect(refused.error).toBeUndefined();
  expect(refused.pipeline?.stateDetail).toBe(
    "closed; could not stop stage plan attempt 1 (conversation_stage_1): structured host ownership is unavailable",
  );
  expect(refused.close?.stillRunning).toMatchObject([{ stageId: "plan", conversationId: "conversation_stage_1" }]);
  const stored = loadPipelines()[0]!;
  expect(stored.state).toBe("closed");
  expect(stored.hiddenAt).toBeNull();
  expect(stored.closedAt).not.toBeNull();
  expect(stored.stateDetail).toContain("structured host ownership is unavailable");
});

test("terminal transcript prose without a valid fenced verdict cannot dismiss a resident host (#1047, #988)", async () => {
  for (const text of [
    "Review completed with no findings.",
    "Review completed.\n\n```json\n{\"status\":\"pass\",\"findings\":\"none\",\"confidence\":0.9}\n```",
  ]) {
    const h = harness();
    const pipeline = await create(h.ports);
    await tickPipelines([], h.ports);
    await tickPipelines([], h.ports);
    h.setHostsResident(true);
    h.setStageHost("conversation_stage_1", { outcome: "failed", error: "structured runtime host is unavailable" });
    h.durableTurns.set("/codex/stage-1.jsonl", {
      turn: "terminal",
      message: { text, ts: 5_000_000 },
    });

    const refused = await closeAndDrain(pipeline.id, { action: "close" }, h.ports);

    expect(refused.error).toBeUndefined();
    expect(refused.close?.stillRunning).toMatchObject([{ stageId: "plan", attempt: 1 }]);
    expect(loadPipelines()[0]).toMatchObject({ state: "closed", hiddenAt: null });
  }
});

test("close terminalizes host-unavailable attempts from durable evidence and records the failure (#1047, #988)", async () => {
  for (const evidence of ["registry-absent", "terminal-transcript"] as const) {
    const h = harness();
    const pipeline = await create(h.ports);
    await tickPipelines([], h.ports);
    await tickPipelines([], h.ports);
    const stored = loadPipelines()[0]!;
    const attempt = stored.runs[0]!.attempts[0]!;
    attempt.state = "needs_decision";
    attempt.error = "operator decision was resolved after the work merged";
    stored.state = "needs_decision";
    stored.stateDetail = attempt.error;
    savePipelines([stored]);
    const stopError = evidence === "registry-absent"
      ? "structured host termination is unavailable"
      : "structured host termination target is unavailable";
    h.setStageHost("conversation_stage_1", { outcome: "failed", error: stopError });

    if (evidence === "terminal-transcript") {
      h.setHostsResident(true);
      h.durableTurns.set("/codex/stage-1.jsonl", {
        turn: "terminal",
        message: {
          text: "Completed review.\n\n```json\n{\"status\":\"needs_decision\",\"findings\":[],\"confidence\":0.9}\n```",
          ts: 5_000_000,
        },
      });
    }

    const closed = await closeAndDrain(pipeline.id, { action: "close" }, h.ports);

    expect(closed.error).toBeUndefined();
    expect(closed.close?.alreadyStopped).toMatchObject([{ stageId: "plan", attempt: 1 }]);
    expect(closed.close?.notes).toMatchObject([{ stageId: "plan", attempt: 1, detail: expect.stringContaining(stopError) }]);
    const terminal = loadPipelines()[0]!;
    expect(terminal.state).toBe("closed");
    expect(terminal.runs[0]!.attempts[0]!.completedAt).toBeTruthy();
    expect(terminal.stateDetail).toContain(stopError);
  }
});

test("a re-hosted Codex continuation settles once and activates the next stage exactly once (#1589)", async () => {
  const h = harness();
  await runningStructuredStage(h);
  h.setConversationActive(false);
  /* Through the real projection over the real fixture, so the assertion fails
     for the reason the incident had rather than for a hand-shaped map entry. */
  readFixtures(h, { "/codex/stage-1.jsonl": severedToolTranscript("issue-1589-severed-tool") });

  await tickPipelines([], h.ports);

  const settled = loadPipelines()[0]!;
  expect(settled.runs[0]!.attempts).toHaveLength(1);
  expect(settled.runs[0]!.attempts[0]).toMatchObject({
    state: "passed",
    verdict: { status: "pass", confidence: 0.9 },
  });
  /* No recovery misses were spent, so nothing asked the operator anything. */
  expect(settled.runs[0]!.attempts[0]!.verdictRecovery).toBeUndefined();
  expect(settled).toMatchObject({ state: "running", stateDetail: null });
  expect(settled.cursor).toMatchObject({ stageId: "build", state: "pending" });
  expect(settled.lastPassedCommit).toBe(STAGE_HEAD);

  await tickPipelines([], h.ports);

  const advanced = loadPipelines()[0]!;
  expect(advanced.runs[1]!.attempts).toHaveLength(1);
  expect(h.calls.filter((call) => call.startsWith("spawn:"))).toHaveLength(2);

  /* A third tick is the exactly-once check: no second settlement, no second
     attempt on either stage, no second spawn. */
  await tickPipelines([], h.ports);

  const stable = loadPipelines()[0]!;
  expect(stable.runs[0]!.attempts).toHaveLength(1);
  expect(stable.runs[1]!.attempts).toHaveLength(1);
  expect(h.calls.filter((call) => call.startsWith("spawn:"))).toHaveLength(2);
  expect(stable).toMatchObject({ state: "running", stateDetail: null });
});

test("a truncated mid-turn window cannot settle a structured stage on its trailing message (#1589)", async () => {
  const h = harness();
  await runningStructuredStage(h);
  h.setConversationActive(false);
  readFixtures(h, { "/codex/stage-1.jsonl": truncatedMidTurnTranscript("issue-1589-truncated-mid-turn") });

  /* The scan does have the transcript and its trailing message parses as a
     verdict; only the busy turn projection stands between them and a
     settlement over work that is still running. */
  await tickPipelines([h.finish("/codex/stage-1.jsonl", "pass")], h.ports);
  await tickPipelines([h.finish("/codex/stage-1.jsonl", "pass")], h.ports);

  const current = loadPipelines()[0]!;
  expect(current.runs[0]!.attempts).toHaveLength(1);
  expect(current.runs[0]!.attempts[0]).toMatchObject({ state: "running", completedAt: null });
  expect(current.runs[1]!.attempts).toHaveLength(0);
  expect(current.cursor?.stageId).toBe("plan");
  expect(h.calls.filter((call) => call.startsWith("spawn:"))).toHaveLength(1);
});

test("a usage-limit terminal transcript waits for its source reset while checking other accounts (#1371)", async () => {
  const h = harness();
  const currentReset = Math.floor(Date.parse("2026-09-07T10:05:00.000Z") / 1_000);
  const earlierReset = Math.floor(Date.parse("2026-09-02T10:05:00.000Z") / 1_000);
  const pipeline = await create(h.ports, usageLimitStage() as never);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  readFixtures(h, { "/codex/stage-1.jsonl": codexUsageLimitTranscript("running-usage-limit", currentReset) });
  usageLimitPorts(h, {
    kind: "exhausted",
    resetsAt: earlierReset,
    allowedAccountIds: [LIMITED_ACCOUNT, SPARE_ACCOUNT],
  });

  await tickPipelines([], h.ports);

  const parked = loadPipelines().find((candidate) => candidate.id === pipeline.id)!;
  const detail = expect.stringContaining(new Date(currentReset * 1_000).toISOString());
  expect(parked).toMatchObject({ state: "running", stateDetail: detail });
  expect(parked.runs[0]!.attempts[0]).toMatchObject({ state: "running", error: null, providerWait: { resetsAt: currentReset } });
});

test("an unpinned usage-limited stage respawns on another allowed account (#1371)", async () => {
  const h = harness();
  h.setStageHost("conversation_stage_1", { outcome: "stopped" });
  const resetsAt = Math.floor(Date.parse("2026-09-07T10:05:00.000Z") / 1_000);
  const pipeline = await create(h.ports, usageLimitStage() as never);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  readFixtures(h, { "/codex/stage-1.jsonl": codexUsageLimitTranscript("failover-usage-limit", resetsAt) });
  usageLimitPorts(h, {
    kind: "available",
    account: {
      engine: "codex",
      accountId: SPARE_ACCOUNT,
      kind: "managed",
      home: process.env.LLV_STATE_DIR!,
      transcriptRoot: process.env.LLV_STATE_DIR!,
      env: { NODE_ENV: "test" },
    },
  });

  await tickPipelines([], h.ports);
  const retrying = loadPipelines().find((candidate) => candidate.id === pipeline.id)!;
  expect(retrying.stateDetail).toContain("relaunching after codex usage limit");
  expect(retrying.runs[0]!.attempts).toHaveLength(2);
  expect(retrying.runs[0]!.attempts[0]).toMatchObject({ state: "failed" });
  expect(retrying.runs[0]!.attempts[1]).toMatchObject({ state: "pending" });

  await tickPipelines([], h.ports);

  const failedOver = loadPipelines().find((candidate) => candidate.id === pipeline.id)!;
  expect(h.spawnInputs[1]).toMatchObject({ requestedAccountId: SPARE_ACCOUNT, unavailableAccountIds: [LIMITED_ACCOUNT] });
  expect(failedOver.runs[0]!.attempts[1]).toMatchObject({ state: "running", accountId: SPARE_ACCOUNT });
});

test("a Claude session limit preserves dirty work, stage identity and review rounds through controller recovery", async () => {
  const h = harness();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-claude-limit-work-"));
  let repo = "";
  const git = (...args: string[]) => {
    const result = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
    if (result.status !== 0) throw new Error(result.stderr);
    return result.stdout;
  };
  try {
    const pipeline = await create(h.ports, [
      { ...usageLimitStage()[0], engine: "claude", model: "fable", next: "review" },
      { id: "review", kind: "run", engine: "claude", model: "fable", access: "read-only", prompt: "Review", next: null, onFail: { to: "build", maxRounds: 3 } },
    ] as never);
    await tickPipelines([], h.ports);
    await tickPipelines([], h.ports);
    await tickPipelines([h.finish("/codex/stage-1.jsonl", "pass")], h.ports);
    await tickPipelines([], h.ports);
    await tickPipelines([h.finish("/codex/stage-2.jsonl", "fail")], h.ports);
    await tickPipelines([], h.ports);
    const before = loadPipelines().find((item) => item.id === pipeline.id)!;
    before.repoDir = path.join(root, "repo");
    repo = path.join(root, `repo-pipeline-${pipeline.id}`);
    before.worktreeDir = repo;
    const limited = before.runs.find((run) => run.stageId === "build")!.attempts[1]!;
    limited.paneId = null;
    savePipelines([before]);
    const roundCount = edgeRoundsUsed(before, { from: "build", to: "review", kind: "pass" });
    expect(roundCount).toBe(1);

    fs.mkdirSync(repo);
    (await git("init", "-q"));
    fs.writeFileSync(path.join(repo, "work.txt"), "before\n");
    (await git("add", "work.txt"));
    (await git("-c", "user.name=Test", "-c", "user.email=fixture", "commit", "-qm", "baseline"));
    fs.writeFileSync(path.join(repo, "work.txt"), "unfinished Claude edit\n");
    const dirtyDiff = (await git("diff", "--", "work.txt"));
    expect(dirtyDiff).toContain("unfinished Claude edit");
    readFixtures(h, { "/codex/stage-3.jsonl": limitInterruptedTranscript("claude-controller-session-limit", "You've hit your session limit · resets 2:30pm (Europe/Kyiv)") });
    usageLimitPorts(h, { kind: "available", account: {
      engine: "claude", accountId: SPARE_ACCOUNT, kind: "managed",
      home: process.env.LLV_STATE_DIR!, transcriptRoot: process.env.LLV_STATE_DIR!, env: { NODE_ENV: "test" },
    } });
    const reseats: string[] = [];
    const continuations: string[] = [];
    h.ports.requestConversationReseat = async (_id, target) => { reseats.push(target); };
    h.ports.resumeSeveredTurn = async input => { continuations.push(input.clientMessageId); return true; };
    h.ports.accountForTranscript = () => ({ accountId: LIMITED_ACCOUNT, label: LIMITED_ACCOUNT_LABEL });
    await tickPipelines([], h.ports);
    const switching = loadPipelines().find(item => item.id === pipeline.id)!;
    expect(switching.cursor).toMatchObject({ stageId: "build", state: "pending" });
    expect(switching.runs.find(run => run.stageId === "build")!.attempts).toHaveLength(3);
    expect(switching.runs.find(run => run.stageId === "build")!.attempts[1]).toMatchObject({
      state: "failed", conversationId: limited.conversationId,
      usageLimitedAccounts: [{ accountId: LIMITED_ACCOUNT, engine: "claude", resetsAt: Date.parse("2026-08-27T11:30:00Z") / 1_000 }],
    });
    expect(switching.runs.find(run => run.stageId === "review")!.attempts).toHaveLength(1);
    expect(edgeRoundsUsed(switching, { from: "build", to: "review", kind: "pass" })).toBe(roundCount);
    expect(await git("diff", "--", "work.txt")).toBe(dirtyDiff);
    await tickPipelines([], h.ports);
    await tickPipelines([], h.ports);
    const resumed = loadPipelines().find(item => item.id === pipeline.id)!;
    expect(resumed.id).toBe(pipeline.id);
    expect(resumed.branch).toBe(pipeline.branch);
    expect(resumed.runs.find(run => run.stageId === "build")!.attempts).toHaveLength(3);
    expect(resumed.runs.find(run => run.stageId === "build")!.attempts[2]).toMatchObject({
      state: "running", accountId: SPARE_ACCOUNT,
      usageLimitedAccounts: switching.runs.find(run => run.stageId === "build")!.attempts[1]!.usageLimitedAccounts,
    });
    expect(h.spawnInputs).toHaveLength(4);
    expect(h.spawnInputs[3]!.requestedAccountId).toBe(SPARE_ACCOUNT);
    expect(reseats).toEqual([]);
    expect(continuations).toEqual([]);
    expect(edgeRoundsUsed(resumed, { from: "build", to: "review", kind: "pass" })).toBe(roundCount);
    expect(await git("diff", "--", "work.txt")).toBe(dirtyDiff);
    expect(h.calls.filter((call) => /\b(?:reset|clean)\b/.test(call))
      .every((call) => call === `git reset --quiet HEAD -- ${CONTROLLER_ARTIFACT_GIT_PATHS.join(" ")}`)).toBe(true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a Claude stage waits without a free allowed account and launches on the spare when capacity returns", async () => {
  const h = harness();
  const pipeline = await create(h.ports, [{ ...usageLimitStage()[0], engine: "claude", model: "fable" }] as never);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  const running = loadPipelines().find((item) => item.id === pipeline.id)!;
  const attempt = running.runs[0]!.attempts[0]!;
  attempt.paneId = null;
  savePipelines([running]);
  readFixtures(h, { "/codex/stage-1.jsonl": limitInterruptedTranscript("claude-no-capacity") });
  usageLimitPorts(h, { kind: "exhausted", resetsAt: null, allowedAccountIds: [LIMITED_ACCOUNT, SPARE_ACCOUNT] });

  await tickPipelines([], h.ports);
  const parked = loadPipelines().find((item) => item.id === pipeline.id)!;
  expect(parked).toMatchObject({ state: "running", stateDetail: expect.stringContaining("waiting for claude session limit") });
  expect(parked.runs[0]!.attempts).toHaveLength(1);
  expect(parked.runs[0]!.attempts[0]).toMatchObject({ conversationId: attempt.conversationId, state: "running" });

  h.ports.resolveProjectSpawn = () => ({ kind: "available", account: {
    engine: "claude", accountId: SPARE_ACCOUNT, kind: "managed",
    home: process.env.LLV_STATE_DIR!, transcriptRoot: process.env.LLV_STATE_DIR!, env: { NODE_ENV: "test" },
  } });
  const reseats: string[] = [];
  const continuations: string[] = [];
  h.ports.requestConversationReseat = async (conversationId, accountId) => { reseats.push(`${conversationId}:${accountId}`); };
  h.ports.resumeSeveredTurn = async (input) => { continuations.push(input.clientMessageId); return true; };

  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  const resumed = loadPipelines().find(item => item.id === pipeline.id)!;
  expect(resumed.state).toBe("running");
  expect(resumed.runs[0]!.attempts).toHaveLength(2);
  expect(resumed.runs[0]!.attempts[1]).toMatchObject({ state: "running", accountId: SPARE_ACCOUNT });
  expect(resumed.runs[0]!.attempts[1]!.conversationId).not.toBe(attempt.conversationId);
  expect(reseats).toEqual([]);
  expect(continuations).toEqual([]);
});

test("a Claude stage retains the source account's confirmed reset when no allowed account is free", async () => {
  const h = harness();
  const pipeline = await create(h.ports, [{ ...usageLimitStage()[0], engine: "claude", model: "fable" }] as never);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  const running = loadPipelines().find((item) => item.id === pipeline.id)!;
  const attempt = running.runs[0]!.attempts[0]!;
  attempt.paneId = null;
  savePipelines([running]);
  readFixtures(h, { "/codex/stage-1.jsonl": limitInterruptedTranscript("claude-known-reset") });

  const now = Date.now();
  const resetsAt = Math.floor(now / 1_000) + 15 * 60;
  const observation: DurableQuotaObservation = {
    engine: "claude", accountId: LIMITED_ACCOUNT, authenticated: true,
    authCheckedAt: new Date(now - 1_000).toISOString(),
    limits: { session: { usedPercent: 100, resetsAt }, weekly: null, plan: "max", capturedAt: Math.floor(now / 1_000) },
    provenance: { source: "live", reason: null, staleSince: null },
    observedAt: new Date(now - 1_000).toISOString(), bootId: "known-reset",
  };
  const selection = (unavailableIds: string[] = []) => selectProjectAccount({
    project: pipeline.project, engine: "claude", model: "fable",
    accounts: [{ id: LIMITED_ACCOUNT, authPresent: true }, { id: SPARE_ACCOUNT, authPresent: true }],
    observations: [observation],
    bindings: [{ engine: "claude", accountId: LIMITED_ACCOUNT, project: pipeline.project, createdAt: new Date(now).toISOString() }],
    unavailableIds, now,
  });
  expect(selection()).toMatchObject({ kind: "exhausted", resetsAt });
  h.ports.allowedAccountIds = () => [LIMITED_ACCOUNT];
  h.ports.accountLabel = () => LIMITED_ACCOUNT_LABEL;
  h.ports.resolveProjectSpawn = (_engine, request) => {
    const selected = selection(request.unavailableIds ?? []);
    return selected.kind === "available"
      ? { kind: "unavailable", allowedAccountIds: [LIMITED_ACCOUNT] }
      : selected;
  };
  const registry = new AgentRegistry(path.join(process.env.LLV_STATE_DIR!, "known-reset-registry.json"));
  registry.recordQuotaObservation(observation);
  setAgentRegistryForTests(registry);
  try {
    h.ports.claudeAccountReset = defaultPipelinePorts().claudeAccountReset;
  } finally {
    setAgentRegistryForTests(null);
  }
  expect(h.ports.claudeAccountReset?.(LIMITED_ACCOUNT, "fable")).toBe(resetsAt);

  await tickPipelines([], h.ports);
  const parked = loadPipelines().find((item) => item.id === pipeline.id)!;
  expect(parked).toMatchObject({
    state: "running",
    stateDetail: expect.stringContaining("waiting for claude session limit"),
  });
  expect(parked.runs[0]!.attempts[0]!.usageLimitedAccounts).toMatchObject([
    { accountId: LIMITED_ACCOUNT, resetsAt },
  ]);

  const dateNow = spyOn(Date, "now").mockImplementation(() => (resetsAt + 61) * 1_000);
  try {
    h.ports.now = () => new Date(Date.now()).toISOString();
    h.ports.resumeSeveredTurn = async () => true;
    await tickPipelines([], h.ports);
    const resumed = loadPipelines().find((item) => item.id === pipeline.id)!;
    expect(resumed.state).toBe("running");
    expect(resumed.runs[0]!.attempts).toHaveLength(1);
    expect(resumed.runs[0]!.attempts[0]).toMatchObject({ state: "running", conversationId: attempt.conversationId });
  } finally {
    dateNow.mockRestore();
  }
});

test("a removed waiting account stays stopped and starts a linked attempt when allowed capacity returns", async () => {
  const h = harness();
  const pipeline = await create(h.ports, [{ ...usageLimitStage()[0], engine: "claude", model: "fable" }] as never);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  const running = loadPipelines().find((item) => item.id === pipeline.id)!;
  const attempt = running.runs[0]!.attempts[0]!;
  attempt.paneId = null;
  savePipelines([running]);
  readFixtures(h, { "/codex/stage-1.jsonl": limitInterruptedTranscript("claude-source-reset") });
  usageLimitPorts(h, { kind: "exhausted", resetsAt: null, allowedAccountIds: [LIMITED_ACCOUNT] });
  let recovered = false;
  let allowed = [LIMITED_ACCOUNT];
  h.ports.allowedAccountIds = () => allowed;
  h.ports.claudeAccountRecovered = () => recovered;
  h.ports.resolveProjectSpawn = () => recovered && allowed.includes(LIMITED_ACCOUNT)
    ? { kind: "available", account: { engine: "claude", accountId: LIMITED_ACCOUNT, kind: "managed",
      home: "/account", transcriptRoot: "/account/sessions", env: { NODE_ENV: "test" } } }
    : { kind: "exhausted", resetsAt: null, allowedAccountIds: allowed };
  const continuations: string[] = [];
  const cohorts: Array<string | undefined> = [];
  h.ports.resumeSeveredTurn = async (input) => { continuations.push(input.conversationId); cohorts.push(input.cohortAt); return true; };

  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.state).toBe("running");
  recovered = true;
  allowed = [SPARE_ACCOUNT];
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.state).toBe("running");
  allowed = [LIMITED_ACCOUNT];
  await tickPipelines([], h.ports);
  const resumed = loadPipelines()[0]!;
  expect(resumed.state).toBe("running");
  expect(resumed.runs[0]!.attempts).toHaveLength(2);
  expect(resumed.runs[0]!.attempts[0]).toMatchObject({ conversationId: attempt.conversationId, state: "failed",
    suspension: { stoppedAt: expect.any(String) } });
  expect(resumed.runs[0]!.attempts[1]).toMatchObject({ accountId: LIMITED_ACCOUNT,
    restartContext: { previousAttempt: 1, transcriptPath: attempt.agentPath }, input: attempt.input });
  expect(resumed.worktreeDir).toBe(running.worktreeDir);
  expect(continuations).toEqual([]);
  expect(cohorts).toEqual([]);
});

test("a Claude account without a known new reset stays excluded within the native cut chain", async () => {
  const h = harness();
  await create(h.ports, [{ ...usageLimitStage()[0], engine: "claude", model: "fable" }] as never);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  const lane = loadPipelines()[0]!;
  lane.runs[0]!.attempts[0]!.paneId = null;
  savePipelines([lane]);
  readFixtures(h, {
    "/codex/stage-1.jsonl": limitInterruptedTranscript("claude-limited-a"),
    "/codex/stage-2.jsonl": stageTranscript("claude-limited-b", [{ type: "assistant", timestamp: "2026-08-27T09:50:00.000Z", isApiErrorMessage: true, error: "rate_limit",
      message: { role: "assistant", stop_reason: "stop_sequence", content: [{ type: "text", text: PROVIDER_LIMIT_NOTICE }] } }]),
  });
  h.ports.allowedAccountIds = () => [LIMITED_ACCOUNT, SPARE_ACCOUNT];
  h.ports.claudeAccountRecovered = () => true;
  h.ports.resolveProjectSpawn = (_engine, input) => {
    const available = [SPARE_ACCOUNT, LIMITED_ACCOUNT].find(id => !input.unavailableIds?.includes(id));
    return available ? { kind: "available", account: { engine: "claude", accountId: available, kind: "managed", home: process.env.LLV_STATE_DIR!, transcriptRoot: process.env.LLV_STATE_DIR!, env: { NODE_ENV: "test" } } }
      : { kind: "exhausted", resetsAt: null, allowedAccountIds: [LIMITED_ACCOUNT, SPARE_ACCOUNT] };
  };
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  const fresh = loadPipelines()[0]!;
  fresh.runs[0]!.attempts[1]!.paneId = null;
  savePipelines([fresh]);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.state).toBe("needs_decision");
  expect(loadPipelines()[0]!.runs[0]!.attempts[1]!.providerWait?.stageRetry).toBeDefined();
  expect(h.spawnInputs).toHaveLength(2);
  expect(h.spawnInputs[1]!.requestedAccountId).toBe(SPARE_ACCOUNT);
});


test("separate Claude limit turns on one account receive separate registry deliveries", async () => {
  const { emptyLaunchProfile } = await import("@/lib/accounts/migration/contracts");
  const h = harness();
  const pipeline = await create(h.ports, [{ ...usageLimitStage()[0], engine: "claude", model: "fable" }] as never);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  const running = loadPipelines()[0]!;
  running.runs[0]!.attempts[0]!.paneId = null;
  savePipelines([running]);
  const source = limitInterruptedTranscript("claude-repeat-limit-1");
  const fixtures = { "/codex/stage-1.jsonl": source };
  readFixtures(h, fixtures);
  usageLimitPorts(h, { kind: "exhausted", resetsAt: null, allowedAccountIds: [LIMITED_ACCOUNT] });
  h.ports.allowedAccountIds = () => [LIMITED_ACCOUNT];
  let recovered = false;
  h.ports.claudeAccountRecovered = () => recovered;
  const registry = new AgentRegistry(path.join(process.env.LLV_STATE_DIR!, "claude-repeat-limit-registry.json"));
  registry.reconcileConversations([{ engine: "claude", path: source, accountId: LIMITED_ACCOUNT,
    launchProfile: emptyLaunchProfile({ cwd: pipeline.worktreeDir, project: pipeline.project, model: "fable", effort: "high" }),
    turn: { state: "terminal", source: "lifecycle", terminalAt: "2026-08-27T09:41:00.000Z" },
    observedAt: "2026-08-27T09:41:01.000Z" }]);
  const conversation = registry.conversationForPath(source)!;
  const deliveries: string[] = [];
  h.ports.resumeSeveredTurn = async (input) => {
    const receipt = registry.holdDelivery(conversation.id, input.text, input.clientMessageId);
    deliveries.push(receipt.id);
    registry.recordDeliveryOutcome(receipt.id, "delivered");
    return true;
  };
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.state).toBe("running");
  recovered = true;
  await tickPipelines([], h.ports);
  expect(deliveries).toHaveLength(1);
  await tickPipelines([], h.ports);
  expect(deliveries.at(-1)).toBe(deliveries[0]);

  recovered = false;
  fs.appendFileSync(source, [
    { type: "user", uuid: "repeat-limit-controller", promptSource: "sdk", timestamp: "2026-08-27T09:42:00.000Z", message: { role: "user", content: "continue" } },
    { type: "assistant", timestamp: "2026-08-27T09:50:00.000Z", isApiErrorMessage: true, error: "rate_limit",
      message: { role: "assistant", stop_reason: "stop_sequence", content: [{ type: "text", text: PROVIDER_LIMIT_NOTICE }] } },
  ].map(record => JSON.stringify(record) + "\n").join(""));
  await stampPipelinePrompt(source, "repeat-limit-controller", "continue");
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.state).toBe("running");
  recovered = true;
  await tickPipelines([], h.ports);
  expect(new Set(deliveries).size).toBe(2);
  expect(loadPipelines()[0]!.runs[0]!.attempts).toHaveLength(1);
});

test("an explicitly pinned Claude stage waits despite another free account and resumes on its own", async () => {
  const h = harness();
  await create(h.ports, [{ ...usageLimitStage(LIMITED_ACCOUNT)[0], engine: "claude", model: "fable" }] as never);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  const running = loadPipelines()[0]!;
  running.runs[0]!.attempts[0]!.paneId = null;
  savePipelines([running]);
  readFixtures(h, { "/codex/stage-1.jsonl": limitInterruptedTranscript("claude-pinned-limit") });
  usageLimitPorts(h, { kind: "available", account: { engine: "claude", accountId: SPARE_ACCOUNT, kind: "managed",
    home: process.env.LLV_STATE_DIR!, transcriptRoot: process.env.LLV_STATE_DIR!, env: { NODE_ENV: "test" } } });
  h.ports.allowedAccountIds = () => [LIMITED_ACCOUNT, SPARE_ACCOUNT];
  let recovered = false;
  h.ports.claudeAccountRecovered = () => recovered;
  const reseats: string[] = [];
  const continuations: string[] = [];
  h.ports.requestConversationReseat = async (_id, target) => { reseats.push(target); };
  h.ports.resumeSeveredTurn = async (input) => { continuations.push(input.conversationId); return true; };

  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.state).toBe("running");
  expect(reseats).toEqual([]);
  recovered = true;
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.state).toBe("running");
  expect(loadPipelines()[0]!.runs[0]!.attempts).toHaveLength(1);
  expect(reseats).toEqual([]);
  expect(continuations.length).toBeGreaterThan(0);
  expect(new Set(continuations)).toEqual(new Set([running.runs[0]!.attempts[0]!.conversationId!]));
});

test("a recorded Claude limit launches a fresh target registry conversation and settles there", async () => {
  const { emptyLaunchProfile } = await import("@/lib/accounts/migration/contracts");
  const h = harness();
  const pipeline = await create(h.ports, [{ ...usageLimitStage()[0], engine: "claude", model: "fable" }] as never);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  const sourcePath = limitInterruptedTranscript("claude-real-source");
  const targetPath = stageTranscript("claude-real-fresh-target", [
    { type: "user", timestamp: "2026-08-27T09:42:00.000Z", message: { role: "user", content: "run the same stage in its worktree" } },
    { type: "assistant", timestamp: "2026-08-27T09:43:00.000Z", message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: PASS_TEXT }] } },
  ]);
  const registry = new AgentRegistry(path.join(process.env.LLV_STATE_DIR!, "claude-limit-fresh-registry.json"));
  const launchProfile = emptyLaunchProfile({ cwd: pipeline.worktreeDir, project: pipeline.project, model: "fable", effort: "high" });
  registry.reconcileConversations([{ engine: "claude", path: sourcePath, accountId: LIMITED_ACCOUNT, launchProfile,
    turn: { state: "terminal", source: "lifecycle", terminalAt: "2026-08-27T09:41:00.000Z" }, observedAt: "2026-08-27T09:41:01.000Z" }]);
  const source = registry.conversationForPath(sourcePath)!;
  const running = loadPipelines()[0]!;
  Object.assign(running.runs[0]!.attempts[0]!, { conversationId: source.id, agentPath: sourcePath, accountId: LIMITED_ACCOUNT, paneId: null });
  savePipelines([running]);
  h.ports.pathForConversation = id => registry.conversation(id as typeof source.id)?.generations.at(-1)?.path ?? null;
  h.ports.accountForTranscript = (_engine, pathname) => {
    const generation = registry.conversationForPath(pathname)?.generations.find(item => item.path === pathname);
    return generation?.accountId ? { accountId: generation.accountId, label: "account" } : null;
  };
  h.ports.durableTurnEvidence = durableStageTurnEvidence;
  h.ports.resolveProjectSpawn = () => ({ kind: "available", account: { engine: "claude", accountId: SPARE_ACCOUNT, kind: "managed", home: process.env.LLV_STATE_DIR!, transcriptRoot: process.env.LLV_STATE_DIR!, env: { NODE_ENV: "test" } } });
  const baseSpawn = h.ports.spawnAgent;
  h.ports.spawnAgent = async (input, reserved) => {
    expect(input.requestedAccountId).toBe(SPARE_ACCOUNT);
    const launched = await baseSpawn(input, async () => {});
    registry.reconcileConversations([{ engine: "claude", path: targetPath, accountId: input.requestedAccountId!, launchProfile,
      turn: { state: "terminal", source: "lifecycle", terminalAt: "2026-08-27T09:43:00.000Z" }, observedAt: "2026-08-27T09:43:01.000Z" }]);
    const target = registry.conversationForPath(targetPath)!;
    await reserved({ launchId: launched.launchId, conversationId: target.id, accountId: SPARE_ACCOUNT });
    return { ...launched, conversationId: target.id, transcript: targetPath, accountId: SPARE_ACCOUNT, paneId: null };
  };
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  const settled = loadPipelines()[0]!;
  expect(settled.runs[0]!.attempts).toHaveLength(2);
  expect(settled.runs[0]!.attempts[1]).toMatchObject({ agentPath: targetPath, accountId: SPARE_ACCOUNT, verdict: { status: "pass" } });
  expect(settled.runs[0]!.attempts[1]!.conversationId).not.toBe(source.id);
  expect(registry.conversation(source.id)!.generations).toHaveLength(1);
  expect(registry.conversation(source.id)!.migration).toBeNull();
  expect(registry.pendingDeliveries(source.id)).toHaveLength(0);
  expect(h.spawnInputs).toHaveLength(2);
});


test("a failed Claude migration retains its original operation while the stage launches fresh", async () => {
  const { emptyLaunchProfile } = await import("@/lib/accounts/migration/contracts");
  const { advanceConversationMigration } = await import("@/lib/accounts/migration/coordinator");
  const { enqueueStructuredMessage } = await import("@/lib/runtime/structuredMessageDelivery");
  const h = harness();
  const pipeline = await create(h.ports, [{ ...usageLimitStage()[0], engine: "claude", model: "fable" }] as never);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  const sourcePath = limitInterruptedTranscript("claude-failed-migration");
  const registry = new AgentRegistry(path.join(process.env.LLV_STATE_DIR!, "claude-failed-migration-registry.json"));
  registry.reconcileConversations([{
    engine: "claude", path: sourcePath, accountId: LIMITED_ACCOUNT,
    launchProfile: emptyLaunchProfile({ cwd: pipeline.worktreeDir, project: pipeline.project, model: "fable", effort: "high" }),
    turn: { state: "terminal", source: "lifecycle", terminalAt: "2026-08-27T09:41:00.000Z" },
    observedAt: "2026-08-27T09:41:01.000Z",
  }]);
  const conversation = registry.conversationForPath(sourcePath)!;
  registry.setEngineRouting("claude", "account-previously-limited");
  const running = loadPipelines()[0]!;
  Object.assign(running.runs[0]!.attempts[0]!, {
    conversationId: conversation.id, agentPath: sourcePath, accountId: LIMITED_ACCOUNT, paneId: null,
  });
  savePipelines([running]);
  setAgentRegistryForTests(registry);
  try {
    const defaults = defaultPipelinePorts();
    h.ports.requestConversationReseat = defaults.requestConversationReseat;
    h.ports.conversationMigration = defaults.conversationMigration;
    h.ports.durableTurnEvidence = durableStageTurnEvidence;
    h.ports.resolveProjectSpawn = () => ({ kind: "available", account: {
      engine: "claude", accountId: SPARE_ACCOUNT, kind: "managed",
      home: process.env.LLV_STATE_DIR!, transcriptRoot: process.env.LLV_STATE_DIR!, env: { NODE_ENV: "test" },
    } });
    h.ports.accountForTranscript = () => ({ accountId: LIMITED_ACCOUNT, label: LIMITED_ACCOUNT_LABEL });
    h.ports.pathForConversation = (id) => id === conversation.id ? sourcePath : null;
    h.ports.resumeSeveredTurn = async (input) => (await enqueueStructuredMessage({
      path: input.transcriptPath, conversationId: input.conversationId,
      clientMessageId: input.clientMessageId, text: input.text,
    }, {
      enabled: () => true, client: () => null, registry: () => registry,
      requestMigrationTick: () => {}, kick: async () => {},
    }))?.ok === true;

    registry.requestConversationReseat(conversation.id, SPARE_ACCOUNT);
    const first = registry.conversation(conversation.id)!.migration!;
    expect(first).toMatchObject({ phase: "requested", targetId: SPARE_ACCOUNT });
    const failed = await advanceConversationMigration(conversation.id, registry, {
      virtualSource: true,
      async create() { throw new Error("provider temporarily unavailable"); },
      async verify() {},
    });
    expect(failed.migration).toMatchObject({ phase: "failed-recoverable", operationId: first.operationId });

    await tickPipelines([], h.ports);
    await tickPipelines([], h.ports);
    expect(registry.conversation(conversation.id)!.migration).toMatchObject({
      phase: "failed-recoverable", operationId: first.operationId, targetId: SPARE_ACCOUNT,
    });
    expect(registry.pendingDeliveries(conversation.id)).toHaveLength(0);
    expect(loadPipelines()[0]!.runs[0]!.attempts).toHaveLength(2);
    expect(loadPipelines()[0]!.runs[0]!.attempts[1]).toMatchObject({ accountId: SPARE_ACCOUNT, state: "running" });
    expect(h.spawnInputs[1]!.unavailableAccountIds).not.toContain(SPARE_ACCOUNT);

  } finally {
    setAgentRegistryForTests(null);
  }
});

test("a delivered Claude limit continuation releases later dead-host recovery", async () => {
  const { emptyLaunchProfile } = await import("@/lib/accounts/migration/contracts");
  const h = harness();
  const pipeline = await create(h.ports, [{ ...usageLimitStage()[0], engine: "claude", model: "fable" }] as never);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  const sourcePath = limitInterruptedTranscript("claude-delivered-then-dead");
  const registry = new AgentRegistry(path.join(process.env.LLV_STATE_DIR!, "claude-delivered-then-dead-registry.json"));
  registry.reconcileConversations([{
    engine: "claude", path: sourcePath, accountId: LIMITED_ACCOUNT,
    launchProfile: emptyLaunchProfile({ cwd: pipeline.worktreeDir, project: pipeline.project, model: "fable", effort: "high" }),
    turn: { state: "terminal", source: "lifecycle", terminalAt: "2026-08-27T09:41:00.000Z" },
    observedAt: "2026-08-27T09:41:01.000Z",
  }]);
  const conversation = registry.conversationForPath(sourcePath)!;
  const running = loadPipelines()[0]!;
  Object.assign(running.runs[0]!.attempts[0]!, {
    conversationId: conversation.id, agentPath: sourcePath, accountId: LIMITED_ACCOUNT, paneId: null,
  });
  savePipelines([running]);
  readFixtures(h, { [sourcePath]: sourcePath });
  usageLimitPorts(h, { kind: "exhausted", resetsAt: null, allowedAccountIds: [LIMITED_ACCOUNT] });
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.state).toBe("running");

  h.ports.claudeAccountRecovered = () => true;
  h.ports.resumeSeveredTurn = async (input) => {
    const receipt = registry.holdDelivery(conversation.id, input.text, input.clientMessageId);
    registry.recordDeliveryOutcome(receipt.id, "delivered");
    return true;
  };
  setAgentRegistryForTests(registry);
  try {
    h.ports.conversationDeliveryCompleted = defaultPipelinePorts().conversationDeliveryCompleted;
  } finally {
    setAgentRegistryForTests(null);
  }
  await tickPipelines([], h.ports);
  expect(loadPipelines()[0]!.state).toBe("running");
  h.ports.durableTurnEvidence = async () => null;
  h.ports.conversationHostUnavailableSince = async () => new Date(1).toISOString();
  await tickPipelines([], h.ports);
  h.advanceWallClock(30_000);
  await tickPipelines([], h.ports);
  const recovered = loadPipelines()[0]!;
  expect(recovered.state).toBe("running");
  expect(recovered.runs[0]!.attempts).toHaveLength(2);
  expect(recovered.stateDetail).not.toContain("Claude limit: continuing");
  expect(h.calls.some((call) => call.startsWith("stop-host:build:1:"))).toBe(true);
});

test("a failover attempt edited to another engine launches there with none of the old engine's limits (graph slice 1)", async () => {
  const h = harness();
  h.setStageHost("conversation_stage_1", { outcome: "stopped" });
  const resetsAt = Math.floor(Date.parse("2026-09-07T10:05:00.000Z") / 1_000);
  const pipeline = await create(h.ports, usageLimitStage() as never);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  readFixtures(h, { "/codex/stage-1.jsonl": codexUsageLimitTranscript("failover-engine-override", resetsAt) });
  usageLimitPorts(h, {
    kind: "available",
    account: {
      engine: "codex",
      accountId: SPARE_ACCOUNT,
      kind: "managed",
      home: process.env.LLV_STATE_DIR!,
      transcriptRoot: process.env.LLV_STATE_DIR!,
      env: { NODE_ENV: "test" },
    },
  });
  await tickPipelines([], h.ports);
  const retrying = loadPipelines()[0]!.runs[0]!.attempts[1]!;
  expect(retrying).toMatchObject({ state: "pending", usageLimitedAccounts: [{ accountId: LIMITED_ACCOUNT, engine: "codex", resetsAt }] });
  expect(retrying.definition).toBeUndefined();

  const edited = await patchPipeline(pipeline.id, { action: "override-stage", stageId: "build", role: { roleId: "architect" } }, h.ports);
  expect(edited.graphEdit).toMatchObject({ effect: "applied", appliesFromAttempt: 2 });

  /* The Claude account shares the limited Codex account's id and never hit a limit. */
  const checks: Array<{ engine: string; unavailableIds: string[] }> = [];
  Object.assign(h.ports, {
    resolveProjectSpawn: (engine: "claude" | "codex", request: { unavailableIds?: string[] }) => {
      checks.push({ engine, unavailableIds: [...(request.unavailableIds ?? [])] });
      return { kind: "unavailable", allowedAccountIds: [LIMITED_ACCOUNT] };
    },
  });
  await tickPipelines([], h.ports);

  const launched = loadPipelines()[0]!;
  expect(checks).toEqual([]);
  expect(launched.state).toBe("running");
  expect(launched.runs[0]!.attempts[1]).toMatchObject({ state: "running", accountId: LIMITED_ACCOUNT });
  expect(launched.runs[0]!.attempts[1]!.effectiveRole.engine).toBe("claude");
  expect(h.spawnInputs).toHaveLength(2);
  expect(h.spawnInputs[1]!.role.engine).toBe("claude");
  expect(h.spawnInputs[1]!.unavailableAccountIds).toEqual([]);
});

test("a usage limit hit after the stage moved to another engine retries there without checking the old engine (graph slice 1)", async () => {
  const h = harness();
  h.setStageHost("conversation_stage_1", { outcome: "stopped" });
  const resetsAt = Math.floor(Date.parse("2026-09-07T10:05:00.000Z") / 1_000);
  const pipeline = await create(h.ports, usageLimitStage() as never);
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);
  const edited = await patchPipeline(pipeline.id, { action: "override-stage", stageId: "build", role: { roleId: "architect" } }, h.ports);
  expect(edited.graphEdit).toMatchObject({ effect: "pending-next-attempt", appliesFromAttempt: 2 });

  readFixtures(h, { "/codex/stage-1.jsonl": codexUsageLimitTranscript("limit-after-engine-override", resetsAt) });
  const checks: string[] = [];
  usageLimitPorts(h, { kind: "exhausted", resetsAt, allowedAccountIds: [LIMITED_ACCOUNT] });
  Object.assign(h.ports, {
    resolveProjectSpawn: (engine: "claude" | "codex") => {
      checks.push(engine);
      return { kind: "exhausted", resetsAt, allowedAccountIds: [LIMITED_ACCOUNT] };
    },
  });
  await tickPipelines([], h.ports);
  await tickPipelines([], h.ports);

  const retried = loadPipelines()[0]!;
  expect(checks).toEqual([]);
  expect(retried.state).toBe("running");
  expect(retried.runs[0]!.attempts[0]).toMatchObject({ state: "failed", usageLimitedAccounts: [{ accountId: LIMITED_ACCOUNT, engine: "codex", resetsAt }] });
  expect(retried.runs[0]!.attempts[1]).toMatchObject({ state: "running" });
  expect(h.spawnInputs).toHaveLength(2);
  expect(h.spawnInputs[1]!.role.engine).toBe("claude");
  expect(h.spawnInputs[1]!.unavailableAccountIds).toEqual([]);
});
