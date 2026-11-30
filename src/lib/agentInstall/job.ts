import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { ProcessIdentity } from "@/lib/processIdentity";
import { writeJsonDurably } from "@/lib/state/durableJson";

import { appendLogLine, readLogTail } from "./log";
import { recordedInstallerRuns, signalRecordedGroup, startInstallerScript, stopRecordedGroup } from "./runner";
import {
  INSTALL_PROGRAMS, installFolderLabel, installPlatformSupport,
  type InstallFailure, type InstallFailureCode, type InstallJobState, type InstallJobView, type InstallProgram, type InstallSource, type InstallStep,
} from "./sources";

/**
 * The install job (docs/design/onboarding-v2.md §4.3). One install per
 * program: a second start joins the one that runs. Each job owns a directory
 * in the Viewer's state holding the script it downloaded, the installer's
 * log and `job.json`, the record of what ran: the address, the script's path
 * and SHA-256, and the process group it started. A Viewer process that starts
 * after another one died reads those records, so the one-per-program rule and
 * Cancel hold across a restart.
 */

export const SCRIPT_LIMIT_BYTES = 2 * 1024 * 1024;
export const DOWNLOAD_TIMEOUT_MS = 30_000;
export const RUN_TIMEOUT_MS = 5 * 60_000;
export const MINIMUM_FREE_BYTES = 1024 * 1024 * 1024;
/* How many finished jobs keep their directory. */
const RETAINED_JOBS = 10;
const RECORD_FILE = "job.json";
const LOG_FILE = "install.log";

/** A failure with its code, as a step of the job raises it. */
export class InstallError extends Error {
  constructor(readonly code: InstallFailureCode, readonly detail: { exitCode?: number | null; started?: boolean } = {}, message: string = code) { super(message); }
}

/** Raised inside a step when the job was canceled under it. */
export class InstallCanceled extends Error {}

export type InstalledProgram = { presence: "found" | "missing" | null; path: string | null; version: string | null };

/** What Codex's first install is handed: it goes through the Codex updater and never through a script. */
export type PackageInstallContext = {
  home: string;
  signal: AbortSignal;
  step(step: InstallStep): void;
  log(line: string): void;
};

export interface AgentInstallPorts {
  /** The jobs' folder in the Viewer's state. */
  directory: string;
  home: string;
  now(): number;
  platform: string;
  arch: string;
  sources: Readonly<Record<InstallProgram, InstallSource>>;
  /** A script comes over HTTPS, redirects included. Only a test against its own loopback server turns this off. */
  requireHttps: boolean;
  scriptLimitBytes: number;
  downloadTimeoutMs: number;
  runTimeoutMs: number;
  minimumFreeBytes: number;
  /** Free space in the home's file system, or null when it cannot be read. */
  freeBytes(home: string): number | null;
  /** The environment an installer runs in: the Viewer's own home, and nothing of Delegatus's. */
  environment(): Record<string, string>;
  /** The same check the rows read: whether the command starts, where it was found and its version. */
  lookup(program: InstallProgram): Promise<InstalledProgram>;
  installPackage(program: InstallProgram, source: Extract<InstallSource, { kind: "package" }>, context: PackageInstallContext): Promise<void>;
  operationId(): string;
}

/** `job.json`: what ran, readable afterwards. */
export interface InstallJobRecord {
  schemaVersion: 1;
  operationId: string;
  program: InstallProgram;
  state: InstallJobState;
  step: InstallStep;
  startedAt: number;
  endedAt: number | null;
  /** The address the script came from, or the package and its version. */
  source: string;
  script: { path: string; sha256: string; bytes: number } | null;
  /** The process group the job started, by its leader's identity, and when it must have ended. */
  process: ProcessIdentity | null;
  deadlineAt: number | null;
  failure: InstallFailure | null;
  installed: { path: string | null; version: string | null } | null;
}

type LiveJob = {
  record: InstallJobRecord;
  directory: string;
  canceled: boolean;
  abort: AbortController;
  done: Promise<void>;
};

const STEPS: readonly string[] = ["download", "install", "check"];
const STATES: readonly string[] = ["running", "succeeded", "failed", "canceled"];

function readRecord(file: string): InstallJobRecord | null {
  try {
    const row = JSON.parse(fs.readFileSync(file, "utf8")) as InstallJobRecord;
    if (row?.schemaVersion !== 1 || typeof row.operationId !== "string" || !(INSTALL_PROGRAMS as readonly string[]).includes(row.program)
      || !STATES.includes(row.state) || !STEPS.includes(row.step) || !Number.isFinite(row.startedAt)) return null;
    const identity = row.process;
    if (identity !== null && (typeof identity !== "object" || !Number.isSafeInteger(identity.pid) || identity.pid <= 0)) return null;
    return row;
  } catch {
    return null;
  }
}

const REDIRECT_LIMIT = 5;

/**
 * Downloads a script to `file`, bounded in size and time, and answers its
 * size and SHA-256. Anything else is a failed download: a refusal, a body
 * over the limit, an answer that is not a script, and an address that left
 * HTTPS on the way. Redirects are followed one at a time, so every hop is
 * checked before it is asked: no part of the way to the script runs over
 * plain HTTP.
 */
export async function downloadScript(url: string, file: string, options: { limitBytes: number; timeoutMs: number; requireHttps: boolean; signal: AbortSignal; fetch?: typeof fetch }): Promise<{ sha256: string; bytes: number }> {
  const refuse = (reason: string): never => { throw new InstallError("download_failed", { started: false }, reason); };
  const ask = options.fetch ?? fetch;
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs)]);
  let address = new URL(url);
  let response: Response;
  for (let hop = 0; ; hop += 1) {
    if (options.requireHttps && address.protocol !== "https:") refuse(hop ? "the download was redirected away from HTTPS" : "the installer's address is not HTTPS");
    if (hop > REDIRECT_LIMIT) refuse("the download was redirected too many times");
    let answer: Response;
    try { answer = await ask(address, { signal, redirect: "manual", headers: { accept: "text/plain, */*" } }); }
    catch (error) {
      if (options.signal.aborted) throw new InstallCanceled();
      return refuse(`the download did not complete (${error instanceof Error ? error.name : "error"})`);
    }
    const location = answer.status >= 300 && answer.status < 400 ? answer.headers.get("location") : null;
    if (!location) { response = answer; break; }
    await answer.body?.cancel().catch(() => {});
    try { address = new URL(location, address); } catch { refuse("the download was redirected to no address"); }
  }
  if (!response.ok || !response.body) { await response.body?.cancel().catch(() => {}); refuse(`the vendor's site answered ${response.status}`); }
  const hash = createHash("sha256");
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  const reader = response.body!.getReader();
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > options.limitBytes) refuse(`the installer is larger than ${options.limitBytes} bytes`);
      hash.update(chunk.value);
      chunks.push(chunk.value);
    }
  } catch (error) {
    if (error instanceof InstallError) throw error;
    if (options.signal.aborted) throw new InstallCanceled();
    refuse("the download was cut off");
  } finally {
    await reader.cancel().catch(() => {});
  }
  const body = Buffer.concat(chunks);
  /* A sign-in page or an error page answered with 200 is not a script, and must never reach a shell. */
  if (body.subarray(0, 2).toString("latin1") !== "#!") refuse("the answer is not a shell script");
  fs.writeFileSync(file, body, { mode: 0o600 });
  return { sha256: hash.digest("hex"), bytes };
}

export class AgentInstaller {
  private readonly jobs = new Map<InstallProgram, LiveJob>();
  private readonly byId = new Map<string, LiveJob>();
  private recovered = false;

  constructor(private readonly ports: AgentInstallPorts) {}

  /** Starts an install of `program`, or joins the one that runs. */
  start(program: InstallProgram): InstallJobView {
    this.recover();
    const running = this.jobs.get(program);
    if (running?.record.state === "running") return this.view(running, true);
    const operationId = this.ports.operationId();
    const directory = path.join(this.ports.directory, operationId);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const source = this.ports.sources[program];
    const record: InstallJobRecord = {
      schemaVersion: 1, operationId, program, state: "running", step: "download", startedAt: this.ports.now(), endedAt: null,
      source: source.kind === "script" ? source.url : `${source.name} from ${source.registry}`,
      script: null, process: null, deadlineAt: null, failure: null, installed: null,
    };
    const job: LiveJob = { record, directory, canceled: false, abort: new AbortController(), done: Promise.resolve() };
    this.save(job);
    this.jobs.set(program, job);
    this.byId.set(operationId, job);
    job.done = this.run(job, source).finally(() => this.prune());
    return this.view(job, true);
  }

  /** One job by its operation id; `details` only for the owner. */
  get(operationId: string, details: boolean): InstallJobView | null {
    this.recover();
    const job = this.byId.get(operationId);
    return job ? this.view(job, details) : null;
  }

  /** The newest job of each program this Viewer knows of. */
  current(details: boolean): Record<InstallProgram, InstallJobView | null> {
    this.recover();
    return Object.fromEntries(INSTALL_PROGRAMS.map((program) => {
      const job = this.jobs.get(program);
      return [program, job ? this.view(job, details) : null];
    })) as Record<InstallProgram, InstallJobView | null>;
  }

  /** Stops the process group the job started, by the identity it recorded, and nothing else. */
  async cancel(operationId: string): Promise<InstallJobView | null> {
    this.recover();
    const job = this.byId.get(operationId);
    if (!job) return null;
    if (job.record.state === "running" && !job.canceled) {
      job.canceled = true;
      job.abort.abort();
      if (job.record.process) await stopRecordedGroup(job.record.process);
      await job.done;
    }
    return this.view(job, true);
  }

  /** Resolves once the job has ended; a test waits on it. */
  async settled(operationId: string): Promise<void> {
    await this.byId.get(operationId)?.done;
  }

  private view(job: LiveJob, details: boolean): InstallJobView {
    const { record } = job;
    const source = this.ports.sources[record.program];
    return {
      operationId: record.operationId, program: record.program, state: record.state, step: record.step,
      elapsedMs: Math.max(0, (record.endedAt ?? this.ports.now()) - record.startedAt),
      failure: record.failure,
      details: details ? {
        source: record.source,
        folder: installFolderLabel(source),
        sha256: record.script?.sha256 ?? null,
        log: readLogTail(path.join(job.directory, LOG_FILE), this.ports.home),
      } : null,
    };
  }

  private save(job: LiveJob): void {
    writeJsonDurably(path.join(job.directory, RECORD_FILE), job.record);
  }

  private step(job: LiveJob, step: InstallStep): void {
    if (job.canceled) throw new InstallCanceled();
    job.record.step = step;
    this.save(job);
  }

  private end(job: LiveJob, state: Exclude<InstallJobState, "running">, failure: InstallFailure | null = null): void {
    job.record.state = state;
    job.record.failure = failure;
    job.record.endedAt = this.ports.now();
    this.save(job);
  }

  private async run(job: LiveJob, source: InstallSource): Promise<void> {
    const { record } = job;
    const log = (line: string) => appendLogLine(path.join(job.directory, LOG_FILE), line);
    try {
      if (installPlatformSupport(this.ports.platform, this.ports.arch) !== "button") throw new InstallError("unsupported_platform", { started: false }, `no install for ${this.ports.platform} ${this.ports.arch}`);
      /* A program that is already there needs no installer: the press finds it. */
      const before = await this.ports.lookup(record.program);
      if (before.presence === "found") {
        record.installed = { path: before.path, version: before.version };
        this.step(job, "check");
        log(`${source.command} is already installed`);
        this.end(job, "succeeded");
        return;
      }
      const free = this.ports.freeBytes(this.ports.home);
      if (free !== null && free < this.ports.minimumFreeBytes) throw new InstallError("no_space", { started: false }, `${free} bytes free in the home folder`);
      if (job.canceled) throw new InstallCanceled();
      if (source.kind === "script") await this.runScript(job, source, log);
      else {
        const deadline = setTimeout(() => job.abort.abort(new InstallError("timeout", { started: true })), this.ports.runTimeoutMs);
        try {
          await this.ports.installPackage(record.program, source, { home: this.ports.home, signal: job.abort.signal, step: (step) => this.step(job, step), log });
        } catch (error) {
          if (job.abort.signal.reason instanceof InstallError) throw job.abort.signal.reason;
          throw error;
        } finally { clearTimeout(deadline); }
      }
      await this.check(job, log);
    } catch (error) {
      if (job.canceled || error instanceof InstallCanceled) {
        log("canceled");
        this.end(job, "canceled");
      } else if (error instanceof InstallError) {
        log(`failed: ${error.message}`);
        this.end(job, "failed", { code: error.code, exitCode: error.detail.exitCode ?? null, started: error.detail.started ?? false });
      } else {
        log(`failed: ${error instanceof Error ? error.message : "unexpected error"}`);
        this.end(job, "failed", { code: "installer_failed", exitCode: null, started: record.step !== "download" });
      }
    }
  }

  private async runScript(job: LiveJob, source: Extract<InstallSource, { kind: "script" }>, log: (line: string) => void): Promise<void> {
    const { record } = job;
    const script = path.join(job.directory, "install.sh");
    const downloaded = await downloadScript(source.url, script, {
      limitBytes: this.ports.scriptLimitBytes, timeoutMs: this.ports.downloadTimeoutMs, requireHttps: this.ports.requireHttps, signal: job.abort.signal,
    });
    record.script = { path: script, ...downloaded };
    log(`downloaded ${source.url}: ${downloaded.bytes} bytes, sha256 ${downloaded.sha256}`);
    this.step(job, "install");
    const run = await startInstallerScript({ script, cwd: job.directory, env: this.ports.environment(), logFile: path.join(job.directory, LOG_FILE), timeoutMs: this.ports.runTimeoutMs });
    if (!run) throw new InstallError("installer_failed", { started: false }, "bash could not be started");
    record.process = run.identity;
    record.deadlineAt = this.ports.now() + this.ports.runTimeoutMs;
    this.save(job);
    /* A cancel that arrived while the installer was starting found no group to stop. */
    if (job.canceled) await stopRecordedGroup(run.identity);
    const outcome = await run.done;
    if (job.canceled) throw new InstallCanceled();
    if (outcome.timedOut) throw new InstallError("timeout", { started: true }, "the installer ran past its time limit");
    if (outcome.exitCode !== 0) {
      /* What a failed installer left running is stopped with it. */
      signalRecordedGroup(run.identity, "SIGKILL");
      throw new InstallError("installer_failed", { exitCode: outcome.exitCode, started: true }, outcome.exitCode === null ? `the installer was ended by ${outcome.signal ?? "a signal"}` : `the installer exited with code ${outcome.exitCode}`);
    }
  }

  /** Design §4.3, item 6: on a clean exit the program is looked up again and asked its version. */
  private async check(job: LiveJob, log: (line: string) => void): Promise<void> {
    this.step(job, "check");
    const found = await this.ports.lookup(job.record.program);
    if (job.canceled) throw new InstallCanceled();
    if (found.presence !== "found") throw new InstallError("not_found_after_install", { exitCode: 0, started: true }, "the installer finished and the program was not found");
    job.record.installed = { path: found.path, version: found.version };
    log(`found ${found.path ?? this.ports.sources[job.record.program].command}${found.version ? `, version ${found.version}` : ""}`);
    this.end(job, "succeeded");
  }

  /**
   * Reads what an earlier Viewer process left. An install whose recorded
   * process group still runs is taken over: it keeps its operation id, so a
   * second press joins it and Cancel stops that group. One whose process is
   * gone is closed as failed. Codex's install holds no process of its own to
   * take over; the Codex updater's own lock fences a second one.
   */
  private recover(): void {
    if (this.recovered) return;
    this.recovered = true;
    let names: string[];
    try { names = fs.readdirSync(this.ports.directory); } catch { return; }
    for (const name of names) {
      const directory = path.join(this.ports.directory, name);
      const record = readRecord(path.join(directory, RECORD_FILE));
      if (!record || record.operationId !== name || record.state !== "running") continue;
      const job: LiveJob = { record, directory, canceled: false, abort: new AbortController(), done: Promise.resolve() };
      if (record.process && recordedInstallerRuns(record.process) && !this.jobs.has(record.program)) {
        this.jobs.set(record.program, job);
        this.byId.set(record.operationId, job);
        job.done = this.watch(job, record.process).finally(() => this.prune());
      } else {
        appendLogLine(path.join(directory, LOG_FILE), "the Viewer restarted while this install ran");
        this.end(job, "failed", { code: "installer_failed", exitCode: null, started: record.process !== null });
      }
    }
  }

  /** Waits for an installer another Viewer process started: its exit code is lost, so the check decides. */
  private async watch(job: LiveJob, identity: ProcessIdentity): Promise<void> {
    const log = (line: string) => appendLogLine(path.join(job.directory, LOG_FILE), line);
    const deadline = job.record.deadlineAt ?? job.record.startedAt + this.ports.runTimeoutMs;
    try {
      while (recordedInstallerRuns(identity)) {
        if (job.canceled) throw new InstallCanceled();
        if (this.ports.now() >= deadline) {
          signalRecordedGroup(identity, "SIGKILL");
          throw new InstallError("timeout", { started: true }, "the installer ran past its time limit");
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 250));
      }
      if (job.canceled) throw new InstallCanceled();
      this.step(job, "check");
      const found = await this.ports.lookup(job.record.program);
      if (found.presence !== "found") throw new InstallError("installer_failed", { exitCode: null, started: true }, "the installer ended while the Viewer restarted, and the program was not found");
      job.record.installed = { path: found.path, version: found.version };
      this.end(job, "succeeded");
    } catch (error) {
      if (job.canceled || error instanceof InstallCanceled) { log("canceled"); this.end(job, "canceled"); }
      else if (error instanceof InstallError) { log(`failed: ${error.message}`); this.end(job, "failed", { code: error.code, exitCode: error.detail.exitCode ?? null, started: true }); }
      else { log("failed: unexpected error"); this.end(job, "failed", { code: "installer_failed", exitCode: null, started: true }); }
    }
  }

  /** Keeps the newest finished jobs' folders and removes the rest; a running job is never touched. */
  private prune(): void {
    let names: string[];
    try { names = fs.readdirSync(this.ports.directory); } catch { return; }
    const finished: Array<{ directory: string; operationId: string; at: number }> = [];
    for (const name of names) {
      const directory = path.join(this.ports.directory, name);
      const record = readRecord(path.join(directory, RECORD_FILE));
      if (!record || record.operationId !== name || record.state === "running") continue;
      finished.push({ directory, operationId: name, at: record.endedAt ?? record.startedAt });
    }
    finished.sort((a, b) => b.at - a.at);
    /* The newest job of a program stays readable while the rows may still show it. */
    const shown = new Set([...this.jobs.values()].map((job) => job.record.operationId));
    for (const old of finished.slice(RETAINED_JOBS)) {
      if (shown.has(old.operationId)) continue;
      this.byId.delete(old.operationId);
      fs.rmSync(old.directory, { recursive: true, force: true });
    }
  }
}

/** The variables a vendor's installer reads. The Viewer's own settings and keys are not among them. */
const INSTALLER_ENVIRONMENT = /^(?:HOME|USER|LOGNAME|SHELL|PATH|LANG|LANGUAGE|LC_[A-Z_]+|TZ|TMPDIR|XDG_(?:CONFIG|CACHE|DATA|STATE)_HOME|XDG_RUNTIME_DIR|(?:HTTPS?|ALL|NO)_PROXY|(?:https?|all|no)_proxy|SSL_CERT_FILE|SSL_CERT_DIR|CURL_CA_BUNDLE|NODE_EXTRA_CA_CERTS)$/;

/**
 * The environment an installer runs in. It installs into the user's home, so
 * it keeps the Viewer's home, user and PATH; the agent sandbox would send it
 * to a scratch home. Nothing else of the Viewer's environment is handed to a
 * vendor's code: no Delegatus setting, no token and no key.
 */
export function installerEnvironment(source: Readonly<Record<string, string | undefined>>, home: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) if (value !== undefined && INSTALLER_ENVIRONMENT.test(key)) env[key] = value;
  env.HOME = home;
  env.TERM = "dumb";
  return env;
}

export function newOperationId(): string {
  return randomUUID();
}
