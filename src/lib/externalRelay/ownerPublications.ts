import { readExistingPrototypeDismissals } from "@/lib/attention/dismissals";
import { readBridgeReportLog } from "@/lib/bridge/store";
import { statePath } from "@/lib/configDir";
import { pipelineWorkLinks, taskWorkLinks } from "@/lib/forge/resolve";
import type { WorkLink } from "@/lib/forge/workLinks";
import { runsElsewhere } from "@/lib/links/linked";
import { orchestratorSeatFor } from "@/lib/orchestrator/seats";
import { findPipelineRecord, loadPipelinesForTask } from "@/lib/pipelines/store";
import { canonicalProject } from "@/lib/projects/aliases";
import { reportHeaderName } from "@/lib/projects/settings";
import { prototypeReviewSummary, prototypeWaitsOnOperator } from "@/lib/prototypeReview/model";
import { findSeatRound } from "@/lib/prototypeReview/seatRounds";
import { waitForStateLock } from "@/lib/state/lockWait";
import { loadTasksByIds, loadTasksForList } from "@/lib/tasks/store";
import type { BoardTask } from "@/lib/tasks/types";
import { outboundSubject, samePublicationTarget, type PublicationTarget } from "@/lib/telegram/bot/outbound";
import { withStoredBotToken } from "@/lib/telegram/bot/transport";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { cloneSenderIdentity } from "./cloneDirectory";
import { recordedChatId } from "./ownerBridgeContext";
import type { OwnerInstruction } from "./profile";
import type { ExternalRelayRequest } from "./protocol";
import { publishedRelayReference, type PublishedRelayReference } from "./publishedReferences";
import { ownerReplyChain } from "./replyChain";
import type { PairedRelay } from "./store";

type Relation = "replied_to" | "reply_chain" | "thread";
type Publication = {
  message_id: string;
  relation: Relation;
  project: { key: string; name: string };
  task_id: string | null;
  source_seat: string | null;
  pipeline_id: string | null;
  pr: Pick<WorkLink, "number" | "url" | "state"> | null;
};
export type OwnerPublication = Publication & (
  | { kind: "decision_form"; review_id: string; state: "open" | "answered" | "withdrawn"; lane_head: string | null }
  | { kind: "bridge_report"; report_id: string; state: import("@/lib/bridge/types").BridgeStoredReportClass }
);

export const MAX_OWNER_PUBLICATIONS = 6;
export const MAX_OWNER_PUBLICATION_BYTES = 2048;
const MAX_CANDIDATES = 12;
const reviewKey = /^review:(pr_[a-f0-9]{32})(?::resend:[\s\S]+)?$/u;
const reportKey = /:bridge-report:(rpt_[a-f0-9]{24})(?::r[1-9][0-9]*)?$/u;

function uniquePr(links: readonly WorkLink[]): Publication["pr"] {
  const prs = new Map(links.filter(link => link.kind === "pr").map(link => [link.key, link]));
  if (prs.size !== 1) return null;
  const [{ number, url, state }] = prs.values();
  return { number, url, state };
}

function publicationReader(request: ExternalRelayRequest, relay: PairedRelay, before: number) {
  const target: PublicationTarget = { relayId: relay.id, apiBase: relay.api_base, targetId: request.target_id, ownerId: relay.owner.id };
  const file = statePath("telegram/bot.sqlite");
  const cloneId = cloneSenderIdentity({ relay, targetId: request.target_id });
  const botId = withStoredBotToken((_token, id) => id);

  function reference(messageId: string) {
    const row = publishedRelayReference(target.apiBase, target.targetId, messageId);
    if (!row || row.apiBase !== target.apiBase || row.targetId !== target.targetId
      || row.messageKey !== messageId || row.topicId === undefined) return null;
    if (request.chat?.type === "private" && row.chatId !== target.ownerId
      || request.chat?.type && request.chat.type !== "private" && !row.chatId.startsWith("-")) return null;
    return { ...row, topicId: row.topicId };
  }

  async function receipt({ chatId, messageId, topicId }: PublishedRelayReference & { topicId: number | null }) {
    const clone = await outboundSubject(file, cloneId, chatId, messageId, topicId, before);
    const bot = botId ? await outboundSubject(file, botId, chatId, messageId, topicId, before) : null;
    const fromBot = bot && samePublicationTarget(bot.target, target) ? bot : null;
    // Clone rows carry the exact pairing (including credential and epoch)
    // and target in their primary key instead of the bot publication target.
    const fromClone = clone && (clone.target === null || samePublicationTarget(clone.target, target)) ? clone : null;
    return fromBot && fromClone ? null : fromBot ?? fromClone;
  }

  return { reference, receipt };
}

/** Implicit direct answers use the published parent, including a parent whose
 * text was omitted by the service. Explicit owner-copied controls are handled
 * separately by the existing answer parser. */
export function confirmedOwnerReviewReply(request: ExternalRelayRequest, owner: OwnerInstruction, relay: PairedRelay): Promise<string | null> {
  const trigger = request.input.conversation.find(message => message.id === owner.messageId);
  if (owner.messageId !== request.input.respond_to || !trigger?.reply_to || relay.owner.namespace !== "telegram") return Promise.resolve(null);
  return waitForStateLock("relay.owner-review-reference", async () => {
    const reader = publicationReader(request, relay, Math.floor(Date.parse(trigger.sent_at) / 1000));
    const reference = reader.reference(trigger.reply_to!);
    if (!reference || reference.chatId !== relay.owner.id || reference.topicId !== null) return null;
    const receipt = await reader.receipt(reference);
    return receipt?.origin === "review" ? reviewKey.exec(receipt.sendKey)?.[1] ?? null : null;
  }, { waitMs: 5000 }).catch(() => null);
}

/** All joins are installation-local, under a single asynchronous admission
 * budget. Only confirmed keys can nominate a receipt, and only a receipt can
 * nominate a subject. No Telegram message text participates in the join. */
export function resolveOwnerPublications(request: ExternalRelayRequest, owner: OwnerInstruction,
  relay: PairedRelay, taskList: () => readonly BoardTask[] = loadTasksForList,
  waitMs = 5000): Promise<OwnerPublication[] | null> {
  const cutoff = performance.now() + waitMs;
  return withViewerOperation("relay.owner-publications", () =>
    waitForStateLock("relay.owner-publications", async () => {
      const result = await resolvePublications(request, owner, relay, taskList, cutoff);
      return performance.now() < cutoff ? result : null;
    }, { waitMs })).catch(() => null);
}

async function resolvePublications(request: ExternalRelayRequest, owner: OwnerInstruction, relay: PairedRelay,
  taskList: () => readonly BoardTask[], cutoff: number): Promise<OwnerPublication[] | null> {
  if (owner.entry?.tier !== "owner" || owner.messageId !== request.input.respond_to || relay.owner.namespace !== "telegram") return null;
  const messages = request.input.conversation;
  const trigger = messages.find(message => message.id === owner.messageId);
  if (!trigger) return null;
  const before = Math.floor(Date.parse(trigger.sent_at) / 1000);
  const chain = ownerReplyChain(request, owner.messageId);
  const candidates = new Map<string, Relation>();
  for (const id of chain) {
    if (id !== owner.messageId) candidates.set(id, id === trigger.reply_to ? "replied_to" : "reply_chain");
  }
  for (const message of messages.filter(m => m.author.self && m.id !== owner.messageId && Date.parse(m.sent_at) <= Date.parse(trigger.sent_at))
    .sort((a, b) => Date.parse(b.sent_at) - Date.parse(a.sent_at))) {
    if (candidates.size === MAX_CANDIDATES) break;
    if (!candidates.has(message.id)) candidates.set(message.id, "thread");
  }

  const reader = publicationReader(request, relay, before);
  const records: OwnerPublication[] = [];
  const subjects = new Set<string>();
  let scope: string | undefined;
  let tasks: readonly BoardTask[] | undefined;
  let reports: ReturnType<typeof readBridgeReportLog>["reports"] | undefined;
  let dismissals: ReturnType<typeof readExistingPrototypeDismissals> | undefined;
  for (const [messageId, relation] of candidates) {
    if (performance.now() >= cutoff) return null;
    // Adjacent rows in a guest claim require a scoped receipt in the explicit
    // chain. The guest conversation itself stays request-local.
    if (relation === "thread" && request.delivery === "guest" && !scope) break;
    const reference = reader.reference(messageId);
    if (!reference) continue;
    const { chatId, messageId: telegramId, topicId } = reference;
    const candidateScope = JSON.stringify([chatId, topicId]);
    if (scope && scope !== candidateScope) continue;
    const outbound = await reader.receipt(reference);
    if (!outbound) continue;
    scope ??= candidateScope;

    let record: OwnerPublication | null = null;
    const reviewId = outbound.origin === "review" ? reviewKey.exec(outbound.sendKey)?.[1] : undefined;
    if (reviewId && chatId === relay.owner.id && topicId === null) {
      const seat = findSeatRound(reviewId);
      // Task rounds are embedded on the task. Take one list snapshot only
      // when a candidate actually names one of these rounds.
      const carriers = seat ? [] : (tasks ??= taskList()).filter(task => task.prototypeReviews?.some(round => round.id === reviewId));
      const task = carriers.length === 1 ? carriers[0]! : null;
      const round = seat ?? task?.prototypeReviews?.find(entry => entry.id === reviewId);
      if (round && round.taskId === (task?.id ?? null)) {
        const project = canonicalProject(round.project);
        if (task && (canonicalProject(task.project) !== project || runsElsewhere(task))) continue;
        const dismissal = (dismissals ??= readExistingPrototypeDismissals()).get(`prototype:${round.id}`);
        const summary = task ? prototypeReviewSummary(task.prototypeReviews ?? []) : undefined;
        const closed = dismissal?.taskId === round.taskId
          || !!task && (summary?.waitingReviewId !== round.id || !prototypeWaitsOnOperator(summary, task));
        const source = round.source.pipelineId ? findPipelineRecord(round.source.pipelineId) : null;
        const lane = source && canonicalProject(source.project) === project && (!task || source.taskIds.includes(task.id)) ? source : null;
        const lanes = task && !lane ? loadPipelinesForTask(task.id).filter(row => canonicalProject(row.project) === project) : [];
        const pr = (lane ? uniquePr(pipelineWorkLinks(lane).links) : null)
          ?? (task ? uniquePr(taskWorkLinks(task, lane ? [lane] : lanes).links) : null);
        record = {
          message_id: messageId, relation, kind: "decision_form", project: { key: project, name: reportHeaderName(project) },
          task_id: round.taskId, review_id: round.id, state: round.decision ? "answered" : closed ? "withdrawn" : "open",
          source_seat: round.source.stageId ? orchestratorSeatFor(project).active?.conversationId ?? null : round.source.conversationId,
          pipeline_id: lane?.id ?? (lanes.length === 1 ? lanes[0]!.id : null), pr,
          lane_head: round.source.stageId ? lane?.lastPassedCommit || null : null,
        };
      }
    }
    const reportId = outbound.origin === "agent" ? reportKey.exec(outbound.sendKey)?.[1] : undefined;
    if (reportId && reportId !== owner.bridgeReport?.reportId) {
      const report = (reports ??= readBridgeReportLog().reports).find(row => row.id === reportId);
      const copy = report?.telegram;
      if (report?.project && report.origin?.kind === "manager" && report.origin.conversationId
        && copy?.state === "sent" && copy.messageIds?.includes(telegramId) && (copy.topicId ?? null) === topicId
        && recordedChatId(copy.chat) === chatId) {
        const project = canonicalProject(report.project);
        const cards = loadTasksByIds(new Set(report.cards)).filter(card => canonicalProject(card.project) === project);
        const lanes = new Map(cards.flatMap(card => loadPipelinesForTask(card.id).filter(row => canonicalProject(row.project) === project)
          .map(row => [row.id, row] as const)));
        record = {
          message_id: messageId, relation, kind: "bridge_report", project: { key: project, name: reportHeaderName(project) },
          task_id: cards.length === 1 ? cards[0]!.id : null, report_id: report.id, state: report.class,
          source_seat: report.origin.conversationId, pipeline_id: lanes.size === 1 ? [...lanes.keys()][0]! : null,
          pr: uniquePr(cards.flatMap(card => taskWorkLinks(card, [...lanes.values()]).links)),
        };
      }
    }
    if (!record) continue;
    const subject = record.kind === "decision_form" ? record.review_id : record.report_id;
    if (subjects.has(subject) || Buffer.byteLength(JSON.stringify([...records, record])) > MAX_OWNER_PUBLICATION_BYTES) continue;
    subjects.add(subject);
    records.push(record);
    if (records.length === MAX_OWNER_PUBLICATIONS) break;
  }
  return records.length ? records : null;
}
