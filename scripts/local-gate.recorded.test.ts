import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ciPublicationPlan, gatePlan } from "./gate-plan";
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
  const env = { ...f.env, PATH: f.git("--exec-path").toString().trim() + path.delimiter + f.env.PATH,
    NODE_OPTIONS: "--max-old-space-size=11264", LC_CTYPE: "C.UTF-8" };
  const graph = gatePlan(f.dir, { profile: "pre-push" }, env);
  return { ...f, env, base: graph.base, steps: graph.checks.map(check => check.step) };
}

test("a privacy-only reservation leaves every other publication check outstanding", () => {
  const f = setup();
  expect(ciPublicationPlan(f.dir, undefined, f.env, true).checks.map(row => row.step.name)).toEqual(["privacy"]);
  expect(ciPublicationPlan(f.dir, undefined, f.env).checks.map(row => row.step.name)).toEqual(["privacy", "publication whitespace"]);
  expect(f.steps.map(step => step.name)).toContain("touched tests");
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
  expect(stepPasses(f.dir, f.base, f.steps, () => {}, { ...env, LLV_PRIVACY_KNOWN_VALUES: "changed" }).reused(privacy)).toBeFalse();
  const directory = path.join(f.dir, ".git/delegatus-gate/passes");
  for (const name of readdirSync(directory)) writeFileSync(path.join(directory, name), "{}");
  expect(open().reused(privacy)).toBeFalse();
  writeFileSync(f.writablePath("example.ts"), "export const value = 3;\n");
  finish("c".repeat(64));
  f.git("restore", "example.ts");
  expect(open().reused(privacy)).toBeFalse();
}, 30_000);

test("recorded types, added-line privacy and the complete comparator survive a new hook process", () => {
  const f = setup();
  const logs = mkdtempSync(path.join(tmpdir(), "check-logs-"));
  directories.push(logs);
  const ids = [];
  for (const name of ["types", "privacy", "touched tests"]) {
    const step = f.steps.find(item => item.name === name)!;
    const log = path.join(logs, name + ".log");
    const result = spawnSync(process.execPath, [path.join(root, "scripts/gate-wait.ts"), "--record", log, ...step.command],
      { cwd: f.dir, env: f.env, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(log + ".gate/exit", "utf8").trim()).toBe("0");
    const id = /runId=([a-f0-9]{64})/.exec(result.stdout)?.[1];
    expect(id).toBeDefined();
    ids.push(id!);
  }
  const push = () => spawnSync("bash", [".githooks/pre-push"], { cwd: f.dir, env: f.env, encoding: "utf8" });
  const before = f.calls().length;
  const first = push();
  expect(first.status, first.stderr).toBe(0);
  for (const id of ids) expect(first.stderr).toContain("runId=" + id);
  expect(f.calls().slice(before).map(call => call.args[0])).toEqual(["scripts/eslint-changes.ts"]);
  writeFileSync(f.writablePath("example.ts"), "export const value = 3;\n");
  f.git("add", "example.ts");
  f.git("commit", "-m", "another change");
  const changed = push();
  expect(changed.status, changed.stderr).toBe(0);
  for (const id of ids) expect(changed.stderr).not.toContain(id);
}, 120_000);
