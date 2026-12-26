import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { BEARER_TOKEN, hardenedRedact } from "@/lib/view/compactText";
import { storedLessonRevision, RoleMemoryRefusal } from "@/lib/memory/roleStore";
import { PrivacyWorkError } from "@/lib/memory/privacyFailure";
import { RoleMemoryChanged, withCurrentRoleMemory, withoutStoredLessonsAsync } from "@/lib/memory/privacy";
import { MAX_STRUCTURED_TEXT_BYTES } from "@/lib/runtime/structuredContent";

import { prepareControllerArtifactDirectory, protectExistingControllerArtifacts } from "./controllerArtifacts";
import { withLaneIndexLockRecovery } from "./indexLock";
import { effectiveWorkerLimit } from "@/lib/operator/workerLimit";
import { publicationRefusalText } from "./publicationRefusal";
import { isStagePromptContext, renderStagePrompt, type StagePromptContext } from "./prompts";
import { loadTasksByIds } from "@/lib/tasks/store";
import { resolveStageTestGuidance } from "./testGuidance";
import type { EffectivePipelineRole, Pipeline, PipelineStage } from "./types";
import { realExec, type ExecPort } from "@/lib/workflows/provision";

// Redact bearer values before assignment redaction can consume their label
// inside a substituted task or scaffold line.
const scrubStageText = (text: string) => hardenedRedact(text.replace(BEARER_TOKEN, "[redacted]"));

/** Full transport-independent input. Cloud sends these bytes in turns; local
 * launches may replace oversized parts with protected worktree artifacts. */
export async function composeStageText(
  pipeline: Pipeline, stage: PipelineStage, role: EffectivePipelineRole,
  previousOutput: string, context?: StagePromptContext,
): Promise<string> {
  return composeResolvedStageText(pipeline, stage, role, previousOutput, stagePromptContext(pipeline, context));
}

async function composeResolvedStageText(
  pipeline: Pipeline, stage: PipelineStage, role: EffectivePipelineRole,
  previousOutput: string, context: StagePromptContext,
  checkout = !pipeline.lastPassedCommit && !fs.existsSync(pipeline.worktreeDir) ? pipeline.repoDir : pipeline.worktreeDir,
): Promise<string> {
  return withCurrentRoleMemory(async () => {
    await validateStageContext(context, checkout);
    return scrubStageText(await withoutStoredLessonsAsync(renderStagePrompt(
      pipeline, stage, role, previousOutput, effectiveWorkerLimit(pipeline.project).value,
      resolveStageTestGuidance(), context,
    )));
  });
}

async function validateStageContext(context: StagePromptContext, checkout: string): Promise<void> {
  if (!isStagePromptContext(context)) throw new Error("Invalid stage input context");
  if (context.skillPaths?.length) {
    const skills = context.skillPaths.map(skill => path.posix.normalize(skill));
    const tracked = await realExec("git", ["--literal-pathspecs", "ls-tree", "-z", "HEAD", "--", ...skills], checkout, undefined, { timeoutMs: 10_000 });
    const files = new Set(tracked.stdout.split("\0").flatMap(entry => /^100(?:644|755) blob [a-f0-9]+\t/.test(entry) ? [entry.slice(entry.indexOf("\t") + 1)] : []));
    if (tracked.code !== 0 || skills.some(skill => !files.has(skill))) throw new Error("Referenced skill is not tracked");
  }
}

function stagePromptContext(pipeline: Pipeline, context?: StagePromptContext): StagePromptContext {
  const tasks = pipeline.taskIds.length ? loadTasksByIds(new Set(pipeline.taskIds)) : [];
  const details = tasks.filter(task => task.project === pipeline.project && task.details).map(task => task.details).join("\n\n");
  const resolved = { ...pipeline.inputContext, ...context };
  resolved.taskDetails = [...new Set([details, resolved.taskDetails].filter(Boolean))].join("\n\n") || undefined;
  return { ...resolved, handoffDigest: resolved.handoffDigest ? scrubStageText(resolved.handoffDigest) : undefined };
}

/** Compose the launch message before spawn admission. The shared UI renderer
    remains pure; this server path materializes oversized parts, falling back
    to the complete rendered prompt when substitutions or framing do not fit.
    `reserveBytes` stays free for what dispatch adds (role memory's pointer to
    its learned rules). A stored lesson the inputs quote (a report relayed as
    the previous output) is withheld from the message and from every file. */
export async function composeStageInput(
  pipeline: Pipeline,
  stage: PipelineStage,
  role: EffectivePipelineRole,
  previousOutput: string,
  worktreeDir: string = pipeline.worktreeDir,
  exec: ExecPort = realExec,
  reserveBytes = 0,
  context?: StagePromptContext,
): Promise<string> {
  const resolved = stagePromptContext(pipeline, context);
  return withCurrentRoleMemory(() => composeCurrentStageInput(pipeline, stage, role, previousOutput, worktreeDir, exec, reserveBytes, resolved), { revisionAttempts: 1 });
}

async function composeCurrentStageInput(
  pipeline: Pipeline, stage: PipelineStage, role: EffectivePipelineRole, previousOutput: string,
  worktreeDir: string, exec: ExecPort, reserveBytes: number, context: StagePromptContext,
): Promise<string> {
  exec = withLaneIndexLockRecovery(pipeline, exec);
  const revision = storedLessonRevision();
  const assertPrivacy = () => {
    if (storedLessonRevision() !== revision) throw new RoleMemoryChanged();
  };
  const limit = MAX_STRUCTURED_TEXT_BYTES - reserveBytes;
  const workerLimit = effectiveWorkerLimit(pipeline.project).value;
  const testGuidance = resolveStageTestGuidance();
  await validateStageContext(context, worktreeDir || pipeline.repoDir);
  const full = renderStagePrompt(pipeline, stage, role, previousOutput, workerLimit, testGuidance, context);
  const filter = async (text: string) => scrubStageText(await withoutStoredLessonsAsync(text));
  const fits = (text: string) => Buffer.byteLength(text, "utf8") <= limit;
  let inline: string | undefined;
  if (fits(scrubStageText(full))) inline = await filter(full);
  if (inline !== undefined && fits(inline)) {
    await protectExistingControllerArtifacts(worktreeDir, exec);
    assertPrivacy();
    return inline;
  }

  const directory = await prepareControllerArtifactDirectory(worktreeDir, exec);

  const artifacts: StageArtifact[] = [];
  const retainArtifact = (label: string, text: string) => {
    const part = stageArtifact(directory, label, text);
    artifacts.push(part);
    return part;
  };
  const artifact = async (label: string, text: string) => retainArtifact(label, await filter(text));
  const previousFile = previousOutput ? await artifact("previous output", previousOutput) : null;
  const render = (headBytes: number, specFile: Awaited<ReturnType<typeof artifact>> | null) => renderStagePrompt(
    specFile ? { ...pipeline, spec: artifactReference(specFile, headBytes) } : pipeline, stage, role,
    previousFile ? artifactReference(previousFile, headBytes) : previousOutput,
    workerLimit,
    testGuidance,
    context,
  );
  // Selection is local. Only complete outgoing candidates cross privacy;
  // filtering pieces separately would miss text spanning substitutions.
  const choose = (specFile: Awaited<ReturnType<typeof artifact>> | null) => {
    for (const headBytes of [512, 128, 32, 4]) {
      const candidate = render(headBytes, specFile);
      if (fits(scrubStageText(candidate))) return candidate;
    }
    return undefined;
  };
  let candidate = choose(null);
  let specFile: Awaited<ReturnType<typeof artifact>> | null = null;
  if (candidate === undefined && pipeline.spec?.trim()) {
    specFile = await artifact("specification", pipeline.spec);
    candidate = choose(specFile);
  }
  let prompt = candidate === undefined ? undefined : await filter(candidate);
  if (prompt !== undefined && !fits(prompt)) {
    if (!specFile && pipeline.spec?.trim()) specFile = await artifact("specification", pipeline.spec);
    const smallest = render(4, specFile);
    if (smallest !== candidate) prompt = await filter(smallest);
  }
  if (prompt === undefined || !fits(prompt)) {
    // Preserve the original renderer's bytes, including every substitution,
    // role instruction, access fence and completion contract. The reference
    // replaces the whole message; unused part references need no files.
    artifacts.length = 0;
    inline ??= await filter(full);
    if (fits(inline)) {
      assertPrivacy();
      return inline;
    }
    const fullPrompt = retainArtifact("stage prompt", inline);
    prompt = await filter(`Read the complete stage prompt below and carry out all of its instructions.\n${artifactReference(fullPrompt, 512)}`);
    if (!fits(prompt)) throw new RoleMemoryRefusal("LESSON_PRIVACY_UNAVAILABLE", "Filtered stage input exceeds the message byte limit; nothing was sent",
      { cause: new PrivacyWorkError("worker-input-too-large") });
  }
  assertPrivacy();
  artifacts.forEach(writeStageArtifact);
  return prompt;
}

/** A message to a stage that is already running. A refusal whose full text
    exceeds one message goes through the same protected worktree file as an
    oversized previous output; `detail` stays in the message either way. */
export async function composeStageMessage(render: (refusal: string) => string, label: string,
  refusal: { detail: string; full: string | null }, worktreeDir: string, exec: ExecPort): Promise<string> {
  const inline = render(publicationRefusalText(refusal));
  if (refusal.full === null || Buffer.byteLength(inline, "utf8") <= MAX_STRUCTURED_TEXT_BYTES) return inline;
  try {
    const text = scrubStageText(await withCurrentRoleMemory(() => withoutStoredLessonsAsync(refusal.full!)));
    const part = stageArtifact(await prepareControllerArtifactDirectory(worktreeDir, exec), label, text);
    writeStageArtifact(part);
    return render(`${refusal.detail}\n\n${artifactReference(part, 512)}`);
  } catch (error) {
    // The bounded refusal still names every failure it could hold; losing the
    // repair turn over its attachment would hand over nothing at all.
    console.error("publication refusal file was not written", error);
    return render(refusal.detail);
  }
}

type StageArtifact = { label: string; file: string; text: string };

/** Named by the digest of what the file holds, so the worktree sweep can tell
    an untouched handoff from one that was edited. */
function stageArtifact(directory: string, label: string, text: string): StageArtifact {
  const digest = crypto.createHash("sha256").update(text).digest("hex");
  return { label, file: path.join(directory, `${label.replaceAll(" ", "-")}-${digest}.md`), text };
}

function writeStageArtifact({ file, text }: StageArtifact): void {
  const directory = path.dirname(file);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = path.join(directory, `.${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, text, { encoding: "utf8", mode: 0o600, flag: "wx" });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function artifactReference(part: StageArtifact, headBytes: number): string {
  const bytes = Buffer.from(part.text, "utf8");
  let end = Math.min(headBytes, bytes.length);
  while (end > 0 && end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return `Full ${part.label} file: ${part.file}\nRead the full file before working. Head excerpt:\n${bytes.subarray(0, end).toString("utf8")}\n[Excerpt ends; the file contains the full text.]`;
}
