import { expect, spyOn, test } from "bun:test";

import { waitingTask } from "./pendingDecision.fixture";
import { ensureTaskMembership, type MembershipInput, type MembershipResult } from "./membership";
import { admitRecoveredLaunch, admitReservedLaunch, LaunchMembershipError, launchMembershipInput, productionLaunchMembershipPorts, type LaunchMembershipPorts } from "./launchMembership";

/**
 * The shared launch boundary: every reserved receipt commits its membership
 * with the reserved identity, in the launch's own project, keyed so that a
 * replay converges; pipelines bound to tasks join them, task-less containers
 * get one fallback task, and a failure retires the receipt.
 */

const receipt = { launchId: "launch-1", conversationId: "conversation_one" };
const noPipelines = () => null;
const projectFor = (cwd: string) => `derived:${cwd}`;

test("an operator or agent launch is keyed by its attempt (or launch id) and titled from its prompt, in its explicit project when it has one", () => {
  const plain = launchMembershipInput({ engine: "claude", cwd: "/repo", clientAttemptId: "attempt-1", launchDisplay: { prompt: "Restore search results\nlong prompt" } }, receipt, noPipelines, projectFor);
  expect(plain).toEqual({ project: "derived:/repo", origin: { kind: "launch", key: "attempt-1" }, title: "Restore search results", description: "Restore search results", titled: true, identity: { launchId: "launch-1", conversationId: "conversation_one", clientAttemptId: "attempt-1", engine: "claude" } });
  const keyless = launchMembershipInput({ engine: "codex", cwd: "/repo", explicitProject: "selected-project", launchProfile: { title: "Helper" } }, receipt, noPipelines, projectFor);
  expect(keyless.origin).toEqual({ kind: "launch", key: "launch-1" });
  expect(keyless.project).toBe("selected-project");
  expect(keyless.title).toBe("Helper");
  expect(keyless.identity.clientAttemptId).toBeNull();
});

test("a replay's recorded title names a replacement task when its request omits the title", () => {
  const titledReceipt = { ...receipt, launchProfile: { title: "Operator-chosen export audit" },
    launchDisplay: { prompt: "Inspect export retry ownership." } };
  const input = launchMembershipInput({ engine: "codex", cwd: "/repo", clientAttemptId: "attempt-1",
    launchDisplay: { prompt: "Inspect export retry ownership." } }, titledReceipt, noPipelines, projectFor);
  const replacement = ensureTaskMembership([], input, { id: () => "replacement" });
  expect(replacement.ok).toBe(true);
  if (!replacement.ok) throw new Error(replacement.error);
  expect(replacement.tasks[0]!.text).toBe("Operator-chosen export audit\nInspect export retry ownership.");
  expect(replacement.tasks[0]!.assignments).toHaveLength(1);
  expect(launchMembershipInput({ engine: "codex", cwd: "/repo", clientAttemptId: "attempt-1" }, titledReceipt, noPipelines, projectFor))
    .toMatchObject({ title: "Operator-chosen export audit", description: "Inspect export retry ownership." });
});

test("a pipeline stage joins the pipeline's recorded tasks; a task-less pipeline or flow gets one fallback task per container", () => {
  const bound = launchMembershipInput({ engine: "codex", cwd: "/repo", origin: { kind: "container", container: "pipeline", containerId: "p1" } }, receipt, (id) => (id === "p1" ? { taskIds: ["task-a", "task-b"] } : null), projectFor);
  expect(bound.explicitTaskIds).toEqual(["task-a", "task-b"]);
  expect(bound.origin).toEqual({ kind: "launch", key: "launch-1" });
  const fallback = launchMembershipInput({ engine: "codex", cwd: "/repo", origin: { kind: "container", container: "pipeline", containerId: "p2" } }, receipt, () => ({ taskIds: [] }), projectFor);
  expect(fallback.origin).toEqual({ kind: "pipeline", key: "p2" });
  expect(fallback.explicitTaskIds).toBeUndefined();
  const flow = launchMembershipInput({ engine: "claude", cwd: "/repo", origin: { kind: "container", container: "flow", containerId: "f1" } }, receipt, noPipelines, projectFor);
  expect(flow.origin).toEqual({ kind: "flow", key: "f1" });
});

function ports(commit: (input: MembershipInput) => MembershipResult): LaunchMembershipPorts {
  return { commit, pipelineContext: () => ({ taskIds: ["gone-task"] }), projectForCwd: projectFor };
}

test("unreadable seat ownership refuses a rotation before it can create a placeholder", () => {
  let committed = false;
  const failures: string[] = [];
  expect(() => admitReservedLaunch({ engine: "claude", cwd: "/repo", role: "orchestrator" }, receipt, reason => failures.push(reason), {
    ...ports(() => { committed = true; throw new Error("unexpected commit"); }),
    seatIdentity: () => { throw new Error("seat store unavailable"); },
  })).toThrow(LaunchMembershipError);
  expect(committed).toBe(false);
  expect(failures).toEqual(["task membership could not be recorded: seat store unavailable"]);
});

test("an unreadable pipeline store refuses admission before it can guess a fallback task", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const previous = process.env.LLV_STATE_DIR;
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "llv-launch-unreadable-pipeline-"));
  process.env.LLV_STATE_DIR = state;
  fs.writeFileSync(path.join(state, "pipelines.json"), "{");
  let committed = false;
  const failures: string[] = [];
  try {
    expect(() => admitReservedLaunch({ engine: "codex", cwd: "/repo", launchProfile: { title: "Verify export retries" },
      origin: { kind: "container", container: "pipeline", containerId: "unreadable-lane" } }, receipt, reason => failures.push(reason), {
      ...productionLaunchMembershipPorts,
      commit: () => { committed = true; throw new Error("unexpected commit"); },
    })).toThrow(LaunchMembershipError);
    expect(committed).toBe(false);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toStartWith("task membership could not be recorded:");
  } finally {
    if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
    fs.rmSync(state, { recursive: true, force: true });
  }
});

test("a failed commit retires the receipt and aborts with the refusal's status; a deleted pipeline task falls back to the container task", () => {
  const failures: string[] = [];
  expect(() => admitReservedLaunch({ engine: "claude", cwd: "/repo", clientAttemptId: "a" }, receipt, (reason) => failures.push(reason), ports(() => { throw new Error("task state is busy"); }))).toThrow(LaunchMembershipError);
  expect(failures).toEqual(["task membership could not be recorded: task state is busy"]);
  let thrown: unknown;
  try {
    admitReservedLaunch({ engine: "claude", cwd: "/repo", clientAttemptId: "a" }, receipt, () => undefined, ports(() => ({ ok: false, error: "project is required", status: 400 })));
  } catch (error) {
    thrown = error;
  }
  expect((thrown as LaunchMembershipError).status).toBe(400);
  const commits: MembershipInput[] = [];
  const result = admitReservedLaunch(
    { engine: "codex", cwd: "/repo", origin: { kind: "container", container: "pipeline", containerId: "p9" } },
    receipt,
    () => undefined,
    ports((input) => {
      commits.push(input);
      return ensureTaskMembership([], input, { id: () => "fallback" });
    }),
  );
  expect(result.ok && result.taskIds).toEqual(["fallback"]);
  expect(commits.map((input) => input.origin)).toEqual([{ kind: "launch", key: "launch-1" }]);
  expect(result.ok && result.tasks[0]!.origin?.kind).toBe("pipeline");
});

test("explicit task targets ride on the reservation: the launch joins them in their own project and never falls back", () => {
  const dedicated = launchMembershipInput({ engine: "claude", cwd: "/scratch-checkout", clientAttemptId: "task_abc", taskIds: ["task-7"] }, receipt, noPipelines, projectFor);
  expect(dedicated).toEqual({ project: "", origin: { kind: "launch", key: "task_abc" }, title: null, identity: { launchId: "launch-1", conversationId: "conversation_one", clientAttemptId: "task_abc", engine: "claude" }, explicitTaskIds: ["task-7"] });
  const commits: MembershipInput[] = [];
  let thrown: unknown;
  try {
    admitReservedLaunch({ engine: "claude", cwd: "/repo", clientAttemptId: "task_abc", taskIds: ["gone"] }, receipt, () => undefined, ports((input) => {
      commits.push(input);
      return { ok: false, error: "task gone is not available", status: 404 };
    }));
  } catch (error) {
    thrown = error;
  }
  expect((thrown as LaunchMembershipError).status).toBe(404);
  expect(commits.length).toBe(1);
});

test("a deleted pipeline target is resolved in one membership transaction and replays onto the same fallback", () => {
  let snapshot: import("./types").BoardTask[] = [];
  let transactions = 0;
  const launch = { engine: "codex", cwd: "/repo", launchProfile: { title: "Audit export ownership" }, origin: { kind: "container", container: "pipeline", containerId: "missing-target-lane" } };
  const launchPorts = ports(input => {
    transactions += 1;
    const result = ensureTaskMembership(snapshot, input);
    if (result.ok) snapshot = result.tasks;
    return result;
  });
  const first = admitReservedLaunch(launch, receipt, () => undefined, launchPorts);
  expect(transactions).toBe(1);
  expect(first.ok && first.created).toHaveLength(1);
  expect(snapshot[0]!.origin).toEqual({ kind: "pipeline", key: "missing-target-lane", refinement: "titled" });
  const replay = admitReservedLaunch(launch, receipt, () => undefined, launchPorts);
  expect(transactions).toBe(2);
  expect(replay.ok && replay.created).toEqual([]);
  expect(snapshot).toHaveLength(1);
  expect(snapshot[0]!.assignments).toHaveLength(1);
});

test("a reviewer inherits the reviewed conversation's task: flow rounds keep the flow fallback origin, role launches keep the launch key", () => {
  const flow = launchMembershipInput({ engine: "codex", cwd: "/repo", clientAttemptId: "flow_f1_x", origin: { kind: "container", container: "flow", containerId: "f1" }, reviewsConversationId: "conversation_impl", parentArtifactPath: "/sessions/impl.jsonl" }, receipt, noPipelines, projectFor);
  expect(flow.origin).toEqual({ kind: "flow", key: "f1" });
  expect(flow.inherit).toEqual([{ conversationId: "conversation_impl", path: null }]);
  const role = launchMembershipInput({ engine: "claude", cwd: "/repo", clientAttemptId: "a1", reviewsConversationId: "conversation_impl" }, receipt, noPipelines, projectFor);
  expect(role.origin).toEqual({ kind: "launch", key: "a1" });
  expect(role.inherit).toEqual([{ conversationId: "conversation_impl", path: null }]);
  expect(launchMembershipInput({ engine: "claude", cwd: "/repo", clientAttemptId: "a2" }, receipt, noPipelines, projectFor).inherit).toBeUndefined();
});

/* #1720 — a reviewer spawn that names its caller as parent carries BOTH
   identities into the commit, so it joins the caller's task beside the reviewed
   work's (membership.test.ts pins the join); an explicit taskId skips
   inheritance altogether. */
test("a reviewer with a named parent inherits from both the reviewed and the parent conversation; an explicit task skips both", () => {
  const reviewer = launchMembershipInput({ engine: "claude", cwd: "/repo", clientAttemptId: "r1", reviewsConversationId: "conversation_impl", parentConversationId: "conversation_seat" }, receipt, noPipelines, projectFor);
  expect(reviewer.inherit).toEqual([{ conversationId: "conversation_impl", path: null }, { conversationId: "conversation_seat", path: null }]);
  const pinned = launchMembershipInput({ engine: "claude", cwd: "/repo", clientAttemptId: "r2", reviewsConversationId: "conversation_impl", parentConversationId: "conversation_seat", taskIds: ["outcome-card"] }, receipt, noPipelines, projectFor);
  expect(pinned.explicitTaskIds).toEqual(["outcome-card"]);
  expect(pinned.inherit).toBeUndefined();
});

test("a recovered receipt re-establishes membership from its durable fields before its first execution", () => {
  const commits: MembershipInput[] = [];
  const result = admitRecoveredLaunch(
    { launchId: "launch-q", conversationId: "conversation_q", engine: "claude", cwd: "/repo", clientAttemptId: "attempt-q", explicitProject: "chosen", launchProfile: { title: "Queued until later" }, launchDisplay: { prompt: "Continue the queued work" } },
    ports((input) => { commits.push(input); return { ok: true, tasks: [], taskIds: ["held"], created: [], changed: false }; }),
  );
  expect(result.ok && result.taskIds).toEqual(["held"]);
  expect(commits).toEqual([{ project: "chosen", origin: { kind: "launch", key: "attempt-q" }, title: "Queued until later", description: "Continue the queued work", titled: true, identity: { launchId: "launch-q", conversationId: "conversation_q", clientAttemptId: "attempt-q", engine: "claude" }, admit: expect.any(Function),
    admitRelated: { identities: [{ conversationId: "conversation_q" }], admit: expect.any(Function) } }]);
  expect(() => admitRecoveredLaunch(
    { launchId: "launch-q", conversationId: "conversation_q", engine: "claude", cwd: "/repo", clientAttemptId: null, explicitProject: null, launchProfile: {}, launchDisplay: null },
    ports(() => { throw new Error("EISDIR: illegal operation on a directory"); }),
  )).toThrow(LaunchMembershipError);
});

test("a launch that names no directory still admits, and the project derivation is never handed a missing cwd", () => {
  const asked: string[] = [];
  const derive = (cwd: string) => { asked.push(cwd); return cwd.trim() ? `derived:${cwd}` : null; };
  const adopted = launchMembershipInput({ engine: "claude", cwd: undefined, clientAttemptId: null, purpose: "resume-successor" }, receipt, noPipelines, derive);
  expect(asked).toEqual([""]);
  expect(adopted.project).toBe("other");
  const recovered = admitRecoveredLaunch(
    { launchId: "launch-r", conversationId: "conversation_r", engine: "claude", cwd: undefined, clientAttemptId: null, explicitProject: null, launchProfile: {}, launchDisplay: null },
    { commit: (input) => ({ ok: true, tasks: [], taskIds: [input.project], created: [], changed: false }), pipelineContext: noPipelines, projectForCwd: derive },
  );
  expect(recovered.ok && recovered.taskIds).toEqual(["other"]);
});

test("an agent-initiated child inherits its parent's task; a flow reviewer names the implementer once even though it is parent and reviewed", () => {
  const child = launchMembershipInput({ engine: "claude", cwd: "/repo", clientAttemptId: "child-1", parentConversationId: "conversation_parent", parentArtifactPath: "/sessions/parent.jsonl", origin: { kind: "agent" } }, receipt, noPipelines, projectFor);
  expect(child.origin).toEqual({ kind: "launch", key: "child-1" });
  expect(child.inherit).toEqual([{ conversationId: "conversation_parent", path: "/sessions/parent.jsonl" }]);
  const flow = launchMembershipInput({ engine: "codex", cwd: "/repo", clientAttemptId: "flow_f2_x", origin: { kind: "container", container: "flow", containerId: "f2" }, reviewsConversationId: "conversation_impl", parentConversationId: "conversation_impl", parentArtifactPath: "/sessions/impl.jsonl" }, receipt, noPipelines, projectFor);
  expect(flow.inherit).toEqual([{ conversationId: "conversation_impl", path: "/sessions/impl.jsonl" }]);
});

test("seats and workers both have named launch tasks before execution", async () => {
  const { ensureTaskMembership } = await import("./membership");
  const seat = launchMembershipInput({ engine: "claude", cwd: "/repo", clientAttemptId: "seat-1", role: "orchestrator", launchProfile: { title: "Orchestrator for fixture" } }, receipt, noPipelines, projectFor);
  const worker = launchMembershipInput({ engine: "claude", cwd: "/repo", clientAttemptId: "worker-1", role: "builder", launchProfile: { title: "Build the upload fix" } }, { launchId: "launch-2", conversationId: "conversation_two" }, noPipelines, projectFor);
  const first = ensureTaskMembership([], seat);
  const second = first.ok ? ensureTaskMembership(first.tasks, worker) : first;
  expect(second.ok).toBeTrue();
  if (!second.ok) return;
  expect(second.tasks.map((task) => [task.text, task.origin?.refinement])).toEqual([
    ["Orchestrator for fixture", "titled"],
    ["Build the upload fix", "titled"],
  ]);
});

/* docs/design/linked-installs.md M.4 seam 2: every task a launch resolves to
   is checked before any process opens: explicit targets, a pipeline stage's
   tasks, the tasks a resumed conversation holds, and those a reviewer or a
   child inherits. The machine the task names admits the same launches. */
test("a launch that resolves to a task another linked machine runs is refused with TASK_RUNS_ELSEWHERE; its own machine admits it", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { ensureTaskMembership } = await import("./membership");
  const self = ["0a0a0a0a", "1111", "4111", "8111", "111111111111"].join("-");
  const peer = ["0b0b0b0b", "2222", "4222", "8222", "222222222222"].join("-");
  const prior = process.env.LLV_STATE_DIR;
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "llv-launch-elsewhere-"));
  process.env.LLV_STATE_DIR = state;
  const writeSelf = (installId: string) => {
    fs.mkdirSync(path.join(state, "links"), { recursive: true });
    fs.writeFileSync(path.join(state, "links/self.json"), JSON.stringify({ v: 1, installId, label: "fixture", publicUrl: null, check: null }));
  };
  try {
    const held = { path: "/sessions/worker.jsonl", conversationId: "conversation_worker", panePid: null, state: "linked" as const, error: null, at: "2026-09-28T00:00:00.000Z" };
    const task = { id: "task-on-peer", project: "derived:/repo", status: "assigned" as const, text: "Runs on the peer", placement: "unplaced" as const,
      assignments: [held], machine: peer, createdAt: "2026-09-28T00:00:00.000Z", updatedAt: "2026-09-28T00:00:00.000Z" };
    const commits = ports((input) => ensureTaskMembership([task], input));
    const withPipeline = { ...commits, pipelineContext: (id: string) => (id === "lane" ? { taskIds: [task.id] } : null) };
    const launches = [
      { name: "explicit targets", launch: { engine: "codex", cwd: "/repo", clientAttemptId: "explicit-1", taskIds: [task.id] }, conversationId: "conversation_new" },
      { name: "pipeline stage", launch: { engine: "codex", cwd: "/repo", origin: { kind: "container", container: "pipeline", containerId: "lane" } }, conversationId: "conversation_stage" },
      { name: "resume of a stopped conversation the task holds", launch: { engine: "codex", cwd: "/repo" }, conversationId: "conversation_worker" },
      { name: "reviewer of the assigned conversation", launch: { engine: "claude", cwd: "/repo", clientAttemptId: "review-1", reviewsConversationId: "conversation_worker" }, conversationId: "conversation_reviewer" },
      { name: "child of the assigned conversation", launch: { engine: "claude", cwd: "/repo", clientAttemptId: "child-1", parentConversationId: "conversation_worker" }, conversationId: "conversation_child" },
    ];
    writeSelf(self);
    for (const { name, launch, conversationId } of launches) {
      const failures: string[] = [];
      let refusal: unknown = null;
      try { admitReservedLaunch(launch, { launchId: `launch-${name}`, conversationId }, (reason) => failures.push(reason), withPipeline); }
      catch (error) { refusal = error; }
      expect([name, refusal instanceof LaunchMembershipError ? (refusal as LaunchMembershipError).code : null]).toEqual([name, "TASK_RUNS_ELSEWHERE"]);
      expect(failures).toHaveLength(1);
    }
    writeSelf(peer);
    for (const { name, launch, conversationId } of launches) {
      const result = admitReservedLaunch(launch, { launchId: `launch-${name}`, conversationId }, () => undefined, withPipeline);
      expect([name, result.ok && result.taskIds]).toEqual([name, [task.id]]);
    }
  } finally {
    if (prior === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = prior;
    fs.rmSync(state, { recursive: true, force: true });
  }
});


test("parallel A: account-commit contention preserves the reservation for membership retry", async () => {
  const { AccountCommitBusyError } = await import("@/lib/accounts/accountMutationContext");
  const failures: string[] = [];
  expect(() => admitReservedLaunch({ engine: "claude", cwd: "/repo", purpose: "resume-successor" }, receipt,
    reason => failures.push(reason), ports(() => { throw new AccountCommitBusyError("state writer is busy during account commit"); })))
    .toThrow(AccountCommitBusyError);
  expect(failures).toEqual([]);
});

test("parallel A: async membership retries the same uncorrelated resume reservation outside leases", async () => {
  const { AgentRegistry } = await import("@/lib/agent/registry");
  const { AccountCommitBusyError, accountMutationHeld } = await import("@/lib/accounts/accountMutationContext");
  const fs = await import("node:fs");
  const path = await import("node:path");
  const os = await import("node:os");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "parallel-membership-"));
  const registry = new AgentRegistry(path.join(root, "registry.json"));
  let attempts = 0;
  let progressed = false;
  const reservations: string[] = [];
  const commit = spyOn(productionLaunchMembershipPorts, "commit").mockImplementation(input => {
    attempts++;
    reservations.push(input.identity.launchId!);
    if (attempts === 1) {
      setTimeout(() => { progressed = !accountMutationHeld(); }, 0);
      throw new AccountCommitBusyError("state writer is busy during account commit");
    }
    return { ok: true, tasks: [], taskIds: ["seat-task"], created: [], changed: false };
  });
  try {
    const result = await registry.beginSpawnRequestAsync({ engine: "claude", cwd: "/repo", transport: "structured",
      launchProfile: { title: "Parallel membership fixture" }, purpose: "resume-successor", conversationId: "conversation_fork", origin: { kind: "successor" } });
    expect(result.kind).toBe("created");
    expect(attempts).toBe(2);
    expect(new Set(reservations).size).toBe(1);
    expect(progressed).toBe(true);
    const rows = Object.values(registry.readOnlySnapshot().receipts);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ state: "starting", membershipAdmitted: true, key: null });
  } finally { commit.mockRestore(); fs.rmSync(root, { recursive: true, force: true }); }
});


test("parallel A: a peer-held task database yields the loop and rechecks authority before admission", async () => {
  const { Database } = await import("bun:sqlite");
  const { AgentRegistry } = await import("@/lib/agent/registry");
  const { statePath } = await import("@/lib/configDir");
  const { loadTasks } = await import("./store");
  const fs = await import("node:fs");
  const path = await import("node:path");
  const os = await import("node:os");
  loadTasks();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "parallel-peer-"));
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const peer = new Database(statePath("state.sqlite"));
  const original = productionLaunchMembershipPorts.commit;
  let locked = false, revoked = false, progressed = false;
  let attempts = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const commit = spyOn(productionLaunchMembershipPorts, "commit").mockImplementation(input => {
    attempts++;
    if (attempts === 1) {
      peer.exec("BEGIN IMMEDIATE"); locked = true;
      timer = setTimeout(() => { progressed = true; revoked = true; peer.exec("ROLLBACK"); locked = false; }, 25);
    }
    return original(input);
  });
  try {
    await expect(registry.beginSpawnRequestAsync({ engine: "claude", cwd: "/repo", transport: "structured",
      launchProfile: { title: "Peer writer fixture" }, purpose: "resume-successor", origin: { kind: "successor" } },
    () => { if (revoked) throw new Error("authority was revoked"); })).rejects.toThrow("authority was revoked");
    expect(progressed).toBe(true);
    expect(attempts).toBeGreaterThan(0);
    const rows = Object.values(registry.readOnlySnapshot().receipts);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ state: "starting", membershipAdmitted: false, key: null });
  } finally {
    clearTimeout(timer); if (locked) peer.exec("ROLLBACK"); peer.close(); registry.close(); commit.mockRestore();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});


test.each(["released", "deadline"] as const)("launch admission: a real task writer preserves one reservation through %s", async outcome => {
  const { Database } = await import("bun:sqlite");
  const { AgentRegistry } = await import("@/lib/agent/registry");
  const { statePath } = await import("@/lib/configDir");
  const { loadTasks } = await import("./store");
  const fs = await import("node:fs");
  const path = await import("node:path");
  const os = await import("node:os");
  loadTasks();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "launch-peer-"));
  const registry = new AgentRegistry(path.join(directory, "registry.json"), undefined, undefined,
    { sqliteMode: "off", sqliteWriterDeadlineMs: outcome === "deadline" ? 40 : 2_000 });
  const peer = new Database(statePath("state.sqlite"));
  let locked = false, progress = 0;
  const input = { engine: "codex" as const, cwd: "/repo", transport: "structured" as const,
    clientAttemptId: "membership-retry", launchProfile: { title: "Task writer recovery" }, purpose: "resume-successor" as const,
    origin: { kind: "successor" as const } };
  // This clock is independent of admission's promise and account context.
  const timer = setInterval(() => {
    if (!locked) return;
    progress++;
    if (outcome === "released" && progress === 3) { peer.exec("ROLLBACK"); locked = false; }
  }, 5);
  try {
    peer.exec("BEGIN IMMEDIATE"); locked = true;
    const admission = registry.beginSpawnRequestAsync(input);
    if (outcome === "deadline") {
      await expect(admission).rejects.toThrow("state admission timed out");
      expect(registry.spawnReceiptForClientAttempt(input.clientAttemptId)).toMatchObject({ state: "starting", membershipAdmitted: false });
      peer.exec("ROLLBACK"); locked = false;
    } else expect((await admission).kind).toBe("created");
    expect(progress).toBeGreaterThan(0);
    const before = registry.spawnReceiptForClientAttempt(input.clientAttemptId)!;
    expect((await registry.beginSpawnRequestAsync(input)).kind).toBe("replay");
    const rows = Object.values(registry.readOnlySnapshot().receipts);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ launchId: before.launchId, state: "starting", membershipAdmitted: true, key: null });
  } finally {
    clearInterval(timer); if (locked) peer.exec("ROLLBACK"); peer.close(); registry.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("a new launch that can write is refused on a task that waits for the operator; reading, the seat and admitted work are not", () => {
  const run = (launch: Partial<Parameters<typeof admitReservedLaunch>[0]>, fresh = true) => {
    const failures: string[] = [];
    let snapshot = [waitingTask()];
    try {
      const result = admitReservedLaunch({ engine: "codex", cwd: "/repo", taskIds: ["task-waiting"], ...launch }, receipt, reason => failures.push(reason), ports(input => {
        const outcome = ensureTaskMembership(snapshot, input);
        if (outcome.ok) snapshot = outcome.tasks;
        return outcome;
      }), fresh);
      return { ok: result.ok, failures, assignments: snapshot[0]!.assignments.length };
    } catch (error) { return { code: (error as LaunchMembershipError).code, status: (error as LaunchMembershipError).status, failures, assignments: snapshot[0]!.assignments.length }; }
  };
  for (const role of ["builder", null]) {
    const refused = run({ role });
    expect(refused).toMatchObject({ code: "OPERATOR_DECISION_PENDING", status: 409, assignments: 0 });
    expect(refused.failures).toHaveLength(1);
  }
  const admitted = { ok: true, failures: [], assignments: 1 };
  expect(run({ role: "reviewer" })).toEqual(admitted);
  expect(run({ role: "builder", launchProfile: { readOnly: true } })).toEqual(admitted);
  expect(run({ role: "orchestrator" })).toEqual(admitted);
  expect(run({ role: "builder", purpose: "resume-successor" })).toEqual(admitted);
  expect(run({ role: "builder" }, false)).toEqual(admitted);
});
