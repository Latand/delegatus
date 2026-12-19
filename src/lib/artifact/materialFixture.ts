import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { statePath } from "@/lib/configDir";
import { buildPipeline, savePipelines, loadPipelines } from "@/lib/pipelines/store";
import { recordWorktreeProvenance } from "@/lib/pipelines/worktreeProvenance";
import { projectIdentityFromRepositoryRoot } from "@/lib/projects/identity";
import { prepareStageGitGuard, stageGitReceiptDirectory } from "@/lib/git/stageAttemptGuard";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { pictureStamp } from "@/lib/reportMedia/lookup";
import { witnessMessage, type MaterialReceipt } from "./materialWitness";
import { acceptMaterialReceipt, beginMaterialBuild } from "./materialGit";
import { materialKey } from "./materialReceipts";

const id = "ab12cd34";
const createdAt = "2001-10-01T10:00:00Z";

function prepare(root: string) {
  const repoDir = path.join(root, "repo");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture", ...args],
    { cwd, encoding: "utf8", env: { NODE_ENV: "test", PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_DATE: createdAt, GIT_COMMITTER_DATE: createdAt } }).trim();
  git(root, "init", "-q", "--initial-branch=trunk", repoDir);
  git(repoDir, "commit", "-q", "--allow-empty", "-m", "root");
  const remote = "refs/remotes/origin/trunk";
  git(repoDir, "update-ref", remote, "HEAD");
  git(repoDir, "symbolic-ref", "refs/remotes/origin/HEAD", remote);
  const project = projectIdentityFromRepositoryRoot(repoDir)!.project;
  const role = { roleId: "builder" as const, engine: "codex" as const, model: null, effort: null,
    access: "read-write" as const, promptScaffold: "Build" };
  const critic = { ...role, roleId: "visual-critic" as const };
  const lane = buildPipeline({ id, task: "Layout", taskIds: ["task-prototype"], project, repoDir,
    stages: [
      { id: "design", kind: "run", role: { roleId: "builder" }, prompt: "Design", next: "critic", effectiveRole: role },
      { id: "critic", kind: "run", role: { roleId: "visual-critic" }, prompt: "Judge", next: "publish", effectiveRole: critic },
      { id: "publish", kind: "run", role: { roleId: "builder" }, prompt: "Publish", next: null, effectiveRole: role },
    ], srcPath: null, srcConversationId: null, now: createdAt });
  lane.state = "running";
  const attempt = { n: 1, state: "running" as const, conversationId: "conversation_bound", launchId: "launch_bound", effectiveRole: role,
    sessionId: null, agentPath: null, paneId: null, flowId: null, expectedReviewHeadSha: null, reviewHeadSha: null,
    startedAt: createdAt, completedAt: null, input: null, activatedBy: null, output: null, verdict: null, error: null };
  lane.runs.find(r => r.stageId === "design")!.attempts.push(attempt);
  const passReview = () => {
    const review = "2001-10-01T10:01:00Z";
    const publication = "2001-10-01T10:02:00Z";
    const design = lane.runs.find(r => r.stageId === "design")!.attempts[0]!;
    design.state = "passed";
    design.completedAt = review;
    const run = lane.runs.find(r => r.stageId === "critic")!;
    run.attempts.push({ ...attempt, startedAt: review, effectiveRole: critic,
      conversationId: "conversation_critic", launchId: "launch_critic", state: "running", completedAt: null });
    savePipelines([lane]);
    Object.assign(run.attempts[0]!, { state: "passed", completedAt: publication, verdict: { status: "pass", findings: [] } });
    lane.runs.find(r => r.stageId === "publish")!.attempts.push({ ...attempt, startedAt: publication,
      conversationId: "conversation_publication", launchId: "launch_publication", state: "running", completedAt: null });
    savePipelines([lane]);
  };
  git(repoDir, "worktree", "add", "-q", "-b", lane.branch, lane.worktreeDir);
  if (!recordWorktreeProvenance(lane.worktreeDir, { id, creator: "pipeline" }, new Date(createdAt))) throw new Error("registration failed");
  git(lane.worktreeDir, "commit", "-q", "--allow-empty", "-m", "layout");
  const revision = git(lane.worktreeDir, "rev-parse", "HEAD");
  // Only this isolated fixture holds an ephemeral signing key. Never
  // mirror a production trust anchor or import candidate-supplied keys.
  const witness = generateKeyPairSync("ed25519");
  process.env.LLV_MATERIAL_WITNESS_PUBLIC_KEY = witness.publicKey.export({ format: "der", type: "spki" }).toString("base64");
  const render = async (file: string, bytes: Buffer, during?: () => void, beforeWrite?: (row: MaterialReceipt) => void) => {
    const initial = process.cwd();
    try {
      process.chdir(lane.worktreeDir);
      // Model the witness. Run the actual owner admission, retention
      // and reader. No browser observation is implied by these fixtures.
      const before = await beginMaterialBuild(id);
      during?.();
      fs.writeFileSync(file, bytes);
      if (before && JSON.stringify(before) === JSON.stringify(await beginMaterialBuild(id))) {
        const stamp = pictureStamp(fs.statSync(file));
        const digest = createHash("sha256").update(bytes).digest("hex");
        const key = materialKey(lane, file, stamp, digest);
        const fixture = (value: string) => createHash("sha256").update(value).digest("hex");
        const observation: Omit<MaterialReceipt, "signature"> = {
          key, writer: before.writer, epoch: before.epoch ?? null, registration: before.registration, stamp, producer: file.endsWith(".mp4") ? "playwright" : "screenshot",
          dependencies: fixture("dependencies"), expectedResources: fixture("bundle"), loadedResources: fixture("bundle"),
          completedDigest: digest, build: fixture(before.revision),
          source: { kind: "checkout", lane: id, branch: before.branch, revision: before.revision, tree: before.tree, digest },
        };
        const row = { ...observation, signature: sign(null, witnessMessage(observation), witness.privateKey).toString("base64") };
        beforeWrite?.(row);
        await acceptMaterialReceipt(file, row);
      }
      return bytes;
    } finally { process.chdir(initial); }
  };
  return { lane, revision, git, remote, render, passReview };
}

/** For isolated state only. Restore the caller's lanes and remove only
 * the checkout and frame directory created by this fixture. */
export async function withMaterialFixture(run: (fixture: ReturnType<typeof prepare> & { evidence: string }) => Promise<void>) {
  if (process.env.NODE_ENV !== "test") throw new Error("material fixture is test-only");
  const previous = loadPipelines();
  const receipt = stageGitReceiptDirectory("launch_bound");
  if (fs.existsSync(receipt)) throw new Error("fixture needs a fresh stage binding");
  const saved = ["LLV_STAGE_GIT_RECEIPT", "LLV_STAGE_GIT_WORKTREE", "LLV_MATERIAL_WITNESS_PUBLIC_KEY"].map(key => [key, process.env[key]] as const);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "material-source-")));
  const parent = statePath("evidence", id);
  fs.mkdirSync(parent, { recursive: true });
  const evidence = fs.mkdtempSync(path.join(parent, "capture-"));
  try {
    const fixture = prepare(root);
    savePipelines([fixture.lane]);
    const guard = await prepareStageGitGuard("launch_bound", fixture.lane.worktreeDir,
      (_cmd, args, cwd) => ({ code: 0, stdout: fixture.git(cwd, ...args), stderr: "" }), createdAt, () => {});
    Object.assign(process.env, guard);
    await run({ ...fixture, evidence });
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(receipt, { recursive: true, force: true });
    savePipelines(previous);
    fs.rmSync(evidence, { recursive: true, force: true });
    fs.rmSync(root, { force: true, recursive: true });
  }
}
