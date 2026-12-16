// With dg-run enabled, the publication's admitted half sends "types" to the
// test machine through scripts/dg-run-step.ts; eslint, touched tests and the
// rest stay here. A check gives the same verdict wherever it ran, and a run
// without a remote verdict is never a pass, never a refusal and never repeated
// here. The stub dg-run below keeps dg-run's contract: `--json` receipt records
// on stderr, a result record with the remote exit status, 125 or a dropped
// connection without one, and `status`. It runs the wrapper's real remote
// script with a stub `bun` for the install.
import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { dgRunProject, dgRunRoute, dgRunSetting, RunnerNoVerdict, runnerPreference, runSteps, type PushDeadline, type Prepared, type Step, type StepPasses } from "./local-gate";
import { decisiveRefusal, publicationDeadlineOnly } from "../src/lib/pipelines/publication";

const roots: string[] = [];
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const JOB = "0123456789abcdef01234567";
const STUB_DG_RUN = `#!/bin/bash
record() { printf '{"host":"test-host","id":"${JOB}","project":"p","tree":"t","message":"%s"%s}\\n' "$1" "$2" >&2; }
case " $* " in
  *" --list "*) exit 0;;
  *" status "*) printf '{"action":"status","exit":0,"host":"test-host","id":"s","project":"p","tree":"t","message":"test-host, regular 2/2, light 2/2","last":{"id":"${JOB}","state":"interrupted"}}\\n' >&2; exit 0;;
esac
echo run >> "$STUB_DG_CALLS"
while [ "$1" != "--" ]; do shift; done; shift
record "requesting regular slot for project p, job ${JOB}"
record "waiting for an earlier eligible request, regular queue #2, waited 0s, job ${JOB}"
if [ "$STUB_DG_MODE" = refused ]; then echo "dg-run: connection refused" >&2; exit 125; fi
record "running on test-host, tree t, job ${JOB}"
if [ "$STUB_DG_MODE" = interrupted ]; then echo "partial output"; exit 255; fi
PATH="$STUB_REMOTE_BIN:$PATH" CHECK_PLACE=runner "$@"; status=$?
record "test-host, job ${JOB}, exit $status, worktree removed" ",\\"action\\":\\"run\\",\\"exit\\":$status"
exit $status
`;
const STUB_BUN = `#!/bin/sh
if [ "$STUB_DG_MODE" = install-fails ]; then echo "error: lockfile had changes, but lockfile is frozen" >&2; exit 1; fi
exit 0
`;

type Route = "local" | "remote" | "interrupted" | "refused" | "install-fails" | "missing";
const deadline = (): PushDeadline => ({ at: Date.now() + 60_000, startedAt: Date.now() });

/** Runs one push-checks group whose steps print `output` and exit `code`,
 * with dg-run behaving as `route`. */
async function judge(route: Route, steps: Step[], check: { output: string; code: number }) {
  const dir = mkdtempSync(path.join(tmpdir(), "gate-dg-run-route-")); roots.push(dir);
  spawnSync("git", ["init", "-q", dir]);
  const bin = path.join(dir, "remote-bin"), dgRun = path.join(dir, "dg-run"), calls = path.join(dir, "calls.log"), places = path.join(dir, "places.log");
  mkdirSync(bin);
  writeFileSync(dgRun, STUB_DG_RUN); chmodSync(dgRun, 0o755);
  writeFileSync(path.join(bin, "bun"), STUB_BUN); chmodSync(path.join(bin, "bun"), 0o755);
  writeFileSync(calls, ""); writeFileSync(places, "");
  const script = `printf '%s %s %s\\n' "$1" "\${CHECK_PLACE:-here}" "\${LLV_VIEWER_CONTROL_URL:-unset}" >> ${JSON.stringify(places)}; printf '%s\\n' ${JSON.stringify(check.output)}; exit ${check.code}`;
  const lines: string[] = [], passed: string[] = [];
  const passes: StepPasses = { reused: () => false, passed: step => { passed.push(step.name); } };
  const caller: Record<string, string | undefined> = { ...process.env, LLV_VIEWER_CONTROL_URL: undefined, STUB_DG_MODE: route, STUB_DG_CALLS: calls, STUB_REMOTE_BIN: bin, LLV_GATE_RUNNER: "off" };
  let reports = 0;
  const error = await runSteps("pre-push", steps, { root: dir, deadline: deadline(), logDir: dir, passes, say: said => lines.push(...said.split("\n")),
    prepare: (step): Prepared => {
      const command = ["/bin/sh", "-c", script, "check", step.name];
      const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: "test", TMPDIR: dir };
      delete env.LLV_VIEWER_CONTROL_URL;
      const routed = route === "local" ? undefined : dgRunRoute(step.name, command, env, caller,
        { runner: "", setting: { prefix: "gate" }, branch: "pipeline/task-x", dgRun: route === "missing" ? undefined : dgRun, report: path.join(dir, `report-${++reports}.json`) },
        path.join(import.meta.dir, "dg-run-step.ts"));
      // Retries keep their order and count; only their pauses shrink.
      routed?.command.splice(2, 0, "--pauses", "0,0");
      return routed ? { command: routed.command, env: routed.env, remote: routed.remote } : { command, env };
    } }).then(() => null, (caught: unknown) => caught);
  const placed = readFileSync(places, "utf8").split("\n").filter(Boolean);
  // What the gate reports, without the wrapper's own lines, its receipt and
  // timings; concurrent lanes report in either order.
  const verdict = lines.filter(line => !line.startsWith("gate-runner: ") && !line.includes("test machine receipt"))
    .map(line => line.replace(/passed in \d+ s/, "passed")).sort();
  return { error, lines, verdict, passed, placed, attempts: readFileSync(calls, "utf8").split("\n").filter(Boolean).length };
}

const group = (...names: string[]): Step[] => names.map(name => ({ name, command: [], group: "push checks", lane: name === "touched tests" ? "tests" : "types and lint" }));

test("a pass is the same verdict here and on the test machine; only types goes there, with its receipt", async () => {
  const steps = group("types", "eslint", "touched tests");
  const output = "touched-tests: 0 new failures, 0 pre-existing failures, 0 fixed, 0 removed/skipped, 0 flaky";
  const local = await judge("local", steps, { output, code: 0 });
  const remote = await judge("remote", steps, { output, code: 0 });
  for (const result of [local, remote]) {
    expect(result.error).toBeNull();
    expect(result.passed.sort()).toEqual(["eslint", "touched tests", "types"]);
  }
  expect(remote.verdict).toEqual(local.verdict);
  // On the test machine types ran once, isolated, with the Viewer control URL on a closed port.
  expect(remote.placed.sort()).toEqual(["eslint here unset", "touched tests here unset", "types runner http://127.0.0.1:1"]);
  expect(remote.attempts).toBe(1);
  expect(remote.lines).toContain(`pre-push: types: test machine receipt: dg-run job ${JOB}, exit 0, status test-host, job ${JOB}, exit 0, worktree removed`);

  // The routing decision itself.
  expect(runnerPreference({ NODE_ENV: "test" }, "linux")).toBe("off");
  expect(runnerPreference({ LLV_GATE_RUNNER: "off" }, "linux")).toBe("off");
  expect(runnerPreference({}, "darwin")).toBe("off");
  expect(runnerPreference({}, "linux")).toBe("");
  expect(dgRunSetting(undefined)).toBeUndefined();
  expect(dgRunSetting('{"ssh":"runner-alias"}')).toBeUndefined();
  expect(dgRunSetting('{"dgRun":{"project":"bad name"}}')).toBeUndefined();
  expect(dgRunSetting('{"dgRun":true}')).toEqual({ prefix: "delegatus-gate" });
  expect(dgRunSetting('{"ssh":"runner-alias","dgRun":{"project":"lane-gate"}}')).toEqual({ prefix: "lane-gate" });
  expect(dgRunProject("gate", "pipeline/task-ba31306c", "types")).toBe("gate-pipeline-task-ba31306c-types");
  expect(dgRunProject("gate", "", "types")).toBe("gate-detached-types");
  const long = dgRunProject("gate", `pipeline/${"x".repeat(120)}`, "types");
  expect(long).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/);
  expect(long).not.toBe(dgRunProject("gate", `pipeline/${"x".repeat(121)}`, "types"));
  const stepEnv: Record<string, string> = { NODE_ENV: "test", HOME: "/sandbox/home", TMPDIR: "/sandbox/tmp", LLV_CPU_WAIT_ROOTS: '["/sandbox/wait"]', NODE_OPTIONS: "--max-old-space-size=11264" };
  const callerEnv: Record<string, string> = { HOME: "/caller/home", SSH_AUTH_SOCK: "/caller/agent", LLV_GATE_RUNNER: "off", LLV_GATE_PLAN_HANDOFF: "{}", NODE_ENV: "production" };
  const route = { runner: "", setting: { prefix: "gate" }, branch: "lane", dgRun: "/bin/dg-run", report: "/sandbox/report.json" };
  for (const step of ["eslint", "touched tests", "privacy", "Linux tests"]) expect(dgRunRoute(step, ["x"], stepEnv, callerEnv, route, "/w.ts", "/bun")).toBeUndefined();
  expect(dgRunRoute("types", ["x"], stepEnv, callerEnv, { ...route, runner: "off" }, "/w.ts", "/bun")).toBeUndefined();
  expect(dgRunRoute("types", ["x"], stepEnv, callerEnv, { ...route, runner: undefined }, "/w.ts", "/bun")).toBeUndefined();
  expect(dgRunRoute("types", ["x"], stepEnv, callerEnv, { ...route, setting: undefined }, "/w.ts", "/bun")).toBeUndefined();
  const routed = dgRunRoute("types", ["bunx", "tsc", "--noEmit"], stepEnv, callerEnv, route, "/w.ts", "/bun")!;
  expect(routed.command).toEqual(["/bun", "/w.ts", "--dg-run", "/bin/dg-run", "--project", "gate-lane-types", "--report", "/sandbox/report.json", "--", "env", "NODE_OPTIONS=--max-old-space-size=11264", "bunx", "tsc", "--noEmit"]);
  expect(routed.env as Record<string, string | undefined>).toEqual({ HOME: "/caller/home", SSH_AUTH_SOCK: "/caller/agent", LLV_GATE_RUNNER: "off", TMPDIR: "/sandbox/tmp", LLV_CPU_WAIT_ROOTS: '["/sandbox/wait"]' });
}, 60_000);

test("a failing check is the same refusal here and on the test machine", async () => {
  const steps = group("types", "eslint");
  const output = "src/example.ts(1,7): error TS2322: Type 'string' is not assignable to type 'number'.";
  const results = await Promise.all((["local", "remote"] as const).map(route => judge(route, steps, { output, code: 2 })));
  for (const result of results) {
    expect((result.error as Error).message).toBe('"types" failed: 2');
    expect(result.error).not.toBeInstanceOf(RunnerNoVerdict);
    expect(result.passed).not.toContain("types");
    expect(result.verdict).toContain("pre-push: types: failed (2)");
    expect(result.verdict).toContain(output);
    expect(result.verdict.some(line => decisiveRefusal(line))).toBe(true);
    expect(publicationDeadlineOnly(result.lines.join("\n"))).toBe(false);
  }
  expect(results[1]!.verdict).toEqual(results[0]!.verdict);
}, 60_000);

test("an owned-process cleanup refusal stays decisive wherever it ran, and touched tests never leave", async () => {
  const output = "owned runner: surviving owned processes: 4242; gate error (blocking)";
  const results = await Promise.all((["local", "remote"] as const).map(route => judge(route, group("types"), { output, code: 1 })));
  for (const result of results) {
    expect((result.error as Error).message).toBe('"types" failed: 1');
    expect(result.passed).toEqual([]);
    expect(result.verdict).toContain(output);
    expect(result.verdict.some(line => decisiveRefusal(line))).toBe(true);
    expect(publicationDeadlineOnly(result.lines.join("\n"))).toBe(false);
  }
  expect(results[1]!.verdict).toEqual(results[0]!.verdict);
  expect(results[1]!.placed).toEqual(["types runner http://127.0.0.1:1"]);
  const tests = await judge("remote", group("touched tests"), { output: `touched-tests: ${output}`, code: 1 });
  expect(tests.placed).toEqual(["touched tests here unset"]);
  expect(tests.attempts).toBe(0);
  expect(tests.verdict.some(line => decisiveRefusal(line))).toBe(true);
}, 60_000);

test("without a remote verdict the hook names the cause and exits 75; nothing passes and nothing runs here instead", async () => {
  for (const [route, attempts, cause] of [
    ["interrupted", 3, `dg-run exited 255 without a result record (last: running on test-host, tree t, job ${JOB}); test-host, regular 2/2, light 2/2; last job ${JOB} interrupted`],
    ["refused", 3, `dg-run exited 125 without a result record (last: waiting for an earlier eligible request, regular queue #2, waited 0s, job ${JOB})`],
    ["install-fails", 1, "bun install --frozen-lockfile exited 1"],
    ["missing", 0, "dg-run is not installed on this machine"],
  ] as const) {
    const lost = await judge(route, group("types", "eslint"), { output: "never printed", code: 0 });
    expect(lost.error).toBeInstanceOf(RunnerNoVerdict);
    expect((lost.error as RunnerNoVerdict).code).toBe(75);
    expect((lost.error as Error).message).toStartWith('gate-runner: no verdict: remote-runner-unavailable: "types": ');
    expect((lost.error as Error).message).toContain(cause);
    expect(lost.passed).not.toContain("types");
    // Transport failures retry on dg-run; a failed setup or a missing dg-run does not.
    expect(lost.attempts).toBe(attempts);
    // The command never ran here or there, and nothing was judged.
    expect(lost.placed.filter(line => line.startsWith("types"))).toEqual([]);
    expect(lost.lines.some(line => line.startsWith("gate-runner: no verdict: remote-runner-unavailable: "))).toBe(true);
    expect(lost.lines.some(line => decisiveRefusal(line))).toBe(false);
    expect(lost.lines).toContain('pre-push: eslint: stopped when "types" had no verdict; nothing was judged');
    const ending = [...lost.lines, (lost.error as Error).message, "admitted checks exited 75"].join("\n");
    expect(publicationDeadlineOnly(ending)).toBe(true);
  }
}, 120_000);
