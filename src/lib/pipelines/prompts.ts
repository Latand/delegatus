import { PUBLICATION_LANGUAGE } from "@/lib/forge/publicationLanguage";
import { shortId } from "@/lib/shortIds";
import { DELEGATUS_MECHANICS, OPERATOR_CORRECTION_RULE } from "@/lib/roles/defaults";
import { memoryKillText, type AgentMemoryKill } from "@/lib/runtime/agentMemoryState";
import type { EffectivePipelineRole, Pipeline, PipelineDecisionAnswer, PipelineEdgeActivation, PipelineStage, PipelineStageAttempt } from "./types";
import { pipelineStageSandbox } from "./stageSandbox";
import { isReleasePublishStage } from "./releaseTagPolicy";
import { MAX_STAGE_REPORT_SUMMARY_CHARS } from "./limits";

export function isMergerBatchStage(stage: PipelineStage, role: EffectivePipelineRole = stage.effectiveRole): boolean {
  return stage.kind === "run" && stage.role?.roleId === "merger" && role.roleId === "merger"
    && role.access === "read-write";
}

const RELAY_PLACEHOLDER = "{{prev.output}}";

export function acceptedSkipInputHead(pipeline: Pipeline, activation: PipelineEdgeActivation | null | undefined): string | undefined {
  if (activation?.edge !== "pass") return undefined;
  const acceptedSha = pipeline.runs.find(run => run.stageId === activation.stageId)?.attempts
    .find(attempt => !attempt.historical && attempt.n === activation.attempt)?.acceptedSkipSha;
  if (!acceptedSha) return undefined;
  const successor = pipeline.cursor && pipeline.runs.find(run => run.stageId === pipeline.cursor!.stageId);
  if (!successor) return acceptedSha;
  const activationAttempts = successor.attempts.filter(attempt => !attempt.historical
    && attempt.activatedBy?.stageId === activation.stageId
    && attempt.activatedBy.attempt === activation.attempt
    && attempt.activatedBy.edge === activation.edge);
  if (activationAttempts.length > 1 || activationAttempts.some(attempt => attempt.restartContext)) return undefined;
  return pipeline.lastPassedCommit ?? acceptedSha;
}

export function pipelineDeliveryGuidance(pipeline: Pipeline): string[] {
  if (pipeline.delivery?.publish !== "disabled") return [];
  return [
    `Delivery target ${pipeline.delivery.target.branch} is owned by ${pipeline.delivery.ownerId} at epoch ${pipeline.delivery.epoch}. ${pipeline.delivery.disposition === "comparison" ? "This is a comparison lane." : "This lane's publication claim has been released."} Do not push to that branch. Delegatus publication is disabled for this lane.`,
    "This instruction is guidance; your host tools and network access are unchanged. Local tests and commits remain available.",
  ];
}

function replaceAll(source: string, token: string, value: string): string {
  return source.split(token).join(value);
}

/** Persist this input with the new attempt so launch replay is byte-stable. */
export function renderDecisionInput(previousInput: string | null, decision: PipelineDecisionAnswer): string {
  return [
    previousInput ?? "",
    `Decision continuation for stage ${decision.stageId}, settled attempt ${decision.attempt}:`,
    "Question / prior result:", decision.question,
    "Answer:", decision.answer,
    /* agent-prompt-contract.md N5: an answer that replaced a spec item lost to
       the pinned specification rendered below it. */
    "Where the answer differs from the brief or the pinned specification, the answer governs. Continue the stage from where the prior attempt stopped and report the final result with stage_report.",
  ].filter(Boolean).join("\n\n");
}

const KEPT_REPORT_CHARS = 24_000;

/** What a report refused for running background work said, for the agent that
    has to answer now. It was never counted, so it is evidence to check. */
export function keptReportText(kept: NonNullable<PipelineStageAttempt["refusedReport"]>, author: string): string {
  const body = [
    `verdict: ${kept.verdict.status}`,
    ...(kept.summary ? [`summary: ${kept.summary}`] : []),
    ...(kept.verdict.findings?.length ? ["findings:", ...kept.verdict.findings.map(finding => `- ${finding}`)] : []),
  ].join("\n");
  return [`${author} filed this stage report at ${kept.at}. It was refused because background work was still running, so it does not count yet:`,
    body.length > KEPT_REPORT_CHARS ? `${body.slice(0, KEPT_REPORT_CHARS)}\n[cut here; the transcript holds the rest]` : body,
    "Work may have gone on after it. Check it against the current worktree and the outputs of the background work, then file the stage's report with stage_report.",
  ].join("\n\n");
}

/** The input of an attempt that takes over from one whose report was refused.
    Rendering it again over its own result adds nothing. */
export function renderKeptReportInput(previousInput: string | null, attempt: Pick<PipelineStageAttempt, "n" | "refusedReport" | "report" | "verdict"> | null | undefined): string | null {
  if (!attempt?.refusedReport || attempt.report || attempt.verdict) return previousInput;
  const text = keptReportText(attempt.refusedReport, `The previous attempt of this stage (attempt ${attempt.n})`);
  return previousInput?.includes(text) ? previousInput : [previousInput, text].filter(Boolean).join("\n\n");
}

/** Roles that build or judge prototype frames; a stage with no role runs as a
    builder. */
const PROTOTYPE_STAGE_ROLES: readonly (string | null)[] = [null, "builder", "architect", "visual-critic"];

const isPrototypeLane = (pipeline: Pipeline) =>
  pipeline.stages.some((candidate) => candidate.role?.roleId === "builder" && candidate.role.params?.mode === "prototype");

/** A prototype lane has a Builder stage in prototype mode. Its frame-making
    stages name their frames so the critic can tell variant, state and theme
    apart, and frame today's surface as the base for its counted rules (8)
    and (12) (docs/design/visual-critic-slop-patterns.md §5.2); the file names
    fit the publication parser (src/lib/prototypeReview/input.ts). */
function prototypeFrameLines(pipeline: Pipeline, role: EffectivePipelineRole): string[] {
  if (!isPrototypeLane(pipeline)) return [];
  return role.roleId === "visual-critic"
    ? ["In this prototype lane, frames in the today/ subdirectory show the surface as it is now: they are the base frames for rules (8) and (12)."]
    : ["When this stage writes prototype frames, name each v<N>-<state>-<width>-<lang>-<theme>.png. Where the surface exists today, also frame it as it is now, as today-<state>-<width>-<lang>-<theme>.png in a today/ subdirectory, which publishing skips."];
}

/** A fix stage, by its role and params or by the fail edge that leads to it.
    The edge reads stored lanes too: their scaffolds are frozen at creation,
    and the blocked rule below is what they read every launch. */
function isFixStage(pipeline: Pipeline, stage: PipelineStage): boolean {
  return (stage.role?.roleId === "builder" && stage.role.params?.mode === "apply-fixes")
    || pipeline.stages.some((candidate) => candidate.onFail?.to === stage.id);
}

export interface StagePromptContext {
  taskDetails?: string;
  /** Repository-relative paths already verified as tracked by the caller. */
  skillPaths?: readonly string[];
  /** A caller-produced handoff summary, never the source transcript. */
  handoffDigest?: string;
}

export function isStagePromptContext(value: unknown): value is StagePromptContext {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const context = value as StagePromptContext;
  return Object.keys(context).every(key => ["taskDetails", "skillPaths", "handoffDigest"].includes(key))
    && [context.taskDetails, context.handoffDigest].every(text => text === undefined || typeof text === "string")
    && (context.skillPaths === undefined || Array.isArray(context.skillPaths)
      && context.skillPaths.every(skill => typeof skill === "string" && !!skill
        && !/^(?:[/\\]|[A-Za-z]:)/.test(skill) && !skill.includes("\0") && !skill.split(/[/\\]/).includes("..")));
}

/** What a stage may run itself. A lane that publishes after its last review
    leaves every check to that publication. Its stages that must show rendered
    screens still run the project's capture drivers: the frames are what they
    judge or hand over, and no later step makes them. */
export function stageCheckSchedule(pipeline: Pipeline, role: Pick<EffectivePipelineRole, "roleId">): "in-stage" | "after-review" | "capture-only" {
  if (!pipeline.publishAfterReview || pipeline.publication === "internal" || pipeline.delivery?.disposition !== "owner"
    || !pipeline.delivery.target.remote) return "in-stage";
  return role.roleId === "visual-critic" || (isPrototypeLane(pipeline) && PROTOTYPE_STAGE_ROLES.includes(role.roleId))
    ? "capture-only" : "after-review";
}

const CAPTURE_ONLY_GUIDANCE = "The controller runs all tests and full checks once after the final review, so leave them to it. Capturing frames is this stage's own work: run the capture drivers the project's instruction files name, including drivers written as test files, for the screens this stage has to show, with whatever build or server the driver itself needs. Start no other tests, project builds or whole-project types. This schedule overrides earlier requests for in-stage test runs. The guidance below on checkouts, isolated state and the gate wrapper applies to those driver runs.";
const AFTER_REVIEW_GUIDANCE = "The controller runs all tests and full checks once after the final review. During this stage write or inspect tests and report the paths and cases for publication. Only parse or compile the changed sources in isolated scratch. Do not start tests, project builds, whole-project types or heavy-check admission. This schedule overrides earlier requests for in-stage test runs.";

export function renderStagePrompt(
  pipeline: Pipeline,
  stage: PipelineStage,
  role: EffectivePipelineRole,
  previousOutput: string,
  /** The live machine/project worker limit. Only server launch paths know it
      (the store reads Viewer state), so the client previews pass nothing and
      show the scaffold as persisted. */
  workerLimit?: number,
  /** Resolved by server assembly; browser previews cannot inspect tooling. */
  testGuidance = "Use the project's test command from its instruction files or package scripts, selecting test files by explicit path. Gate wrapper availability and its installed path are resolved when this stage launches.",
  context?: StagePromptContext,
): string {
  let body = replaceAll(stage.prompt, "{{task}}", pipeline.task);
  body = replaceAll(body, RELAY_PLACEHOLDER, previousOutput);
  const storedScaffold = role.roleId ? role.promptScaffold : null;
  // An override and its appended working rules can both contain the duty.
  // Normalize the saved scaffold before inserting any task or relay text.
  const scaffold = storedScaffold ?? "";
  const firstDuty = scaffold.indexOf(OPERATOR_CORRECTION_RULE);
  let stageScaffold = firstDuty === -1
    ? [OPERATOR_CORRECTION_RULE, storedScaffold].filter(Boolean).join("\n\n")
    : scaffold.replaceAll(OPERATOR_CORRECTION_RULE, (duty, offset) => offset === firstDuty ? duty : "");
  stageScaffold = replaceAll(stageScaffold, "{{task}}", pipeline.task);
  if (role.roleId === "orchestrator" && workerLimit !== undefined) {
    stageScaffold = replaceAll(stageScaffold, "{{maxWorkers}}", String(workerLimit));
    stageScaffold = stageScaffold.replace(/\bat most \d+ workers\b/gu, `at most ${workerLimit} workers`);
  }
  // Retained pipelines carry the scaffold they were created with.
  stageScaffold = replaceAll(stageScaffold, RELAY_PLACEHOLDER, previousOutput)
    .replace("Change role memory only through curate_rules.", "Change role memory through curate_rules; use leave_lesson correction:true for an operator correction of your own work.")
    .replace("Never publish: the only write is issue_report with action preview.", "Never publish: writes are issue_report with action preview and leave_lesson correction:true for an operator correction.");

  /* The controller persists the predecessor's output on the attempt whether or
     not the author placed the placeholder (#1678): a prompt that never names it
     used to render nothing, and the stage truthfully reported a missing input.
     A prompt or scaffold that places the relay keeps sole control of where. */
  const relayPlaced = stage.prompt.includes(RELAY_PLACEHOLDER) || (storedScaffold?.includes(RELAY_PLACEHOLDER) ?? false);
  const relayed = previousOutput.trim();
  const relaySection = !relayPlaced && relayed
    ? ["", "Relayed by the controller (a previous stage's output, or the answer to this stage's earlier question):", relayed]
    : [];
  const declaredOutputs = stage.outputs?.length ? stage.outputs.map((output) => `\`${output}\``).join(", ") : null;
  const access = role.access === "read-only"
    ? declaredOutputs
      ? `Access: read-only. Inspect and validate freely. You may write only these declared worktree outputs: ${declaredOutputs}. Do not commit, stage, push, edit any other repository path, or mutate production.`
      : "Access: read-only. Inspect and validate freely. Do not edit, stage, commit, push, or otherwise mutate the repository or production."
    : "Access: read-write. Work only inside this pipeline's dedicated worktree and commit-ready scope.";
  const hostAccess = pipelineStageSandbox(stage) === "restricted"
    ? "Host access: restricted. This stage runs inside the engine sandbox."
    : "Host access: full. Network, SSH, installed command-line tools and the pipeline worktree are available.";
  /* The reviewer's scaffold reviews "the commits since the pipeline's base
     commit" when its brief names no change; this line names that commit. */
  const baseLine = pipeline.baseRef
    ? [`This pipeline's worktree started from commit ${shortId(pipeline.baseRef)}${pipeline.baseBranch ? ` on ${pipeline.baseBranch}` : ""}.`]
    : [];
  const acceptedSkipHead = pipeline.cursor?.stageId === stage.id ? acceptedSkipInputHead(pipeline, pipeline.cursor.activatedBy) : undefined;
  const merger = isMergerBatchStage(stage, role);
  const schedule = stageCheckSchedule(pipeline, role);
  const branchContract = [
    `Pipeline branch: ${pipeline.branch}. ${merger
      ? "Keep this pipeline worktree on its assigned branch; never switch it. The repository's batch procedure may create its own temporary branch and worktrees under this stage's TMPDIR."
      : "Never create or switch branches."} This controller instruction overrides any branch instruction in the brief, pinned specification, relayed input or role scaffold.`,
    ...(pipeline.delivery?.disposition === "owner" && pipeline.delivery.target.branch !== `refs/heads/${pipeline.branch}`
      ? [`If the worktree is already checked out on its owned delivery branch ${pipeline.delivery.target.branch}, keep that branch checked out and use it for the commits below.`] : []),
    ...(role.access === "read-write"
      ? [merger
        ? `Commit any lane changes on ${pipeline.branch} (or its already checked-out owned delivery branch). The repository's batch procedure may commit in its own worktrees under this stage's TMPDIR and push only what the merger's safety fences allow, subject to the delivery restrictions below. Never push the pipeline branch; the pipeline publishes it. Never create commits in another checkout and import them. This controller instruction overrides any instruction to work or commit in another checkout or to push outside this batch procedure in the brief, pinned specification, relayed input or role scaffold.`
        : `Commit your changes on ${pipeline.branch} (or its already checked-out owned delivery branch). Edit, stage and commit only in this stage worktree. Scratch exports are for builds, tests, probes and renders; never create commits in another checkout and import them. ${isReleasePublishStage(stage, role)
        ? "Release tag publication is this stage's responsibility after current approval and release preflight. Push only the annotated vX.Y.Z tag matching package.json at the lane's reviewed, published HEAD, using git push origin refs/tags/vX.Y.Z. An existing matching local tag from an earlier attempt may be pushed without recreating it. Never move or delete a remote tag. Never push a branch; the pipeline publishes branches."
        : "Never push; the pipeline publishes."} This controller instruction overrides any instruction to work or commit in a scratch checkout or to push${isReleasePublishStage(stage, role) ? " outside that path" : ""} in the brief, pinned specification, relayed input or role scaffold.`,
        ...(pipeline.delivery && !pipeline.delivery.target.remote ? ["This repository has no delivery remote: keep the commits on this local branch and do not push."] : [])]
      : []),
  ];
  const roleContext = role.roleId
    ? [
        `Role preset: ${role.roleId} (${role.engine}${role.model ? `/${role.model}` : ""}${role.effort ? `, ${role.effort}` : ""}).`,
        "", "Role prompt scaffold:",
      ]
    : [];
  return [
    body.trim(),
    ...relaySection,
    "",
    "Pinned task:",
    pipeline.task,
    "",
    "Pinned specification and acceptance criteria:",
    pipeline.spec?.trim() || "No separate pinned specification was supplied.",
    "",
    ...(context?.taskDetails ? ["", "Task details:", context.taskDetails] : []),
    ...(context?.skillPaths?.length ? ["", "Read the referenced tracked skills:", ...context.skillPaths] : []),
    ...(context?.handoffDigest ? ["", "Source conversation handoff digest:", context.handoffDigest] : []),
    ...roleContext,
    stageScaffold,
    ...(PROTOTYPE_STAGE_ROLES.includes(role.roleId)
      ? ["Prototype stages write numbered frames under $LLV_EVIDENCE_DIR and report their directory. A prototype lane is prototype → visual-critic (onFail proto-fix, maxRounds 2, onExhausted park) → publish. Exhausted critic rounds park the lane and require a critic pass before publication. Saved advance (including legacy omitted policies) or stop-after-fix policies also allow publication after the declared fix passes following the failed critic. Only its publish stage calls publish_prototype_review; omit taskId. Use read_prototype_review to read the operator's choice and exact comment.", ...prototypeFrameLines(pipeline, role)]
      : []),
    access,
    hostAccess,
    ...baseLine,
    ...(acceptedSkipHead ? [`Start from exactly commit ${acceptedSkipHead}, the lane's current accepted revision after the previous stage's skip. Report a failure if the checkout differs.`] : []),
    ...branchContract,
    ...pipelineDeliveryGuidance(pipeline),
    "Pipeline nesting is forbidden. Never create or start another pipeline from this stage.",
    DELEGATUS_MECHANICS,
    ...(schedule === "after-review" ? [AFTER_REVIEW_GUIDANCE] : schedule === "capture-only" ? [CAPTURE_ONLY_GUIDANCE, testGuidance] : [testGuidance]),
    "",
    /* One completion channel, one fallback (#1797): asking for the call AND an
       unconditional fenced block let a stage treat the block as the real answer
       and skip the call, which is where every unreadable-verdict park fell. The
       engine still reads the block exactly as before when no report arrived.
       One vocabulary (agent-prompt-contract.md §2.1): the markers a brief may
       still ask for are retired here, where every stage reads it last. */
    "Report this stage's completion with the Delegatus MCP tool stage_report: { verdict, findings: [{ severity: P0 | P1 | P2 | P3, text }], summary, result?, taskSummary?, frames?, blocked?, blockedReason? }. That call is the only way to complete this stage, and it replaces any other ending the brief above asks for (REVIEW_READY, VERDICT: APPROVE, VERDICT: REQUEST_CHANGES, NO FINDINGS): write none of them.",
    "When a pass checked rendered screens of a change, add frames (also in the fallback JSON): the final screenshots of this round, each { path relative to $LLV_EVIDENCE_DIR, sha256, width, lang, theme }. Delegatus shows them in the pull request after the stage settles. A public repository gets only a frame its capture driver recorded, so keep LLV_EVIDENCE_DIR set while a driver runs and copy its files unchanged. Frames are optional and never decide the verdict.",
    `Write the final report, stage_report summary and findings, commits, PR titles, PR bodies, GitHub issues and comments in ${PUBLICATION_LANGUAGE}, the project publication language. Exception: when verdict is needs_decision, summary is the operator-facing question, so write it in the operator's language. Parked decision summaries are omitted from GitHub publication when they do not match the publication language. For every other verdict, start the summary with a concise description of the change suitable for a PR title. Keep chat with the operator, result and taskSummary in the operator's language. This publication-language rule governs conflicting language requests in stage briefs and retained scaffolds.`,
    `Keep summary at most ${MAX_STAGE_REPORT_SUMMARY_CHARS} UTF-16 code units.`,
    "Add result: one line of at most 160 characters, in the operator's language, saying what this stage concluded (what changed, what it found, or why it stopped), for the task's timeline.",
    ...(!pipeline.refreshOf && pipeline.taskIds.length && (stage.next === null || pipeline.stages.some(gate => gate.onFail?.to === stage.id && gate.next === null))
      ? ["This stage can finish its lane. With a pass, also add taskSummary { headline, text, left? } for the person who returns to the task: headline one line (120 characters at most), text two or three sentences (600 at most) on what was done and how it works now, left one line on what remains (200 at most, omitted when nothing does). It describes the whole task as it now stands, in the operator's language, and replaces the task's summary when the lane completes."]
      : []),
    ...(isFixStage(pipeline, stage)
      ? ["For a blocked fix stage, return fail with blocked:true and a non-empty blockedReason (at most 2000 characters) in stage_report or the fallback JSON. Set blocked only when you cannot proceed: cannot build, cannot run required checks, or a handed finding is impossible within the specification. Otherwise omit blocked or set it false; the fixer returns pass unless blocked."]
      : []),
    "The server resolves your conversation to this stage's attempt and reads the head, the branch's pull request and the declared outputs itself, so claim none of them.",
    "The call records your intent. The stage settles when this turn ends, so you may keep working after it, and calling again before then replaces the report.",
    "Verdicts: pass when the stage's contract is complete; notes that block nothing go in the summary. fail when the work is not done: for a review, one finding per defect the fix stage must address; for any other stage, what stopped it. needs_decision when only the operator can unblock the stage: put the question, what you tried, the options and your recommendation in the summary and attach no findings, because findings on a stage with a fail edge send it to the fix stage.",
    "",
    "Fallback, only when the stage_report call returned an error or the tool is absent from this session: quote that error, then end the turn with one fenced JSON object as the final block, with nothing after it.",
    "```json",
    '{"status":"pass","findings":[]}',
    "```",
    "Its status uses the same three words. In the block each finding is a string that starts with its severity, such as \"P1 — what is wrong and where\"; the block has no summary key, so write the summary as prose above it.",
  ].join("\n");
}

export function renderOutOfMemoryRetryInput(previousInput: string | null, attempt: number, kill: Pick<AgentMemoryKill, "limitBytes" | "limit">): string {
  return [previousInput ?? "", `The previous attempt of this stage (attempt ${attempt}) was ${memoryKillText(kill)}. Its changes are still in this worktree; continue from them. Keep memory-heavy commands (benchmarks, browsers, large test runs) within the limit: smaller inputs, or one at a time.`].filter(Boolean).join("\n\n");
}

/** A cut attempt keeps its worktree and receives a durable recovery note. */
export function renderCutRetryInput(previousInput: string | null, n: number, reason: string): string {
  return `${previousInput ?? ""}\n\nAttempt ${n} was cut by ${reason}. Its changes remain in this worktree. Continue from them, keeping uncommitted work, and report when the stage is complete.`;
}
