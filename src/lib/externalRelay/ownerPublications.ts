import { readExistingPrototypeDismissals } from "@/lib/attention/dismissals";
import { readBridgeReportLog } from "@/lib/bridge/store";
import { statePath } from "@/lib/configDir";
import { formPublicationReference, reportPublicationReference, type PublicationReference } from "@/lib/forge/publicationReference";
import { runsElsewhere } from "@/lib/links/linked";
import { orchestratorSeatFor } from "@/lib/orchestrator/seats";
import { canonicalProject } from "@/lib/projects/aliases";
import { reportHeaderName } from "@/lib/projects/settings";
import { prototypeReviewSummary, prototypeWaitsOnOperator } from "@/lib/prototypeReview/model";
import { findSeatRound } from "@/lib/prototypeReview/seatRounds";
import { waitForStateLock } from "@/lib/state/lockWait";
import { loadTasksForList } from "@/lib/tasks/store";
import type { BoardTask } from "@/lib/tasks/types";
import { outboundSubject, samePublicationTarget, type PublicationTarget } from "@/lib/telegram/bot/outbound";
import { withStoredBotToken } from "@/lib/telegram/bot/transport";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { cloneRouteId } from "./cloneDirectory";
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
  pr: PublicationReference["pr"];
  /** The item's Delegatus page while it has no pull request. */
  link: string | null;
  /** The commit a review judged, when the item is about one. */
  checked_revision: string | null;
};
export type OwnerPublication = Publication & (
  | { kind: "decision_form"; review_id: string; state: "open" | "answered" | "withdrawn" }
  | { kind: "bridge_report"; report_id: string; state: import("@/lib/bridge/types").BridgeStoredReportClass }
);

export const MAX_OWNER_PUBLICATIONS = 6;
export const MAX_OWNER_PUBLICATION_BYTES = 3072;
const MAX_CANDIDATES = 12;
const reviewKey = /^review:(pr_[a-f0-9]{32})(?::resend:[\s\S]+)?$/u;
const reportKey = /:bridge-report:(rpt_[a-f0-9]{24})(?::r[1-9][0-9]*)?$/u;

function publicationReader(request: ExternalRelayRequest, relay: PairedRelay, before: number) {
  const target: PublicationTarget = { relayId: relay.id, apiBase: relay.api_base, targetId: request.target_id, ownerId: relay.owner.id };
  const file = statePath("telegram/bot.sqlite");
  const cloneId = cloneRouteId(relay.id, request.target_id);
  const botId = withStoredBotToken((_token, id) => id);

  function reference(messageId: string) {
    const row = publishedRelayReference(target.apiBase, target.targetId, messageId);
    if (!row || row.apiBase !== target.apiBase || row.targetId !== target.targetId
      || row.messageKey !== messageId || row.topicId === undefined
      || row.senderId !== undefined && row.senderId !== cloneId) return null;
    if (request.chat?.type === "private" && row.chatId !== target.ownerId
      || request.chat?.type && request.chat.type !== "private" && !row.chatId.startsWith("-")) return null;
    return { ...row, topicId: row.topicId };
  }

  /** A reference that names its sender admits only that sender's receipt. An
   * older one must match exactly one stored sender. */
  async function receipt({ chatId, messageId, topicId, senderId }: PublishedRelayReference & { topicId: number | null }) {
    const senders = senderId ? [senderId] : [cloneId, ...(botId ? [botId] : [])];
    const rows = [];
    for (const sender of senders) {
      const row = await outboundSubject(file, sender, chatId, messageId, topicId, before);
      if (row && samePublicationTarget(row.target, target)) rows.push(row);
    }
    return rows.length === 1 ? rows[0]! : null;
  }

  return { reference, receipt };
}

/** All joins are installation-local, under a single asynchronous admission
 * budget. Only confirmed keys can nominate a receipt, and only a receipt can
 * nominate a subject. No Telegram message text participates in the join. */
export function resolveOwnerPublications(request: ExternalRelayRequest, owner: OwnerInstruction,
  relay: PairedRelay, waitMs = 5000): Promise<OwnerPublication[] | null> {
  const cutoff = performance.now() + waitMs;
  return withViewerOperation("relay.owner-publications", () =>
    waitForStateLock("relay.owner-publications", async () => {
      const result = await resolvePublications(request, owner, relay, cutoff);
      return performance.now() < cutoff ? result : null;
    }, { waitMs })).catch(() => null);
}

async function resolvePublications(request: ExternalRelayRequest, owner: OwnerInstruction, relay: PairedRelay,
  cutoff: number): Promise<OwnerPublication[] | null> {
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
      const carriers = seat ? [] : (tasks ??= loadTasksForList()).filter(task => task.prototypeReviews?.some(round => round.id === reviewId));
      const task = carriers.length === 1 ? carriers[0]! : null;
      const round = seat ?? task?.prototypeReviews?.find(entry => entry.id === reviewId);
      if (round && round.taskId === (task?.id ?? null)) {
        const project = canonicalProject(round.project);
        if (task && (canonicalProject(task.project) !== project || runsElsewhere(task))) continue;
        const dismissal = (dismissals ??= readExistingPrototypeDismissals()).get(`prototype:${round.id}`);
        const summary = task ? prototypeReviewSummary(task.prototypeReviews ?? []) : undefined;
        const closed = dismissal?.taskId === round.taskId
          || !!task && (summary?.waitingReviewId !== round.id || !prototypeWaitsOnOperator(summary, task));
        const about = formPublicationReference(round, task);
        record = {
          message_id: messageId, relation, kind: "decision_form", project: { key: project, name: reportHeaderName(project) },
          task_id: round.taskId, review_id: round.id, state: round.decision ? "answered" : closed ? "withdrawn" : "open",
          source_seat: round.source.stageId ? orchestratorSeatFor(project).active?.conversationId ?? null : round.source.conversationId,
          pipeline_id: about.pipelineId, pr: about.pr, link: about.link, checked_revision: about.revision,
        };
      }
    }
    const reportId = outbound.origin === "agent" ? reportKey.exec(outbound.sendKey)?.[1] : undefined;
    if (reportId) {
      const report = (reports ??= readBridgeReportLog().reports).find(row => row.id === reportId);
      const copy = report?.telegram;
      if (report?.project && report.origin?.kind === "manager" && report.origin.conversationId
        && copy?.state === "sent" && copy.messageIds?.includes(telegramId) && (copy.topicId ?? null) === topicId
        && recordedChatId(copy.chat) === chatId) {
        const project = canonicalProject(report.project);
        const about = reportPublicationReference({ ...report, project });
        record = {
          message_id: messageId, relation, kind: "bridge_report", project: { key: project, name: reportHeaderName(project) },
          task_id: about.taskId, report_id: report.id, state: report.class,
          source_seat: report.origin.conversationId, pipeline_id: about.pipelineId,
          pr: about.pr, link: about.link, checked_revision: about.revision,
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
