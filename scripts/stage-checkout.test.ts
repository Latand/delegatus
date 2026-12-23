import { afterEach, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";
import { heldCheckoutRepositories, releaseStageCheckouts } from "../src/lib/checkouts/stageCheckouts";
import { acquireCheckout, acquireJobSource, LEASE_MS, releaseCheckouts, releaseHolder, UNRECORDED_MS } from "./stage-checkout";

const script = path.join(import.meta.dir, "stage-checkout.ts");
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "stage-checkout-"))); roots.push(root);
  const repo = path.join(root, "repo"); fs.mkdirSync(repo);
  const git = (cwd: string, ...args: string[]) => {
    const result = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=Fixture", "-c", "user.email=noreply@fixture.invalid", ...args], { cwd, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout.trim();
  };
  git(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, ".gitignore"), "/node_modules\n*.cache\n");
  fs.writeFileSync(path.join(repo, "bun.lock"), "lock one\n");
  fs.writeFileSync(path.join(repo, "a.txt"), "base\n");
  git(repo, "add", "-A"); git(repo, "commit", "-qm", "base");
  const base = git(repo, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(repo, "a.txt"), "head\n"); git(repo, "commit", "-qam", "head");
  fs.mkdirSync(path.join(repo, "node_modules/dep"), { recursive: true });
  fs.writeFileSync(path.join(repo, "node_modules/dep/index.js"), "installed");
  /** A stage: its own linked worktree and scratch root, as the controller makes them. */
  const stage = (name: string) => {
    const scratch = path.join(root, `llv-stage-${name}`), cwd = path.join(root, `lane-${name}`);
    fs.mkdirSync(path.join(scratch, "tmp"), { recursive: true });
    git(repo, "worktree", "add", "-q", "--detach", cwd, "HEAD");
    fs.symlinkSync(path.join(repo, "node_modules"), path.join(cwd, "node_modules"));
    return { scratch, cwd, env: { ...process.env, LLV_ATTEMPT_TIMING_ROOT: undefined, TMPDIR: path.join(scratch, "tmp") } as unknown as NodeJS.ProcessEnv };
  };
  const container = path.join(repo, ".git/delegatus-checkouts");
  return { root, repo, base, git, stage, container,
    lent: () => fs.readdirSync(container).filter(name => !name.startsWith("leases.sqlite")).sort(),
    registered: () => git(repo, "worktree", "list", "--porcelain").split("\n").filter(line => line.startsWith(`worktree ${container}`)).length };
}

test("two stages share one clean checkout, and the last release removes it but not the linked dependencies", () => {
  const f = fixture(), one = f.stage("aaaaaa"), two = f.stage("bbbbbb");
  const first = acquireCheckout({ cwd: one.cwd, commit: f.base, env: one.env }).path;
  expect(acquireCheckout({ cwd: two.cwd, commit: f.base.slice(0, 10), env: two.env }).path).toBe(first);
  expect(acquireCheckout({ cwd: one.cwd, commit: "HEAD~1", env: one.env }).path).toBe(first);
  expect(fs.readFileSync(path.join(first, "a.txt"), "utf8")).toBe("base\n");
  expect(fs.readFileSync(path.join(first, "node_modules/dep/index.js"), "utf8")).toBe("installed");
  // Locked for as long as it is lent, which is what keeps a worktree sweep away.
  expect(f.git(f.repo, "worktree", "list", "--porcelain")).toContain("locked lent by stage-checkout");
  expect(f.git(f.repo, "status", "--porcelain")).toBe("");
  releaseCheckouts({ cwd: one.cwd, env: one.env });
  expect(f.lent()).toHaveLength(1);
  releaseCheckouts({ cwd: two.cwd, path: first, env: two.env });
  expect(f.lent()).toEqual([]);
  expect(f.registered()).toBe(0);
  expect(fs.readFileSync(path.join(f.repo, "node_modules/dep/index.js"), "utf8")).toBe("installed");
});

test("a private checkout is never shared and goes with its edits; an unknown commit lends nothing", () => {
  const f = fixture(), one = f.stage("aaaaaa"), two = f.stage("bbbbbb");
  const mine = acquireCheckout({ cwd: one.cwd, commit: f.base, edit: true, env: one.env }).path;
  const theirs = acquireCheckout({ cwd: two.cwd, commit: f.base, edit: true, env: two.env }).path;
  expect(mine).not.toBe(theirs);
  fs.writeFileSync(path.join(mine, "a.txt"), "edited\n");
  releaseCheckouts({ cwd: one.cwd, env: one.env });
  expect(fs.existsSync(mine)).toBe(false);
  expect(fs.existsSync(theirs)).toBe(true);
  expect(() => acquireCheckout({ cwd: one.cwd, commit: "f".repeat(40), env: one.env })).toThrow();
  expect(f.lent()).toHaveLength(1);
});

test("a written-in shared checkout is put back for its only holder and never handed to a second one", () => {
  const f = fixture(), one = f.stage("aaaaaa"), two = f.stage("bbbbbb");
  const first = acquireCheckout({ cwd: one.cwd, commit: f.base, env: one.env }).path;
  const dirty = () => { fs.writeFileSync(path.join(first, "a.txt"), "spoiled\n"); fs.writeFileSync(path.join(first, "left.txt"), ""); };
  dirty();
  const other = acquireCheckout({ cwd: two.cwd, commit: f.base, env: two.env }).path;
  expect(other).not.toBe(first);
  // The holder's files are left alone while it works.
  expect(fs.readFileSync(path.join(first, "a.txt"), "utf8")).toBe("spoiled\n");
  releaseCheckouts({ cwd: two.cwd, env: two.env });
  expect(acquireCheckout({ cwd: one.cwd, commit: f.base, env: one.env }).path).toBe(first);
  expect(f.git(first, "status", "--porcelain")).toBe("");
  expect(f.lent()).toHaveLength(1);
});

test("a stage that may not write the Git directory is told what to do instead", () => {
  const f = fixture(), one = f.stage("aaaaaa"), common = path.join(f.repo, ".git");
  if (process.getuid?.() === 0) return;
  fs.chmodSync(common, 0o500);
  try {
    const result = spawnSync(process.execPath, [script, f.base], { cwd: one.cwd, env: one.env, encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("EACCES");
  } finally { fs.chmodSync(common, 0o700); }
});

/** A dg-run that reports its source and waits for the test, as a queued job does. */
function fakeDgRun(f: ReturnType<typeof fixture>, body = "") {
  const bin = path.join(f.root, "bin"), calls = path.join(f.root, "calls"), go = path.join(f.root, "go");
  fs.mkdirSync(bin); fs.mkdirSync(calls);
  const program = path.join(bin, "dg-run");
  fs.writeFileSync(program, `#!/usr/bin/env bash
trap 'echo stopped > "${calls}/$$.end"; exit 130' INT
${body}
pwd > "${calls}/$$.tmp"; mv "${calls}/$$.tmp" "${calls}/$$"
until [ -e "${go}" ]; do sleep 0.02; done
cat a.txt; exit 7
`, { mode: 0o755 });
  const started = () => fs.readdirSync(calls).filter(name => /^\d+$/.test(name)).map(name => fs.readFileSync(path.join(calls, name), "utf8").trim());
  const until = async (done: () => boolean) => { for (const end = Date.now() + 20_000; !done();) { expect(Date.now()).toBeLessThan(end); await Bun.sleep(20); } };
  const job = (stage: { cwd: string; env: NodeJS.ProcessEnv }, ...args: string[]) => {
    const child = spawn(process.execPath, [script, "--job", ...args, "--", program, "-p", "name", "--", "true"], { cwd: stage.cwd, env: stage.env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = ""; child.stdout.on("data", chunk => { out += chunk; }); child.stderr.on("data", chunk => { err += chunk; });
    return { child, ended: new Promise<{ code: number | null; out: string; err: string }>(resolve => child.once("close", code => resolve({ code, out, err }))) };
  };
  return { calls, program, started, until, job, finish: () => fs.writeFileSync(go, "") };
}

test("jobs on the same content share one frozen source, which later edits never reach and the last job removes", async () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.repo, "large.txt"), "x".repeat(1024 * 1024)); f.git(f.repo, "add", "-A"); f.git(f.repo, "commit", "-qm", "large");
  const one = f.stage("aaaaaa"), two = f.stage("bbbbbb"), run = fakeDgRun(f);
  for (const stage of [one, two]) { fs.writeFileSync(path.join(stage.cwd, "a.txt"), "edited\n"); fs.writeFileSync(path.join(stage.cwd, "new.txt"), "untracked\n"); fs.rmSync(path.join(stage.cwd, ".gitignore")); fs.writeFileSync(path.join(stage.cwd, ".gitignore"), "/node_modules\n"); }
  const before = f.git(one.cwd, "status", "--porcelain");
  const jobs = [run.job(one), run.job(one), run.job(two)];
  await run.until(() => run.started().length === 3);
  const [source, ...others] = run.started();
  expect(others).toEqual([source!, source!]);
  // The unchanged file is the shared checkout's own; only the differences are new.
  expect(fs.statSync(path.join(source!, "large.txt")).nlink).toBe(2);
  expect(fs.statSync(path.join(source!, "a.txt")).nlink).toBe(1);
  expect(f.lent().map(name => name.split("-")[0])).toEqual(["job", "shared"]);
  // The stage's own index and files are as they were, and it goes on editing.
  expect(f.git(one.cwd, "status", "--porcelain")).toBe(before);
  fs.writeFileSync(path.join(one.cwd, "a.txt"), "later\n"); fs.rmSync(path.join(one.cwd, "new.txt"));
  expect(fs.readFileSync(path.join(source!, "a.txt"), "utf8")).toBe("edited\n");
  expect(fs.readFileSync(path.join(source!, "new.txt"), "utf8")).toBe("untracked\n");
  run.finish();
  // dg-run's own exit and output come through.
  for (const result of await Promise.all(jobs.map(job => job.ended))) { expect(result.code, result.err).toBe(7); expect(result.out).toBe("edited\n"); }
  expect(f.lent().map(name => name.split("-")[0])).toEqual(["shared"]);
  for (const stage of [one, two]) releaseCheckouts({ cwd: stage.cwd, env: stage.env });
  expect(f.lent()).toEqual([]);
  expect(f.registered()).toBe(0);
});

test("a stopped job gives its source back, and a killed one's goes with the next request", async () => {
  const f = fixture(), one = f.stage("aaaaaa"), run = fakeDgRun(f);
  const stopped = run.job(one, f.base);
  await run.until(() => run.started().length === 1);
  expect(fs.readFileSync(path.join(run.started()[0]!, "a.txt"), "utf8")).toBe("base\n");
  stopped.child.kill("SIGTERM");
  expect((await stopped.ended).code).toBe(130);
  expect(fs.readdirSync(run.calls).filter(name => name.endsWith(".end"))).toHaveLength(1);
  expect(f.lent().filter(name => name.startsWith("job-"))).toEqual([]);

  const killed = run.job(one, f.base);
  await run.until(() => run.started().length === 2);
  killed.child.kill("SIGKILL");
  await new Promise(resolve => killed.child.once("exit", resolve));
  expect(f.lent().filter(name => name.startsWith("job-"))).toHaveLength(1);
  releaseCheckouts({ cwd: one.cwd, env: one.env });
  expect(f.lent()).toEqual([]);
  run.finish(); await killed.ended;
});

test("dg-run starts again when a link made elsewhere touched a file it was hashing, and only then", async () => {
  const f = fixture(), one = f.stage("aaaaaa");
  const run = fakeDgRun(f, `n=$(ls "${path.join(f.root, "calls")}" | wc -l)
[ -e "${path.join(f.root, "real")}" ] && { echo x > "${path.join(f.root, "calls")}/real$n"; echo "dg-run: source changed during upload, retry the command" >&2; exit 125; }
if [ "$n" -lt 2 ]; then echo x > "${path.join(f.root, "calls")}/try$n"; echo "dg-run: source changed during snapshot" >&2; exit 125; fi`);
  run.finish();
  const result = await run.job(one).ended;
  expect(result.code, result.err).toBe(7);
  expect(result.err.match(/starting dg-run again/g)).toHaveLength(2);
  fs.writeFileSync(path.join(f.root, "real"), "");
  expect((await run.job(one).ended).code).toBe(125);
  expect(fs.readdirSync(run.calls).filter(name => name.startsWith("real"))).toHaveLength(1);
});

test("only dg-run runs in a linked source, and it takes no other directory", () => {
  const f = fixture(), one = f.stage("aaaaaa");
  for (const command of [["bun", "test"], ["dg-run", "-C", "/", "--", "true"], ["dg-run", "--dir=/", "--", "true"], []]) {
    const result = spawnSync(process.execPath, [script, "--job", "--", ...command], { cwd: one.cwd, env: one.env, encoding: "utf8" });
    expect(result.status, command.join(" ")).toBe(1);
  }
  expect(fs.existsSync(f.container)).toBe(false);
});

test("dependencies are linked only when the lockfiles agree", () => {
  const f = fixture(), one = f.stage("aaaaaa");
  fs.writeFileSync(path.join(one.cwd, "bun.lock"), "lock two\n");
  const lent = acquireCheckout({ cwd: one.cwd, commit: f.base, env: one.env });
  expect(lent.note).toContain("lockfile differs");
  expect(fs.existsSync(path.join(lent.path, "node_modules"))).toBe(false);
});

test("concurrent requests from separate processes get one checkout while other worktrees are being added", async () => {
  const f = fixture(), stages = ["aaaaaa", "bbbbbb", "cccccc", "dddddd"].map(f.stage);
  const run = (command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) => new Promise<{ code: number | null; out: string; err: string }>(resolve => {
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", chunk => out += chunk); child.stderr.on("data", chunk => err += chunk);
    child.once("close", code => resolve({ code, out, err }));
  });
  const results = await Promise.all([
    ...stages.map(stage => run(process.execPath, [script, f.base], stage.cwd, stage.env)),
    ...[1, 2, 3].map(n => run("git", ["worktree", "add", "-q", "--detach", path.join(f.root, `plain-${n}`), "HEAD"], f.repo, process.env)),
  ]);
  for (const result of results) expect(result.code, result.err).toBe(0);
  expect(new Set(results.slice(0, 4).map(result => result.out.trim())).size).toBe(1);
  expect(f.lent()).toHaveLength(1);
  await Promise.all(stages.map(stage => run(process.execPath, [script, "--release"], stage.cwd, stage.env)));
  expect(f.lent()).toEqual([]);
}, 60_000);

test("a holder killed while its checkout is being made blocks nobody, and its remains are removed", async () => {
  const f = fixture(), one = f.stage("aaaaaa"), two = f.stage("bbbbbb");
  const bin = path.join(f.root, "bin"), reached = path.join(f.root, "reached"), hold = path.join(f.root, "hold"); fs.mkdirSync(bin); fs.writeFileSync(hold, "");
  // Git's own binary: a wrapper found on PATH could come back to this one.
  const native = path.join(f.git(f.repo, "--exec-path"), "git");
  // The registry's write lock is held while this Git call stands still.
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/bash\n${JSON.stringify(native)} "$@" || exit\ncase " $* " in *" worktree add "*) touch ${JSON.stringify(reached)}; while [ -e ${JSON.stringify(hold)} ]; do sleep 0.05; done;; esac\n`, { mode: 0o755 });
  const child = spawn(process.execPath, [script, f.base], { cwd: one.cwd, env: { ...one.env, PATH: `${bin}:${process.env.PATH}` }, stdio: "ignore" });
  const until = performance.now() + 20_000;
  while (!fs.existsSync(reached) && performance.now() < until) await Bun.sleep(10);
  expect(fs.existsSync(reached)).toBe(true);
  // The Git child outlives the killed command, as it does in a real kill.
  const gone = new Promise(resolve => child.once("exit", resolve));
  child.kill("SIGKILL"); await gone;
  const left = f.lent();
  expect(left).toHaveLength(1);
  // The kill left no record, but the stage's marker still names the repository.
  expect(heldCheckoutRepositories(one.scratch)).toEqual([path.join(f.repo, ".git")]);
  const next = acquireCheckout({ cwd: two.cwd, commit: f.base, env: two.env }).path;
  expect(path.basename(next)).not.toBe(left[0]);
  fs.rmSync(hold);
  const now = fs.statSync(path.join(f.container, left[0]!)).mtimeMs + UNRECORDED_MS;
  expect(acquireCheckout({ cwd: two.cwd, commit: f.base, env: two.env, now }).path).toBe(next);
  expect(f.lent()).toEqual([path.basename(next)]);
  expect(f.registered()).toBe(1);
}, 60_000);

test("a stage's lease ends with its scratch root and never by age; one taken outside a stage ends after a day", () => {
  const f = fixture(), one = f.stage("aaaaaa"), two = f.stage("bbbbbb");
  const start = Date.now();
  const first = acquireCheckout({ cwd: one.cwd, commit: f.base, env: one.env, now: start }).path;
  fs.rmSync(one.scratch, { recursive: true });
  expect(acquireCheckout({ cwd: two.cwd, commit: f.base, env: two.env, now: start }).path).toBe(first);
  const leases = () => { const db = new Database(path.join(f.container, "leases.sqlite"), { readonly: true }); try { return db.query("SELECT holder FROM leases").all(); } finally { db.close(); } };
  expect(leases()).toEqual([{ holder: two.scratch }]);
  // A stage that runs for days still reads its checkout.
  const third = f.stage("cccccc"), plain = { ...process.env, LLV_ATTEMPT_TIMING_ROOT: undefined, TMPDIR: f.root } as unknown as NodeJS.ProcessEnv;
  const outside = acquireCheckout({ cwd: third.cwd, commit: f.base, edit: true, env: plain, now: start }).path;
  const other = acquireCheckout({ cwd: third.cwd, commit: "HEAD", env: third.env, now: start + 3 * LEASE_MS }).path;
  expect(fs.existsSync(outside)).toBe(false);
  expect(f.lent()).toEqual([first, other].map(directory => path.basename(directory)).sort());
  // A scratch root this process has no view of proves nothing about its stage.
  const hidden = path.join(f.root, "elsewhere"); fs.renameSync(two.scratch, `${two.scratch}.moved`);
  const db = new Database(path.join(f.container, "leases.sqlite"));
  try { db.query("UPDATE leases SET holder=? WHERE holder=?").run(path.join(hidden, "llv-stage-bbbbbb"), two.scratch); } finally { db.close(); }
  acquireCheckout({ cwd: third.cwd, commit: "HEAD", env: third.env, now: start + 3 * LEASE_MS });
  expect(fs.existsSync(first)).toBe(true);
  fs.mkdirSync(hidden);
  acquireCheckout({ cwd: third.cwd, commit: "HEAD", env: third.env, now: start + 3 * LEASE_MS });
  expect(fs.existsSync(first)).toBe(false);
});

test("a checkout whose directory or registration vanished is replaced", () => {
  const f = fixture(), one = f.stage("aaaaaa");
  const first = acquireCheckout({ cwd: one.cwd, commit: f.base, env: one.env }).path;
  fs.rmSync(first, { recursive: true });
  const second = acquireCheckout({ cwd: one.cwd, commit: f.base, env: one.env }).path;
  expect(second).not.toBe(first);
  releaseCheckouts({ cwd: one.cwd, env: one.env });
  expect([f.lent(), f.registered()]).toEqual([[], 0]);
});

test("the controller's release frees everything a stage held, outside the serving loop", async () => {
  const f = fixture(), one = f.stage("aaaaaa"), two = f.stage("bbbbbb");
  const shared = acquireCheckout({ cwd: one.cwd, commit: f.base, env: one.env }).path;
  acquireCheckout({ cwd: one.cwd, commit: f.base, edit: true, env: one.env });
  acquireCheckout({ cwd: two.cwd, commit: f.base, env: two.env });
  let ended: Promise<number | null> | undefined;
  const launch = ((...args: Parameters<typeof spawn>) => { const child = spawn(...args); ended = new Promise(resolve => child.once("exit", resolve)); return child; }) as typeof spawn;
  expect(releaseStageCheckouts(one.scratch, () => script, launch)).toBe(true);
  // The scratch root may be removed while the release is still running.
  fs.rmSync(one.scratch, { recursive: true });
  expect(await ended).toBe(0);
  expect(f.lent()).toEqual([path.basename(shared)]);
  // A stage that borrowed nothing starts no process.
  expect(releaseStageCheckouts(f.stage("cccccc").scratch, () => { throw new Error("not needed"); })).toBe(false);
}, 30_000);

test("a running job keeps its source however long it has waited", () => {
  const f = fixture(), one = f.stage("aaaaaa"), two = f.stage("bbbbbb"), start = Date.now();
  const job = acquireJobSource({ cwd: one.cwd, commit: f.base, env: one.env, now: start });
  acquireCheckout({ cwd: two.cwd, commit: "HEAD", env: two.env, now: start + 3 * LEASE_MS });
  expect(fs.readFileSync(path.join(job.path, "a.txt"), "utf8")).toBe("base\n");
  job.release();
  expect(fs.existsSync(job.path)).toBe(false);
});

test("a stage whose host let go while its processes run keeps its checkout until they end", async () => {
  if (process.platform !== "linux") return;
  const f = fixture(), one = f.stage("aaaaaa"), common = path.join(f.repo, ".git");
  const lent = acquireCheckout({ cwd: one.cwd, commit: f.base, env: one.env }).path;
  const agent = spawn("sleep", ["60"], { env: one.env, stdio: "ignore" });
  try {
    await new Promise(resolve => agent.once("spawn", resolve));
    await releaseHolder(one.scratch, [common], { endingMs: 50 });
    expect(fs.existsSync(lent)).toBe(true);
    const releasing = releaseHolder(one.scratch, [common], { endingMs: 20_000 });
    agent.kill("SIGKILL");
    await releasing;
    expect(f.lent()).toEqual([]);
  } finally { agent.kill("SIGKILL"); }
}, 30_000);

test("a write into a shared checkout is reported to whoever gives it back, and to no one else", () => {
  const f = fixture(), one = f.stage("aaaaaa"), two = f.stage("bbbbbb");
  const lent = acquireCheckout({ cwd: one.cwd, commit: f.base, env: one.env }).path;
  acquireCheckout({ cwd: two.cwd, commit: f.base, env: two.env });
  fs.writeFileSync(path.join(lent, "out.cache"), "ignored");
  expect(releaseCheckouts({ cwd: one.cwd, path: lent, env: one.env })).toEqual([]);
  fs.writeFileSync(path.join(lent, "a.txt"), "spoiled\n");
  const result = spawnSync(process.execPath, [script, "--release", lent], { cwd: two.cwd, env: two.env, encoding: "utf8" });
  expect([result.status, result.stdout]).toEqual([1, ""]);
  expect(result.stderr).toContain("a.txt was changed");
  expect(f.lent()).toEqual([]);
  // A private checkout is there to be changed.
  const mine = acquireCheckout({ cwd: one.cwd, commit: f.base, edit: true, env: one.env }).path;
  fs.writeFileSync(path.join(mine, "a.txt"), "edited\n");
  expect(releaseCheckouts({ cwd: one.cwd, path: mine, env: one.env })).toEqual([]);
});

test("a job whose linked source another stage wrote into has no verdict", async () => {
  const f = fixture(), one = f.stage("aaaaaa"), two = f.stage("bbbbbb"), run = fakeDgRun(f);
  // Without a remote the branch point is HEAD, whose files the source links.
  const shared = acquireCheckout({ cwd: two.cwd, commit: "HEAD", env: two.env }).path;
  const job = run.job(one);
  await run.until(() => run.started().length === 1);
  expect(fs.statSync(path.join(run.started()[0]!, "a.txt")).ino).toBe(fs.statSync(path.join(shared, "a.txt")).ino);
  fs.writeFileSync(path.join(shared, "a.txt"), "spoiled\n");
  run.finish();
  const result = await job.ended;
  expect(result.code, result.err).toBe(125);
  expect(result.err).toContain("a.txt changed in the job's source");
});

test("a shared checkout never links an install that goes with a lane, even through another checkout", () => {
  const f = fixture(), one = f.stage("aaaaaa"), two = f.stage("bbbbbb");
  fs.unlinkSync(path.join(one.cwd, "node_modules"));
  fs.cpSync(path.join(f.repo, "node_modules"), path.join(one.cwd, "node_modules"), { recursive: true });
  fs.unlinkSync(path.join(two.cwd, "node_modules"));
  fs.symlinkSync(path.join(one.cwd, "node_modules"), path.join(two.cwd, "node_modules"));
  for (const stage of [one, two]) {
    const lent = acquireCheckout({ cwd: stage.cwd, commit: f.base, env: stage.env });
    expect(lent.note).toContain("is not shared");
    expect(fs.existsSync(path.join(lent.path, "node_modules"))).toBe(false);
  }
});
