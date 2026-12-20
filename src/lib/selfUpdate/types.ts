import type { QuietBlockers } from "./quiet";
/* The self-update Snapshot (#2007): what the Update surface renders, in both
   install modes. Shared by the server modules and the client surface, so this
   file imports nothing that only runs on one side. Every string the operator
   reads is composed on the client from these facts, in the operator's
   language; the only prose carried here is machine output (a git or build log
   line, an error a command printed). */

/** How this install updates itself, decided server-side (`mode.ts`).
    `managed`: the Docker install whose runtime host runs Viewer deployments.
    `checkout`: a git checkout started by `bin/cli.mjs`, which supervises the
    web process and the runtime host by recorded PID.
    `unsupported`: neither; the surface explains why and offers nothing it
    cannot carry out. */
export type InstallMode = "managed" | "checkout" | "package" | "unsupported";

export type UnsupportedReason =
  | "docker-deployments"
  /** Deployments are off and no launcher record names this process. */
  | "no-launcher"
  /** No runtime host answered, so neither mode could be confirmed. */
  | "no-runtime-host"
  /** The launcher runs a packaged install, which its package manager updates. */
  | "not-a-checkout";

export interface Revision { version: string; sha: string; short: string; date: string }

export interface CommitLine { short: string; subject: string }

/** Up to eight whole changelog items of one type, each in its inline Markdown
    with reference links already inline (`changelogDelta`), and how many more. */
export interface DeltaGroup { type: string; items: string[]; more: number }

export interface DeltaSummary {
  commitCount: number;
  entryCount: number;
  /** Entries per changelog type, in first-seen order. */
  counts: { type: string; count: number }[];
  groups: DeltaGroup[];
}

export interface UpdateDelta { commits: CommitLine[]; summary: DeltaSummary }

export type Relation = "equal" | "behind" | "ahead" | "diverged";

export type CheckStateName = "idle" | "checking" | "up-to-date" | "update-available" | "failed";

/** Why a check failed, when the reason is ours to word; a failure git or
    the network reported travels as `error`, its own line, instead. */
export type CheckFailureCode = "no-release-target" | "no-branch" | "cannot-check";

export interface CheckState {
  state: CheckStateName;
  at: string | null;
  /** Machine output: the line git or the host printed. */
  error: string | null;
  errorCode: CheckFailureCode | null;
  nextPollAt: string | null;
  relation: Relation | null;
  ahead: number;
  behind: number;
  delta: UpdateDelta | null;
}

/** Checkout mode builds in its own release directory; managed mode follows
    the phases the runtime host journals for one deployment. */
export type CheckoutStepName = "fetch" | "checkout" | "install" | "build" | "ready";
export type ManagedStepName = "admit" | "image" | "candidate" | "health" | "promote" | "handoff";
export type StepName = CheckoutStepName | ManagedStepName | "switch";

export const CHECKOUT_STEPS: readonly CheckoutStepName[] = ["fetch", "checkout", "install", "build", "ready"];
export const MANAGED_STEPS: readonly ManagedStepName[] = ["admit", "image", "candidate", "health", "promote", "handoff"];

export type StepStateName = "pending" | "running" | "done" | "failed";

/** Why a step failed, as facts the client words. `exit` and `error` point at
    machine output: the command's own last lines, or the text an unexpected
    exception carried. */
export type StepFailure =
  | { kind: "memory"; availableMb: number; neededMb: number }
  | { kind: "remote-moved"; expected: string; fetched: string }
  | { kind: "head-mismatch"; head: string; expected: string }
  | { kind: "build-id-missing" }
  | { kind: "interrupted" }
  | { kind: "timeout"; minutes: number; reason?: "silence" | "total"; idleMinutes?: number; load1?: number; cpus?: number }
  /** The runtime host kept answering that it knows no such deployment. */
  | { kind: "deployment-lost" }
  | { kind: "exit"; code: number }
  | { kind: "error"; text: string };

export interface Step {
  name: StepName;
  state: StepStateName;
  startedAt: string | null;
  durationMs: number | null;
  exitCode: number | null;
  /** Machine output only: the command's own lines, or the host's. */
  tail: string[];
  failure: StepFailure | null;
}

export interface UpdateState {
  rollback?: "running" | "done";
  state: "idle" | "running" | "done" | "failed";
  target: string | null;
  targetShort: string | null;
  targetVersion: string | null;
  /** Checkout mode: the release directory this update builds in, never the
      directory a running process serves from. */
  releaseDir: string | null;
  /** Managed mode: the deployment this update is, and whether a failure was
      rolled back to the previous release. */
  deploymentId: string | null;
  /** Checkout attempt identity when no exact-deploy receipt exists. */
  attemptId?: string;
  rolledBack: boolean;
  steps: Step[];
  startedAt: string | null;
  finishedAt: string | null;
  /** Who initiated this checkout build. Older records default to operator. */
  trigger?: "operator" | "seat" | "auto" | null;
  /** Managed host refusal cause used to keep a measurement-only failure neutral. */
  retryReason?: "artifact-evidence" | "candidate-rehearsal" | null;
}

export type ProcessStateName = "stopped" | "stopping" | "starting" | "healthy" | "failed";

/** Why a process is not healthy, as facts the client words. */
export type ProcessError =
  | { kind: "exit"; code: number | null; signal: string | null; afterMs: number }
  | { kind: "timeout"; budgetMs: number }
  | { kind: "port-in-use"; port: number }
  | { kind: "gone"; pid: number }
  /** The new release did not start, so the launcher started the previous
      one again (checkout mode: the web process is the page itself). */
  | { kind: "fell-back"; revision: string | null; detail: string }
  /** The runtime host did not answer its health request at all. */
  | { kind: "no-answer" }
  | { kind: "message"; text: string };

export interface ProcessStatus {
  state: ProcessStateName;
  pid: number | null;
  port: number | null;
  socket: string | null;
  startedAt: string | null;
  lastHealthAt: string | null;
  lastHealthOk: boolean | null;
  error: ProcessError | null;
  /** Short SHA of the release this process was started from. */
  revision: string | null;
}

export interface ProcessView extends ProcessStatus { tail: string[] }

export type Busy = "update" | "restart-web" | "restart-runtime-host" | null;

/** Why a request was refused, for the client to word. `detail` is machine
    output (the runtime host's own refusal), never a sentence of ours. */
export type RefusalCode =
  | "busy-update"
  | "busy-restart-web"
  | "busy-restart-runtime-host"
  | "no-update"
  | "no-verified-update" | "use-update" | "stale-update" | "agent-unavailable"
  | "not-failed"
  | "cannot-check"
  | "updates-disabled"
  | "cannot-update"
  | "cannot-restart"
  | "managed-restart"
  | "deployment-busy"
  | "deployment-refused"
  | "bad-key"
  | "bad-role"
  | "confirm-required"
  | "auto-unavailable";

export const REFUSAL_CODES: readonly RefusalCode[] = [
  "busy-update", "busy-restart-web", "busy-restart-runtime-host", "no-update", "not-failed", "cannot-check",
  "no-verified-update", "use-update", "stale-update", "agent-unavailable",
  "updates-disabled", "cannot-update", "cannot-restart", "managed-restart", "deployment-busy", "deployment-refused", "bad-key", "bad-role", "confirm-required", "auto-unavailable",
];

/** The work in progress a restart would land on, as the last observational
    reading saw it (#2594). Display only: a mutation reads its own, fresh. */
export type ResumeWork = Pick<QuietBlockers, "turns" | "stages" | "turnList" | "stageList" | "unreadable">;

/** Where each millisecond of one observational reading went, read through
    the probe's ports. `judgingMs` is the probe's own loops between them. */
export interface WorkPhases {
  totalMs: number;
  /** The runtime host's journal (`runtimeSnapshot`). */
  journalMs: number;
  /** Loading pipelines and the registry health, and the custody readings of pipeline attempts. */
  pipelinesMs: number;
  /** Loading flows, recorded reviewer processes, and the readings of each flow's current owners. */
  flowsMs: number;
  /** Readings of reviewers from rounds a flow has moved past. */
  historicalReviewersMs: number;
  /** Readings of journal rows that claim an open turn. */
  turnsMs: number;
  /** Controller state, seats, presence and memory. */
  otherMs: number;
  /** Time the reading gave the event loop back to other callers between its steps. */
  yieldedMs: number;
  judgingMs: number;
  /** How many custody readings each phase asked for. */
  readings: { pipelines: number; flows: number; historicalReviewers: number; turns: number };
}

/** Whether the snapshot's work is known. `pending`: no reading has landed
    yet (`since` it started), so nothing is said about the work at all.
    `ready`: `resumeWork` is the reading that landed `at`. `unavailable`: the
    last reading failed with `error`. */
export interface WorkEvidence {
  state: "pending" | "ready" | "unavailable";
  since: string | null;
  at: string | null;
  error: string | null;
  phases: WorkPhases | null;
}

export type ManagedUpdateSelection =
  | { state: "ready"; target: Revision; newer: { revision: Revision; state: "measuring" | "failed" } | null }
  | { state: "measuring" | "none" | "up-to-date"; detail?: string }
  /** `source` names where reading failed, for the client to word the reason; `detail` is machine output. */
  | { state: "unavailable"; detail: string; nextAt?: string; source?: "github" };

export interface UpdateAgentView {
  updateId: string;
  live: boolean;
  conversationId?: string;
}

export interface Snapshot {
  managedUpdate?: ManagedUpdateSelection & { delta: UpdateDelta | null; behind: number };
  updateAgent?: UpdateAgentView;
  /** Installation policy, resolved at Viewer launch. Absent on older servers. */
  selfUpdateDisabled?: boolean;
  /** The dialog's earlier attempt when a newer external deployment supersedes it. */
  previousAttempt?: UpdateState;
  /** Present only while `workEvidence.state` is `ready`: unknown work is never zero work. */
  resumeWork?: ResumeWork;
  workEvidence?: WorkEvidence;
  action?: InstallAction | null;
  mode: InstallMode;
  unsupportedReason: UnsupportedReason | null;
  /** Checkout: the newest built release (what the next restart runs).
      Managed: the release the stable listener serves. */
  installed: Revision;
  /** What each live process actually serves (null when not running). */
  serving: { web: Revision | null; runtimeHost: Revision | null };
  available: Revision | null;
  check: CheckState;
  update: UpdateState;
  processes: { web: ProcessView; runtimeHost: ProcessView };
  busy: Busy;
  auto?: import("./auto").AutoView;
  history?: import("./history").HistoryEntry[];
  meta: {
    branch: string;
    remote: string;
    /** Checkout mode only: the checkout the releases are made from. */
    checkout: string | null;
    pollMinutes: number;
    serverTime: string;
    launcherRevision?: string | null;
    maintenanceRestart?: boolean;
  };
}

export interface InstallAction {
  /** Native Windows has no launcher exec capability. */
  terminalEveryUpdate?: boolean;
  id: "restart-service" | "restart-terminal" | "start-service" | "start-launcher" | "update-first" | "docker-deployments" | "secure-handoff";
  button: boolean;
  unit?: string;
  command?: string;
}

export const UNKNOWN_REVISION: Revision = { version: "", sha: "", short: "", date: "" };

export function pendingSteps(names: readonly StepName[]): Step[] {
  return names.map((name) => ({ name, state: "pending", startedAt: null, durationMs: null, exitCode: null, tail: [], failure: null }));
}

export function idleUpdate(names: readonly StepName[] = CHECKOUT_STEPS): UpdateState {
  return {
    state: "idle",
    target: null,
    targetShort: null,
    targetVersion: null,
    releaseDir: null,
    deploymentId: null,
    rolledBack: false,
    steps: pendingSteps(names),
    startedAt: null,
    finishedAt: null,
    trigger: null,
  };
}

export function stoppedProcess(): ProcessStatus {
  return { state: "stopped", pid: null, port: null, socket: null, startedAt: null, lastHealthAt: null, lastHealthOk: null, error: null, revision: null };
}

export function idleCheck(): CheckState {
  return { state: "idle", at: null, error: null, errorCode: null, nextPollAt: null, relation: null, ahead: 0, behind: 0, delta: null };
}

/** Every SHA on the surface is spelled with 7 characters. */
export function shortSha(sha: string): string {
  return sha.slice(0, 7);
}
