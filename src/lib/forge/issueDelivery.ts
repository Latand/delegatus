import { publicationLanguageHints } from "./publicationLanguage";
import fs from "node:fs";
import type { Pipeline } from "@/lib/pipelines/types";
import { statePath } from "@/lib/configDir";
import { writeJsonDurably } from "@/lib/state/durableJson";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { ForgeAppWriteRefused, type ForgeAppWriter } from "./appWrite";
import { githubReadBackoff } from "./githubReadFailure";
import type { ForgeCacheFile } from "./cache";
import { landedPullRequests } from "./landedPullRequests";
import { isMergeBatchHead, parseMergeBatchTitle } from "./mergeBatchTitle";
import type { CarriedBranchLanding, CarriedLandingHint } from "./batchLanding";
import { recordedLanePullRequest } from "./resolve";
import { normalizeWorkLinkInput, workLinkKey, MAX_WORK_LINKS, boundedRepository, type ForgeCacheView, type StoredWorkLink } from "./workLinks";

/** One durable outcome per lane and issue; no provider text is retained. */
export type IssueDelivery = {
  repository: string; number: number; mode: "close" | "part";
  pr: number; batch?: number; at: string;
  state: "pending" | "closed" | "already-closed" | "noted" | "reopened" | "skipped" | "refused";
  reason?: "not-an-issue" | "other-base" | "app-permission" | "github-unavailable";
  failures?: number; retryAt?: string;
  batchCommit?: string; batchAfter?: string; batchHead?: string;
};
const positive = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;
const date = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value));
export function isIssueDelivery(value: unknown): value is IssueDelivery {
  if (!value || typeof value !== "object") return false;
  const row = value as IssueDelivery;
  return boundedRepository(row.repository) && positive(row.number) && positive(row.pr) && (row.batch === undefined || positive(row.batch))
    && ["close", "part"].includes(row.mode) && date(row.at)
    && ["pending", "closed", "already-closed", "noted", "reopened", "skipped", "refused"].includes(row.state)
    && (row.reason === undefined || ["not-an-issue", "other-base", "app-permission", "github-unavailable"].includes(row.reason))
    && (row.failures === undefined || (Number.isSafeInteger(row.failures) && row.failures >= 0))
    && (row.retryAt === undefined || date(row.retryAt))
    && (row.batchCommit === undefined || (typeof row.batchCommit === "string" && /^[0-9a-f]{40}$/i.test(row.batchCommit)))
    && (row.batchAfter === undefined || (typeof row.batchAfter === "string" && /^[0-9a-f]{40}$/i.test(row.batchAfter)))
    && (row.batchHead === undefined || (typeof row.batchHead === "string" && /^[0-9a-f]{40}$/i.test(row.batchHead)));
}
export const issueDeliveryFinal = (row: IssueDelivery) => row.state !== "pending";
const canonical = (repo: string, cache: ForgeCacheView) => (cache.repository(repo)?.canonical ?? repo).toLowerCase();
const titleReference = (text: string) => {
  const line = text.split(/\r?\n/, 1)[0]!.trim();
  return /^(?:Issue\s+)?((?:[\w.-]+\/[\w.-]+)?#\d+)(?=$|[\s:–—-])/i.exec(line)?.[1]
    ?? /\((#\d+)\)$/.exec(line)?.[1] ?? null;
};
type PullRequestOf = (lane: Pipeline) => { repository: string; number: number } | null;

function titleWorkLink(task: string, repository: string) {
  const raw = titleReference(task);
  const normalized = raw && normalizeWorkLinkInput(raw, { repository });
  return normalized && normalized.ok ? normalized.link : null;
}

function titleNamesLane(title: NonNullable<ReturnType<typeof titleWorkLink>>, lane: Pipeline, cache: ForgeCacheView): boolean {
  const pr = recordedLanePullRequest(lane);
  return pr?.number === title.number && canonical(pr.repository, cache) === canonical(title.repository, cache);
}

/** A title can carry a prior PR onto a newly claimed branch only when the
 * recorded PR on that branch owner proves the same repository and number. */
export function titleNamedPreviousPullRequest(lane: Pipeline, repository: string, previous: Pipeline | null,
  cache: ForgeCacheView): number | null {
  if (!previous) return null;
  const title = titleWorkLink(lane.task, repository);
  return title && titleNamesLane(title, previous, cache) ? title.number : null;
}

function titlePredecessor(lane: Pipeline, title: ReturnType<typeof titleWorkLink>, repository: string,
  cache: ForgeCacheView, history: () => readonly Pipeline[]): Pipeline | undefined {
  if (!title || !lane.taskIds.length || canonical(title.repository, cache) !== canonical(repository, cache)) return undefined;
  const createdAt = Date.parse(lane.createdAt);
  return history().find(other => {
    if (other.id === lane.id || !(Date.parse(other.createdAt) < createdAt)
      || !other.taskIds.some(id => lane.taskIds.includes(id))) return false;
    return titleNamesLane(title, other, cache);
  });
}

/** Pure creation rule. A cache-known PR can only name a predecessor. */
export function creationIssueLinks(lane: Pipeline, options: {
  repository: string | null; cache: ForgeCacheView | (() => ForgeCacheView);
  lanes: readonly Pipeline[] | (() => readonly Pipeline[]);
  predecessorId?: string; predecessor?: (id: string) => Pipeline | null;
  previousDelivery?: () => Pipeline | null;
}): StoredWorkLink[] {
  const { repository } = options;
  if (!repository) return [];
  const previousDelivery = options.previousDelivery?.();
  if (!titleReference(lane.task) && !options.predecessorId && !previousDelivery) return [];
  const cache = typeof options.cache === "function" ? options.cache() : options.cache;
  const lanes = () => typeof options.lanes === "function" ? options.lanes() : options.lanes;
  const repo = canonical(repository, cache);
  const link = titleWorkLink(lane.task, repository);
  const view = link && cache.repository(link.repository);
  const kind = link && (view?.pr(link.number) ? "pr" : view?.isIssue(link.number) ? "issue" : null);
  const previousNamed = link && kind !== "issue" && previousDelivery && titleNamesLane(link, previousDelivery, cache);
  const namedPredecessor = (previousNamed ? previousDelivery : undefined)
    ?? (kind === "issue" ? undefined : titlePredecessor(lane, link, repository, cache, lanes));
  const predecessor = options.predecessorId ? (options.predecessor ? options.predecessor(options.predecessorId) : lanes().find(p => p.id === options.predecessorId))
    : namedPredecessor ?? previousDelivery;
  const partial = !!(options.predecessorId || predecessor || previousDelivery);
  // A predecessor's closure authority belongs to its own delivery.
  const links: StoredWorkLink[] = (predecessor?.workLinks ?? []).filter(l => l.kind !== "pr" && canonical(l.repository, cache) === repo)
    .map(l => ({ ...l, part: true }));
  if (link && kind !== "pr" && !namedPredecessor && !(predecessor && titleNamesLane(link, predecessor, cache))
    && canonical(link.repository, cache) === repo && !links.some(l => l.number === link.number)) {
    links.push({ ...link, kind, addedAt: lane.createdAt, addedBy: "agent", ...(partial ? { part: true } : {}) });
  }
  return links.slice(0, MAX_WORK_LINKS);
}

/** A lane delivers the issues attached to the lane itself. A link on its board
 * task delivers nothing (#4928); a PR's closing keyword is GitHub's to act on. */
export function deliveredIssues(lane: Pipeline, repository: string, cache: ForgeCacheView): StoredWorkLink[] {
  const links = new Map<string, StoredWorkLink>();
  const deliveryRepo = canonical(repository, cache);
  for (const link of lane.workLinks ?? []) {
    const repo = canonical(link.repository, cache);
    if (link.kind === "pr" || repo !== deliveryRepo || cache.repository(repo)?.pr(link.number)) continue;
    links.set(workLinkKey(repo, link.number), { ...link, repository: repo });
  }
  return [...links.values()];
}

export type LaneLanding = { repository: string; pr: number; batch?: number; at: string };
type LandingOwnership = Pick<LaneLanding, "repository" | "pr"> & { latestAt: number };
// Retain one derived index, replaced with the immutable forge snapshot. Warm
// controller ticks never rescan the entire retained PR history.
let landingMemo: { data: ForgeCacheFile; index: Map<string, LaneLanding> } | undefined;
function landingIndex(data: ForgeCacheFile): ReadonlyMap<string, LaneLanding> {
  if (landingMemo?.data === data) return landingMemo.index;
  const index = new Map(landedPullRequests(data).map(p => [workLinkKey(p.repository, p.number), {
    repository: p.repository, pr: p.number, at: p.at, ...(p.batch ? { batch: p.batch } : {}),
  }]));
  landingMemo = { data, index };
  return index;
}

/** One index per sweep, shared with the Done projector. */
export function laneLanding(lane: Pipeline, cache: ReadonlyMap<string, LaneLanding>, prOf: PullRequestOf): LaneLanding | null {
  const pr = prOf(lane);
  if (!pr) return null;
  const found = cache.get(workLinkKey(pr.repository, pr.number));
  if (found) return found;
  return lane.merge?.state === "merged" && date(lane.merge.mergedAt)
    ? { repository: pr.repository, pr: pr.number, at: lane.merge.mergedAt } : null;
}

function deliveryOwner(lane: Pipeline) {
  const delivery = lane.delivery;
  return delivery?.disposition === "owner" && delivery.ownerId === lane.id ? delivery : null;
}

/** Several lanes may have owned the same branch and point at the same PR. */
function supersededAtLanding(owner: NonNullable<Pipeline["delivery"]>, landing: LandingOwnership, other: Pipeline, prOf: PullRequestOf): boolean {
  const delivery = deliveryOwner(other);
  if (!delivery || delivery.epoch <= owner.epoch
    || delivery.target.repository !== owner.target.repository || delivery.target.branch !== owner.target.branch) return false;
  const claim = delivery.journal.find(entry => entry.epoch === delivery.epoch && (entry.kind === "claim" || entry.kind === "takeover"));
  if (!(Date.parse(claim?.at ?? other.createdAt) <= landing.latestAt)) return false;
  const pr = prOf(other);
  return pr?.number === landing.pr && pr.repository === landing.repository;
}

/** Called by the sole sweep slot, after the Viewer has taken its release fence.
 * Invalid state refuses settlement instead of resetting the rollout boundary. */
export function issueDeliverySince(now: number, file = statePath("issue-delivery.json")): string {
  try {
    const row = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!date(row.since)) throw new Error("Invalid issue delivery boundary");
    return row.since;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const since = new Date(now).toISOString();
    writeJsonDurably(file, { since });
    return since;
  }
}

export interface IssueDeliveryPorts {
  now(): number;
  since(): string;
  loadPipelines(): readonly Pipeline[];
  loadTaskHistory?(taskIds: readonly string[]): readonly Pipeline[];
  hasArchivedOwner?(target: NonNullable<Pipeline["delivery"]>["target"], epoch: number, matches: (lane: Pipeline) => boolean): boolean;
  repositoryOf(lane: Pipeline): string | null;
  pullRequestOf: PullRequestOf;
  cache(): { data: ForgeCacheFile; view: ForgeCacheView };
  run(args: string[]): Promise<string>;
  /** Commit graph reads use a separate contents-read App token. */
  readLanding?(args: string[]): Promise<string>;
  carriedLanding?(lane: Pipeline, repository: string, pr: number, base: string, head: string, hint: CarriedLandingHint): Promise<CarriedBranchLanding>;
  write: ForgeAppWriter;
  mutate(id: string, change: (live: Pipeline) => boolean): Promise<boolean>;
  inspectTitle(title: string): Promise<boolean>;
  prepareRead?(): Promise<void>;
}
class DeliveryChanged extends Error {}
class DeliverySuperseded extends Error {}
const keyOf = (row: Pick<IssueDelivery, "repository" | "number">) => workLinkKey(row.repository, row.number);
const json = async (ports: IssueDeliveryPorts, route: string, extra: string[] = []) => JSON.parse(await ports.run(["api", route, ...extra]));
const notFound = (error: unknown) => /\b404\b/.test(String((error as { stderr?: unknown })?.stderr ?? error));

/** Independent of publication, merge and task completion. At most ten issues
 * incur I/O per pass. Each production gh call has a 30 second deadline. */
export async function sweepIssueDelivery(ports: IssueDeliveryPorts): Promise<void> {
  return withViewerOperation("forge.sweep", async () => {
    const since = Date.parse(ports.since());
    await ports.prepareRead?.();
    const lanes = ports.loadPipelines();
    const snapshot = ports.cache();
    const identity = (row: Pick<IssueDelivery, "repository" | "number">) => workLinkKey(canonical(row.repository, snapshot.view), row.number);
    const landings = landingIndex(snapshot.data);
    const prOf: PullRequestOf = lane => {
      const pr = ports.pullRequestOf(lane);
      return pr ? { ...pr, repository: canonical(pr.repository, snapshot.view) } : null;
    };
    const ownerPrOf: PullRequestOf = lane => {
      const pr = recordedLanePullRequest(lane);
      return pr ? { ...pr, repository: canonical(pr.repository, snapshot.view) } : prOf(lane);
    };
    const isSuccessor = (lane: Pipeline, repository: string, rows: readonly Pipeline[]) =>
      !!lane.refreshOf || (deliveryOwner(lane)?.epoch ?? 0) > 1
      || !!titlePredecessor(lane, titleWorkLink(lane.task, repository), repository, snapshot.view,
        () => ports.loadTaskHistory?.(lane.taskIds) ?? rows);
    const legacySuccessorAtLanding = (predecessor: Pipeline, link: StoredWorkLink, landing: LandingOwnership,
      rows: readonly Pipeline[]) => {
      if (predecessor.delivery) return false;
      const predecessorPr = ownerPrOf(predecessor);
      const branch = predecessor.branch.startsWith("refs/heads/") ? predecessor.branch : `refs/heads/${predecessor.branch}`;
      if (!predecessorPr || predecessorPr.number !== landing.pr || predecessorPr.repository !== landing.repository) return false;
      return rows.some(other => {
        const owner = deliveryOwner(other);
        const predecessorRepository = ports.repositoryOf(predecessor);
        if (!owner || Date.parse(other.createdAt) <= Date.parse(predecessor.createdAt)
          || owner.target.branch !== branch || !predecessorRepository
          || canonical(owner.target.repository, snapshot.view) !== canonical(predecessorRepository, snapshot.view)) return false;
        const claim = owner.journal.find(entry => entry.epoch === owner.epoch && (entry.kind === "claim" || entry.kind === "takeover"));
        if (Date.parse(claim?.at ?? other.createdAt) > landing.latestAt) return false;
        const title = titleWorkLink(other.task, landing.repository);
        if (!title || !titleNamesLane(title, predecessor, snapshot.view)) return false;
        const successorLink = deliveredIssues(other, landing.repository, snapshot.view)
          .find(candidate => keyOf(candidate) === keyOf(link));
        return successorLink?.part === true;
      });
    };
    // A pending or refused receipt whose issue the lane does not carry owes
    // nothing: a task-level delivery recorded before #4928, or a detached link.
    // It is dropped, so attaching the issue to the lane later still delivers it.
    const owedBy = (lane: Pipeline) => (row: IssueDelivery) => (row.state !== "pending" && row.state !== "refused")
      || !!lane.workLinks?.some(link => link.kind !== "pr" && identity(link) === identity(row));
    for (const lane of lanes) {
      if (lane.issueDelivery?.every(owedBy(lane)) ?? true) continue;
      await ports.mutate(lane.id, live => {
        live.issueDelivery = live.issueDelivery?.filter(owedBy(live));
        return true;
      });
    }
    const landed = lanes.flatMap(lane => {
      const repository = ports.repositoryOf(lane);
      if (!repository) return [];
      let landing = laneLanding(lane, landings, prOf);
      const pr = prOf(lane);
      if (!landing && pr && snapshot.view.repository(pr.repository)?.pr(pr.number)?.state === "closed" && date(lane.closedAt)) {
        // Closing a work PR can precede its carrier landing and rollout.
        // The authoritative merge time below decides whether it is backfill.
        landing = { repository: pr.repository, pr: pr.number, at: new Date(Math.max(Date.parse(lane.closedAt!), since)).toISOString() };
      }
      // A work PR's merge time can precede its carrier's landing. Keep old
      // candidates until the authoritative default-branch carrier is read;
      // the cutoff below is applied to that delivery time.
      return landing ? [{ lane, landing, repository }] : [];
    });
    const candidates = landed.flatMap(({ lane, landing, repository }) => {
      let successor: boolean | undefined;
      return deliveredIssues(lane, repository, snapshot.view).flatMap(link => {
        const prior = lane.issueDelivery?.find(row => identity(row) === keyOf(link));
        if (prior && issueDeliveryFinal(prior)) return [];
        const part = link.part ?? (successor ??= isSuccessor(lane, repository, lanes));
        return [{ lane, landing, link, part, prior }];
      });
    });
    // Oldest attempts go first so waiting full deliveries cannot starve
    // partials. Full deliveries win ties; completed full receipts guard reopens.
    const previousAttempt = (candidate: typeof candidates[number]) => candidate.prior ? Date.parse(candidate.prior.at) : 0;
    candidates.sort((a, b) => previousAttempt(a) - previousAttempt(b) || Number(a.part) - Number(b.part));
    let work = 0;
    for (const { lane, landing, link, part, prior } of candidates) {
      const key = keyOf(link);
      const mode = part ? "part" : "close";
      const held = prior?.mode === mode ? prior : undefined;
      if (held?.retryAt && Date.parse(held.retryAt) > ports.now()) continue;
      if (work++ >= 10) break;
      const owner = deliveryOwner(lane);
      let verifiedLanding: LandingOwnership | undefined;
      let headFence: { head: string; fromKnown: boolean } | undefined;
      // Revalidate after every await, including credential minting. No store
      // lock is held across a network call and detached links confer no write.
      const current = (savingSuperseded = false) => {
        const rows = ports.loadPipelines();
        const live = rows.find(p => p.id === lane.id);
        const repo = live && ports.repositoryOf(live);
        if (!live || !repo || canonical(repo, snapshot.view) !== canonical(landing.repository, snapshot.view)) throw new DeliveryChanged();
        const pr = ports.pullRequestOf(live);
        if (!pr || pr.number !== landing.pr || canonical(pr.repository, snapshot.view) !== canonical(landing.repository, snapshot.view)) throw new DeliveryChanged();
        const liveOwner = deliveryOwner(live);
        if (owner && (!liveOwner || liveOwner.epoch !== owner.epoch || liveOwner.target.repository !== owner.target.repository
          || liveOwner.target.branch !== owner.target.branch)) throw new DeliveryChanged();
        if (headFence) {
          const known = live.merge?.reviewedHead || live.lastPassedCommit || undefined;
          if (headFence.fromKnown ? known !== headFence.head : known && known !== headFence.head) throw new DeliveryChanged();
        }
        const links = deliveredIssues(live, repo, snapshot.view);
        const liveLink = links.find(l => keyOf(l) === key);
        if (!liveLink || (liveLink.part ?? isSuccessor(live, repo, rows)) !== part) throw new DeliveryChanged();
        const row = live.issueDelivery?.find(r => identity(r) === key);
        if (row && issueDeliveryFinal(row)) throw new DeliveryChanged();
        if (verifiedLanding && liveOwner) {
          const verified = verifiedLanding;
          const matches = (other: Pipeline) => supersededAtLanding(liveOwner, verified, other, ownerPrOf);
          const superseded = rows.some(matches) || !!ports.hasArchivedOwner?.(liveOwner.target, liveOwner.epoch, matches);
          if (superseded && !savingSuperseded) throw new DeliverySuperseded();
          if (!superseded && savingSuperseded) throw new DeliveryChanged();
        } else if (verifiedLanding && !liveOwner) {
          const superseded = legacySuccessorAtLanding(live, link, verifiedLanding, rows);
          if (superseded && !savingSuperseded) throw new DeliverySuperseded();
          if (!superseded && savingSuperseded) throw new DeliveryChanged();
        } else if (savingSuperseded) throw new DeliveryChanged();
        return live;
      };
      let receipt: IssueDelivery = { repository: link.repository, number: link.number, mode, pr: landing.pr, ...(landing.batch ? { batch: landing.batch } : {}), at: new Date(ports.now()).toISOString(), state: "pending", failures: held?.failures ?? 0 };
      if (!receipt.batch && held?.pr === landing.pr && held.batch) receipt.batch = held.batch;
      if (held?.pr === landing.pr) {
        if (held.batchCommit) receipt.batchCommit = held.batchCommit;
        if (held.batchAfter) receipt.batchAfter = held.batchAfter;
        if (held.batchHead) receipt.batchHead = held.batchHead;
      }
      const save = async (savingSuperseded = false) => { await ports.mutate(lane.id, live => {
        current(savingSuperseded);
        live.issueDelivery = [...(live.issueDelivery ?? []).filter(row => identity(row) !== key), { ...receipt }];
        return true;
      }); };
      const read = async (route: string, extra: string[] = []) => { current(); const result = await json(ports, route, extra); current(); return result; };
      const write = async (args: string[]) => { current(); await ports.write(args, receipt.repository, () => { current(); }); current(); };
      try {
        await save(); current();
        let primary = await read(`repos/${receipt.repository}/pulls/${receipt.batch ?? receipt.pr}`);
        // A stored carrier without a reviewed head is only a retry hint
        // unless the native batch index independently names it.
        if (receipt.batch && (receipt.batchHead || receipt.batch !== landing.batch || !isMergeBatchHead(primary.head?.ref ?? ""))) {
          const owner = current();
          const known = owner.merge?.reviewedHead || owner.lastPassedCommit || undefined;
          const head = known ?? (await read(`repos/${receipt.repository}/pulls/${receipt.pr}`)).head?.sha;
          if (!receipt.batchHead || head !== receipt.batchHead
            || primary.state === "closed" && !primary.merged_at) {
            delete receipt.batch; delete receipt.batchCommit; delete receipt.batchAfter; delete receipt.batchHead;
            primary = await read(`repos/${receipt.repository}/pulls/${receipt.pr}`);
          }
        }
        let verifiedCarried = false;
        const carried = async (hint: CarriedLandingHint = { commit: receipt.batchCommit, after: receipt.batchAfter }) => {
          const original = receipt.batch ? await read(`repos/${receipt.repository}/pulls/${receipt.pr}`) : primary;
          if (original.state !== "closed") throw new Error("Batch work PR is invalid");
          const owner = current();
          const known = owner.merge?.reviewedHead || owner.lastPassedCommit || undefined;
          const head = known ?? original.head?.sha ?? "";
          if (typeof head !== "string" || !/^[0-9a-f]{40}$/i.test(head)) throw new Error("Reviewed batch head is invalid");
          headFence = { head, fromKnown: !!known };
          const found = await ports.carriedLanding?.(owner, receipt.repository, receipt.pr,
            original.base?.repo?.default_branch ?? "", head, hint);
          current();
          const live = current();
          const liveHead = live.merge?.reviewedHead || live.lastPassedCommit || undefined;
          if (liveHead ? liveHead !== head : (await read(`repos/${receipt.repository}/pulls/${receipt.pr}`)).head?.sha !== head) throw new DeliveryChanged();
          if (!found || found.state === "waiting") {
            if (hint.carrier) throw new Error("Merged batch lacks reviewed delivery proof");
            if (found?.batch) receipt.batch = found.batch;
            if (found?.commit || found?.batch) receipt.batchHead = head; else delete receipt.batchHead;
            if (found?.commit) receipt.batchCommit = found.commit; else delete receipt.batchCommit;
            if (found?.after) receipt.batchAfter = found.after; else delete receipt.batchAfter;
            if (found?.unproven) throw new Error("Merged batch lacks reviewed delivery proof");
            receipt.failures = 0; receipt.retryAt = new Date(ports.now() + 300_000).toISOString();
            await save(); return false;
          }
          if (hint.carrier && (found.batch !== hint.carrier.number || found.commit !== hint.commit?.toLowerCase())) throw new Error("Batch carrier changed");
          primary = await read(`repos/${receipt.repository}/pulls/${found.batch}`);
          if (primary.number !== found.batch || primary.merged_at !== found.mergedAt
            || hint.carrier && (primary.merge_commit_sha !== hint.carrier.merge_commit_sha || primary.base?.ref !== hint.carrier.base?.ref
              || primary.base?.ref !== primary.base?.repo?.default_branch)) throw new Error("Batch carrier changed");
          receipt.batch = found.batch;
          if (!hint.carrier) {
            receipt.batchHead = head;
            receipt.batchCommit = found.commit; delete receipt.batchAfter;
          }
          verifiedCarried = true;
          return true;
        };
        if (!primary.merged_at && !receipt.batch && primary.state === "closed") {
          if (!await carried()) continue;
        }
        // A runner batch receipt may precede the forge cache. Its verified
        // landing commit identifies the integration PR without scanning history.
        const workMergeCommit = current().merge?.mergeCommit ?? primary.merge_commit_sha;
        if (!receipt.batch && typeof workMergeCommit === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(workMergeCommit)
          && (!primary.merged_at || primary.base?.ref !== primary.base?.repo?.default_branch)) {
          const associated = await read(`repos/${receipt.repository}/commits/${workMergeCommit}/pulls?per_page=100`);
          if (!Array.isArray(associated)) throw new Error("Invalid landing PRs");
          const carrier = associated.find(p => positive(p.number) && p.base?.ref === p.base?.repo?.default_branch
            && p.number !== receipt.pr && (p.state === "open" || p.merged_at));
          if (carrier) {
            const candidate = await read(`repos/${receipt.repository}/pulls/${carrier.number}`);
            if (candidate.number !== carrier.number || candidate.base?.ref !== candidate.base?.repo?.default_branch) throw new Error("Default-branch carrier changed");
            if (!candidate.merged_at) {
              receipt.retryAt = new Date(ports.now() + 300_000).toISOString();
              await save(); continue;
            }
            if (!await carried({ commit: workMergeCommit, carrier: candidate })) continue;
          }
        }
        if (!primary.merged_at) {
          receipt.retryAt = new Date(ports.now() + 300_000).toISOString();
          await save(); continue;
        }
        if (receipt.batch && !verifiedCarried && (receipt.batchHead || !isMergeBatchHead(primary.head?.ref ?? ""))) {
          if (!await carried()) continue;
        }
        if (receipt.batch && !verifiedCarried && isMergeBatchHead(primary.head?.ref ?? "")
          && !parseMergeBatchTitle(primary.title).includes(receipt.pr)) throw new Error("Batch membership unconfirmed");
        if (!date(primary.merged_at) || !primary.base?.ref || !primary.base?.repo?.default_branch) throw new Error("Invalid landing record");
        const mergedAt = Date.parse(primary.merged_at);
        let latestLandingAt = mergedAt;
        if (primary.base.ref === primary.base.repo.default_branch && mergedAt < since) { receipt.state = "skipped"; await save(); continue; }
        if (primary.base.ref !== primary.base.repo.default_branch) {
          const rawCommit = primary.merge_commit_sha;
          if (typeof rawCommit !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(rawCommit)) throw new Error("Invalid batch merge commit");
          const commit = rawCommit.toLowerCase();
          current();
          const proof = JSON.parse(await (ports.readLanding ?? ports.run)(["api",
            `repos/${receipt.repository}/compare/${commit}...${encodeURIComponent(primary.base.repo.default_branch)}?per_page=1`,
            "--jq", "{base_commit:{sha:.base_commit.sha},merge_base_commit:{sha:.merge_base_commit.sha}}"]));
          current();
          if (proof.base_commit?.sha !== commit || typeof proof.merge_base_commit?.sha !== "string"
            || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(proof.merge_base_commit.sha)) throw new Error("Invalid batch landing proof");
          if (proof.merge_base_commit.sha !== commit) {
            receipt.retryAt = new Date(ports.now() + 300_000).toISOString();
            await save(); continue;
          }
          // Ancestry only proves the commit reached the default branch by
          // this observation. A claim in the intervening window fences the
          // earlier owner too, since it may have preceded the actual landing.
          latestLandingAt = ports.now();
        }
        if (mergedAt < since) { receipt.state = "skipped"; await save(); continue; }
        verifiedLanding = { repository: landing.repository, pr: landing.pr, latestAt: latestLandingAt };
        current();
        const route = `repos/${receipt.repository}/issues/${receipt.number}`;
        let issue;
        try { issue = await read(route); } catch (error) {
          if (!notFound(error)) throw error;
          receipt.state = "skipped"; receipt.reason = "not-an-issue"; await save(); continue;
        }
        if (issue.pull_request) { receipt.state = "skipped"; receipt.reason = "not-an-issue"; await save(); continue; }
        if (!["open", "closed"].includes(issue.state)) throw new Error("Invalid issue state");
        if (mode === "close" && issue.state === "closed") { receipt.state = "already-closed"; await save(); continue; }
        let reopened = false;
        const fullDelivered = () => ports.loadPipelines().some(p => p.issueDelivery?.some(r => identity(r) === key && r.mode === "close" && ["closed", "already-closed"].includes(r.state)));
        if (mode === "part" && issue.state === "closed" && !fullDelivered()) {
          const [owner, name] = receipt.repository.split("/");
          const result = await read("graphql", ["-f", "query=query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){timelineItems(last:1,itemTypes:[CLOSED_EVENT]){nodes{... on ClosedEvent{closer{... on PullRequest{number repository{nameWithOwner}}}}}}}}}", "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${receipt.number}`]);
          if (result.errors || !result.data?.repository?.issue?.timelineItems?.nodes) throw new Error("Issue closer unavailable");
          const closer = result.data.repository.issue.timelineItems.nodes.at(-1)?.closer;
          if (closer && [receipt.pr, receipt.batch].includes(closer.number) && canonical(closer.repository?.nameWithOwner ?? "", snapshot.view) === receipt.repository && !fullDelivered()) {
            await write(["api", route, "--method", "PATCH", "-f", "state=open"]);
            const verified = await read(route);
            if (verified.state !== "open") throw new Error("Reopen unconfirmed");
            reopened = true;
          }
        }
        const target = receipt.batch ? `#${receipt.batch} (carrying #${receipt.pr})` : `#${receipt.pr}`;
        let note = `Landed in ${target}.`;
        if (mode === "part") {
          const titled = receipt.batch ? await read(`repos/${receipt.repository}/pulls/${receipt.pr}`) : primary;
          const title = typeof titled.title === "string" ? titled.title : "";
          const safe = title && !publicationLanguageHints("title", title).length && await ports.inspectTitle(title); current();
          note = `Part of this issue landed in ${target}${safe ? `: ${title}` : "."}`;
        }
        // gh 2.45 emits one JSON page per line with --jq @json.
        current();
        const rawComments = await ports.run(["api", `${route}/comments?since=${encodeURIComponent(primary.merged_at)}&per_page=100`, "--paginate", "--jq", "@json"]);
        current();
        const pages = rawComments.split("\n").filter(line => line.trim()).map(line => JSON.parse(line));
        if (!pages.length || !pages.every(Array.isArray)) throw new Error("Invalid comments");
        if (!pages.flat().some(c => c.body === note && date(c.created_at) && Date.parse(c.created_at) >= Date.parse(primary.merged_at))) {
          await write(["api", `${route}/comments`, "--method", "POST", "-f", `body=${note}`]);
        }
        if (mode === "close") {
          await write(["api", route, "--method", "PATCH", "-f", "state=closed", "-f", "state_reason=completed"]);
          const verified = await read(route);
          if (verified.state !== "closed" || verified.state_reason !== "completed") throw new Error("Close unconfirmed");
          receipt.state = "closed";
        } else receipt.state = reopened ? "reopened" : "noted";
        await save();
      } catch (error) {
        if (error instanceof DeliveryChanged) continue;
        if (error instanceof DeliverySuperseded) {
          receipt.state = "skipped";
          try { await save(true); } catch (changed) { if (!(changed instanceof DeliveryChanged)) throw changed; }
          continue;
        }
        const failures = (held?.failures ?? 0) + 1;
        const refused = error instanceof ForgeAppWriteRefused;
        receipt = { ...receipt, state: refused || failures >= 3 ? "refused" : "pending", failures,
          reason: refused ? "app-permission" : "github-unavailable", retryAt: new Date(ports.now() + githubReadBackoff(failures)).toISOString() };
        try { await save(); } catch (changed) { if (!(changed instanceof DeliveryChanged || changed instanceof DeliverySuperseded)) throw changed; }
      }
    }
  });
}

export function issueDeliverySeatSignals(lanes: readonly Pipeline[], project: string, resolve: (key: string) => string = key => key): Array<{ id: string; label: string; actionable: true }> {
  return lanes.filter(p => resolve(p.project) === project).flatMap(p => (p.issueDelivery ?? []).filter(r => r.state === "refused").map(r => ({
    id: `issue-delivery:${p.id}:${keyOf(r)}`, actionable: true as const,
    label: `Issue ${r.repository}#${r.number} delivery from PR #${r.pr} needs attention: ${r.reason}.`,
  })));
}

/** Own issue links keep a completed lane hot for at most thirty days. */
export function issueDeliveryHoldsArchive(lane: Pipeline, now: number): boolean {
  return lane.state === "completed" && !!lane.closedAt && now - Date.parse(lane.closedAt) < 30 * 86400_000
    && ((lane.issueDelivery ?? []).some(row => !issueDeliveryFinal(row))
      || (lane.workLinks ?? []).some(l => l.kind !== "pr" && !lane.issueDelivery?.some(r => keyOf(r) === keyOf(l) && issueDeliveryFinal(r))));
}
