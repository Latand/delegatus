// With dg-run enabled, the publication's admitted half sends types, eslint
// and touched tests to the test machine through scripts/dg-run-step.ts. A check
// gives the same verdict wherever it ran; a run without a remote verdict is
// never a pass, never a refusal and never repeated here; a privacy refusal
// sends nothing and fails the step.
//
// The fixture is a small repository with a base commit on origin/main and a
// lane commit on top. The stub dg-run keeps dg-run's contract: `--list` shows
// the tracked files, a run copies them into a fresh directory, prints `--json`
// receipt records on stderr and a result record with the command's exit
// status, or ends without one (125, a dropped connection, the queue timeout
// line after `--queue-timeout` seconds), and `status` reports the last
// attempt. It runs the
// wrapper's real remote script there, which rebuilds the base and the head
// with Git; only `bun install` is a stub. The privacy verdict is injected
// through the wrapper's dependencies; the real scan is the SSH client's.
import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { dgRunProject, dgRunRoute, dgRunSetting, RunnerNoVerdict, runnerPreference, runSteps, stepPlace, type PushDeadline, type Prepared, type Step, type StepPasses } from "./local-gate";
import { decisiveRefusal, publicationDeadlineOnly } from "../src/lib/pipelines/publication";
import { launchBudgets } from "./dg-run-step";

const roots: string[] = [];
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const JOB = "0123456789abcdef01234567";
const STUB_DG_RUN = `#!/bin/bash
record() { printf '{"host":"test-host","id":"${JOB}","project":"p","tree":"t","message":"%s"%s}\\n' "$1" "$2" >&2; }
src=$PWD list= status= queue= timeout=
while [ $# -gt 0 ]; do
  case "$1" in
    -C) src=$2; shift 2;;
    --queue-timeout) queue=$2; shift 2;;
    --timeout) timeout=$2; shift 2;;
    -p|--cache) shift 2;;
    --list) list=1; shift;;
    status) status=1; shift;;
    --) shift; break;;
    *) shift;;
  esac
done
if [ -n "$list" ]; then echo list >> "$STUB_DG_CALLS"; git -C "$src" ls-files; exit 0; fi
if [ -n "$status" ]; then echo status >> "$STUB_DG_CALLS"; printf '{"action":"status","exit":0,"host":"test-host","id":"s","project":"p","tree":"t","message":"test-host, regular 2/2, light 2/2","last":{"id":"${JOB}","state":"interrupted"}}\\n' >&2; exit 0; fi
echo "run queue=$queue timeout=$timeout" >> "$STUB_DG_CALLS"
record "requesting regular slot for project p, job ${JOB}"
record "waiting for an earlier eligible request, regular queue #2, waited 0s, job ${JOB}"
case "$STUB_DG_MODE" in
  refused) echo "dg-run: connection refused" >&2; exit 125;;
  busy) sleep "$queue"; echo "dg-run: job ${JOB}: regular queue timeout after \${queue}s, command did not start" >&2; exit 125;;
esac
record "running on test-host, tree t, job ${JOB}" ',"queue_seconds":0'
case "$STUB_DG_MODE" in
  interrupted) echo "partial output"; exit 255;;
  slow) trap 'exit 130' INT; while :; do sleep 0.05; done;;
esac
remote=$(mktemp -d)
git -C "$src" ls-files -z | tar -C "$src" --null -T - -cf - | tar -C "$remote" -xf -
(cd "$remote" && PATH="$STUB_REMOTE_BIN:$PATH" CHECK_PLACE=runner "$@"); status=$?
rm -rf "$remote"
record "test-host, job ${JOB}, exit $status, worktree removed" ",\\"action\\":\\"run\\",\\"exit\\":$status,\\"queue_seconds\\":0"
exit $status
`;
const STUB_BUN = `#!/bin/sh
if [ "$STUB_DG_MODE" = install-fails ]; then echo "error: lockfile had changes, but lockfile is frozen" >&2; exit 1; fi
exit 0
`;
// Some machines put an rm guard ahead of the real rm: a recursive delete of a
// directory that holds $HOME is refused with a line on stderr.
const STUB_RM = `#!/bin/sh
for arg do
  case "$arg" in -*) continue;; esac
  case "$HOME/" in "$arg"/*) echo "rm-guard: refused to delete '$arg'" >&2; exit 1;; esac
done
exec /bin/rm "$@"
`;
const PRIVACY_LINE = "PRIVACY GATE: FAIL notes.md:1 transcript_content";
const entry = (calls: string) => `import { main } from ${JSON.stringify(path.join(import.meta.dir, "dg-run-step.ts"))};
import { appendFileSync } from "node:fs";
const mode = process.env.STUB_PRIVACY;
process.exit(await main(process.argv.slice(2), process.env, process.cwd(), { privacy: async () => {
  appendFileSync(${JSON.stringify(calls)}, "privacy\\n");
  if (mode === "refuse") return { ok: false, line: ${JSON.stringify(PRIVACY_LINE)} };
  if (mode === "unfinished") return { ok: false, line: "it did not finish within 30 s (the push deadline less a minute)", unfinished: true };
  return { ok: true };
} }));
`;

type Route = "local" | "remote" | "interrupted" | "refused" | "busy" | "slow" | "install-fails" | "missing";
const git = (cwd: string, ...args: string[]) => {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@invalid" } });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
};

/** A lane checkout: a base on origin/main, then a commit that changes a file,
 * deletes one and adds a test. */
function fixture(dir: string) {
  const repo = path.join(dir, "repo");
  mkdirSync(path.join(repo, "scripts", "gate-runner"), { recursive: true });
  git(dir, "init", "-q", repo);
  writeFileSync(path.join(repo, "scripts", "gate-slot.sh"), "#!/bin/bash\n");
  writeFileSync(path.join(repo, "scripts", "gate-runner", "README"), "runner\n");
  writeFileSync(path.join(repo, "a.txt"), "base\n");
  writeFileSync(path.join(repo, "gone.txt"), "deleted by the lane\n");
  git(repo, "add", "-A"); git(repo, "commit", "-q", "-m", "base");
  const base = git(repo, "rev-parse", "HEAD");
  git(repo, "update-ref", "refs/remotes/origin/main", base);
  writeFileSync(path.join(repo, "a.txt"), "lane\n");
  writeFileSync(path.join(repo, "lane.test.ts"), "test('x', () => {});\n");
  git(repo, "rm", "-q", "gone.txt");
  git(repo, "add", "-A"); git(repo, "commit", "-q", "-m", "lane");
  return { repo, base, baseTree: git(repo, "rev-parse", `${base}^{tree}`) };
}

/** Runs one push-checks group whose steps print `output` and exit `code`,
 * with dg-run behaving as `route` and the privacy gate answering `privacy`. */
async function judge(route: Route, steps: Step[], check: { output: string; code: number }, privacy: "pass" | "refuse" | "unfinished" = "pass", deadlineMs = 60_000) {
  const dir = mkdtempSync(path.join(tmpdir(), "gate-dg-run-route-")); roots.push(dir);
  const { repo, base, baseTree } = fixture(dir);
  const bin = path.join(dir, "remote-bin"), dgRun = path.join(dir, "dg-run"), calls = path.join(dir, "calls.log"), places = path.join(dir, "places.log");
  const wrapper = path.join(dir, "entry.ts");
  mkdirSync(bin);
  writeFileSync(dgRun, STUB_DG_RUN); chmodSync(dgRun, 0o755);
  writeFileSync(path.join(bin, "bun"), STUB_BUN); chmodSync(path.join(bin, "bun"), 0o755);
  writeFileSync(path.join(bin, "rm"), STUB_RM); chmodSync(path.join(bin, "rm"), 0o755);
  writeFileSync(wrapper, entry(calls));
  writeFileSync(calls, ""); writeFileSync(places, "");
  // Each check names where it ran, whether it was isolated, and which tree its
  // base argument names in the repository it sees.
  const script = `printf '%s %s %s %s\\n' "$1" "\${CHECK_PLACE:-here}" "\${LLV_VIEWER_CONTROL_URL:-unset}" "$(git rev-parse -q --verify "$2^{tree}" 2>/dev/null || echo no-base)" >> ${JSON.stringify(places)}; printf '%s\\n' ${JSON.stringify(check.output)}; exit ${check.code}`;
  const lines: string[] = [], passed: string[] = [];
  const passes: StepPasses = { reused: () => false, passed: step => { passed.push(step.name); } };
  const caller: Record<string, string | undefined> = { ...process.env, LLV_VIEWER_CONTROL_URL: undefined, STUB_DG_MODE: route, STUB_DG_CALLS: calls,
    STUB_REMOTE_BIN: bin, STUB_PRIVACY: privacy, LLV_GATE_RUNNER: "off" };
  let reports = 0;
  const started = Date.now();
  const deadline: PushDeadline = { at: started + deadlineMs, startedAt: started };
  const error = await runSteps("pre-push", steps, { root: repo, deadline, logDir: dir, passes, say: said => lines.push(...said.split("\n")),
    prepare: (step, until): Prepared => {
      const command = ["/bin/sh", "-c", script, "check", step.name, base];
      const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: "test", TMPDIR: dir };
      delete env.LLV_VIEWER_CONTROL_URL;
      const routed = route === "local" ? undefined : dgRunRoute(step.name, command, env, caller,
        { runner: "", setting: { prefix: "gate" }, branch: "pipeline/task-x", dgRun: route === "missing" ? undefined : dgRun, report: path.join(dir, `report-${++reports}.json`), base, deadline: until },
        wrapper);
      // Retries keep their order and count; only their pauses shrink.
      routed?.command.splice(2, 0, "--pauses", "0,0");
      return routed ? { command: routed.command, env: routed.env, remote: routed.remote } : { command, env };
    } }).then(() => null, (caught: unknown) => caught);
  const placed = readFileSync(places, "utf8").split("\n").filter(Boolean);
  // What the gate reports, without the wrapper's own lines, its receipt and
  // timings; concurrent lanes report in either order.
  const verdict = lines.filter(line => !line.startsWith("gate-runner: ") && !line.includes("test machine receipt"))
    .map(line => line.replace(/passed in \d+ s/, "passed")).sort();
  const log = readFileSync(calls, "utf8").split("\n").filter(Boolean);
  const runs = log.filter(call => call.startsWith("run "));
  return { error, lines, verdict, passed, placed, baseTree, log, runs, attempts: runs.length, elapsed: Date.now() - started, deadline: deadline.at };
}

const group = (...names: string[]): Step[] => names.map(name => ({ name, command: [], group: "push checks", lane: name === "touched tests" ? "tests" : "types and lint" }));

test("a pass is the same verdict here and on the test machine, which rebuilds the base for eslint and touched tests", async () => {
  const steps = group("types", "eslint", "touched tests");
  const output = "touched-tests: 0 new failures, 0 pre-existing failures, 0 fixed, 0 removed/skipped, 0 flaky";
  const local = await judge("local", steps, { output, code: 0 });
  const remote = await judge("remote", steps, { output, code: 0 });
  for (const result of [local, remote]) {
    expect(result.error).toBeNull();
    expect(result.passed.sort()).toEqual(["eslint", "touched tests", "types"]);
  }
  expect(remote.verdict).toEqual(local.verdict);
  expect(local.placed.sort()).toEqual(["eslint", "touched tests", "types"].map(step => `${step} here unset ${local.baseTree}`));
  // Each step ran once there, isolated; eslint and touched tests see the
  // lane's own base tree under the rebuilt base commit. Types gets no base.
  expect(remote.placed.sort()).toEqual([`eslint runner http://127.0.0.1:1 ${remote.baseTree}`, `touched tests runner http://127.0.0.1:1 ${remote.baseTree}`, "types runner http://127.0.0.1:1 no-base"]);
  expect(remote.attempts).toBe(3);
  // The privacy gate answered before anything was listed or sent.
  expect(remote.log.indexOf("privacy")).toBeLessThan(remote.log.indexOf("list"));
  expect(remote.log.filter(call => call === "privacy")).toHaveLength(3);
  expect(remote.lines.filter(line => line.includes(`test machine receipt: dg-run job ${JOB}, queued 0s, exit 0, status test-host, job ${JOB}, exit 0, worktree removed`) && line.includes("queued 0s"))).toHaveLength(3);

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
  expect(dgRunProject("gate", "pipeline/task-ba31306c", "touched tests")).toBe("gate-pipeline-task-ba31306c-touched-tests");
  expect(dgRunProject("gate", "", "types")).toBe("gate-detached-types");
  const long = dgRunProject("gate", `pipeline/${"x".repeat(120)}`, "types");
  expect(long).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/);
  expect(long).not.toBe(dgRunProject("gate", `pipeline/${"x".repeat(121)}`, "types"));
  for (const step of ["privacy", "staged whitespace", "frozen install", "supply chain"]) expect(stepPlace(step)).not.toBe("test machine");
  const stepEnv: Record<string, string> = { NODE_ENV: "test", HOME: "/sandbox/home", TMPDIR: "/sandbox/tmp", LLV_CPU_WAIT_ROOTS: '["/sandbox/wait"]',
    NODE_OPTIONS: "--max-old-space-size=11264", LLV_GATE_TEST_RUNNERS: "2", LLV_STATE_DIR: "/sandbox/state" };
  const callerEnv: Record<string, string> = { HOME: "/caller/home", SSH_AUTH_SOCK: "/caller/agent", LLV_GATE_RUNNER: "off", LLV_GATE_PLAN_HANDOFF: "{}", NODE_ENV: "production" };
  const base = "b".repeat(40);
  const route = { runner: "", setting: { prefix: "gate" }, branch: "lane", dgRun: "/bin/dg-run", report: "/sandbox/report.json", base };
  for (const step of ["privacy", "frozen install", "Linux tests"]) expect(dgRunRoute(step, ["x"], stepEnv, callerEnv, route, "/w.ts", "/bun")).toBeUndefined();
  expect(dgRunRoute("types", ["x"], stepEnv, callerEnv, { ...route, runner: "off" }, "/w.ts", "/bun")).toBeUndefined();
  expect(dgRunRoute("types", ["x"], stepEnv, callerEnv, { ...route, runner: undefined }, "/w.ts", "/bun")).toBeUndefined();
  expect(dgRunRoute("types", ["x"], stepEnv, callerEnv, { ...route, setting: undefined }, "/w.ts", "/bun")).toBeUndefined();
  const forwarded = ["env", "NODE_OPTIONS=--max-old-space-size=11264", "LLV_GATE_TEST_RUNNERS=2"];
  const types = dgRunRoute("types", ["bunx", "tsc", "--noEmit"], stepEnv, callerEnv, route, "/w.ts", "/bun")!;
  expect(types.command).toEqual(["/bun", "/w.ts", "--dg-run", "/bin/dg-run", "--project", "gate-lane-types", "--report", "/sandbox/report.json", "--", ...forwarded, "bunx", "tsc", "--noEmit"]);
  expect(types.env as Record<string, string | undefined>).toEqual({ HOME: "/caller/home", SSH_AUTH_SOCK: "/caller/agent", LLV_GATE_RUNNER: "off", TMPDIR: "/sandbox/tmp", LLV_CPU_WAIT_ROOTS: '["/sandbox/wait"]' });
  const lint = ["bun", "scripts/eslint-changes.ts", "--base", base, "src/a.ts"];
  expect(dgRunRoute("eslint", lint, stepEnv, callerEnv, route, "/w.ts", "/bun")!.command)
    .toEqual(["/bun", "/w.ts", "--dg-run", "/bin/dg-run", "--project", "gate-lane-eslint", "--light", "--base", base, "--report", "/sandbox/report.json", "--", ...forwarded, ...lint]);
  const tests = (count: number) => ["bun", "scripts/local-gate-tests.ts", "--base", base, ...Array.from({ length: count }, (_, at) => `src/t${at}.test.ts`)];
  expect(dgRunRoute("touched tests", tests(3), stepEnv, callerEnv, route, "/w.ts", "/bun")!.command).toContain("--light");
  expect(dgRunRoute("touched tests", tests(4), stepEnv, callerEnv, route, "/w.ts", "/bun")!.command).not.toContain("--light");
  // A finite push deadline reaches the wrapper with the step's execution reserve.
  const bounded = dgRunRoute("types", ["bunx", "tsc", "--noEmit"], stepEnv, callerEnv, { ...route, deadline: 1_234_567.8 }, "/w.ts", "/bun")!.command;
  expect(bounded.slice(bounded.indexOf("--deadline"), bounded.indexOf("--deadline") + 4)).toEqual(["--deadline", "1234567", "--reserve", String(8 * 60_000)]);
  expect(dgRunRoute("types", ["x"], stepEnv, callerEnv, { ...route, deadline: Infinity }, "/w.ts", "/bun")!.command).not.toContain("--deadline");
}, 120_000);

test("a failing check is the same refusal here and on the test machine", async () => {
  const steps = group("types");
  const output = "src/example.ts(1,7): error TS2322: Type 'string' is not assignable to type 'number'.";
  const results = await Promise.all((["local", "remote"] as const).map(route => judge(route, steps, { output, code: 2 })));
  for (const result of results) {
    expect((result.error as Error).message).toBe('"types" failed: 2');
    expect(result.error).not.toBeInstanceOf(RunnerNoVerdict);
    expect(result.passed).toEqual([]);
    expect(result.verdict).toContain("pre-push: types: failed (2)");
    expect(result.verdict).toContain(output);
    expect(result.verdict.some(line => decisiveRefusal(line))).toBe(true);
    expect(publicationDeadlineOnly(result.lines.join("\n"))).toBe(false);
  }
  expect(results[1]!.verdict).toEqual(results[0]!.verdict);
}, 120_000);

test("an owned-process cleanup refusal from touched tests is the same decisive refusal here and on the test machine", async () => {
  const output = "touched-tests: owned runner: surviving owned processes: 4242; gate error (blocking)";
  const results = await Promise.all((["local", "remote"] as const).map(route => judge(route, group("touched tests"), { output, code: 1 })));
  for (const result of results) {
    expect((result.error as Error).message).toBe('"touched tests" failed: 1');
    expect(result.passed).toEqual([]);
    expect(result.verdict).toContain(output);
    expect(result.verdict.some(line => decisiveRefusal(line))).toBe(true);
    expect(publicationDeadlineOnly(result.lines.join("\n"))).toBe(false);
  }
  expect(results[1]!.verdict).toEqual(results[0]!.verdict);
  expect(results[1]!.placed).toEqual([`touched tests runner http://127.0.0.1:1 ${results[1]!.baseTree}`]);
}, 120_000);

test("without a remote verdict the hook reads the runner's status, retries where it can and ends with a named cause; nothing runs here", async () => {
  for (const [route, attempts, cause] of [
    ["interrupted", 3, `dg-run exited 255 without a result record (last: running on test-host, tree t, job ${JOB}); test-host, regular 2/2, light 2/2; last job ${JOB} interrupted`],
    ["refused", 3, `dg-run exited 125 without a result record (last: waiting for an earlier eligible request, regular queue #2, waited 0s, job ${JOB}); test-host, regular 2/2, light 2/2`],
    ["install-fails", 1, "bun install --frozen-lockfile exited 1"],
    ["missing", 0, "dg-run is not installed on this machine"],
  ] as const) {
    const lost = await judge(route, group("types"), { output: "never printed", code: 0 });
    expect(lost.error).toBeInstanceOf(RunnerNoVerdict);
    expect((lost.error as RunnerNoVerdict).code).toBe(75);
    expect((lost.error as Error).message).toStartWith('gate-runner: no verdict: remote-runner-unavailable: "types": ');
    expect((lost.error as Error).message).toContain(cause);
    expect(lost.passed).toEqual([]);
    // Transport failures retry; the rest do not. Each attempt without a verdict reads the status.
    expect(lost.attempts).toBe(attempts);
    expect(lost.log.filter(call => call === "status")).toHaveLength(attempts);
    // The command never ran, here or there, and nothing was judged.
    expect(lost.placed).toEqual([]);
    expect(lost.lines.some(line => line.startsWith("gate-runner: no verdict: remote-runner-unavailable: "))).toBe(true);
    expect(lost.lines.some(line => decisiveRefusal(line))).toBe(false);
    const ending = [...lost.lines, (lost.error as Error).message, "admitted checks exited 75"].join("\n");
    expect(publicationDeadlineOnly(ending)).toBe(true);
  }
}, 120_000);

test("dg-run's queue and execution budgets come from the publication deadline; a queue timeout or the deadline is a named verdict and nothing runs here", async () => {
  const budgets = (run: string) => { const [, queue, timeout] = /^run queue=(\d+) timeout=(\d+)$/.exec(run)!; return { queue: Number(queue) * 1000, timeout: Number(timeout) * 1000 }; };
  // A slot that never comes: the queue budget leaves room for execution, and
  // the queue timeout's own line names how long it waited.
  const busy = await judge("busy", group("types"), { output: "never printed", code: 0 }, "pass", 10_000);
  expect((busy.error as Error).message).toMatch(/^gate-runner: no verdict: remote-runner-queue-timeout: "types": waited [1-9]\d*s for a slot \(queue budget [1-9]\d*s\)/);
  expect(busy.attempts).toBe(1);
  const given = budgets(busy.runs[0]!);
  expect(given.queue).toBeGreaterThan(0);
  expect(given.queue).toBeLessThanOrEqual(given.timeout / 2 + 1000);
  expect(given.timeout).toBeLessThanOrEqual(10_000);
  expect(busy.elapsed).toBeLessThan(10_000);
  expect(busy.placed).toEqual([]);
  expect(busy.lines.some(line => decisiveRefusal(line))).toBe(false);
  expect(publicationDeadlineOnly([...busy.lines, (busy.error as Error).message, "admitted checks exited 75"].join("\n"))).toBe(true);

  // A job still running at the deadline is stopped before it, with no verdict.
  const slow = await judge("slow", group("types"), { output: "never printed", code: 0 }, "pass", 6_000);
  expect((slow.error as Error).message).toMatch(/^gate-runner: no verdict: remote-runner-deadline: "types": the publication deadline arrived after \d+s running \(queued 0s\)/);
  expect(slow.attempts).toBe(1);
  expect(slow.elapsed).toBeLessThan(6_000);
  expect(slow.placed).toEqual([]);

  // Too little left to queue and run: nothing is launched.
  const late = await judge("remote", group("types"), { output: "never printed", code: 0 }, "pass", 2_000);
  expect((late.error as Error).message).toMatch(/^gate-runner: no verdict: remote-runner-deadline: "types": the publication deadline leaves \ds, too little to queue and run/);
  expect(late.attempts).toBe(0);
  expect(late.placed).toEqual([]);

  // Without a deadline dg-run still gets explicit budgets, never its three-hour default;
  // with one, queue wait plus the execution reserve and the execution itself fit before it.
  expect(launchBudgets({ reserveMs: 0 }, 0)).toEqual({ queueSeconds: 1200, timeoutSeconds: 3600 });
  expect(launchBudgets({ deadline: 600_000, reserveMs: 480_000 }, 0)).toEqual({ queueSeconds: 292, timeoutSeconds: 585, stopAt: 585_000 });
  expect(launchBudgets({ deadline: 2_000, reserveMs: 480_000 }, 0)).toEqual({ cause: "the publication deadline leaves 2s, too little to queue and run" });
  const pass = await judge("remote", group("types"), { output: "ok", code: 0 });
  const normal = budgets(pass.runs[0]!);
  expect(normal.timeout).toBeLessThanOrEqual(60_000);
  expect(normal.queue + Math.min(8 * 60_000, normal.timeout / 2)).toBeLessThanOrEqual(60_000 + 1000);
}, 120_000);

test("a privacy refusal sends nothing and fails the step with the gate's reason; an unfinished scan sends nothing and has no verdict", async () => {
  const refused = await judge("remote", group("types", "eslint"), { output: "never printed", code: 0 }, "refuse");
  expect((refused.error as Error).message).toMatch(/^"(?:types|eslint)" failed: 1$/);
  expect(refused.error).not.toBeInstanceOf(RunnerNoVerdict);
  expect(refused.passed).toEqual([]);
  expect(refused.log.filter(call => call !== "privacy")).toEqual([]);
  expect(refused.placed).toEqual([]);
  expect(refused.lines.some(line => line.endsWith(`the privacy gate refused the shipment; nothing was sent: ${PRIVACY_LINE}`))).toBe(true);
  expect(refused.lines.some(line => decisiveRefusal(line))).toBe(true);
  expect(publicationDeadlineOnly(refused.lines.join("\n"))).toBe(false);

  const unfinished = await judge("remote", group("types"), { output: "never printed", code: 0 }, "unfinished");
  expect(unfinished.error).toBeInstanceOf(RunnerNoVerdict);
  expect((unfinished.error as Error).message).toContain("the privacy scan did not finish: it did not finish within 30 s");
  expect(unfinished.log).toEqual(["privacy"]);
  expect(unfinished.placed).toEqual([]);
}, 120_000);
