import { afterEach, beforeEach } from "bun:test";
import { composeStructuredFirstMessage } from "@/lib/runtime/structuredFirstMessage";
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
const readlink = fs.readlinkSync;
let privatePids = false;
const fixturePids = new Set<number>([process.pid]);
beforeEach(() => {
  // The runner itself can have a private PID namespace. Model the controller's
  // namespace view explicitly while reading real Git process data in the child.
  fs.readlinkSync = new Proxy(readlink, {
    apply(target, receiver, args) {
      if (args[0] === "/proc/self/ns/pid") return privatePids ? "pid:[1]" : "pid:[4026531836]";
      return Reflect.apply(target, receiver, args);
    },
  });
  fs.promises.readdir = new Proxy(readdir, {
    apply(target, receiver, args) {
      if (args[0] === "/proc" && args.length === 1) return Promise.resolve(Array.from(fixturePids, String));
      return Reflect.apply(target, receiver, args);
    },
  });
});
afterEach(() => {
  fs.readlinkSync = readlink;
  privatePids = false;
  fs.promises.readdir = readdir;
  fixturePids.clear();
  fixturePids.add(process.pid);
});

/** Show the holder probe one process in another mount namespace. The probe
    scans the host's real process list, so every other Git writer on it has
    to keep the namespace it really has. */
async function withForeignMount<T>(root: string, pid: number, run: () => T | Promise<T>): Promise<T> {
  const bun = process.execPath;
  const shim = path.join(root, "foreign-mount.cjs");
  const probe = path.join(root, "foreign-mount-bun");
  fs.writeFileSync(shim, `
    const fs = require("node:fs"), readlink = fs.readlinkSync;
    fs.readlinkSync = (file, ...rest) => file === "/proc/${pid}/ns/mnt" ? "mnt:[1]" : readlink(file, ...rest);
  `);
  fs.writeFileSync(probe, `#!/bin/sh\nexec '${bun}' --preload '${shim}' "$@"\n`, { mode: 0o755 });
  process.execPath = probe;
  try { return await run(); }
  finally { process.execPath = bun; }
}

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
  ["locate", "index.lock", "committing the passed stage"],
  ["add", "index.lock", "staging the passed stage"],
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
      const target = operation === "locate" ? args.join(" ") === "rev-parse --path-format=absolute --git-path index" : args[0] === operation;
      if (command === "git" && cwd === worktree && target && ++calls === 1) {
        if (held === "worktree Git directory") fs.writeFileSync(lock, "held index\n", { flag: "wx" });
        holder = await holdOpen(held === "index.lock" ? lock : gitDir, held === "index.lock" ? "wx" : "r");
        index = fs.statSync(lock, { bigint: true });
      }
      return execute(command, args, cwd, env, options);
    };
    await tickPipelines([finishReported(h, "/codex/stage-1.jsonl", "pass", "Finished")], h.ports);
    const parked = loadPipelines().find(row => row.id === id)!;
    expect(holder).toBeDefined();
    expect(parked.state, parked.stateDetail ?? undefined).toBe("running");
    expect(parked.stateDetail).toContain(`${step}: index.lock recovery blocked: PID ${holder!.identity.pid} holds ${held === "index.lock" ? held : `the ${held}`}`);
    expect(calls).toBe(1);
    expect(processIdentityStatus(holder!.identity)).toBe("alive");
    expect(fs.statSync(lock, { bigint: true })).toMatchObject({ ino: index!.ino, dev: index!.dev, ctimeNs: index!.ctimeNs });
    expect(fs.existsSync(path.join(pipelineArtifactsDir(id), "git-recovery.ndjson"))).toBe(false);
    await stopFixtureProcess(holder!.child);
    fixturePids.delete(holder!.identity.pid);
    holder = undefined;
    fs.unlinkSync(lock);
    for (let i = 0; i < 3; i++) await tickPipelines([], h.ports);
    const settled = loadPipelines().find(row => row.id === id)!;
    expect(settled.state, settled.stateDetail ?? undefined).toBe("completed");
    expect(h.spawnInputs).toHaveLength(1);
    expect(settled.stateDetail ?? "").not.toContain("index.lock");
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

linuxTest.each(["options", "mount", "unreadable", "omitted"] as const)(
  "a live commit with a closed lock descriptor finishes unharmed (%s)", async mode => {
    const box = await realWorktreeLane("index-lock-hook", stages);
    const { worktree, root, h, git } = box;
    const go = path.join(root, "go");
    let child: ReturnType<typeof spawn> | undefined;
    let done: Promise<unknown[]> | undefined;
    let unrelated: ReturnType<typeof spawn> | undefined;
    try {
      const lane = loadPipelines().find(row => row.id === box.id)!;
      const gitDir = await git(worktree, "rev-parse", "--absolute-git-dir");
      const lock = path.join(gitDir, "index.lock");
      const hooks = path.join(root, "hooks");
      fs.mkdirSync(hooks);
      fs.writeFileSync(path.join(hooks, "pre-commit"), '#!/bin/sh\necho ready >&2\nwhile [ ! -e "$RELEASE" ]; do sleep 0.02; done\n', { mode: 0o755 });
      fs.appendFileSync(path.join(worktree, ".gitignore"), "extra.tmp\n");
      const env = { ...process.env, RELEASE: go, GIT_AUTHOR_DATE: h.ports.now(), GIT_COMMITTER_DATE: h.ports.now() };
      if (mode === "unreadable") {
        const library = path.join(root, "private.so");
        const built = Bun.spawnSync(["cc", "-shared", "-fPIC", "-x", "c", "-", "-o", library], {
          stdin: Buffer.from("#include <sys/prctl.h>\n__attribute__((constructor)) static void hide(void){ prctl(PR_SET_DUMPABLE,0,0,0,0); }\n"),
        });
        expect(built.exitCode, built.stderr.toString()).toBe(0);
        Object.assign(env, { LD_PRELOAD: library });
      }
      if (mode === "mount") {
        // A host can run other Git writers. An earlier PID is scanned first.
        const other = path.join(root, "unrelated-repository");
        fs.mkdirSync(other);
        await git(other, "init", "--initial-branch=main");
        unrelated = spawn("git", ["-c", "core.hooksPath=" + hooks, "-c", "user.name=Fixture", "-c", "user.email=noreply@example.invalid",
          "commit", "--allow-empty", "-m", "Unrelated writer"], { cwd: other, env, stdio: ["ignore", "ignore", "pipe"] });
        const [waiting] = await once(unrelated.stderr!, "data", { signal: AbortSignal.timeout(5_000) });
        expect(waiting.toString()).toContain("ready");
      }
      const options = mode === "options" ? ["--git-dir", gitDir, "--work-tree", "."] : [];
      child = spawn("git", ["-c", "core.hooksPath=" + hooks, ...options, "commit", "-am", "Live writer"],
        { cwd: worktree, env, stdio: ["ignore", "ignore", "pipe"] });
      done = once(child, "close", { signal: AbortSignal.timeout(15_000) });
      const [ready] = await once(child.stderr!, "data", { signal: AbortSignal.timeout(5_000) });
      expect(ready.toString()).toContain("ready");
      const stat = fs.statSync(lock, { bigint: true });
      const bytes = fs.readFileSync(lock);
      if (mode !== "omitted") fixturePids.add(child.pid!);
      const recover = () => withLaneIndexLockRecovery(lane, h.ports.exec)("git", ["add", "-u"], worktree);
      const result = mode === "mount" ? await withForeignMount(root, child.pid!, recover) : await recover();
      if (unrelated) expect(processIdentityStatus(captureProcessIdentity(unrelated.pid!))).toBe("alive");
      expect(result.code).toBe(128);
      expect(result.stderr).toContain("index.lock recovery blocked:");
      expect(result.stderr).toContain("PID " + child.pid);
      if (mode === "mount") expect(result.stderr).toContain("mount namespace");
      if (mode === "unreadable") expect(result.stderr).toContain("unreadable");
      expect(fs.statSync(lock, { bigint: true })).toMatchObject({ dev: stat.dev, ino: stat.ino, ctimeNs: stat.ctimeNs });
      expect(fs.readFileSync(lock)).toEqual(bytes);
      fs.writeFileSync(go, "");
      expect(await done).toEqual([0, null]);
      expect(await git(worktree, "show", "HEAD:.gitignore")).toContain("extra.tmp");
      expect(fs.existsSync(lock)).toBe(false);
    } finally {
      fs.writeFileSync(go, "");
      if (child) await done?.catch(() => stopFixtureProcess(child!));
      if (unrelated) await stopFixtureProcess(unrelated);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

linuxTest("a private PID view cannot establish abandonment from a lease", async () => {
  const box = await realWorktreeLane("index-lock-private", stages);
  try {
    const lane = loadPipelines().find(row => row.id === box.id)!;
    const lock = path.join(await box.git(box.worktree, "rev-parse", "--absolute-git-dir"), "index.lock");
    fs.writeFileSync(lock, "unknown writer");
    privatePids = true;
    const result = await withLaneIndexLockRecovery(lane, box.h.ports.exec)("git", ["add", "-u"], box.worktree);
    expect(result.stderr).toContain("incomplete PID view");
    expect(fs.readFileSync(lock, "utf8")).toBe("unknown writer");
  } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
});

linuxTest.each(["stale", "held", "foreign"] as const)("structured launch protects a registered lane's artifacts (%s)", async mode => {
  const box = await realWorktreeLane("index-lock-launch", stages);
  let holder: number | undefined;
  try {
    const { worktree, git } = box;
    const admin = await git(worktree, "rev-parse", "--absolute-git-dir");
    const lock = path.join(admin, "index.lock");
    const name = ".artifacts/pipeline-stage-inputs/.gitignore";
    fs.mkdirSync(path.dirname(path.join(worktree, name)), { recursive: true });
    fs.writeFileSync(path.join(worktree, name), "*\n");
    await git(worktree, "add", "-f", name);
    await git(worktree, "commit", "-m", "Track controller ignore");
    if (mode === "foreign") fs.unlinkSync(path.join(admin, "delegatus-provenance.json"));
    fs.writeFileSync(lock, "preserve");
    if (mode === "held") holder = fs.openSync(lock, "r");
    const launch = composeStructuredFirstMessage("Build", worktree);
    if (mode === "stale") {
      expect(await launch).toBe("Build");
      expect(fs.existsSync(lock)).toBe(false);
    } else {
      await expect(launch).rejects.toThrow(mode === "held" ? "holds index.lock" : "index.lock");
      expect(fs.readFileSync(lock, "utf8")).toBe("preserve");
    }
  } finally {
    if (holder !== undefined) fs.closeSync(holder);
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

linuxTest.each(["live writer", "closed writer", "cancelled scan", "claim after fence release", "claim at fence release",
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
            } else if (conflict === "claim after fence release" || conflict === "claim at fence release") {
              // A rename-over writer arrives just after, or just before, the fence leaves index.lock.
              restore = onRemoval(file => file === "index.lock", "-fence-",
                conflict === "claim after fence release" ? "after" : "before", () => rename(next, lock));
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
      if (conflict === "claim after fence release" || conflict === "claim at fence release") {
        expect(fs.lstatSync(lock, { bigint: true }).ino).toBe(replacement.ino);
        expect(fs.readFileSync(lock, "utf8")).toBe("writer lock\n");
        return;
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
    expect(refusal).toContain("second holder scan could not complete");
    expect(fs.statSync(lock, { bigint: true })).toMatchObject({ dev: original.dev, ino: original.ino });
    expect(fs.readFileSync(lock, "utf8")).toBe("stale lock\n");
  } finally {
    fs.renameSync = originalRename;
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

linuxTest.each(["rename", "fence", "scan", "discard", "release", "competitor"] as const)(
  "a new controller reconciles real SIGKILL during recovery (%s)", async point => {
    const box = await realWorktreeLane("index-lock-crash", stages);
    try {
      const { id, worktree, git, repo } = box;
      const lane = { id, worktreeDir: worktree, repoDir: repo };
      const admin = await git(worktree, "rev-parse", "--absolute-git-dir");
      const lock = path.join(admin, "index.lock");
      fs.writeFileSync(lock, "abandoned", { flag: "wx" });
      const child = spawn(process.execPath, ["-e", `
        import fs from "node:fs";
        import { withLaneIndexLockRecovery } from "./src/lib/pipelines/indexLock";
        import { realExec } from "./src/lib/workflows/provision";
        const [point, input] = process.argv.slice(1);
        const lane = JSON.parse(input);
        const die = () => process.kill(process.pid, "SIGKILL");
        const { renameSync, linkSync, readlinkSync } = fs;
        fs.readlinkSync = (file, ...args) => file === "/proc/self/ns/pid" ? "pid:[4026531836]" : readlinkSync(file, ...args);
        let scans = 0;
        const list = fs.promises.readdir;
        fs.promises.readdir = async (dir, ...args) => {
          if (dir !== "/proc") return list(dir, ...args);
          if (++scans === 2 && point === "scan") die();
          return [String(process.pid)];
        };
        fs.renameSync = (from, to) => {
          renameSync(from, to);
          if ((point === "rename" || point === "competitor") && to.includes("-recovery-")) die();
          if (point === "discard" && to.includes("-discard-")) die();
          if (point === "release" && to.includes("-fence-")) die();
        };
        fs.linkSync = (from, to) => {
          linkSync(from, to);
          if (point === "fence" && to.endsWith("/index.lock")) die();
        };
        const run = withLaneIndexLockRecovery(lane, realExec);
        console.error(await run("git", ["reset", "--quiet", "HEAD", "--", "stage.txt"], lane.worktreeDir));
      `, point, JSON.stringify(lane)], { stdio: ["ignore", "ignore", "inherit"] });
      try {
        expect(await once(child, "close", { signal: AbortSignal.timeout(15_000) })).toEqual([null, "SIGKILL"]);
      } finally { await stopFixtureProcess(child); }
      const run = withLaneIndexLockRecovery(lane, box.h.ports.exec);
      const reset = () => run("git", ["reset", "--quiet", "HEAD", "--", "stage.txt"], worktree);
      if (point === "competitor") {
        fs.writeFileSync(lock, "other Git", { flag: "wx" });
        const before = fs.statSync(lock, { bigint: true });
        expect((await reset()).stderr).toContain("preserve both paths");
        expect(fs.readFileSync(lock, "utf8")).toBe("other Git");
        expect(fs.statSync(lock, { bigint: true }).ino).toBe(before.ino);
        fs.unlinkSync(lock);
      }
      const result = await reset();
      expect(result.code, result.stderr).toBe(0);
      expect(fs.readdirSync(admin).filter(file => file === "index.lock" || file.startsWith(".delegatus-index-lock-"))).toEqual([]);
      fs.writeFileSync(lock, "later", { flag: "wx" });
      expect((await reset()).code).toBe(0);
      expect(fs.existsSync(lock)).toBe(false);
    } finally { fs.rmSync(box.root, { recursive: true, force: true }); }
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
    const locales: Array<string | undefined> = [];
    const localized = withLaneIndexLockRecovery(lane, (command, args, cwd, env, options) => {
      if (args[0] === "write-tree") locales.push(env?.LC_ALL);
      return box.h.ports.exec(command, args, cwd, env, options);
    });
    expect((await localized("git", ["write-tree"], box.worktree, { LC_ALL: "uk_UA.UTF-8" })).code).toBe(0);
    expect(locales).toEqual(["C", "C"]);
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
