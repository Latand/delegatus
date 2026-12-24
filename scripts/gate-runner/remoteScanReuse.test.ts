// The client's privacy scan on a large lane: the lane's commits are read for
// what they add while the machine is loaded, a known value they bring is
// still refused (in a file, in a message, in a file a later commit deletes,
// in an uncommitted edit, in a lane version of a large file main shares that
// a merge of main replaced), a commit of a merge of main in progress reads
// only what differs from both parents, and concurrent phases of one push
// scan a tree once. No runner is contacted.
import { afterEach, expect, test } from "bun:test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { knownValueFingerprint } from "../generate-privacy-known-value-fingerprints";
import { publicationOwnerEnvironment } from "../privacy-publication-owner";
import { privacy, ship, type Tree } from "./client";
import { cleanGitEnv, git, instrumentGate, makeHarness, privateValue, type Harness } from "./harness.fixture";

const linux = process.platform === "linux";
/** A full scan of a 400-file lane, then several incremental ones; slow under load. */
const TIMEOUT = 290_000;
const harnesses: Harness[] = [];
afterEach(() => { for (const h of harnesses.splice(0)) h.cleanup(); });
function harness(): Harness { const h = makeHarness(); harnesses.push(h); return h; }

const pathsOf = (args: string[]) => args.includes("--paths") ? args.slice(args.indexOf("--paths") + 1) : null;
/** One busy process per CPU, each stopped by the pid recorded at its start. */
function load(): () => Promise<void> {
  const busy: ChildProcess[] = [];
  for (let index = 0; index < os.availableParallelism(); index++) busy.push(spawn(process.execPath, ["-e", "for (;;) {}"], { stdio: "ignore" }));
  return async () => {
    for (const child of busy) child.kill("SIGKILL");
    await Promise.all(busy.map(child => child.exitCode !== null || child.signalCode !== null ? null : new Promise(resolve => child.once("exit", resolve))));
  };
}
function commitLane(h: Harness, commits: number, files: number): void {
  const line = "export const sample = \"ordinary lane text that carries nothing private\";\n";
  for (let commit = 0; commit < commits; commit++) {
    const dir = path.join(h.fixture, "lane", `part-${commit}`);
    fs.mkdirSync(dir, { recursive: true });
    for (let file = 0; file < files; file++) fs.writeFileSync(path.join(dir, `file-${file}.ts`), `// part ${commit} file ${file}\n${line.repeat(40)}`);
    git(h.fixture, "add", "-A");
    git(h.fixture, "commit", "--quiet", "--no-verify", "-m", `lane part ${commit}`);
  }
}

test.if(linux)("a large lane's next commit is scanned for what it changed under load, and a known value it brings is still refused", async () => {
  const h = harness();
  const value = privateValue();
  // The tree's own catalog holds the value's fingerprint, and nothing else
  // names it: the scan finds it through the committed catalog alone.
  const catalogFile = path.join(h.fixture, "scripts", "privacy-known-value-fingerprints.json");
  const catalog = JSON.parse(fs.readFileSync(catalogFile, "utf8")) as { fingerprints: unknown[] };
  catalog.fingerprints.push(knownValueFingerprint({ value })!);
  fs.writeFileSync(catalogFile, `${JSON.stringify(catalog, null, 2)}\n`);
  const gate = instrumentGate(h);
  git(h.fixture, "add", "-A");
  git(h.fixture, "commit", "--quiet", "--no-verify", "-m", "catalog and recording gate");
  commitLane(h, 20, 20);
  const checkout: Tree = { kind: "git", root: h.fixture };
  let scratches = 0;
  const capture = () => { const dir = path.join(h.root, `ship-${scratches++}`); fs.mkdirSync(dir); return ship(checkout, dir, h.base); };
  const env = h.env({ LLV_GATE_RUNNER_SCAN_TIMEOUT_MS: "240000" });

  let started = Date.now();
  expect(await privacy(checkout, capture(), env)).toEqual({ ok: true });
  const fullMs = Date.now() - started;
  // The lane's commits are read as the pre-push gate reads them.
  const [full] = gate.calls();
  expect(full!.args).toEqual(expect.arrayContaining(["--check-commits", "--added-lines"]));
  expect(pathsOf(full!.args)).toBeNull();

  // One more commit, scanned while every CPU is busy.
  fs.writeFileSync(path.join(h.fixture, "lane", "next.ts"), "export const next = 1;\n");
  git(h.fixture, "add", "-A");
  git(h.fixture, "commit", "--quiet", "--no-verify", "-m", "lane next");
  const next = git(h.fixture, "rev-parse", "HEAD");
  const stopLoad = load();
  let incrementalMs: number;
  const before = gate.calls().length;
  try {
    started = Date.now();
    expect(await privacy(checkout, capture(), h.env({ LLV_GATE_RUNNER_SCAN_TIMEOUT_MS: "120000" }))).toEqual({ ok: true });
    incrementalMs = Date.now() - started;
  } finally { await stopLoad(); }
  const incremental = gate.calls().slice(before);
  expect(incremental[0]!.args).toEqual(expect.arrayContaining(["--check-commits", "--added-lines"]));
  // No lane file is read whole: the only other run reads the path names.
  expect(incremental.slice(1).map(call => pathsOf(call.args)!.map(file => path.basename(file)))).toEqual([["names.txt"]]);
  console.log(`privacy scan of a 400-file lane: ${fullMs} ms in full, ${incrementalMs} ms for its next commit with ${os.availableParallelism()} busy processes`);

  const refuse = async () => {
    const verdict = await privacy(checkout, capture(), env);
    expect(verdict).toMatchObject({ ok: false });
    return verdict;
  };
  // A new commit adding a file with the value.
  fs.writeFileSync(path.join(h.fixture, "lane", "leak.ts"), `export const leaked = "${value}";\n`);
  git(h.fixture, "add", "-A");
  git(h.fixture, "commit", "--quiet", "--no-verify", "-m", "lane leak");
  await refuse();
  expect(gate.calls().at(-1)!.args).toContain("--added-lines");
  // The value only in a new commit's message.
  git(h.fixture, "reset", "--quiet", "--hard", next);
  git(h.fixture, "commit", "--quiet", "--no-verify", "--allow-empty", "-m", `lane note ${value}`);
  await refuse();
  // The value in a file a later commit deletes: the bundle carries it.
  git(h.fixture, "reset", "--quiet", "--hard", next);
  fs.writeFileSync(path.join(h.fixture, "lane", "brief.ts"), `export const brief = "${value}";\n`);
  git(h.fixture, "add", "-A");
  git(h.fixture, "commit", "--quiet", "--no-verify", "-m", "lane brief");
  fs.rmSync(path.join(h.fixture, "lane", "brief.ts"));
  git(h.fixture, "add", "-A");
  git(h.fixture, "commit", "--quiet", "--no-verify", "-m", "lane brief removed");
  await refuse();
  // An uncommitted edit carrying the value.
  git(h.fixture, "reset", "--quiet", "--hard", next);
  fs.appendFileSync(path.join(h.fixture, "lane", "part-3", "file-7.ts"), `// ${value}\n`);
  await refuse();
  // A file changed on top of the head has no commit to read; it is read whole.
  expect(pathsOf(gate.calls().at(-1)!.args)!.map(file => path.relative(h.fixture, file).split(path.sep).slice(-3).join("/"))).toEqual(["lane/part-3/file-7.ts"]);
  fs.rmSync(path.join(h.fixture, "lane", "part-3", "file-7.ts"));
  git(h.fixture, "checkout", "--quiet", "--", "lane/part-3/file-7.ts");
  // The clean lane still passes.
  expect(await privacy(checkout, capture(), env)).toEqual({ ok: true });
}, TIMEOUT);

test.if(linux)("a merge of main into a lane reads what the lane adds, never main's large file whole, and refuses a value an earlier lane version held", async () => {
  const h = harness();
  const value = privateValue();
  const catalogFile = path.join(h.fixture, "scripts", "privacy-known-value-fingerprints.json");
  const catalog = JSON.parse(fs.readFileSync(catalogFile, "utf8")) as { fingerprints: unknown[] };
  catalog.fingerprints.push(knownValueFingerprint({ value })!);
  fs.writeFileSync(catalogFile, `${JSON.stringify(catalog, null, 2)}\n`);
  const gate = instrumentGate(h);
  git(h.fixture, "add", "-A");
  git(h.fixture, "commit", "--quiet", "--no-verify", "-m", "catalog and recording gate");
  const laneStart = git(h.fixture, "rev-parse", "HEAD");
  const large = path.join(h.fixture, "shared", "large.ts");
  const body = (lines: number, tag: string) => Array.from({ length: lines }, (_, line) => `export const row${line} = "${tag} row ${line} of ordinary shared text";\n`).join("");
  // Main: a large file, then an edit at its top. origin/main follows it.
  const mainCommit = (parent: string, text: string, message: string) => {
    git(h.fixture, "checkout", "--quiet", "--detach", parent);
    fs.mkdirSync(path.dirname(large), { recursive: true });
    fs.writeFileSync(large, text);
    git(h.fixture, "add", "-A");
    git(h.fixture, "commit", "--quiet", "--no-verify", "-m", message);
    const id = git(h.fixture, "rev-parse", "HEAD");
    git(h.fixture, "update-ref", "refs/remotes/origin/main", id);
    return id;
  };
  const shared = body(1500, "main");
  const main1 = mainCommit(h.base, shared, "main adds a large file");
  const main2 = mainCommit(main1, `// main moved on\n${shared}`, "main edits the large file");
  const lane = (leak: boolean) => {
    git(h.fixture, "checkout", "--quiet", "--detach", laneStart);
    git(h.fixture, "merge", "--quiet", "--no-ff", "--no-edit", "--no-verify", main1);
    fs.appendFileSync(large, leak ? `export const brief = "${value}";\n` : "export const brief = \"ordinary\";\n");
    git(h.fixture, "commit", "--quiet", "--no-verify", "-am", "lane edits the shared file");
    fs.writeFileSync(large, `${shared}export const brief = "ordinary lane text";\n`);
    git(h.fixture, "commit", "--quiet", "--no-verify", "-am", "lane rewrites its line");
    git(h.fixture, "merge", "--quiet", "--no-edit", "--no-verify", main2);
    expect(git(h.fixture, "rev-list", "--parents", "-n", "1", "HEAD").split(" ")).toHaveLength(3);
  };
  const checkout: Tree = { kind: "git", root: h.fixture };
  let scratches = 0;
  const capture = () => { const dir = path.join(h.root, `merge-${scratches++}`); fs.mkdirSync(dir); return ship(checkout, dir, h.base); };
  const env = h.env({ LLV_GATE_RUNNER_SCAN_TIMEOUT_MS: "200000" });

  lane(true);
  // The lane version holding the value was replaced before the merge; the bundle still carries it.
  expect(await privacy(checkout, capture(), env)).toMatchObject({ ok: false });

  lane(false);
  const before = gate.calls().length;
  const started = Date.now();
  expect(await privacy(checkout, capture(), env)).toEqual({ ok: true });
  console.log(`privacy scan of a merge of main into a lane sharing a 1500-line file: ${Date.now() - started} ms`);
  const calls = gate.calls().slice(before);
  expect(calls[0]!.args).toEqual(expect.arrayContaining(["--check-commits", "--added-lines", "--base", main2]));
  // Main's large file and its earlier versions are never read whole.
  expect(calls.slice(1).map(call => pathsOf(call.args)!.map(file => path.basename(file)))).toEqual([["names.txt"]]);
}, TIMEOUT);

test.if(linux)("a commit of a merge of main in progress reads only what differs from both parents, and refuses a value its resolution brings", async () => {
  const h = harness();
  const value = privateValue();
  const catalogFile = path.join(h.fixture, "scripts", "privacy-known-value-fingerprints.json");
  const catalog = JSON.parse(fs.readFileSync(catalogFile, "utf8")) as { fingerprints: unknown[] };
  catalog.fingerprints.push(knownValueFingerprint({ value })!);
  fs.writeFileSync(catalogFile, `${JSON.stringify(catalog, null, 2)}\n`);
  const gate = instrumentGate(h);
  const write = (name: string, text: string) => { const file = path.join(h.fixture, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
  const commit = (message: string) => { git(h.fixture, "add", "-A"); git(h.fixture, "commit", "--quiet", "--no-verify", "-m", message); return git(h.fixture, "rev-parse", "HEAD"); };
  const laneStart = commit("catalog and recording gate");
  // Main adds the file both sides will edit; the lane merges it and edits it and its own file.
  git(h.fixture, "checkout", "--quiet", "--detach", h.base);
  write("shared/both.ts", "export const both = \"main's first line\";\n");
  const main1 = commit("main adds a shared file");
  git(h.fixture, "update-ref", "refs/remotes/origin/main", main1);
  git(h.fixture, "checkout", "--quiet", "--detach", laneStart);
  git(h.fixture, "merge", "--quiet", "--no-ff", "--no-edit", "--no-verify", main1);
  write("shared/both.ts", "export const both = \"the lane's line\";\n");
  write("lane/own.ts", "export const own = \"the lane's own file\";\n");
  const laneHead = commit("lane edits the shared file");
  // Main then changes a lot: a large file, many small ones, and the shared one.
  git(h.fixture, "checkout", "--quiet", "--detach", main1);
  write("shared/large.ts", Array.from({ length: 1500 }, (_, line) => `export const row${line} = "main row ${line} of ordinary shared text";\n`).join(""));
  for (let file = 0; file < 60; file++) write(`main/part/file-${file}.ts`, `export const file${file} = "main file ${file}";\n`);
  write("shared/both.ts", "export const both = \"main's second line\";\n");
  const main2 = commit("main moves on");
  git(h.fixture, "update-ref", "refs/remotes/origin/main", main2);
  // A branch no main commit holds: its content is published nowhere.
  git(h.fixture, "checkout", "--quiet", "--detach", main1);
  write("side/only.ts", "export const side = \"a branch main never took\";\n");
  const side = commit("an unpublished branch");

  /** The lane at its head with `incoming` being merged, not yet committed. */
  const merging = (incoming: string) => {
    git(h.fixture, "reset", "--quiet", "--hard");
    git(h.fixture, "checkout", "--quiet", "--detach", laneHead);
    const merge = spawnSync("git", ["merge", "--no-commit", "--no-ff", "--no-verify", incoming], { cwd: h.fixture, env: cleanGitEnv(), encoding: "utf8" });
    expect([0, 1]).toContain(merge.status ?? -1);
    expect(git(h.fixture, "rev-parse", "MERGE_HEAD")).toBe(incoming);
  };
  const checkout: Tree = { kind: "git", root: h.fixture };
  let scratches = 0;
  const capture = () => { const dir = path.join(h.root, `merging-${scratches++}`); fs.mkdirSync(dir); return ship(checkout, dir, h.base); };
  const env = h.env({ LLV_GATE_RUNNER_SCAN_TIMEOUT_MS: "200000" });
  /** The files each run after the commit walk read whole, by repository path. */
  const readWhole = (since: number) => gate.calls().slice(since).filter(call => !call.args.includes("--check-commits"))
    .map(call => pathsOf(call.args)!.map(file => path.basename(file) === "names.txt" ? "names.txt" : path.relative(h.fixture, file).split(path.sep).slice(-2).join("/")).sort());

  // A clean resolution of the conflict plus an edit made during the merge.
  merging(main2);
  write("shared/both.ts", "export const both = \"the resolution's own line\";\n");
  write("lane/own.ts", "export const own = \"edited during the merge\";\n");
  git(h.fixture, "add", "-A");
  let before = gate.calls().length;
  const started = Date.now();
  expect(await privacy(checkout, capture(), env)).toEqual({ ok: true });
  console.log(`privacy scan of a merge of main in progress (1500-line file and 60 files from main): ${Date.now() - started} ms`);
  expect(gate.calls().slice(before)[0]!.args).toEqual(expect.arrayContaining(["--check-commits", "--added-lines", "--base", main1]));
  // Main's large file and its many files are never read whole; the resolution and the lane's edit are.
  expect(readWhole(before)).toEqual([["lane/own.ts", "shared/both.ts"], ["names.txt"]]);

  // A merge with no conflict and nothing edited reads no file whole.
  git(h.fixture, "reset", "--quiet", "--hard");
  git(h.fixture, "checkout", "--quiet", "--detach", laneHead);
  write("shared/both.ts", "export const both = \"main's second line\";\n");
  const agreeing = commit("the lane takes main's line");
  git(h.fixture, "reset", "--quiet", "--hard");
  git(h.fixture, "checkout", "--quiet", "--detach", agreeing);
  const quiet = spawnSync("git", ["merge", "--no-commit", "--no-ff", "--no-verify", main2], { cwd: h.fixture, env: cleanGitEnv(), encoding: "utf8" });
  expect(quiet.status).toBe(0);
  before = gate.calls().length;
  expect(await privacy(checkout, capture(), env)).toEqual({ ok: true });
  expect(readWhole(before)).toEqual([["names.txt"]]);

  // A value the resolution brings is refused, and so is one in an edit made during the merge.
  merging(main2);
  write("shared/both.ts", `export const both = "${value}";\n`);
  git(h.fixture, "add", "-A");
  before = gate.calls().length;
  expect(await privacy(checkout, capture(), env)).toMatchObject({ ok: false });
  expect(readWhole(before)[0]).toContain("shared/both.ts");
  merging(main2);
  write("shared/both.ts", "export const both = \"another resolution\";\n");
  write("lane/own.ts", `export const own = "${value}";\n`);
  expect(await privacy(checkout, capture(), env)).toMatchObject({ ok: false });

  // A merge of a branch main never took is read whole where it differs from the head.
  merging(side);
  before = gate.calls().length;
  expect(await privacy(checkout, capture(), env)).toEqual({ ok: true });
  expect(readWhole(before)[0]).toContain("side/only.ts");
}, TIMEOUT);

test.if(linux)("concurrent phases of one push scan the same tree once and share its answer", async () => {
  const h = harness();
  const gate = instrumentGate(h);
  fs.writeFileSync(path.join(h.fixture, "phase.ts"), "export const phase = 1;\n");
  const checkout: Tree = { kind: "git", root: h.fixture };
  const captures = [0, 1, 2].map(index => { const dir = path.join(h.root, `phase-${index}`); fs.mkdirSync(dir); return ship(checkout, dir, h.base); });
  expect(new Set(captures.map(capture => capture.tree)).size).toBe(1);
  const env = h.env({ LLV_GATE_RUNNER_SCAN_TIMEOUT_MS: "200000" });
  expect(await Promise.all(captures.map(capture => privacy(checkout, capture, env)))).toEqual([{ ok: true }, { ok: true }, { ok: true }]);
  expect(gate.calls().filter(call => call.args.includes("--check-commits"))).toHaveLength(1);
  expect(fs.readdirSync(path.join(h.cache, "privacy-scans"))).toEqual([]);
}, TIMEOUT);

test.if(linux)("a file's earlier pass is reused only under the same resolved owner", async () => {
  const h = harness();
  const gate = instrumentGate(h);
  git(h.fixture, "add", "-A");
  git(h.fixture, "commit", "--quiet", "--no-verify", "-m", "recording gate");
  const checkout: Tree = { kind: "git", root: h.fixture };
  // Edits on top of the head: `kept.ts` never changes, so its pass is reusable.
  fs.writeFileSync(path.join(h.fixture, "kept.ts"), "export const kept = 1;\n");
  let scans = 0;
  const readWhole = async (login: string) => {
    fs.writeFileSync(path.join(h.fixture, "moving.ts"), `export const scan = ${++scans};\n`);
    const dir = path.join(h.root, `ship-${scans}`), before = gate.calls().length;
    fs.mkdirSync(dir);
    const address = [`4242+${login}`, "users.noreply.github.com"].join("@");
    expect(await privacy(checkout, ship(checkout, dir, h.base), h.env({ LLV_GATE_STATE_DIR: undefined, ...publicationOwnerEnvironment({ name: "Fixture Owner", address }) }))).toEqual({ ok: true });
    return gate.calls().slice(before).flatMap(call => pathsOf(call.args) ?? []).map(file => path.basename(file)).filter(file => file !== "names.txt").sort();
  };
  expect(await readWhole("fixture-first")).toEqual(["kept.ts", "moving.ts"]);
  expect(await readWhole("fixture-first")).toEqual(["moving.ts"]);
  expect(await readWhole("fixture-second")).toEqual(["kept.ts", "moving.ts"]);
}, TIMEOUT);
