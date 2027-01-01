import { expect, test, fs, path, tickPipelines, createPipelineFromRequest, savePipelines, pipelineRevision, rawPatchPipeline, entry, engineModule, finishReported } from "./engine.fixture";
import { abandonStillbornOrchestratorSeat, beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } from "@/lib/orchestrator/seats";
import { clearStoredSeatRecord, damageStoredSeatRecord } from "@/lib/orchestrator/seatStoreFixture";
import { stageGitReceiptDirectory } from "@/lib/git/stageAttemptGuard";
import { mayAnswerPipelineDecision } from "./pipelineDecisionAuthority";
import { OPERATOR_PAUSE_RESUME_ACTOR } from "@/lib/pauseResumeActor";
import { captureProcessIdentity } from "@/lib/processIdentity";
import { current, fixture, stages, isolatePublicationGit } from "./publicationRecovery.fixture";

isolatePublicationGit();

/** A live process an earlier stop could not end. `end` waits for its exit. */
function survivor(verifiable = true) {
  const child = Bun.spawn(["sleep", "600"], { stdout: "ignore", stderr: "ignore" });
  const identity = captureProcessIdentity(child.pid);
  return { pid: child.pid, end: async () => { child.kill("SIGKILL"); await child.exited; },
    record: { survivors: [verifiable ? identity : { ...identity, startIdentity: null }], error: "could not end the producer", recordedAt: "2026-12-23T00:00:00.000Z" } };
}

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

/** Park a replacement attempt that rewrote the work a lost attempt left behind.
 * "prefix" publishes one commit first; "unpublished" leaves the branch absent. */
async function rewrittenCustodyPark(f: Awaited<ReturnType<typeof fixture>>, shape: "amended" | "amended-new-branch" | "rebased") {
  const initial = current();
  const remoteRef = initial.delivery!.target.branch;
  const published = shape === "amended" ? await f.commit("published prefix") : null;
  if (published) await f.git(f.repo, "push", "origin", `${published}:${remoteRef}`);
  const replaced = await f.commit("unpublished work");
  const lost = initial.runs[0]!.attempts[0]!;
  f.h.durableTurns.set(lost.agentPath!, { turn: "busy", message: null, lastRecordAt: Date.parse(lost.startedAt!) + 1 });
  f.h.advanceWallClock(600_000);
  f.h.ports.conversationTurnInterrupted = async () => "dead";
  await tickPipelines([entry(lost.agentPath!)], f.h.ports);
  await tickPipelines([], f.h.ports);
  const row = current();
  expect(row.runs[0]!.attempts[1]!.restartContext).toMatchObject({ previousAttempt: 1, cause: "host-lost" });
  row.lastPassedCommit = replaced;
  row.publishedCommit = published;
  savePipelines([row]);
  if (shape === "rebased") {
    fs.writeFileSync(path.join(f.repo, "main.txt"), "main moved\n");
    await f.git(f.repo, "add", "main.txt"); await f.git(f.repo, "commit", "-m", "main moved");
    await f.git(f.repo, "push", "origin", "main");
    await f.git(f.lane(), "fetch", "origin", "main");
    await f.agentGit(f.lane(), "rebase", "origin/main");
  } else {
    fs.writeFileSync(path.join(f.lane(), "file.txt"), "revised unpublished work\n");
    await f.agentGit(f.lane(), "add", "file.txt");
    await f.agentGit(f.lane(), "commit", "--amend", "--no-edit");
  }
  const head = await f.git(f.lane(), "rev-parse", "HEAD");
  expect(head).not.toBe(replaced);
  // The delivery repository is local, so there is no forge to list pull requests.
  f.h.ports.exec = (command, args, cwd, env, options) => command === "gh" && args[0] === "pr" && args[1] === "list"
    ? Promise.resolve({ code: 0, stdout: "[]", stderr: "" }) : f.execute(command, args, cwd, env, options);
  const worker = row.runs[0]!.attempts[1]!;
  const report = await engineModule.reportStageCompletion({ verdict: "pass", summary: "Rewrote the unpublished commit." },
    { kind: "agent", role: "builder", conversationId: worker.conversationId! }, f.h.ports);
  expect(report.error).toBeUndefined();
  await tickPipelines([finishReported(f.h, worker.agentPath!, "pass", "Rewrote the unpublished commit.")], f.h.ports);
  const parked = current();
  expect(parked).toMatchObject({ state: "needs_decision", lastPassedCommit: replaced, publishedCommit: published });
  expect(parked.stateDetail).toContain(`settling the stage push: commit ${head} dropped the attempt's starting history`);
  expect(parked.runs[0]!.attempts[1]!.report?.provenance).toMatchObject({ head });
  const remoteTip = async () => (await f.git(f.lane(), "ls-remote", "origin", remoteRef)).split(/\s+/)[0] || null;
  expect(await remoteTip()).toBe(published);
  // The park retired the stage's commit binding. Later work in the lane
  // checkout belongs to whoever answers the park.
  const laneGit = async (...args: string[]) => {
    const result = await f.execute("git", args, f.lane());
    expect(result.code, result.stderr).toBe(0);
    return result.stdout.trim();
  };
  const publish = (acceptedSha: string) =>
    rawPatchPipeline(parked.id, { action: "publish", acceptedSha }, f.h.ports, OPERATOR_PAUSE_RESUME_ACTOR);
  return { parked, head, replaced, published, remoteRef, remoteTip, laneGit, publish };
}

function designate(project: string, conversationId: string) {
  const now = "2026-12-28T07:00:00Z";
  const clientRequestId = `designate-${conversationId}`;
  expect(beginOrchestratorSeatIntent({ project, clientRequestId, mode: "spawn", mandate: "Run the project", now }).kind).toBe("begun");
  expect(completeOrchestratorSeatIntent({ project, clientRequestId, conversationId, path: null, now }).kind).toBe("activated");
}

const SUPERSEDED = "The creator seat was superseded.";
const NO_INHERITANCE = "The initiating project's successor does not inherit creator authority.";
const VACANT = "The target project has no active seat. Ask the operator to act directly or designate a seat for the target project.";
const SEATED = "Ask the target project's current designated seat or the operator to act.";

/** Each part is asserted alone, so losing any one of them fails by itself. */
function expectExplains(text: string | null | undefined, present: string[], absent: string[] = []) {
  for (const part of present) expect(text).toContain(part);
  for (const part of absent) expect(text).not.toContain(part);
}

async function rotatedCreatorPark(f: Awaited<ReturnType<typeof fixture>>, shape: string) {
  const row = current();
  const source = shape === "same" ? row.project : "initiating-project";
  row.srcConversationId = "conversation_creator";
  designate(source, row.srcConversationId);
  savePipelines([row]);
  if (shape !== "still seated") designate(source, "conversation_successor");
  if (shape === "rolled back") expect(abandonStillbornOrchestratorSeat({ project: source,
    clientRequestId: "designate-conversation_successor", error: "launch failed", now: "2026-12-28T07:01:00Z",
    resolvable: () => false })).toMatchObject({ restored: null });
  if (shape === "other") designate(row.project, "conversation_target");
  const { parked, head, published, remoteTip } = await rewrittenCustodyPark(f, "amended");
  const request = { action: "publish" as const, acceptedSha: head };
  const decision = { action: "resolve-decision" as const, answer: "Repair custody", expectedStageId: "build",
    expectedAttempt: 2, expectedRevision: pipelineRevision(parked) };
  const agent = (conversationId: string) => ({ kind: "agent" as const, role: "orchestrator", conversationId });
  return { parked, head, published, remoteTip, request, decision, agent };
}

test.each(["unseated", "other"] as const)("MCP refuses a retired creator and its cross-project successor without retrying an authority denial (%s target)", async shape => {
  const f = await fixture();
  try {
    const { parked, request, decision, agent } = await rotatedCreatorPark(f, shape);
    const { viewerMcpBindings, viewerMcpToolPolicy } = await import("@/lib/mcp/bindings");
    const { createMcpToolService, MemoryMcpReceiptStore } = await import("@/lib/mcp/server");
    const call = (conversationId: string, body: (typeof request | typeof decision) & { clientRequestId?: string }, transient = false) => {
      const bindings = viewerMcpBindings(undefined, undefined, {
        readPipelineRecord: current,
        callerAttribution: () => ({ kind: "manager", conversationId, role: "orchestrator" }),
        patchPipeline: (id: string, req: Parameters<typeof rawPatchPipeline>[1], _: unknown, actor: ReturnType<typeof agent>) =>
          transient ? Promise.resolve({ status: 503, error: "remote unavailable" }) : rawPatchPipeline(id, req, f.h.ports, actor),
      } as never);
      return createMcpToolService(bindings, new MemoryMcpReceiptStore()).callTool("pipeline_action",
        { ...body, pipelineId: parked.id, clientRequestId: body.clientRequestId ?? `${body.action}-${conversationId}-${transient}` });
    };
    // The cross-project creator still matches the engine's creator check.
    // The external admission fence must stop it before dispatch.
    expect(mayAnswerPipelineDecision(parked, agent("conversation_creator"), "decision")).toBe(true);
    const refusals = [];
    for (const body of [request, decision]) {
      const retired = await call("conversation_creator", body);
      expect(retired).toMatchObject({ ok: false, code: "orchestrator_seat_revoked", retryable: false, details: { status: 403 } });
      expect(JSON.stringify({ ...retired, clientRequestId: null })).not.toContain("conversation_");
      refusals.push(retired.ok ? null : retired.error);
    }
    // One fixed answer, whatever the lane's target looks like.
    expect(new Set(refusals)).toEqual(new Set(["This seat was superseded and cannot act on the lane. Hand the decision to your own project's current seat with send_message. That seat can ask the target project's seat or the operator to decide, and inherits no creator rights. If your project has no seat, leave the decision to the operator."]));
    // The handoff the refusal names is the one the write policy admits.
    const { AgentRegistry } = await import("@/lib/agent/registry");
    const snapshot = new AgentRegistry(path.join(f.repo, "..", "registry.json")).readOnlySnapshot();
    const sent: unknown[] = [];
    const sender = createMcpToolService({ ...viewerMcpBindings(), send_message: async (args: { conversationId?: unknown }) => {
      sent.push(args.conversationId); return {};
    } } as never, new MemoryMcpReceiptStore(), viewerMcpToolPolicy({
      attentionAuthority: () => ({ kind: "worker", conversationId: "conversation_creator", role: "orchestrator" }),
      callerAttribution: () => ({ kind: "agent", conversationId: "conversation_creator", role: "orchestrator" }),
      authorizedSeats: () => [], registrySnapshot: () => snapshot, listPipelineRecords: () => [], operatorLocale: () => "en",
    } as never));
    const send = (conversationId: string) => sender.callTool("send_message",
      { conversationId, text: "Lane needs a custody decision", clientRequestId: `send-${conversationId}` });
    expect(await send("conversation_successor")).toMatchObject({ ok: true });
    expect(await send("conversation_target")).toMatchObject({ ok: false, code: "orchestrator_seat_revoked", retryable: false });
    expect(sent).toEqual(["conversation_successor"]);
    expect(await call("conversation_successor", request)).toMatchObject({ ok: false, code: "delivery_refused", retryable: false,
      details: { status: 403 }, error: expect.stringContaining(shape === "other" ? SEATED : VACANT) });
    expect(await call("conversation_successor", decision)).toMatchObject({ ok: false, code: "decision_refused", retryable: false,
      details: { status: 403 }, error: expect.stringContaining(shape === "other" ? SEATED : VACANT) });
    expect(await call("conversation_successor", request, true)).toMatchObject({ ok: false, retryable: true, details: { status: 503 } });
    expect(current()).toEqual(parked);
    // Without a remote the same publish can never succeed, for anyone.
    const local = { ...parked, delivery: { ...parked.delivery!, target: { ...parked.delivery!.target, remote: "" } } };
    savePipelines([local]);
    const noRemote = await call("conversation_successor", { ...request, clientRequestId: "no-remote" });
    expect(noRemote).toMatchObject({ ok: false, code: "delivery_refused", retryable: false, details: { status: 409 } });
    expectExplains(noRemote.ok ? null : noRemote.error, ["set-delivery-remote", SUPERSEDED, NO_INHERITANCE,
      shape === "other" ? SEATED : VACANT, "Publishing requires a delivery remote"]);
    expect(await call("conversation_successor", { ...request, clientRequestId: "no-remote-transient" }, true))
      .toMatchObject({ ok: false, retryable: true, details: { status: 503 } });
    expect(current()).toEqual(local);
  } finally { clearStoredSeatRecord(); f.close(); }
}, 30_000);

test.each(["same", "other", "unseated", "designated later"] as const)("custody after creator rotation with %s target seat", async shape => {
  const f = await fixture();
  try {
    const { parked, head, published, remoteTip, request, decision, agent } = await rotatedCreatorPark(f, shape);
    const act = (id: string) => rawPatchPipeline(parked.id, request, f.h.ports, agent(id));
    const answerAs = (id: string, clientRequestId: string) =>
      rawPatchPipeline(parked.id, { ...decision, clientRequestId }, f.h.ports, agent(id));
    const [owner, otherOwner] = shape === "same" || shape === "other" ? [SEATED, VACANT] : [VACANT, SEATED];
    const plain = [otherOwner, "conversation_", "original creator conversation may also act"];
    expectExplains(parked.stateDetail, [SUPERSEDED, owner], plain);
    if (shape === "same") {
      expect(parked.stateDetail).toContain("Its successor holds the target project's seat");
      expect(await act("conversation_creator")).toMatchObject({ status: 403, retryable: false });
    } else {
      expectExplains(parked.stateDetail, [NO_INHERITANCE]);
      for (const refused of [await act("conversation_successor"), await answerAs("conversation_successor", "answer-park")]) {
        expect(refused).toMatchObject({ status: 403, retryable: false });
        expectExplains(refused.error, [SUPERSEDED, NO_INHERITANCE, owner], plain);
      }
    }
    expect(current()).toEqual(parked);
    expect(await remoteTip()).toBe(published);
    if (shape === "designated later") {
      savePipelines([{ ...parked, publicationRetryGate: { after: "prior-attempt" } }]);
      const gated = await act("conversation_successor");
      expect(gated).toMatchObject({ status: 403, retryable: false });
      expectExplains(gated.error, [SUPERSEDED, NO_INHERITANCE, VACANT, "the clean HEAD must equal the passed commit",
        "publicationRetryChallenge", "publicationRetrySha"], ["Once the producer has settled"]);
      expect(await rawPatchPipeline(parked.id, request, f.h.ports, OPERATOR_PAUSE_RESUME_ACTOR)).toMatchObject({ status: 409 });
      savePipelines([parked]);
      designate(parked.project, "conversation_replacement");
      expectExplains((await act("conversation_successor")).error, [SUPERSEDED, NO_INHERITANCE, SEATED], [VACANT]);
      // Both seats rotate again: the handoff follows the seats of the moment.
      designate("initiating-project", "conversation_successor_two");
      designate(parked.project, "conversation_replacement_two");
      for (const id of ["conversation_successor", "conversation_successor_two", "conversation_replacement"]) {
        for (const refused of [await act(id), await answerAs(id, `answer-${id}`)]) {
          expect(refused).toMatchObject({ status: 403, retryable: false });
          expectExplains(refused.error, [SUPERSEDED, NO_INHERITANCE, SEATED], [VACANT, "conversation_", "original creator conversation may also act"]);
        }
      }
      expect(current()).toEqual(parked);
    }
    if (shape === "unseated") {
      const answer = (clientRequestId: string) => rawPatchPipeline(parked.id, { ...decision, clientRequestId },
        f.h.ports, agent("conversation_successor"));
      savePipelines([{ ...parked, srcConversationId: "conversation_ordinary" }]);
      const ordinary = await answer("answer-ordinary");
      expect(ordinary.error).not.toContain("superseded");
      expect(ordinary).toMatchObject({ status: 403, retryable: false, error: expect.stringContaining("original creator conversation may also act") });
      savePipelines([{ ...parked, delivery: { ...parked.delivery!, target: { ...parked.delivery!.target, remote: "" } } }]);
      expect(await answer("answer-no-remote")).toMatchObject({ status: 403, retryable: false,
        error: expect.stringContaining("Publishing requires a delivery remote") });
      // The remote can also vanish while the head is being verified.
      savePipelines([parked]);
      const exec = f.h.ports.exec;
      const local = { ...parked, delivery: { ...parked.delivery!, target: { ...parked.delivery!.target, remote: "" } } };
      let vanished = false;
      f.h.ports.exec = async (...args) => {
        const result = await exec(...args);
        if (!vanished && args[1].includes("ls-remote")) { vanished = true; savePipelines([local]); }
        return result;
      };
      const raced = await rawPatchPipeline(parked.id, request, f.h.ports, OPERATOR_PAUSE_RESUME_ACTOR);
      f.h.ports.exec = exec;
      expect(vanished).toBe(true);
      expect(raced).toMatchObject({ status: 409, retryable: false });
      expectExplains(raced.error, ["set-delivery-remote", SUPERSEDED, VACANT]);
      savePipelines([parked]);
      damageStoredSeatRecord();
      expect(await act("conversation_successor")).toMatchObject({ status: 403, retryable: true,
        error: expect.stringContaining("status is unavailable") });
      expect(current()).toEqual(parked);
    }
    if (shape === "other") {
      const exec = f.h.ports.exec;
      let rotated = false;
      f.h.ports.exec = async (...args) => {
        const result = await exec(...args);
        if (!rotated && args[1].includes("ls-remote")) {
          rotated = true;
          designate(parked.project, "conversation_replacement");
        }
        return result;
      };
      expect(await act("conversation_target")).toMatchObject({ status: 403, retryable: false, error: expect.stringContaining("changed") });
      expect(rotated).toBe(true);
      expect(current()).toEqual(parked);
      expect(await remoteTip()).toBe(published);
    }
    const accepted = shape === "unseated" ? await rawPatchPipeline(parked.id, request, f.h.ports, OPERATOR_PAUSE_RESUME_ACTOR)
      : await act(shape === "same" ? "conversation_successor" : shape === "other" ? "conversation_replacement" : "conversation_replacement_two");
    expect(accepted.error).toBeUndefined();
    await tickPipelines([], f.h.ports);
    expect(await remoteTip()).toBe(head);
  } finally { clearStoredSeatRecord(); f.close(); }
}, 30_000);

test("a creator whose replacement was rolled back is superseded with no successor to name", async () => {
  const f = await fixture();
  try {
    const { parked, request, decision, agent } = await rotatedCreatorPark(f, "rolled back");
    const absent = [NO_INHERITANCE, "Its successor", "original creator conversation may also act", "conversation_"];
    expectExplains(parked.stateDetail, [SUPERSEDED, VACANT], absent);
    for (const refused of [await rawPatchPipeline(parked.id, request, f.h.ports, agent("conversation_outsider")),
      await rawPatchPipeline(parked.id, { ...decision, clientRequestId: "answer-rolled-back" }, f.h.ports, agent("conversation_outsider"))]) {
      expect(refused).toMatchObject({ status: 403, retryable: false });
      expectExplains(refused.error, [SUPERSEDED, VACANT], absent);
    }
    expect(current()).toEqual(parked);
  } finally { clearStoredSeatRecord(); f.close(); }
}, 30_000);

test("a creator that still holds the initiating seat is not described as superseded and can accept the head", async () => {
  const f = await fixture();
  try {
    const { parked, head, remoteTip, request, decision, agent } = await rotatedCreatorPark(f, "still seated");
    const present = [VACANT, "The original creator conversation may also act if still authorized."];
    expectExplains(parked.stateDetail, present, ["superseded", NO_INHERITANCE]);
    for (const refused of [await rawPatchPipeline(parked.id, request, f.h.ports, agent("conversation_outsider")),
      await rawPatchPipeline(parked.id, { ...decision, clientRequestId: "answer-still-seated" }, f.h.ports, agent("conversation_outsider"))]) {
      expect(refused).toMatchObject({ status: 403, retryable: false });
      expectExplains(refused.error, present, ["superseded", NO_INHERITANCE]);
    }
    expect((await rawPatchPipeline(parked.id, request, f.h.ports, agent("conversation_creator"))).error).toBeUndefined();
    await tickPipelines([], f.h.ports);
    expect(await remoteTip()).toBe(head);
  } finally { clearStoredSeatRecord(); f.close(); }
}, 30_000);

test.each(["amended", "amended-new-branch", "rebased"] as const)(
  "a reviewed head that rewrote unpublished commits is accepted in place and published (%s)", async shape => {
    const f = await fixture();
    try {
      const { parked, head, replaced, remoteTip, publish } = await rewrittenCustodyPark(f, shape);
      expect((await rawPatchPipeline(parked.id, { action: "publish", acceptedSha: head }, f.h.ports,
        { kind: "agent", role: "builder", conversationId: "conversation_other" })).status).toBe(403);
      expect(current()).toEqual(parked);
      expect((await publish(head)).error).toBeUndefined();
      expect(current()).toMatchObject({ state: "running", lastPassedCommit: head });
      expect(current().delivery!.journal.at(-1)).toMatchObject({ kind: "recovery",
        reason: expect.stringContaining(`accepted reviewed head ${head} in place of ${replaced} after commit custody was refused:`) });
      await tickPipelines([], f.h.ports);
      expect(current()).toMatchObject({ lastPassedCommit: head, publishedCommit: head, cursor: { stageId: "review" } });
      expect(await remoteTip()).toBe(head);
      const attempts = current().runs[0]!.attempts;
      expect(attempts).toHaveLength(2);
      expect(attempts[1]!.report).toEqual(parked.runs[0]!.attempts[1]!.report);
      expect(attempts[1]!.verdict).toEqual(parked.runs[0]!.attempts[1]!.verdict);
    } finally { f.close(); }
  }, 30_000);

test("a reviewed commit made outside the attempt's worktree is accepted in place and published", async () => {
  const f = await fixture();
  try {
    const outside = path.join(f.root, "outside");
    await f.git(f.lane(), "worktree", "add", "--detach", outside, "HEAD");
    fs.writeFileSync(path.join(outside, "file.txt"), "made elsewhere\n");
    await f.git(outside, "add", "file.txt"); await f.git(outside, "-c", "core.hooksPath=", "commit", "-m", "made elsewhere");
    const head = await f.git(outside, "rev-parse", "HEAD");
    await f.git(f.lane(), "merge", "--ff-only", head);
    await f.finish();
    const parked = current();
    expect(parked.state).toBe("needs_decision");
    expect(parked.stateDetail).toContain(`commit ${head} was not created in the attempt worktree`);
    f.h.ports.conversationTurnInterrupted = async () => "dead";
    const accepted = await rawPatchPipeline(parked.id, { action: "publish", acceptedSha: head }, f.h.ports, OPERATOR_PAUSE_RESUME_ACTOR);
    expect(accepted.error).toBeUndefined();
    await tickPipelines([], f.h.ports);
    expect(current()).toMatchObject({ lastPassedCommit: head, publishedCommit: head, cursor: { stageId: "review" } });
    expect(await f.git(f.remote, "rev-parse", parked.delivery!.target.branch)).toBe(head);
    expect(current().runs[0]!.attempts[0]!.verdict).toEqual(parked.runs[0]!.attempts[0]!.verdict);
  } finally { f.close(); }
}, 30_000);

test.each(["diverged", "rewound", "dirty", "replaced", "unknown", "unreadable"] as const)(
  "a rewritten head is refused with an action that works (%s)", async shape => {
    const f = await fixture();
    try {
      const { parked, head, replaced, published, remoteRef, remoteTip, laneGit, publish } = await rewrittenCustodyPark(f, "amended");
      let kept = published!;
      let named = head;
      if (shape === "diverged") {
        // Another checkout published a commit this worktree has never seen.
        const other = path.join(f.root, "other-clone");
        await f.git(f.root, "clone", "--quiet", f.remote, other);
        await f.git(other, "fetch", "origin", remoteRef); await f.git(other, "checkout", "--detach", "FETCH_HEAD");
        fs.writeFileSync(path.join(other, "other.txt"), "independent delivery work\n");
        await f.git(other, "add", "other.txt"); await f.git(other, "commit", "-m", "independent delivery work");
        kept = await f.git(other, "rev-parse", "HEAD");
        await f.git(other, "push", "origin", `${kept}:${remoteRef}`);
      } else if (shape === "rewound") {
        // The branch lost a commit the lane recorded as published, and the
        // rewritten head omits it too.
        await laneGit("reset", "--hard", `${published}^`);
        fs.writeFileSync(path.join(f.lane(), "file.txt"), "rewrite without the published commit\n");
        await laneGit("add", "file.txt"); await laneGit("commit", "-m", "rewrite from the base");
        named = await f.git(f.lane(), "rev-parse", "HEAD");
        await f.git(f.remote, "update-ref", remoteRef, `${published}^`);
      } else if (shape === "dirty") fs.writeFileSync(path.join(f.lane(), "unsaved.txt"), "keep\n");
      else if (shape === "replaced") named = replaced;
      else if (shape === "unknown") named = "f".repeat(40);
      const exec = f.h.ports.exec;
      if (shape === "unreadable") f.h.ports.exec = (command, args, cwd, env, options) => args.includes("ls-remote")
        ? Promise.resolve({ code: 128, stdout: "", stderr: "fatal: the remote end hung up" }) : exec(command, args, cwd, env, options);
      const before = current();
      const tip = await f.git(f.remote, "rev-parse", remoteRef);
      const refused = await publish(named);
      expect(refused.status).toBe(409);
      expect(refused.error).toContain({ diverged: `merge ${kept} into the lane worktree`, rewound: `merge ${published} into the lane worktree`,
        dirty: "commit or discard them before retrying", replaced: `acceptedSha=${head}`, unknown: `acceptedSha=${head}`,
        unreadable: "repeat publish" }[shape]);
      expect(current()).toEqual(before);
      expect(await f.git(f.remote, "rev-parse", remoteRef)).toBe(tip);

      // Follow the refusal's own instruction.
      let recovered = head;
      if (shape === "diverged" || shape === "rewound") {
        const target = shape === "diverged" ? kept : published!;
        await laneGit("merge", "--no-edit", "-X", "ours", target);
        recovered = await f.git(f.lane(), "rev-parse", "HEAD");
      } else if (shape === "dirty") fs.rmSync(path.join(f.lane(), "unsaved.txt"));
      else if (shape === "unreadable") f.h.ports.exec = exec;
      expect((await publish(recovered)).error).toBeUndefined();
      await tickPipelines([], f.h.ports);
      expect(current()).toMatchObject({ lastPassedCommit: recovered, publishedCommit: recovered, cursor: { stageId: "review" } });
      expect(await remoteTip()).toBe(recovered);
      expect(await f.git(f.remote, "merge-base", kept, recovered)).toBe(kept);
      expect(current().runs[0]!.attempts[1]!.report).toEqual(parked.runs[0]!.attempts[1]!.report);
    } finally { f.close(); }
  }, 30_000);

for (const action of ["publish", "resolve-decision"] as const) {
  test.each([["still running", 2], ["cannot be verified", 1]] as const)(
    `a custody park refuses ${action} while a process of an unfinished stop %s (attempt %i)`, async (status, attempt) => {
      const left = survivor(status === "still running");
      const f = await fixture();
      try {
        const { parked, head, published, remoteTip, publish } = await rewrittenCustodyPark(f, "amended");
        const row = current(); row.runs[0]!.attempts[attempt - 1]!.unresolvedTermination = left.record; savePipelines([row]);
        const held = current();
        const act = () => action === "publish" ? publish(head) : rawPatchPipeline(parked.id, { action, clientRequestId: "survivor",
          answer: "Continue from the reviewed branch.", expectedStageId: "build", expectedAttempt: 2,
          expectedRevision: pipelineRevision(held) }, f.h.ports, OPERATOR_PAUSE_RESUME_ACTOR);
        const refused = await act();
        expect(refused.status).toBe(409);
        expect(refused.error).toContain(`pid ${left.pid} ${status === "still running" ? "is " : ""}${status}; repeat this action once those processes have ended`);
        expect(current()).toEqual(held);
        expect(await remoteTip()).toBe(published);

        await left.end();
        expect((await act()).error).toBeUndefined();
        if (action === "resolve-decision") expect(current().runs[0]!.attempts).toHaveLength(3);
        else {
          await tickPipelines([], f.h.ports);
          expect(current()).toMatchObject({ lastPassedCommit: head, publishedCommit: head, cursor: { stageId: "review" } });
          expect(await remoteTip()).toBe(head);
        }
      } finally { await left.end(); f.close(); }
    }, 30_000);
}

test.each(["publication", "park", "creator", "delivery", "survivor"] as const)("a rewritten head is not accepted when the %s changed during its verification", async changed => {
  const left = changed === "survivor" ? survivor() : null;
  const f = await fixture();
  try {
    const { parked, head } = await rewrittenCustodyPark(f, "amended");
    const creator = { kind: "agent", role: "orchestrator", conversationId: "conversation_creator" } as const;
    savePipelines([{ ...parked, srcConversationId: creator.conversationId }]);
    const exec = f.h.ports.exec;
    let raced = false;
    f.h.ports.exec = async (command, args, cwd, env, options) => {
      const result = await exec(command, args, cwd, env, options);
      if (args.includes("ls-remote") && !raced) {
        raced = true;
        const row = current();
        // Queued after the producer read: only the check inside the lease sees it.
        let asked = 0;
        if (changed === "delivery") f.h.ports.conversationDeliveryOutstanding = () => ++asked > 1;
        else if (left) row.runs[0]!.attempts[1]!.unresolvedTermination = left.record;
        else if (changed === "publication") row.publishedCommit = "a".repeat(40);
        else if (changed === "creator") row.srcConversationId = "conversation_successor";
        else row.stateDetail = "settling the stage push: another refusal";
        savePipelines([row]);
      }
      return result;
    };
    const lastPassed = current().lastPassedCommit;
    expect(await rawPatchPipeline(parked.id, { action: "publish", acceptedSha: head }, f.h.ports, creator)).toMatchObject(changed === "creator"
      ? { status: 403, retryable: false, error: expect.stringContaining("changed during verification") }
      : { status: 409, error: expect.stringContaining(changed === "delivery" ? "repeat this action after that turn ends"
        : changed === "survivor" ? "repeat this action once those processes have ended" : "read it again") });
    expect(raced).toBe(true);
    expect(current()).toMatchObject({ state: "needs_decision", lastPassedCommit: lastPassed });
  } finally { await left?.end(); f.close(); }
}, 30_000);

for (const action of ["resolve-decision", "publish"] as const) {
  test.each(["ended", "idle", "gone", "expired", "dead-background", "conflict-ended", "running", "queued", "background", "recent", "conflict"] as const)(
    `a custody park admits ${action} only once the producer turn is over (%s)`, async producer => {
      const f = await fixture();
      try {
        const { parked, head, published, remoteTip, publish } = await rewrittenCustodyPark(f, "amended");
        const reportedAt = Date.parse(parked.runs[0]!.attempts[1]!.report!.at);
        const held = ["running", "queued", "background", "recent", "conflict"].includes(producer);
        // Two hosts claiming one conversation also read as inactive, with no
        // interruption answer. Only a finished turn releases that park early.
        const conflict = producer.startsWith("conflict");
        const dead = producer === "gone" || producer === "dead-background";
        f.h.setConversationActive(producer === "running" ? true : dead || conflict ? false : null);
        f.h.ports.conversationTurnInterrupted = async () => producer === "idle" ? "idle" : dead ? "dead" : null;
        if (producer === "queued") f.h.ports.conversationDeliveryOutstanding = () => true;
        // The gone host is released inside the window, by its death alone.
        const finished = producer === "ended" || producer === "conflict-ended";
        if (!finished && producer !== "gone" && producer !== "conflict") f.h.advanceWallClock(20 * 60_000);
        const now = Date.parse(f.h.ports.now());
        if (!finished) f.h.ports.durableTurnEvidence = async () => producer === "recent" || producer === "gone"
          ? { turn: "busy", message: { text: "still working", ts: now - 1_000 }, lastRecordAt: now - 1_000 }
          : producer.endsWith("background") ? { turn: "terminal", message: { text: "reported", ts: reportedAt }, lastRecordAt: reportedAt,
            backgroundTasks: [{ id: "custody-background", kind: "command", startedAt: reportedAt - 1_000, expiresAt: null }] }
          : null;
        const act = () => action === "publish" ? publish(head) : rawPatchPipeline(parked.id, { action, clientRequestId: `custody-${producer}`,
          answer: "Continue from the reviewed branch.", expectedStageId: "build", expectedAttempt: 2,
          expectedRevision: pipelineRevision(parked) }, f.h.ports, OPERATOR_PAUSE_RESUME_ACTOR);
        const result = await act();
        if (held) {
          expect(result).toMatchObject({ status: 409, error: expect.stringContaining("producer repair turn may still be running or queued") });
          expect(current()).toEqual(parked);
          // The refusal asks to repeat the action after that turn ends.
          f.h.setConversationActive(false);
          f.h.ports.conversationTurnInterrupted = async () => "dead";
          f.h.ports.conversationDeliveryOutstanding = () => false;
          expect((await act()).error).toBeUndefined();
        } else expect(result.error).toBeUndefined();
        const attempts = current().runs[0]!.attempts;
        expect(attempts).toHaveLength(action === "publish" ? 2 : 3);
        expect(attempts[1]!.report).toEqual(parked.runs[0]!.attempts[1]!.report);
        expect(attempts[1]!.verdict).toEqual(parked.runs[0]!.attempts[1]!.verdict);
        expect(current().lastPassedCommit).toBe(action === "publish" ? head : parked.lastPassedCommit);
        expect(await f.git(f.lane(), "rev-parse", "HEAD")).toBe(head);
        expect(await remoteTip()).toBe(published);
      } finally { f.close(); }
    }, 30_000);
}

test.each(["amended", "dirtied"] as const)("a head %s during the remote read is refused in its custody park", async change => {
  const f = await fixture();
  try {
    const { parked, head, published, remoteTip, laneGit, publish } = await rewrittenCustodyPark(f, "amended");
    const exec = f.h.ports.exec;
    let raced = false;
    f.h.ports.exec = async (command, args, cwd, env, options) => {
      const result = await exec(command, args, cwd, env, options);
      if (args.includes("ls-remote") && !raced) {
        raced = true;
        fs.writeFileSync(path.join(f.lane(), "file.txt"), "changed behind the first check\n");
        if (change === "amended") {
          await laneGit("add", "file.txt"); await laneGit("commit", "--amend", "--no-edit");
        }
      }
      return result;
    };
    const refused = await publish(head);
    expect(raced).toBe(true);
    if (change === "dirtied") await laneGit("checkout", "--", "file.txt");
    const now = await f.git(f.lane(), "rev-parse", "HEAD");
    expect(refused).toMatchObject({ status: 409,
      error: expect.stringContaining(change === "amended" ? `acceptedSha=${now}` : "uncommitted changes") });
    expect(current()).toEqual(parked);
    expect(await remoteTip()).toBe(published);

    expect((await publish(now)).error).toBeUndefined();
    await tickPipelines([], f.h.ports);
    expect(current()).toMatchObject({ lastPassedCommit: now, publishedCommit: now, cursor: { stageId: "review" } });
    expect(await remoteTip()).toBe(now);
  } finally { f.close(); }
}, 30_000);

test.each(["running", "paused", "extra commit", "amended", "failed"] as const)(
  "a refused acceptedSha outside a custody park names an action the lane takes (%s)", async shape => {
    const f = await fixture();
    try {
      const parkedPublication = shape === "extra commit" || shape === "amended";
      const id = current().id;
      const patch = (request: Parameters<typeof rawPatchPipeline>[1]) => rawPatchPipeline(id, request, f.h.ports, OPERATOR_PAUSE_RESUME_ACTOR);
      await f.commit("implementation");
      if (parkedPublication) {
        f.refuse();
        const row = current(); row.publicationProducerRepairs = 2; savePipelines([row]);
        await f.finish();
        expect(current().stateDetail).toContain("publishing the passed stage:");
        fs.writeFileSync(path.join(f.lane(), "file.txt"), "later work\n");
        for (const args of [["add", "file.txt"], ["commit", ...(shape === "amended" ? ["--amend", "--no-edit"] : ["-m", "later work"])]]) {
          const made = await f.execute("git", args, f.lane());
          expect(made.code, made.stderr).toBe(0);
        }
      } else if (shape === "failed") {
        await tickPipelines([f.h.finish("/codex/stage-1.jsonl", "fail", "one check is still red")], f.h.ports);
        expect(current()).toMatchObject({ state: "needs_decision", runs: [{ attempts: [{ state: "failed" }] }, {}] });
      } else if (shape === "paused") expect((await patch({ action: "pause" })).error).toBeUndefined();
      const head = await f.git(f.lane(), "rev-parse", "HEAD");
      const before = current();
      const next = parkedPublication ? "use resolve-decision" : shape === "failed" ? "use retry-stage"
        : shape === "paused" ? "use resume" : "wait for the stage";
      // A failed builder can publish its real HEAD for continuation only.
      for (const acceptedSha of shape === "failed" ? ["f".repeat(40)] : ["f".repeat(40), head]) {
        const refused = await patch({ action: "publish", acceptedSha });
        expect(refused.status).toBe(409);
        expect(refused.error).toContain(next);
        expect(refused.error).not.toContain("publish acceptedSha=");
        expect(refused.error).not.toContain("omit acceptedSha");
      }
      expect(current()).toEqual(before);

      if (parkedPublication) {
        expect((await patch({ action: "resolve-decision", clientRequestId: "follow-refused-head", answer: "Continue from the current head.",
          expectedStageId: "build", expectedAttempt: 1, expectedRevision: pipelineRevision(before) })).error).toBeUndefined();
        expect(current().runs[0]!.attempts).toHaveLength(2);
        expect(await f.git(f.lane(), "rev-parse", "HEAD")).toBe(head);
      } else {
        if (shape === "paused") expect((await patch({ action: "resume" })).error).toBeUndefined();
        if (shape === "failed") {
          // Follow the stale-SHA hint directly, while this local commit is unpublished.
          expect(before.publishedCommit).not.toBe(head);
          expect((await patch({ action: "retry-stage" })).error).toBeUndefined();
          await tickPipelines([], f.h.ports);
          expect(current().runs[0]!.attempts).toHaveLength(2);
        }
        await f.finish(shape === "failed" ? 2 : 1);
        expect(current()).toMatchObject({ lastPassedCommit: head, publishedCommit: head, cursor: { stageId: "review" } });
      }
    } finally { f.close(); }
  }, 30_000);

test("the owner can publish a failed local builder's continuation before retrying", async () => {
  const f = await fixture();
  try {
    const head = await f.commit("implementation");
    await tickPipelines([f.h.finish("/codex/stage-1.jsonl", "fail", "one check is still red")], f.h.ports);
    const before = current();
    const patch = (request: Parameters<typeof rawPatchPipeline>[1]) => rawPatchPipeline(before.id, request, f.h.ports, OPERATOR_PAUSE_RESUME_ACTOR);
    const publish = { action: "publish" as const, acceptedSha: head };
    expect((await patch({ ...publish, publicationRetryChallenge: "0".repeat(64) })).status).toBe(409);
    expect(current()).toEqual(before);
    expect((await patch(publish)).error).toBeUndefined();
    expect(current().delivery!.operation!.origin).toMatchObject({ source: "owner-action", actor: OPERATOR_PAUSE_RESUME_ACTOR });
    await tickPipelines([], f.h.ports);
    expect(current()).toMatchObject({ state: "needs_decision", lastPassedCommit: before.lastPassedCommit, publishedCommit: head });
    expect(current().runs[0]!.attempts[0]!.verdict).toEqual(before.runs[0]!.attempts[0]!.verdict);
    expect((await patch({ action: "retry-stage" })).error).toBeUndefined();
    await tickPipelines([], f.h.ports);
    expect(current().runs[0]!.attempts).toHaveLength(2);
    await f.finish(2);
    expect(current()).toMatchObject({ lastPassedCommit: head, publishedCommit: head, cursor: { stageId: "review" } });
  } finally { f.close(); }
}, 30_000);

test("a refused acceptedSha on a failed stage that committed nothing names the passed commit, which publishes", async () => {
  const f = await fixture();
  try {
    await tickPipelines([f.h.finish("/codex/stage-1.jsonl", "fail", "nothing to change")], f.h.ports);
    const parked = current();
    const passed = parked.lastPassedCommit;
    expect(await f.git(f.lane(), "rev-parse", "HEAD")).toBe(passed);
    const patch = (request: Parameters<typeof rawPatchPipeline>[1]) => rawPatchPipeline(parked.id, request, f.h.ports, OPERATOR_PAUSE_RESUME_ACTOR);
    const refused = await patch({ action: "publish", acceptedSha: "f".repeat(40) });
    expect(refused).toMatchObject({ status: 409, error: expect.stringContaining("omit acceptedSha to publish the passed commit") });
    expect(current()).toEqual(parked);
    expect((await patch({ action: "publish" })).error).toBeUndefined();
    await tickPipelines([], f.h.ports);
    expect(current().publishedCommit).toBe(passed);
    expect(await f.git(f.remote, "rev-parse", parked.delivery!.target.branch)).toBe(passed);
  } finally { f.close(); }
}, 30_000);
