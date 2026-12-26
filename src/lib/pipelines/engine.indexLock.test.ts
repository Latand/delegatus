import { afterEach, beforeEach } from "bun:test";
import { once } from "node:events";
import { captureProcessIdentity, processIdentityStatus } from "@/lib/processIdentity";
import { expect, test, fs, path, spawn, stopFixtureProcess, loadPipelines, realWorktreeLane, finishReported, tickPipelines } from "./engine.fixture";
import { pipelineArtifactsDir } from "./store";
import { alignPipelineSkipHead, resetPipelineStage, commitPipelineStage, provisionPipelineWorktreeAsync, realProvisionExec } from "./git";
import { recoverLaneIndexLock, withLaneIndexLockRecovery } from "./indexLock";

const linuxTest = process.platform === "linux" ? test : test.skip;
const stages = [{ id: "build", kind: "run", role: { roleId: "builder" }, prompt: "Build", next: null }];

// Model the fixture's process list so protected services on the test host
// cannot decide recovery. Descriptor, identity and cwd reads still use procfs.
const readdir = fs.promises.readdir;
const fixturePids = new Set<number>([process.pid]);
beforeEach(() => {
  fs.promises.readdir = new Proxy(readdir, {
    apply(target, receiver, args) {
      if (args[0] === "/proc" && args.length === 1) return Promise.resolve(Array.from(fixturePids, String));
      return Reflect.apply(target, receiver, args);
    },
  });
});
afterEach(() => {
  fs.promises.readdir = readdir;
  fixturePids.clear();
  fixturePids.add(process.pid);
});

async function holdOpen(file: string, flag: "wx" | "r", privateProcess = false) {
  const child = spawn(process.execPath, ["-e", `
    const fs = require("node:fs");
    const fd = fs.openSync(process.argv[1], process.argv[2]);
    if (process.argv[3] === "private") {
      const { prctl } = require("bun:ffi").dlopen("libc.so.6", {
        prctl: { args: ["i32", "i32", "i32", "i32", "i32"], returns: "i32" },
      }).symbols;
      if (prctl(4, 0, 0, 0, 0) !== 0) process.exit(1); // PR_SET_DUMPABLE
    }
    process.stdout.write(String(process.pid) + "\\n");
    process.stdin.resume();
    process.stdin.once("end", () => fs.closeSync(fd));
  `, file, flag, privateProcess ? "private" : "visible"], { stdio: ["pipe", "pipe", "inherit"] });
  try {
    const [ready] = await once(child.stdout, "data", { signal: AbortSignal.timeout(5_000) });
    const identity = captureProcessIdentity(Number(ready.toString().trim()));
    expect(identity.pid).toBe(child.pid!);
    expect(processIdentityStatus(identity)).toBe("alive");
    fixturePids.add(identity.pid);
    child.once("exit", () => fixturePids.delete(identity.pid));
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
    let abandonedLock: fs.BigIntStats | undefined;
    h.ports.exec = async (command, args, cwd, env, options) => {
      const target = command === "git" && cwd === worktree && args[0] === operation;
      if (target && !injected) {
        injected = true;
        const { child, identity } = await holdOpen(lock, "wx");
        const exited = once(child, "exit", { signal: AbortSignal.timeout(5_000) });
        try { child.stdin.end(); expect(await exited).toEqual([0, null]); }
        finally { await stopFixtureProcess(child); }
        expect(processIdentityStatus(identity)).toBe("dead");
        abandonedLock = fs.lstatSync(lock, { bigint: true });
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
    expect(abandonedLock).toBeDefined();
    const journal = fs.readFileSync(path.join(pipelineArtifactsDir(id), "git-recovery.ndjson"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(journal).toHaveLength(2);
    const quarantine = journal[0].quarantine;
    expect(quarantine).toMatch(/^\.delegatus-index-lock-recovery-/);
    expect(journal[0]).toMatchObject({ at: expect.any(String), operation, detail: "index.lock removal intent",
      dev: String(abandonedLock!.dev), ino: String(abandonedLock!.ino) });
    expect(journal[1]).toMatchObject({ at: expect.any(String), operation, detail: "removed stale index.lock",
      quarantine, dev: journal[0].dev, ino: journal[0].ino });
    expect(fs.existsSync(path.join(gitDir, quarantine))).toBe(false);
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
    if (!child.stdin || !child.stdout) throw new Error("Missing Git fixture pipes");
    child.stdin.write(`${sha}\n`);
    const [reply] = await once(child.stdout, "data", { signal: AbortSignal.timeout(5_000) });
    expect(reply.toString()).toContain(`${sha} blob`);
    expect(processIdentityStatus(captureProcessIdentity(child.pid!))).toBe("alive");
    fixturePids.add(child.pid!);
    expect(await recoverLaneIndexLock(lane, lock, box.h.ports.exec, "nested repository probe")).toBeNull();
    expect(fs.existsSync(lock)).toBe(false);
  } finally {
    if (child) await stopFixtureProcess(child);
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

linuxTest.each(["unrelated", "denied", "hidden"] as const)("checks kernel ownership when a process is %s", async visibility => {
  const box = await realWorktreeLane("index-lock-unreadable", stages);
  let holder: Awaited<ReturnType<typeof holdOpen>> | undefined;
  try {
    const lane = loadPipelines().find(row => row.id === box.id)!;
    const lock = path.join(await box.git(box.worktree, "rev-parse", "--absolute-git-dir"), "index.lock");
    fs.writeFileSync(lock, "stale lock\n", { flag: "wx" });
    const original = fs.lstatSync(lock, { bigint: true });
    holder = visibility === "unrelated" ? await holdOpen(path.join(box.root, "unrelated"), "wx", true) : await holdOpen(lock, "r", true);
    const pid = holder.identity.pid;
    if (visibility === "hidden") fixturePids.delete(pid);
    const refusal = await recoverLaneIndexLock(lane, lock, box.h.ports.exec, "unreadable process");
    if (visibility === "unrelated") {
      expect(refusal).toBeNull();
      expect(fs.existsSync(lock)).toBe(false);
      return;
    }
    if (visibility === "hidden") expect(refusal).toContain("another scope or container");
    else expect(refusal).toContain(`PID ${pid}`);
    expect(fs.readFileSync(lock, "utf8")).toBe("stale lock\n");
    expect(fs.lstatSync(lock, { bigint: true })).toMatchObject({ dev: original.dev, ino: original.ino, ctimeNs: original.ctimeNs });
  } finally {
    if (holder) await stopFixtureProcess(holder.child);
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
    const result = await provisionPipelineWorktreeAsync(lane, realProvisionExec, undefined, undefined, {
      commonDir: await box.git(box.repo, "rev-parse", "--path-format=absolute", "--git-common-dir"),
      addAdmitted: true, checkpointAlternative: async () => {}, prepareInterruptedIndexRepair: async () => {}, verify: async () => {},
    });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining(`PID ${holder.identity.pid} holds index.lock`) });
    expect(processIdentityStatus(holder.identity)).toBe("alive");
    expect(fs.statSync(lock, { bigint: true })).toMatchObject({ dev: original.dev, ino: original.ino, ctimeNs: original.ctimeNs });
    expect(fs.existsSync(path.join(pipelineArtifactsDir(box.id), "git-recovery.ndjson"))).toBe(false);
  } finally {
    if (holder) await stopFixtureProcess(holder.child);
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

linuxTest.each(["index.lock", "the worktree Git directory"] as const)("catches a same-process descriptor holding %s at the rename boundary", async held => {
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
        && String(destination).includes(".delegatus-index-lock-recovery-")) {
        lateFd = fs.openSync(held === "index.lock" ? destination : gitDir, "r");
      }
      return result;
    }) as typeof fs.renameSync;
    const outcome = await recoverLaneIndexLock(lane, lock, box.h.ports.exec, "rename boundary");
    expect(lateFd).toBeDefined();
    expect(outcome).toContain(`PID ${process.pid} holds ${held}`);
    expect(fs.statSync(lock, { bigint: true })).toMatchObject({ ino: original.ino, dev: original.dev });
    expect(fs.readFileSync(lock, "utf8")).toBe("stale lock\n");
  } finally {
    fs.renameSync = originalRename;
    if (lateFd !== undefined) fs.closeSync(lateFd);
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

// Run `action` once at the moment recovery takes a name away: an unlink of it
// or a rename of it to one of recovery's private names.
function onRemoval(name: (file: string) => boolean, aside: string, when: "before" | "after", action: () => void) {
  const unlink = fs.unlinkSync;
  const rename = fs.renameSync;
  let fired = false;
  const fire = (file: fs.PathLike, moved?: fs.PathLike) => {
    if (fired || !name(path.basename(String(file))) || (moved !== undefined && !String(moved).includes(aside))) return false;
    fired = true;
    return true;
  };
  fs.unlinkSync = (file => {
    const hit = fire(file);
    if (hit && when === "before") action();
    unlink(file);
    if (hit && when === "after") action();
  }) as typeof fs.unlinkSync;
  fs.renameSync = ((file: fs.PathLike, moved: fs.PathLike) => {
    const hit = fire(file, moved);
    if (hit && when === "before") action();
    rename(file, moved);
    if (hit && when === "after") action();
  }) as typeof fs.renameSync;
  return () => { fs.unlinkSync = unlink; fs.renameSync = rename; return fired; };
}

linuxTest.each(["live writer", "closed writer", "cancelled scan", "claim during restore", "claim at fence release",
  "quarantine replacement", "replacement at removal", "metadata change"] as const)(
  "refuses to retry Git after a second-scan conflict (%s)", async conflict => {
    const box = await realWorktreeLane("index-lock-second-scan", stages);
    const list = fs.promises.readdir;
    const unlink = fs.unlinkSync;
    const rename = fs.renameSync;
    let restore: (() => boolean) | undefined;
    let writer: number | undefined;
    try {
      const lane = loadPipelines().find(row => row.id === box.id)!;
      const gitDir = await box.git(box.worktree, "rev-parse", "--absolute-git-dir");
      const lock = path.join(gitDir, "index.lock");
      const journal = path.join(pipelineArtifactsDir(box.id), "git-recovery.ndjson");
      fs.writeFileSync(lock, "original lock\n", { flag: "wx" });
      const original = fs.lstatSync(lock, { bigint: true });
      const next = path.join(gitDir, "index.lock.next");
      fs.writeFileSync(next, "writer lock\n", { flag: "wx" });
      const replacement = fs.lstatSync(next, { bigint: true });
      expect(replacement.ino).not.toBe(original.ino);
      const controller = new AbortController();
      const aside = path.join(gitDir, "index.lock.aside");
      let scans = 0;
      fs.promises.readdir = new Proxy(list, {
        apply(target, receiver, args) {
          if (args[0] === "/proc" && ++scans === 2) {
            const quarantine = path.join(gitDir, JSON.parse(fs.readFileSync(journal, "utf8")).quarantine);
            if (conflict === "quarantine replacement") {
              fs.renameSync(quarantine, aside);
              fs.renameSync(next, quarantine);
            } else if (conflict === "metadata change") {
              fs.utimesSync(quarantine, 1, 1);
            } else if (conflict === "claim during restore" || conflict === "claim at fence release") {
              // A rename-over writer arrives just after, or just before, the fence leaves index.lock.
              restore = onRemoval(file => file === "index.lock", "-fence-",
                conflict === "claim during restore" ? "after" : "before", () => rename(next, lock));
              controller.abort();
            } else if (conflict === "replacement at removal") {
              // The quarantine passes its post-scan check, then is swapped as it is removed.
              const name = path.basename(quarantine);
              restore = onRemoval(file => file === name, "-discard-", "before", () => {
                rename(quarantine, aside);
                rename(next, quarantine);
              });
            } else {
              if (conflict === "live writer") writer = fs.openSync(next, "r+");
              fs.renameSync(next, lock);
              if (conflict === "cancelled scan") controller.abort();
            }
          }
          return Reflect.apply(target, receiver, args);
        },
      });
      const exits: Array<number | null> = [];
      const recover = withLaneIndexLockRecovery(lane, async (command, args, cwd, env, options) => {
        const result = await box.h.ports.exec(command, args, cwd, env, options);
        if (command === "git" && args[0] === "reset") exits.push(result.code);
        return result;
      });
      const result = await recover("git", ["reset", "--quiet", "HEAD", "--", "stage.txt"], box.worktree,
        undefined, { signal: controller.signal });
      expect(scans).toBe(2);
      if (restore) expect(restore()).toBe(true);
      expect(exits).toEqual([128]);
      expect(result.code).toBe(128);
      if (conflict === "live writer") expect(result.stderr).toContain(`PID ${process.pid} holds the worktree Git directory`);
      if (conflict === "closed writer") {
        const replay = await recoverLaneIndexLock(lane, lock, box.h.ports.exec, "journal replay");
        expect(replay).toContain("preserve both paths");
      }
      const rows = fs.readFileSync(journal, "utf8").trim().split("\n").map(line => JSON.parse(line));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ detail: "index.lock removal intent", dev: String(original.dev), ino: String(original.ino) });
      expect(result.stderr).toContain(`unresolved quarantine ${rows[0].quarantine}`);
      const quarantine = path.join(gitDir, rows[0].quarantine);
      const swapped = conflict === "quarantine replacement" || conflict === "replacement at removal";
      const preserved = swapped ? aside : quarantine;
      expect(fs.lstatSync(preserved, { bigint: true })).toMatchObject({ dev: original.dev, ino: original.ino });
      expect(fs.readFileSync(preserved, "utf8")).toBe("original lock\n");
      if (conflict === "metadata change") {
        expect(fs.lstatSync(quarantine).mtimeMs).toBe(1000);
      } else {
        const claimed = swapped ? quarantine : lock;
        expect(fs.lstatSync(claimed, { bigint: true })).toMatchObject({ dev: replacement.dev, ino: replacement.ino });
        expect(fs.readFileSync(claimed, "utf8")).toBe("writer lock\n");
      }
    } finally {
      fs.promises.readdir = list;
      fs.unlinkSync = unlink;
      fs.renameSync = rename;
      if (writer !== undefined) fs.closeSync(writer);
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
    const refusal = await recoverLaneIndexLock(lane, lock, withLaneIndexLockRecovery(lane, exec), "superseded recovery");
    expect(controller.signal.aborted).toBe(true);
    expect(refusal).toContain("recovery could not verify or record");
    expect(fs.statSync(lock, { bigint: true })).toMatchObject({ dev: original.dev, ino: original.ino });
    expect(fs.readFileSync(lock, "utf8")).toBe("stale lock\n");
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
    // Allocate the replacement while the original still owns its inode.
    const nextLock = path.join(gitDir, "index.lock.next");
    if (failurePoint === "outcome") fs.writeFileSync(nextLock, "next stale lock\n", { flag: "wx" });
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
    fs.renameSync(nextLock, lock);
    expect(await recoverLaneIndexLock(lane, lock, box.h.ports.exec, "journal reconciliation")).toBeNull();
    expect(fs.readFileSync(journal, "utf8")).toContain("reconciled interrupted recovery; original lock removal completed");
  } finally {
    fs.writeFileSync = originalWrite;
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

linuxTest("restores a competing lock taken at the initial quarantine rename", async () => {
  const box = await realWorktreeLane("index-lock-move", stages);
  const rename = fs.renameSync;
  try {
    const lane = loadPipelines().find(row => row.id === box.id)!;
    const lock = path.join(await box.git(box.worktree, "rev-parse", "--absolute-git-dir"), "index.lock");
    fs.writeFileSync(lock, "original", { flag: "wx" });
    fs.writeFileSync(lock + ".next", "competing claim", { flag: "wx" });
    const next = fs.statSync(lock + ".next", { bigint: true });
    fs.renameSync = ((from, to) => {
      if (String(from).endsWith("/index.lock") && String(to).includes("-recovery-")) rename(lock + ".next", lock);
      rename(from, to);
    }) as typeof fs.renameSync;
    const run = withLaneIndexLockRecovery(lane, box.h.ports.exec);
    const result = await run("git", ["reset", "--quiet", "HEAD", "--", "stage.txt"], box.worktree);
    expect(result.stderr).toContain("competing claim was restored");
    expect(fs.statSync(lock, { bigint: true }).ino).toBe(next.ino);
    expect(fs.readFileSync(lock, "utf8")).toBe("competing claim");
  } finally {
    fs.renameSync = rename;
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

linuxTest("only a refused lane index writer starts a holder scan", async () => {
  const box = await realWorktreeLane("index-lock-scan", stages);
  const list = fs.promises.readdir;
  try {
    const lane = loadPipelines().find(row => row.id === box.id)!;
    const lock = path.join(await box.git(box.worktree, "rev-parse", "--absolute-git-dir"), "index.lock");
    let scans = 0;
    fs.promises.readdir = new Proxy(list, {
      apply(target, receiver, args) {
        if (args[0] === "/proc") scans++;
        return Reflect.apply(target, receiver, args);
      },
    });
    const run = withLaneIndexLockRecovery(lane, box.h.ports.exec);
    expect((await run("git", ["write-tree"], box.worktree)).code).toBe(0);
    expect((await run("git", ["add", "--", "missing.txt"], box.worktree)).code).not.toBe(0);
    fs.writeFileSync(lock, "leftover", { flag: "wx" });
    const fake = withLaneIndexLockRecovery(lane, () => ({ code: 128, stdout: "",
      stderr: `fatal: Unable to create '${lock}': File exists.\n` }));
    await fake("git", ["status"], box.worktree);
    await fake("git", ["reset"], box.repo);
    await fake("git", ["add"], box.worktree, { GIT_INDEX_FILE: lock + ".private" });
    expect(scans).toBe(0);
    expect((await run("git", ["write-tree"], box.worktree)).code).toBe(0);
    expect(scans).toBe(2);
    expect(fs.existsSync(lock)).toBe(false);
  } finally {
    fs.promises.readdir = list;
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

linuxTest.each(["skip", "discard"] as const)("recovers a stale index on %s and keeps the selected head", async mode => {
  const box = await realWorktreeLane("index-lock-align", stages);
  try {
    const lane = loadPipelines().find(row => row.id === box.id)!;
    fs.writeFileSync(path.join(box.repo, "extra"), "selected\n");
    await box.git(box.repo, "add", "extra");
    await box.git(box.repo, "commit", "-m", "Selected head");
    const head = await box.git(box.repo, "rev-parse", "HEAD");
    const lock = path.join(await box.git(box.worktree, "rev-parse", "--absolute-git-dir"), "index.lock");
    fs.writeFileSync(lock, "leftover", { flag: "wx" });
    const result = mode === "skip" ? await alignPipelineSkipHead(lane, head, box.h.ports.exec)
      : await resetPipelineStage(lane, box.h.ports.exec);
    expect(result).toMatchObject({ ok: true, sha: mode === "skip" ? head : box.base });
    expect(fs.existsSync(lock)).toBe(false);
    expect(fs.existsSync(path.join(box.worktree, "extra"))).toBe(mode === "skip");
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});
