import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { activeDrain } from "@/lib/selfUpdate/drain";
import { canonicalOrchestratorProject } from "@/lib/orchestrator/seats";
import { mergeOnReviewEnabled } from "@/lib/projects/settings";
import { effectiveSeatTickSettings } from "@/lib/monitor/seatTickSettings";
import { ledgerDeployments } from "@/lib/runtime/deploymentLedger";
import { repoDirForProject, viewerOwnProjectKeys, type SeatTickSources } from "@/lib/monitor/seatTickSources";
import { createTask } from "@/lib/tasks/commands";
import { loadTasksByIds, mutateTasksFile } from "@/lib/tasks/store";
import type { ListLane } from "@/lib/pipelines/archiveList";
import { findPipelineRecord, pipelineDeliveryLookup } from "@/lib/pipelines/store";
import { indexMergeSuccessors, mergeSuccessor } from "@/lib/pipelines/mergeSuccessor";
import { isReleasePublishStage } from "@/lib/pipelines/releaseTagPolicy";
import { createPipelineFromRequest } from "@/lib/pipelines/engine";
import { releaseCutFromTag } from "../../../scripts/release-verify";
import { readReleaseProject, terminalReleasePreparation } from "./store";
import type { CreatePipelineRequest, Pipeline } from "@/lib/pipelines/types";
import { MAX_STAGE_PROMPT_LENGTH } from "@/lib/pipelines/limits";
import { productionReleaseController, ReleaseForgeUnavailable, releaseRequestDigest, ReleaseValidationRefusal, type ReleasePorts } from "./run";
import { releaseCut, type ReleaseChange, type ReleaseDeployment } from "./policy";
import { RELEASE_DEFAULTS } from "./settings";
import { SEAT_TICK_WAKE_INTERVAL_MS } from "@/lib/monitor/seatTick";
import { passedReleaseReview, proveForgeRelease, proveReleasePrIdentity, releaseCapturePipeline, releasePrIsAncestor, type MergedReleasePr } from "./mergeProof";

const commitSha = /^[a-f0-9]{40}$/;
async function command(file: string, args: string[], cwd?: string): Promise<string> {
  const env = file === "git" ? { ...process.env, GIT_NO_REPLACE_OBJECTS: "1" } : process.env;
  return (await promisify(execFile)(file, args, { cwd, env, timeout: 30_000, maxBuffer: 4 * 1024 * 1024 })).stdout.trim();
}
function compareReleaseVersions(a: string, b: string): number {
  const left = a.slice(1).split(".").map(BigInt), right = b.slice(1).split(".").map(BigInt);
  for (let index = 0; index < 3; index++) if (left[index] !== right[index]) return left[index]! > right[index]! ? -1 : 1;
  return 0;
}
/** Fetch before selecting: version order is independent of tagger clocks and backfills. */
export async function latestReleaseTag(repoDir: string, run: typeof command = command) {
  await run("git", ["fetch", "origin", "main", "--tags"], repoDir);
  return readLatestReleaseTag(repoDir, run);
}
async function readLatestReleaseTag(repoDir: string, run: typeof command) {
  const tag = (await remoteReleaseTags(repoDir, run))[0];
  if (!tag) throw new Error("release waits for an existing version tag");
  const git = (...args: string[]) => run("git", args, repoDir);
  const target = await releaseTagTarget(tag, git);
  if (!target) throw new Error("latest remote release tag is missing or differs locally");
  const { name, ref } = tag;
  const timestamp = await git("for-each-ref", "--format=%(creatordate:unix)", ref);
  if (!/^\d+$/.test(timestamp)) throw new Error("latest remote release tag date is unreadable");
  return { name, version: name.slice(1), at: Number(timestamp) * 1000, boundary: target.boundary };
}
async function remoteReleaseTags(repoDir: string, run: typeof command) {
  return (await run("git", ["ls-remote", "--tags", "--refs", "origin"], repoDir)).split("\n")
    .map(line => line.trim().split(/\s+/))
    .filter(parts => parts.length === 2 && commitSha.test(parts[0]!) && /^refs\/tags\/v\d+\.\d+\.\d+$/.test(parts[1]!))
    .map(([object, ref]) => ({ object: object!, ref: ref!, name: ref!.slice("refs/tags/".length) }))
    .sort((a, b) => compareReleaseVersions(a.name, b.name));
}
async function releaseTagTarget(tag: { ref: string; object: string }, git: (...args: string[]) => Promise<string>) {
  if (await git("rev-parse", tag.ref) !== tag.object) return null;
  const revision = await git("rev-parse", "--verify", `${tag.object}^{commit}`);
  if (!commitSha.test(revision)) throw new Error("remote release tag revision is unreadable");
  if (revision === tag.object) return { revision, boundary: null };
  const annotation = await git("cat-file", "-p", tag.object);
  const boundary = releaseCutFromTag(annotation);
  if (boundary) {
    try { await git("merge-base", "--is-ancestor", boundary, revision); }
    catch { throw new Error("remote release tag has an invalid changelog boundary"); }
  } else if (/^Release-Cut:/im.test(annotation)) {
    throw new Error("remote release tag has an invalid changelog boundary");
  }
  return { revision, boundary };
}
async function releasePackage(revision: string, git: (...args: string[]) => Promise<string>): Promise<{ name: string; version: string } | null> {
  if (!await git("ls-tree", "--name-only", revision, "--", "package.json")) return null;
  const metadata = JSON.parse(await git("show", `${revision}:package.json`));
  if (typeof metadata?.name !== "string" || !metadata.name || typeof metadata?.version !== "string" || !metadata.version) {
    throw new Error("root package.json has no release name or version");
  }
  return { name: metadata.name, version: metadata.version };
}
async function registryRelease(packageName: string, version: string): Promise<{ version?: string; gitHead?: string } | null> {
  const response = await fetch(`https://registry.npmjs.org/${encodeURIComponent(packageName)}/${version}`, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok && response.status !== 404) throw new Error("release registry status is unreadable");
  return response.ok ? await response.json() : null;
}
async function registryHasRelease(packageName: string, version: string, revision: string): Promise<boolean> {
  const manifest = await registryRelease(packageName, version);
  return manifest?.version === version && manifest.gitHead === revision;
}
export async function mergedReleasePullRequests(repo: string, search: string | { branch: string; taggedVersion: string },
  main: string, git: (...args: string[]) => Promise<string>, run: typeof command = command): Promise<MergedReleasePr[]> {
  const stableVersion = /^\d+\.\d+\.\d+$/;
  if (typeof search === "string" && !stableVersion.test(search)) return [];
  const filter = typeof search === "string" ? ["--search", `Release ${search}`] : ["--head", search.branch];
  const titlePrefix = typeof search === "string" ? `Release ${search}` : "Release ";
  let rows: {
    title?: string; number?: number; baseRefName?: string; mergedAt?: string | null; headRefOid?: string;
    headRefName?: string; isCrossRepository?: boolean; body?: string; mergeCommit?: { oid?: string } | null;
  }[];
  try {
    rows = JSON.parse(await run("gh", ["pr", "list", "--repo", repo, "--state", "merged", "--base", "main", ...filter, "--limit", "100", "--json", "title,number,baseRefName,mergedAt,headRefOid,headRefName,isCrossRepository,mergeCommit,body"]));
    if (!Array.isArray(rows) || rows.some(row => !row || typeof row !== "object" || Array.isArray(row))) {
      throw new Error("invalid merged release PR list");
    }
  } catch (error) { throw new ReleaseForgeUnavailable(error); }
  const candidates: MergedReleasePr[] = [];
  for (const row of rows) {
    const commit = row.mergeCommit?.oid;
    if (typeof row.title !== "string" || !row.title.startsWith(titlePrefix) || row.baseRefName !== "main" || !row.mergedAt
      || (typeof search !== "string" && row.headRefName !== search.branch)
      || !Number.isSafeInteger(row.number) || row.number! < 1 || !commitSha.test(commit ?? "")) continue;
    if (!await releasePrIsAncestor(git, commit!, main)) continue;
    try {
      const pkg = await releasePackage(commit!, git);
      if (!pkg) continue;
      const versionMatches = typeof search === "string" ? pkg.version === search
        : pkg.version !== search.taggedVersion && stableVersion.test(pkg.version) && row.title.startsWith(`Release ${pkg.version}`);
      if (versionMatches) candidates.push({ commit: commit!, pr: row.number!, head: row.headRefOid,
        branch: row.headRefName, body: row.body, sameRepository: row.isCrossRepository === false });
    } catch (error) { throw new ReleaseForgeUnavailable(error); }
  }
  return candidates;
}
/** A tag alone cannot prove publication, and an unrelated cut cannot supersede this run. */
export async function supersedingReleaseTag(repoDir: string, saved: { cut: string; lastTag: string }, run: typeof command = command,
  published: typeof registryHasRelease = registryHasRelease): Promise<string | null> {
  await run("git", ["fetch", "origin", "main", "--tags"], repoDir);
  const git = (...args: string[]) => run("git", args, repoDir);
  for (const tag of await remoteReleaseTags(repoDir, run)) {
    if (compareReleaseVersions(tag.name, saved.lastTag) >= 0) break;
    const target = await releaseTagTarget(tag, git);
    if (!target?.boundary) continue;
    try { await git("merge-base", "--is-ancestor", saved.cut, target.boundary); }
    catch (error) { if ((error as { code?: number }).code === 1) continue; throw error; }
    const version = tag.name.slice(1);
    const pkg = await releasePackage(target.revision, git);
    if (pkg?.version === version && await published(pkg.name, version, target.revision)) return tag.name;
  }
  return null;
}
export async function changesSinceRelease(repoDir: string, tag: string, cut: string, run: typeof command = command, boundary?: string | null): Promise<ReleaseChange[]> {
  const git = (...args: string[]) => run("git", args, repoDir);
  const changes: ReleaseChange[] = [];
  const commits = (await git("log", "--first-parent", "--format=%H %s", `${boundary || tag}..${cut}`)).split("\n").filter(Boolean);
  for (const line of commits) {
    const space = line.indexOf(" "); const sha = line.slice(0, space); const subject = line.slice(space + 1);
    if (!/(\(#\d+\)|Merge pull request #\d+)/.test(subject)) continue;
    const files = (await git("diff", "--name-only", `${sha}^`, sha)).split("\n").filter(Boolean);
    changes.push({ subject, files });
  }
  return changes;
}
/** `bun` is the host bridge in a container, just as it is for the capture agent.
    Never infer host tools from the image's filesystem or dev dependencies. */
export async function captureTools(repoDir: string, run: typeof command = command): Promise<{ missing: string[]; chrome: string | null }> {
  const probe = String.raw`
    const fs = require("node:fs"), path = require("node:path"), os = require("node:os");
    const executable = p => { try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; } };
    const missing = ["pdftocairo"].filter(tool => !Bun.which(tool));
    let chrome = process.env.CHROME_BIN || ["/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find(executable);
    if (!chrome) { try { chrome = require("playwright-core").chromium.executablePath(); } catch {} }
    if (!chrome || !executable(chrome)) {
      if (!process.env.CHROME_BIN) {
        const cache = process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(os.homedir(), ".cache", "ms-playwright");
        try { chrome = fs.readdirSync(cache).filter(dir => /^chromium-/.test(dir)).sort((a,b) => b.localeCompare(a, undefined, {numeric:true})).flatMap(dir => ["chrome-linux64/chrome", "chrome-linux/chrome", "chrome-mac/Chromium.app/Contents/MacOS/Chromium", "chrome-win/chrome.exe"].map(p => path.join(cache, dir, p))).find(executable); } catch {}
      }
    }
    if (!chrome || !executable(chrome)) { missing.push("Chrome"); chrome = null; }
    console.log(JSON.stringify({ missing, chrome }));
  `;
  const value = JSON.parse(await run("bun", ["-e", probe], repoDir)) as { missing: string[]; chrome: string | null };
  if (!Array.isArray(value.missing) || value.missing.some(tool => !["pdftocairo", "Chrome"].includes(tool))
    || value.chrome !== null && typeof value.chrome !== "string" || !value.chrome && !value.missing.includes("Chrome")) throw new Error("capture tools could not be read");
  return value;
}
type ReleaseCheckVerdict = "green" | "red" | "pending";
interface ReleaseChecks {
  runs: { check_runs: { name: string; status: string; conclusion: string | null }[] };
  statuses: { statuses: { context: string; state: string }[] };
}
function checkVerdict(name: string, { runs, statuses }: ReleaseChecks): ReleaseCheckVerdict {
  const run = runs.check_runs.find(c => c.name === name);
  const status = statuses.statuses.find(c => c.context === name);
  if (run?.conclusion && !["success", "neutral", "skipped"].includes(run.conclusion) || status && ["failure", "error"].includes(status.state)) return "red";
  return run?.status === "completed" && ["success", "neutral", "skipped"].includes(run.conclusion ?? "") || status?.state === "success" ? "green" : "pending";
}
async function readReleaseChecks(repo: string, sha: string, run: typeof command): Promise<ReleaseChecks> {
  const runs = JSON.parse(await run("gh", ["api", `repos/${repo}/commits/${sha}/check-runs?per_page=100`]));
  const statuses = JSON.parse(await run("gh", ["api", `repos/${repo}/commits/${sha}/status?per_page=100`]));
  return { runs, statuses };
}
/** Only this known PR-only context can use merge evidence. Unknown contexts
    still wait on the release SHA, including a newly required push check. */
async function mergedRuntimeVerdict(repo: string, sha: string, run: typeof command): Promise<ReleaseCheckVerdict> {
  const workflow = Bun.YAML.parse(await run("gh", ["api", `repos/${repo}/contents/.github/workflows/bun-runtime.yml?ref=${sha}`,
    "--header", "Accept: application/vnd.github.raw+json"])) as { on?: string | string[] | Record<string, unknown>; jobs?: Record<string, { name?: string }> };
  const events = typeof workflow.on === "string" ? [workflow.on] : Array.isArray(workflow.on) ? workflow.on : Object.keys(workflow.on ?? {});
  const job = workflow.jobs?.["runtime-gate"];
  // Read the definition at each checked revision: restoring a push trigger
  // restores the requirement for a run on that revision, even before it starts.
  if (events.includes("push") || !events.includes("pull_request") || !job || job.name && job.name !== "runtime-gate") return "pending";
  const pulls = JSON.parse(await run("gh", ["api", `repos/${repo}/commits/${sha}/pulls?per_page=100`])) as {
    merged_at?: string | null; merge_commit_sha?: string; base?: { ref?: string; repo?: { full_name?: string } }; head?: { sha?: string };
  }[];
  const head = pulls.find(p => p.merged_at && p.merge_commit_sha === sha && p.base?.ref === "main"
    && p.base.repo?.full_name?.toLowerCase() === repo.toLowerCase())?.head?.sha;
  if (!head || !/^[a-f0-9]{40}$/.test(head)) return "pending";
  // Branch protection applies at merge time; also require the actual PR gate
  // so direct pushes and missing, pending or failed PR evidence cannot pass.
  return checkVerdict("runtime-gate", await readReleaseChecks(repo, head, run));
}
export async function requiredReleaseChecks(repo: string, commits: string[], run: typeof command = command): Promise<ReleaseCheckVerdict> {
  const branch = JSON.parse(await run("gh", ["api", `repos/${repo}/branches/main`])) as { protection?: { required_status_checks?: { contexts?: string[]; checks?: { context: string }[] } } };
  const required = [...new Set([...(branch.protection?.required_status_checks?.contexts ?? []), ...(branch.protection?.required_status_checks?.checks?.map(c => c.context) ?? [])])];
  let pending = false;
  for (const sha of [...new Set(commits)]) {
    const checks = await readReleaseChecks(repo, sha, run);
    for (const name of required) {
      let verdict = checkVerdict(name, checks);
      if (name === "runtime-gate" && !checks.runs.check_runs.some(c => c.name === name) && !checks.statuses.statuses.some(c => c.context === name)) {
        verdict = await mergedRuntimeVerdict(repo, sha, run);
      }
      if (verdict === "red") return "red";
      if (verdict === "pending") pending = true;
    }
  }
  return pending ? "pending" : "green";
}
export async function createReleasePipeline(request: CreatePipelineRequest, key: string, create = createPipelineFromRequest): Promise<string> {
  const digest = releaseRequestDigest(request);
  const result = await create(request, undefined, { creationRequest: { key, digest } });
  if (result.pipeline) return result.pipeline.id;
  // Only an oversized prompt's structured validation refusal proves this payload
  // cannot be admitted by a competing seat. A status or error string proves nothing.
  if (result.status === 400 && request.stages.some((stage, index) => typeof stage.prompt === "string"
    && stage.prompt.trim().length > MAX_STAGE_PROMPT_LENGTH
    && result.violations?.some(violation => violation.field === `stages[${index}].prompt`))) {
    throw new ReleaseValidationRefusal(digest, result.error ?? "release prompt refused");
  }
  throw new Error(result.error ?? "release pipeline refused");
}
function mergeActive(lane: Pipeline): boolean {
  return !!lane.delivery?.active || !!lane.merge
    && ["queued", "checking", "waiting-checks", "updating", "merging", "refreshing"].includes(lane.merge.state);
}

export function releaseControllerForSources(sources: SeatTickSources) {
  // The original preparation can retain a cancelled merge after ownership moves.
  // A comparison lane never owns the release, so it has no successor. A parked
  // preparation hands over like a finished one.
  const needsSuccessor = (lane: Pipeline) => !!lane.delivery && !lane.delivery.active && lane.delivery.disposition !== "comparison"
    && (lane.state === "completed" || lane.state === "closed"
      || (lane.state === "needs_decision" || lane.state === "paused") && lane.stages.some(stage => stage.id === "prepare"));
  const lanes = async (id?: string) => {
    const live = id && sources.pipelines().find(lane => lane.id === id);
    const direct = live && !needsSuccessor(live) ? [live] : null;
    const archived = direct ? undefined : await sources.archivedPipelinesAsync?.();
    const current = direct ?? sources.pipelines();
    let all: readonly ListLane[] | undefined;
    // Merge indexing needs only ownership. Fetch a release proof by id and
    // verify its selection again after any intervening forge requests.
    const detail = (row: ListLane | undefined) => {
      if (!row || !("archiveFacts" in row)) return row;
      const lane = findPipelineRecord(row.id);
      if (!lane || sources.archivedPipelines() !== archived) throw new Error("release archive changed");
      return lane;
    };
    let owners: ReturnType<typeof indexMergeSuccessors> | undefined;
    let deliveryOwners: ReturnType<typeof indexMergeSuccessors> | undefined;
    const retained = () => all ??= [...current, ...(archived ?? sources.archivedPipelines())];
    const resolve = (lane: Pipeline, forForgeProof = false): Pipeline => {
      if (!needsSuccessor(lane)) return lane;
      const parked = lane.state === "needs_decision" || lane.state === "paused";
      const row = mergeSuccessor(lane.state === "completed" ? lane : { ...lane, state: "completed" },
        forForgeProof || parked ? (deliveryOwners ??= indexMergeSuccessors(retained(), true)) : (owners ??= indexMergeSuccessors(retained())));
      if (!row || canonicalOrchestratorProject(row.project) !== canonicalOrchestratorProject(lane.project)) return lane;
      const successor = detail(row)!;
      // Only a reviewed successor can take a parked preparation through the normal merge proof.
      if (parked) {
        const reviewed = passedReleaseReview(successor);
        const receipt = successor.merge;
        if (successor.state !== "completed" || successor.delivery?.active || !reviewed || !commitSha.test(reviewed)) return lane;
        if (receipt && receipt.state !== "merged") return lane;
        if (receipt?.by === "auto-merge" && (receipt.reviewedHead !== reviewed
          || receipt.chain[0] !== reviewed || receipt.chain.at(-1) !== receipt.mergedHead)) return lane;
      }
      return successor;
    };
    return { current, find: (id: string) => current.find(lane => lane.id === id) ?? detail(retained().find(lane => lane.id === id)), resolve };
  };
  const ports: ReleasePorts = {
    now: sources.now, settings: project => sources.settings(project).release,
    observe: async (project, frozenCut) => {
      const repoDir = repoDirForProject(project, sources);
      if (!repoDir) throw new Error("release repository is unavailable");
      const seat = sources.seatFor(project).active;
      const src = seat ? sources.registry().conversation(seat.conversationId as never)?.generations.at(-1)?.path : null;
      if (!src) throw new Error("release waits for an active seat transcript");
      const git = (...args: string[]) => command("git", args, repoDir);
      await git("fetch", "origin", "main", "--tags");
      const main = await git("rev-parse", "origin/main");
      const pkg = await releasePackage(main, git);
      if (!pkg) return null;
      const tag = await readLatestReleaseTag(repoDir, command);
      const { name, version, at } = tag;
      const setting = { ...RELEASE_DEFAULTS, ...sources.settings(project).release };
      const isAncestor = async (a: string, b: string) => {
        try { await git("merge-base", "--is-ancestor", a, b); return true; }
        catch (error) { if ((error as { code?: number }).code === 1) return false; throw error; }
      };
      const ledger = viewerOwnProjectKeys().includes(project) ? ledgerDeployments(Number.MAX_SAFE_INTEGER) : null;
      const deployments: ReleaseDeployment[] = [];
      for (const d of ledger?.state === "ok" ? ledger.value : []) {
        if (d.phase === "succeeded" && d.terminal && await isAncestor(d.revision, main)) deployments.push({ revision: d.revision, at: Date.parse(d.updatedAt) });
      }
      const cut = frozenCut ? { revision: frozenCut } : await releaseCut(deployments, isAncestor, sources.now());
      const changes = cut ? await changesSinceRelease(repoDir, name, cut.revision, command, tag.boundary) : [];
      const registryHasTag = (await registryRelease(pkg.name, version))?.version === version;
      const repo = await command("gh", ["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"], repoDir);
      const snapshot = await lanes();
      let savedReleases: ReturnType<typeof readReleaseProject> | undefined;
      const releaseProject = () => savedReleases ??= readReleaseProject(project);
      const versionMismatch = pkg.version !== version;
      let releasePrs: MergedReleasePr[] = [];
      if (versionMismatch) {
        releasePrs = await mergedReleasePullRequests(repo, pkg.version, main, git);
      } else if (frozenCut) {
        // A correction can restore the tagged version before the first handoff.
        // Look up that preparation's branch so the landing can still be proved.
        const { live } = releaseProject();
        if (live?.cut === frozenCut && live.lastTag === name && live.phase !== "publish" && live.pipelineId) {
          const ref = snapshot.find(live.pipelineId)?.delivery?.target.branch;
          if (ref?.startsWith("refs/heads/") && ref.length > "refs/heads/".length) {
            releasePrs = await mergedReleasePullRequests(repo, { branch: ref.slice("refs/heads/".length), taggedVersion: version }, main, git);
          }
        }
      }
      let recovery: { commit: string; pr: number; cut: string | null } | null = null;
      let recoveryForPipeline: string | undefined;
      let recoveryOwnerId: string | undefined;
      let capturePipelineId: string | undefined;
      if (releasePrs.length) {
        const { live, history } = releaseProject();
        const recorded = versionMismatch ? [live, ...history] : [live];
        const proven: { commit: string; pr: number; cut: string; preparationId: string; ownerId: string }[] = [];
        for (const runRecord of recorded) {
          if (!runRecord || runRecord.lastTag !== name || !commitSha.test(runRecord.cut)) continue;
          const preparationId = runRecord.releasePipelineId ?? runRecord.pipelineId;
          const preparation = preparationId && snapshot.find(preparationId);
          if (!preparation || canonicalOrchestratorProject(preparation.project) !== project) continue;
          const mergeOwner = snapshot.resolve(preparation);
          const receipt = mergeOwner.merge;
          for (const releasePr of releasePrs) {
            // A numbered engine receipt binds the candidate before either route can prove the handoff.
            if (receipt?.state === "merged" && receipt.by === "auto-merge" && receipt.prNumber != null) {
              if (receipt.prNumber === releasePr.pr && receipt.mergeCommit === releasePr.commit
                && receipt.repository?.toLowerCase() === repo.toLowerCase() && receipt.mergedHead === releasePr.head
                && await proveReleasePrIdentity(repo, releasePr, runRecord.cut, project, preparation, mergeOwner, git)) {
                proven.push({ ...releasePr, cut: runRecord.cut, preparationId: preparation.id, ownerId: mergeOwner.id });
              }
              continue;
            }
            // Outside-merge receipts are written by the watcher after GitHub
            // reports MERGED, so they require the same content proof as a
            // receipt-free batch landing.
            const owner = snapshot.resolve(preparation, true);
            if (await proveForgeRelease(repoDir, repo, main, releasePr, runRecord.cut, project, preparation, owner)) {
              proven.push({ ...releasePr, cut: runRecord.cut, preparationId: preparation.id, ownerId: owner.id });
            }
          }
        }
        const unique = [...new Map(proven.map(proof => [`${proof.pr}:${proof.commit}:${proof.cut}:${proof.preparationId}`, proof])).values()];
        if (unique.length === 1) {
          const proof = unique[0]!;
          recovery = { commit: proof.commit, pr: proof.pr, cut: proof.cut };
          recoveryForPipeline = proof.preparationId;
          recoveryOwnerId = proof.ownerId;
          capturePipelineId = await releaseCapturePipeline(repoDir, proof.commit, proof.preparationId, proof.ownerId);
        } else if (versionMismatch && releasePrs.length === 1) {
          // Preserve the named missing-cut blocker when GitHub has a candidate
          // but no recorded preparation proves it.
          recovery = { commit: releasePrs[0]!.commit, pr: releasePrs[0]!.pr, cut: null };
        }
      }
      return { repoDir, src, recovery, recoveryForPipeline, capturePipelineId, policy: { now: sources.now(), enabled: setting.enabled, requested: false,
        tickEnabled: effectiveSeatTickSettings(sources.settings(project), sources.now(), SEAT_TICK_WAKE_INTERVAL_MS).enabled,
        mergeEnabled: mergeOnReviewEnabled(project),
        live: snapshot.current.some(p => {
          // A forge-proven successor can lack a local merge receipt. Both lanes belong to this handoff.
          if (p.delivery?.disposition === "comparison" || p.id === recoveryForPipeline || p.id === recoveryOwnerId
            || canonicalOrchestratorProject(p.project) !== project || p.state === "closed"
            || !/^(Release\s+(Delegatus|\d)|Реліз\s)/i.test(p.task)) return false;
          const preparation = p.stages.some(stage => stage.id === "prepare");
          if (!preparation && !p.stages.some(stage => isReleasePublishStage(stage))) return false;
          // Only the proven handoff above can retire a parked preparation.
          if (p.state !== "completed") return true;
          // Terminal publishers and merged preparations need no archive lookup.
          if (!preparation || p.merge?.state === "merged") return false;
          const lane = snapshot.resolve(p);
          const published = !lane.stages.some(stage => stage.id === "prepare")
            && lane.stages.some(stage => isReleasePublishStage(stage));
          if (lane.state !== "completed") return true;
          if (lane.merge?.state === "merged" || published) return false;
          if (mergeActive(lane)) return true;
          if (lane.merge?.state === "cancelled" || lane.merge?.state === "blocked" && lane.merge.reason === "the PR was closed") return false;
          const { history, retiredPreparations, supersededPreparations } = releaseProject();
          return !retiredPreparations?.includes(p.id) && !supersededPreparations?.includes(p.id)
            && !history.some(run => terminalReleasePreparation(run) === p.id);
        }),
        mainVersion: pkg.version, lastTag: { name, version, at, boundary: tag.boundary }, registryHasTag,
        checks: await requiredReleaseChecks(repo, [main, ...(cut ? [cut.revision] : [])]), hold: null,
        draining: !!activeDrain(), deploying: ledger?.state === "ok" && !!ledger.value[0] && !ledger.value[0].terminal,
        tools: (await captureTools(repoDir)).missing, minChanges: setting.minChanges, minGapHours: setting.minGapHours, changes, deployments, isAncestor } };
    },
    taskDone: (project, id) => loadTasksByIds(new Set([id])).some(task => task.id === id
      && canonicalOrchestratorProject(task.project) === project && task.status === "done"),
    supersedingTag: async (project, run) => {
      const repoDir = repoDirForProject(project, sources);
      if (!repoDir) throw new Error("release repository is unavailable");
      return supersedingReleaseTag(repoDir, run);
    },
    task: (project, run, adopted) => {
      if (adopted) {
        const existing = sources.tasks().find(t => t.id === adopted && canonicalOrchestratorProject(t.project) === project && t.status !== "done");
        if (!existing) throw new Error("requested release task is unavailable");
        return existing.id;
      }
      const outcome = mutateTasksFile(state => {
        const result = createTask(state.tasks, { project, text: run.request!.task, details: run.request!.spec, icon: "rocket", color: "amber", placement: "unplaced", findingKey: run.key, clientRequestId: run.key }, state.recentCreates, { allowBoardOverflow: true });
        return { state: result.ok && !result.replay ? { tasks: result.tasks, recentCreates: result.recentCreates } : undefined, result };
      });
      if (!outcome.ok) throw new Error(outcome.error);
      return outcome.task.id;
    },
    create: createReleasePipeline,
    lookup: key => pipelineDeliveryLookup({ requestKey: key })?.id ?? null,
    pipeline: async id => {
      const snapshot = await lanes(id);
      const saved = snapshot.find(id);
      const lane = saved ? snapshot.resolve(saved) : null;
      return lane ? { state: lane.state, merged: lane.merge?.state === "merged", mergeBy: lane.merge?.by,
        mergeActive: mergeActive(lane),
        mergeCancelled: lane.merge?.state === "cancelled",
        mergeStopReason: lane.merge?.state === "blocked" && lane.merge.reason === "the PR was closed" ? lane.merge.reason : null,
        mergeCommit: lane.merge?.mergeCommit, pr: lane.merge?.prNumber,
        declined: !!lane.decisionAnswers?.some(a => a.stageId === "publish" && /не випускати|decline|do not release/i.test(a.answer)) } : null;
    },
  };
  return productionReleaseController(ports);
}
