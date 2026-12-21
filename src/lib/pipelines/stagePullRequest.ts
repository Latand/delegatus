import { publicationLanguageHints, publicationSummary, publicationTitle } from "@/lib/forge/publicationLanguage";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { performanceSpans } from "@/lib/performanceSpans";
import { engineForgeWriteEnv } from "@/lib/git/agentForgeCredentials";
import { deliveryPullRequestRepository, githubRepositoryOfRemote } from "@/lib/forge/workLinks";
import { canonicalRepository } from "@/lib/forge/resolve";
import { isReviewGate } from "@/lib/roles/sizing";
import { canonicalSensitiveText } from "@/lib/privacy/canonicalText";
import { staticSensitiveClasses } from "@/lib/privacy/staticDetectors";
import { mailboxPattern } from "@/lib/privacy/mailbox";
import type { ExecPort, ExecResult } from "@/lib/workflows/provision";
import { pipelinePublicationTextSafe } from "./git";
import { finalVisualPass, FIX_FIXTURES, ownsScreenshotSection, prepareFrames, removeFrameRef, screenshotBody } from "./pullRequestFrames";
import { findPipelineRecord, loadPipelinesForList, pipelineArtifactsDir } from "./store";
import { settledPublicationForHead } from "./publicationEvidence";
import type { Pipeline, PipelineStageAttempt } from "./types";

export type PullRequestTextRefusal = { part: "title" | "body" | "title/body"; check: string; kind: string; line?: number };
export type StagePullRequestResult = { ok: true } | { ok: false; error: string; inspection?: true; privacy?: PullRequestTextRefusal };

function isFinalBudgetFix(attempt: PipelineStageAttempt): boolean {
  return attempt.activatedBy?.edge === "fail" && attempt.activatedBy.budgetSpent === true;
}

// Discover visual work in the existing recheck scan. A head lookup alone
// needs neither a stage graph nor a second traversal of the attempt history.
function publicationReview(pipeline: Pipeline, head: string) {
  let recheck: PipelineStageAttempt | undefined;
  let visualCandidate = false;
  for (const run of pipeline.runs) for (const a of run.attempts) {
    if (a.historical) continue;
    if (a.verdict?.status === "pass" && (a.verdict.frames || a.effectiveRole.roleId === "visual-critic")) visualCandidate = true;
    if (a.activatedBy?.budgetRecheck && (a.reviewHeadSha ?? a.reviewedHead ?? a.report?.provenance.head) === head
      && a.completedAt && a.verdict && !a.verdict.blocked && ["passed", "failed", "needs_decision"].includes(a.state)
      && (!recheck || a.completedAt.localeCompare(recheck.completedAt!) > 0)) recheck = a;
  }
  return { recheck, visualCandidate };
}

function recheckResult(attempt: PipelineStageAttempt): string {
  if (attempt.verdict?.status === "pass") return "**Last fix re-checked and passed.**";
  const findings = attempt.verdict?.findings ?? [];
  const counts = ["P0", "P1", "P2", "P3"].map(severity =>
    [severity, findings.filter(finding => new RegExp(`^${severity}\\b`).test(finding)).length] as const);
  const classified = counts.reduce((sum, [, count]) => sum + count, 0);
  const severities = counts.filter(([, count]) => count).map(([severity, count]) => `${severity}: ${count}`);
  if (classified < findings.length) severities.push(`unspecified severity: ${findings.length - classified}`);
  return `**Last fix re-checked with ${findings.length} findings left${severities.length ? ` (${severities.join(", ")})` : ""}.**`;
}

function passedReviewOfHead(pipeline: Pipeline, attempt: PipelineStageAttempt, head: string): boolean {
  if (attempt.historical || attempt.verdict?.status !== "pass" || attempt.verdict.blocked || attempt.verdict.findings?.length
    || (attempt.reviewHeadSha ?? attempt.reviewedHead ?? attempt.report?.provenance.head) !== head) return false;
  const stage = pipeline.stages.find(candidate => candidate.id === pipeline.cursor?.stageId);
  const role = attempt.effectiveRole.roleId;
  return stage !== undefined && pipeline.runs.find(run => run.stageId === stage.id)?.attempts.at(-1) === attempt
    && (isReviewGate(stage) || role === "reviewer" || role === "visual-critic");
}

const RESULT_START = "<!-- delegatus:latest-pipeline-result -->";
const RESULT_END = "<!-- /delegatus:latest-pipeline-result -->";
const REVIEW_PASSED = "Review passed with no findings on this head.";

function replaceStaleReviewResult(body: string, head: string): string | undefined {
  const start = body.indexOf(RESULT_START);
  if (start < 0) return;
  const content = start + RESULT_START.length;
  const end = body.indexOf(RESULT_END, content);
  if (end < 0) return;
  const previous = /^\r?\n## Latest pipeline result\r?\n\r?\nHead: `([0-9a-f]{40})`\r?\n/i.exec(body.slice(content, end))?.[1];
  if (!previous || previous.toLowerCase() === head.toLowerCase()) return;
  return body.slice(0, content) + `\n## Latest pipeline result\n\nHead: \`${head}\`\n\n**${REVIEW_PASSED}**\n` + body.slice(end);
}

function replaceLatestResult(body: string, update: string, legacyReports: string[]): string {
  const start = body.indexOf(RESULT_START);
  const end = start < 0 ? -1 : body.indexOf(RESULT_END, start);
  if (end >= 0) return body.slice(0, start) + update + body.slice(end + RESULT_END.length + (body.startsWith("\n\n", end + RESULT_END.length) ? 2 : 0));
  // Recover an unmarked block only when its complete persisted report matches.
  const legacy = /## Latest pipeline result\n\nHead: `[0-9a-f]{40}`\n\n\*\*Last fix was not re-reviewed: review budget spent\.\*\*\n\nFix stage report \(supersedes earlier head, checks and review-status statements\):\n\n/.exec(body);
  if (legacy) {
    for (const report of legacyReports) {
      const prefix = legacy[0] + report + "\n\n---\n\n";
      if (body.startsWith(prefix, legacy.index)) return body.slice(0, legacy.index) + update + body.slice(legacy.index + prefix.length);
    }
  }
  return update + body;
}

export function stagePullRequestProducer(pipeline: Pipeline, attempt: PipelineStageAttempt): PipelineStageAttempt {
  return isFinalBudgetFix(attempt) || attempt.effectiveRole.access !== "read-only" ? attempt : pipeline.runs.flatMap(run => run.attempts)
    .filter(a => !a.historical && a.effectiveRole.access !== "read-only" && (a.report?.summary || a.output))
    .sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? ""))[0] ?? attempt;
}

function refused(part: PullRequestTextRefusal["part"], check: string, kind: string, line?: number): Extract<StagePullRequestResult, { ok: false }> {
  return { ok: false, privacy: { part, check, kind, ...(line ? { line } : {}) },
    error: `pull request publication privacy gate refused ${part} [redacted]: ${check} (${kind})`
      + (line ? `; decoded line ${line}` : "")
      + (part.includes("title") ? "; the seat must correct the pipeline publication title" : "") };
}

/** No detector output or matched value is copied into a refusal. */
export async function inspectPullRequestText(part: PullRequestTextRefusal["part"], text: string): Promise<StagePullRequestResult> {
  if (!text.trim() || (part !== "title/body" && text.length > (part === "title" ? 120 : 60 * 1024))) return refused(part, "size", "size");
  const decoded = canonicalSensitiveText(text, true);
  if (decoded.error) return refused(part, "canonicalSensitiveText", "decode");
  const view = decoded.text.normalize("NFKC");
  const lines = new Map<string, number>();
  const lineAt = (offset: number) => view.slice(0, offset).split("\n").length;
  const classes = staticSensitiveClasses(view, (kind, start, end) => {
    const contentStart = start + (view.slice(start, end).match(/^\s*/)?.[0].length ?? 0);
    if (!lines.has(kind)) lines.set(kind, lineAt(contentStart));
  });
  if (classes.size) {
    const kind = [...classes].sort()[0];
    return refused(part, "staticSensitiveClasses", kind === "home_path" ? "absolute-path" : kind.replaceAll("_", "-"), lines.get(kind));
  }
  const mailbox = mailboxPattern(true).exec(view);
  if (mailbox) return refused(part, "mailboxPattern", "email", lineAt(mailbox.index));
  if (await pipelinePublicationTextSafe(text) === null) return refused(part, "pipelinePublicationTextSafe", "known-value");
  return { ok: true };
}

// Parse only the gate's fixed class vocabulary, never arbitrary stdout/stderr.
const repositoryClasses = ["configuration_error", "credential", "email_address", "home_path", "inspection_error",
  "known_value", "media_live_source", "private_network", "provenance_invalid", "provenance_missing",
  "resource_identifier", "tool_unavailable", "transcript_content", "unsafe_path"];
const repositoryClassNames: Record<string, string> = { home_path: "absolute-path", email_address: "email", known_value: "known-value" };
function repositoryRefusal(part: "title" | "body", output: string): Extract<StagePullRequestResult, { ok: false }> {
  const kinds = repositoryClasses.filter(kind => new RegExp(`^${kind}: [1-9][0-9]*$`, "m").test(output))
    .map(kind => repositoryClassNames[kind] ?? kind.replaceAll("_", "-"));
  const content = kinds.filter(kind => !["configuration-error", "inspection-error", "tool-unavailable"].includes(kind));
  // A reported content finding stays decisive even beside an inspection error.
  return content.length ? refused(part, "repository publication privacy gate", content.join(", "))
    : { ok: false, inspection: true, error: `pull request publication privacy gate inspection-error for ${part}` };
}

const INSPECTION_BUDGET_MS = 60_000;
async function available(file: string): Promise<string> {
  return fs.access(file, fs.constants.R_OK).then(() => "available").catch(error =>
    (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable");
}

/** Inspect the complete diagnostic with the publication rules before retaining
 * a bounded tail. Unsafe diagnostics retain only the fixed refusal class. */
async function diagnosticTail(stderr: string): Promise<string> {
  if (!stderr.trim()) return "no stderr";
  const safe = await inspectPullRequestText("title/body", stderr);
  if (!safe.ok) return `[redacted: ${safe.privacy?.kind ?? "inspection-error"}]`;
  const tail = stderr.trim().slice(-1_000);
  const retained = await inspectPullRequestText("title/body", tail);
  return retained.ok ? tail : `[redacted: ${retained.privacy?.kind ?? "inspection-error"}]`;
}

async function inspectRepositoryText(part: "title" | "body", file: string, gate: string, titleFile: string,
  bodyFile: string, pipeline: Pipeline, exec: ExecPort, timing: HeadRetryTiming): Promise<StagePullRequestResult> {
  const fingerprints = path.join(pipeline.worktreeDir, "scripts", "privacy-known-value-fingerprints.json");
  const inputs = Object.fromEntries(await Promise.all(Object.entries({ gate, fingerprints, title: titleFile,
    body: bodyFile, worktree: pipeline.worktreeDir }).map(async ([name, input]) => [name, await available(input)])));
  const started = timing.now();
  let checked: ExecResult;
  let spawn = "none";
  try {
    checked = await exec("bun", [gate, "--require-known-values", "--paths", file], pipeline.worktreeDir,
      { LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE: fingerprints }, { timeoutMs: INSPECTION_BUDGET_MS });
  } catch (error) {
    const failure = error as { code?: unknown; signal?: unknown; stdout?: unknown; stderr?: unknown } | null;
    const code = failure?.code;
    spawn = typeof code === "string" && ["ENOENT", "EACCES", "EAGAIN", "ETIMEDOUT"].includes(code) ? code : "exception";
    checked = { code: typeof code === "number" && Number.isSafeInteger(code) ? code : null,
      stdout: typeof failure?.stdout === "string" ? failure.stdout : Buffer.isBuffer(failure?.stdout) ? failure.stdout.toString() : "",
      signal: typeof failure?.signal === "string" && /^SIG[A-Z0-9]+$/.test(failure.signal) ? failure.signal as NodeJS.Signals : null,
      stderr: [error instanceof Error ? error.message : "subprocess threw", typeof failure?.stderr === "string" ? failure.stderr : ""].join("\n") };
  }
  const missingInput = Object.values(inputs).some(value => value !== "available");
  // Findings already emitted remain decisive even if another input or the
  // process fails before inspection finishes.
  const result = repositoryRefusal(part, checked.stdout);
  if (result.inspection && checked.code === 0 && spawn === "none" && !checked.signal && !missingInput) return { ok: true };
  const elapsedMs = Math.max(0, Math.round(timing.now() - started));
  const cause = missingInput ? "missing-input"
    : spawn === "ETIMEDOUT" || /^command timed out after [0-9]+ms/.test(checked.stderr) ? "timeout"
    : checked.signal ? "signal" : checked.code === null || spawn !== "none" ? "spawn" : "exit";
  return { ...result, error: `${result.error}; gate diagnostic ${JSON.stringify({ cause, exit: checked.code,
    signal: /^SIG[A-Z0-9]+$/.test(checked.signal ?? "") ? checked.signal : null, spawn,
    elapsedMs, budgetMs: INSPECTION_BUDGET_MS, inputs, stderrTail: await diagnosticTail(checked.stderr) })}` };
}

const HEAD_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 14_000];
const HEAD_RETRY_BUDGET_MS = 30_000;
type HeadRetryTiming = { now(): number; sleep(ms: number): Promise<void> };
export type StagePullRequestRecovery = { allowTerminalRefresh?: boolean; observedFrameHead?: string; authorize?: () => boolean };

/** Called under the settlement's lane lock and cancellation fence, outside
 * the state mutation lease. Discovery recovers a create whose reply was lost. */
export async function ensureStagePullRequest(pipeline: Pipeline, attempt: PipelineStageAttempt, exec: ExecPort, acceptedHead = pipeline.lastPassedCommit,
  timing: HeadRetryTiming = { now: () => performance.now(), sleep }, recovery: StagePullRequestRecovery = {}): Promise<StagePullRequestResult> {
  const delivery = pipeline.delivery;
  const pendingRefresh = delivery && delivery.pendingPullRequestRefresh?.epoch === delivery.epoch
    && delivery.pendingPullRequestRefresh.sha === acceptedHead ? delivery.pendingPullRequestRefresh : undefined;
  const observed = recovery.observedFrameHead;
  const terminalRefresh = recovery.allowTerminalRefresh === true && Boolean(pendingRefresh || observed)
    && (pipeline.state === "completed" || pipeline.state === "needs_decision");
  const releasedCompletedRefresh = terminalRefresh && pipeline.state === "completed"
    && !delivery?.active && delivery?.publish === "disabled";
  if (!delivery || (delivery.publish !== "enabled" && !releasedCompletedRefresh)
    || (!delivery.active && !releasedCompletedRefresh) || delivery.disposition !== "owner"
    || delivery.ownerId !== pipeline.id || (acceptedHead === pipeline.baseRef && delivery.target.pr === undefined)) return { ok: true };
  /* A fork PR lives in the upstream `prRepository`, and its head in the fork
     the delivery remote pushes to. */
  const pushName = githubRepositoryOfRemote(delivery.target.remote);
  const prName = deliveryPullRequestRepository(delivery.target);
  if (!pushName && (pipeline.stages.some(stage => stage.effectiveRole.roleId === "visual-critic")
    || pipeline.runs.some(run => run.attempts.some(a => a.verdict?.frames)))) return { ok: true };
  if (!prName || !pushName) return { ok: false, error: "the delivery remote has no supported pull request service" };
  // Preview admits recorded repository renames; settlement uses the same view.
  const canonical = canonicalRepository();
  const pushRepository = canonical(pushName).toLowerCase();
  const repository = canonical(prName).toLowerCase();
  const crossRepository = repository !== pushRepository;
  if (crossRepository && delivery.target.pr === undefined) return { ok: false, error: "a fork delivery names no pull request; the lane cannot open one in the fork" };
  const branch = delivery.target.branch.replace(/^refs\/heads\//, "");
  const { recheck, visualCandidate } = publicationReview(pipeline, acceptedHead);
  const budgetRefresh = !observed && pendingRefresh?.kind !== "review-pass"
    && (isFinalBudgetFix(attempt) || Boolean(recheck) || Boolean(pendingRefresh));
  const reviewRefresh = !observed && (pendingRefresh?.kind === "review-pass" || (!budgetRefresh && passedReviewOfHead(pipeline, attempt, acceptedHead)));
  let visual: ReturnType<typeof finalVisualPass>;
  // Deferred result edits own only the result block. The independent
  // screenshot poll handles head changes against its own receipt.
  if (observed || (visualCandidate && !terminalRefresh)) {
    try { visual = finalVisualPass(pipeline, attempt); }
    catch { return { ok: false, error: FIX_FIXTURES }; }
  }
  if (observed && (!visual || !pipeline.pullRequestFrames || !recovery.authorize
    || delivery.target.pr !== pipeline.pullRequestFrames.number || !/^[a-f0-9]{40}$/.test(observed))) return { ok: false, error: "No verified screenshot delivery" };
  const refresh = budgetRefresh || reviewRefresh || !!visual;
  // Summary/output are internal reports. Deferred refreshes also derive the
  // public result from the durable producer, including records from old controllers.
  const publicResult = (producer = stagePullRequestProducer(pipeline, attempt)) =>
    recheck ? recheckResult(recheck) : producer.report?.result?.trim() || "Fix stage passed.";
  // Only this attempt's accepted publication can explain a temporarily stale
  // PR head. Other settlements skip backoff and need fresh Git proof below.
  const operation = delivery.operation;
  const justPublished = pipeline.publishedCommit === acceptedHead && operation?.sha === acceptedHead
    && operation.epoch === delivery.epoch && operation.state === "settled" && operation.passedStage === true
    && operation.requestKey === `pass:${pipeline.cursor?.stageId}:${attempt.n}`
    && operation.result?.ok === true && operation.result.remote === "published";
  type Found = { ok: true; number: number | null; body?: string; title?: string; gitEvidence?: true }
    | (Extract<StagePullRequestResult, { ok: false }> & { retryHead?: true; staleHead?: string; number?: number; unavailable?: true });
  // Publication and review capture use Git. This proof never authorizes a
  // forge merge, which still requires its head to equal the reviewed commit.
  const proofTarget = { remote: delivery.target.remote, branch: delivery.target.branch, pr: delivery.target.pr,
    epoch: delivery.epoch, operation: delivery.operation?.id, repository: delivery.target.repository,
    prRepository: delivery.target.prRepository, baseBranch: pipeline.baseBranch, worktreeDir: pipeline.worktreeDir,
    lastPassedCommit: pipeline.lastPassedCommit };
  const ownsPublication = () => pipeline.delivery === delivery && (delivery.active || releasedCompletedRefresh)
    && (delivery.publish === "enabled" || releasedCompletedRefresh)
    && delivery.disposition === "owner" && delivery.ownerId === pipeline.id && delivery.epoch === proofTarget.epoch
    && delivery.operation?.id === proofTarget.operation && delivery.target.remote === proofTarget.remote
    && delivery.target.branch === proofTarget.branch && delivery.target.pr === proofTarget.pr
    && delivery.target.repository === proofTarget.repository && delivery.target.prRepository === proofTarget.prRepository
    && pipeline.baseBranch === proofTarget.baseBranch && pipeline.worktreeDir === proofTarget.worktreeDir
    && pipeline.lastPassedCommit === proofTarget.lastPassedCommit
    && pipeline.publishedCommit === acceptedHead && !!settledPublicationForHead(pipeline, acceptedHead)
    && (recovery.authorize?.() ?? true);
  const gitProvesPublication = async (staleHead?: string, staleHeadIsAncestor = false): Promise<boolean> => {
    if (!ownsPublication()
      || !/^[0-9a-f]{40}$/.test(acceptedHead)
      || (staleHead !== undefined && !/^[0-9a-f]{40}$/.test(staleHead))) return false;
    try {
      if (staleHead !== undefined && !staleHeadIsAncestor) {
        const ancestor = await exec("git", ["merge-base", "--is-ancestor", staleHead, acceptedHead],
          pipeline.worktreeDir, undefined, { timeoutMs: 5_000 });
        if (ancestor.code !== 0 || !ownsPublication()) return false;
      }
      // Read last: neither a cached receipt nor a tracking ref proves where
      // the delivery branch is after the forge reads and ancestry await.
      const remote = await exec("git", ["ls-remote", "--heads", delivery.target.remote, delivery.target.branch],
        pipeline.worktreeDir, undefined, { timeoutMs: 5_000 });
      return ownsPublication() && remote.code === 0 && remote.stdout.trim() === `${acceptedHead}\trefs/heads/${branch}`;
    } catch { return false; }
  };
  const readOnce = async (timeoutMs: number): Promise<Found> => {
    const linked = delivery.target.pr;
    const fields = "number,headRefName,baseRefName,state,headRefOid,isCrossRepository"
      + (crossRepository ? ",headRepository,headRepositoryOwner" : "") + (refresh ? ",body,title" : "");
    const args = linked !== undefined
      ? ["pr", "view", String(linked), "--repo", repository, "--json", fields]
      : ["pr", "list", "--repo", repository, "--head", branch,
        "--state", "open", "--limit", "2", "--json", fields];
    let rows: unknown;
    try {
      const read = await exec("gh", args, pipeline.worktreeDir, undefined, { timeoutMs });
      if (read.code !== 0) return { ok: false, unavailable: true, error: "the delivery pull request lookup failed" };
      rows = linked !== undefined ? [JSON.parse(read.stdout)] : JSON.parse(read.stdout);
    } catch { return { ok: false, unavailable: true, error: refresh
      ? "the delivery pull request body refresh could not be verified; the stage cannot pass without it"
      : "the delivery pull request could not be verified; the stage cannot pass without it" }; }
    if (!Array.isArray(rows) || rows.length > 1) return { ok: false, error: "the delivery pull request is ambiguous" };
    if (!rows.length) return { ok: true, number: null };
    const pr = rows[0];
    // Check the head before the base so an earlier PR with the wrong
    // destination remains a visible refusal.
    const mismatches = [
      !Number.isSafeInteger(pr?.number) || pr.number < 1 || (linked !== undefined && pr.number !== linked) ? "number" : null,
      pr?.state !== "OPEN" ? `state (expected OPEN, received ${["CLOSED", "MERGED"].includes(pr?.state) ? pr.state : "unknown"})` : null,
      pr?.headRefName !== branch ? "headRefName" : null,
      pr?.headRefOid !== (observed ?? acceptedHead) ? "headRefOid" : null,
      pr?.isCrossRepository !== crossRepository ? `isCrossRepository (expected ${crossRepository ? "the fork" : "same repository"})` : null,
      crossRepository && canonical(`${pr?.headRepositoryOwner?.login}/${pr?.headRepository?.name}`.toLowerCase()).toLowerCase() !== pushRepository
        ? "headRepository (expected the delivery remote's repository)" : null,
      pr?.baseRefName !== pipeline.baseBranch
        ? "baseRefName (expected the lane's baseBranch; correct the PR base before retrying)" : null,
    ].filter(Boolean);
    if (mismatches.length) return { ok: false, number: Number.isSafeInteger(pr?.number) ? pr.number : linked,
      error: `the delivery pull request differs in ${mismatches.join(", ")}`,
      ...(mismatches.length === 1 && mismatches[0] === "headRefOid" ? { retryHead: true, staleHead: pr.headRefOid, number: pr.number } : {}) };
    return { ok: true, number: pr.number,
      body: typeof pr.body === "string" ? pr.body : undefined, title: typeof pr.title === "string" ? pr.title : undefined };
  };
  const find = async (): Promise<Found> => {
    let found = await readOnce(30_000);
    if (observed || found.ok || !found.retryHead || !justPublished) return found;
    // A stale PR head can remain unchanged across every retry. If the exact
    // published branch and its ancestry already prove the delivery, hand the
    // result to the Git-evidence path without spending the retry budget.
    if (!visual && found.staleHead) {
      const proven = await gitProvesPublication(found.staleHead);
      if (proven || !ownsPublication()) return found;
    }
    // The retry deadline covers both asynchronous sleeps and every gh read.
    // The settlement executor revalidates its cancellation/ownership fence
    // before each read; the controller's mutation lease is never held here.
    return withViewerOperation("pipelines.controller-job", () => performanceSpans.wait("pipeline.pull-request", async () => {
      const deadline = timing.now() + HEAD_RETRY_BUDGET_MS;
      for (const delay of HEAD_RETRY_DELAYS_MS) {
        if (deadline - timing.now() <= delay) break;
        await timing.sleep(delay);
        const remaining = deadline - timing.now();
        if (remaining <= 0) break;
        const previous = found;
        found = await readOnce(remaining);
        if (!found.ok && found.unavailable && !previous.ok && previous.retryHead)
          return { ...found, retryHead: true, staleHead: previous.staleHead, number: previous.number };
        if (found.ok || !found.retryHead) return found;
      }
      return found;
    }));
  };
  const findWithGitEvidence = async (verifiedNumber?: number): Promise<Found> => {
    const found = await find();
    // Git cannot prove the screenshots or their head label reached the PR.
    if (observed || visual || found.ok) return found;
    if (!ownsPublication()) return found;
    let staleHeadIsAncestor = false;
    const refusalMatches = () => {
      const refusal = delivery.pullRequestRefusal;
      return refusal?.epoch === delivery.epoch && refusal.sha === acceptedHead;
    };
    if (found.unavailable && refusalMatches()) {
      const refusal = delivery.pullRequestRefusal!;
      return { ...found, error: refusal.reason };
    }
    const onlyStaleHead = found.retryHead && found.error === "the delivery pull request differs in headRefOid"
      && typeof found.staleHead === "string" && /^[0-9a-f]{40}$/.test(found.staleHead);
    if (!found.unavailable && !onlyStaleHead) {
      delivery.pullRequestRefusal = { epoch: delivery.epoch, sha: acceptedHead,
        number: found.number ?? delivery.target.pr ?? null, head: null, reason: found.error };
      return found;
    }
    if (found.retryHead && found.staleHead && /^[0-9a-f]{40}$/.test(found.staleHead)) {
      let ancestor = false;
      try {
        const checked = await exec("git", ["merge-base", "--is-ancestor", found.staleHead, acceptedHead],
          pipeline.worktreeDir, undefined, { timeoutMs: 5_000 });
        ancestor = checked.code === 0 && ownsPublication();
      } catch { /* an unavailable ancestry check cannot erase a recorded refusal */ }
      staleHeadIsAncestor = ancestor;
      if (!ancestor) delivery.pullRequestRefusal = { epoch: delivery.epoch, sha: acceptedHead,
        number: found.number ?? delivery.target.pr ?? null, head: found.staleHead, reason: found.error };
    }
    const provesPublication = (found.retryHead || found.unavailable)
      && (!found.retryHead || staleHeadIsAncestor)
      ? await gitProvesPublication(found.retryHead ? found.staleHead : undefined, staleHeadIsAncestor)
      : false;
    if (provesPublication && refusalMatches() && found.retryHead && staleHeadIsAncestor
      && delivery.pullRequestRefusal?.number === found.number) {
      // A prior identity refusal no longer describes this PR after the fresh
      // read proves its identity, and exact Git evidence proves its stale head
      // is an ancestor of the published branch. Keep the refusal on unknown,
      // foreign and divergent reads.
      delete delivery.pullRequestRefusal;
    }
    if (provesPublication && (found.retryHead || found.unavailable) && !refusalMatches()) {
      // No forge writes on this path. Retain the linked PR (or the validated
      // discovery), and re-read the forge on the next settlement. The attempt
      // keeps the advisory across storage/restart without changing its verdict.
      const number = found.number ?? verifiedNumber ?? delivery.target.pr ?? null;
      if (refresh && number !== null) {
        const summary = reviewRefresh ? REVIEW_PASSED : publicResult();
        if (summary.length > 60 * 1024) return refused("body", "size", "size");
        delivery.pendingPullRequestRefresh = { epoch: delivery.epoch, sha: acceptedHead, number,
          summary, ...(reviewRefresh ? { kind: "review-pass" } : {}) };
      }
      attempt.error = found.retryHead
        ? "publication verified by Git; the pull request head is an older ancestor; forge confirmation deferred"
        : "publication verified by Git; the pull request service is unavailable; forge confirmation deferred";
      return { ok: true, number, gitEvidence: true };
    }
    return found;
  };
  try {
    const found = await findWithGitEvidence();
    if (!found.ok) return { ok: false, error: found.error, ...(found.privacy ? { privacy: found.privacy } : {}) };
    if (found.gitEvidence) {
      if (found.number !== null) delivery.target.pr = found.number;
      else if (!budgetRefresh && pipeline.cursor?.stageId && attempt.n > 0) {
        const pending = delivery.pendingFirstPullRequest;
        delivery.pendingFirstPullRequest = pending?.epoch === delivery.epoch && pending.sha === acceptedHead
          ? pending
          : { epoch: delivery.epoch, sha: acceptedHead, stageId: pipeline.cursor.stageId, attempt: attempt.n };
      }
      delete attempt.pullRequestInspection;
      return { ok: true };
    }
    if (found.ok && delivery.pullRequestRefusal?.epoch === delivery.epoch
      && delivery.pullRequestRefusal.sha === acceptedHead) {
      delete delivery.pullRequestRefusal;
    }
    if (attempt.error?.startsWith("publication verified by Git;")) attempt.error = null;
    let number = found.number;
    if (number !== null && attempt.pullRequestInspection) attempt.error = attempt.pullRequestInspection.detail;
    const incomplete = refresh && number !== null && (found.body === undefined || found.title === undefined);
    if ((visual || pendingRefresh) && incomplete) return { ok: false, error: "the deferred pull request body refresh needs a complete PR body and title read" };
    if (observed && (number === null || !ownsScreenshotSection(found.body!, pipeline.pullRequestFrames!))) return { ok: true };
    const reviewBody = reviewRefresh && found.body !== undefined ? replaceStaleReviewResult(found.body, acceptedHead) : undefined;
    const writeRefresh = budgetRefresh || reviewBody !== undefined || (!!visual && number !== null);
    if (number === null || writeRefresh) {
      const producer = stagePullRequestProducer(pipeline, attempt);
      const rawSummary = producer.report?.summary?.trim() || producer.output?.trim() || "";
      const rawResult = publicResult(producer);
      const summary = reviewBody !== undefined ? REVIEW_PASSED : budgetRefresh || producer.activatedBy?.edge === "fail" ? rawResult : rawSummary;
      const result = publicationSummary(rawResult);
      const update = `${RESULT_START}\n## Latest pipeline result\n\nHead: \`${acceptedHead}\`\n\n`
        + (recheck ? result : `**Last fix was not re-reviewed: review budget spent.**\n\nFix result: ${result}`)
        + `\n${RESULT_END}\n\n`;
      // Preserve the producer's description and attribution footer byte for
      // byte. Comparing the whole body also recovers a lost edit acknowledgement.
      const legacyReports = pipeline.runs.flatMap(run => run.attempts).filter(isFinalBudgetFix)
        .map(a => a.report?.summary?.trim() || a.output?.trim() || "");
      if (pendingRefresh) legacyReports.push(pendingRefresh.summary);
      // Older publication code could normalize the report before writing it.
      const initialBody = reviewBody ?? (budgetRefresh ? replaceLatestResult(found.body ?? "", update,
        legacyReports.flatMap(report => [report, publicationSummary(report)])) : number !== null && visual ? found.body! : publicationSummary(summary));
      if (visual) await fs.mkdir(pipelineArtifactsDir(pipeline.id), { recursive: true, mode: 0o700 });
      const directory = await fs.mkdtemp(path.join(pipelineArtifactsDir(pipeline.id), "pull-request-"));
      try {
        let body = initialBody;
        let prepared: Awaited<ReturnType<typeof prepareFrames>> | undefined;
        if (visual && number !== null) {
          try {
            prepared = await prepareFrames(pipeline, visual, pushRepository, repository, number, directory, exec, ownsPublication);
            if (observed && prepared.receipt !== pipeline.pullRequestFrames) return { ok: false, error: "The screenshot set changed" };
            body = screenshotBody(body, visual.frames, prepared.receipt, observed ?? acceptedHead);
          } catch { return { ok: false, error: "Could not prepare the verified screenshot set. Check the evidence, markers and delivery. " + FIX_FIXTURES }; }
        }
        const alreadyUpdated = writeRefresh && number !== null && found.body === body;
        const title = found.title ?? publicationTitle(pipeline.task, summary, pipeline.prTitle);
        const hints = [...publicationLanguageHints("title", title), ...publicationLanguageHints("body", body),
          ...publicationLanguageHints("body", rawSummary), ...publicationLanguageHints("body", summary)];
        if (hints.length) attempt.publicationLanguageHints = { at: attempt.publicationLanguageHints?.at ?? new Date().toISOString(),
          hints: [...new Map(hints.map(hint => [`${hint.part}:${hint.line}`, hint])).values()] };
        for (const [part, value] of [["title", title], ["body", body]] as const) {
          const inspected = await inspectPullRequestText(part, value);
          if (!inspected.ok) return inspected;
        }
        // Keep every original combined check: a match can span both parts.
        const combined = await inspectPullRequestText("title/body", `${title}\n${body}`);
        if (!combined.ok) return combined;
        const bodyFile = path.join(directory, "body.md");
        const titleFile = path.join(directory, "title.txt");
        await fs.writeFile(bodyFile, body, { mode: 0o600 });
        await fs.writeFile(titleFile, title, { mode: 0o600 });
        const gate = path.join(pipeline.worktreeDir, "scripts", "privacy-publication-gate.ts");
        const hasGate = await fs.access(gate).then(() => true).catch(error => {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
          throw error;
        });
        let inspection: Extract<StagePullRequestResult, { ok: false }> | undefined;
        if (hasGate) {
          for (const [part, file] of [["title", titleFile], ["body", bodyFile]] as const) {
            const checked = await inspectRepositoryText(part, file, gate, titleFile, bodyFile, pipeline, exec, timing);
            if (!checked.ok) {
              if (!checked.inspection) return checked;
              inspection ??= checked;
            }
          }
        }
        if (inspection && visual) return inspection;
        if (inspection) {
          // Check both parts before falling back: an inspection failure in
          // one part cannot conceal a content finding in the other.
          const existing = await find();
          if (!existing.ok || existing.number === null) return inspection;
          // The lookup can return text changed since the inspected snapshot.
          // Check every available part and matches spanning their boundary
          // before adopting it on an infrastructure-only failure.
          for (const [part, file] of [["title", titleFile], ["body", bodyFile]] as const) {
            const value = existing[part];
            if (typeof value === "string") await fs.writeFile(file, value, { mode: 0o600 });
            else await fs.rm(file, { force: true });
          }
          for (const part of ["title", "body"] as const) {
            const value = existing[part];
            if (!value?.trim()) continue;
            const checked = await inspectPullRequestText(part, value);
            if (!checked.ok) return checked;
            const file = part === "title" ? titleFile : bodyFile;
            const repository = await inspectRepositoryText(part, file, gate, titleFile, bodyFile, pipeline, exec, timing);
            if (!repository.ok && !repository.inspection) return repository;
          }
          const text = [existing.title, existing.body].filter(value => typeof value === "string").join("\n");
          if (text.trim()) {
            const checked = await inspectPullRequestText("title/body", text);
            if (!checked.ok) return checked;
          }
          delivery.target.pr = existing.number;
          attempt.error = inspection.error;
          delete attempt.pullRequestInspection;
          return { ok: true };
        }
        if (prepared) {
          const unchanged = async () => {
            // A changed head invalidates this snapshot immediately. Do not
            // restart the publication retry clock for a screenshot fence.
            const row = await readOnce(30_000);
            return row.ok && row.number === number && row.body === found.body && row.title === title && ownsPublication();
          };
          if (!await unchanged()) return { ok: false, error: "The PR changed during screenshot inspection" };
          try { await prepared.publish(); }
          catch { return { ok: false, error: "The screenshot ref could not be verified. Check ownership and retry publication." }; }
          if (!alreadyUpdated && !await unchanged()) return { ok: false, error: "The PR changed during screenshot publication" };
        }
        if ((incomplete && !pendingRefresh) || alreadyUpdated) {
          delivery.target.pr = number!;
          if (incomplete) attempt.error = `pull request publication privacy gate inspection-error: existing PR inputs ${JSON.stringify({
            body: typeof found.body === "string" ? "available" : "missing", title: typeof found.title === "string" ? "available" : "missing" })}`;
          delete attempt.pullRequestInspection;
          if (alreadyUpdated) {
            if (prepared) prepared.receipt.displayedHead = observed ?? acceptedHead;
            delete delivery.pendingPullRequestRefresh;
          }
          return { ok: true };
        }
        const creating = number === null;
        if (!ownsPublication()) return { ok: false, error: "the delivery pull request refresh lost its publication owner" };
        const written = await exec("gh", creating
          ? ["pr", "create", "--repo", repository, "--title", title, "--body-file", bodyFile,
            "--base", pipeline.baseBranch, "--head", branch, "--draft"]
          : ["api", "-X", "PATCH", `repos/${repository}/pulls/${number}`, "-F", `body=@${bodyFile}`],
        pipeline.worktreeDir, engineForgeWriteEnv(), { timeoutMs: 60_000 });
        // A timeout/status is no proof of whether a write landed. Read the
        // branch and, for a refresh, the body before accepting or retrying.
        const recovered = await findWithGitEvidence(reviewBody !== undefined ? number ?? undefined : undefined);
        if (!recovered.ok) return { ok: false, error: recovered.error };
        if (recovered.gitEvidence && (!writeRefresh || reviewRefresh)) {
          if (recovered.number !== null) delivery.target.pr = recovered.number;
          else if (pipeline.cursor?.stageId && attempt.n > 0) {
            const pending = delivery.pendingFirstPullRequest;
            delivery.pendingFirstPullRequest = pending?.epoch === delivery.epoch && pending.sha === acceptedHead
              ? pending
              : { epoch: delivery.epoch, sha: acceptedHead, stageId: pipeline.cursor.stageId, attempt: attempt.n };
          }
          delete attempt.pullRequestInspection;
          return { ok: true };
        }
        number = recovered.number;
        if (number === null) return { ok: false, error: written.code === 0
          ? "the forge answered without a linked delivery pull request" : "the delivery pull request could not be opened" };
        // A new PR gets its number from the verified read. Re-enter once
        // with that exact link so the side ref and body use the same path.
        if (creating && visual) {
          if (!ownsPublication()) return { ok: false, error: "Screenshot publication lost its owner" };
          delivery.target.pr = number;
          return await ensureStagePullRequest(pipeline, attempt, exec, acceptedHead, timing, recovery);
        }
        if (prepared && !ownsPublication()) return { ok: false, error: "Screenshot publication lost its owner" };
        if (writeRefresh && recovered.body !== body)
          return { ok: false, error: "the delivery pull request body refresh could not be verified; the stage cannot pass without it" };
        if (prepared) prepared.receipt.displayedHead = observed ?? acceptedHead;
      } finally { await fs.rm(directory, { recursive: true, force: true }); }
    }
    delivery.target.pr = number;
    delete delivery.pendingFirstPullRequest;
    if (refresh) delete delivery.pendingPullRequestRefresh;
    delete attempt.pullRequestInspection;
    return { ok: true };
  } catch { return { ok: false, error: refresh
    ? "the delivery pull request body refresh could not be verified; the stage cannot pass without it"
    : "the delivery pull request could not be verified; the stage cannot pass without it" }; }
}

/** Delivery release and worktree removal can precede a manual merge. Poll a
 * bounded batch independently of merge policy, including closed lanes. */
export async function sweepPullRequestFrames(rows: readonly Pipeline[],
  ports: Pick<import("@/lib/forge/autoMerge").AutoMergePorts, "exec" | "run" | "loadPipelines" | "mutate" | "log">, now: number) {
  const exec = ports.exec;
  if (!exec) return;
  const due = rows.filter(row => row.pullRequestFrames && Date.parse(row.pullRequestFrames.nextCheckAt ?? row.createdAt) <= now)
    .sort((a, b) => (a.pullRequestFrames!.nextCheckAt ?? "").localeCompare(b.pullRequestFrames!.nextCheckAt ?? "")).slice(0, 4);
  for (const row of due) {
    const receipt = row.pullRequestFrames!;
    let editingBody = false;
    const matches = (live?: Pipeline) => live?.pullRequestFrames?.commit === receipt.commit
      && live.pullRequestFrames.displayedHead === receipt.displayedHead && live.delivery?.epoch === row.delivery?.epoch
      && live.state === row.state && live.lastPassedCommit === row.lastPassedCommit
      && (!editingBody || !live.delivery?.pendingPullRequestRefresh)
      && live.delivery?.ownerId === row.delivery?.ownerId && live.delivery?.active === row.delivery?.active
      && live.delivery?.target.remote === row.delivery?.target.remote && live.delivery?.target.pr === row.delivery?.target.pr
      && live.pullRequestFrames.number === receipt.number && live.pullRequestFrames.prRepository === receipt.prRepository
      && live.pullRequestFrames.repository === receipt.repository && live.pullRequestFrames.nextCheckAt === receipt.nextCheckAt;
    const authorize = () => matches(ports.loadPipelines === loadPipelinesForList
      ? findPipelineRecord(row.id) ?? undefined : ports.loadPipelines().find(p => p.id === row.id));
    let removed = false;
    let displayedHead = receipt.displayedHead;
    try {
      const view = JSON.parse(await ports.run(["pr", "view", String(receipt.number), "--repo", receipt.prRepository,
        "--json", "number,state,headRefOid"]));
      if (!authorize()) continue;
      if (view.number !== receipt.number || !["CLOSED", "MERGED", "OPEN"].includes(view.state)) throw new Error();
      if (view.state === "CLOSED" || view.state === "MERGED") {
        await removeFrameRef(row, receipt, exec, authorize);
        removed = true;
      } else if (view.state === "OPEN" && view.headRefOid !== displayedHead && /^[a-f0-9]{40}$/.test(view.headRefOid)
        && !row.delivery?.pendingPullRequestRefresh && (row.state === "completed" || row.state === "needs_decision")) {
        editingBody = true;
        if (!authorize()) continue;
        const working = structuredClone(row);
        if (!await fs.stat(working.worktreeDir).then(stat => stat.isDirectory(), () => false)) working.worktreeDir = row.repoDir;
        const attempt = working.runs.flatMap(run => run.attempts).find(a => a.verdict?.frames);
        if (attempt) {
          const result = await ensureStagePullRequest(working, attempt, exec, row.lastPassedCommit, undefined,
            { allowTerminalRefresh: true, observedFrameHead: view.headRefOid, authorize });
          if (!result.ok) throw new Error();
          displayedHead = working.pullRequestFrames?.displayedHead;
        }
      }
    } catch { ports.log?.("[auto merge] screenshot refresh or cleanup could not be verified"); }
    await ports.mutate(row.id, live => {
      if (!matches(live)) return false;
      if (removed) delete live.pullRequestFrames;
      else live.pullRequestFrames = { ...receipt, displayedHead, nextCheckAt: new Date(now + 60_000).toISOString() };
      return true;
    });
  }
}
