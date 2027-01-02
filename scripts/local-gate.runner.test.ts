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
// timeout line), and `status` reports the last attempt and, when the test
// names one, the load of each slot class. In `queued` mode the job waits for
// a slot for STUB_QUEUE_S seconds before it runs. It runs the wrapper's
// real remote script there, which rebuilds the base and the head with Git;
// only `bun install` is a stub. The privacy verdict and the wrapper's clock
// are injected through the wrapper's dependencies; the real scan is the SSH
// client's. The privacy stub can also wait before it answers, which stands
// for a slow capture or scan.
import { afterEach, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { dgRunProject, dgRunRoute, dgRunSetting, plan, REMOTE_BUN, REMOTE_CODEX, REMOTE_ROOT, routes, RunnerNoVerdict, runnerPreference, runSteps, stepPlace, STEP_PLACES, TEST_MACHINE, type PushDeadline, type Prepared, type RemoteNeeds, type Step, type StepPasses } from "./local-gate";
import { decisiveRefusal, publicationDeadlineOnly } from "../src/lib/pipelines/publication";
import { cpuWaitBudget } from "../src/lib/runtime/cpuAdmissionBudget";
import { SCAN_ADMISSION_MS } from "../src/lib/git/publicationCheckReceipt";
import { acquirePrivacyPublicationSlot } from "./privacy-publication-slot";
import { main, BUN_ARG, checkInputsLeftOut, CODEX_ARG, launchBudgets, prepareCopy, QUEUE_CEILING_MS, QUEUE_FLOOR_MS, QUEUE_UNKNOWN_MS, queueBudget, ROOT_ARG, runnerLoad, TYPICAL_JOB_MS } from "./dg-run-step";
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
if [ -n "$status" ]; then echo status >> "$STUB_DG_CALLS"; printf '{"action":"status","exit":0,"host":"test-host","id":"s","project":"p","tree":"t","message":"test-host, regular 2/2, light 2/2","last":{"id":"${JOB}","state":"interrupted"}%s}\\n' "\${STUB_STATUS_LOAD:+,$STUB_STATUS_LOAD}" >&2; exit 0; fi
echo "run queue=$queue timeout=$timeout" >> "$STUB_DG_CALLS"
if [ "$STUB_DG_MODE" = delayed ]; then touch "$STUB_DG_CALLS.setup"; fi
if [ "$STUB_DG_MODE" = setup ]; then exec sleep 60; fi
record "requesting regular slot for project p, job ${JOB}"
record "waiting for an earlier eligible request, regular queue #2, waited 0s, job ${JOB}"
case "$STUB_DG_MODE" in
  refused) echo "dg-run: connection refused" >&2; exit 125;;
  busy) echo "dg-run: job ${JOB}: regular queue timeout after \${queue}s, command did not start" >&2; exit 125;;
  silent) trap 'exit 130' INT; while :; do sleep 0.05; done;;
  queued) sleep "$STUB_QUEUE_S";;
esac
record "running on test-host, tree t, job ${JOB}" ',"queue_seconds":'"\${STUB_QUEUE_S:-0}"
case "$STUB_DG_MODE" in
  lost|nested|project|tree|transport|duplicate)
    echo "$5 started"
    case "$STUB_DG_MODE" in
      lost) ;;
      nested) record "nested" ',"id":"another","action":"run","exit":0';;
      project) record "nested" ',"project":"another","action":"run","exit":0'; exit 0;;
      tree) record "nested" ',"tree":"another","action":"run","exit":0'; exit 0;;
      transport) record "finished" ',"action":"run","exit":0';;
      duplicate) record "failed" ',"action":"run","exit":1'; record "finished" ',"action":"run","exit":0'; exit 0;;
    esac
    exit 125;;
  interrupted) echo "partial output"; exit 255;;
  slow) trap 'exit 130' INT; while :; do sleep 0.05; done;;
esac
remote=$(mktemp -d)
sent | tar -C "$src" -T - -cf - | tar -C "$remote" -xf -
(cd "$remote" && PATH="$STUB_REMOTE_BIN:$PATH" CHECK_PLACE=runner "$@"); status=$?
rm -rf "$remote"
record "test-host, job ${JOB}, exit $status, worktree removed" ",\\"action\\":\\"run\\",\\"exit\\":$status,\\"queue_seconds\\":\${STUB_QUEUE_S:-0}"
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
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
const mode = process.env.STUB_PRIVACY;
// STUB_LEFT_AT_LAUNCH: the wrapper's clock reads that many milliseconds before
// the deadline at its first reading, then runs at real speed, however long
// the work before it took.
const left = Number(process.env.STUB_LEFT_AT_LAUNCH || 0), argv = process.argv.slice(2);
const deadline = Number(argv[argv.indexOf("--deadline") + 1]);
let first: number | undefined;
const now = left ? () => { first ??= Date.now(); return deadline - left + Date.now() - first; } : undefined;
const progressMs = process.env.STUB_PROGRESS_MS ? Number(process.env.STUB_PROGRESS_MS) : undefined;
// Advance only the queue timer, once the stub has really started and is
// stuck before its running record. Each fixture starts a new wrapper.
const delayed = process.env.STUB_DG_MODE === "delayed";
const setup = process.env.STUB_DG_CALLS + ".setup";
const start = Date.now() - 1_210_000;
let admitted = false;
if (delayed) {
  // Synthetic intervals belong only to the fixture plan and its step.
  process.env.LLV_CPU_WAIT_ROOTS = JSON.stringify(JSON.parse(process.env.LLV_CPU_WAIT_ROOTS).slice(-2));
  delete process.env.LLV_RECORDED_CHECK_WAIT_ROOT;
  Date.now = () => start + (existsSync(setup) ? 10_000 : 0) + (admitted ? 1_200_000 : 0);
}
const queueTimer = delayed ? (expire, ms) => {
  if (!existsSync(setup) || ms !== 1_440_000) throw new Error("queue timer did not start at the request");
  admitted = true;
  return setTimeout(expire, ms);
} : process.env.STUB_DG_MODE === "silent" ? (expire, ms) => {
  if (ms !== 1_200_000) throw new Error("incorrect queue bound");
  const advance = () => readFileSync(${JSON.stringify(calls)}, "utf8").includes("run queue=") ? expire() : setTimeout(advance, 10);
  return setTimeout(advance, 10);
} : undefined;
const report = argv[argv.indexOf("--report") + 1];
const code = await main(argv, process.env, process.cwd(), { now, progressMs, queueTimer, privacy: async (_tree, _shipment, env) => {
  appendFileSync(${JSON.stringify(calls)}, "privacy\\n");
  await Bun.sleep(Number(process.env.STUB_PRIVACY_DELAY_MS || 0));
  if (mode === "refuse") return { ok: false, line: ${JSON.stringify(PRIVACY_LINE)} };
  if (mode === "unfinished") return { ok: false, line: "it did not finish within 30 s (the push deadline less a minute)", unfinished: true };
  return { ok: true };
} });
const damage = process.env.STUB_REPORT;
if (damage) {
  const receipt = JSON.parse(readFileSync(report, "utf8"));
  if (damage === "absent") (await import("node:fs")).unlinkSync(report);
  else if (damage === "truncated") writeFileSync(report, "{");
  else writeFileSync(report, JSON.stringify({ ...receipt, [damage]: damage === "exit" ? 1 : "other" }));
}
process.exit(code);
`;

type Route = "delayed" | "lost" | "nested" | "project" | "tree" | "transport" | "duplicate" | "setup" | "local" | "remote" | "interrupted" | "refused" | "busy" | "silent" | "slow" | "queued" | "install-fails" | "missing";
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
  probe?: string;
  /** The status record's slot fields (JSON members without braces), how long a `queued` job waits and how often it says so. */
  statusLoad?: string; queueSeconds?: number; progressMs?: number; damage?: string }
async function judge(route: Route, steps: Step[], check: { output: string; code: number }, setting: Setting = {}) {
  const { privacy = "pass", deadlineMs = 60_000, leftAtLaunchMs, privacyDelayMs, extra, probe, statusLoad, queueSeconds, progressMs } = setting;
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
    STUB_REPORT: setting.damage,
    STUB_REMOTE_BIN: bin, STUB_PRIVACY: privacy, STUB_LEFT_AT_LAUNCH: leftAtLaunchMs === undefined ? undefined : String(leftAtLaunchMs),
    STUB_PRIVACY_DELAY_MS: privacyDelayMs === undefined ? undefined : String(privacyDelayMs), LLV_GATE_RUNNER: "off",
    STUB_STATUS_LOAD: statusLoad, STUB_QUEUE_S: queueSeconds === undefined ? undefined : String(queueSeconds), STUB_PROGRESS_MS: progressMs === undefined ? undefined : String(progressMs) };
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
  const stepLog = (name: string) => { try { return readFileSync(path.join(dir, `${name.replace(/[^\w.-]+/g, "-")}.log`), "utf8"); } catch { return ""; } };
  return { error, lines, verdict, passed, placed, baseTree, log, runs, receipts, stepLog, attempts: runs.length, elapsed: Date.now() - started, deadline: deadline.at, wait: deadline.cpuWaitMs };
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
  for (const step of ["privacy", "frozen install", "staged whitespace", "supply chain"]) expect(dgRunRoute(step, ["x"], stepEnv, callerEnv, route, "/w.ts", "/bun")).toBeUndefined();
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
  // Lint takes a light slot whatever it lints, test files included.
  expect(dgRunRoute("eslint", [...lint, ...Array.from({ length: 6 }, (_, at) => `src/t${at}.test.ts`)], stepEnv, callerEnv, route, "/w.ts", "/bun")!.command).toContain("--light");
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
    // Transport failures retry; the rest do not. Each attempt reads the status
    // for its queue budget, and again once it has no verdict.
    expect(lost.attempts).toBe(attempts);
    expect(lost.log.filter(call => call === "status")).toHaveLength(attempts * 2);
    // The command never ran, here or there, and nothing was judged.
    expect(lost.placed).toEqual([]);
    expect(lost.lines.some(line => line.startsWith("gate-runner: no verdict: remote-runner-unavailable: "))).toBe(true);
    expect(lost.lines.some(line => decisiveRefusal(line))).toBe(false);
    const ending = [...lost.lines, (lost.error as Error).message, "admitted checks exited 75"].join("\n");
    expect(publicationDeadlineOnly(ending)).toBe(true);
  }
}, 120_000);

test("dg-run's queue budget comes from the runner's queue depth and its execution budget from the publication deadline; a queue timeout or the deadline is a named verdict and nothing runs here", async () => {
  const budgets = (run: string) => { const [, queue, timeout] = /^run queue=(\d+) timeout=(\d+)$/.exec(run)!; return { queue: Number(queue) * 1000, timeout: Number(timeout) * 1000 }; };
  // The wrapper's clock puts each launch a fixed time before the deadline, so
  // a slow capture or scan (five seconds here) changes nothing.
  const slowScan = { privacyDelayMs: 5_000 };
  const [busy, slow, late] = await Promise.all([
    // A slot that never comes: the stub's status names no load, so the queue
    // gets the budget for an unknown depth whatever is left of the deadline,
    // and the queue timeout's own line names how long it waited.
    judge("busy", group("types"), { output: "never printed", code: 0 }, { ...slowScan, leftAtLaunchMs: 10_000 }),
    // A job still running at the deadline is stopped before it, with no verdict.
    judge("slow", group("types"), { output: "never printed", code: 0 }, { ...slowScan, leftAtLaunchMs: 3_000 }),
    // Too little left to run: nothing is launched.
    judge("remote", group("types"), { output: "never printed", code: 0 }, { ...slowScan, leftAtLaunchMs: 2_000 }),
  ]);
  // 10 s left: a margin of 1 s, all of the remaining 9 s to run.
  expect((busy.error as Error).message).toStartWith('gate-runner: no verdict: remote-runner-queue-timeout: "types": waited 1200s for a slot (queue budget 1200s; regular queue depth unknown at launch)');
  expect(busy.runs).toEqual(["run queue=1200 timeout=9"]);
  expect(busy.attempts).toBe(1);
  expect(busy.placed).toEqual([]);
  expect(busy.receipts).toMatchObject([{ queueTimeout: 1200, timeout: 9, queueBasis: "regular queue depth unknown", queueCredited: true }]);
  expect(busy.lines.some(line => decisiveRefusal(line))).toBe(false);
  expect(publicationDeadlineOnly([...busy.lines, (busy.error as Error).message, "admitted checks exited 75"].join("\n"))).toBe(true);

  // 3 s left: the wrapper stops dg-run after 2.7 s of the job running.
  expect((slow.error as Error).message).toMatch(/^gate-runner: no verdict: remote-runner-deadline: "types": the publication deadline arrived after [0-3]s running \(queued 0s\)/);
  expect(slow.runs).toEqual(["run queue=1200 timeout=2"]);
  expect(slow.placed).toEqual([]);

  expect((late.error as Error).message).toStartWith('gate-runner: no verdict: remote-runner-deadline: "types": the publication deadline leaves 2s, too little to queue and run');
  expect(late.attempts).toBe(0);
  expect(late.placed).toEqual([]);
  for (const result of [busy, slow, late]) expect(result.log[0]).toBe("privacy");

  // The status a launch reads decides the queue budget: a deep regular queue
  // gets more than the publication's whole check budget.
  const deep = await judge("remote", group("types"), { output: "ok", code: 0 }, { leftAtLaunchMs: 60_000,
    statusLoad: '"regular_slots":4,"regular_jobs":4,"light_slots":6,"light_jobs":0,"queue":{"regular":6,"light":0}' });
  expect(deep.error).toBeNull();
  // 60 s left: a 6 s margin, all of the remaining 54 s to run.
  expect(deep.runs.map(budgets)).toEqual([{ queue: 4_320_000, timeout: 54_000 }]);
  expect(deep.log.slice(deep.log.indexOf("list"))).toEqual(["list", "list", "status", "run queue=4320 timeout=54"]);
  expect(deep.stepLog("types")).toContain("gate-runner: dg-run budgets: queue up to 4320s for a regular slot (regular 4/4 running, 6 queued), run up to 54s; the queue wait is excluded from the execution budget; a caller's own timeout must exceed 4374s");
}, 120_000);

test("only the current job, project and tree can confirm a started command and the transport must agree", async () => {
  for (const route of ["lost", "nested", "project", "tree", "transport", "duplicate"] as const) {
    const result = await judge(route, group("types"), { output: "never printed", code: 0 });
    expect(result.error, route).toBeInstanceOf(RunnerNoVerdict);
    expect(result.passed).toEqual([]);
    expect(result.wait).toBe(0);
    if (route === "transport") expect(String(result.error)).toContain("exited 125 but job");
  }
}, 90_000);

test("a zero wrapper exit needs a fresh matching success receipt", async () => {
  for (const damage of ["absent", "truncated", "request", "project", "exit", "cause", "headTree", undefined]) {
    const result = await judge("remote", group("types"), { output: "ok", code: 0 }, { damage });
    if (damage) expect(result.error, damage).toBeInstanceOf(RunnerNoVerdict);
    else expect(result.error).toBeNull();
    expect(result.passed).toEqual(damage ? [] : ["types"]);
    expect(result.wait).toBe(0);
  }
}, 90_000);

test("a delayed request starts a full queue window and credits only confirmed time", async () => {
  const result = await judge("delayed", group("types"), { output: "ok", code: 0 }, {
    deadlineMs: 90 * 60_000, queueSeconds: 1200, statusLoad: '"regular_slots":4,"regular_jobs":0,"queue":{"regular":0}',
  });
  expect(result.error).toBeNull();
  expect(result.wait).toBe(1_200_000);
  expect(result.receipts).toMatchObject([{ exit: 0, queueSeconds: 1200, queueTimeout: 1440 }]);
}, 30_000);

test("silence during setup consumes execution time without queue credit", async () => {
  const result = await judge("setup", group("types"), { output: "never printed", code: 0 }, { leftAtLaunchMs: 3000 });
  expect(result.error).toBeInstanceOf(RunnerNoVerdict);
  expect(result.receipts).toMatchObject([{ kind: "remote-runner-deadline", attempts: 1 }]);
  expect(result.wait).toBe(0);
}, 30_000);

test("a silent runner cannot keep the publication waiting past the queue limit", async () => {
  const result = await judge("silent", group("types"), { output: "never printed", code: 0 });
  expect(result.error).toBeInstanceOf(RunnerNoVerdict);
  expect(result.passed).toEqual([]);
  expect(result.receipts[0].queueSeconds).toBeLessThan(5);
  expect(result.wait).toBe(0);
  expect(result.receipts).toMatchObject([{ kind: "remote-runner-queue-timeout", queueTimeout: 1200, attempts: 1 }]);
}, 30_000);

test("the queue budget grows with the runner's queue depth within a floor and a ceiling, and the execution budget keeps what is left of the deadline", () => {
  const load = (running: number, slots: number, queued: number) => ({ running, slots, queued });
  // Empty: a slot is free, so only the one job length of headroom applies.
  expect(queueBudget(load(0, 4, 0), false)).toEqual({ ms: TYPICAL_JOB_MS.regular, basis: "regular 0/4 running, 0 queued" });
  expect(queueBudget(load(3, 4, 0), false).ms).toBe(TYPICAL_JOB_MS.regular);
  // Full with nobody queued: one wave ahead and one of headroom.
  expect(queueBudget(load(4, 4, 0), false).ms).toBe(2 * TYPICAL_JOB_MS.regular);
  // Deep: six queued behind four running slots fill them twice.
  expect(queueBudget(load(4, 4, 6), false)).toEqual({ ms: 3 * TYPICAL_JOB_MS.regular, basis: "regular 4/4 running, 6 queued" });
  expect(queueBudget(load(4, 4, 6), false).ms).toBe(72 * 60_000);
  // Very deep: the ceiling bounds it.
  expect(queueBudget(load(4, 4, 40), false).ms).toBe(QUEUE_CEILING_MS);
  expect(QUEUE_CEILING_MS).toBe(90 * 60_000);
  // Light slots use their own length; a free one still gets the floor.
  expect(queueBudget(load(6, 6, 12), true)).toEqual({ ms: 4 * TYPICAL_JOB_MS.light, basis: "light 6/6 running, 12 queued" });
  expect(queueBudget(load(6, 6, 0), true).ms).toBe(24 * 60_000);
  expect(queueBudget(load(5, 6, 0), true).ms).toBe(QUEUE_FLOOR_MS);
  // Measured on 2026-12-23: behind 39 light jobs a request moved 18 places in
  // 1354 s, so its turn comes after about 49 minutes. The budget covers that
  // pace with a quarter to spare, and the ceiling does not cut it.
  const measured = queueBudget(load(6, 6, 39), true);
  expect(measured).toEqual({ ms: 64 * 60_000, basis: "light 6/6 running, 39 queued" });
  expect(measured.ms).toBeGreaterThan(1.25 * 39 * (1_354_000 / 18));
  expect(measured.ms).toBeLessThan(QUEUE_CEILING_MS);
  // The same day two regular steps behind 12 jobs reached places 1 and 2 after
  // 2400 s, when a budget of that length ended their wait: about 10 places in
  // 40 minutes. The budget covers all 12 at that pace.
  expect(queueBudget(load(6, 6, 12), false).ms).toBeGreaterThan(12 * (2_400_000 / 10));
  expect(queueBudget(undefined, true)).toEqual({ ms: QUEUE_UNKNOWN_MS, basis: "light queue depth unknown" });

  // The load comes from dg-run's status record, per slot class; a record
  // without it, or with nonsense in it, gives none.
  const record = { action: "status", regular_slots: 4, regular_jobs: 4, light_slots: 6, light_jobs: 1, queue: { regular: 6, light: 2 }, message: "test-host" };
  expect(runnerLoad(record, false)).toEqual({ slots: 4, running: 4, queued: 6 });
  expect(runnerLoad(record, true)).toEqual({ slots: 6, running: 1, queued: 2 });
  expect(runnerLoad({ action: "status", message: "test-host, regular 2/2, light 2/2" }, false)).toBeUndefined();
  expect(runnerLoad({ ...record, regular_slots: 0 }, false)).toBeUndefined();
  expect(runnerLoad({ ...record, queue: { regular: -1 } }, false)).toBeUndefined();
  expect(runnerLoad({ ...record, regular_jobs: "4" }, false)).toBeUndefined();
  expect(runnerLoad(undefined, false)).toBeUndefined();

  const deep = queueBudget(load(4, 4, 6), false);
  // Without a deadline dg-run still gets explicit budgets, never its three-hour default.
  expect(launchBudgets({ reserveMs: 0 }, deep, true, 0)).toEqual({ queueSeconds: 4320, timeoutSeconds: 3600, basis: deep.basis, credited: true });
  // A credited queue moves every deadline around the run, so the run keeps
  // all of what is left (less the finish margin) however long the queue is.
  expect(launchBudgets({ deadline: 600_000, reserveMs: 480_000 }, deep, true, 0)).toEqual({ queueSeconds: 4320, timeoutSeconds: 585, stopAt: 585_000, basis: deep.basis, credited: true });
  // Without a ledger the queue comes out of the deadline and leaves the
  // execution reserve, at most half of what is left.
  expect(launchBudgets({ deadline: 600_000, reserveMs: 480_000 }, deep, false, 0)).toEqual({ queueSeconds: 292, timeoutSeconds: 585, stopAt: 585_000, basis: deep.basis, credited: false });
  expect(launchBudgets({ deadline: 3_600_000, reserveMs: 480_000 }, deep, false, 0)).toMatchObject({ queueSeconds: 3105, timeoutSeconds: 3585 });
  expect(launchBudgets({ deadline: 7_200_000, reserveMs: 480_000 }, deep, false, 0)).toMatchObject({ queueSeconds: 4320, timeoutSeconds: 7185 });
  for (const credited of [true, false]) {
    expect(launchBudgets({ deadline: 2_000, reserveMs: 480_000 }, deep, credited, 0)).toEqual({ cause: "the publication deadline leaves 2s, too little to queue and run" });
    expect(launchBudgets({ deadline: 0, reserveMs: 0 }, deep, credited, 5_000)).toEqual({ cause: "the publication deadline leaves 0s, too little to queue and run" });
  }
});

test("a job that queues past the publication deadline still gets its whole run: the wait is credited to every enclosing deadline, and progress lines say it is queued", async () => {
  // The hook's deadline is 10 s away. The job waits 8 s for a slot and the
  // check then runs 4 s, so it ends after the original deadline; only the
  // credited wait lets the wrapper's stop and the hook's own step timer allow it.
  const queued = await judge("queued", group("types"), { output: "ok", code: 0 }, { deadlineMs: 10_000, queueSeconds: 8, progressMs: 1_000, probe: "sleep 4; echo ran",
    statusLoad: '"regular_slots":4,"regular_jobs":4,"light_slots":6,"light_jobs":0,"queue":{"regular":6,"light":0}' });
  expect(queued.error).toBeNull();
  expect(queued.passed).toEqual(["types"]);
  expect(queued.placed).toContain("probe types ran");
  expect(queued.elapsed).toBeGreaterThan(10_000);
  expect(queued.runs).toHaveLength(1);
  expect(budgetsOf(queued.runs[0]!).queue).toBe(4320);
  expect(queued.receipts).toMatchObject([{ exit: 0, queueTimeout: 4320, queueBasis: "regular 4/4 running, 6 queued", queueCredited: true }]);
  const progress = queued.stepLog("types").split("\n").filter(line => line.startsWith("gate-runner: queued "));
  expect(progress.length).toBeGreaterThanOrEqual(4);
  expect(progress[0]).toMatch(/^gate-runner: queued \d+s of up to 4320s for a regular slot \(regular 4\/4 running, 6 queued at launch; last: waiting for an earlier eligible request, regular queue #2, waited 0s, job \w+\)$/);
  // No progress line once the job runs.
  const log = queued.stepLog("types");
  expect(log.lastIndexOf("gate-runner: queued ")).toBeLessThan(log.indexOf("gate-runner: dg-run: running on "));
}, 120_000);

const budgetsOf = (run: string) => { const [, queue, timeout] = /^run queue=(\d+) timeout=(\d+)$/.exec(run)!; return { queue: Number(queue), timeout: Number(timeout) }; };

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
  // Every step that runs a test file or a build runs there; what stays here
  // reads this checkout's own state and runs no test file and no build.
  for (const name of ["types", "eslint", "touched tests", "Linux tests", "Linux backend", "audit retry tests", "runtime verdict tests", "Viewer build", "MCP size budgets",
    "Viewer runtime", "runtime host", "runtime negative controls", "native Codex 0.1.0", "native Codex 0.2.0", "native Codex shared contracts"]) expect(stepPlace(name)).toBe(TEST_MACHINE);
  expect(Object.fromEntries([...names].filter(name => stepPlace(name) !== TEST_MACHINE).sort().map(name => [name, stepPlace(name)]))).toEqual({
    "frozen install": "installs into this checkout's node_modules, which the steps that stay here use",
    privacy: "decides what may leave this machine, so it reads this checkout's commits and runs before anything is sent",
    "publication whitespace": "reads the pushed commits in this checkout's Git object store",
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

// remote-gate-runner.md §8.16: the runtime and native steps.
test("the PR test shard resolves its Codex pin for selected injection tests only", async () => {
  const { injectionTestPin } = await import("./local-gate");
  const { SUPPORTED_CODEX_VERSIONS } = await import("../src/lib/accounts/codexVersions");
  const { engineInjectionFiles } = await import("./verify-native-codex-runtime");
  for (const file of engineInjectionFiles) {
    expect(injectionTestPin([file])).toBe(SUPPORTED_CODEX_VERSIONS[0]!);
    expect(injectionTestPin(["./" + file])).toBe(SUPPORTED_CODEX_VERSIONS[0]!);
  }
  expect(injectionTestPin(["src/lib/runtime/codexAppServerHost.inject.test.ts"])).toBeUndefined();
  expect(injectionTestPin([])).toBeUndefined();
});

test("the remote comparator supplies the pinned Codex program only for native injection fixtures", async () => {
  const { SUPPORTED_CODEX_VERSIONS } = await import("../src/lib/accounts/codexVersions");
  const route = { runner: "", setting: { prefix: "gate" }, branch: "lane", dgRun: "/bin/dg-run", report: "/sandbox/report.json" };
  const remote = (file: string) => dgRunRoute("touched tests", ["bun", "scripts/local-gate-tests.ts", file],
    { LLV_CODEX_BINARY: "/private/local-program" }, {}, route, "/wrapper.ts", "/bun")!.command;
  for (const file of ["./src/lib/runtime/codexAppServerHost.injectResponses.test.ts", "src/lib/runtime/codexAppServerHost.injectCli.test.ts"]) {
    const args = remote(file);
    expect(args).toContain("--codex");
    expect(args[args.indexOf("--codex") + 1]).toBe(SUPPORTED_CODEX_VERSIONS[0]!);
    expect(args.slice(args.indexOf("--") + 1)).toEqual(["env", `LLV_GATE_INJECTION_CODEX=${REMOTE_CODEX}`, "bun", "scripts/local-gate-tests.ts", file]);
    expect(args.join(" ")).not.toContain("/private/local-program");
  }
  const fake = remote("./src/lib/runtime/codexAppServerHost.inject.test.ts");
  expect(fake).not.toContain("--codex");
  expect(fake.join(" ")).not.toContain("LLV_CODEX_BINARY");
});

test("mixed comparison files receive the injection fixture only for the two native suites", async () => {
  const { comparisonFileEnvironment } = await import("./local-gate-tests");
  const scratch = mkdtempSync(path.join(tmpdir(), "comparison-files-"));
  try {
    const env: NodeJS.ProcessEnv = { NODE_ENV: "test", LLV_GATE_INJECTION_CODEX: "/fixture/codex" };
    for (const arm of ["head", "baseline"]) {
      for (const name of ["injectCli", "integration", "injectResponses", "inject"]) {
        const file = "src/lib/runtime/codexAppServerHost." + name + ".test.ts";
        const child = comparisonFileEnvironment(path.join(scratch, arm, name), env, file);
        expect(child.LLV_GATE_INJECTION_CODEX).toBeUndefined();
        expect(child.LLV_CODEX_BINARY).toBe(["injectCli", "injectResponses"].includes(name) ? "/fixture/codex" : undefined);
      }
    }
  } finally { rmSync(scratch, { recursive: true, force: true }); }
});

test("runtime and native steps take their tools, slots, projects and build hand-off to the test machine", () => {
  const stepEnv: Record<string, string> = { NODE_ENV: "test", TMPDIR: "/sandbox/tmp", LLV_CPU_WAIT_ROOTS: '["/sandbox/wait"]', NODE_OPTIONS: "--max-old-space-size=11264" };
  const callerEnv: Record<string, string> = { HOME: "/caller/home" };
  const base = "b".repeat(40);
  const route = { runner: "", setting: { prefix: "gate" }, branch: "lane", dgRun: "/bin/dg-run", report: "/sandbox/report.json", base };
  const flags = (routed: { command: string[] } | undefined) => routed!.command.slice(2, routed!.command.indexOf("--report"));
  const tail = (routed: { command: string[] } | undefined) => routed!.command.slice(routed!.command.indexOf("--") + 1);
  const token = "0123456789abcdef";
  // The build gets its production settings and names its own copy for the
  // whole-program check; the test machine resolves the pinned Bun.
  const buildEnv = { ...stepEnv, NODE_ENV: "production", NEXT_TELEMETRY_DISABLED: "1", NEXT_PUBLIC_RUNTIME_UI: "1", LLV_GATE_MEM: "14G", LLV_GATE_FULL_TYPES: REMOTE_ROOT };
  const build = dgRunRoute("Viewer build", [REMOTE_BUN, "run", "build"], buildEnv, callerEnv, route, "/w.ts", "/bun", { bun: "1.4.0", build: { mode: "save", token } });
  expect(flags(build)).toEqual(["--dg-run", "/bin/dg-run", "--project", "gate-lane-runtime-build", "--bun", "1.4.0", "--build", `save:${token}`]);
  expect(tail(build)).toEqual(["env", "NODE_OPTIONS=--max-old-space-size=11264", "NODE_ENV=production", "NEXT_TELEMETRY_DISABLED=1", "NEXT_PUBLIC_RUNTIME_UI=1",
    `LLV_GATE_FULL_TYPES=${REMOTE_ROOT}`, REMOTE_BUN, "run", "build"]);
  // Its consumers share its project, so their jobs follow it on one cache.
  const mcp = dgRunRoute("MCP size budgets", [REMOTE_BUN, "test", "./src/lib/mcp/answerSizes.test.ts"], stepEnv, callerEnv, route, "/w.ts", "/bun", { bun: "1.4.0", build: { mode: "use", token } });
  expect(flags(mcp)).toEqual(["--dg-run", "/bin/dg-run", "--project", "gate-lane-runtime-build", "--light", "--bun", "1.4.0", "--build", `use:${token}`]);
  const host = dgRunRoute("runtime host", [REMOTE_BUN, "scripts/verify-runtime-host.ts", "--runtime", REMOTE_BUN], stepEnv, callerEnv, route, "/w.ts", "/bun", { bun: "1.4.0", build: { mode: "use", token } });
  expect(flags(host)).toEqual(["--dg-run", "/bin/dg-run", "--project", "gate-lane-runtime-build", "--bun", "1.4.0", "--build", `use:${token}`]);
  expect(tail(host)).toEqual(["env", "NODE_OPTIONS=--max-old-space-size=11264", REMOTE_BUN, "scripts/verify-runtime-host.ts", "--runtime", REMOTE_BUN]);
  const last = dgRunRoute("runtime negative controls", [REMOTE_BUN, "scripts/verify-bun-runtime-controls.ts"], stepEnv, callerEnv, { ...route, deadline: 1_000_000 }, "/w.ts", "/bun", { bun: "1.4.0", build: { mode: "last", token } });
  expect(flags(last)).toEqual(["--dg-run", "/bin/dg-run", "--project", "gate-lane-runtime-build", "--bun", "1.4.0", "--build", `last:${token}`, "--deadline", "1000000", "--reserve", String(2 * 60_000)]);
  const verdicts = dgRunRoute("runtime verdict tests", [REMOTE_BUN, "test", "./src/runtime.test.ts"], stepEnv, callerEnv, route, "/w.ts", "/bun", { bun: "1.4.0" });
  expect(flags(verdicts)).toEqual(["--dg-run", "/bin/dg-run", "--project", "gate-lane-runtime-verdict-tests", "--light", "--bun", "1.4.0"]);
  // Each Codex version is its own job with its own executable.
  const engine = dgRunRoute("native Codex 0.1.0", [REMOTE_BUN, "scripts/verify-native-codex-runtime.ts", REMOTE_CODEX, "--engine-only"], stepEnv, callerEnv, { ...route, deadline: 1_000_000 }, "/w.ts", "/bun", { bun: "1.4.0", codex: "0.1.0" });
  expect(flags(engine)).toEqual(["--dg-run", "/bin/dg-run", "--project", "gate-lane-native-Codex-0.1.0", "--light", "--bun", "1.4.0", "--codex", "0.1.0", "--deadline", "1000000", "--reserve", String(4 * 60_000)]);
  // The shared contracts compare against the base, which the job rebuilds.
  const shared = dgRunRoute("native Codex shared contracts", [REMOTE_BUN, "scripts/verify-native-codex-runtime.ts", "--shared-only"], { ...stepEnv, LLV_GATE_COMPARE_BASE: base }, callerEnv, route, "/w.ts", "/bun", { bun: "1.4.0" });
  expect(flags(shared)).toEqual(["--dg-run", "/bin/dg-run", "--project", "gate-lane-native-Codex-shared-contracts", "--base", base, "--bun", "1.4.0"]);
  expect(tail(shared)).toContain(`LLV_GATE_COMPARE_BASE=${base}`);
  for (const step of ["privacy", "frozen install"]) expect(routes(step, route)).toBeFalse();
  expect(routes("Viewer build", route)).toBeTrue();
  expect(routes("Viewer build", { ...route, runner: "off" })).toBeFalse();
  expect(routes("native Codex 0.3.0", { ...route, setting: undefined })).toBeFalse();
});

test("a command that names the Viewer's own copy of a gate tool names the checkout's copy on the test machine", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "gate-dg-run-tools-")); roots.push(dir);
  mkdirSync(path.join(dir, "scripts"));
  writeFileSync(path.join(dir, "scripts", "local-gate-tests.ts"), "// the lane's comparator\n");
  const tools = path.resolve(import.meta.dir, "..");
  const route = { runner: "", setting: { prefix: "gate" }, branch: "lane", dgRun: "/bin/dg-run", report: "/r.json", base: "b".repeat(40), root: dir };
  const command = ["bun", path.join(tools, "scripts", "local-gate-tests.ts"), "--base", "b".repeat(40), "./a.test.ts"];
  const tail = (routed: { command: string[] } | undefined) => routed!.command.slice(routed!.command.indexOf("--") + 1);
  expect(tail(dgRunRoute("touched tests", command, {}, {}, route, "/w.ts", "/bun"))).toEqual(["bun", "scripts/local-gate-tests.ts", "--base", "b".repeat(40), "./a.test.ts"]);
  // A file the checkout lacks keeps its name; the checkout's own run of its own tools is unchanged.
  expect(tail(dgRunRoute("touched tests", [...command.slice(0, 1), path.join(tools, "scripts", "absent.ts")], {}, {}, route, "/w.ts", "/bun"))).toEqual(["bun", path.join(tools, "scripts", "absent.ts")]);
  expect(tail(dgRunRoute("touched tests", command, {}, {}, { ...route, root: tools }, "/w.ts", "/bun"))).toEqual(command);
});

/** Runs one routed step through the real wrapper and its remote script
 * against the stub dg-run, with a persistent project cache under `store`. */
function remoteStep(dir: string, repo: string, step: string, command: string[], needs: RemoteNeeds, calls: string, store: string) {
  const report = path.join(dir, `report-${randomBytes(4).toString("hex")}.json`);
  const routed = dgRunRoute(step, command, { TMPDIR: dir }, { ...process.env, STUB_DG_CALLS: calls, STUB_DG_MODE: "remote", STUB_REMOTE_BIN: path.join(dir, "remote-bin"),
    STUB_PRIVACY: "pass", DG_RUN_GATE_STORE: store, LLV_VIEWER_CONTROL_URL: undefined },
  { runner: "", setting: { prefix: "gate" }, branch: "lane", dgRun: path.join(dir, "dg-run"), report, root: repo }, path.join(dir, "entry.ts"), process.execPath, needs)!;
  const result = spawnSync(routed.command[0]!, [...routed.command.slice(1, 2), "--pauses", "0,0", ...routed.command.slice(2)], { cwd: repo, env: routed.env, encoding: "utf8", timeout: 60_000 });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, receipt: JSON.parse(readFileSync(report, "utf8")) as { exit?: number; kind?: string; cause?: string } };
}
const STUB_NPM = `#!/bin/sh
prefix= spec=
while [ $# -gt 0 ]; do case "$1" in --prefix) prefix=$2; shift 2;; -*) shift;; *) spec=$1; shift;; esac; done
echo "npm $spec" >> "$STUB_DG_CALLS"
case "$spec" in
  bun@*) mkdir -p "$prefix/node_modules/.bin"; printf '#!/bin/sh\\n[ "$1" = --version ] && echo %s && exit 0\\nexec /bin/sh "$@"\\n' "\${spec#bun@}" > "$prefix/node_modules/.bin/bun"; chmod +x "$prefix/node_modules/.bin/bun";;
  @openai/codex@*) case "$(uname -m)" in x86_64) cpu=x64 triple=x86_64;; *) cpu=arm64 triple=aarch64;; esac
    bin="$prefix/node_modules/@openai/codex-linux-$cpu/vendor/$triple-unknown-linux-musl/bin"; mkdir -p "$bin"; printf '#!/bin/sh\\necho codex %s\\n' "\${spec##*@}" > "$bin/codex"; chmod +x "$bin/codex";;
esac
`;
function remoteFixture() {
  const dir = mkdtempSync(path.join(tmpdir(), "gate-dg-run-runtime-")); roots.push(dir);
  const { repo } = fixture(dir);
  const bin = path.join(dir, "remote-bin"), calls = path.join(dir, "calls.log"), store = path.join(dir, "cache", "delegatus-gate");
  mkdirSync(bin);
  writeFileSync(path.join(dir, "dg-run"), STUB_DG_RUN); chmodSync(path.join(dir, "dg-run"), 0o755);
  // The machine's own Bun reports no version, so the pinned one is installed.
  writeFileSync(path.join(bin, "bun"), STUB_BUN); chmodSync(path.join(bin, "bun"), 0o755);
  writeFileSync(path.join(bin, "npm"), STUB_NPM); chmodSync(path.join(bin, "npm"), 0o755);
  writeFileSync(path.join(dir, "entry.ts"), entry(calls));
  writeFileSync(calls, "");
  return { dir, repo, calls, store, npm: () => readFileSync(calls, "utf8").split("\n").filter(line => line.startsWith("npm ")) };
}

test("the test machine installs the pinned Bun and the Codex version once into the project cache and names them in the command", () => {
  const { dir, repo, calls, store, npm } = remoteFixture();
  const command = ["/bin/sh", "-c", 'echo "bun=$("$1" --version) codex=$("$2") path=$(command -v bun) git=${GIT_AUTHOR_EMAIL-unset}/${GIT_COMMITTER_DATE-unset}/${GIT_CONFIG_GLOBAL-unset}"', "probe", REMOTE_BUN, REMOTE_CODEX];
  const first = remoteStep(dir, repo, "native Codex 0.9.1", command, { bun: "9.8.7", codex: "0.9.1" }, calls, store);
  expect(first.status).toBe(0);
  // The rebuild's own Git identity, dates and configuration never reach the
  // command: fixture commits keep the identities their tests give them.
  expect(first.stdout).toContain(`bun=9.8.7 codex=codex 0.9.1 path=${store}/bun-9.8.7/node_modules/.bin/bun git=unset/unset/unset`);
  expect(npm()).toEqual(["npm bun@9.8.7", "npm @openai/codex@0.9.1"]);
  // A second job of the project reads them from its cache.
  expect(remoteStep(dir, repo, "native Codex 0.9.1", command, { bun: "9.8.7", codex: "0.9.1" }, calls, store).status).toBe(0);
  expect(npm()).toHaveLength(2);
  // A failed install is no verdict, and the command never starts.
  writeFileSync(path.join(dir, "remote-bin", "npm"), "#!/bin/sh\necho 'npm error 404 Not Found' >&2\nexit 1\n");
  const failed = remoteStep(dir, repo, "native Codex 0.9.2", command, { bun: "9.8.7", codex: "0.9.2" }, calls, store);
  expect(failed.status).toBe(75);
  expect(failed.receipt).toMatchObject({ kind: "remote-runner-unavailable", cause: expect.stringContaining("installing @openai/codex@0.9.2 failed") });
  expect(failed.stdout).not.toContain("bun=");
}, 120_000);

test("the Viewer build hands its output to its consumers through the project cache; a consumer without that build has no verdict", () => {
  const { dir, repo, calls, store } = remoteFixture();
  const token = "feedfacecafebeef", other = "0000000011111111";
  const build = (code: number) => ["/bin/sh", "-c", `mkdir -p .next && echo "$1" > .next/BUILD_ID && echo built > a.txt && exit ${code}`, "build", token];
  const read = ["/bin/sh", "-c", 'echo "id=$(cat .next/BUILD_ID) a=$(cat a.txt)"'];
  expect(remoteStep(dir, repo, "Viewer build", build(0), { build: { mode: "save", token } }, calls, store).status).toBe(0);
  // Each consumer gets a fresh copy of the checkout, then the build's
  // additions and changes on top of it.
  for (const [step, mode] of [["MCP size budgets", "use"], ["Viewer runtime", "use"], ["runtime negative controls", "last"]] as const) {
    const consumer = remoteStep(dir, repo, step, read, { build: { mode, token } }, calls, store);
    expect(consumer.status).toBe(0);
    expect(consumer.stdout).toContain(`id=${token} a=built`);
  }
  // The last consumer removed it.
  const late = remoteStep(dir, repo, "runtime host", read, { build: { mode: "use", token } }, calls, store);
  expect(late.status).toBe(75);
  expect(late.receipt).toMatchObject({ kind: "remote-runner-unavailable", cause: expect.stringContaining("the Viewer build of this publication is not in the project cache") });
  expect(late.stdout).not.toContain("id=");
  // A failed build keeps nothing, and another publication's token finds nothing.
  expect(remoteStep(dir, repo, "Viewer build", build(1), { build: { mode: "save", token: other } }, calls, store).status).toBe(1);
  expect(remoteStep(dir, repo, "MCP size budgets", read, { build: { mode: "use", token: other } }, calls, store).status).toBe(75);
  expect(remoteStep(dir, repo, "Viewer build", build(0), { build: { mode: "save", token } }, calls, store).status).toBe(0);
  expect(remoteStep(dir, repo, "MCP size budgets", read, { build: { mode: "use", token: other } }, calls, store).status).toBe(75);
}, 180_000);

test("the gate and the wrapper name the test machine's arguments alike", () => {
  expect([REMOTE_BUN, REMOTE_CODEX, REMOTE_ROOT]).toEqual([BUN_ARG, CODEX_ARG, ROOT_ARG]);
});

// A routed step's runners are the test machine's: the local runner slots that
// keep this machine's test processes in check never hold it back. Here the
// comparator waits for the runtime lane's mark, so the two must overlap.
test("steps the test machine runs take no local test runner slot, so a routed comparator never holds back a routed runtime lane", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "gate-dg-run-slots-")); roots.push(dir);
  const mark = path.join(dir, "runtime-ran");
  const steps: Step[] = [
    { name: "touched tests", command: ["bun", "scripts/local-gate-tests.ts", "--base", "b", "./a.test.ts"], group: "push checks", lane: "tests" },
    { name: "runtime verdict tests", command: ["bun", "test", "./r.test.ts"], group: "push checks", lane: "runtime" },
  ];
  const judgeSlots = (routed: boolean) => {
    rmSync(mark, { force: true });
    const passed: string[] = [];
    return runSteps("pre-push", steps, { root: dir, deadline: null, logDir: dir, runnerCap: 1, say: () => {},
      passes: { reused: () => false, passed: step => { passed.push(step.name); } },
      ...(routed ? { routed: () => true } : {}),
      prepare: (step): Prepared => ({ env: { ...process.env, MARK: mark }, command: step.name === "runtime verdict tests" ? ["/bin/sh", "-c", 'touch "$MARK"']
        : ["/bin/sh", "-c", 'for i in $(seq 60); do [ -f "$MARK" ] && echo "touched-tests: 0 new failures, 0 pre-existing failures, 0 fixed, 0 removed/skipped, 0 flaky" && exit 0; sleep 0.05; done; exit 1'] }),
    }).then(() => passed.sort(), (error: unknown) => error);
  };
  expect(await judgeSlots(true)).toEqual(["runtime verdict tests", "touched tests"]);
  // Run here, the same two share the one local slot and the comparator gives up.
  expect(await judgeSlots(false)).toBeInstanceOf(Error);
}, 60_000);

test.if(process.platform === "linux")("a 90 minute push shares one held privacy slot for 20 minutes and charges each step for scan work", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "shared-admission-")); roots.push(dir);
  const scanning = path.join(dir, "scanning"), resume = path.join(dir, "resume");
  const { repo } = fixture(dir, {
    "scripts/privacy-publication-gate.ts": `
      import fs from "node:fs";
      if (process.argv.includes("--check-commits")) {
        fs.appendFileSync(${JSON.stringify(scanning)}, "scan");
        while (!fs.existsSync(${JSON.stringify(resume)})) await Bun.sleep(10);
      }`,
  });
  const dg = path.join(dir, "dg-run");
  writeFileSync(dg, STUB_DG_RUN, { mode: 0o755 });
  writeFileSync(path.join(dir, "bun"), STUB_BUN, { mode: 0o755 });
  const shared = cpuWaitBudget({ ...process.env, CI: undefined, LLV_CPU_WAIT_ROOTS: "[]", LLV_RECORDED_CHECK_WAIT_ROOT: undefined,
    LLV_GATE_LOCK_DIR: dir, TMPDIR: dir, LLV_GATE_RUNNER_CACHE: path.join(dir, "cache"),
    STUB_REMOTE_BIN: dir, STUB_DG_CALLS: path.join(dir, "calls") });
  const budgets = [cpuWaitBudget(shared.env), cpuWaitBudget(shared.env), cpuWaitBudget(shared.env)];
  const held = await acquirePrivacyPublicationSlot(shared.env);
  let released = false;
  const minute = 60_000, start = Date.now(), deadline = start + 90 * minute;
  let elapsed = 0;
  const clock = spyOn(Date, "now").mockImplementation(() => start + elapsed);
  const monotonic = spyOn(performance, "now").mockImplementation(() => elapsed);
  const report = (index: number) => path.join(dir, `report-${index}`);
  const run = (index: number) => main(["--dg-run", dg, "--project", "p", "--report", report(index), "--deadline", String(deadline), "--", "true"],
    { ...budgets[index]!.env, LLV_GATE_RUNNER_SCAN_TIMEOUT_MS: index === 2 ? "1000" : "10000" }, repo);
  const pending: Promise<number>[] = [];
  try {
    pending.push(run(0));
    await Promise.resolve();
    pending.push(run(1), run(2));
    elapsed = 20 * minute;
    held.release(); released = true;
    for (let i = 0; i < 500 && !existsSync(scanning); i++) await Bun.sleep(10);
    expect(existsSync(scanning)).toBeTrue();
    elapsed += 2000;
    writeFileSync(resume, "");
    expect(await Promise.all(pending)).toEqual([0, 0, 75]);
    expect(readFileSync(scanning, "utf8")).toBe("scan");
    expect([shared, ...budgets].map(b => b.elapsed())).toEqual(Array(4).fill(20 * minute));
    for (const index of [0, 1]) expect(JSON.parse(readFileSync(report(index), "utf8"))).toMatchObject({ timeout: 5383, exit: 0 });
    expect(readFileSync(report(2), "utf8")).toContain("concurrent scan");
  } finally {
    if (!released) held.release();
    writeFileSync(resume, "");
    await Promise.allSettled(pending);
    clock.mockRestore(); monotonic.mockRestore();
    for (const b of [...budgets, shared]) b.close();
  }
}, 30_000);

test.if(process.platform === "linux")("the held scan slot expires at the finite admission bound and can be claimed again", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "admission-limit-")); roots.push(dir);
  const env = { ...process.env, LLV_GATE_LOCK_DIR: dir, LLV_CPU_WAIT_ROOTS: "[]" };
  const held = await acquirePrivacyPublicationSlot(env);
  const clock = spyOn(performance, "now").mockReturnValue(0);
  try {
    const pending = acquirePrivacyPublicationSlot(env, undefined, { timeoutMs: SCAN_ADMISSION_MS, observeWait() {} });
    clock.mockReturnValue(SCAN_ADMISSION_MS);
    await expect(pending).rejects.toThrow("privacy publication slot unavailable");
  } finally { held.release(); clock.mockRestore(); }
  (await acquirePrivacyPublicationSlot(env)).release();
});

test("head and baseline comparison inputs follow the native fixture, including its first appearance", async () => {
  const { environmentFingerprint } = await import("./gate-cache");
  const { comparisonFileEnvironment } = await import("./local-gate-tests");
  const root = mkdtempSync(path.join(tmpdir(), "comparison-pin-"));
  try {
    const file = path.join(root, "codex");
    const pin = { NODE_ENV: "test" as const, LLV_GATE_INJECTION_CODEX: file };
    for (const suite of ["injectCli", "injectResponses"]) {
      const name = "src/lib/runtime/codexAppServerHost." + suite + ".test.ts";
      expect(comparisonFileEnvironment(path.join(root, suite), pin, name).LLV_CODEX_BINARY).toBe(file);
    }
    const before = environmentFingerprint({ NODE_ENV: "test" });
    const missing = environmentFingerprint(pin);
    writeFileSync(file, "fixture A");
    const first = environmentFingerprint(pin);
    expect(environmentFingerprint(pin)).toBe(first);
    writeFileSync(file, "fixture B");
    expect(new Set([before, missing, first, environmentFingerprint(pin),
      environmentFingerprint({ ...pin, LLV_GATE_INJECTION_CODEX: file + "-other" })]).size).toBe(5);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
