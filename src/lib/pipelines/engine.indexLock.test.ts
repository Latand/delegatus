import { once } from "node:events";
import { captureProcessIdentity, processIdentityStatus } from "@/lib/processIdentity";
import { expect, test, fs, path, spawn, stopFixtureProcess, loadPipelines, realWorktreeLane, finishReported, tickPipelines } from "./engine.fixture";
import { pipelineArtifactsDir } from "./store";
import { commitPipelineStage, provisionPipelineWorktreeAsync, realProvisionExec } from "./git";
import { recoverLaneIndexLock } from "./indexLock";

const linuxTest = process.platform === "linux" ? test : test.skip;
const stages = [{ id: "build", kind: "run", role: { roleId: "builder" }, prompt: "Build", next: null }];

async function holdOpen(file: string, flag: "wx" | "r") {
  const child = spawn(process.execPath, ["-e", `
    const fs = require("node:fs");
    const fd = fs.openSync(process.argv[1], process.argv[2]);
    process.stdout.write(String(process.pid) + "\\n");
    process.stdin.resume();
    process.stdin.once("end", () => fs.closeSync(fd));
  `, file, flag], { stdio: ["pipe", "pipe", "inherit"] });
  try {
    const [ready] = await once(child.stdout, "data", { signal: AbortSignal.timeout(5_000) });
    const identity = captureProcessIdentity(Number(ready.toString().trim()));
    expect(identity.pid).toBe(child.pid!);
    expect(processIdentityStatus(identity)).toBe("alive");
    return { child, identity };
  } catch (error) {
    await stopFixtureProcess(child);
    throw error;
  }
}

linuxTest.each(["reset", "commit", "switch"] as const)("recovers a stale lane index lock during git %s and publishes", async operation => {
  const box = await realWorktreeLane(`index-lock-${operation}`, stages, "remote-branch");
  try {
    const { h, git, worktree, origin, id } = box;
    const lane = loadPipelines().find(row => row.id === id)!;
    const gitDir = await git(worktree, "rev-parse", "--absolute-git-dir");
    const lock = path.join(gitDir, "index.lock");
    if (operation === "switch") await git(worktree, "switch", "-c", "fix/stage-topic");
    if (operation !== "reset") fs.writeFileSync(path.join(worktree, "stage.txt"), "stage work\n");
    const execute = h.ports.exec;
    const exits: Array<number | null> = [];
    let injected = false;
    h.ports.exec = async (command, args, cwd, env, options) => {
      const target = command === "git" && cwd === worktree && args[0] === operation;
      if (target && !injected) {
        injected = true;
        const { child, identity } = await holdOpen(lock, "wx");
        const exited = once(child, "exit", { signal: AbortSignal.timeout(5_000) });
        try { child.stdin.end(); expect(await exited).toEqual([0, null]); }
        finally { await stopFixtureProcess(child); }
        expect(processIdentityStatus(identity)).toBe("dead");
        expect(fs.existsSync(lock)).toBe(true);
      }
      const result = await execute(command, args, cwd, env, options);
      if (target) exits.push(result.code);
      return result;
    };
    await tickPipelines([finishReported(h, "/codex/stage-1.jsonl", "pass", "Finished")], h.ports);
    const settled = loadPipelines().find(row => row.id === id)!;
    expect(settled.state, settled.stateDetail ?? undefined).toBe("completed");
    expect(exits.slice(0, 2)).toEqual([128, 0]);
    expect(exits.filter(code => code !== 0)).toHaveLength(1);
    expect(fs.existsSync(lock)).toBe(false);
    expect(await git(worktree, "branch", "--show-current")).toBe(lane.branch);
    expect(await git(origin, "rev-parse", `refs/heads/${lane.branch}`)).toBe(settled.lastPassedCommit);
    if (operation !== "reset") expect(await git(origin, "show", `${settled.lastPassedCommit}:stage.txt`)).toBe("stage work");
    const journal = fs.readFileSync(path.join(pipelineArtifactsDir(id), "git-recovery.ndjson"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(journal).toHaveLength(2);
    expect(journal[0]).toMatchObject({ at: expect.any(String), operation, detail: "index.lock removal intent",
      quarantine: expect.stringMatching(/^\.delegatus-index-lock-recovery-/), dev: expect.any(String), ino: expect.any(String) });
    expect(journal[1]).toMatchObject({ at: expect.any(String), operation, detail: "removed stale index.lock",
      quarantine: journal[0].quarantine, dev: journal[0].dev, ino: journal[0].ino });
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

linuxTest.each([
  ["reset", "index.lock", "unstaging controller pipeline artifacts"],
  ["reset", "worktree Git directory", "unstaging controller pipeline artifacts"],
  ["commit", "index.lock", "committing the passed stage"],
  ["switch", "index.lock", "returning to the pipeline branch"],
] as const)("git %s reports the live child holding %s and preserves the lock", async (operation, held, step) => {
  const box = await realWorktreeLane(`index-lock-held-${operation}`, stages, "remote-branch");
  let holder: Awaited<ReturnType<typeof holdOpen>> | undefined;
  try {
    const { h, worktree, git, id } = box;
    const gitDir = await git(worktree, "rev-parse", "--absolute-git-dir");
    const lock = path.join(gitDir, "index.lock");
    if (operation === "switch") await git(worktree, "switch", "-c", "fix/stage-topic");
    if (operation !== "reset") fs.writeFileSync(path.join(worktree, "stage.txt"), "stage work\n");
    let index: fs.BigIntStats | undefined;
    let calls = 0;
    const execute = h.ports.exec;
    h.ports.exec = async (command, args, cwd, env, options) => {
      if (command === "git" && cwd === worktree && args[0] === operation && ++calls === 1) {
        if (held === "worktree Git directory") fs.writeFileSync(lock, "held index\n", { flag: "wx" });
        holder = await holdOpen(held === "index.lock" ? lock : gitDir, held === "index.lock" ? "wx" : "r");
        index = fs.statSync(lock, { bigint: true });
      }
      return execute(command, args, cwd, env, options);
    };
    await tickPipelines([finishReported(h, "/codex/stage-1.jsonl", "pass", "Finished")], h.ports);
    const parked = loadPipelines().find(row => row.id === id)!;
    expect(holder).toBeDefined();
    expect(parked.state).toBe("needs_decision");
    expect(parked.stateDetail).toContain(`${step}: index.lock recovery blocked: PID ${holder!.identity.pid} holds ${held === "index.lock" ? held : `the ${held}`}`);
    expect(calls).toBe(1);
    expect(processIdentityStatus(holder!.identity)).toBe("alive");
    expect(fs.statSync(lock, { bigint: true })).toMatchObject({ ino: index!.ino, dev: index!.dev, ctimeNs: index!.ctimeNs });
    expect(fs.existsSync(path.join(pipelineArtifactsDir(id), "git-recovery.ndjson"))).toBe(false);
  } finally {
    if (holder) await stopFixtureProcess(holder.child);
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

linuxTest.each(["foreign", "replaced", "retry"] as const)("preserves a %s lock during artifact cleanup", async mode => {
  const box = await realWorktreeLane(`index-lock-${mode}`, stages);
  try {
    const { h, worktree, git, id } = box;
    const lane = loadPipelines().find(row => row.id === id)!;
    const lock = path.join(await git(worktree, "rev-parse", "--absolute-git-dir"), "index.lock");
    fs.writeFileSync(lock, "initial lock\n", { flag: "wx" });
    let resets = 0;
    const result = await commitPipelineStage(mode === "foreign" ? { ...lane, id: "another-lane" } : lane,
      "build", true, async (command, args, cwd, env, options) => {
        if (command === "git" && cwd === worktree && args[0] === "reset") {
          resets++;
          if (mode === "retry" && resets === 2) fs.writeFileSync(lock, "second lock\n", { flag: "wx" });
        }
        if (mode === "replaced" && args.includes("--git-path") && args.at(-1) === "index" && resets === 1) {
          fs.writeFileSync(`${lock}.next`, "second lock\n", { flag: "wx" });
          fs.renameSync(`${lock}.next`, lock);
        }
        return h.ports.exec(command, args, cwd, env, options);
      });
    const errors = { foreign: "worktree ownership could not be verified", replaced: "index.lock changed during recovery",
      retry: "index.lock blocked the Git retry" };
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining(errors[mode]) });
    expect(resets).toBe(mode === "retry" ? 2 : 1);
    expect(fs.readFileSync(lock, "utf8")).toBe(mode === "foreign" ? "initial lock\n" : "second lock\n");
    const journal = path.join(pipelineArtifactsDir(id), "git-recovery.ndjson");
    const entries = fs.existsSync(journal) ? fs.readFileSync(journal, "utf8").trim().split("\n").filter(Boolean) : [];
    expect(entries).toHaveLength(mode === "retry" ? 2 : 0);
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

linuxTest("does not attribute a live Git process in a nested repository to the lane lock", async () => {
  const box = await realWorktreeLane("index-lock-nested-git", stages);
  let child: ReturnType<typeof spawn> | undefined;
  try {
    const lane = loadPipelines().find(row => row.id === box.id)!;
    const gitDir = await box.git(box.worktree, "rev-parse", "--absolute-git-dir");
    const lock = path.join(gitDir, "index.lock");
    fs.writeFileSync(lock, "stale lock\n", { flag: "wx" });
    const nested = path.join(box.root, "nested-repository");
    fs.mkdirSync(nested);
    await box.git(nested, "init", "--initial-branch=main");
    fs.writeFileSync(path.join(nested, "object.txt"), "nested object\n");
    const sha = await box.git(nested, "hash-object", "-w", "object.txt");
    child = spawn("git", ["cat-file", "--batch-check"], { cwd: nested, stdio: ["pipe", "pipe", "inherit"] });
    child.stdin.write(`${sha}\n`);
    const [reply] = await once(child.stdout, "data", { signal: AbortSignal.timeout(5_000) });
    expect(reply.toString()).toContain(`${sha} blob`);
    expect(processIdentityStatus(captureProcessIdentity(child.pid!))).toBe("alive");
    expect(await recoverLaneIndexLock(lane, lock, box.h.ports.exec, "nested repository probe")).toBeNull();
    expect(fs.existsSync(lock)).toBe(false);
  } finally {
    if (child) await stopFixtureProcess(child);
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

linuxTest("initializing-checkout recovery reports and preserves a non-Git lock holder", async () => {
  const box = await realWorktreeLane("index-lock-initializing-holder", stages);
  let holder: Awaited<ReturnType<typeof holdOpen>> | undefined;
  try {
    const lane = loadPipelines().find(row => row.id === box.id)!;
    await box.git(box.repo, "worktree", "lock", "--reason", "initializing", box.worktree);
    const gitDir = await box.git(box.worktree, "rev-parse", "--absolute-git-dir");
    const lock = path.join(gitDir, "index.lock");
    holder = await holdOpen(lock, "wx");
    const original = fs.statSync(lock, { bigint: true });
    const result = await provisionPipelineWorktreeAsync(lane, realProvisionExec);
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining(`PID ${holder.identity.pid} holds index.lock`) });
    expect(processIdentityStatus(holder.identity)).toBe("alive");
    expect(fs.statSync(lock, { bigint: true })).toMatchObject({ dev: original.dev, ino: original.ino, ctimeNs: original.ctimeNs });
    expect(fs.existsSync(path.join(pipelineArtifactsDir(box.id), "git-recovery.ndjson"))).toBe(false);
  } finally {
    if (holder) await stopFixtureProcess(holder.child);
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

linuxTest("catches a descriptor opened on the lock inode at the rename boundary", async () => {
  const box = await realWorktreeLane("index-lock-boundary-holder", stages);
  let lateFd: number | undefined;
  const originalRename = fs.renameSync;
  try {
    const lane = loadPipelines().find(row => row.id === box.id)!;
    const gitDir = await box.git(box.worktree, "rev-parse", "--absolute-git-dir");
    const lock = path.join(gitDir, "index.lock");
    fs.writeFileSync(lock, "stale lock\n", { flag: "wx" });
    const original = fs.statSync(lock, { bigint: true });
    fs.renameSync = ((source: fs.PathLike, destination: fs.PathLike) => {
      const result = originalRename(source, destination);
      if (lateFd === undefined && String(source).endsWith("/index.lock")
        && String(destination).includes(".delegatus-index-lock-recovery-")) lateFd = fs.openSync(destination, "r");
      return result;
    }) as typeof fs.renameSync;
    const outcome = await recoverLaneIndexLock(lane, lock, box.h.ports.exec, "rename boundary");
    expect(lateFd).toBeDefined();
    expect(outcome).toContain(`PID ${process.pid} holds index.lock`);
    expect(fs.statSync(lock, { bigint: true })).toMatchObject({ ino: original.ino, dev: original.dev, ctimeNs: original.ctimeNs });
    expect(fs.readFileSync(lock, "utf8")).toBe("stale lock\n");
  } finally {
    fs.renameSync = originalRename;
    if (lateFd !== undefined) fs.closeSync(lateFd);
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

linuxTest("restores the original inode when lane authority is superseded at the rename boundary", async () => {
  const box = await realWorktreeLane("index-lock-superseded", stages);
  const controller = new AbortController();
  const originalRename = fs.renameSync;
  try {
    const lane = loadPipelines().find(row => row.id === box.id)!;
    const gitDir = await box.git(box.worktree, "rev-parse", "--absolute-git-dir");
    const lock = path.join(gitDir, "index.lock");
    fs.writeFileSync(lock, "stale lock\n", { flag: "wx" });
    const original = fs.statSync(lock, { bigint: true });
    const exec = Object.assign((...args: Parameters<typeof box.h.ports.exec>) => box.h.ports.exec(...args),
      { authoritySignal: () => controller.signal });
    fs.renameSync = ((source: fs.PathLike, destination: fs.PathLike) => {
      const result = originalRename(source, destination);
      if (String(source).endsWith("/index.lock") && String(destination).includes(".delegatus-index-lock-recovery-")) controller.abort();
      return result;
    }) as typeof fs.renameSync;
    const refusal = await recoverLaneIndexLock(lane, lock, exec, "superseded recovery");
    expect(refusal).toContain("recovery could not verify or record");
    expect(fs.statSync(lock, { bigint: true })).toMatchObject({ dev: original.dev, ino: original.ino, ctimeNs: original.ctimeNs });
  } finally {
    fs.renameSync = originalRename;
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

linuxTest.each(["intent", "outcome"] as const)("keeps a durable recovery journal when the %s write fails", async failurePoint => {
  const box = await realWorktreeLane(`index-lock-journal-${failurePoint}`, stages);
  const originalWrite = fs.writeFileSync;
  try {
    const lane = loadPipelines().find(row => row.id === box.id)!;
    const gitDir = await box.git(box.worktree, "rev-parse", "--absolute-git-dir");
    const lock = path.join(gitDir, "index.lock");
    fs.writeFileSync(lock, "stale lock\n", { flag: "wx" });
    const journal = path.join(pipelineArtifactsDir(box.id), "git-recovery.ndjson");
    const failingDetail = failurePoint === "intent" ? "index.lock removal intent" : "removed stale index.lock";
    fs.writeFileSync = ((file: number | fs.PathLike, data: string | NodeJS.ArrayBufferView, ...rest: unknown[]) => {
      if (typeof file === "number" && String(data).includes(failingDetail)) {
        throw Object.assign(new Error("injected journal ENOSPC"), { code: "ENOSPC" });
      }
      return (originalWrite as (...args: unknown[]) => void)(file, data, ...rest);
    }) as typeof fs.writeFileSync;
    const refusal = await recoverLaneIndexLock(lane, lock, box.h.ports.exec, "journal failure");
    expect(refusal).toContain("recovery could not verify or record");
    fs.writeFileSync = originalWrite;
    if (failurePoint === "intent") {
      expect(fs.existsSync(lock)).toBe(true);
      expect(fs.readFileSync(journal, "utf8")).toBe("");
      return;
    }
    expect(fs.existsSync(lock)).toBe(false);
    expect(fs.readFileSync(journal, "utf8")).toContain("index.lock removal intent");
    fs.writeFileSync(lock, "next stale lock\n", { flag: "wx" });
    expect(await recoverLaneIndexLock(lane, lock, box.h.ports.exec, "journal reconciliation")).toBeNull();
    expect(fs.readFileSync(journal, "utf8")).toContain("reconciled interrupted recovery; original lock removal completed");
  } finally {
    fs.writeFileSync = originalWrite;
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});
