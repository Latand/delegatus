import fs from "node:fs";
import path from "node:path";
import { statePath } from "@/lib/configDir";
import { assignPipelineDelivery, buildPipeline, savePipelines } from "@/lib/pipelines/store";
import { telegramRound, telegramTask } from "@/lib/prototypeReview/telegram.fixture";
import { saveTasks } from "@/lib/tasks/store";
import { recordOutbound, type OutboundMessage } from "@/lib/telegram/bot/outbound";
import { TelegramBotStore } from "@/lib/telegram/bot/store";
import { saveBotToken } from "@/lib/telegram/bot/transport";
import { recordSentRelayReference } from "./publishedReferences";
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
      effectiveRole: { roleId: null, engine: "codex", model: null, effort: null, access: "read-only", promptScaffold: null } }] });
  lane.state = "completed";
  lane.cursor = null;
  lane.closedAt = publicationAt;
  assignPipelineDelivery(lane, { repository: "example/orchard", remote: "https://github.com/example/orchard.git",
    branch: "refs/heads/pipeline/orchard-lane", pr: publicationPr.number });
  lane.lastPassedCommit = publicationHead;
  const round = { ...telegramRound("relay-publication"), project: fixtureProject,
    source: { conversationId: null, pipelineId: lane.id, stageId: "review" } };
  const task = { ...telegramTask([round]), project: fixtureProject,
    workLinks: [{ repository: "example/orchard", number: publicationPr.number, kind: "pr" as const, addedAt: publicationAt, addedBy: "operator" as const }] };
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
  recordSentRelayReference(relay.api_base, targetId, { messageKey, chatId: outbound.chatId, messageId: outbound.messageId, topicId: outbound.topicId });
}
