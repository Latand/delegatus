#!/usr/bin/env bun
/**
 * Runs one publication step on the test machine through dg-run and exits
 * with that machine's verdict (docs/design/remote-gate-runner.md §8.15).
 *
 *   bun scripts/dg-run-step.ts --dg-run PATH --project NAME [--light]
 *     --report FILE [--pauses MS,MS] -- COMMAND...
 *
 * The working tree's tracked files go to the machine (`--tracked-only`,
 * checked against `git ls-files` first). There the dependencies are installed
 * into the project's cache and COMMAND runs with a private HOME, TMPDIR and
 * state directory and a Viewer control URL on a closed port.
 *
 * The exit status is COMMAND's exit status, taken only from dg-run's result
 * record after the remote side said COMMAND started. Anything else (dg-run
 * missing, a refused or broken transport, a failed install, a queue that never
 * admitted the job, an `interrupted` attempt) ends with exit 75 and
 * `gate-runner: no verdict: remote-runner-unavailable: <cause>`. Nothing runs
 * on this machine in its place. The time the job spends queued for a slot is
 * reported to the CPU wait ledger, so it is credited to the publication budget
 * like CPU admission.
 *
 * FILE receives one JSON object: the job id, the remote exit status, the
 * status line, the snapshot's tree and, without a verdict, the cause.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { reportCpuWait } from "../src/lib/runtime/cpuAdmissionBudget";

export const NO_VERDICT = 75;
/** dg-run's own queue limit is an hour; the push cannot wait that long. */
export const QUEUE_LIMIT_MS = 20 * 60_000;
/** Transport failures are retried after these pauses; a queue timeout is not. */
export const RETRY_PAUSES_MS = [10_000, 30_000];

export interface Receipt { job?: string; exit?: number; status?: string; tree?: string; cause?: string; attempts: number }
export interface Options { dgRun: string; project: string; light: boolean; report: string; pauses: number[]; command: string[] }

export function parseArguments(argv: readonly string[]): Options {
  const at = argv.indexOf("--");
  const flags = at < 0 ? argv : argv.slice(0, at), command = at < 0 ? [] : argv.slice(at + 1);
  const value = (name: string) => { const index = flags.indexOf(name); return index < 0 ? undefined : flags[index + 1]; };
  const dgRun = value("--dg-run") ?? "", project = value("--project"), report = value("--report");
  if (!project || !report || !command.length) throw new Error("usage: dg-run-step.ts --dg-run PATH --project NAME [--light] --report FILE -- COMMAND...");
  // `--pauses` replaces the retry pauses; only tests shorten them.
  const pauses = value("--pauses")?.split(",").map(Number) ?? RETRY_PAUSES_MS;
  if (pauses.some(pause => !Number.isFinite(pause) || pause < 0)) throw new Error("--pauses takes comma-separated milliseconds");
  return { dgRun, project, light: flags.includes("--light"), report, pauses, command };
}

/** Runs on the test machine. $1 is this attempt's marker; the rest is the
    command. Its install uses the job's own home so the package cache stays
    warm; the command gets fresh private directories. */
export const REMOTE_SCRIPT = [
  'marker=$1; shift',
  'install_log=$(mktemp)',
  'bun install --frozen-lockfile >"$install_log" 2>&1; status=$?',
  'if [ "$status" -ne 0 ]; then tail -n 20 "$install_log" >&2; echo "$marker setup-failed: bun install --frozen-lockfile exited $status"; exit 75; fi',
  'rm -f "$install_log"',
  'scratch=$(mktemp -d)',
  'mkdir -p "$scratch/home" "$scratch/tmp" "$scratch/state"',
  'export HOME="$scratch/home" XDG_CONFIG_HOME="$scratch/home/.config" XDG_CACHE_HOME="$scratch/home/.cache" XDG_STATE_HOME="$scratch/home/.local/state" XDG_DATA_HOME="$scratch/home/.local/share"',
  'export TMPDIR="$scratch/tmp" LLV_STATE_DIR="$scratch/state" LLV_VIEWER_CONTROL_URL=http://127.0.0.1:1 LLV_GATE_RUNNER=off NO_COLOR=1 FORCE_COLOR=0',
  'echo "$marker started"',
  '"$@"; status=$?',
  'rm -rf "$scratch"',
  'exit $status',
].join("\n");

/** dg-run's `--json` receipt records arrive on stderr beside the command's
    own stderr; a record names its job, project and tree. */
export function receiptRecord(line: string): { id: string; message: string; tree?: string; exit?: number } | null {
  if (!line.startsWith("{")) return null;
  try {
    const value = JSON.parse(line);
    if (typeof value?.id !== "string" || typeof value.message !== "string" || typeof value.project !== "string") return null;
    return { id: value.id, message: value.message, ...(typeof value.tree === "string" ? { tree: value.tree } : {}),
      ...(Number.isInteger(value.exit) && value.action === "run" ? { exit: value.exit } : {}) };
  } catch { return null; }
}

/** Paths dg-run would send that Git does not track. */
export function untrackedInSnapshot(listed: string, tracked: string): string[] {
  const known = new Set(tracked.split("\0").filter(Boolean));
  return listed.split("\n").filter(Boolean).filter(file => !known.has(file));
}

type Attempt = { verdict: true; receipt: Receipt } | { verdict: false; receipt: Receipt; retry: boolean };

async function attempt(options: Options, env: NodeJS.ProcessEnv, attempts: number, out: (text: string) => void, err: (text: string) => void): Promise<Attempt> {
  const marker = `dg-run-step:${randomUUID()}`;
  const args = ["-p", options.project, "--json", "--tracked-only", "--net", "--cache", "node_modules", ...(options.light ? ["--light"] : []),
    "--", "bash", "-c", REMOTE_SCRIPT, "dg-run-step", marker, ...options.command];
  const child = spawn(options.dgRun, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  const receipt: Receipt = { attempts };
  let started = false, setupFailure: string | undefined, running = false, queueExpired = false, last: string | undefined;
  let endWait: (() => void) | undefined = reportCpuWait(env);
  const admitted = () => { endWait?.(); endWait = undefined; };
  const queueTimer = setTimeout(() => {
    if (running) return;
    queueExpired = true;
    // SIGINT lets dg-run close its SSH session; the runner then drops the request.
    child.kill("SIGINT");
  }, QUEUE_LIMIT_MS);
  const lines = (stream: NodeJS.ReadableStream, onLine: (line: string) => void) => {
    let pending = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      pending += chunk;
      for (let at = pending.indexOf("\n"); at >= 0; at = pending.indexOf("\n")) { onLine(pending.slice(0, at)); pending = pending.slice(at + 1); }
    });
    return () => { if (pending) onLine(pending); };
  };
  const flushOut = lines(child.stdout!, line => {
    if (line === `${marker} started`) { started = true; return; }
    if (line.startsWith(`${marker} setup-failed: `)) { setupFailure = line.slice(marker.length + " setup-failed: ".length); return; }
    out(`${line}\n`);
  });
  const flushErr = lines(child.stderr!, line => {
    const record = receiptRecord(line);
    if (!record) { err(`${line}\n`); return; }
    receipt.job ??= record.id;
    if (record.tree) receipt.tree = record.tree;
    last = record.message;
    if (record.exit !== undefined) { receipt.exit = record.exit; receipt.status = record.message; }
    else if (record.message.startsWith("running on ")) { running = true; admitted(); err(`gate-runner: dg-run: ${record.message}\n`); }
    else if (/^(?:waiting|requesting)/.test(record.message)) err(`gate-runner: dg-run: ${record.message}\n`);
  });
  const code = await new Promise<number | null>(resolve => {
    child.on("error", error => { setupFailure ??= `dg-run could not start: ${error.message}`; resolve(null); });
    child.on("close", status => resolve(status));
  });
  clearTimeout(queueTimer);
  admitted();
  flushOut(); flushErr();
  if (receipt.exit !== undefined && started) return { verdict: true, receipt };
  if (queueExpired) return { verdict: false, retry: false, receipt: { ...receipt, cause: `no slot within ${QUEUE_LIMIT_MS / 60_000} min (last: ${last ?? "no answer"})` } };
  if (setupFailure) return { verdict: false, retry: false, receipt: { ...receipt, cause: setupFailure } };
  if (receipt.exit !== undefined) return { verdict: false, retry: false, receipt: { ...receipt, cause: `the job ended with exit ${receipt.exit} before the command started (${receipt.status})` } };
  return { verdict: false, retry: true, receipt: { ...receipt, cause: `dg-run exited ${code ?? "on a signal"} without a result record (last: ${last ?? "no answer"})` } };
}

/** `dg-run -p NAME status`: the runner's own account of the last attempt. */
function runnerStatus(options: Options, env: NodeJS.ProcessEnv): string {
  const result = spawnSync(options.dgRun, ["-p", options.project, "--json", "status"], { env, encoding: "utf8", timeout: 60_000 });
  for (const line of (result.stderr ?? "").split("\n").reverse()) {
    try {
      const value = JSON.parse(line);
      if (value?.action !== "status") continue;
      const lastJob = value.last ? `last job ${value.last.id} ${value.last.state ?? ""}${value.last.exit !== undefined ? ` exit ${value.last.exit}` : ""}`.trim() : "no last job";
      return `${value.message}; ${lastJob}`;
    } catch { /* not a record */ }
  }
  return `status unavailable (dg-run status exited ${result.status ?? result.signal ?? "without a status"})`;
}

export async function main(argv: readonly string[], env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): Promise<number> {
  const out = (text: string) => process.stdout.write(text), err = (text: string) => process.stderr.write(text);
  const options = parseArguments(argv);
  const finish = (receipt: Receipt, code: number) => {
    writeFileSync(options.report, `${JSON.stringify(receipt)}\n`);
    if (receipt.cause) err(`gate-runner: no verdict: remote-runner-unavailable: ${receipt.cause}\n`);
    else err(`gate-runner: dg-run job ${receipt.job} exit ${receipt.exit}: ${receipt.status}\n`);
    return code;
  };
  if (!options.dgRun) return finish({ attempts: 0, cause: "dg-run is not installed on this machine" }, NO_VERDICT);
  // The same check `dg-run --list` makes visible: only tracked files leave.
  const listed = spawnSync(options.dgRun, ["--tracked-only", "--list"], { cwd, env, encoding: "utf8", timeout: 120_000 });
  const tracked = spawnSync("git", ["ls-files", "-z"], { cwd, env, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (listed.status !== 0 || tracked.status !== 0) return finish({ attempts: 0, cause: `the snapshot file list could not be read (dg-run --list exited ${listed.status}, git ls-files exited ${tracked.status})` }, NO_VERDICT);
  const extra = untrackedInSnapshot(listed.stdout, tracked.stdout);
  if (extra.length) return finish({ attempts: 0, cause: `the snapshot would carry ${extra.length} untracked paths, first ${extra[0]}` }, NO_VERDICT);
  let result!: Attempt;
  for (let attempts = 1; ; attempts++) {
    result = await attempt(options, env, attempts, out, err);
    if (result.verdict) return finish(result.receipt, result.receipt.exit!);
    const status = runnerStatus(options, env);
    err(`gate-runner: dg-run attempt ${attempts} had no verdict: ${result.receipt.cause}; ${status}\n`);
    result.receipt.cause = `${result.receipt.cause}; ${status}`;
    if (!result.retry || attempts > options.pauses.length) break;
    await Bun.sleep(options.pauses[attempts - 1]!);
  }
  return finish(result.receipt, NO_VERDICT);
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
