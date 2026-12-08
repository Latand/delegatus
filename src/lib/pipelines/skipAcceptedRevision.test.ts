import { expect, test } from "bun:test";
import { engineModule, fs, loadPipelines, path, realExec, realWorktreeLane, savePipelines, tickPipelines } from "./engine.fixture";
import type { PatchPipelineRequest } from "./types";

const { patchPipeline, settlePendingRemoteActions } = engineModule;
const operator = { kind: "operator" } as const;

async function commitAfterRetirement(f: Awaited<ReturnType<typeof fixture>>, ...args: string[]) {
  const result = await realExec("git", ["-c", "core.hooksPath=/dev/null", "commit", ...args], f.worktree);
  expect(result.code, result.stderr || result.stdout).toBe(0);
  return result.stdout.trim();
}

async function fixture() {
  const f = await realWorktreeLane("accepted skip", [
    { id: "fix", kind: "run", role: { roleId: "builder" }, prompt: "Fix", next: "review" },
    { id: "review", kind: "run", role: { roleId: "reviewer" }, prompt: "Review", next: null },
  ], "remote-branch");
  const current = () => loadPipelines().find(item => item.id === f.id)!;
  const lane = current();
  const attempt = lane.runs[0]!.attempts[0]!;
  const target = lane.delivery!.target.branch;
  await f.git(f.repo, "push", f.origin, `${f.base}:${target}`);
  lane.publishedCommit = f.base;
  lane.state = "needs_decision";
  lane.cursor = { stageId: "fix", state: "pending", input: null, activatedBy: null };
  attempt.state = "needs_decision";
  attempt.completedAt = f.h.ports.now();
  savePipelines([lane]);
  f.h.setConversationActive(false);
  f.h.setPaneAlive(false);
  const request = (acceptedSha: string): PatchPipelineRequest => ({
    action: "skip-stage", stageId: "fix", expectedStageId: "fix", expectedAttempt: attempt.n, acceptedSha,
  });
  const admit = (acceptedSha: string) => patchPipeline(f.id, request(acceptedSha), f.h.ports, operator);
  const reviewerInputs = () => f.h.spawnInputs.filter(input => input.role.roleId === "reviewer");
  const pushRepair = async () => {
    const upstream = path.join(f.root, "upstream");
    await f.git(f.root, "clone", f.origin, upstream);
    fs.writeFileSync(path.join(upstream, "repair.txt"), "accepted repair\n");
    await f.git(upstream, "add", "repair.txt");
    await f.git(upstream, "commit", "-m", "repair");
    await f.git(upstream, "push", "origin", `HEAD:${target}`);
    return f.git(upstream, "rev-parse", "HEAD");
  };
  return { ...f, current, lane, request, admit, reviewerInputs, pushRepair };
}

test.each(["already checked out", "remote fast-forward", "restart after Git write"] as const)(
  "an exact skip hands its verified revision to one reviewer (%s)", async mode => {
    const f = await fixture();
    try {
      const sha = mode === "already checked out" ? f.base : await f.pushRepair();
      if (sha !== f.base) {
        expect((await realExec("git", ["cat-file", "-e", `${sha}^{commit}`], f.worktree)).code).not.toBe(0);
      }
      const admitted = await f.admit(sha.toUpperCase());
      expect(admitted.pipeline?.remoteAction).toMatchObject({ state: "pending", acceptedSha: sha });
      const id = admitted.pipeline!.remoteAction!.id;
      expect((await f.admit(sha)).pipeline?.remoteAction?.id).toBe(id);
      expect(await f.admit("f".repeat(40))).toMatchObject({ status: 409 });
      expect(await f.git(f.worktree, "rev-parse", "HEAD")).toBe(f.base);
      expect(f.reviewerInputs()).toHaveLength(0);

      if (mode === "restart after Git write") {
        const child = await realExec(process.execPath, ["-e", `
          const { defaultPipelinePorts, settlePendingRemoteActions } = await import("@/lib/pipelines/engine");
          const { realExec } = await import("@/lib/workflows/provision");
          await settlePendingRemoteActions({ ...defaultPipelinePorts(), getFlow: () => null,
            exec: async (...args) => {
              const result = await realExec(...args);
              if (args[1][0] === "merge" && result.code === 0) process.exit(79);
              return result;
            },
          });
        `], process.cwd(), {}, { timeoutMs: 30_000 });
        expect(child.code, child.stderr).toBe(79);
        expect(f.current()).toMatchObject({ lastPassedCommit: f.base, remoteAction: { id, state: "pending" } });
        expect(await f.git(f.worktree, "rev-parse", "HEAD")).toBe(sha);
      }

      await settlePendingRemoteActions(f.h.ports);
      expect(await f.git(f.worktree, "rev-parse", "HEAD")).toBe(sha);
      const skipped = f.current();
      expect(skipped).toMatchObject({ lastPassedCommit: sha, remoteAction: { id, state: "settled", acceptedSha: sha } });
      expect(skipped.remoteAction?.error).toBeUndefined();
      expect(skipped.runs[0]?.attempts[0]).toMatchObject({ state: "skipped", acceptedSkipSha: sha });
      if (sha !== f.base) {
        expect(skipped.cursor).toMatchObject({ stageId: "fix", state: "committing" });
        expect(skipped.delivery?.operation).toMatchObject({ sha, state: "pending" });
        expect(fs.readFileSync(path.join(f.worktree, "repair.txt"), "utf8")).toBe("accepted repair\n");
      }
      for (let turn = 0; turn < 4; turn++) await tickPipelines([], f.h.ports);
      const settled = f.current();
      expect(settled).toMatchObject({ publishedCommit: sha, cursor: { stageId: "review", activatedBy: { stageId: "fix", attempt: 1, edge: "pass" } } });
      expect(settled.runs[1]?.attempts).toHaveLength(1);
      expect(f.reviewerInputs()).toHaveLength(1);
      expect([...new Set(f.reviewerInputs()[0]?.prompt.match(/\b[0-9a-f]{40}\b/g))]).toEqual([sha]);
      expect(await f.admit(sha)).toMatchObject({ status: 409 });
      await settlePendingRemoteActions(f.h.ports);
      expect(f.current().remoteAction?.id).toBe(id);
      expect(f.reviewerInputs()).toHaveLength(1);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  }, 60_000,
);

test.each(["dirty", "diverged", "older", "wrong branch", "wrong checkout", "untracked collision", "unknown", "changed during fetch"] as const)(
  "an exact skip preserves the checkout and leaves the decision open (%s)", async mode => {
    const f = await fixture();
    try {
      const sha = mode === "unknown" ? "f".repeat(40) : mode === "older" ? f.base : await f.pushRepair();
      const file = path.join(f.worktree, mode === "untracked collision" ? "repair.txt" : "local.txt");
      if (mode === "dirty") {
        await f.git(f.worktree, "config", "status.showUntrackedFiles", "no");
        fs.writeFileSync(file, "untracked work\n");
      }
      if (mode === "diverged" || mode === "older") {
        await f.git(f.worktree, "commit", "--allow-empty", "-m", "local work");
      }
      if (mode === "wrong branch") await f.git(f.worktree, "switch", "-c", "other-work");
      if (mode === "wrong checkout") {
        await f.git(f.repo, "worktree", "move", f.worktree, path.join(f.root, "moved"));
        await f.git(f.root, "clone", "--branch", f.lane.branch, f.repo, f.worktree);
      }
      if (mode === "untracked collision") {
        const excludeFile = path.join(f.root, "exclude");
        fs.writeFileSync(excludeFile, "repair.txt\n");
        await f.git(f.worktree, "config", "core.excludesFile", excludeFile);
        fs.writeFileSync(file, "ignored work\n");
      }
      const original = await f.git(f.worktree, "rev-parse", "HEAD");
      expect((await f.admit(sha)).error).toBeUndefined();
      const exec: typeof realExec = async (...args) => {
        const result = await realExec(...args);
        if (mode === "changed during fetch" && args[1][0] === "fetch") fs.writeFileSync(file, "concurrent work\n");
        return result;
      };
      await settlePendingRemoteActions({ ...f.h.ports, exec });
      const why = { dirty: "uncommitted changes", diverged: "does not descend", older: "does not descend",
        "wrong branch": "pipeline or delivery branch", "wrong checkout": "does not belong to this lane repository",
        "untracked collision": "would be overwritten", unknown: "accepted commit", "changed during fetch": "uncommitted changes" }[mode];
      const current = f.current();
      expect(current).toMatchObject({ state: "needs_decision", lastPassedCommit: f.base, cursor: { stageId: "fix" },
        remoteAction: { state: "settled", acceptedSha: sha, error: expect.stringContaining(why) } });
      expect(current.runs[0]?.attempts[0]).toMatchObject({ state: "needs_decision" });
      expect(current.runs[0]?.attempts[0]?.acceptedSkipSha).toBeUndefined();
      expect(await f.git(f.worktree, "rev-parse", "HEAD")).toBe(original);
      if (mode === "dirty" || mode === "changed during fetch") {
        expect(fs.readFileSync(file, "utf8")).toBe(mode === "dirty" ? "untracked work\n" : "concurrent work\n");
      }
      if (mode === "untracked collision") expect(fs.readFileSync(file, "utf8")).toBe("ignored work\n");
      expect(f.reviewerInputs()).toHaveLength(0);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  }, 60_000,
);

test("a skip without acceptedSha still uses the clean local head", async () => {
  const f = await fixture();
  try {
    await f.pushRepair();
    const result = await patchPipeline(f.id, { action: "skip-stage", expectedStageId: "fix", expectedAttempt: 1 }, f.h.ports, operator);
    expect(result.error).toBeUndefined();
    await settlePendingRemoteActions(f.h.ports);
    expect(f.current()).toMatchObject({ lastPassedCommit: f.base, cursor: { stageId: "review", state: "pending" } });
    expect(f.current().remoteAction?.error).toBeUndefined();
    expect(f.current().runs[0]?.attempts[0]?.acceptedSkipSha).toBeUndefined();
    expect(await f.git(f.worktree, "rev-parse", "HEAD")).toBe(f.base);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
}, 60_000);

test("a pause supersedes an exact skip during fetch", async () => {
  const f = await fixture();
  try {
    const sha = await f.pushRepair();
    expect((await f.admit(sha)).error).toBeUndefined();
    let paused = false;
    const exec: typeof realExec = async (...args) => {
      const result = await realExec(...args);
      if (args[1][0] === "fetch" && !paused) {
        paused = true;
        expect((await patchPipeline(f.id, { action: "pause" }, f.h.ports, operator)).error).toBeUndefined();
      }
      return result;
    };
    await settlePendingRemoteActions({ ...f.h.ports, exec });
    expect(paused).toBe(true);
    expect(f.current()).toMatchObject({ state: "paused", lastPassedCommit: f.base, cursor: { stageId: "fix" },
      remoteAction: { state: "settled", error: "remote action superseded" } });
    expect(await f.git(f.worktree, "rev-parse", "HEAD")).toBe(f.base);
    expect(f.reviewerInputs()).toHaveLength(0);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
}, 60_000);

test("an exact skip requires an exact SHA, serving support, and visual-critic authority", async () => {
  const f = await fixture();
  try {
    expect(await f.admit(f.base.slice(0, 12))).toMatchObject({ status: 400, field: "acceptedSha" });
    const legacyController = { ...f.h.ports, remoteActionSupported: (action: string) => action === "skip-stage" };
    const request = f.request(f.base);
    expect(await patchPipeline(f.id, request, legacyController, operator)).toMatchObject({ status: 409 });
    const lane = f.current();
    lane.stages[0]!.role = { roleId: "visual-critic" };
    lane.stages[0]!.effectiveRole.roleId = "visual-critic";
    lane.runs[0]!.attempts[0]!.effectiveRole.roleId = "visual-critic";
    savePipelines([lane]);
    expect(await patchPipeline(f.id, request, f.h.ports, { kind: "agent", role: "orchestrator", conversationId: null }))
      .toMatchObject({ status: 403, error: expect.stringContaining("visual-critic") });
    expect(f.current().remoteAction).toBeUndefined();
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
}, 60_000);

test("a changed checkout cannot launch the reviewer after exact skip settlement", async () => {
  const f = await fixture();
  try {
    expect((await f.admit(f.base)).error).toBeUndefined();
    await settlePendingRemoteActions(f.h.ports);
    expect(f.current()).toMatchObject({ cursor: { stageId: "review", state: "pending" } });
    await commitAfterRetirement(f, "--allow-empty", "-m", "concurrent work");
    const moved = await f.git(f.worktree, "rev-parse", "HEAD");
    expect(moved).not.toBe(f.base);
    await tickPipelines([], f.h.ports);
    expect(f.current()).toMatchObject({ state: "needs_decision", lastPassedCommit: f.base,
      stateDetail: expect.stringContaining(f.base), cursor: { stageId: "review" } });
    expect(f.reviewerInputs()).toHaveLength(0);
    expect(await f.git(f.worktree, "rev-parse", "HEAD")).toBe(moved);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
}, 60_000);

test("an accepted repair head after exact skip launches the successor on the current revision", async () => {
  const f = await fixture();
  try {
    expect((await f.admit(f.base)).error).toBeUndefined();
    await settlePendingRemoteActions(f.h.ports);
    const skipped = f.current();
    const skipSha = skipped.runs[0]!.attempts[0]!.acceptedSkipSha;
    expect(skipSha).toBe(f.base);

    // Model retryTerminalStagePublication accepting the producer's repair commit.
    fs.writeFileSync(path.join(f.worktree, "repair.txt"), "publication repair\n");
    await f.git(f.worktree, "add", "repair.txt");
    await commitAfterRetirement(f, "-m", "publication repair");
    const repaired = await f.git(f.worktree, "rev-parse", "HEAD");
    skipped.lastPassedCommit = repaired;
    skipped.publishedCommit = null;
    delete skipped.delivery!.operation;
    savePipelines([skipped]);

    for (let turn = 0; turn < 4; turn++) await tickPipelines([], f.h.ports);
    const after = f.current();
    expect(after.lastPassedCommit).toBe(repaired);
    expect(after.runs[0]!.attempts[0]!.acceptedSkipSha).toBe(skipSha);
    expect(after.runs[1]!.attempts[0]!.state).toBe("running");
    expect(f.reviewerInputs()).toHaveLength(1);
    expect(f.reviewerInputs()[0]?.prompt).toContain(`Start from exactly commit ${repaired}`);
    expect(f.reviewerInputs()[0]?.prompt).not.toContain(`Start from exactly commit ${skipSha}`);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
}, 60_000);

test("an exact skip constrains the first successor launch and retry-stage continues on its own head", async () => {
  const f = await fixture();
  try {
    expect((await f.admit(f.base)).error).toBeUndefined();
    await settlePendingRemoteActions(f.h.ports);
    await tickPipelines([], f.h.ports);
    const first = f.current().runs[1]!.attempts[0]!;
    expect(first.state).toBe("running");
    expect(f.reviewerInputs()[0]?.prompt).toContain(`Start from exactly commit ${f.base}`);

    await f.git(f.worktree, "commit", "--allow-empty", "-m", "successor work");
    const successorHead = await f.git(f.worktree, "rev-parse", "HEAD");
    const parked = f.current();
    parked.state = "needs_decision";
    parked.cursor!.state = "running";
    parked.runs[1]!.attempts[0]!.state = "needs_decision";
    parked.runs[1]!.attempts[0]!.completedAt = f.h.ports.now();
    parked.runs[1]!.attempts[0]!.error = "test retry";
    parked.stateDetail = "test retry";
    savePipelines([parked]);

    expect((await patchPipeline(f.id, { action: "retry-stage", expectedStageId: "review", expectedAttempt: 1 }, f.h.ports)).error).toBeUndefined();
    await tickPipelines([], f.h.ports);
    const retried = f.current();
    expect(await f.git(f.worktree, "rev-parse", "HEAD")).toBe(successorHead);
    expect(retried.runs[1]!.attempts).toHaveLength(2);
    expect(f.reviewerInputs()).toHaveLength(2);
    expect(f.reviewerInputs()[1]?.prompt).not.toContain("Start from exactly commit");
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
}, 60_000);
