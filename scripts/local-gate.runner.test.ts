// The publication's admitted half sends "types" and "touched tests" through the
// gate runner's client. Each check gives the same verdict whether it ran here,
// on the runner, or here after the client declined; a run the runner started
// and lost is never a pass. The stub client below keeps the real client's
// contract (scripts/gate-runner/client.ts): a "here" decision file, the remote
// command's own exit code, or 75 with a no-verdict line. The real client
// against a stub runner is exercised by scripts/gate-runner/remoteHook.test.ts.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { RunnerNoVerdict, runnerPreference, runnerRoute, runSteps, type PushDeadline, type Prepared, type Step, type StepPasses } from "./local-gate";
import { decisiveRefusal, publicationDeadlineOnly } from "../src/lib/pipelines/publication";

const roots: string[] = [];
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const STUB_CLIENT = `
const fs = require("node:fs"), { spawnSync } = require("node:child_process");
const mode = process.env.STUB_RUNNER_MODE;
if (mode === "here") {
  fs.appendFileSync(process.env.STUB_RUNNER_DECISIONS, "here\\tthe runner is unavailable: ssh exited 255\\n");
  process.stderr.write("gate-runner: running here: the runner is unavailable: ssh exited 255\\n");
  fs.writeFileSync(process.env.LLV_GATE_RUNNER_DECISION, "here\\n");
  process.exit(0);
}
process.stderr.write("gate-runner: running on the gate runner (run 0123456789ab, tree 0123456789ab)\\n");
if (mode === "interrupted") {
  process.stdout.write("bun test v1.3.3\\n");
  process.stderr.write("gate-runner: no verdict: the connection to the runner was lost after 3 s; nothing was judged\\n");
  process.exit(75);
}
const run = spawnSync(process.argv[2], process.argv.slice(3), { stdio: "inherit", env: { ...process.env, CHECK_PLACE: "runner" } });
process.exit(run.status ?? 1);
`;

type Route = "local" | "runner" | "here" | "interrupted";
const deadline = (): PushDeadline => ({ at: Date.now() + 60_000, startedAt: Date.now() });

/** Runs one push-checks group whose steps print `output` and exit `code`,
 * routed as `route`; eslint never routes. */
async function judge(route: Route, steps: Step[], check: { output: string; code: number }) {
  const dir = mkdtempSync(path.join(tmpdir(), "gate-runner-route-")); roots.push(dir);
  const client = path.join(dir, "client.cjs"), decisions = path.join(dir, "decisions.log"), places = path.join(dir, "places.log");
  writeFileSync(client, STUB_CLIENT); writeFileSync(decisions, ""); writeFileSync(places, "");
  const script = `printf '%s %s\\n' "$1" "\${CHECK_PLACE:-here}" >> ${JSON.stringify(places)}; printf '%s\\n' ${JSON.stringify(check.output)}; exit ${check.code}`;
  const lines: string[] = [], passed: string[] = [];
  const passes: StepPasses = { reused: () => false, passed: step => { passed.push(step.name); } };
  const caller: NodeJS.ProcessEnv = { ...process.env, STUB_RUNNER_MODE: route, STUB_RUNNER_DECISIONS: decisions, LLV_GATE_RUNNER: "off" };
  const error = await runSteps("pre-push", steps, { root: dir, deadline: deadline(), logDir: dir, passes, say: said => lines.push(...said.split("\n")),
    prepare: (step): Prepared => {
      const command = ["/bin/sh", "-c", script, "check", step.name];
      const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: "test" };
      const remote = route === "local" ? undefined : runnerRoute(step.name, command, env, caller, "", client);
      return { command, env, ...(remote ? { remote } : {}) };
    } }).then(() => null, (caught: unknown) => caught);
  const placed = readFileSync(places, "utf8").split("\n").filter(Boolean);
  // What the gate reports, without the client's own placement lines and
  // timings; concurrent lanes report in either order.
  const verdict = lines.filter(line => !line.startsWith("gate-runner: ")).map(line => line.replace(/passed in \d+ s/, "passed")).sort();
  return { error, lines, verdict, passed, placed, decisions: readFileSync(decisions, "utf8") };
}

const group = (...names: string[]): Step[] => names.map(name => ({ name, command: [], group: "push checks", lane: name === "touched tests" ? "tests" : "types and lint" }));

test("a pass is the same verdict here, on the runner and after the client declines; only types and touched tests route", async () => {
  const steps = group("types", "eslint", "touched tests");
  const output = "touched-tests: 0 new failures, 0 pre-existing failures, 0 fixed, 0 removed/skipped, 0 flaky";
  const local = await judge("local", steps, { output, code: 0 });
  const runner = await judge("runner", steps, { output, code: 0 });
  const here = await judge("here", steps, { output, code: 0 });
  for (const result of [local, runner, here]) {
    expect(result.error).toBeNull();
    expect(result.passed.sort()).toEqual(["eslint", "touched tests", "types"]);
  }
  expect(runner.verdict).toEqual(local.verdict);
  expect(here.verdict).toEqual(local.verdict);
  expect(runner.placed.sort()).toEqual(["eslint here", "touched tests runner", "types runner"]);
  // Declined by the client: each routed step runs here once, its reason said and logged.
  expect(here.placed.sort()).toEqual(["eslint here", "touched tests here", "types here"]);
  expect(here.lines.filter(line => line === "gate-runner: running here: the runner is unavailable: ssh exited 255")).toHaveLength(2);
  expect(here.decisions.split("\n").filter(Boolean)).toHaveLength(2);

  // The routing decision itself: the caller's choice, the step set, and what the client receives.
  expect(runnerPreference({ NODE_ENV: "test" }, "linux")).toBe("off");
  expect(runnerPreference({ LLV_GATE_RUNNER: "off" }, "linux")).toBe("off");
  expect(runnerPreference({}, "darwin")).toBe("off");
  expect(runnerPreference({}, "linux")).toBe("");
  const stepEnv: Record<string, string> = { NODE_ENV: "test", HOME: "/sandbox/home", TMPDIR: "/sandbox/tmp", NODE_OPTIONS: "--max-old-space-size=11264", LLV_GATE_TEST_RUNNERS: "2" };
  const callerEnv: Record<string, string> = { HOME: "/caller/home", SSH_AUTH_SOCK: "/caller/agent", NODE_OPTIONS: "--inspect", CLAUDECODE: "1", LLV_GATE_RUNNER: "off", LLV_GATE_PLAN_HANDOFF: "{}" };
  for (const [step, runner] of [["eslint", ""], ["privacy", ""], ["types", "off"], ["types", undefined]] as const) {
    expect(runnerRoute(step, ["bunx", "tsc"], stepEnv, callerEnv, runner, "/c.ts", "/bun")).toBeUndefined();
  }
  const routed = runnerRoute("types", ["bunx", "tsc", "--noEmit"], stepEnv, callerEnv, "", "/c.ts", "/bun")!;
  expect(routed.command).toEqual(["/bun", "/c.ts", "bunx", "tsc", "--noEmit"]);
  expect(routed.env as Record<string, string | undefined>).toEqual({ HOME: "/caller/home", SSH_AUTH_SOCK: "/caller/agent", TMPDIR: "/sandbox/tmp", NODE_OPTIONS: "--max-old-space-size=11264", LLV_GATE_TEST_RUNNERS: "2" });
  expect(runnerRoute("touched tests", ["bun"], stepEnv, callerEnv, "runner-alias", "/c.ts", "/bun")!.env.LLV_GATE_RUNNER).toBe("runner-alias");
}, 60_000);

test("a failing check is the same refusal here, on the runner and after the client declines", async () => {
  const steps = group("types", "eslint");
  const output = "src/example.ts(1,7): error TS2322: Type 'string' is not assignable to type 'number'.";
  const results = await Promise.all((["local", "runner", "here"] as const).map(route => judge(route, steps, { output, code: 2 })));
  for (const result of results) {
    expect((result.error as Error).message).toBe('"types" failed: 2');
    expect(result.error).not.toBeInstanceOf(RunnerNoVerdict);
    expect(result.passed).not.toContain("types");
    expect(result.verdict).toContain("pre-push: types: failed (2)");
    expect(result.verdict.some(line => decisiveRefusal(line))).toBe(true);
    expect(publicationDeadlineOnly(result.lines.join("\n"))).toBe(false);
  }
  expect(results[1]!.verdict).toEqual(results[0]!.verdict);
  expect(results[2]!.verdict).toEqual(results[0]!.verdict);
}, 60_000);

test("an owned-process cleanup refusal from touched tests stays decisive wherever it ran", async () => {
  const steps = group("touched tests");
  const output = "touched-tests: owned test child guardian: surviving owned processes: 4242; gate error (blocking)";
  const results = await Promise.all((["local", "runner", "here"] as const).map(route => judge(route, steps, { output, code: 1 })));
  for (const result of results) {
    expect((result.error as Error).message).toBe('"touched tests" failed: 1');
    expect(result.passed).toEqual([]);
    expect(result.verdict).toContain(output);
    expect(result.verdict.some(line => decisiveRefusal(line))).toBe(true);
    expect(publicationDeadlineOnly(result.lines.join("\n"))).toBe(false);
  }
  expect(results[1]!.verdict).toEqual(results[0]!.verdict);
  expect(results[2]!.verdict).toEqual(results[0]!.verdict);
}, 60_000);

test("a run the runner started and lost is never a pass and never a refusal: the hook exits 75 for a retry", async () => {
  for (const steps of [group("types", "eslint"), [{ name: "touched tests", command: [] }]]) {
    const lost = await judge("interrupted", steps, { output: "never printed", code: 0 });
    expect(lost.error).toBeInstanceOf(RunnerNoVerdict);
    expect((lost.error as RunnerNoVerdict).code).toBe(75);
    expect(lost.passed).not.toContain(steps[0]!.name);
    // The command never ran here, and nothing the runner judged is reported.
    expect(lost.placed.filter(line => line.startsWith(steps[0]!.name))).toEqual([]);
    expect(lost.lines).toContain("gate-runner: no verdict: the connection to the runner was lost after 3 s; nothing was judged");
    expect(lost.lines.some(line => decisiveRefusal(line))).toBe(false);
    if (steps.length > 1) expect(lost.lines).toContain('pre-push: eslint: stopped when "types" had no verdict; nothing was judged');
    const ending = [...lost.lines, (lost.error as Error).message, "admitted checks exited 75"].join("\n");
    expect(publicationDeadlineOnly(ending)).toBe(true);
  }
}, 60_000);
