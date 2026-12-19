import { isMaterialSource, type MaterialSource } from "@/lib/artifact/materialSource";
import { z } from "zod";
import { prototypeQuestionsSchema } from "./input";
import { normalizePrototypeAnswers, recommendedAnswers } from "./questions";
import type { PrototypeReviewReplica } from "./types";
import { prototypeTextLength } from "./textLength";

const id = z.string().regex(/^pr_[0-9a-f]{32}$/);
const instant = z.string().datetime({ offset: true });
const state = z.enum(["pending", "sent", "acknowledged", "failed", "uncertain", "no-orchestrator"]);
const chosen = z.array(z.number().int().min(1).max(9)).max(9);
const media = z.object({ id: z.string().regex(/^[0-9a-f]{64}$/), mime: z.enum(["image/png", "image/jpeg", "image/webp", "image/gif", "video/mp4", "video/webm"]),
  source: z.custom<MaterialSource>(isMaterialSource).optional(),
  bytes: z.number().int().min(1).max(64 * 1024 * 1024), available: z.literal(false), url: z.null() }).strict();
const caption = z.string().max(200);
const ownerText = z.string().refine(value => prototypeTextLength(value) <= 20_000);
const schema = z.object({
  historyTruncated: z.literal(true).optional(),
  summary: z.object({ latestReviewId: id, waitingReviewId: id.nullable(), title: z.string().min(1).max(120), rounds: z.number().int().positive(), createdAt: instant, asks: z.literal("questions").optional(),
    decision: z.object({ answered: z.literal(true).optional(), rejected: z.literal(true).optional(), chosen: z.array(z.object({ number: z.number().int().min(1).max(9), name: z.string().min(1).max(60) }).strict()).max(9),
      comment: ownerText, at: instant, delivery: state }).strict().optional() }).strict(),
  rounds: z.array(z.object({ id, title: z.string().min(1).max(120), taskId: z.string().min(1).max(200), project: z.string().min(1).max(200), createdAt: instant,
    source: z.object({ conversationId: z.string().max(200).nullable(), pipelineId: z.string().max(200).optional(), stageId: z.string().max(200).optional(), attempt: z.number().int().positive().optional() }).strict(),
    mediaRemovedAt: instant.optional(), questions: prototypeQuestionsSchema.optional(),
    variants: z.array(z.object({ number: z.number().int().min(1).max(9), name: z.string().min(1).max(60), description: z.string().max(300),
      frames: z.array(z.object({ image: media, original: media.optional(), caption, width: z.number().int().min(240).max(3840).optional(), lang: z.enum(["en", "uk"]).optional() }).strict()).max(240),
      videos: z.array(z.object({ media, caption }).strict()).max(240) }).strict()).max(9),
    decision: z.object({ chosen, originalReply: ownerText.optional(), recommendedWithReservation: z.literal(true).optional(), rejected: z.literal(true).optional(),
      answers: z.array(z.object({ questionId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/), options: z.array(z.number().int().min(0).max(5)).max(6), other: z.literal(true).optional(), skipped: z.literal(true).optional(), customText: ownerText.refine(value => value.length > 0).optional() }).strict()).min(1).max(7).optional(), skipped: z.literal(true).optional(), comment: ownerText, at: instant, delivery: z.object({ state, retryable: z.boolean() }).strict() }).strict().optional(),
  }).strict()).max(1000),
}).strict();

/** Validate the public wire form, including ownership and absent local URLs. */
export function isPrototypeReplica(value: unknown, taskId: string, project: string): value is PrototypeReviewReplica {
  const parsed = schema.safeParse(value);
  if (!parsed.success) return false;
  const replica = parsed.data;
  return (replica.historyTruncated ? replica.summary.rounds >= replica.rounds.length : replica.summary.rounds === replica.rounds.length && replica.summary.latestReviewId === replica.rounds.at(-1)?.id)
    && (replica.historyTruncated || !replica.summary.waitingReviewId || replica.rounds.some(r => r.id === replica.summary.waitingReviewId && !r.decision))
    && new Set(replica.rounds.map(r => r.id)).size === replica.rounds.length
    && (!replica.summary.decision || replica.summary.decision.chosen.length > 0 || replica.summary.decision.answered === true || replica.summary.decision.rejected === true)
    && (!replica.summary.decision?.rejected || (!replica.summary.decision.chosen.length && !!replica.summary.decision.comment.trim()))
    && replica.rounds.every(round => round.taskId === taskId && round.project === project
      && (round.variants.length > 0 || !!round.questions?.length)
      && round.variants.every(variant => [
        ...variant.frames.flatMap(frame => [frame.image, frame.original]),
        ...variant.videos.map(video => video.media),
      ].every(item => {
        const source = item?.source;
        return !source || source.kind === "external" || !source.lane || (source.lane === round.source.pipelineId
          && (source.kind !== "checkout" || source.digest === item?.id));
      }))
      && validQuestionDecision(round)
      && new Set(round.variants.map(v => v.number)).size === round.variants.length
      && round.variants.reduce((n, v) => n + v.frames.reduce((n, f) => n + (f.original ? 2 : 1), 0) + v.videos.length, 0) <= 240
      && (!round.decision || (new Set(round.decision.chosen).size === round.decision.chosen.length
        && round.decision.chosen.every(n => round.variants.some(v => v.number === n)))));
}

function validQuestionDecision(round: PrototypeReviewReplica["rounds"][number]): boolean {
  const decision = round.decision;
  if (!decision) return true;
  if (decision.recommendedWithReservation && (decision.originalReply === undefined || decision.skipped || !decision.comment.trim())) return false;
  if (decision.rejected && (!round.variants.length || decision.chosen.length || !decision.comment.trim())) return false;
  if (!round.questions?.length) return (decision.chosen.length > 0 || decision.rejected === true || decision.originalReply !== undefined) && decision.answers === undefined && decision.skipped === undefined;
  try {
    const answers = normalizePrototypeAnswers(round.questions, decision.answers, decision.comment, decision.originalReply !== undefined);
    return !decision.skipped || JSON.stringify(answers) === JSON.stringify(recommendedAnswers(round.questions));
  } catch { return false; }
}
