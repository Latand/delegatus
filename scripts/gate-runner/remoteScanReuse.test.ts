// The client's privacy scan on a large lane: a later commit is scanned for
// what it changed while the machine is loaded, a known value it brings is
// still refused (in a file, in its message, in a file a later commit
// deletes), and concurrent phases of one push scan a tree once. No runner is
// contacted.
import { afterEach, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { knownValueFingerprint } from "../generate-privacy-known-value-fingerprints";
import { privacy, ship, type Tree } from "./client";
import { git, instrumentGate, makeHarness, privateValue, type Harness } from "./harness.fixture";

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
  // The first scan of the lane is the gate's own full selection.
  const [full] = gate.calls();
  expect(full!.args).toContain("--check-commits");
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
  expect(incremental[0]!.args).toContain("--check-commits");
  expect(pathsOf(incremental[0]!.args)!.map(file => path.basename(file))).toEqual(["next.ts"]);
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
  expect(pathsOf(gate.calls().at(-1)!.args)!.map(file => path.basename(file))).toEqual(["leak.ts"]);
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
  fs.rmSync(path.join(h.fixture, "lane", "part-3", "file-7.ts"));
  git(h.fixture, "checkout", "--quiet", "--", "lane/part-3/file-7.ts");
  // The clean lane still passes.
  expect(await privacy(checkout, capture(), env)).toEqual({ ok: true });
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
