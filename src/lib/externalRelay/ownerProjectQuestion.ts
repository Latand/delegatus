import { createHash } from "node:crypto";
import fs from "node:fs";
import { z } from "zod";
import { bridgeDirectiveBody, bridgeDirectiveId } from "@/lib/bridge/directive";
import { statePath } from "@/lib/configDir";
import { authorizedManagerSeats } from "@/lib/orchestrator/authority";
import { productionManagerAuthoritySources } from "@/lib/orchestrator/managerAuthoritySources";
import { namedProjectDirectory, type NamedProjectDirectory } from "@/lib/projects/nameResolution";
import { isLegatusProject } from "@/lib/projects/serviceProject";
import type { AnswerCapabilities } from "./answerV2";
import { submitDirective } from "./dmTask";
import { liveOwnerRelayRunRecord, OWNER_RELAY_DIRECTIVE } from "./ownerAuthority";
import { elevatedRequesterFor, ownerBindingRefusal, ownerHandoffFor } from "./profile";
import { ownerRequesterTrigger, type ExternalRelayAnswer, type ExternalRelayRequest } from "./protocol";
import { labelInWords, messageWords, ownerSpelling, relayLanguage, spokenProjectMatches, type RelayLanguage } from "./spokenProjects";
import { readRelayStore, withFileLockAsync, writeRelayFile, type PairedRelay, type RunRecord } from "./store";

/**
 * An owner handoff that failed only because the project was missing or not
 * recognised leaves one question per owner, chat and target. The owner's next
 * message there that names exactly one project hands the original request to
 * that project's orchestrator, once, under a key fixed by the question. Only
 * the live verified owner entry that asked can answer it.
 */

export const PROJECT_QUESTION_CODES: ReadonlySet<string> = new Set(["project_required", "ambiguous_project", "unknown_project"]);
const LIFETIME_MS = 30 * 60_000;
const LOCK_MS = 5_000;
const MAX_NAMES = 8;
const bounded = (max: number) => z.string().min(1).max(max);
const questionSchema = z.strictObject({
  v: z.literal(1),
  relayId: bounded(128), targetId: bounded(128), chatKey: bounded(64), requesterKey: bounded(128), entryId: bounded(128),
  requestId: bounded(128), conversationId: bounded(256), code: bounded(64),
  request: z.strictObject({ text: z.string().max(20_000), requestText: z.string().max(20_000).nullable() }),
  /** The owner's own earlier messages this request replied to, verbatim. */
  quoted: z.array(z.string().max(4_000)).max(12),
  context: z.string().max(40_000),
  language: z.enum(["uk", "ru", "en"]),
  createdAt: z.iso.datetime(), expiresAt: z.iso.datetime(),
  /** The follow-up that was asked again; a second miss lets the next message through. */
  askedAgain: z.strictObject({ requestId: bounded(128), text: z.string().max(4_000) }).optional(),
  handover: z.strictObject({ project: bounded(256), label: bounded(256), key: bounded(128), followUpRequestId: bounded(128),
    followUp: z.string().max(20_000), state: z.enum(["sending", "delivered"]) }).optional(),
});
export type OwnerProjectQuestion = z.infer<typeof questionSchema>;

const identityOf = (relayId: string, targetId: string, chatKey: string, requesterKey: string) =>
  createHash("sha256").update(JSON.stringify([relayId, targetId, chatKey, requesterKey])).digest("hex");
const questionPath = (identity: string) => statePath(`external-relay/owner-project-questions/${identity}.json`);

function readQuestion(file: string): OwnerProjectQuestion | null {
  try { return questionSchema.parse(JSON.parse(fs.readFileSync(file, "utf8"))); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    // A record no writer of this version produced cannot authorize a handoff.
    console.warn("Relay owner project question unreadable", error instanceof Error ? error.name : "unknown");
    return null;
  }
}

function removeQuestion(file: string) {
  try { fs.unlinkSync(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

type RequestKeys = { chat?: { key?: unknown }; input?: { requester?: { key?: unknown }; respond_to?: unknown;
  conversation?: { id?: unknown; text?: unknown; reply_to?: unknown; author?: { key?: unknown } }[] } };

/** The owner's own messages the trigger replies to, nearest first. */
function ownerChain(raw: RequestKeys | undefined): string[] {
  const conversation = Array.isArray(raw?.input?.conversation) ? raw!.input!.conversation! : [];
  const author = raw?.input?.requester?.key;
  const byId = new Map(conversation.map(message => [message.id, message]));
  const texts: string[] = [];
  const trigger = byId.get(raw?.input?.respond_to);
  let current = trigger?.reply_to ? byId.get(trigger.reply_to) : undefined;
  for (let depth = 0; current && depth < 12; depth++) {
    if (current.author?.key === author && typeof current.text === "string") texts.push(current.text);
    current = current.reply_to ? byId.get(current.reply_to) : undefined;
  }
  return texts;
}

/** Texts the owner wrote for this request: the trigger, then the owner's own messages it replies to. */
function ownerTexts(raw: RequestKeys | undefined, owner: { text: string; requestText: string | null }): string[] {
  return [owner.requestText ?? "", owner.text, ...ownerChain(raw)];
}

/** The language a reply to this owner request is written in. */
export function ownerRequestLanguage(request: ExternalRelayRequest, owner: { text: string; requestText: string | null }): RelayLanguage {
  return relayLanguage(ownerTexts(request as unknown as RequestKeys, owner));
}

/**
 * Record the question after the live owner turn's handoff was refused for its
 * project. `context` is the handoff text the turn tried to send.
 */
export async function rememberProjectQuestion(conversationId: string, context: string, code: unknown, now = Date.now()): Promise<boolean> {
  if (typeof code !== "string" || !PROJECT_QUESTION_CODES.has(code) || !context.trim()) return false;
  const run = liveOwnerRelayRunRecord(conversationId);
  const turn = run?.ownerTurn;
  if (!run || !turn?.request || turn.entry?.tier !== "owner" || turn.prototype) return false;
  // An accepted or unresolved handoff in this turn may already have reached a seat.
  if (turn.handoffOutcome && turn.handoffOutcome.status !== "refused") return false;
  const raw = turn.rawRequest as RequestKeys | undefined;
  const chatKey = raw?.chat?.key, requesterKey = raw?.input?.requester?.key;
  if (typeof chatKey !== "string" || typeof requesterKey !== "string") return false;
  const file = questionPath(identityOf(run.relayId, run.targetId, chatKey, requesterKey));
  const question: OwnerProjectQuestion = {
    v: 1, relayId: run.relayId, targetId: run.targetId, chatKey, requesterKey, entryId: turn.entry.id,
    requestId: run.requestId, conversationId, code,
    request: { text: turn.request.text.slice(0, 20_000), requestText: turn.request.requestText?.slice(0, 20_000) ?? null },
    quoted: ownerChain(raw).slice(0, 12).map(text => text.slice(0, 4_000)),
    context: context.slice(0, 40_000), language: relayLanguage(ownerTexts(raw, turn.request)),
    createdAt: new Date(now).toISOString(), expiresAt: new Date(now + LIFETIME_MS).toISOString(),
  };
  const parsed = questionSchema.safeParse(question);
  if (!parsed.success) return false;
  return withFileLockAsync(file, () => {
    const prior = readQuestion(file);
    // A handed-over request keeps its record until expiry: replays answer from it.
    if (prior?.handover && Date.parse(prior.expiresAt) > now) return false;
    writeRelayFile(file, parsed.data);
    return true;
  }, now + LOCK_MS);
}

/** An accepted handoff in the same turn leaves nothing to ask. */
export async function forgetProjectQuestion(run: Pick<RunRecord, "relayId" | "targetId" | "requestId" | "ownerTurn"> | null): Promise<void> {
  const raw = run?.ownerTurn?.rawRequest as RequestKeys | undefined;
  const chatKey = raw?.chat?.key, requesterKey = raw?.input?.requester?.key;
  if (!run || typeof chatKey !== "string" || typeof requesterKey !== "string") return;
  const file = questionPath(identityOf(run.relayId, run.targetId, chatKey, requesterKey));
  await withFileLockAsync(file, () => {
    const prior = readQuestion(file);
    if (prior?.requestId === run.requestId && !prior.handover) removeQuestion(file);
  }, Date.now() + LOCK_MS);
}

export function forgetProjectQuestionFor(conversationId: string): Promise<void> {
  return forgetProjectQuestion(liveOwnerRelayRunRecord(conversationId));
}

function questionFileFor(relayId: string, request: ExternalRelayRequest): string | null {
  const chatKey = request.chat?.key, requesterKey = request.input.requester?.key;
  return chatKey && requesterKey ? questionPath(identityOf(relayId, request.target_id, chatKey, requesterKey)) : null;
}

/** The question this request's own failed handoff left, for its reply. */
export function projectQuestionFor(relayId: string, request: ExternalRelayRequest): OwnerProjectQuestion | null {
  const file = questionFileFor(relayId, request);
  const question = file ? readQuestion(file) : null;
  return question?.requestId === request.request_id && question.relayId === relayId && !question.handover ? question : null;
}

/** A live question another owner message in this chat may answer. Cheap: one file read. */
export function openProjectQuestion(relay: Pick<PairedRelay, "id">, request: ExternalRelayRequest, now = Date.now()): OwnerProjectQuestion | null {
  const file = questionFileFor(relay.id, request);
  const question = file ? readQuestion(file) : null;
  if (!question || question.relayId !== relay.id || question.targetId !== request.target_id
    || question.requestId === request.request_id || Date.parse(question.expiresAt) <= now) return null;
  if (question.handover?.state === "delivered" && question.handover.followUpRequestId !== request.request_id) return null;
  return question;
}

/** The verified owner entry this request comes from now, read from the live settings. */
function liveOwnerEntry(relay: PairedRelay, request: ExternalRelayRequest): string | null {
  const { relays } = readRelayStore();
  const paired = relays.find(item => item.id === relay.id && item.credential === relay.credential);
  const target = paired?.targets.find(item => item.id === request.target_id);
  if (!paired || !target || ownerBindingRefusal(paired, request) || !ownerRequesterTrigger(request.input)) return null;
  if (request.delivery === "guest") {
    const instruction = ownerHandoffFor(paired, target, request, relays);
    return instruction?.entry?.tier === "owner" ? instruction.entry.id : null;
  }
  const grant = elevatedRequesterFor(paired, target, request, relays);
  return grant?.entry.tier === "owner" ? grant.entry.id : null;
}

const seats = () => authorizedManagerSeats(productionManagerAuthoritySources()).filter(seat => seat.project !== null);
/** Projects that can receive an owner handoff: a designated seat, never the Legatus service project. */
const receivers = (directory: Pick<NamedProjectDirectory, "active">) => new Set([...directory.active].filter(project => !isLegatusProject(project)));

const COPY = {
  uk: {
    handed: (project: string | null) => project ? `Передано оркестратору проєкту ${project}.` : "Передано оркестратору названого проєкту.",
    unconfirmed: (project: string | null) => `Запит надіслано оркестратору ${project ? `проєкту ${project}` : "названого проєкту"}, але доставку ще не підтверджено.`,
    refused: (project: string | null) => `Запит не передано: ${project ? `проєкт ${project}` : "названий проєкт"} зараз не може його прийняти. Назвіть інший проєкт.`,
    several: "Запит ще не передано: під цю назву підходить кілька проєктів. Напишіть точну назву.",
    none: "Запит ще не передано: проєкту з такою назвою не знайдено. Напишіть назву проєкту.",
    ask: {
      project_required: "Запит не передано, бо не вказано проєкт. Напишіть назву проєкту наступним повідомленням, і я передам цей самий запит.",
      ambiguous_project: "Запит не передано, бо під цю назву підходить кілька проєктів. Напишіть точну назву наступним повідомленням, і я передам цей самий запит.",
      unknown_project: "Запит не передано, бо проєкту з такою назвою не знайдено. Напишіть назву проєкту наступним повідомленням, і я передам цей самий запит.",
    } as Record<string, string>,
    projects: "Проєкти",
  },
  ru: {
    handed: (project: string | null) => project ? `Передано оркестратору проекта ${project}.` : "Передано оркестратору названного проекта.",
    unconfirmed: (project: string | null) => `Запрос отправлен оркестратору ${project ? `проекта ${project}` : "названного проекта"}, но доставка ещё не подтверждена.`,
    refused: (project: string | null) => `Запрос не передан: ${project ? `проект ${project}` : "названный проект"} сейчас не может его принять. Назовите другой проект.`,
    several: "Запрос ещё не передан: этому названию подходят несколько проектов. Напишите точное название.",
    none: "Запрос ещё не передан: проекта с таким названием не найдено. Напишите название проекта.",
    ask: {
      project_required: "Запрос не передан, потому что не указан проект. Напишите название проекта следующим сообщением, и я передам этот же запрос.",
      ambiguous_project: "Запрос не передан, потому что этому названию подходят несколько проектов. Напишите точное название следующим сообщением, и я передам этот же запрос.",
      unknown_project: "Запрос не передан, потому что проекта с таким названием не найдено. Напишите название проекта следующим сообщением, и я передам этот же запрос.",
    } as Record<string, string>,
    projects: "Проекты",
  },
  en: {
    handed: (project: string | null) => `Handed over to the ${project ? `${project} project's` : "named project's"} orchestrator.`,
    unconfirmed: (project: string | null) => `Sent to the ${project ? `${project} project's` : "named project's"} orchestrator; delivery is not confirmed yet.`,
    refused: (project: string | null) => `Not handed over: ${project ? `the ${project} project` : "the named project"} cannot take it now. Name another project.`,
    several: "Not handed over yet: several projects fit that name. Reply with the exact name.",
    none: "Not handed over yet: no project has that name. Reply with the project's name.",
    ask: {
      project_required: "Not handed over: no project was named. Reply with the project's name and I will pass on this same request.",
      ambiguous_project: "Not handed over: several projects fit that name. Reply with the exact name and I will pass on this same request.",
      unknown_project: "Not handed over: no project has that name. Reply with the project's name and I will pass on this same request.",
    } as Record<string, string>,
    projects: "Projects",
  },
} as const;

/** Only the owner's private chat with the relay may list project names it has not seen. */
const privateOwnerChat = (request: ExternalRelayRequest) => request.delivery !== "guest" && request.chat?.type === "private";

/** Names this chat may show: every candidate in the owner's private chat, else
 * only those whose whole label the chat's own messages already contain. */
function visibleNames(request: ExternalRelayRequest, directory: Pick<NamedProjectDirectory, "labels">, projects: readonly string[]): string[] {
  const labels = projects.map(project => directory.labels.get(project) ?? project).sort((a, b) => a.localeCompare(b));
  if (privateOwnerChat(request)) return labels;
  const words = messageWords(request.input.conversation.map(message => message.text).join("\n"));
  return labels.filter(label => labelInWords(words, label));
}

function withNames(text: string, language: RelayLanguage, names: readonly string[]): string {
  if (!names.length) return text;
  const shown = names.slice(0, MAX_NAMES).join(", ") + (names.length > MAX_NAMES ? ", …" : "");
  return `${text} ${COPY[language].projects}: ${shown}.`;
}

function relayReply(request: ExternalRelayRequest, caps: Pick<AnswerCapabilities, "rich" | "plainMax">, replyTo: string, text: string): ExternalRelayAnswer {
  const points = [...text];
  return { action: "reply", reply_to: request.delivery === "guest" ? null : replyTo,
    text: points.length > caps.plainMax ? points.slice(0, caps.plainMax - 1).join("") + "…" : text,
    ...(caps.rich ? { format: "plain" as const, buttons: [] } : {}) };
}

/** The first question, for a guest handoff whose own reply is fixed text.
 * A guest chat names no project the chat has not shown. */
export function projectQuestionText(question: OwnerProjectQuestion, language: RelayLanguage): string {
  const copy = COPY[language];
  return copy.ask[question.code] ?? copy.ask.project_required!;
}

export type ProjectFollowUpPorts = { deliver?: typeof submitDirective; now?: () => number };

/**
 * Answer the owner's message while a question is open, or return null to let
 * ordinary routing take it. Exactly one fitting project hands the original
 * request over; several or none asks once more, naming what this chat may see.
 */
export async function answerProjectFollowUp(relay: PairedRelay, request: ExternalRelayRequest,
  caps: Pick<AnswerCapabilities, "rich" | "plainMax">, leaseHeld: () => boolean, ports: ProjectFollowUpPorts = {}): Promise<ExternalRelayAnswer | null> {
  const file = questionFileFor(relay.id, request);
  const trigger = ownerRequesterTrigger(request.input);
  if (!file || !trigger) return null;
  const now = ports.now ?? Date.now;
  const deliver = ports.deliver ?? submitDirective;
  return withFileLockAsync(file, async () => {
    let question = openProjectQuestion(relay, request, now());
    if (!question || !leaseHeld()) return null;
    const entryId = liveOwnerEntry(relay, request);
    if (!entryId || entryId !== question.entryId) return null;
    // A bare Latin project name says nothing about the owner's language.
    const said = request.input.request_text || trigger.text;
    const language = /\p{Script=Cyrillic}/u.test(said) || (said.match(/\p{L}+/gu) ?? []).length >= 3
      ? relayLanguage([said], question.language) : question.language;
    const copy = COPY[language];
    const reply = (text: string) => relayReply(request, caps, trigger.id, text);
    const directory = namedProjectDirectory({ includeActiveSeats: false, authorizedSeats: seats });
    const shownName = (project: string, label: string) => privateOwnerChat(request)
      || visibleNames(request, directory, [project]).length ? label : ownerSpelling(question!.handover?.followUp ?? trigger.text, label);

    if (!question.handover) {
      const allowed = receivers(directory);
      const matches = spokenProjectMatches(trigger.text, directory, allowed);
      if (matches.length !== 1) {
        if (question.askedAgain && question.askedAgain.requestId !== request.request_id) { removeQuestion(file); return null; }
        writeRelayFile(file, { ...question, askedAgain: { requestId: request.request_id, text: trigger.text.slice(0, 4_000) } });
        return reply(withNames(matches.length ? copy.several : copy.none, language,
          visibleNames(request, directory, matches.length ? matches : [...allowed])));
      }
      const project = matches[0]!;
      const label = directory.labels.get(project) ?? project;
      const key = bridgeDirectiveId(`relay_owner_project_${createHash("sha256").update(JSON.stringify([file, question.requestId, project])).digest("hex").slice(0, 40)}`, 0);
      question = { ...question, handover: { project, label: label.slice(0, 256), key, followUpRequestId: request.request_id,
        followUp: trigger.text.slice(0, 20_000), state: "sending" } };
      // Intent first: a restart or a retried request resends with this same key.
      writeRelayFile(file, question);
    }
    const handover = question.handover!;
    const name = shownName(handover.project, handover.label);
    if (handover.state === "delivered") return reply(copy.handed(name));
    const quoted = question.quoted.length ? `Owner messages this request replied to: ${JSON.stringify(question.quoted)}\n\n` : "";
    const text = bridgeDirectiveBody(`${OWNER_RELAY_DIRECTIVE}\n\nOwner request: ${JSON.stringify(question.request)}\n\n${quoted}`
      + `The relay asked which project should receive this request. The owner answered: ${JSON.stringify(handover.followUp)}\n\n`
      + `Relay context:\n${question.context}`);
    const allowed = () => leaseHeld() && liveOwnerEntry(relay, request) === question!.entryId
      && seats().some(seat => directory.canonical(seat.project!) === handover.project);
    let delivered: boolean | null;
    try {
      delivered = await deliver(handover.project, handover.key, text, allowed,
        { kind: "agent", role: "owner-relay", conversationId: question.conversationId });
    } catch { delivered = null; }
    if (delivered) {
      writeRelayFile(file, { ...question, handover: { ...handover, state: "delivered" } });
      return reply(copy.handed(name));
    }
    if (delivered === false) {
      // Nothing was admitted under this key: the owner may name another project.
      const open: OwnerProjectQuestion = { ...question };
      delete open.handover;
      writeRelayFile(file, open);
      return reply(copy.refused(name));
    }
    return reply(copy.unconfirmed(name));
  }, now() + LOCK_MS);
}
