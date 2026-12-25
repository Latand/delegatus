import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { bindGateCheckRoot } from "../src/lib/runtime/gateCheckTool";
import { publicationCheckBinding } from "../src/lib/git/publicationCheckReceipt";
import { ciPublicationPlan, gatePlan } from "./gate-plan";
import { fingerprint } from "./gate-cache";
import { createHookFixture } from "./local-gate.fixture";
import { recordedPublicationStep, stepPasses } from "./local-gate";

const root = path.resolve(import.meta.dir, "..");
const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const f = createHookFixture(root, directories);
  writeFileSync(f.writablePath("example.ts"), "export const value = 2;\n");
  f.git("add", "example.ts");
  f.git("commit", "-m", "change");
  const fixtureEnv: NodeJS.ProcessEnv = f.env;
  const env: NodeJS.ProcessEnv = { ...fixtureEnv, PATH: f.git("--exec-path").toString().trim() + path.delimiter + fixtureEnv.PATH,
    NODE_OPTIONS: "--max-old-space-size=11264", LC_CTYPE: "C.UTF-8" };
  for (const key of ["LLV_GATE_PLAN_HANDOFF", "LLV_GATE_PUSH_HEAD", "LLV_GATE_CANONICAL_TOOLS", "LLV_GATE_CANONICAL_COMPARATOR",
    "LLV_GATE_PUBLICATION_RECEIPT", "LLV_GATE_PUBLICATION_POLICY", "LLV_GATE_RECORD_STEP"]) delete env[key];
  const graph = gatePlan(f.dir, { profile: "pre-push" }, env);
  return { ...f, env, base: graph.base, steps: graph.checks.map(check => check.step) };
}

test("a privacy-only reservation leaves every other publication check outstanding", () => {
  const f = setup();
  expect(ciPublicationPlan(f.dir, undefined, f.env, true).checks.map(row => row.step.name)).toEqual(["privacy"]);
  expect(ciPublicationPlan(f.dir, undefined, f.env).checks.map(row => row.step.name)).toEqual(["privacy", "publication whitespace"]);
  expect(f.steps.map(step => step.name)).toContain("touched tests");
  const binding = { LLV_GATE_PUBLICATION_EPOCH: "1", LLV_GATE_PUBLICATION_ID: "draft", LLV_GATE_PUBLICATION_FENCE: "owned",
    LLV_GATE_PUBLICATION_REF: "refs/heads/lane", LLV_GATE_PUBLICATION_REMOTE_HEAD: "0".repeat(40), LLV_GATE_PUSH_HEAD: "a".repeat(40) };
  expect(publicationCheckBinding({ ...binding, LLV_GATE_PUBLICATION_POLICY: "light" })).not.toBe(publicationCheckBinding(binding));
}, 30_000);

test("only complete, exact recorded checks cover the hook, including current privacy data", () => {
  const f = setup();
  const env = { ...f.env };
  const open = () => stepPasses(f.dir, f.base, f.steps, () => {}, env);
  const privacy = f.steps.find(step => step.name === "privacy")!;
  expect(recordedPublicationStep(f.dir, privacy.command.slice(0, -1), env)).toBeUndefined();
  expect(recordedPublicationStep(f.dir, ["bun", "test", "./example.test.ts"], env)).toBeUndefined();
  expect(recordedPublicationStep(f.dir, [...privacy.command, "--paths", "example.ts"], env)).toBeUndefined();
  const finish = recordedPublicationStep(f.dir, privacy.command, env)!;
  expect(open().reused(privacy)).toBeFalse();
  finish("invalid");
  expect(open().reused(privacy)).toBeFalse();
  finish("b".repeat(64));
  expect(open().reused(privacy)).toBeTrue();
  expect(stepPasses(f.dir, f.base, f.steps, () => {}, { ...env, LLV_GATE_PUSH_HEAD: "f".repeat(40) }).reused(privacy)).toBeFalse();
  expect(stepPasses(f.dir, "d".repeat(40), f.steps, () => {}, env).reused(privacy)).toBeFalse();
  expect(stepPasses(f.dir, f.base, f.steps, () => {}, { ...env, LLV_PRIVACY_KNOWN_VALUES: "changed" }).reused(privacy)).toBeFalse();
  const directory = path.join(f.dir, ".git/delegatus-gate/passes");
  const cached = path.join(directory, readdirSync(directory)[0]!);
  const original = JSON.parse(readFileSync(cached, "utf8"));
  for (const change of [{ runId: "" }, { cleanup: "unknown" }, { exit: 1 }, { command: "e".repeat(64) },
    { tree: "a".repeat(40) }, { base: "b".repeat(40) }]) {
    const value = { ...original.value, recording: { ...original.value.recording, ...change } };
    writeFileSync(cached, JSON.stringify({ key: original.key, value, digest: fingerprint(value) }));
    expect(open().reused(privacy)).toBeFalse();
  }
  for (const name of readdirSync(directory)) writeFileSync(path.join(directory, name), "{}");
  expect(open().reused(privacy)).toBeFalse();
  writeFileSync(f.writablePath("example.ts"), "export const value = 3;\n");
  finish("c".repeat(64));
  f.git("restore", "example.ts");
  expect(open().reused(privacy)).toBeFalse();
}, 30_000);

test("a different compiler or invocation cannot inherit a recorded type pass", () => {
  const f = setup();
  const tools = f.writablePath(".git/fixture-tools");
  mkdirSync(tools);
  const executable = f.writablePath(".git/fixture-tools/bunx");
  writeFileSync(executable, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const env = { ...f.env, PATH: f.env.PATH!.replace(path.delimiter, path.delimiter + tools + path.delimiter) };
  const types = f.steps.find(item => item.name === "types")!;
  expect(recordedPublicationStep(f.dir, [...types.command, "--skipLibCheck"], env)).toBeUndefined();
  const finish = recordedPublicationStep(f.dir, types.command, env)!;
  finish("d".repeat(64));
  expect(stepPasses(f.dir, f.base, f.steps, () => {}, env).reused(types)).toBeTrue();
  writeFileSync(executable, "#!/bin/sh\nexit 1\n");
  expect(stepPasses(f.dir, f.base, f.steps, () => {}, env).reused(types)).toBeFalse();
}, 30_000);

test("recorded types, added-line privacy and the complete comparator survive a new hook process", () => {
  const f = setup();
  const logs = mkdtempSync(path.join(tmpdir(), "check-logs-"));
  directories.push(logs);
  const binding = bindGateCheckRoot(logs)!;
  const recorderEnv = { ...f.env, LLV_GATE_CHECK_LAUNCH_ROOT: binding.root, LLV_GATE_CHECK_ROOT: binding.physicalRoot,
    LLV_GATE_CHECK_ROOT_DIRECTORY_IDENTITY: binding.rootDirectoryIdentity };
  const ids: string[] = [];
  for (const name of ["types", "privacy", "touched tests"]) {
    const step = f.steps.find(item => item.name === name)!;
    const log = path.join(logs, name + ".log");
    const result = spawnSync(process.execPath, [path.join(root, "scripts/gate-wait.ts"), "--record", log, ...step.command],
      { cwd: f.dir, env: recorderEnv, encoding: "utf8" });
    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(readFileSync(log + ".gate/exit", "utf8").trim(), readFileSync(log, "utf8").slice(-500)).toBe("0");
    const id = /runId=([a-f0-9]{64})/.exec(result.stdout)?.[1];
    expect(id).toBeDefined();
    ids.push(id!);
  }
  const push = () => spawnSync("bash", [".githooks/pre-push"], { cwd: f.dir, env: f.env, encoding: "utf8" });
  const before = f.calls().length;
  const first = push();
  expect(first.status, first.stderr).toBe(0);
  for (const id of ids) expect(first.stderr, first.stderr).toContain("runId=" + id);
  expect(f.calls().slice(before).map(call => call.args[0])).toEqual(["scripts/eslint-changes.ts"]);
  // A fresh prepared hook must retain the same coverage even after a
  // controller restart between checking the branch and opening Git.
  const head = f.git("rev-parse", "HEAD").toString().trim();
  const remote = "0".repeat(40);
  const ref = "refs/heads/lane";
  const receipt = path.join(logs, "prepared.json");
  const env: NodeJS.ProcessEnv = { ...f.env, LLV_GATE_PUBLICATION_RECEIPT: receipt, LLV_GATE_PUBLICATION_EPOCH: "1",
    LLV_GATE_PUBLICATION_ID: "final", LLV_GATE_PUBLICATION_FENCE: "owned", LLV_GATE_PUBLICATION_POLICY: "full",
    LLV_GATE_PUBLICATION_REF: ref, LLV_GATE_PUSH_HEAD: head, LLV_GATE_PUBLICATION_REMOTE_HEAD: remote };
  const prepare = spawnSync(process.execPath, ["scripts/local-gate.ts", "pre-push", "--publication-prepare"],
    { cwd: f.dir, env: { ...env, PATH: env.PATH!.slice(env.PATH!.indexOf(path.delimiter) + 1) }, encoding: "utf8" });
  expect(prepare.status, prepare.stderr).toBe(0);
  for (const id of ids) expect(prepare.stderr, prepare.stderr).toContain("runId=" + id);
  const transport = spawnSync("bash", [".githooks/pre-push"], { cwd: f.dir, env, encoding: "utf8",
    input: `HEAD ${head} ${ref} ${remote}\n` });
  expect(transport.status, transport.stderr).toBe(0);
  expect(transport.stderr).toContain("runId=" + ids[1]);
  expect(f.calls().slice(before).map(call => call.args[0])).toEqual(["scripts/eslint-changes.ts"]);
  writeFileSync(f.writablePath("example.ts"), "export const value = 3;\n");
  f.git("add", "example.ts");
  f.git("commit", "-m", "another change");
  const changed = push();
  expect(changed.status, changed.stderr).toBe(0);
  for (const id of ids) expect(changed.stderr).not.toContain(id);
}, 120_000);
