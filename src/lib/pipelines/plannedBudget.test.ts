import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { plannedPublicationBudget } from "./plannedBudget";
import type { ExecPort, ExecResult } from "@/lib/workflows/provision";

let worktree = "";
beforeEach(() => {
  worktree = fs.mkdtempSync(path.join(os.tmpdir(), "planned-budget-"));
  fs.mkdirSync(path.join(worktree, "scripts"));
});
afterEach(() => fs.rmSync(worktree, { recursive: true, force: true }));

function gate(capability: number | undefined): void {
  fs.writeFileSync(path.join(worktree, "scripts/local-gate.ts"), "// gate\n");
  fs.writeFileSync(path.join(worktree, "scripts/local-gate-capabilities.json"), JSON.stringify({ publicationPlanBudget: capability }));
}
async function ask(answer: Partial<ExecResult>) {
  const calls: { command: string; args: string[]; cwd: string; timeoutMs?: number }[] = [];
  const exec: ExecPort = async (command, args, cwd, _env, options) => {
    calls.push({ command, args, cwd, timeoutMs: options?.timeoutMs });
    return { code: 0, stdout: "", stderr: "", ...answer };
  };
  return { budget: await plannedPublicationBudget(worktree, exec, "bun-container", { NODE_ENV: "test" }), calls };
}

test("the branch's own gate answers in a bounded child", async () => {
  gate(1);
  const { budget, calls } = await ask({ stdout: 'notice\n{"requiredMs":1260000,"overCap":"size"}\n' });
  expect(budget).toEqual({ requiredMs: 1_260_000, overCap: "size" });
  expect(calls).toEqual([{ command: "bun-container", args: ["scripts/local-gate.ts", "push-budget"], cwd: worktree, timeoutMs: 120_000 }]);
});

test("an older gate is planned by the Viewer's gate, and a repository without one keeps the path rule", async () => {
  gate(undefined);
  const older = await ask({ stdout: '{"requiredMs":60000}' });
  expect(older.budget).toEqual({ requiredMs: 60_000 });
  expect(older.calls[0]!.args).toEqual([path.join(process.cwd(), "scripts/local-gate.ts"), "push-budget"]);
  expect(older.calls[0]!.cwd).toBe(worktree);
  fs.rmSync(path.join(worktree, "scripts/local-gate.ts"));
  const none = await ask({ stdout: '{"requiredMs":60000}' });
  expect(none).toEqual({ budget: null, calls: [] });
});

test.each([
  ["a failed plan", { code: 1, stdout: '{"requiredMs":60000}' }],
  ["a timed out plan", { code: null, stderr: "command timed out" }],
  ["no output", { stdout: "" }],
  ["damaged output", { stdout: "{" }],
  ["a negative need", { stdout: '{"requiredMs":-1}' }],
  ["a need that is no number", { stdout: '{"requiredMs":"60000"}' }],
  ["an empty answer", { stdout: "null" }],
] as const)("%s leaves the budget to the changed paths", async (_label, answer) => {
  gate(1);
  expect((await ask(answer)).budget).toBeNull();
});
