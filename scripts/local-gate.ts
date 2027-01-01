import { recordGateSandbox, releaseGateSandbox, retainGateSandbox } from "./gateSandboxRecords";
import { gateTaskDiagnostics } from "./gate-tasks";
import { AppServerCloudTransport, cloudCheckInputs, cloudRefusalLine, runCloudChecks } from "./cloud-checks";
import { cloudCheckConfig } from "./cloud-check-config";
import { checkExecutionSettings } from "./cloud-check-settings";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { procBackend } from "../src/lib/proc";
import { SUPPORTED_CODEX_VERSIONS } from "../src/lib/accounts/codexVersions";
import { captureProcessIdentity, processIdentityMayOwn, processIdentityMayRun, type ProcessIdentity } from "../src/lib/processIdentity";
import { closeSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { cpuBudgetTimer, cpuInheritedWaitMs, cpuWaitBudget, reportCpuWait } from "../src/lib/runtime/cpuAdmissionBudget";
import { cacheDirectory, checkEnvironment, createFileHasher, dependencyTreeFingerprint, environmentFingerprint, fileFingerprint, fingerprint, GateCache, gateToolFiles, installedFingerprint, shellStartupFingerprint, workingInputsFingerprint } from "./gate-cache";
import { publicationHookDeadline, publicationPushBudgetMs } from "../src/lib/pipelines/gateBudget";
import { publicationCheckBinding, consumePublicationCheckReceipt, writePublicationCheckReceipt } from "../src/lib/git/publicationCheckReceipt";
import { admissionExpiryCode, publicationDeadlineOnly, PUBLICATION_CLOUD_FALLBACK, PUBLICATION_MEMORY_DEFERRAL, STEP_ADMISSION_EXPIRED } from "../src/lib/pipelines/publication";
import { incompleteComparisonCount, incompleteComparisonFiles, isSafeIncompleteTestPath, ownedTestCleanupRefusal } from "./touched-test-output";
import { readSafeRegularFile } from "./privacy-safe-path";
import { ciPublicationPlan, gatePlan, isTest, NATIVE_GROUP, pinnedBunVersion, proseOnly, stagedReadEnv, type Mode, type Step } from "./gate-plan";
import { planBudget, readTestDurations, recordTestDurations, type ExecutionPlace, type PlannedCheck } from "./gate-budget";
import { publicationMemoryBytes, samplePublicationRss, waitForPublicationMemory } from "./publication-memory";
import { nestedComparisonFile, sharesPortableRunner, TEST_RUNNER_CAP_ENV, TEST_RUNNER_PROTOCOL, testRunnerCap, TestRunnerSlots } from "./gate-test-slots";
import { machineHome } from "../src/lib/runtime/cpuAdmission";

export { discover, pinnedBunVersion, plan, NATIVE_GROUP, type Mode, type PlanEnvironment, type Step } from "./gate-plan";

/** The cold full-project check needs headroom for generated Next validators. */
export function viewerBuildEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...env, NODE_ENV: "production", NEXT_TELEMETRY_DISABLED: "1", NEXT_PUBLIC_RUNTIME_UI: "1",
    LLV_GATE_MEM: env.LLV_GATE_MEM ?? "14G" };
}

/** A pipeline may inherit TMPDIR below live state/scratch. Nested runtime
 * probes replace TMPDIR again, losing that exemption. Use an OS temp root
 * outside the operator installation for the gate's whole sandbox tree.
 */
export function gateTemporaryRoot(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  if (env.NODE_ENV === "test" && env.TMPDIR) return env.TMPDIR;
  return platform === "win32" ? tmpdir() : "/var/tmp";
}

/** The Viewer deliberately mounts /var/tmp read-only. Its controller-owned
 * Git hooks can use /tmp instead, without inheriting an operator scratch root.
 * Attempt creation directly so a permission or mount change cannot race a probe.
 */
export function createGateSandbox(
  platform: NodeJS.Platform = process.platform,
  create: (prefix: string) => string = mkdtempSync,
  env: NodeJS.ProcessEnv = process.env,
): string {
  try {
    return recordGateSandbox(create(path.join(gateTemporaryRoot(platform, env), "delegatus-local-gate-")));
  } catch (error) {
    if (env.NODE_ENV === "test" && env.TMPDIR) throw error;
    if (platform === "win32" || !["EROFS", "EACCES", "ENOENT"].includes((error as NodeJS.ErrnoException)?.code ?? "")) throw error;
    return recordGateSandbox(create(path.join("/tmp", "delegatus-local-gate-")));
  }
}

export const ISOLATED_DIRECTORY_KEYS = ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR",
  "LLV_STATE_DIR", "TMPDIR", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "GEMINI_CLI_HOME", "LLV_CODEX_HOME", "LLV_CLAUDE_HOME"] as const;

/** Everything that might resolve state, including build imports, is sandboxed. */
export function isolatedEnvironment(root: string, inherited: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...inherited };
  if (inherited.LLV_DOCKER_NSENTER_SHIMS === "1" || process.env.LLV_DOCKER_NSENTER_SHIMS === "1") env.LLV_DOCKER_NSENTER_SHIMS = "1";
  // Git exports these to hooks. Keeping them makes a fixture's `git -C`
  // operate on the pushing repository instead of the fixture repository.
  for (const key of [
    "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS",
    "GIT_CONFIG_COUNT", "GIT_OBJECT_DIRECTORY", "GIT_DIR", "GIT_WORK_TREE",
    "GIT_IMPLICIT_WORK_TREE", "GIT_GRAFT_FILE", "GIT_INDEX_FILE",
    "GIT_NO_REPLACE_OBJECTS", "GIT_REPLACE_REF_BASE", "GIT_PREFIX",
    "GIT_SHALLOW_FILE", "GIT_COMMON_DIR",
  ]) delete env[key];
  for (const key of Object.keys(env)) if (/^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(key)) delete env[key];
  // Preserve explicit slot/queue overrides through isolation. Leave the
  // default unset: gate-slot keeps its shared /var/tmp locks, while the CPU
  // queue remains in the same writable machine cache as the Viewer.
  for (const key of ISOLATED_DIRECTORY_KEYS) {
    env[key] = path.join(root, key.toLowerCase());
    mkdirSync(env[key]!, { recursive: true });
  }
  delete env.LLV_STATE_OWNER;
  delete env.LLV_GATE_STATE_DIR;
  delete env.LLV_INBOX_DIR;
  delete env.DELEGATUS_STATE_DIR;
  delete env.OPENCODE_DB;
  // A Viewer that pushes for a lane carries its own interface language, its
  // launcher handoff and its token. Tests assert the defaults.
  for (const key of ["LLV_LANG", "LLV_LAUNCHER_REEXEC", "LLV_LAUNCHER_CHECKOUT", "LLV_TOKEN", "LLV_DEBUG", "DELEGATUS_DEBUG"]) delete env[key];
  env.CLAUDE_CODE_TMPDIR = env.TMPDIR;
  env.NODE_ENV = "test";
  env.LLV_VIEWER_CONTROL_URL = "http://127.0.0.1:1";
  // An isolated check, its fixtures and comparator file runs stay on this
  // machine; a remote run already happens one level up (scripts/gate-runner).
  env.LLV_GATE_RUNNER = "off";
  return env;
}

/** One build and its consumers share a private tree. Next holds .next/lock
 * for the whole build; another verifier or an agent may be building the lane
 * already. Never contend on that output, remove its lock, or reuse its result.
 * Copy the current inputs, including staged/unstaged and new files; dependencies
 * are read-only and generated output belongs only to this invocation.
 */
export function createRuntimeCheckTree(root: string, sandbox: string): string {
  const tree = mkdtempSync(path.join(sandbox, "runtime-"));
  const generated = new Set(["node_modules", ".next", "dist", "tsconfig.tsbuildinfo"]);
  try {
    const files = new Set(git(root, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"]).split("\0").filter(Boolean));
    for (const file of files) {
      if (generated.has(file.split("/")[0]!)) continue;
      const source = path.join(root, file);
      if (!existsSync(source)) continue; // A tracked deletion is a current input too.
      const target = path.join(tree, file);
      mkdirSync(path.dirname(target), { recursive: true });
      cpSync(source, target, { recursive: true, verbatimSymlinks: true });
    }
    symlinkSync(path.join(root, "node_modules"), path.join(tree, "node_modules"), "dir");
    return tree;
  } catch (error) {
    rmSync(tree, { recursive: true, force: true });
    throw error;
  }
}

function git(root: string, args: string[], env = process.env): string {
  const result = spawnSync("git", args, { cwd: root, env, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.trim()}`);
  return result.stdout.trimEnd();
}
/** A cold cache installs under machine admission; its queue wait extends
    the execution deadline, while cancellation still stops the installer. */
async function install(command: string[], root: string, env: NodeJS.ProcessEnv, until: number, cancel?: AbortSignal): Promise<void> {
  const outcome = await execute(command, root, env, until, undefined, cancel);
  if (outcome.leaked) throw new ContainmentFailed(`installing ${command.at(-1)}`, outcome.leaked, outcome.cancelled);
  if (outcome.stopped) throw new StoppedPreparing(outcome.ranMs ?? 0);
  if (outcome.code !== 0) throw new Error(`installing ${command.at(-1)} failed (${outcome.code})`);
}
async function pinnedRuntime(root: string, cache: string, until: number, cancel?: AbortSignal, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const version = pinnedBunVersion(readFileSync(path.join(root, "Dockerfile"), "utf8"));
  const current = spawnSync(process.execPath, ["--version"], { encoding: "utf8", env });
  if (current.status === 0 && current.stdout.trim() === version) return process.execPath;
  const prefix = path.join(cache, `bun-${version}`);
  const binary = path.join(prefix, "node_modules/.bin/bun");
  if (!existsSync(binary)) await install(["bash", "scripts/gate-slot.sh", "npm", "install", "--prefix", prefix, "--no-save", `bun@${version}`], root, env, until, cancel);
  const actual = spawnSync(binary, ["--version"], { encoding: "utf8", env });
  if (actual.status !== 0 || actual.stdout.trim() !== version) throw new Error("cached Bun does not match Dockerfile pin");
  return binary;
}
export async function codexFixture(root: string, cache: string, version: string, until: number, env: NodeJS.ProcessEnv = process.env, cancel?: AbortSignal): Promise<string> {
  if (process.platform !== "linux" || !["x64", "arm64"].includes(process.arch)) throw new Error("native Codex local gate currently requires Linux x64/arm64");
  const prefix = path.join(cache, `codex-${version}`);
  const target = process.arch === "x64" ? "x86_64" : "aarch64";
  const binary = path.join(prefix, `node_modules/@openai/codex-linux-${process.arch}/vendor/${target}-unknown-linux-musl/bin/codex`);
  if (!existsSync(binary)) await install(["bash", path.join(root, "scripts/gate-slot.sh"), "npm", "install", "--prefix", prefix, "--no-save", "--ignore-scripts", `@openai/codex@${version}`], root, env, until, cancel);
  if (!existsSync(binary)) throw new Error("native Codex fixture was not installed");
  return binary;
}
/** Brings origin/main up to date unless the deadline comes first; planning
    then uses the origin/main already present. */
export async function fetchMain(root: string, until: number, deadline?: PushDeadline): Promise<"fetched" | "failed" | "stopped"> {
  const budget = cpuWaitBudget(process.env);
  try {
    const outcome = await execute(["git", "fetch", "origin", "main", "--quiet"], root, budget.env, until, null);
    if (outcome.leaked) throw new ContainmentFailed("fetching origin/main", outcome.leaked);
    return outcome.stopped ? "stopped" : outcome.code === 0 ? "fetched" : "failed";
  } finally {
    // Planning starts a fresh ledger; retain this completed wait before its
    // markers are removed, without changing the original execution budget.
    if (deadline) deadline.cpuWaitMs = (deadline.cpuWaitMs ?? 0) + budget.elapsed();
    budget.close();
  }
}

export interface PushDeadline { at: number; startedAt: number; cpuWaitMs?: number }

/** `LLV_GATE_PUSH_DEADLINE` (Unix ms) is set by a bounded caller such as the
    publication controller. Fetch, installs and checks use that execution
    deadline; CPU queue waits extend it. Nothing starts once its execution
    budget is spent. Local reads (Git plumbing, planning) run outside it.
    Without it main derives the repository's default budget after planning. */
export function pushDeadline(env: Partial<NodeJS.ProcessEnv>, startedAt: number, admitted = false): PushDeadline | null {
  const raw = env.LLV_GATE_PUSH_DEADLINE;
  if (raw === undefined || raw === "") return null;
  const at = Number(raw);
  if (!Number.isSafeInteger(at) || at <= 0) throw new Error("LLV_GATE_PUSH_DEADLINE must be a Unix time in milliseconds");
  // The slot supervisor starts a fresh ledger after admission. Read the
  // caller's completed admission interval before starting the check plan.
  const waited = admitted && env.LLV_GATE_ADMISSION_WAIT_ROOTS
    ? cpuInheritedWaitMs({ NODE_ENV: env.NODE_ENV ?? process.env.NODE_ENV, LLV_CPU_WAIT_ROOTS: env.LLV_GATE_ADMISSION_WAIT_ROOTS }) : 0;
  return { at: at + waited, startedAt };
}
const seconds = (ms: number) => `${Math.max(0, Math.round(ms / 1000))} s`;
export function budgetSeconds(deadline: PushDeadline): number {
  return Math.max(0, Math.round((deadline.at - deadline.startedAt) / 1000));
}
/** Said for every check the push budget left to the hosted job. The colon
    keeps it from reading as a phase marker. */
export function deferredLine(mode: Mode, step: Step, deadline: PushDeadline, outcome: Pick<Outcome, "ranMs" | "preparing">, ref = "<branch>"): string {
  const when = outcome.ranMs === null ? "before it could start"
    : outcome.preparing ? `while it was being prepared after ${seconds(outcome.ranMs)}` : `after it had run ${seconds(outcome.ranMs)}`;
  return `${mode}: left to the hosted job: "${step.name}" was stopped ${when}, when the push budget of ${budgetSeconds(deadline)} s ran out; `
    + `its verdict comes from the "Bun runtime pin" workflow (gh workflow run bun-runtime.yml --ref ${ref})`;
}
/** A decisive step the caller's deadline stopped. The publication reads this
    line as an interrupted push (src/lib/pipelines/git.ts), not as a refusal. */
export const NO_VERDICT_PREFIX = "no verdict within the push budget of ";
export class NoVerdict extends Error {
  constructor(step: Step, deadline: PushDeadline, outcome: Pick<Outcome, "ranMs" | "preparing">) {
    const what = outcome.ranMs === null ? "could not start"
      : outcome.preparing ? `was stopped while it was being prepared after ${seconds(outcome.ranMs)}`
        : `was still running after ${seconds(outcome.ranMs)} and was stopped`;
    super(`${NO_VERDICT_PREFIX}${budgetSeconds(deadline)} s: "${step.name}" ${what}; nothing was judged`);
  }
}
/** A stopped step whose processes outlived the stop: the push fails, since a
    retry would start beside them. */
export class ContainmentFailed extends Error {
  constructor(what: string, leaked: string, cancelled = false) {
    super(`${what} was stopped ${cancelled ? "when another check in its group failed" : "at the push deadline"}, but ${leaked}; stop them before pushing again`);
  }
}
class StoppedPreparing extends Error {
  constructor(readonly ranMs: number) { super("stopped while preparing"); }
}

function cgroupOf(pid: number | "self"): string | null {
  try { return readFileSync(`/proc/${pid}/cgroup`, "utf8").split("\n").find(line => line.startsWith("0::"))?.slice(3) ?? null; }
  catch { return null; }
}
function live(pid: number): boolean {
  try { process.kill(pid, 0); } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
  return process.platform !== "linux" || !procBackend.processExited(pid);
}
function procEntries(): number[] | null {
  try { return readdirSync("/proc").filter(name => /^\d+$/.test(name)).map(Number); } catch { return null; }
}
/** The wall-clock end of one stop. A process-table query is a synchronous
    `ps` where there is no /proc, so each one is capped by what is left. */
interface Cleanup { ends: number; late: boolean }
/** `ps` where there is no /proc (macOS); null when it cannot be read either,
    or not before the cleanup ends. */
function ps(columns: string[], cleanup: Cleanup, environment = false): string[] | null {
  const timeout = cleanup.ends - Date.now();
  if (timeout <= 0) { cleanup.late = true; return null; }
  const args = ["-A", "-ww", ...columns.flatMap(column => ["-o", `${column}=`])];
  // BSD ps appends the environment with -E, procps with the BSD-style `e`.
  if (environment) args.push(process.platform === "linux" ? "e" : "-E");
  const result = spawnSync("ps", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, timeout, killSignal: "SIGKILL" });
  if (result.status !== 0 && Date.now() >= cleanup.ends) cleanup.late = true;
  return result.status === 0 ? result.stdout.split("\n").filter(line => line.trim()) : null;
}
/** Bracket the environment listing with plain argv. Only the appended suffix
    of a stable PID, start time and command can establish ownership. */
function psHolders(token: string, cleanup: Cleanup): number[] | null {
  const columns = ["pid", "lstart", "command"];
  const listing = (environment = false) => {
    const lines = ps(columns, cleanup, environment);
    if (!lines) return null;
    const rows = new Map<number, string>();
    for (const line of lines) {
      const pid = Number(/^\s*(\d+)\s/.exec(line)?.[1]);
      if (!Number.isSafeInteger(pid) || pid <= 0 || rows.has(pid)) return null;
      rows.set(pid, line);
    }
    return rows;
  };
  const before = listing();
  if (!before) return null;
  const combined = listing(true);
  if (!combined) return null;
  const after = listing();
  if (!after) return null;
  const result: number[] = [];
  for (const [pid, line] of combined) {
    if (!line.includes(token)) continue;
    const argv = before.get(pid);
    if (!argv || argv !== after.get(pid) || !line.startsWith(argv + " ")) continue;
    const prefix = `${STEP_TOKEN}=`;
    const bindings = line.slice(argv.length + 1).split(" ").filter(field => field.startsWith(prefix));
    if (bindings.length === 1 && bindings[0].slice(prefix.length).split(",").includes(token)) result.push(pid);
  }
  return result;
}
/** Every process that inherited this step's token, wherever it was reparented;
    null when no process table could be read. */
function holders(token: string, cleanup: Cleanup): number[] | null {
  const entries = procEntries();
  if (!entries) return psHolders(token, cleanup);
  const binding = `\0${STEP_TOKEN}=`;
  return entries.filter(pid => {
    try {
      const environment = `\0${readFileSync(`/proc/${pid}/environ`, "latin1")}`;
      for (let at = environment.indexOf(binding); at >= 0;) {
        const start = at + binding.length;
        const end = environment.indexOf("\0", start);
        if (environment.slice(start, end < 0 ? undefined : end).split(",").includes(token)) return true;
        if (end < 0) break;
        at = environment.indexOf(binding, end);
      }
      return false;
    } catch { return false; }
  });
}
function scopeMembers(scope: string): number[] {
  const directory = path.join("/sys/fs/cgroup", scope);
  try {
    return [...readFileSync(path.join(directory, "cgroup.procs"), "utf8").split("\n").filter(Boolean).map(Number),
      ...readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isDirectory())
        .flatMap(entry => scopeMembers(path.join(scope, entry.name)))];
  } catch { return []; }
}
/** Worker leaves sit below their owned service. Never stop a containing unit
 * of this hook, including when the hook itself runs in a worker leaf. */
function stepGroup(group: string, own: string | null): string | null {
  const parts = group.split("/");
  for (let end = parts.length; end > 0; end--) {
    const name = parts[end - 1]!;
    if (!name.endsWith(".scope") && !/^delegatus-gate-.+\.service$/.test(name)) continue;
    const unit = parts.slice(0, end).join("/");
    return own === unit || own?.startsWith(`${unit}/`) ? null : unit;
  }
  return null;
}
/** The tree under `root`; null when no process table could be read. */
function descendants(root: number, cleanup: Cleanup): number[] | null {
  const children = new Map<number, number[]>();
  const adopt = (pid: number, parent: number) => children.set(parent, [...(children.get(parent) ?? []), pid]);
  const entries = procEntries();
  if (!entries) {
    const table = ps(["pid", "ppid"], cleanup);
    if (!table) return null;
    for (const line of table) { const [pid, parent] = line.trim().split(/\s+/).map(Number); adopt(pid!, parent!); }
  }
  for (const pid of entries ?? []) {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      adopt(pid, Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]));
    } catch { /* exited while listed */ }
  }
  const found: number[] = [];
  for (let queue = [root]; queue.length;) for (const child of children.get(queue.shift()!) ?? []) { found.push(child); queue.push(child); }
  return found;
}
/** Each started step carries its own token and those of its enclosing checks. */
export const STEP_TOKEN = "LLV_GATE_STEP";
/** Stops the step this hook started: its process tree, every process that
    inherited its token, and every owned service or transient scope those run
    in. Workers can occupy leaves below a service outside the step's first
    PID's cgroup, so units are read from every member; a unit containing this
    hook is never one of them. Resolves by CLEANUP_MS,
    process-table queries included, with what survived, or null once nothing
    did. A process counts as gone only when that is proven: when no process
    table can be read in time, the step's helpers cannot be found, and that
    is what it resolves with. */
const CLEANUP_MS = 3_000;
export async function stopStep(pid: number | undefined, token: string): Promise<string | null> {
  const own = cgroupOf("self");
  const scopes = new Set<string>(), signalled = new Map<number, ProcessIdentity>();
  const remember = (member: number) => {
    if (!signalled.has(member)) signalled.set(member, captureProcessIdentity(member));
  };
  // Linux can prove that every thread has exited even before the parent reaps
  // the PID. Keep the identity check elsewhere to avoid a per-PID ps probe.
  const stillRunning = process.platform === "linux" ? processIdentityMayRun : processIdentityMayOwn;
  if (pid !== undefined) remember(pid);
  const cleanup: Cleanup = { ends: Date.now() + CLEANUP_MS, late: false };
  let blind = false;
  const sweep = () => {
    const tree = pid === undefined ? [] : descendants(pid, cleanup), inherited = holders(token, cleanup);
    if (!tree || !inherited) blind = true;
    const members = [...new Set([...(pid === undefined ? [] : [pid]), ...tree ?? [], ...inherited ?? []])].filter(live);
    for (const member of members) {
      remember(member);
      const group = cgroupOf(member);
      const scope = group && stepGroup(group, own);
      if (scope) scopes.add(scope);
    }
    // cgroup.procs stops listing exited tasks before their parents reap them.
    // Retain every identity before killing the unit so the final answer also
    // waits for descendants whose step token was replaced by a nested check.
    for (const scope of scopes) for (const member of scopeMembers(scope)) remember(member);
    for (const member of members) { try { process.kill(member, "SIGKILL"); } catch { /* already gone, or refused: still counted below */ } }
    // Reaches helpers that left the tree and dropped the token as well.
    for (const scope of scopes) { try { writeFileSync(path.join("/sys/fs/cgroup", scope, "cgroup.kill"), "1"); } catch { /* gone, or no cgroup.kill */ } }
  };
  sweep();
  const left = () => {
    const inherited = holders(token, cleanup);
    if (!inherited) blind = true;
    for (const member of [...inherited ?? [], ...[...scopes].flatMap(scopeMembers)]) remember(member);
    return [...signalled.values()].filter(identity => stillRunning(identity)).map(identity => identity.pid);
  };
  let survivors = left();
  for (let attempt = 1; survivors.length && Date.now() < cleanup.ends; attempt++) {
    await Bun.sleep(Math.min(50, cleanup.ends - Date.now()));
    survivors = left();
    if (attempt % 10 === 0 && survivors.length) sweep();
  }
  const unlisted = blind ? `the processes it started could not be listed (no /proc, and ps ${cleanup.late ? `did not answer within ${seconds(CLEANUP_MS)}` : "failed"}), so they could not be proven stopped` : null;
  if (survivors.length) return `${survivors.length} of its processes (${survivors.slice(0, 8).join(", ")}) are still running${scopes.size ? ` in ${[...scopes].join(", ")}` : ""}${unlisted ? `, and ${unlisted}` : ""}`;
  return unlisted;
}

/** The steps this hook is running, by step token. A hook stopped by a signal
    ends each one's tree (stopStep) before it exits: a check, or a queued
    admission (gate-slot and its admission helpers, whose owner is the
    gate-slot shell rather than this hook), otherwise outlives it and holds its
    queue position. A step that was running when the signal arrived never
    returns its outcome, so nothing judges or records the stopped work. The
    hook then ends by the same signal, as it did without a handler. */
const runningSteps = new Map<string, number>();
let terminating: Promise<never> | undefined;
export function terminateHook(signal: NodeJS.Signals, stop = stopStep, raise = (name: NodeJS.Signals) => {
  process.removeAllListeners(name);
  process.kill(process.pid, name);
}): Promise<never> {
  terminating ??= (async () => {
    await Promise.allSettled([...runningSteps].map(([token, pid]) => stop(pid, token)));
    raise(signal);
    return new Promise<never>(() => {});
  })();
  return terminating;
}

/** `cancelled`: stopped by `cancel`, never by the deadline. */
interface Outcome { code: number | null; stopped: boolean; ranMs: number | null; preparing?: boolean; leaked?: string; cancelled?: boolean; signal?: string; refusedBeforeStop?: boolean; incompleteComparison?: boolean; runnerNoVerdict?: string; admissionExpired?: boolean }
/** The step supervisor can disappear while its command remains an orphan.
 * Callers holding disposable inputs must keep them when this verdict is lost. */
export class UnconfirmedStepExit extends Error {
  constructor(step: string, signal?: string, code?: number | null) { super(`\"${step}\" supervisor ${signal ? `was terminated by ${signal}` : `exited with status ${code}`}; command completion is unconfirmed`); }
}
/** The hook owns the verdict deadline. Leave its supervisor time to print the
 * no-verdict line and finish containment before the supervisor stops the hook.
 * Each nested runner receives the current remainder, never an inherited cap. */
export const SUPERVISOR_MARGIN_MS = 30_000;
export function supervisorTimeoutMs(until: number, env: NodeJS.ProcessEnv, now = Date.now()): number {
  return Math.max(1, until + cpuInheritedWaitMs(env) - now) + SUPERVISOR_MARGIN_MS;
}
/** `log` names the file for the step's output; null discards it; absent shows
    it. `cancel` stops the step at once, as the deadline would. */
async function execute(command: string[], root: string, env: NodeJS.ProcessEnv, until: number, log?: string | null, cancel?: AbortSignal): Promise<Outcome> {
  if (cancel?.aborted) return { code: null, stopped: true, ranMs: null, cancelled: true };
  if (until + cpuInheritedWaitMs(env) <= Date.now()) return { code: null, stopped: true, ranMs: null };
  const started = Date.now();
  const fd = log ? openSync(log, "w") : undefined;
  const token = `${process.pid}-${started}-${Math.random().toString(36).slice(2)}`;
  const ancestry = env[STEP_TOKEN] ? `${env[STEP_TOKEN]},${token}` : token;
  let stopping = false, cancelled = false, stopTimer: (() => void) | undefined, onCancel: (() => void) | undefined;
  const budget = cpuWaitBudget(env);
  try {
    const output = fd ?? (log === null ? "ignore" : "inherit");
    // A stopping hook starts nothing new. The check and the spawn run in one
    // turn, so a signal handler cannot fall between them.
    if (terminating) await terminating;
    const child = Bun.spawn({ cmd: command, cwd: root, env: { ...budget.env, [STEP_TOKEN]: ancestry,
      ...(Number.isFinite(until) ? { LLV_OWNED_RUN_TIMEOUT_MS: String(supervisorTimeoutMs(until, env)) } : {}),
    }, stdio: [fd === undefined && log !== null ? "inherit" : "ignore", output, output] });
    runningSteps.set(token, child.pid);
    let stopped!: (leaked: string | null) => void;
    const stop = new Promise<string | null>(resolve => { stopped = resolve; });
    // A child that already exited keeps nothing to stop, and its PID may be reused.
    const halt = (byCancel: boolean) => {
      if (stopping || child.exitCode !== null || child.signalCode) return;
      stopping = true; cancelled = byCancel;
      void stopStep(child.pid, token).then(stopped);
    };
    if (Number.isFinite(until)) {
      const initialWait = cpuInheritedWaitMs(env);
      stopTimer = cpuBudgetTimer(Math.max(0, until + initialWait - Date.now()), () => Math.max(budget.elapsed(), cpuInheritedWaitMs(env) - initialWait), () => halt(false));
    }
    if (cancel) cancel.addEventListener("abort", onCancel = () => halt(true), { once: true });
    // The stop's own answer is bounded; the child's exit is not when it refuses
    // the signal, so whichever comes first ends the wait.
    const code = await Promise.race([child.exited, stop.then(() => null)]);
    if (terminating) await terminating;
    // Owned runners reserve 124 for a deadline after their cleanup. Keep this
    // distinct from a compiler/test refusal even if the supervisor wins a race.
    if (!stopping) return { code, stopped: code === 124, ranMs: Date.now() - started, ...(child.signalCode ? { signal: child.signalCode } : {}) };
    const leaked = await stop;
    // A survivor must not hold this hook open: the push ends with its report.
    if (leaked) child.unref();
    else await child.exited;
    return { code: null, stopped: true, ranMs: Date.now() - started, ...(leaked ? { leaked } : {}), ...(cancelled ? { cancelled } : {}) };
  } finally {
    runningSteps.delete(token);
    stopTimer?.(); budget.close();
    if (onCancel) cancel!.removeEventListener("abort", onCancel);
    if (fd !== undefined) closeSync(fd);
  }
}

export interface Prepared { command: string[]; env: NodeJS.ProcessEnv; root?: string; cleanup?: () => void; completionReceipt?: { path: string; token: string }; requireCompletionReceipt?: true;
  /** The step runs on the test machine through dg-run (scripts/dg-run-step.ts),
   * which writes its receipt here. */
  remote?: { report: string } }

/** Where each admitted publication step runs when dg-run is configured
 * (docs/design/remote-gate-runner.md §8.15). "test machine" steps run only
 * there: without a remote verdict the hook ends with no verdict and never runs
 * the step here instead. Every other step stays on this machine, and its entry
 * names the state it needs here; none of them runs a test file or a build.
 * A step the plan can produce and this table does not name has no place;
 * local-gate.runner.test.ts refuses that. */
export const TEST_MACHINE = "test machine";
export const STEP_PLACES: Readonly<Record<string, string>> = {
  types: TEST_MACHINE,
  eslint: TEST_MACHINE,
  "touched tests": TEST_MACHINE,
  // The same comparator and base as touched tests.
  "Linux tests": TEST_MACHINE,
  "Linux backend": TEST_MACHINE,
  "audit retry tests": TEST_MACHINE,
  // Under the Dockerfile's pinned Bun, which the job installs into its cache
  // when the test machine's own Bun is another version.
  "runtime verdict tests": TEST_MACHINE,
  // The build and the four steps that read it share one dg-run project: the
  // build leaves its output in that project's cache for them.
  "Viewer build": TEST_MACHINE,
  "MCP size budgets": TEST_MACHINE,
  "Viewer runtime": TEST_MACHINE,
  "runtime host": TEST_MACHINE,
  "runtime negative controls": TEST_MACHINE,
  "native Codex shared contracts": TEST_MACHINE,
  privacy: "decides what may leave this machine, so it reads this checkout's commits and runs before anything is sent",
  "staged whitespace": "reads this checkout's Git index",
  "publication whitespace": "reads the pushed commits in this checkout's Git object store",
  "frozen install": "installs into this checkout's node_modules, which the steps that stay here use",
  "supply chain": "verifies the packages installed in this checkout's node_modules",
};
/** The step's place, or undefined for a step this table does not know. Each
 * native Codex version installs its executable into the job's cache. */
export const stepPlace = (step: string): string | undefined => STEP_PLACES[step] ?? (step.startsWith(`${NATIVE_GROUP} `) ? TEST_MACHINE : undefined);
/** The Viewer build and the steps that read its output. */
export const BUILD_STEPS = ["Viewer build", "MCP size budgets", "Viewer runtime", "runtime host", "runtime negative controls"] as const;
const isBuildStep = (step: string) => (BUILD_STEPS as readonly string[]).includes(step);
/** Arguments only the test machine can resolve (scripts/dg-run-step.ts holds
 * the same three strings): its pinned Bun, its Codex executable and the
 * directory of its copy. */
export const REMOTE_BUN = "@DG_RUN_BUN@", REMOTE_CODEX = "@DG_RUN_CODEX@", REMOTE_ROOT = "@DG_RUN_ROOT@";
/** What a routed command receives from the step's environment besides its
 * private directories: the heap limit (tsc needs more than Node's default),
 * the comparator's runner cap and the base the native shared contracts
 * compare against. The Viewer build also gets its production settings. */
const FORWARDED = ["NODE_OPTIONS", "LLV_GATE_TEST_RUNNERS", "LLV_GATE_COMPARE_BASE"] as const;
const BUILD_FORWARDED = ["NODE_ENV", "NEXT_TELEMETRY_DISABLED", "NEXT_PUBLIC_RUNTIME_UI", "LLV_GATE_FULL_TYPES"] as const;
/** Execution time each routed step keeps back from its queue budget (at most
 * half of what is left of the deadline) when its queue wait cannot be
 * credited to a CPU wait ledger: the full compile took about five minutes
 * there, one comparator file has five, and lint a minute or two. A credited
 * wait moves every enclosing deadline instead, so the run keeps all of it. */
export const EXECUTION_RESERVE_MS: Readonly<Record<string, number>> = { types: 8 * 60_000, "touched tests": 6 * 60_000, "Linux tests": 6 * 60_000,
  eslint: 2 * 60_000, "Linux backend": 60_000, "audit retry tests": 60_000, "runtime verdict tests": 3 * 60_000, "Viewer build": 10 * 60_000,
  "MCP size budgets": 2 * 60_000, "Viewer runtime": 3 * 60_000, "runtime host": 3 * 60_000, "runtime negative controls": 2 * 60_000,
  "native Codex shared contracts": 6 * 60_000 };
const NATIVE_RESERVE_MS = 4 * 60_000;
/** Steps that need a regular slot (six CPUs, 22 GiB) whatever their size:
 * the compiler, the build and the servers that load it, and the shared
 * contracts' comparator. Everything else takes a light slot (two CPUs,
 * 4 GiB) unless it names more than three test files. */
const REGULAR_STEPS = new Set(["types", "Viewer build", "Viewer runtime", "runtime host", "runtime negative controls", "native Codex shared contracts"]);

/** What a routed step needs on the test machine that its command cannot name. */
export interface RemoteNeeds { bun?: string; codex?: string; build?: { mode: "save" | "use" | "last"; token: string } }

/** The caller's runner choice for the admitted half. The parent hands the half
 * to gate-slot with LLV_GATE_RUNNER=off so the half itself stays here; this
 * value travels in the plan envelope instead. "off" keeps every step here, as
 * it does for any gate-slot command. A test run or a non-Linux host never
 * routes, as gate-slot does not. */
export function runnerPreference(env: Partial<NodeJS.ProcessEnv>, platform: NodeJS.Platform = process.platform): string {
  if (env.NODE_ENV === "test" || platform !== "linux") return "off";
  return env.LLV_GATE_RUNNER?.trim() ?? "";
}

/** The dg-run setting of the gate runner's configuration file:
 * `"dgRun": {"project": "<prefix>"}` (or `true` for the prefix `delegatus-gate`).
 * Absent, every step stays here as before. */
export function dgRunSetting(configText: string | undefined): { prefix: string } | undefined {
  if (configText === undefined) return;
  let value: unknown;
  try { value = JSON.parse(configText); } catch { return; }
  const setting = (value as { dgRun?: unknown } | null)?.dgRun;
  if (setting === true) return { prefix: "delegatus-gate" };
  const prefix = (setting as { project?: unknown } | null | undefined)?.project;
  if (typeof prefix === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,40}$/.test(prefix)) return { prefix };
}

/** dg-run's stable cache name for one lane's step: jobs that share a name run
 * one after another, so each branch and step gets its own. */
export function dgRunProject(prefix: string, branch: string, step: string): string {
  const slug = (text: string) => text.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-._]+|[-._]+$/g, "");
  let lane = slug(branch) || "detached";
  const tail = `-${slug(step)}`;
  const room = 81 - prefix.length - 1 - tail.length;
  if (lane.length > room) lane = `${lane.slice(0, Math.max(1, room - 9))}-${createHash("sha256").update(branch).digest("hex").slice(0, 8)}`;
  return `${prefix}-${lane}${tail}`;
}

/** Where the gate's own tools are when the publication runs the Viewer's
 * copy of them (LLV_GATE_CANONICAL_TOOLS): a command that names one of them by
 * its absolute path names the checkout's own copy on the test machine, which
 * receives only the checkout. */
const TOOL_ROOT = path.resolve(import.meta.dir, "..");

/** The hosted PR comparator and the remote gate both run these engine
 * fixtures with their ordinary file selections. Resolve the same version. */
export function injectionTestPin(files: readonly string[]): string | undefined {
  const selected = files.some(file => /^(?:\.\/)?src\/lib\/runtime\/codexAppServerHost\.inject(?:Cli|Responses)\.test\.ts$/.test(file));
  return selected ? SUPPORTED_CODEX_VERSIONS[0] : undefined;
}

/** The dg-run invocation for one step, or undefined when it stays here. The
 * wrapper runs in the caller's environment, which holds dg-run's SSH settings;
 * only its scratch and the CPU wait ledger come from the step. */
export function dgRunRoute(step: string, command: readonly string[], stepEnv: Record<string, string | undefined>, callerEnv: Record<string, string | undefined>,
  route: { runner: string | undefined; setting: { prefix: string } | undefined; branch: string; dgRun: string | undefined; report: string; base?: string; deadline?: number; root?: string },
  wrapper: string, execPath = process.execPath, needs: RemoteNeeds = {}): { command: string[]; env: NodeJS.ProcessEnv; remote: { report: string } } | undefined {
  if (!routes(step, route)) return;
  const env: Record<string, string | undefined> = { ...callerEnv, TMPDIR: stepEnv.TMPDIR, LLV_CPU_WAIT_ROOTS: stepEnv.LLV_CPU_WAIT_ROOTS };
  delete env.NODE_ENV;
  delete env.LLV_GATE_PLAN_HANDOFF;
  // The machine gives the command its own private directories.
  const forwarded = [...FORWARDED, ...(step === "Viewer build" ? BUILD_FORWARDED : [])].flatMap(name => stepEnv[name] ? [`${name}=${stepEnv[name]}`] : []);
  // The ordinary comparator also selects the native injection tests when
  // their host changes. Give both sides the same pinned binary in the job.
  const pin = step === "touched tests" || step === "Linux tests" ? injectionTestPin(command) : undefined;
  const codex = needs.codex ?? pin;
  if (pin) forwarded.push(`LLV_GATE_INJECTION_CODEX=${REMOTE_CODEX}`);
  const toolRoot = route.root && path.resolve(route.root) !== TOOL_ROOT ? TOOL_ROOT : undefined;
  const sent = command.map(arg => toolRoot && arg.startsWith(`${toolRoot}${path.sep}`) && route.root && existsSync(path.join(route.root, path.relative(toolRoot, arg)))
    ? path.relative(toolRoot, arg) : arg);
  const final = [...(forwarded.length ? ["env", ...forwarded] : []), ...sent];
  // Lint, the backend probe, one native engine version and a few test files
  // fit a light slot; the compiler, the build and its servers and larger
  // test selections take a regular one.
  const light = step === "eslint" || step === "Linux backend" || !REGULAR_STEPS.has(step) && command.filter(isTest).length <= 3;
  const native = step.startsWith(`${NATIVE_GROUP} `) && !STEP_PLACES[step];
  return { command: [execPath, wrapper, "--dg-run", route.dgRun ?? "", "--project", dgRunProject(route.setting!.prefix, route.branch, isBuildStep(step) ? "runtime build" : step),
    ...(light ? ["--light"] : []),
    // Only a command that names the base gets it rebuilt there.
    ...(route.base && final.some(arg => arg.includes(route.base!)) ? ["--base", route.base] : []),
    ...(needs.bun ? ["--bun", needs.bun] : []), ...(codex ? ["--codex", codex] : []),
    ...(needs.build ? ["--build", `${needs.build.mode}:${needs.build.token}`] : []),
    // The step's own deadline bounds dg-run's queue and execution budgets.
    ...(route.deadline !== undefined && Number.isFinite(route.deadline) ? ["--deadline", String(Math.floor(route.deadline)), "--reserve", String(EXECUTION_RESERVE_MS[step] ?? (native ? NATIVE_RESERVE_MS : 0))] : []),
    "--report", route.report, "--", ...final], env: env as NodeJS.ProcessEnv, remote: { report: route.report } };
}
/** Whether a step goes to the test machine under this route. */
export function routes(step: string, route: { runner: string | undefined; setting: { prefix: string } | undefined }): boolean {
  return route.runner !== undefined && route.runner !== "off" && !!route.setting && stepPlace(step) === TEST_MACHINE;
}

/** The gate runner's dg-run setting for this caller, or undefined when every
 * step stays on this machine. */
function dgRunFor(runner: string | undefined, env: NodeJS.ProcessEnv): { prefix: string } | undefined {
  if (runner === undefined || runner === "off") return;
  try { return dgRunSetting(readFileSync(env.LLV_GATE_RUNNER_CONFIG || path.join(machineHome(), ".config", "delegatus", "gate-runner.json"), "utf8")); }
  catch { return; }
}

const executionPlace = (routed: boolean): ExecutionPlace => routed ? "test machine" : "this machine";
/** What the plan needs when each step runs where `routed` says. The
 * publisher's question and the hook's own deadline both come through here. */
function pushNeeds(root: string, checks: readonly PlannedCheck[], runnerCap: number, routed: (step: Step) => boolean) {
  const times = { "this machine": readTestDurations(root, "this machine"), "test machine": readTestDurations(root, "test machine") };
  // Both callers can plan before gate-slot starts the portable parent. The
  // local Linux fallback shares it. A dg-run job starts the comparator directly.
  const localNested = checks.some(({ step, files }) => (step.name === "touched tests" || step.name === "Linux tests")
    && !routed(step) && files?.some(nestedComparisonFile));
  const portable = process.platform === "linux" && localNested && (sharesPortableRunner() || !Bun.which("systemd-run")
    || spawnSync("systemctl", ["--user", "show-environment"], { stdio: "ignore", timeout: 1_000 }).status !== 0);
  return planBudget(checks, step => times[executionPlace(routed(step))], runnerCap, portable);
}

/** The receipt dg-run-step.ts left for a routed step. A no-verdict exit is
 * marked with its cause; it is never a pass and never a refusal of the change. */
function remoteOutcome(outcome: Outcome, report: string, step: string, say: (line: string) => void, mode: Mode, request: string, project: string | undefined): Outcome {
  let receipt: import("./dg-run-step").Receipt | undefined;
  try { receipt = JSON.parse(readFileSync(report, "utf8")); } catch { /* Missing or incomplete report. */ }
  if (outcome.code === 0 && !outcome.stopped && !outcome.leaked) {
    const present = (value: unknown) => typeof value === "string" && value.trim().length > 0;
    if (!receipt || receipt.request !== request || !project || receipt.project !== project
      || !present(receipt.job) || !present(receipt.tree) || !present(receipt.runnerProject) || !present(receipt.status)
      || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(receipt.headTree ?? "")
      || !Number.isSafeInteger(receipt.attempts) || receipt.attempts <= 0
      || !Number.isFinite(receipt.queueSeconds) || receipt.queueSeconds! < 0
      || receipt.exit !== 0 || receipt.kind !== undefined || receipt.privacy !== undefined || receipt.cause !== undefined) {
      return { ...outcome, code: 75, runnerNoVerdict: `remote-runner-unavailable: "${step}": missing or inconsistent success receipt` };
    }
  }
  if (receipt?.privacy) say(`${mode}: ${step}: the privacy gate refused the shipment; nothing was sent: ${receipt.privacy}`);
  const left = receipt?.leftOut;
  const leftOut = Array.isArray(left) && left.length ? `; left out ${left.length} tracked ${left.length === 1 ? "path" : "paths"} no check reads, first ${left[0]}` : "";
  if (receipt?.job) say(`${mode}: ${step}: test machine receipt: dg-run job ${receipt.job}, queued ${receipt.queueSeconds ?? 0}s, exit ${receipt.exit ?? "none"}, status ${receipt.status ?? "none"}${leftOut}`);
  if (receipt?.cause && outcome.code === 75 && !outcome.stopped && !outcome.leaked) return { ...outcome, runnerNoVerdict: `${receipt.kind ?? "remote-runner-unavailable"}: "${step}": ${receipt.cause}` };
  return outcome;
}

/** Only a complete comparator verdict can authorize a flaky phase retry.
 * New assertions, broken runners and failed cleanup remain decisive. */
function comparatorAllowsFlakyRetry(output: string): boolean {
  const summary = /^touched-tests: (\d+) new failures, \d+ pre-existing failures, \d+ fixed, \d+ removed\/skipped, (\d+) flaky$/m.exec(output);
  if (!summary || Number(summary[1]) < 1 || Number(summary[2]) < 1 || !/^FLAKY /m.test(output)) return false;
  const failures = output.split("\n").filter(line => line.startsWith("NEW "));
  return failures.length === Number(summary[1])
    && failures.every(line => /^NEW .+: <between-tests error> /.test(line))
    && !incompleteComparisonCount(output) && !ownedTestCleanupRefusal(output)
    && !/gate error \(blocking\)/.test(output);
}

const comparableStep = (step: Step) => ["touched tests", "Linux tests", "native Codex shared contracts"].includes(step.name);
/** Prepares a step without running it past `until`; an installation the
    deadline stops is reported as a step that was being prepared. */
async function prepared(prepare: RunOptions["prepare"], step: Step, until: number, cancel?: AbortSignal, waitEnv = process.env): Promise<Prepared | Outcome> {
  if (cancel?.aborted) return { code: null, stopped: true, ranMs: null, cancelled: true };
  if (until + cpuInheritedWaitMs(waitEnv) <= Date.now()) return { code: null, stopped: true, ranMs: null };
  try { return await prepare(step, until, cancel, waitEnv); }
  catch (error) {
    if (error instanceof StoppedPreparing) return { code: null, stopped: true, ranMs: error.ranMs, preparing: true, ...(cancel?.aborted ? { cancelled: true } : {}) };
    throw error;
  }
}
const isOutcome = (value: Prepared | Outcome): value is Outcome => "stopped" in value;
interface PassRecord { at: string }
export interface StepPasses { reused(step: Step, until?: number): boolean; passed(step: Step): void }
/** The bytes and configuration every local check actually consumes. */
export function gateInputSnapshot(root: string, base: string, steps: readonly Step[], env: NodeJS.ProcessEnv = process.env,
  options: { reuseFileDigests?: boolean } = {}) {
  const checkEnv = checkEnvironment(env);
  // The caller's paths never reach a local step. Its executor allocates them.
  for (const key of ISOLATED_DIRECTORY_KEYS) delete checkEnv[key];
  delete checkEnv.LLV_GATE_RUNNER;
  const toolRoot = path.resolve(import.meta.dir, "..");
  const toolFiles = gateToolFiles(toolRoot);
  const hashFile = options.reuseFileDigests ? createFileHasher(true) : undefined;
  const digestFile = hashFile ?? fileFingerprint;
  const ciPlan = steps.some(step => step.name === "publication whitespace");
  const moduleRoots = [path.join(root, "node_modules"), ...(env.NODE_PATH ?? "").split(path.delimiter).filter(Boolean)];
  let unavailableReason = "dirty worktree";
  const snapshot = () => {
    try {
      if (git(root, ["ls-files", "-v"]).split("\n").some(line => /^[a-zS] /.test(line))) { unavailableReason = "worktree index flags"; return; }
      const status = git(root, ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"]);
      if (status) { unavailableReason = "dirty worktree"; return; }
      if (git(root, ["merge-base", "HEAD", "origin/main"]) !== base) { unavailableReason = "base changed"; return; }
      const head = git(root, ["rev-parse", "HEAD"]), tree = git(root, ["rev-parse", "HEAD^{tree}"]);
      const runtimeCache = path.join(env.XDG_CACHE_HOME ?? path.join(homedir(), ".cache"), "delegatus-gate");
      const pins = steps.filter(step => step.pinned).length && existsSync(path.join(root, "Dockerfile"))
        ? [path.join(runtimeCache, `bun-${pinnedBunVersion(readFileSync(path.join(root, "Dockerfile"), "utf8"))}/node_modules/.bin/bun`)] : [];
      for (const version of new Set(steps.flatMap(step => step.codex ? [step.codex] : []))) {
        const target = process.arch === "x64" ? "x86_64" : "aarch64";
        pins.push(path.join(runtimeCache, `codex-${version}/node_modules/@openai/codex-linux-${process.arch}/vendor/${target}-unknown-linux-musl/bin/codex`));
      }
      const which = (name: string) => Bun.which(name, { PATH: checkEnv.PATH ?? "" });
      const tools = ciPlan ? [process.execPath, which("bun"), which("git")]
        : [process.execPath, which("bun"), which("bunx"), which("node"), which("git"), ...pins,
          ...["node_modules/.bun/lock", "node_modules/typescript/package.json", "node_modules/eslint/package.json"].map(file => path.join(root, file))];
      // The privacy scanner imports entities. Bind its local and fallback
      // installations to the receipt, even when the checkout has no compiler.
      const dependencies = ciPlan ? fingerprint(moduleRoots.map(directory => dependencyTreeFingerprint(directory, "entities")))
        : installedFingerprint(root, hashFile);
      // Hash what the checks receive, never store its values. Execution roots,
      // deadlines and CPU tickets belong to a run, rather than its result.
      const environment = fingerprint([environmentFingerprint(checkEnv, digestFile), shellStartupFingerprint(root, env.BASH_ENV, digestFile)]);
      const toolchain = [...tools.map(file => file ? digestFile(file) : "missing"), ...toolFiles.map(file => digestFile(path.join(toolRoot, file)))];
      const components = {
        head: fingerprint(head), tree: fingerprint(tree), base: fingerprint(base),
        branch: fingerprint(spawnSync("git", ["symbolic-ref", "--short", "-q", "HEAD"], { cwd: root, encoding: "utf8" }).stdout),
        runtime: fingerprint([Bun.version, process.platform, process.arch]),
        toolchain: fingerprint(toolchain), dependencies,
        "working inputs": workingInputsFingerprint(root, hashFile), environment,
        "git config": fingerprint(git(root, ["config", "--list", "--show-origin"])),
      };
      return { head, tree, components, key: fingerprint([5, components]) };
    } catch (error) { unavailableReason = error instanceof Error ? error.name : "input fingerprint unavailable"; return; }
  };
  const changed = (initial: NonNullable<ReturnType<typeof snapshot>>): string[] => {
    const current = snapshot();
    if (!current) {
      if (unavailableReason === "base changed") return ["base"];
      if (unavailableReason === "dirty worktree") return ["working inputs"];
      if (unavailableReason === "worktree index flags") return ["worktree index flags"];
      return ["input fingerprint unavailable"];
    }
    return (Object.keys(initial.components) as (keyof typeof initial.components)[])
      .filter(name => initial.components[name] !== current.components[name]);
  };
  return { snapshot, changed, reason: () => unavailableReason };
}

/** Independent passes keep their existing exact fingerprints. Privacy,
 * install and supply-chain observations are never cached across operations. */
/** Every lane of the repository records its passed steps here, about five per
 * push. The default 256 records covered one day of pushes on the work server,
 * while a pass stays valid for seven: hold the week for all lanes together. A
 * record is under 200 bytes. */
const PASS_LIMITS = { entries: 8192 };
export const passStore = (root: string) => new GateCache<PassRecord>(cacheDirectory(root, "passes"), (value): value is PassRecord =>
  !!value && typeof value === "object" && "at" in value && typeof value.at === "string" && Number.isFinite(Date.parse(value.at)), undefined, PASS_LIMITS);
export function stepPasses(root: string, base: string, steps: readonly Step[], say: (line: string) => void, env: NodeJS.ProcessEnv = process.env): StepPasses & { allReused(steps: readonly Step[], until?: number): boolean } {
  const store = passStore(root);
  const reusable = (step: Step) => !["privacy", "frozen install", "supply chain", "staged whitespace"].includes(step.name);
  if (!steps.some(reusable)) return { reused: () => false, passed: () => {}, allReused: requested => requested.length === 0 };
  const { snapshot, reason } = gateInputSnapshot(root, base, steps, env);
  const initial = snapshot();
  const key = (step: Step) => fingerprint([initial?.key, step]);
  const runtime = steps.filter(step => step.lane === "runtime");
  // Hold the complete runtime verdict for this invocation: eviction must not
  // make a consumer run after its private build was skipped.
  const runtimeRecords = new Map(runtime.map(step => [key(step), store.read(key(step))]));
  const runtimeComplete = runtime.every(step => runtimeRecords.get(key(step)));
  if (!initial) say("pre-push: pass reuse disabled: worktree is dirty or inputs could not be fingerprinted (" + reason() + ")");
  const current = () => initial && snapshot()?.key === initial.key;
  // All skipped steps share the same checkout, tools and environment. Validate
  // their immutable receipts against one fresh snapshot before skipping the group.
  const allReused = (requested: readonly Step[], until = Infinity): boolean => {
    if (!requested.length) return true;
    if (!initial || Date.now() >= until) return false;
    const hits: { step: Step; record: PassRecord }[] = [];
    for (const step of requested) {
      if (!reusable(step) || (step.lane === "runtime" && !runtimeComplete)) return false;
      const record = step.lane === "runtime" ? runtimeRecords.get(key(step)) : store.read(key(step));
      if (!record) return false;
      hits.push({ step, record });
    }
    if (!current() || Date.now() >= until) return false;
    for (const { step, record } of hits) say(`pre-push: ${step.name}: reused pass from ${record.at} for tree ${initial.tree.slice(0, 12)} against base ${base.slice(0, 12)}; identical inputs, skipped`);
    return true;
  };
  return {
    allReused,
    reused: (step, until) => allReused([step], until),
    passed(step) {
      if (initial && reusable(step) && current()) store.write(key(step), { at: new Date().toISOString() });
    },
  };
}

interface RunOptions {
  root: string; deadline: PushDeadline | null; logDir: string; say?: (line: string) => void; ref?: string;
  runnerCap?: number;
  /** The other half of publication refused; stop owned work before returning. */
  cancel?: AbortSignal;
  passes?: StepPasses;
  /** A step the test machine runs takes no local test runner slot. */
  routed?: (step: Step) => boolean;
  /** Anything it waits on ends by `until`, or at once on `cancel`, through the
      installers above. */
  prepare: (step: Step, until: number, cancel?: AbortSignal, waitEnv?: NodeJS.ProcessEnv) => Prepared | Promise<Prepared>;
}
/** Runs the plan in order. A group runs at once and is reported once all of
    it has settled. Resolves with the checks left to the hosted job. A member's
    own verdict carries a colon, so the publication never reads it as the
    phase the hook was in. */
export async function runSteps(mode: Mode, steps: readonly Step[], options: RunOptions): Promise<string[]> {
  const { root, deadline, logDir, prepare } = options;
  const say = options.say ?? ((line: string) => console.error(line));
  const runnerCap = options.runnerCap ?? testRunnerCap(mode === "pre-push" ? process.env[TEST_RUNNER_CAP_ENV] : undefined);
  const testSlots = new TestRunnerSlots(runnerCap);
  const deferred: string[] = [];
  const budget = cpuWaitBudget(process.env);
  // A routed runtime verdict run is a comparator run (see the preparer).
  const compared = (step: Step) => comparableStep(step) || step.name === "runtime verdict tests" && !!options.routed?.(step);
  const withBudget = (env: NodeJS.ProcessEnv) => ({ ...env, LLV_CPU_WAIT_ROOTS: budget.env.LLV_CPU_WAIT_ROOTS });
  try {
    // A stopped step is deferred when the hosted job also runs it, and is a
    // missing verdict otherwise.
    const until = deadline ? deadline.at + (deadline.cpuWaitMs ?? 0) : Infinity;
    const runPrepared = async (step: Step, ready: Prepared, log: string | undefined, cancel?: AbortSignal): Promise<Outcome> => {
      let cleanupSafe = false;
      const run = async (destination: string | undefined) => {
        cleanupSafe = false;
        // Each attempt (including a comparator retry) needs its own acknowledgement.
        const request = randomUUID();
        const command = [...ready.command];
        const flags = ready.remote && command.includes("--") ? command.slice(0, command.indexOf("--")) : [];
        if (flags.length) command.splice(flags.length, 0, "--receipt-id", request);
        const env: NodeJS.ProcessEnv = withBudget(ready.env);
        // gate-slot writes this marker before launching the command and
        // removes it from the child's environment. A check can itself exit
        // 76, even with the same diagnostic as the admission helper.
        const started = destination && !ready.remote && env.LLV_GATE_PUBLICATION_ADMIT_BY &&
          command[0] === "bash" && path.basename(command[1] ?? "") === "gate-slot.sh"
          ? `${destination}.${request}.started` : undefined;
        if (started) env.LLV_GATE_WAIT_STARTED = started;
        const executed = await execute(command, ready.root ?? root, env, until, destination, cancel);
        const outcome = ready.remote ? remoteOutcome(executed, ready.remote.report, step.name, say, mode, request,
          flags.includes("--project") ? flags[flags.indexOf("--project") + 1] : undefined) : executed;
        const receipt = ready.completionReceipt;
        let completionConfirmed = !ready.requireCompletionReceipt && !receipt;
        if (receipt) {
          try { completionConfirmed = existsSync(receipt.path) && readFileSync(receipt.path, "utf8") === receipt.token; }
          catch { completionConfirmed = false; }
        }
        cleanupSafe = completionConfirmed && !outcome.leaked && outcome.code !== 137 && outcome.code !== 255 && !outcome.signal;
        if (!completionConfirmed) throw new UnconfirmedStepExit(step.name, outcome.signal, outcome.code);
        // A runner's deadline cannot erase a refusal it already printed. Use
        // the same full-output veto as publication, before logs are truncated.
        const waiting = started && !outcome.signal && !outcome.stopped && outcome.code !== 0 && !existsSync(started);
        const output = (waiting || outcome.stopped || compared(step)) && destination && existsSync(destination)
          ? readFileSync(destination, "utf8") : "";
        if (mode === "pre-push" && compared(step) && output) {
          // A step the deadline stopped still timed the files it finished.
          recordTestDurations(root, executionPlace(!!options.routed?.(step)), step.command, output);
        }
        if (outcome.runnerNoVerdict) return outcome;
        if ((waiting || outcome.stopped) && (ownedTestCleanupRefusal(output)
          || !publicationDeadlineOnly(`${output}\nowned runner: deadline expired`))) {
          return { ...outcome, stopped: false, cancelled: false, code: 1, refusedBeforeStop: true };
        }
        if (waiting && admissionExpiryCode(output.trimEnd().split("\n").at(-1)!) === outcome.code) {
          return { ...outcome, admissionExpired: true };
        }
        return compared(step) && incompleteComparisonCount(output) ? { ...outcome, incompleteComparison: true } : outcome;
      };
      try {
        const first = await run(log);
        if (mode !== "pre-push" || first.code !== 1 || first.stopped || first.refusedBeforeStop || first.leaked || cancel?.aborted
          || !compared(step) || !log || !existsSync(log)) return first;
        const original = readFileSync(log, "utf8");
        if (!comparatorAllowsFlakyRetry(original)) return first;
        say(`${mode}: ${step.name}: comparator reported an intermittent diagnostic; retrying the check once in fresh isolation`);
        for (const line of original.split("\n").filter(line => line.startsWith("FLAKY "))) say(line);
        const retryLog = `${log}.retry`;
        const retry = await run(retryLog);
        if (retry.leaked) {
          if (existsSync(retryLog)) writeFileSync(log, readFileSync(retryLog));
          return retry;
        }
        if (retry.stopped || retry.cancelled || retry.code === 75 || (retry.code === 0 && retry.incompleteComparison)) {
          // A retry without a verdict cannot erase the first decisive refusal,
          // even if another lane reached the group's deadline first.
          say(`${mode}: ${step.name}: failed (1); flaky retry got no verdict, retaining the comparator refusal`);
          if (retry.incompleteComparison && existsSync(retryLog)) {
            for (const line of readFileSync(retryLog, "utf8").split("\n").filter(line => line.startsWith("touched-tests: warning: "))) say(line);
          }
          for (const line of original.split("\n").filter(line => line.startsWith("NEW "))) say(line);
          return first;
        }
        if (existsSync(retryLog)) writeFileSync(log, readFileSync(retryLog));
        say(`${mode}: ${step.name}: automatic flaky retry ${retry.code === 0 ? "passed" : "failed"}`);
        return retry;
      } finally { if (cleanupSafe) ready.cleanup?.(); }
    };
    const settle = (step: Step, outcome: Outcome) => {
      if (outcome.leaked) throw new ContainmentFailed(`"${step.name}"`, outcome.leaked);
      if (outcome.admissionExpired) throw new StepAdmissionExpired();
      if (!outcome.stopped || !deadline) return outcome.code === 0;
      if (!step.deferrable) throw new NoVerdict(step, deadline, outcome);
      say(deferredLine(mode, step, deadline, outcome, options.ref));
      deferred.push(step.name);
      return true;
    };
    for (let index = 0; index < steps.length;) {
      if (options.cancel?.aborted) return deferred;
      const step = steps[index]!;
      let end = index + 1;
      if (step.group) while (end < steps.length && steps[end]!.group === step.group) end++;
      const group = steps.slice(index, end);
      index = end;
      say(`${mode}: ${step.group ?? step.name}`);
      if (!step.group) {
        if (options.passes?.reused(step, until + cpuInheritedWaitMs(budget.env))) continue;
        const ready = await prepared(prepare, step, until, options.cancel, budget.env);
        const log = mode === "pre-push" ? path.join(logDir, `${step.name.replace(/[^\w.-]+/g, "-")}.log`) : undefined;
        const outcome = isOutcome(ready) ? ready : await runPrepared(step, ready, log, options.cancel);
        if (log && existsSync(log)) {
          const output = readFileSync(log, "utf8").trimEnd();
          if (output) say(output);
          if (step.name === "privacy" && outcome.code === 75 && !outcome.leaked
            && /^(?:gate-runner: waiting for the privacy publication slot\r?\n)?privacy publication slot unavailable$/.test(output)) {
            throw new AdmittedGateFailed(75, "pre-push: no verdict from privacy admission");
          }
        }
        if (outcome.cancelled) {
          if (outcome.leaked) throw new ContainmentFailed(`"${step.name}"`, outcome.leaked, true);
          return deferred;
        }
        if (outcome.runnerNoVerdict) throw new RunnerNoVerdict(outcome.runnerNoVerdict);
        if (!settle(step, outcome)) {
          if (outcome.code === 137 || outcome.code === 255 || outcome.signal)
            throw new UnconfirmedStepExit(step.name, outcome.signal, outcome.code);
          throw new Error(`${isOutcome(ready) ? step.name : ready.command[0]} failed (${outcome.code})`);
        }
        if (!outcome.stopped && !outcome.incompleteComparison && outcome.code === 0) options.passes?.passed(step);
        continue;
      }
      // Grouped steps keep separate logs and share the plan deadline.
      const members = group.map(member => ({ member, log: path.join(logDir, `${member.name.replace(/[^\w.-]+/g, "-")}.log`) }));
      // A member that cannot be prepared or started stops the rest of its group,
      // and the group is reported once every member has settled: nothing a
      // member started may outlive the hook unreported.
      const cancel = new AbortController(), errors = new Map<number, unknown>();
      const onCancel = () => cancel.abort();
      options.cancel?.addEventListener("abort", onCancel, { once: true });
      if (options.cancel?.aborted) cancel.abort();
      const lanes = new Map<string, Promise<Outcome | null>>();
      const pending = members.map(({ member, log }, at) => {
        const predecessor = member.lane ? lanes.get(member.lane) : undefined;
        const run = (async () => {
          await predecessor;
          if (cancel.signal.aborted) return { code: null, stopped: true, ranMs: null, cancelled: true };
          let releaseTestSlots: (() => void) | undefined;
          try {
            if (options.passes?.reused(member, until + cpuInheritedWaitMs(budget.env))) return { code: 0, stopped: false, ranMs: 0 };
            // Comparators manage file slots inside their own process. Reserve
            // their full cap here, including the native shared-contract comparator.
            if (options.routed?.(member)) { /* its runners are the test machine's */ }
            else if (comparableStep(member)) releaseTestSlots = await testSlots.acquire(runnerCap);
            else if (member.command[1] === "test" || member.command[1] === "scripts/verify-native-codex-runtime.ts") {
              releaseTestSlots = await testSlots.acquire(1);
            }
            if (cancel.signal.aborted) return { code: null, stopped: true, ranMs: null, cancelled: true };
            const started = Date.now();
            const ready = await prepared(prepare, member, until, cancel.signal, budget.env);
            const outcome = isOutcome(ready) ? ready : await runPrepared(member, ready, log, cancel.signal);
            if (outcome.runnerNoVerdict) throw new RunnerNoVerdict(outcome.runnerNoVerdict);
            if (!outcome.cancelled && !settle(member, outcome)) throw new Error(String(outcome.code));
            const showOutput = ["touched tests", "Linux tests", "eslint"].includes(member.name);
            const output = !outcome.stopped && existsSync(log) ? readFileSync(log, "utf8").trimEnd() : "";
            if ((showOutput || outcome.incompleteComparison) && output) say(output);
            const taskPeak = showOutput ? null : gateTaskDiagnostics(output).peak;
            if (!outcome.stopped && !outcome.cancelled && !outcome.incompleteComparison && outcome.code === 0) options.passes?.passed(member);
            if (!outcome.stopped) say(`${mode}: ${member.name}: passed in ${seconds(Date.now() - started)}${taskPeak ? `; ${taskPeak}` : ""}`);
            return outcome;
          } catch (error) { errors.set(at, error); cancel.abort(); return null; }
          finally { releaseTestSlots?.(); }
        })();
        if (member.lane) lanes.set(member.lane, run);
        return run;
      });
      const outcomes = await Promise.all(pending);
      options.cancel?.removeEventListener("abort", onCancel);
      if (!errors.size) for (const [at, outcome] of outcomes.entries()) {
        if (outcome?.leaked) throw new ContainmentFailed(`"${members[at]!.member.name}"`, outcome.leaked, outcome.cancelled);
      }
      if (errors.size) {
        const unjudged = (error: unknown) => error instanceof NoVerdict || error instanceof RunnerNoVerdict || error instanceof StepAdmissionExpired;
        const [first, error] = [...errors].find(([, error]) => !unjudged(error)) ?? [...errors][0]!, culprit = members[first]!.member.name;
        const reason = error instanceof Error ? error.message : String(error);
        if (!unjudged(error)) say(`${mode}: ${culprit}: failed (${reason})`);
        if (existsSync(members[first]!.log)) say(readFileSync(members[first]!.log, "utf8").trimEnd());
        let leak: ContainmentFailed | undefined;
        members.forEach(({ member }, at) => {
          const outcome = outcomes[at], other = errors.get(at);
          if (at !== first && other instanceof ContainmentFailed) leak ??= other;
          if (outcome?.leaked) leak ??= new ContainmentFailed(`"${member.name}"`, outcome.leaked, outcome.cancelled);
          if (outcome?.cancelled) say(`${mode}: ${member.name}: stopped when "${culprit}" ${error instanceof RunnerNoVerdict || error instanceof StepAdmissionExpired ? "had no verdict" : "failed"}; nothing was judged`);
        });
        if (leak) throw leak;
        if (error instanceof ContainmentFailed) throw error;
        if (unjudged(error)) throw error;
        throw new Error(`"${culprit}" failed: ${reason}`);
      }
    }
    if (deferred.length) say(`${mode}: passed; left to the hosted job: ${deferred.join(", ")}`);
    return deferred;
  } finally {
    if (deadline) deadline.cpuWaitMs = (deadline.cpuWaitMs ?? 0) + budget.elapsed();
    budget.close();
  }
}

/** The hook's last line and exit code for what stopped it: a missing verdict
    exits 75, anything else fails the gate. */
export function endingOf(mode: Mode, error: unknown): { line: string; code: number } {
  if (error instanceof NoVerdict) return { line: `${mode}: ${error.message}`, code: 75 };
  return { line: `${mode}: ${error instanceof Error ? error.message : error}; gate failed`, code: 1 };
}

/** Exits at once: a stopped step's survivor must not hold the push open. */
class AdmittedGateFailed extends Error {
  constructor(readonly code: number, reason?: string) { super(reason ?? `admitted checks exited ${code}`); }
}
class StepAdmissionExpired extends AdmittedGateFailed {
  constructor() { super(76, STEP_ADMISSION_EXPIRED); }
}
/** A step routed to the test machine that returned no verdict. The hook exits
    75, which the publication retries as an interruption and parks after its
    retries; the step never runs here in its place. */
export class RunnerNoVerdict extends AdmittedGateFailed {
  constructor(verdict: string) { super(75, `gate-runner: no verdict: ${verdict}; nothing was judged`); }
}

/** One ledger spans the slot handoff. Nested supervisors may create their
 * own ledgers; the admitted hook still credits this invocation's queue wait.
 * Cancellation remains owned by execute throughout admission and execution. */
export async function runAdmittedChecks(command: string[], root: string, env: NodeJS.ProcessEnv, deadline: PushDeadline | null, cancel?: AbortSignal, outputLog?: string): Promise<void> {
  const budget = cpuWaitBudget(env);
  console.error("pre-push: CPU admission for publication checks");
  try {
    const outcome = await execute(command, root, {
      ...budget.env, LLV_GATE_ADMISSION_WAIT_ROOTS: budget.env.LLV_CPU_WAIT_ROOTS,
      ...(deadline ? { LLV_GATE_PUSH_DEADLINE: String(deadline.at + (deadline.cpuWaitMs ?? 0)) } : {}),
      LLV_OWNED_RUN_TIMEOUT_MS: String(supervisorTimeoutMs(deadline ? deadline.at + (deadline.cpuWaitMs ?? 0) : Date.now() + 15 * 60_000, env)),
    }, Infinity, outputLog, cancel);
    // Publication preparation captures the admitted output for the completion
    // receipt. Forward refusals before its sandbox and log are removed.
    if (outputLog && !outcome.cancelled && (outcome.code !== 0 || outcome.leaked)) {
      try {
        const output = readFileSync(outputLog, "utf8").trimEnd();
        if (output) console.error(output);
      } catch {
        // A missing log cannot change the admitted check's verdict.
      }
    }
    if (outcome.leaked) throw new ContainmentFailed("admitted checks", outcome.leaked, outcome.cancelled);
    if (outcome.cancelled) return;
    if (outcome.stopped) throw new NoVerdict({ name: "push checks", command }, deadline ?? { startedAt: Date.now() - (outcome.ranMs ?? 0), at: Date.now() }, outcome);
    if (outcome.code !== 0) throw new AdmittedGateFailed(outcome.code ?? 1);
  } finally {
    console.error(`pre-push: publication checks CPU wait: ${Math.round(budget.elapsed())} ms (excluded from execution budget)`);
    budget.close();
  }
}

/** Both verdicts are mandatory. Refusal cancels the peer and waits for its
 * owned cleanup; a cleanup failure takes precedence over the initial refusal.
 * Preserve the original error so privacy keeps its refusal text and exit code.
 */
export async function runPushPair(privacy: (cancel: AbortSignal) => Promise<unknown>, checks: (cancel: AbortSignal) => Promise<unknown>): Promise<void> {
  const cancel = new AbortController();
  let first: unknown;
  let failed = false;
  const run = async (half: typeof privacy) => {
    try { await half(cancel.signal); }
    catch (error) {
      if (!failed) { failed = true; first = error; }
      cancel.abort();
      throw error;
    }
  };
  const results = await Promise.allSettled([run(privacy), run(checks)]);
  for (const result of results) if (result.status === "rejected" && result.reason instanceof ContainmentFailed) throw result.reason;
  if (failed) throw first;
}

export function endHook(mode: Mode, error: unknown): never {
  if (error instanceof AdmittedGateFailed) { console.error(error.message); process.exit(error.code); }
  const { line, code } = endingOf(mode, error);
  console.error(line);
  process.exit(code);
}

function publicationObservationComponents(env: NodeJS.ProcessEnv) {
  const privacy = Object.entries(env).filter(([name]) => name.startsWith("LLV_PRIVACY_")).sort(([a], [b]) => a.localeCompare(b));
  return {
    "privacy configuration": fingerprint(privacy),
    "execution configuration": fingerprint([env.LLV_GATE_EXECUTION, env.LLV_GATE_LANE_ID, env.LLV_GATE_STAGE_ID]),
  };
}
const publicationObservationInputs = (env: NodeJS.ProcessEnv) => fingerprint(publicationObservationComponents(env));

/** The native transport checks current privacy data after the expensive
 * checks. Shared known values may refresh while those checks run. Bind their
 * paths and options to the receipt, then scan private copies of current data. */
function publicationPrivacyFiles(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(["LLV_PRIVACY_KNOWN_VALUES_FILE", "LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE"]
    .filter(name => env[name]).map(name => {
      const file = env[name]!;
      try { return [name, fileFingerprint(file)]; }
      catch { throw new Error(`publication privacy inputs cannot be certified; changed components: privacy files (${name})`); }
    }));
}

const independentSteps = ["types", "eslint", "touched tests", "Linux backend", "Linux tests"];

function readGatePlanHandoff(serialized: string | undefined): { planId: string; steps: string[]; runner?: string; routed?: boolean } | undefined {
  // Direct --admitted entry (including Cloud) can plan without a local parent.
  if (serialized === undefined) return;
  try {
    const value = JSON.parse(serialized);
    if (value.version === 1 && typeof value.planId === "string" && /^[a-f0-9]{64}$/.test(value.planId) &&
      Array.isArray(value.steps) && value.steps.every((step: unknown) => typeof step === "string") &&
      (value.runner === undefined || typeof value.runner === "string") &&
      (value.routed === undefined || typeof value.routed === "boolean")) return value;
  } catch { /* Refuse a damaged launch envelope before any member starts. */ }
  throw new Error("invalid admitted publication plan envelope");
}

function publicationWorkerEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const worker: NodeJS.ProcessEnv = { ...env, NODE_OPTIONS: env.NODE_OPTIONS || "--max-old-space-size=11264" };
  // Fix the worker locale before Python's namespace entry can add LC_CTYPE.
  // Preserve explicit categories and the caller's effective non-C locale.
  if (process.platform === "linux" && worker.LC_CTYPE === undefined) {
    const lang = worker.LANG;
    worker.LC_CTYPE = worker.LC_ALL || (lang && lang !== "C" && lang !== "POSIX" ? lang : "C.UTF-8");
  }
  return worker;
}

/** Match the native hook's Git isolation before discovery, planning or
 * fingerprinting. The transport's App rewrites never reach a check. */
function isolateGitSelection(): void {
  for (const name of ["GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT", "GIT_OBJECT_DIRECTORY", "GIT_DIR", "GIT_WORK_TREE", "GIT_IMPLICIT_WORK_TREE", "GIT_GRAFT_FILE", "GIT_INDEX_FILE", "GIT_NO_REPLACE_OBJECTS", "GIT_REPLACE_REF_BASE", "GIT_PREFIX", "GIT_SHALLOW_FILE", "GIT_COMMON_DIR"]) delete process.env[name];
  for (const name of Object.keys(process.env)) if (/^GIT_CONFIG_(?:KEY|VALUE)_/.test(name)) delete process.env[name];
}

/** A release squash can change the commit identity while retaining the
 * reviewed checkout. Only an already published main commit may use that tree. */
function publishedTreeOf(root: string): string | undefined {
  const pushed = process.env.LLV_GATE_PUSH_HEAD;
  if (!pushed || pushed === git(root, ["rev-parse", "HEAD"])) return;
  const sameTree = git(root, ["--no-replace-objects", "rev-parse", `${pushed}^{tree}`]) === git(root, ["--no-replace-objects", "rev-parse", "HEAD^{tree}"]);
  const onMain = spawnSync("git", ["--no-replace-objects", "merge-base", "--is-ancestor", pushed, "refs/remotes/origin/main"], { cwd: root }).status === 0;
  if (!sameTree || !onMain) throw new Error("pushed head differs from checkout");
  return pushed;
}

/** `local-gate.ts push-budget`: the plan's needs as one JSON line, for a
 * publisher that must choose its deadline before the hook plans the push. */
function printPushBudget(): void {
  isolateGitSelection();
  const root = git(process.cwd(), ["rev-parse", "--show-toplevel"]);
  const env = publicationWorkerEnvironment(process.env);
  const graph = gatePlan(root, { profile: "pre-push", publishedTree: publishedTreeOf(root) }, env);
  const runner = runnerPreference(process.env), setting = dgRunFor(runner, env);
  console.log(JSON.stringify(pushNeeds(root, graph.checks, testRunnerCap(env[TEST_RUNNER_CAP_ENV]), step => routes(step.name, { runner, setting }))));
}

async function main(mode: Mode, admitted = false, publicationPrepare = false, requestedStep?: string): Promise<void> {
  if (requestedStep && (!independentSteps.includes(requestedStep) || publicationPrepare || process.env.LLV_GATE_PUBLICATION_RECEIPT || process.env.LLV_SKIP_HOOKS === "1"))
    throw new Error("check-step requires an independent publication step and cannot authorize transport");
  if (process.env.LLV_SKIP_HOOKS === "1") return;
  // The hook names Git's index for this commit. Only the staged reads and the
  // owned second half of this hook receive it; no check inherits it.
  const commitIndex = mode === "pre-commit" && process.env.LLV_GATE_COMMIT_INDEX || undefined;
  delete process.env.LLV_GATE_COMMIT_INDEX;
  if (publicationPrepare || requestedStep) {
    isolateGitSelection();
  }
  const receiptFile = process.env.LLV_GATE_PUBLICATION_RECEIPT;
  const transport = mode === "pre-push" && !admitted && !!receiptFile && !publicationPrepare;
  if (publicationPrepare && (!receiptFile || mode !== "pre-push" || admitted)) throw new Error("publication preparation requires custody");
  let deadline = pushDeadline(process.env, Date.now(), admitted);
  const checkTransportDeadline = () => {
    if (transport && deadline && Date.now() >= deadline.at) {
      throw new NoVerdict({ name: "publication input validation", command: [] }, deadline, { ranMs: Date.now() - deadline.startedAt });
    }
  };
  const root = git(process.cwd(), ["rev-parse", "--show-toplevel"]);
  let planningEnv = process.env;
  if (publicationPrepare || requestedStep) {
    // Git prepends its exec directory even when PATH already starts with it.
    // Name preparation's eventual environment before the owned runner starts.
    const prefix = git(root, ["--exec-path"]) + path.delimiter;
    const effectivePath = prefix + (process.env.PATH ?? "");
    if (publicationPrepare && !process.env.LLV_GATE_SANDBOX_RECORD) {
      planningEnv = { ...process.env, PATH: effectivePath };
    } else if (publicationPrepare || !process.env.PATH?.startsWith(prefix)) {
      process.env.PATH = effectivePath;
    }
  }
  const publishedTree = mode === "pre-push" ? publishedTreeOf(root) : undefined;
  const until = deadline?.at ?? Infinity;
  if (mode === "pre-push" && !admitted && !transport) {
    const fetch = await fetchMain(root, until, deadline ?? undefined);
    if (fetch === "failed") console.warn("pre-push: fetch failed; using the last origin/main (base resolution must still succeed)");
    if (fetch === "stopped") console.warn("pre-push: fetch stopped at the push deadline; using the last origin/main");
    const behind = Number(git(root, ["rev-list", "--count", "HEAD..origin/main"]));
    if (behind) console.warn(`pre-push: branch is ${behind} commit(s) behind origin/main; the hosted privacy gate may flag main-only commits. Merge origin/main before pushing.`);
  }
  const handoff = admitted || process.env.LLV_GATE_SANDBOX_RECORD
    ? readGatePlanHandoff(process.env.LLV_GATE_PLAN_HANDOFF) : undefined;
  const workerEnv = mode === "pre-push" ? publicationWorkerEnvironment(planningEnv) : planningEnv;
  const ciDecides = (publicationPrepare || transport) && process.env.LLV_GATE_PUBLICATION_POLICY === "github-ci";
  const runnerCap = testRunnerCap(mode === "pre-push" && !ciDecides ? workerEnv[TEST_RUNNER_CAP_ENV] : undefined);
  const graph = ciDecides ? ciPublicationPlan(root, publishedTree, workerEnv)
    : gatePlan(root, { profile: mode, publishedTree, commitIndex }, workerEnv, process.execPath, handoff?.planId);
  const { base, changedPaths: files } = graph;
  const steps = graph.checks.map(check => check.step);
  const workerSteps = requestedStep ? [requestedStep] : steps.filter(step => step.name !== "privacy").map(step => step.name);
  if (handoff && (handoff.steps.length !== workerSteps.length || handoff.steps.some((name, index) => name !== workerSteps[index]))) {
    throw new Error("admitted selection is outside the current publication plan; retry from the parent");
  }
  // The test machine takes the steps STEP_PLACES names when the gate runner's
  // configuration enables dg-run and the caller did not turn the runner off.
  // The dispatcher, independent checks and commit hook route. The parent learns which
  // steps its admitted half will send so it installs no tool for them here.
  // A commit hook started inside an owned runner has no envelope of its own
  // parent and reads the caller's choice from its environment.
  const routeRunner = admitted ? handoff?.runner : mode === "pre-commit" ? handoff?.runner ?? runnerPreference(process.env) : runnerPreference(process.env);
  const dgRun = dgRunFor(routeRunner, workerEnv);
  const routesHere = admitted || mode === "pre-commit" || !!requestedStep;
  const remoteStep = (step: Step) => routes(step.name, { runner: routeRunner, setting: dgRun });
  const perStep = admitted && !requestedStep && process.argv[4] === "--per-step";
  // The cleanup bootstrap also replans before admission. Preserve the
  // original route across both launches, including a slotless check-step.
  const routedPlan = steps.some(step => (!requestedStep || step.name === requestedStep) && remoteStep(step));
  const planHandoff = JSON.stringify({ version: graph.version, planId: graph.planId, steps: workerSteps, runner: runnerPreference(process.env), routed: routedPlan });
  if ((admitted && perStep !== routedPlan) || (handoff?.routed !== undefined && handoff.routed !== routedPlan)) {
    throw new AdmittedGateFailed(75, "gate-runner: no verdict: remote-runner-unavailable: routing changed before the plan started");
  }
  // The recorder observes this dispatcher. Its local workers must never
  // replace the hook's proof with their own, unrelated ticket.
  if (perStep) delete workerEnv.LLV_GATE_RECORD_WAIT_ONLY;
  /** One Viewer build per invocation: its consumers restore exactly it. */
  const buildToken = randomUUID();
  const binding = publicationPrepare || transport ? publicationCheckBinding(process.env) : undefined;
  let estimate: ReturnType<typeof pushNeeds> | undefined;
  const needed = () => estimate ??= pushNeeds(root, graph.checks, runnerCap, remoteStep);
  if (mode === "pre-push" && !deadline) {
    const startedAt = Date.now();
    deadline = { startedAt, at: publicationHookDeadline(publicationPushBudgetMs(files, false, needed().requiredMs), startedAt) };
  }
  const selected = requestedStep && steps.find(step => step.name === requestedStep);
  if (requestedStep && !selected) throw new Error(`the publication plan has no independent "${requestedStep}" step for these changes`);
  const canonicalTools = process.env.LLV_GATE_CANONICAL_TOOLS === "1";
  const slotScript = canonicalTools ? path.join(import.meta.dir, "gate-slot.sh") : "scripts/gate-slot.sh";
  const gateScript = canonicalTools ? import.meta.path : "scripts/local-gate.ts";
  // A routed check-step uses the hook's cleanup bootstrap below. Only a
  // local check needs the whole-plan slot and its nested lease.
  if (requestedStep && !admitted && selected && !remoteStep(selected)) {
    await runAdmittedChecks(["bash", "scripts/gate-slot.sh", process.execPath, gateScript, "check-step", requestedStep, "--admitted"],
      root, { ...workerEnv, LLV_GATE_RUNNER: "off", LLV_GATE_PLAN_HANDOFF: planHandoff }, deadline);
    return;
  }
  if (mode === "pre-push" && !files.length) console.error(`pre-push: nothing changed since ${base.slice(0, 12)}; checking the pushed commits for privacy only`);
  if (mode === "pre-push" && files.length && files.every(proseOnly)) console.error("pre-push: prose-only diff; types, lint and touched tests skipped because no compiler or executable source input changed");
  const cache = path.join(process.env.XDG_CACHE_HOME ?? path.join(homedir(), ".cache"), "delegatus-gate");
  // Publication initializes selected tools before certifying their bytes.
  // Ordinary hooks still install on first use inside the selected step.
  let runtime: Promise<string> | undefined;
  let runtimeTree: string | undefined;
  let runtimeTreeIdentity: string | undefined;
  const fixtures = new Map<string, Promise<string>>();
  // The outer hook also allocates logs and Cloud input. Acquire its cleanup
  // owner before allocation; admitted children inherit the same journal.
  if (import.meta.main && !process.env.LLV_GATE_SANDBOX_RECORD) {
    const parent = captureProcessIdentity(process.pid);
    const parentProof = JSON.stringify(parent);
    // The dispatch marker binds this direct cleanup launch to its live parent.
    // Admission accepts it only beside that exact parent identity.
    const env: NodeJS.ProcessEnv = { ...process.env, LLV_OWNED_RUN_PARENT_IDENTITY: parentProof, LLV_GATE_HOOK_DISPATCH: parentProof, LLV_GATE_PLAN_HANDOFF: planHandoff,
      ...(commitIndex ? { LLV_GATE_COMMIT_INDEX: commitIndex } : {}) };
    const entry = publicationPrepare && !canonicalTools ? path.join(root, gateScript) : import.meta.path;
    if (publicationPrepare) {
      // The outer runner owns cleanup while its child queues for checks. Give
      // admission the live parent evidence it uses to distinguish this runner
      // from a slotless legacy holder.
      env.LLV_GATE_UNADMITTED_HOOK_BOOTSTRAP = JSON.stringify({ parent, mode, entry: realpathSync(entry) });
    }
    if (deadline) {
      const inherited = Number(env.LLV_OWNED_RUN_TIMEOUT_MS);
      const allowance = supervisorTimeoutMs(deadline.at, env);
      env.LLV_OWNED_RUN_TIMEOUT_MS = String(Number.isFinite(inherited) && inherited > 0 ? Math.min(inherited, allowance) : allowance);
      env.LLV_GATE_PUSH_DEADLINE = String(deadline.at);
    }
    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "owned-runner.ts"),
      ...(process.platform === "linux" ? [] : ["--portable"]), process.execPath, ...process.execArgv, entry, ...process.argv.slice(2)],
      { cwd: root, env, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
    const code = await child.exited;
    if (code !== 0) throw new AdmittedGateFailed(code);
    return;
  }
  const sandbox = createGateSandbox();
  if (mode === "pre-push" && !admitted && !transport) {
    console.error(`pre-push: test runner cap: ${runnerCap} (set ${TEST_RUNNER_CAP_ENV} to 1–4)`);
    const { overCap } = needed();
    if (overCap) console.error(`pre-push: plan size: ${overCap}`);
  }
  const imagePreparation = publicationPrepare && process.platform === "linux" && process.env.LLV_DOCKER_NSENTER_SHIMS === "1";
  const peakRss = imagePreparation ? samplePublicationRss() : undefined;
  let sandboxRetained = false;
  const cloudIncompleteTestFiles = new Set<string>();
  try {
    // Pre-push checks see one canonical environment, so a producer's pass and
    // the publication of the same tree share a key (scripts/gate-cache.ts).
    const isolated = isolatedEnvironment(sandbox, mode === "pre-push" ? checkEnvironment(workerEnv) : process.env);
    const privacyEnv: NodeJS.ProcessEnv = {
      ...process.env,
      LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE: path.join(root, "scripts/privacy-known-value-fingerprints.json"),
    };
    const prepare = async (step: Step, until: number, cancel?: AbortSignal, waitEnv = process.env) => {
      const command = [...step.command];
      // A Cloud setup checkout may predate the cap. Require the canonical
      // comparator to accept the cap before it starts running any files.
      if (workerEnv.LLV_GATE_CANONICAL_COMPARATOR && ["touched tests", "Linux tests"].includes(step.name)) {
        command.splice(2, 0, "--runner-cap", String(runnerCap), "--runner-protocol", TEST_RUNNER_PROTOCOL);
      }
      const env: NodeJS.ProcessEnv = { ...(step.isolated || mode === "pre-push" && !["privacy", "frozen install", "supply chain"].includes(step.name)
        ? isolated : admitted ? workerEnv : process.env), LLV_CPU_WAIT_ROOTS: waitEnv.LLV_CPU_WAIT_ROOTS };
      delete env.LLV_GATE_TYPES_CHECKED;
      delete env.LLV_GATE_FULL_TYPES;
      if (step.name === "privacy") Object.assign(env, privacyEnv);
      delete env.LLV_GATE_PLAN_HANDOFF;
      if (commitIndex && step.name === "staged whitespace") env.GIT_INDEX_FILE = commitIndex;
      // A commit can take a file only in part. The test machine receives the
      // checkout's text, so the lint of the committed text stays here.
      const lintsTree = mode === "pre-commit" && step.name === "eslint" && "tree" in graph &&
        git(root, ["--literal-pathspecs", "diff-files", "--name-only", "--", ...step.command.slice(4)], stagedReadEnv(commitIndex)) !== "";
      if (lintsTree) {
        command.splice(4, 0, "--tree", graph.tree);
        env.LLV_GATE_RUNNER = "off";
        console.error(`${mode}: ${step.name}: the checkout differs from the staged files; linting the staged text on this machine`);
      }
      const remote = routesHere && !lintsTree && remoteStep(step);
      // Installs use the npm the caller's PATH names, as the pinned Bun's own
      // install does. The pinned Bun's directory can hold another npm (a
      // system Bun in /usr/local/bin sits beside the image's npm).
      const installEnv = { ...env };
      // A routed step installs its pinned Bun and Codex in its dg-run job,
      // never here; its command names them by the arguments the job resolves.
      const needs: RemoteNeeds = {};
      if (step.pinned && remote) {
        needs.bun = pinnedBunVersion(readFileSync(path.join(root, "Dockerfile"), "utf8"));
        command[0] = REMOTE_BUN;
      } else if (step.pinned) {
        runtime ??= pinnedRuntime(root, cache, until, cancel, env);
        command[0] = await runtime;
        env.PATH = `${path.dirname(command[0])}${path.delimiter}${env.PATH ?? ""}`;
      }
      if (step.name === "runtime host") command.push("--runtime", command[0]!);
      if (step.codex && remote) {
        needs.codex = step.codex;
        command.push(REMOTE_CODEX);
      } else if (step.codex) {
        // Members of one group share a version's install instead of racing on its prefix.
        if (!fixtures.has(step.codex)) fixtures.set(step.codex, codexFixture(root, cache, step.codex, until, installEnv, cancel));
        command.push(await fixtures.get(step.codex)!);
      }
      if (step.selection) command.push(step.selection);
      if (step.selection === "--shared-only") env.LLV_GATE_COMPARE_BASE = base;
      if (step.name === "Viewer build") Object.assign(env, viewerBuildEnvironment(env));
      // Missing named tests must not shrink a green `bun test` run.
      if (command[1] === "test") {
        if (command.length < 3) throw new Error("refusing an empty test list");
        for (const file of command.slice(2)) {
          if (!isTest(file) || !existsSync(path.resolve(root, file))) throw new Error(`missing or invalid test path: ${file}`);
        }
      }
      if (remote && step.name === "runtime verdict tests") {
        // No test machine job has a systemd user manager, which some runtime
        // tests drive. Like the Linux tests, a routed run is judged per file
        // against the merge base: a failure the base shares there is
        // pre-existing, and a new one still refuses.
        const comparator = workerEnv.LLV_GATE_CANONICAL_COMPARATOR
          ?? (workerEnv.LLV_GATE_CANONICAL_TOOLS === "1" ? path.join(import.meta.dir, "local-gate-tests.ts") : "scripts/local-gate-tests.ts");
        command.splice(1, 1, comparator, "--base", base);
      }
      if (remote) {
        if (isBuildStep(step.name)) needs.build = { mode: step.name === "Viewer build" ? "save" : step.name === "runtime negative controls" ? "last" : "use", token: buildToken };
        // The build checks the whole program when it runs in its own tree.
        if (step.name === "Viewer build") env.LLV_GATE_FULL_TYPES = REMOTE_ROOT;
        const routed = dgRunRoute(step.name, command, env, workerEnv, { runner: routeRunner, setting: dgRun,
          branch: spawnSync("git", ["symbolic-ref", "--short", "-q", "HEAD"], { cwd: root, encoding: "utf8" }).stdout.trim(),
          dgRun: Bun.which("dg-run", { PATH: workerEnv.PATH ?? "" }) ?? [path.join(machineHome(), ".local", "bin", "dg-run")].find(file => existsSync(file)), report: path.join(sandbox, `dg-run-${randomUUID()}.json`), base,
          // Waits credited earlier in this plan (another step's queue) already moved it.
          deadline: until + cpuInheritedWaitMs(waitEnv), root },
        path.join(import.meta.dir, "dg-run-step.ts"), process.execPath, needs)!;
        console.error(`${mode}: ${step.name}: runs on the test machine through dg-run (no local fallback)`);
        return { command: routed.command, env: routed.env, remote: routed.remote };
      }
      if (dgRun && routesHere && !lintsTree) console.error(`${mode}: ${step.name}: stays on this machine: ${stepPlace(step.name) ?? "no place is recorded for this step"}`);
      const usesBuild = isBuildStep(step.name);
      if (usesBuild && !runtimeTree) {
        runtimeTree = createRuntimeCheckTree(root, sandbox);
        const stat = lstatSync(runtimeTree);
        runtimeTreeIdentity = `${stat.dev}:${stat.ino}`;
      }
      if (step.name === "Viewer build") env.LLV_GATE_FULL_TYPES = realpathSync(runtimeTree!);
      const runtimeConsumer = step.name === "runtime negative controls";
      const completionReceipt = runtimeConsumer ? { path: path.join(sandbox, "runtime-negative-controls.complete"), token: randomUUID() } : undefined;
      if (completionReceipt) {
        env.LLV_OWNED_RUN_COMPLETION_RECEIPT = completionReceipt.path;
        env.LLV_OWNED_RUN_COMPLETION_TOKEN = completionReceipt.token;
      }
      if (perStep && step.capped && workerEnv.LLV_GATE_PUBLICATION_ADMIT_BY) {
        // A routed plan has no outer gate to consume this admission bound.
        env.LLV_GATE_PUBLICATION_ADMIT_BY = String(until + cpuInheritedWaitMs(waitEnv));
      }
      const effectiveCommand = step.capped ? ["bash", slotScript, ...command] : command;
      return { command: runtimeConsumer ? [process.execPath, path.join(import.meta.dir, "owned-runner.ts"), ...effectiveCommand] : effectiveCommand,
        env, ...(completionReceipt ? { completionReceipt, requireCompletionReceipt: true as const } : {}), ...(usesBuild ? { root: runtimeTree } : {}),
        // This is the last consumer of the shared build. Release its source
        // and generated output before unrelated lanes finish their checks.
        ...(step.name === "runtime negative controls" ? { cleanup: () => {
          if (runtimeTree) {
            const stat = lstatSync(runtimeTree, { throwIfNoEntry: false });
            if (stat && (!stat.isDirectory() || stat.isSymbolicLink() || `${stat.dev}:${stat.ino}` !== runtimeTreeIdentity))
              throw new Error("runtime check tree changed identity");
            if (stat) rmSync(runtimeTree, { recursive: true, force: true });
          }
          runtimeTree = undefined;
          runtimeTreeIdentity = undefined;
        } } : {}) };
    };
    const parentChecks = mode === "pre-push" && !admitted && !transport;
    const execution = parentChecks && !ciDecides
      ? process.env.LLV_GATE_EXECUTION ?? (await checkExecutionSettings(root, process.env.LLV_GATE_LANE_ID, process.env.LLV_GATE_STAGE_ID)).effective : "local";
    if (execution !== "cloud" && execution !== "local") throw new Error("invalid check execution setting");
    const config = execution === "cloud" && steps.some(step => step.name !== "privacy")
      ? await cloudCheckConfig(root, process.env.LLV_GATE_LANE_ID, process.env.LLV_GATE_STAGE_ID) : null;
    if (publicationPrepare && !config) {
      const budget = cpuWaitBudget(process.env);
      try {
        const until = deadline!.at + (deadline!.cpuWaitMs ?? 0);
        // A step its admitted half sends to the test machine installs nothing here.
        for (const step of steps.filter(step => (step.pinned || step.codex) && !remoteStep(step))) {
          const ready = await prepared(prepare, step, until, undefined, budget.env);
          if (isOutcome(ready)) throw new NoVerdict(step, deadline!, ready);
        }
      } finally {
        deadline!.cpuWaitMs = (deadline!.cpuWaitMs ?? 0) + budget.elapsed();
        budget.close();
      }
    }
    const inputReader = publicationPrepare || transport ? gateInputSnapshot(root, base, steps) : undefined;
    const publicationInputs = inputReader?.snapshot();
    checkTransportDeadline();
    const observationComponents = publicationObservationComponents(process.env);
    const checkComponents: Record<string, string> = { ...observationComponents, plan: fingerprint(steps) };
    if (publicationInputs) Object.assign(checkComponents, publicationInputs.components);
    const assertPublicationInputs = (phase: string, privacy?: Record<string, string>) => {
      const observation = publicationObservationComponents(process.env);
      const changed = [...inputReader!.changed(publicationInputs!),
        ...(Object.keys(observationComponents) as (keyof typeof observationComponents)[]).filter(name => observationComponents[name] !== observation[name])];
      if (privacy) {
        const current = publicationPrivacyFiles(privacyEnv);
        changed.push(...Object.keys(privacy).filter(name => privacy[name] !== current[name]).map(name => `privacy files (${name})`));
      }
      if (changed.length) throw new Error(`publication inputs changed during ${phase}; changed components: ${changed.join(", ")}`);
    };
    if (inputReader && !publicationInputs) throw new Error("publication inputs cannot be certified: " + inputReader.reason());
    if (transport) {
      const observed = [process.env.LLV_GATE_PUSH_HEAD, process.env.LLV_GATE_PUBLICATION_REF, process.env.LLV_GATE_PUBLICATION_REMOTE_HEAD].join(" ");
      if (process.env.LLV_GATE_PUBLICATION_OBSERVED !== observed) throw new Error("publication requires the native hook's pushed ref observation");
      // Consume before judging: a failed hook or an uncertain HTTP outcome can
      // never authorize another transport. Restart reconciles the remote first.
      const receipt = consumePublicationCheckReceipt(receiptFile!, binding!);
      if (receipt.inputs !== fingerprint([publicationInputs!.key, steps, publicationObservationInputs(process.env)])) {
        const changed = receipt.components ? Object.keys(checkComponents).filter(name => checkComponents[name] !== receipt.components![name]) : ["component record unavailable"];
        throw new Error(`publication check inputs changed; changed components: ${changed.length ? changed.join(", ") : "receipt digest"}`);
      }
      const selectedTests = new Set(files.filter(file => isTest(file)).map(file => file.split(path.sep).join("/")));
      if ((receipt.incompleteTestFiles ?? []).some(file => !isSafeIncompleteTestPath(file) || !selectedTests.has(file))) throw new Error("publication check receipt test warnings are outside the requested selection");
      for (const file of receipt.incompleteTestFiles ?? []) console.error(`touched-tests: warning: ${file} remained incomplete after the longer whole-file retry; any unjudged tests were omitted`);
    }
    const branch = spawnSync("git", ["symbolic-ref", "--short", "-q", "HEAD"], { cwd: root, encoding: "utf8" }).stdout?.trim();
    const passes = mode === "pre-push" && !transport && !ciDecides ? stepPasses(root, base, steps, console.error, workerEnv) : undefined;
    const options = { root, deadline, logDir: sandbox, prepare, passes, runnerCap, routed: (step: Step) => routesHere && remoteStep(step), ...(branch ? { ref: branch } : {}) };
    const checksStarted = performance.now();
    if (selected) {
      // The normal runner owns cleanup and records exactly this step's pass.
      // A later push still runs privacy and validates every step in the plan.
      await runSteps(mode, [selected], options);
      return;
    }
    if (transport) {
      // A lesson refresh must not change the data this scan actually uses.
      // Missing inputs stay missing so the scanner retains its own refusal.
      for (const name of ["LLV_PRIVACY_KNOWN_VALUES_FILE", "LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE"] as const) {
        const file = privacyEnv[name];
        if (file && existsSync(file)) {
          const copy = path.join(sandbox, name);
          try { writeFileSync(copy, readSafeRegularFile(file)); }
          catch { throw new Error(`publication privacy inputs cannot be certified; changed components: privacy files (${name})`); }
          privacyEnv[name] = copy;
        }
      }
      // A publisher that reserved machine admission before opening Git holds it
      // until Git exits. The fresh scan takes its nested lock in private scratch.
      if (process.env.LLV_GATE_PUBLICATION_PRIVACY_ADMITTED === "1") privacyEnv.LLV_GATE_LOCK_DIR = path.resolve(sandbox);
      const privacy = publicationPrivacyFiles(privacyEnv);
      await runSteps(mode, steps.filter(step => step.name === "privacy"), options);
      assertPublicationInputs("privacy checks", privacy);
      checkTransportDeadline();
      console.error("pre-push: verified completed checks for this publication; transport admitted");
    } else if (ciDecides) {
      await runSteps(mode, steps, options);
    } else if (mode === "pre-push" && !admitted) {
      const privacy = (cancel?: AbortSignal) => runSteps(mode, steps.filter(step => step.name === "privacy"), { ...options, cancel });
      // The parent already owns cleanup. A routed plan dispatches directly
      // under that owner. Every local capped step still goes through
      // gate-slot in prepare(), releasing its claim before its successor.
      // Keep the shared admission and memory reservation for local plans.
      const dispatch = [process.execPath, gateScript, "pre-push", "--admitted"];
      const memoryBytes = imagePreparation && !routedPlan && steps.some(step => step.name === "types" || step.name === "Viewer build")
        ? String(publicationMemoryBytes(process.env.NODE_OPTIONS)) : undefined;
      const localChecks = (cancel: AbortSignal) => runAdmittedChecks(
          routedPlan ? [...dispatch, "--per-step"] : ["bash", slotScript, ...dispatch], root,
          { ...workerEnv, LLV_GATE_RUNNER: "off", LLV_GATE_PUBLICATION_MEMORY_BYTES: memoryBytes, LLV_GATE_PLAN_HANDOFF: planHandoff,
            LLV_GATE_PUBLICATION_ADMIT_BY: publicationPrepare && deadline ? String(deadline.at + (deadline.cpuWaitMs ?? 0)) : undefined },
          deadline, cancel, publicationPrepare ? path.join(sandbox, "admitted-checks.log") : undefined);
      const privacyHead = git(root, ["rev-parse", "HEAD"]);
      const checks = async (cancel: AbortSignal) => {
        if (!config) return localChecks(cancel);
        const head = git(root, ["rev-parse", "HEAD"]);
        if (head !== privacyHead) throw new Error("source changed during privacy checks");
        const tree = git(root, ["rev-parse", "HEAD^{tree}"]);
        // A moving or dirty checkout cannot be mistaken for the pushed tree.
        if (git(root, ["status", "--porcelain", "--untracked-files=normal"])) throw new Error("Cloud publication checks require a clean checkout");
        const destination = path.join(sandbox, "source.bundle");
        git(root, ["bundle", "create", destination, "HEAD", `^${base}`]);
        const bundle = readFileSync(destination).toString("base64");
        console.error("pre-push: Cloud checks");
        let inputs: ReturnType<typeof cloudCheckInputs>;
        try { inputs = cloudCheckInputs(root, process.env); }
        catch (error) {
          const reason = error instanceof Error && /^(?:Unsupported Cloud check input (?:name|value|path)|Cloud check input is outside tracked files)$/.test(error.message)
            ? error.message : "check inputs could not be safely transferred";
          throw new AdmittedGateFailed(1, cloudRefusalLine({ category: "environment", reason }));
        }
        let cloudRefusal: string | undefined;
        const cloudDeadline = deadline ? deadline.at + (deadline.cpuWaitMs ?? 0) : Date.now() + 15 * 60_000;
        const code = await runCloudChecks({ head, tree, base, inputs, bundle, deadlineAt: cloudDeadline, testFiles: files.filter(file => isTest(file)).map(file => file.split(path.sep).join("/")),
          cappedComparator: workerSteps.some(name => name === "touched tests" || name === "Linux tests"),
          timeoutMs: Math.max(1, cloudDeadline - Date.now()) },
          new AppServerCloudTransport(config, undefined, () => {}), async () => {
            console.error(PUBLICATION_CLOUD_FALLBACK);
            await localChecks(cancel); return 0;
          }, cancel, line => {
            const warning = /^pre-push: Cloud checks warning: (.+) remained incomplete after whole-file retry$/.exec(line);
            if (warning && isSafeIncompleteTestPath(warning[1]!)) cloudIncompleteTestFiles.add(warning[1]!);
            cloudRefusal = line; console.error(line);
          });
        if (git(root, ["rev-parse", "HEAD"]) !== head || git(root, ["status", "--porcelain", "--untracked-files=normal"])) throw new Error("source changed during Cloud checks");
        if (code !== 0) throw new AdmittedGateFailed(code, cloudRefusal);
      };
      // Validate exact reusable inputs before acquiring a CPU ticket. Fresh
      // install and supply-chain steps still require their own observation.
      const needsChecks = !passes!.allReused(steps.filter(step => step.name !== "privacy"), deadline?.at);
      if (needsChecks) {
        if (config) {
          await privacy();
          await checks(new AbortController().signal);
        } else await runPushPair(privacy, checks);
      } else await privacy();
    } else {
      let pending = admitted ? steps.filter(step => step.name !== "privacy") : steps;
      const memoryBudget = process.env.LLV_GATE_PUBLICATION_MEMORY_BYTES;
      if (admitted && memoryBudget !== undefined) {
        const memoryBytes = Number(memoryBudget);
        if (!Number.isSafeInteger(memoryBytes) || memoryBytes <= 0) throw new Error("invalid publication memory admission budget");
        const admitMemory = async () => {
          const finishWait = reportCpuWait();
          try {
            if (!await waitForPublicationMemory(memoryBytes, console.error)) {
              throw new AdmittedGateFailed(75, `pre-push: ${PUBLICATION_MEMORY_DEFERRAL}`);
            }
          } finally { finishWait(); }
        };
        await admitMemory();
        // The frozen install runs before the parallel group and may change
        // headroom. Recheck before launching any member of that group.
        if (pending[0]?.name === "frozen install") {
          await runSteps(mode, pending.slice(0, 1), options);
          await admitMemory();
          pending = pending.slice(1);
        }
      }
      await runSteps(mode, pending, options);
    }
    if (publicationPrepare) {
      const checksMs = Math.max(0, Math.round(performance.now() - checksStarted));
      assertPublicationInputs("checks");
      const warningFiles = publicationPrepare ? [...new Set([
        ...incompleteComparisonFiles(readdirSync(sandbox).filter(name => name.endsWith(".log"))
          .map(name => readFileSync(path.join(sandbox, name), "utf8")).join("\n")),
        ...cloudIncompleteTestFiles,
      ])].slice(0, 32) : [];
      const selectedTests = new Set(files.filter(file => isTest(file)).map(file => file.split(path.sep).join("/")));
      if (warningFiles.some(file => !isSafeIncompleteTestPath(file) || !selectedTests.has(file))) throw new Error("touched-test warning is outside the requested publication selection");
      writePublicationCheckReceipt(receiptFile!, binding!, fingerprint([publicationInputs!.key, steps, publicationObservationInputs(process.env)]), checkComponents, checksMs, peakRss?.sample(), warningFiles);
    }
  } catch (error) {
    if (error instanceof UnconfirmedStepExit) {
      retainGateSandbox(sandbox);
      sandboxRetained = true;
      throw error;
    }
    throw error;
  } finally {
    peakRss?.close();
    if (!sandboxRetained) releaseGateSandbox(sandbox);
  }
}

if (import.meta.main) {
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => { void terminateHook(signal); });
  const mode = process.argv[2];
  if (mode === "check-step") {
    const step = process.argv[3];
    if (!step || (process.argv.length !== 4 && !(process.argv.length === 5 && process.argv[4] === "--admitted"))) throw new Error("usage: local-gate.ts check-step <step name>");
    try { await main("pre-push", process.argv[4] === "--admitted", false, step); } catch (error) { endHook("pre-push", error); }
  } else if (mode === "push-budget") {
    printPushBudget();
  } else {
    if (mode !== "pre-commit" && mode !== "pre-push") throw new Error("usage: local-gate.ts pre-commit|pre-push|push-budget|check-step");
    try { await main(mode, process.argv[3] === "--admitted", process.argv[3] === "--publication-prepare"); } catch (error) { endHook(mode, error); }
  }
}
