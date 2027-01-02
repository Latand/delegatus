import fs from "node:fs";
import path from "node:path";
import { statePath } from "@/lib/configDir";
import { assignPipelineDelivery, buildPipeline, savePipelines } from "@/lib/pipelines/store";
import type { PipelineStageAttempt } from "@/lib/pipelines/types";
import { telegramRound, telegramTask } from "@/lib/prototypeReview/telegram.fixture";
import type { PrototypeReviewRound } from "@/lib/prototypeReview/types";
import { saveTasks } from "@/lib/tasks/store";
import type { BoardTask } from "@/lib/tasks/types";
import { recordOutbound, type OutboundMessage } from "@/lib/telegram/bot/outbound";
import { TelegramBotStore } from "@/lib/telegram/bot/store";
import { saveBotToken } from "@/lib/telegram/bot/transport";
import { recordPublishedRelayReference } from "./publishedReferences";
import type { PairedRelay } from "./store";

export const publicationAt = "2026-10-11T12:00:00Z";
export const ownerDecisionAt = "2026-10-11T12:01:00Z";
export const publicationPr = { number: 27, url: "https://github.com/example/orchard/pull/27", state: null };
export const publicationHead = "fd".repeat(20);
export const fixtureProject = "project-b";
export const fixtureBotId = "12345";
export const fixtureReportChat = "-123";

export function publicationTask() {
  const lane = buildPipeline({ id: "orchard-lane", project: fixtureProject, task: "Review orchard labels",
    repoDir: statePath("orchard-repo"), srcPath: null, srcConversationId: null, now: publicationAt,
    taskIds: ["task-prototype"], stages: [{ id: "review", kind: "run", prompt: "Review orchard labels", next: null, onFail: null,
      role: { roleId: "reviewer" }, effectiveRole: { roleId: "reviewer", engine: "codex", model: null, effort: null, access: "read-only", promptScaffold: "Review the change." } }] });
  lane.state = "completed";
  lane.cursor = null;
  lane.closedAt = publicationAt;
  assignPipelineDelivery(lane, { repository: "example/orchard", remote: "https://github.com/example/orchard.git",
    branch: "refs/heads/pipeline/orchard-lane", pr: publicationPr.number });
  // The review judged one head; the lane accepted a later one.
  lane.lastPassedCommit = "ab".repeat(20);
  const attempt: PipelineStageAttempt = { n: 1, state: "passed", effectiveRole: structuredClone(lane.stages[0]!.effectiveRole),
    launchId: null, conversationId: null, sessionId: null, agentPath: null, paneId: null, flowId: null,
    expectedReviewHeadSha: null, reviewHeadSha: publicationHead, startedAt: publicationAt, completedAt: publicationAt,
    input: null, activatedBy: null, output: null, verdict: null, error: null };
  lane.runs = [{ stageId: "review", attempts: [attempt] }];
  const round: PrototypeReviewRound = { ...telegramRound("relay-publication"), project: fixtureProject,
    source: { conversationId: null, pipelineId: lane.id, stageId: "review", attempt: 1 } };
  const task: BoardTask = { ...telegramTask([round]), project: fixtureProject,
    workLinks: [{ repository: "example/orchard", number: publicationPr.number, kind: "pr", addedAt: publicationAt, addedBy: "operator" }] };
  return { lane, round, task };
}

export function seedPublicationTask() {
  const seeded = publicationTask();
  saveTasks([seeded.task]);
  savePipelines([seeded.lane]);
  return seeded;
}

export function openPublicationBot() {
  const filename = statePath("telegram/bot.sqlite");
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  saveBotToken(`${fixtureBotId}:${"a".repeat(35)}`, fixtureBotId, new Date(publicationAt));
  return new TelegramBotStore(filename);
}

export async function rememberPublication(relay: PairedRelay, messageKey: string, messageId: number, sendKey: string,
  overrides: Partial<OutboundMessage> = {}) {
  const targetId = relay.targets[0]!.id;
  const outbound: OutboundMessage = { botId: fixtureBotId, chatId: relay.owner.id, topicId: null, messageId,
    date: Date.parse(publicationAt) / 1000, text: "A publication about orchard labels.", origin: "review",
    conversationId: null, replyToMessageId: null, sendKey, target: { relayId: relay.id, apiBase: relay.api_base, targetId, ownerId: relay.owner.id },
    ...overrides };
  await recordOutbound(statePath("telegram/bot.sqlite"), outbound);
  recordPublishedRelayReference(relay.api_base, `/targets/${targetId}/messages`, "POST",
    { chat_id: Number(outbound.chatId), message_id: messageId, ...(outbound.topicId === null ? {} : { message_thread_id: outbound.topicId }) },
    200, { message_key: messageKey, replayed: false }, outbound.botId.startsWith("clone:") ? outbound.botId : undefined);
}
