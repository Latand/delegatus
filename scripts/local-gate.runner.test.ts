// With dg-run enabled, the publication's admitted half sends types, eslint
// and touched tests to the test machine through scripts/dg-run-step.ts. A check
// gives the same verdict wherever it ran; a run without a remote verdict is
// never a pass, never a refusal and never repeated here; a privacy refusal
// sends nothing and fails the step.
//
// The fixture is a small repository with a base commit on origin/main and a
// lane commit on top. The stub dg-run keeps dg-run's contract: `--list` shows
// the tracked files less what dg-run leaves out (build/ directories and *.log
// files here), a run copies those into a fresh directory, prints `--json`
// receipt records on stderr and a result record with the command's exit
// status, or ends without one (125, a dropped connection, dg-run's queue
// timeout line), and `status` reports the last attempt. It runs the wrapper's
// real remote script there, which rebuilds the base and the head with Git;
// only `bun install` is a stub. The privacy verdict and the wrapper's clock
// are injected through the wrapper's dependencies; the real scan is the SSH
// client's. The privacy stub can also wait before it answers, which stands
// for a slow capture or scan.
import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { dgRunProject, dgRunRoute, dgRunSetting, plan, RunnerNoVerdict, runnerPreference, runSteps, stepPlace, STEP_PLACES, TEST_MACHINE, type PushDeadline, type Prepared, type Step, type StepPasses } from "./local-gate";
import { decisiveRefusal, publicationDeadlineOnly } from "../src/lib/pipelines/publication";
import { checkInputsLeftOut, launchBudgets, prepareCopy } from "./dg-run-step";
import { findTree, ship } from "./gate-runner/client";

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
sent() { git -C "$src" ls-files | grep -Ev '(^|/)build/|[.]log$'; }
if [ -n "$list" ]; then echo list >> "$STUB_DG_CALLS"; sent; exit 0; fi
if [ -n "$status" ]; then echo status >> "$STUB_DG_CALLS"; printf '{"action":"status","exit":0,"host":"test-host","id":"s","project":"p","tree":"t","message":"test-host, regular 2/2, light 2/2","last":{"id":"${JOB}","state":"interrupted"}}\\n' >&2; exit 0; fi
echo "run queue=$queue timeout=$timeout" >> "$STUB_DG_CALLS"
record "requesting regular slot for project p, job ${JOB}"
record "waiting for an earlier eligible request, regular queue #2, waited 0s, job ${JOB}"
case "$STUB_DG_MODE" in
  refused) echo "dg-run: connection refused" >&2; exit 125;;
  busy) echo "dg-run: job ${JOB}: regular queue timeout after \${queue}s, command did not start" >&2; exit 125;;
esac
record "running on test-host, tree t, job ${JOB}" ',"queue_seconds":0'
case "$STUB_DG_MODE" in
  interrupted) echo "partial output"; exit 255;;
  slow) trap 'exit 130' INT; while :; do sleep 0.05; done;;
esac
remote=$(mktemp -d)
sent | tar -C "$src" -T - -cf - | tar -C "$remote" -xf -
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
// STUB_LEFT_AT_LAUNCH: the wrapper's clock reads that many milliseconds before
// the deadline at its first reading, then runs at real speed, however long
// the work before it took.
const left = Number(process.env.STUB_LEFT_AT_LAUNCH || 0), argv = process.argv.slice(2);
const deadline = Number(argv[argv.indexOf("--deadline") + 1]);
let first: number | undefined;
const now = left ? () => { first ??= Date.now(); return deadline - left + Date.now() - first; } : undefined;
process.exit(await main(argv, process.env, process.cwd(), { now, privacy: async () => {
  appendFileSync(${JSON.stringify(calls)}, "privacy\\n");
  await Bun.sleep(Number(process.env.STUB_PRIVACY_DELAY_MS || 0));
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
 * deletes one, adds a test and adds `extra`. */
function fixture(dir: string, extra: Record<string, string> = {}) {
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
  for (const [file, text] of Object.entries(extra)) { mkdirSync(path.dirname(path.join(repo, file)), { recursive: true }); writeFileSync(path.join(repo, file), text); }
  git(repo, "add", "-A"); git(repo, "commit", "-q", "-m", "lane");
  return { repo, base, baseTree: git(repo, "rev-parse", `${base}^{tree}`) };
}

/** Runs one push-checks group whose steps print `output` and exit `code`,
 * with dg-run behaving as `route` and the privacy gate answering `privacy`. */
interface Setting { privacy?: "pass" | "refuse" | "unfinished"; deadlineMs?: number; leftAtLaunchMs?: number; privacyDelayMs?: number; extra?: Record<string, string>;
  /** A shell command each check also runs; its output lands in `placed` as `probe <step> <output>`. */
  probe?: string }
async function judge(route: Route, steps: Step[], check: { output: string; code: number }, setting: Setting = {}) {
  const { privacy = "pass", deadlineMs = 60_000, leftAtLaunchMs, privacyDelayMs, extra, probe } = setting;
  const dir = mkdtempSync(path.join(tmpdir(), "gate-dg-run-route-")); roots.push(dir);
  const { repo, base, baseTree } = fixture(dir, extra);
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
  const script = `printf '%s %s %s %s\\n' "$1" "\${CHECK_PLACE:-here}" "\${LLV_VIEWER_CONTROL_URL:-unset}" "$(git rev-parse -q --verify "$2^{tree}" 2>/dev/null || echo no-base)" >> ${JSON.stringify(places)}; ${probe ? `printf 'probe %s %s\\n' "$1" "$(${probe})" >> ${JSON.stringify(places)}; ` : ""}printf '%s\\n' ${JSON.stringify(check.output)}; exit ${check.code}`;
  const lines: string[] = [], passed: string[] = [];
  const passes: StepPasses = { reused: () => false, passed: step => { passed.push(step.name); } };
  // The caller's own Git identity and dates stay out of both places, so a
  // probe sees only what each place gives a check.
  const gitIdentity = Object.fromEntries(["NAME", "EMAIL", "DATE"].flatMap(field => [`GIT_AUTHOR_${field}`, `GIT_COMMITTER_${field}`]).map(name => [name, undefined]));
  const caller: Record<string, string | undefined> = { ...process.env, ...gitIdentity, LLV_VIEWER_CONTROL_URL: undefined, STUB_DG_MODE: route, STUB_DG_CALLS: calls,
    STUB_REMOTE_BIN: bin, STUB_PRIVACY: privacy, STUB_LEFT_AT_LAUNCH: leftAtLaunchMs === undefined ? undefined : String(leftAtLaunchMs),
    STUB_PRIVACY_DELAY_MS: privacyDelayMs === undefined ? undefined : String(privacyDelayMs), LLV_GATE_RUNNER: "off" };
  let reports = 0;
  const started = Date.now();
  const deadline: PushDeadline = { at: started + deadlineMs, startedAt: started };
  const error = await runSteps("pre-push", steps, { root: repo, deadline, logDir: dir, passes, say: said => lines.push(...said.split("\n")),
    prepare: (step, until): Prepared => {
      // As in the plan, the compiler's command names no base.
      const command = ["/bin/sh", "-c", script, "check", step.name, ...(step.name === "types" ? [] : [base])];
      const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: "test", TMPDIR: dir };
      delete env.LLV_VIEWER_CONTROL_URL;
      for (const name of Object.keys(gitIdentity)) delete env[name];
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
  const receipts = Array.from({ length: reports }, (_, at) => path.join(dir, `report-${at + 1}.json`))
    .flatMap(file => { try { return [JSON.parse(readFileSync(file, "utf8"))]; } catch { return []; } });
  return { error, lines, verdict, passed, placed, baseTree, log, runs, receipts, attempts: runs.length, elapsed: Date.now() - started, deadline: deadline.at };
}

const group = (...names: string[]): Step[] => names.map(name => ({ name, command: [], group: "push checks", lane: ["touched tests", "Linux tests"].includes(name) ? "tests" : "types and lint" }));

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
  expect(local.placed.sort()).toEqual([`eslint here unset ${local.baseTree}`, `touched tests here unset ${local.baseTree}`, "types here unset no-base"]);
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
  const stepEnv: Record<string, string> = { NODE_ENV: "test", HOME: "/sandbox/home", TMPDIR: "/sandbox/tmp", LLV_CPU_WAIT_ROOTS: '["/sandbox/wait"]',
    NODE_OPTIONS: "--max-old-space-size=11264", LLV_GATE_TEST_RUNNERS: "2", LLV_STATE_DIR: "/sandbox/state" };
  const callerEnv: Record<string, string> = { HOME: "/caller/home", SSH_AUTH_SOCK: "/caller/agent", LLV_GATE_RUNNER: "off", LLV_GATE_PLAN_HANDOFF: "{}", NODE_ENV: "production" };
  const base = "b".repeat(40);
  const route = { runner: "", setting: { prefix: "gate" }, branch: "lane", dgRun: "/bin/dg-run", report: "/sandbox/report.json", base };
  for (const step of ["privacy", "frozen install", "Viewer build", "native Codex 0.1.0"]) expect(dgRunRoute(step, ["x"], stepEnv, callerEnv, route, "/w.ts", "/bun")).toBeUndefined();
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
  // Platform tests run the same comparator against the same base; the backend
  // probe and the audit tests name no base and get none.
  const linux = dgRunRoute("Linux tests", tests(18), stepEnv, callerEnv, route, "/w.ts", "/bun")!.command;
  expect(linux.slice(0, linux.indexOf("--"))).toEqual(["/bun", "/w.ts", "--dg-run", "/bin/dg-run", "--project", "gate-lane-Linux-tests", "--base", base, "--report", "/sandbox/report.json"]);
  const backend = dgRunRoute("Linux backend", ["bun", "scripts/verify-platform-backend.ts", "--expect", "linux"], stepEnv, callerEnv, route, "/w.ts", "/bun")!.command;
  expect(backend.slice(0, backend.indexOf("--"))).toEqual(["/bun", "/w.ts", "--dg-run", "/bin/dg-run", "--project", "gate-lane-Linux-backend", "--light", "--report", "/sandbox/report.json"]);
  const audit = dgRunRoute("audit retry tests", ["bun", "test", "./scripts/audit-with-retry.test.ts", "./scripts/supply-chain-check.test.ts"], stepEnv, callerEnv, route, "/w.ts", "/bun")!.command;
  expect(audit.slice(0, audit.indexOf("--"))).toEqual(["/bun", "/w.ts", "--dg-run", "/bin/dg-run", "--project", "gate-lane-audit-retry-tests", "--light", "--report", "/sandbox/report.json"]);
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
  // The wrapper's clock puts each launch a fixed time before the deadline, so
  // a slow capture or scan (five seconds here) changes nothing.
  const slowScan = { privacyDelayMs: 5_000 };
  const [busy, slow, late] = await Promise.all([
    // A slot that never comes: the queue budget leaves room for execution,
    // and the queue timeout's own line names how long it waited.
    judge("busy", group("types"), { output: "never printed", code: 0 }, { ...slowScan, leftAtLaunchMs: 10_000 }),
    // A job still running at the deadline is stopped before it, with no verdict.
    judge("slow", group("types"), { output: "never printed", code: 0 }, { ...slowScan, leftAtLaunchMs: 3_000 }),
    // Too little left to queue and run: nothing is launched.
    judge("remote", group("types"), { output: "never printed", code: 0 }, { ...slowScan, leftAtLaunchMs: 2_000 }),
  ]);
  // 10 s left: a margin of 1 s, half of the remaining 9 s kept for execution.
  expect((busy.error as Error).message).toStartWith('gate-runner: no verdict: remote-runner-queue-timeout: "types": waited 4s for a slot (queue budget 4s)');
  expect(busy.runs).toEqual(["run queue=4 timeout=9"]);
  expect(busy.attempts).toBe(1);
  expect(busy.placed).toEqual([]);
  expect(busy.lines.some(line => decisiveRefusal(line))).toBe(false);
  expect(publicationDeadlineOnly([...busy.lines, (busy.error as Error).message, "admitted checks exited 75"].join("\n"))).toBe(true);

  // 3 s left: the wrapper stops dg-run after 2.7 s of the job running.
  expect((slow.error as Error).message).toMatch(/^gate-runner: no verdict: remote-runner-deadline: "types": the publication deadline arrived after [0-3]s running \(queued 0s\)/);
  expect(slow.runs).toEqual(["run queue=1 timeout=2"]);
  expect(slow.placed).toEqual([]);

  expect((late.error as Error).message).toStartWith('gate-runner: no verdict: remote-runner-deadline: "types": the publication deadline leaves 2s, too little to queue and run');
  expect(late.attempts).toBe(0);
  expect(late.placed).toEqual([]);
  for (const result of [busy, slow, late]) expect(result.log[0]).toBe("privacy");

  // Without a deadline dg-run still gets explicit budgets, never its three-hour default;
  // with one, queue wait plus the execution reserve and the execution itself fit before it.
  expect(launchBudgets({ reserveMs: 0 }, 0)).toEqual({ queueSeconds: 1200, timeoutSeconds: 3600 });
  expect(launchBudgets({ deadline: 600_000, reserveMs: 480_000 }, 0)).toEqual({ queueSeconds: 292, timeoutSeconds: 585, stopAt: 585_000 });
  expect(launchBudgets({ deadline: 2_000, reserveMs: 480_000 }, 0)).toEqual({ cause: "the publication deadline leaves 2s, too little to queue and run" });
  const pass = await judge("remote", group("types"), { output: "ok", code: 0 }, { leftAtLaunchMs: 60_000 });
  expect(pass.error).toBeNull();
  // 60 s left: a 6 s margin, then half of the remaining 54 s for the queue.
  expect(pass.runs.map(budgets)).toEqual([{ queue: 27_000, timeout: 54_000 }]);
}, 120_000);

test("a privacy refusal sends nothing and fails the step with the gate's reason; an unfinished scan sends nothing and has no verdict", async () => {
  const refused = await judge("remote", group("types", "eslint"), { output: "never printed", code: 0 }, { privacy: "refuse" });
  expect((refused.error as Error).message).toMatch(/^"(?:types|eslint)" failed: 1$/);
  expect(refused.error).not.toBeInstanceOf(RunnerNoVerdict);
  expect(refused.passed).toEqual([]);
  expect(refused.log.filter(call => call !== "privacy")).toEqual([]);
  expect(refused.placed).toEqual([]);
  expect(refused.lines.some(line => line.endsWith(`the privacy gate refused the shipment; nothing was sent: ${PRIVACY_LINE}`))).toBe(true);
  expect(refused.lines.some(line => decisiveRefusal(line))).toBe(true);
  expect(publicationDeadlineOnly(refused.lines.join("\n"))).toBe(false);

  const unfinished = await judge("remote", group("types"), { output: "never printed", code: 0 }, { privacy: "unfinished" });
  expect(unfinished.error).toBeInstanceOf(RunnerNoVerdict);
  expect((unfinished.error as Error).message).toContain("the privacy scan did not finish: it did not finish within 30 s");
  expect(unfinished.log).toEqual(["privacy"]);
  expect(unfinished.placed).toEqual([]);
}, 120_000);

test("a tracked path dg-run leaves out is in the receipt, and one the check could read gives no verdict naming it, never a pass", async () => {
  const output = "touched-tests: 0 new failures, 0 pre-existing failures, 0 fixed, 0 removed/skipped, 0 flaky";
  // A changed source file under a build/ directory: eslint and the compiler
  // would read it, and the test machine would never see it.
  const hidden = await judge("remote", group("types", "eslint"), { output, code: 0 }, { extra: { "scripts/build/generate.ts": "export const x = 1;\n", "checks/run.log": "log\n" } });
  expect(hidden.error).toBeInstanceOf(RunnerNoVerdict);
  expect((hidden.error as Error).message).toMatch(/^gate-runner: no verdict: remote-runner-unavailable: "(?:types|eslint)": dg-run leaves out 1 tracked path this check could read, so the test machine would check a different tree: scripts\/build\/generate\.ts/);
  expect(hidden.passed).toEqual([]);
  expect(hidden.runs).toEqual([]);
  expect(hidden.placed).toEqual([]);
  for (const receipt of hidden.receipts) expect(receipt.leftOut).toEqual(["checks/run.log", "scripts/build/generate.ts"]);
  expect(hidden.lines.some(line => decisiveRefusal(line))).toBe(false);

  // A log no check reads is left out, named in the receipt, and the check runs.
  const logs = await judge("remote", group("types", "touched tests"), { output, code: 0 }, { extra: { "checks/run.log": "log\n" } });
  expect(logs.error).toBeNull();
  expect(logs.passed.sort()).toEqual(["touched tests", "types"]);
  expect(logs.receipts.map(receipt => receipt.leftOut)).toEqual([["checks/run.log"], ["checks/run.log"]]);
  expect(logs.lines.filter(line => line.includes(`test machine receipt: dg-run job ${JOB}`) && line.endsWith("; left out 1 tracked path no check reads, first checks/run.log"))).toHaveLength(2);

  // What counts as an input the check could read.
  const leftOut = ["evidence/checks/a.log", "build/out.js", "dist/types.json", "src/__snapshots__/a.test.ts.snap", "fixtures/run/data.db", "src/fixtures/x.db", "secrets/bun.lock", "notes.log"];
  expect(checkInputsLeftOut(leftOut, ["bunx", "tsc", "--noEmit"])).toEqual(["build/out.js", "dist/types.json", "src/__snapshots__/a.test.ts.snap", "secrets/bun.lock"]);
  expect(checkInputsLeftOut(leftOut, ["bun", "scripts/local-gate-tests.ts", "--base", "b".repeat(40), "./src/a.test.ts", "./fixtures/run"]))
    .toEqual(["build/out.js", "dist/types.json", "src/__snapshots__/a.test.ts.snap", "fixtures/run/data.db", "src/fixtures/x.db", "secrets/bun.lock"]);
}, 120_000);

test("every step the publication plan can produce has a place: the test machine, or the state it needs on this machine", () => {
  const base = "b".repeat(40);
  const changed = ["package.json", "src/a.ts", "src/a.test.ts", "Dockerfile"];
  const environment = { base, existing: new Set(changed), tests: ["src/a.test.ts"], linux: true, native: true,
    linuxTests: ["src/lib/proc/index.test.ts"], runtimeTests: ["src/runtime.test.ts"], codexVersions: ["0.1.0", "0.2.0"] };
  const names = new Set([...plan("pre-push", changed, { ...environment, runtime: true }), ...plan("pre-push", changed, { ...environment, runtime: false }),
    ...plan("pre-commit", changed, { ...environment, runtime: false })].map(step => step.name));
  // The CI publication plan adds this one (scripts/gate-plan.ts ciPublicationPlan).
  names.add("publication whitespace");
  expect([...names].sort()).toEqual(["Linux backend", "Linux tests", "MCP size budgets", "Viewer build", "Viewer runtime", "audit retry tests", "eslint", "frozen install",
    "native Codex 0.1.0", "native Codex 0.2.0", "native Codex shared contracts", "privacy", "publication whitespace", "runtime host", "runtime negative controls",
    "runtime verdict tests", "staged whitespace", "supply chain", "touched tests", "types"]);
  for (const name of names) expect(stepPlace(name)).toBeString();
  expect(Object.keys(STEP_PLACES).filter(name => !names.has(name))).toEqual([]);
  expect(stepPlace("a step nobody planned")).toBeUndefined();
  // Every step that runs tests on a file the change selected runs there.
  for (const name of ["types", "eslint", "touched tests", "Linux tests", "Linux backend", "audit retry tests"]) expect(stepPlace(name)).toBe(TEST_MACHINE);
  const pinned = "the Dockerfile's pinned Bun, which pinnedRuntime installs into this machine's gate cache (the test machine has only its own Bun)";
  const built = `reads the Viewer build that "Viewer build" wrote into this machine's runtime check tree, and runs under ${pinned}`;
  expect(Object.fromEntries([...names].filter(name => stepPlace(name) !== TEST_MACHINE).sort().map(name => [name, stepPlace(name)]))).toEqual({
    "MCP size budgets": built,
    "Viewer build": `writes this machine's runtime check tree, which the next four runtime steps read here, under ${pinned}`,
    "Viewer runtime": built,
    "frozen install": "installs into this checkout's node_modules, which the steps that stay here use",
    "native Codex 0.1.0": `starts the Codex executable of its version that codexFixture installs into this machine's gate cache, under ${pinned}`,
    "native Codex 0.2.0": `starts the Codex executable of its version that codexFixture installs into this machine's gate cache, under ${pinned}`,
    "native Codex shared contracts": `runs under ${pinned}`,
    privacy: "decides what may leave this machine, so it reads this checkout's commits and runs before anything is sent",
    "publication whitespace": "reads the pushed commits in this checkout's Git object store",
    "runtime host": built,
    "runtime negative controls": built,
    "runtime verdict tests": `runs under ${pinned}`,
    "staged whitespace": "reads this checkout's Git index",
    "supply chain": "verifies the packages installed in this checkout's node_modules",
  });
});

test("Linux tests run on the test machine with the same verdict as here", async () => {
  const output = "touched-tests: 0 new failures, 0 pre-existing failures, 0 fixed, 0 removed/skipped, 0 flaky";
  const [local, remote] = await Promise.all((["local", "remote"] as const).map(route => judge(route, group("touched tests", "Linux tests"), { output, code: 0 })));
  for (const result of [local, remote]) { expect(result.error).toBeNull(); expect(result.passed.sort()).toEqual(["Linux tests", "touched tests"]); }
  expect(remote.verdict).toEqual(local.verdict);
  expect(remote.placed.sort()).toEqual([`Linux tests runner http://127.0.0.1:1 ${remote.baseTree}`, `touched tests runner http://127.0.0.1:1 ${remote.baseTree}`]);
}, 120_000);

// The base and head are rebuilt on the test machine under a fixed Git
// identity and the epoch as their date. The privacy gate's own tests commit
// under the identities they examine; with the rebuild's identity and dates
// still exported to the check, 144 of them failed there and passed here.
test("a check on the test machine commits under the Git identity it names and the current time, as it does here", async () => {
  const output = "touched-tests: 0 new failures, 0 pre-existing failures, 0 fixed, 0 removed/skipped, 0 flaky";
  const commit = (identity: string) => `d=$(mktemp -d) && git -C "$d" init -q && git -C "$d" ${identity} commit -q --allow-empty -m probe && git -C "$d" log -1 --format='%an <%ae> %cn <%ce> %at %ct'; rm -rf "$d"`;
  // Its own identity, then none: a test that names none gets a no-reply one there.
  const probe = `echo "$(${commit("-c user.name=Fixture -c user.email=fixture@example.invalid")}) | $(${commit("")} 2>/dev/null)"`;
  const [local, remote] = await Promise.all((["local", "remote"] as const).map(route => judge(route, group("touched tests"), { output, code: 0 }, { probe })));
  const own = /^probe touched tests Fixture <fixture@example\.invalid> Fixture <fixture@example\.invalid> [1-9]\d* [1-9]\d* \| /;
  for (const result of [local, remote]) {
    expect(result.error).toBeNull();
    expect(result.placed.find(entry => entry.startsWith("probe "))).toMatch(own);
  }
  expect(remote.placed.find(entry => entry.startsWith("probe "))).toMatch(/ \| gate-run <noreply@example\.invalid> gate-run <noreply@example\.invalid> [1-9]\d* [1-9]\d*$/);
  expect(remote.placed).toContain(`touched tests runner http://127.0.0.1:1 ${remote.baseTree}`);
}, 120_000);

// The steps of one publication prepare their copies from the same checkout at
// the same time, while dg-run hashes the other copies and refuses a file whose
// ctime moves under it. A hard link moves the ctime of the checkout's inode,
// so the copy shares no inode with the checkout and leaves its files as they were.
test("a routed step's copy holds the scanned tree and leaves the checkout's files untouched", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "gate-dg-run-copy-")); roots.push(dir);
  const { repo, base } = fixture(dir);
  chmodSync(path.join(repo, "scripts", "gate-slot.sh"), 0o755);
  git(repo, "commit", "-qam", "executable");
  const tree = findTree(repo);
  if ("reason" in tree) throw new Error(tree.reason);
  const files = git(repo, "ls-files").split("\n");
  const before = new Map(files.map(file => [file, lstatSync(path.join(repo, file), { bigint: true })]));
  const scratch = path.join(dir, "scratch"); mkdirSync(scratch);
  const shipment = ship(tree, scratch, undefined);
  const { copy } = prepareCopy(repo, scratch, shipment, files, files, base, process.env);
  for (const file of files) {
    const was = before.get(file)!, now = lstatSync(path.join(repo, file), { bigint: true }), copied = lstatSync(path.join(copy, file), { bigint: true });
    expect({ file, nlink: now.nlink, ctime: now.ctimeNs }).toEqual({ file, nlink: was.nlink, ctime: was.ctimeNs });
    expect({ file, shared: copied.ino === now.ino && copied.dev === now.dev, mode: copied.mode }).toEqual({ file, shared: false, mode: now.mode });
    expect(readFileSync(path.join(copy, file), "utf8")).toBe(readFileSync(path.join(repo, file), "utf8"));
  }
  expect(git(copy, "diff-files", "--name-only")).toBe("");
  // A listed file that cannot be copied gives no verdict naming it.
  const again = path.join(dir, "again"); mkdirSync(again);
  expect(() => prepareCopy(repo, again, ship(tree, again, undefined), [...files, "missing.txt"], files, base, process.env)).toThrow(/copying missing\.txt failed/);
});
