import { reportIdTokens } from "@/lib/bridge/reportCardRefs";
import type { BridgeReportCompleteV1, BridgeStoredReportClass } from "@/lib/bridge/types";
import { findPipelineRecord, loadPipelinesForTask } from "@/lib/pipelines/store";
import type { Pipeline, PipelineStage, PipelineStageAttempt } from "@/lib/pipelines/types";
import { canonicalProject, recordedProjectRemote } from "@/lib/projects/aliases";
import { prototypeTelegramLink, taskTelegramLink } from "@/lib/prototypeReview/telegramLink";
import type { PrototypeReviewRound } from "@/lib/prototypeReview/types";
import { loadTasksByIds } from "@/lib/tasks/store";
import type { BoardTask } from "@/lib/tasks/types";
import { forgeCacheView } from "./cache";
import { pipelineWorkLinks, taskWorkLinks } from "./resolve";
import { githubRepositoryOfRemote, workLinkKey, type WorkLink } from "./workLinks";

/*
 * What a Telegram publication is about: its pull request, or its Delegatus
 * page while no pull request is known, and the revision its review judged.
 * One resolver answers for the visible line on a decision form, the line on an
 * owner-private report and the record a later reply is joined to. It reads
 * local stores and the forge cache only.
 *
 * Every field is for the owner and the project seats. A caller that writes to
 * a chat other people can read prints none of it.
 */
export interface PublicationReference {
  taskId: string | null;
  pipelineId: string | null;
  pr: Pick<WorkLink, "number" | "url" | "state"> | null;
  /** The review or task page, only while there is no single pull request. */
  link: string | null;
  /** The commit a review of this publication's lane judged. */
  revision: string | null;
}

type PullRequest = Pick<WorkLink, "key" | "number" | "url" | "state">;

const shownPullRequest = (pr: PullRequest | null): PublicationReference["pr"] =>
  pr && { number: pr.number, url: pr.url, state: pr.state };

/** The only pull request, else the only one still open. Any other choice among
 * several would be a guess, so none is made. */
function uniquePullRequest(links: readonly WorkLink[]): PullRequest | null {
  const prs = [...new Map(links.filter(link => link.kind === "pr").map(link => [link.key, link])).values()];
  const open = prs.filter(link => link.state === "open" || link.state === "draft");
  return prs.length === 1 ? prs[0]! : open.length === 1 ? open[0]! : null;
}

/** The pull request a lane delivers to, else the only one its links leave. */
function ownPullRequest(lane: Pipeline): PullRequest | null {
  const { links } = pipelineWorkLinks(lane);
  return links.find(link => link.via.includes("delivery-pr")) ?? uniquePullRequest(links);
}

/** A lane's checked revision belongs to that lane's pull request. Next to any
 * other pull request it would name a commit that one never contained. */
function revisionBeside(pr: PullRequest | null, lane: Pipeline, source?: { stageId?: string; attempt?: number }): string | null {
  return !pr || ownPullRequest(lane)?.key === pr.key ? checkedRevision(lane, source) : null;
}

/** The checked revision as a page of its pull request. */
export function revisionUrl(reference: Pick<PublicationReference, "pr" | "revision">): string | null {
  return reference.pr && reference.revision ? `${reference.pr.url}/commits/${reference.revision}` : null;
}

const judges = (stage: PipelineStage) => stage.kind === "review-loop"
  || stage.effectiveRole.roleId === "reviewer" || stage.effectiveRole.roleId === "visual-critic";

function judgedRevision(lane: Pipeline, stage: PipelineStage, attempt: PipelineStageAttempt | undefined): string | null {
  if (!attempt || !judges(stage)) return null;
  const recorded = attempt.reviewHeadSha ?? attempt.expectedReviewHeadSha ?? attempt.outputBaseHead ?? attempt.report?.provenance.head;
  if (recorded) return recorded;
  // While the review runs, the lane's accepted head is what it is judging.
  const latest = lane.runs.find(run => run.stageId === stage.id)?.attempts.at(-1);
  return lane.cursor?.stageId === stage.id && latest === attempt ? lane.lastPassedCommit || null : null;
}

/** The revision of the named stage attempt, else of the lane's latest review. */
function checkedRevision(lane: Pipeline, source?: { stageId?: string; attempt?: number }): string | null {
  if (source?.stageId) {
    const stage = lane.stages.find(item => item.id === source.stageId);
    const attempts = lane.runs.find(run => run.stageId === source.stageId)?.attempts ?? [];
    return stage ? judgedRevision(lane, stage, source.attempt === undefined ? attempts.at(-1) : attempts.find(item => item.n === source.attempt)) : null;
  }
  const reviews = lane.stages.filter(judges).flatMap(stage => (lane.runs.find(run => run.stageId === stage.id)?.attempts ?? [])
    .filter(attempt => !attempt.historical).map(attempt => ({ stage, attempt })));
  const latest = reviews.toSorted((a, b) => (a.attempt.startedAt ?? "").localeCompare(b.attempt.startedAt ?? "")).at(-1);
  return latest ? judgedRevision(lane, latest.stage, latest.attempt) : null;
}

const lanesOf = (taskId: string, project: string) =>
  loadPipelinesForTask(taskId).filter(lane => canonicalProject(lane.project) === project);

/** A form belongs to the lane that published it, else to the pull request its
 * own text names, else to its task's lanes. */
export function formPublicationReference(round: Pick<PrototypeReviewRound, "id" | "taskId" | "project" | "source" | "title" | "questions">,
  task: BoardTask | null): PublicationReference {
  const project = canonicalProject(round.project);
  const source = round.source.pipelineId ? findPipelineRecord(round.source.pipelineId) : null;
  const lane = source && canonicalProject(source.project) === project && (!task || source.taskIds.includes(task.id)) ? source : null;
  const lanes = lane ? [lane] : task ? lanesOf(task.id, project) : [];
  const single = lanes.length === 1 ? lanes[0]! : null;
  const text = [round.title, ...(round.questions ?? []).flatMap(question =>
    [question.text, ...question.options.map(option => option.label), ...(question.links ?? []).map(item => item.href)])].join("\n");
  const pr = (lane ? uniquePullRequest(pipelineWorkLinks(lane).links) : null)
    ?? pullRequestNamed(project, text)
    ?? (task ? uniquePullRequest(taskWorkLinks(task, lanes).links) : null);
  return { taskId: round.taskId, pipelineId: single?.id ?? null, pr: shownPullRequest(pr), link: pr ? null : prototypeTelegramLink(round),
    revision: single ? revisionBeside(pr, single, lane ? round.source : undefined) : null };
}

export type ReportSubject = {
  project: string;
  class: BridgeStoredReportClass;
  body: string;
  complete?: BridgeReportCompleteV1 | null;
  key?: string;
  covers?: readonly string[];
  cards?: readonly string[];
};

const MAX_NAMED_IDS = 128;
const asksAboutRevision = new Set<BridgeStoredReportClass>(["question", "blocked", "review_verdict"]);

/** A report names its tasks and lanes in its text and outcome keys; the pull
 * request it names itself outranks the ones its tasks carry. */
export function reportPublicationReference(report: ReportSubject): PublicationReference {
  const project = canonicalProject(report.project);
  const text = [report.body, ...(report.complete ? [report.complete.summary, ...report.complete.sections.flatMap(section => section.items)] : [])].join("\n");
  const ids = new Set([...report.cards ?? [], ...reportIdTokens([report.key ?? "", ...report.covers ?? [], text].join("\n"))].slice(0, MAX_NAMED_IDS));
  const tasks = loadTasksByIds(ids).filter(task => canonicalProject(task.project) === project);
  const lanes = new Map(tasks.flatMap(task => lanesOf(task.id, project).map(lane => [lane.id, lane] as const)));
  const named = new Map<string, Pipeline>();
  for (const id of ids) {
    const lane = lanes.get(id) ?? findPipelineRecord(id);
    if (lane && canonicalProject(lane.project) === project) named.set(lane.id, lane);
  }
  const candidates = named.size ? named : lanes;
  const single = candidates.size === 1 ? [...candidates.values()][0]! : null;
  const pr = pullRequestNamed(project, text) ?? (named.size
    ? uniquePullRequest([...named.values()].flatMap(lane => pipelineWorkLinks(lane).links))
    : null) ?? uniquePullRequest(tasks.flatMap(task => taskWorkLinks(task, [...lanes.values()]).links));
  const taskId = tasks.length === 1 ? tasks[0]!.id : !tasks.length && single?.taskIds.length === 1 ? single.taskIds[0]! : null;
  return { taskId, pipelineId: single?.id ?? null, pr: shownPullRequest(pr), link: pr || !taskId ? null : taskTelegramLink(taskId),
    revision: single && asksAboutRevision.has(report.class) ? revisionBeside(pr, single) : null };
}

/** One web address. Two addresses can stand side by side in Markdown. */
const ADDRESS = /(?:https?:\/\/|(?<![\w.@/-])(?:www\.)?github\.com\/)(?:(?!https?:\/\/)[^\s<>"])+/giu;
const PULL_ADDRESS = /^(?:https?:\/\/)?((?:www\.)?github\.com\/[^/]+\/[^/]+)\/pulls?\/(\d{1,7})\b/iu;

/** The one pull request of this project the text names, by number or by its
 * address. An address in another repository names none, whatever its number. */
function pullRequestNamed(project: string, text: string): PullRequest | null {
  const repository = githubRepositoryOfRemote(recordedProjectRemote(project));
  const cache = forgeCacheView();
  const view = repository ? cache.repository(repository) : null;
  if (!view) return null;
  const numbers = new Set<number>();
  const prose = text.replace(ADDRESS, address => {
    const pull = PULL_ADDRESS.exec(address);
    const named = pull && githubRepositoryOfRemote(pull[1]);
    if (named && cache.repository(named)?.canonical === view.canonical) numbers.add(Number(pull[2]));
    return " · ";
  });
  for (const match of prose.matchAll(/(?:(?<![\w&])#|\bPR\s+#?)(\d{1,7})\b/gu)) numbers.add(Number(match[1]));
  const known = [...numbers].flatMap(number => view.pr(number) ?? []);
  return known.length === 1 ? { key: workLinkKey(view.canonical, known[0]!.number), number: known[0]!.number,
    url: known[0]!.url, state: known[0]!.state } : null;
}
