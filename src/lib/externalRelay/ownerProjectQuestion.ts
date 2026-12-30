import { createHash } from "node:crypto";
import fs from "node:fs";
import { z } from "zod";
import { bridgeDirectiveBody, bridgeDirectiveId } from "@/lib/bridge/directive";
import { statePath } from "@/lib/configDir";
import { authorizedManagerSeats } from "@/lib/orchestrator/authority";
import { productionManagerAuthoritySources } from "@/lib/orchestrator/managerAuthoritySources";
import { readableProjectName } from "@/lib/displayNames";
import { namedProjectDirectory, projectHint, ProjectNameRefusal, resolveNamedProject, type NamedProjectDirectory } from "@/lib/projects/nameResolution";
import { isLegatusProject } from "@/lib/projects/serviceProject";
import type { AnswerCapabilities } from "./answerV2";
import { submitDirective } from "./dmTask";
import { liveOwnerRelayRunRecord, OWNER_RELAY_DIRECTIVE } from "./ownerAuthority";
import { liveOwnerEntry } from "./profile";
import { ownerRequesterTrigger, type ExternalRelayAnswer, type ExternalRelayRequest } from "./protocol";
import { labelInWords, messageWords, ownerSpelling, relayLanguage, type RelayLanguage } from "./spokenProjects";
import { withFileLockAsync, writeRelayFile, type PairedRelay, type RunRecord } from "./store";
import { markRelayServiceReply, relayServiceLanguage } from "./serviceStatus";

/**
 * An owner handoff that failed only because the project was missing or not
 * recognised leaves a question in that owner's chat with the target. The
 * owner's next message there that selects exactly one project answers it:
 * the original request goes to that project's orchestrator once, under a key
 * fixed by the question. Only the live verified owner entry that asked can
 * answer it.
 *
 * One record per owner, chat and target holds the open question and the
 * handovers already made. Every transition is one atomic write under one lock,
 * so a request is handed over at most once, and a handover kept for replays
 * never blocks the next request's question.
 */

export const PROJECT_QUESTION_CODES: ReadonlySet<string> = new Set(["project_required", "ambiguous_project", "unknown_project"]);
const LIFETIME_MS = 30 * 60_000;
/** A handover answers its own redelivered follow-up, and refuses a second question for its request, this long. */
const HANDOVER_KEEP_MS = 24 * 60 * 60_000;
const MAX_HANDOVERS = 16;
const LOCK_MS = 5_000;
const MAX_NAMES = 8;
const EXCERPT_POINTS = 80;
const bounded = (max: number) => z.string().min(1).max(max);
const questionSchema = z.strictObject({
  entryId: bounded(128), requestId: bounded(128), conversationId: bounded(256), code: bounded(64),
  request: z.strictObject({ text: z.string().max(20_000), requestText: z.string().max(20_000).nullable() }),
  /** The owner's own earlier messages this request replied to, verbatim. */
  quoted: z.array(z.string().max(4_000)).max(12),
  context: z.string().max(40_000),
  language: z.enum(["uk", "ru", "en"]),
  /** The projects an ambiguous name fit, with what tells them apart. */
  candidates: z.array(z.strictObject({ name: bounded(256), seat: z.boolean(), folder: bounded(256).nullable() })).max(MAX_NAMES).optional(),
  createdAt: z.iso.datetime(), expiresAt: z.iso.datetime(),
  /** The follow-up that was asked again; a second ambiguity closes the question. */
  askedAgain: z.strictObject({ requestId: bounded(128), text: z.string().max(4_000) }).optional(),
  /** The earlier open request this question took the place of, in the owner's words. */
  replaced: z.strictObject({ requestId: bounded(128), excerpt: z.string().max(400) }).optional(),
});
const handoverSchema = z.strictObject({
  question: questionSchema,
  project: bounded(256), label: bounded(256), key: bounded(128), followUpRequestId: bounded(128),
  followUp: z.string().max(20_000), state: z.enum(["sending", "delivered"]), keepUntil: z.iso.datetime(),
});
const recordSchema = z.strictObject({
  v: z.literal(2),
  relayId: bounded(128), targetId: bounded(128), chatKey: bounded(64), requesterKey: bounded(128),
  open: questionSchema.nullable(),
  handovers: z.array(handoverSchema).max(MAX_HANDOVERS),
});
export type OwnerProjectQuestion = z.infer<typeof questionSchema>;
type Handover = z.infer<typeof handoverSchema>;
type QuestionRecord = z.infer<typeof recordSchema>;

const identityOf = (relayId: string, targetId: string, chatKey: string, requesterKey: string) =>
  createHash("sha256").update(JSON.stringify([relayId, targetId, chatKey, requesterKey])).digest("hex");
const questionPath = (identity: string) => statePath(`external-relay/owner-project-questions/${identity}.json`);

function readRecord(file: string): QuestionRecord | null {
  try { return recordSchema.parse(JSON.parse(fs.readFileSync(file, "utf8"))); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    // A record no writer of this version produced cannot authorize a handoff.
    console.warn("Relay owner project question unreadable", error instanceof Error ? error.name : "unknown");
    return null;
  }
}

const live = (until: string, now: number) => Date.parse(until) > now;
const liveOpen = (record: QuestionRecord | null, now: number) => record?.open && live(record.open.expiresAt, now) ? record.open : null;
const liveHandovers = (record: QuestionRecord, now: number) => record.handovers.filter(handover => live(handover.keepUntil, now));

function writeRecord(file: string, record: QuestionRecord) {
  writeRelayFile(file, recordSchema.parse(record));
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

/** The owner's request in their own words, short enough to name it in a reply. */
export function requestExcerpt(question: Pick<OwnerProjectQuestion, "request" | "quoted">): string {
  const said = [question.request.requestText ?? "", question.request.text, ...question.quoted]
    .map(text => text.replace(/https?:\/\/\S+/giu, " ").replace(/(^|\s)[@/][\p{L}\p{N}_]+/gu, " ").replace(/\s+/gu, " ").trim())
    .find(text => /[\p{L}\p{N}]/u.test(text)) ?? "";
  const points = [...said];
  return points.length > EXCERPT_POINTS ? `${points.slice(0, EXCERPT_POINTS - 1).join("").trimEnd()}…` : said;
}

/** The candidates a refusal named, bounded to what the record keeps. */
function questionCandidates(value: unknown): Pick<OwnerProjectQuestion, "candidates"> {
  if (!Array.isArray(value)) return {};
  const candidates = value.slice(0, MAX_NAMES).flatMap((row: { name?: unknown; seat?: unknown; folder?: unknown }) =>
    row && typeof row.name === "string" && row.name.trim() && typeof row.seat === "boolean"
      ? [{ name: row.name.slice(0, 256), seat: row.seat, folder: typeof row.folder === "string" && row.folder ? row.folder.slice(0, 256) : null }] : []);
  return candidates.length > 1 ? { candidates } : {};
}

export type RememberedProjectQuestion = { recorded: boolean; replaced: string | null };

/**
 * Record the question after the live owner turn's handoff was refused for its
 * project. `context` is the handoff text the turn tried to send. An earlier
 * open question in the same chat is replaced, and the result names it so the
 * owner hears that it is no longer waiting.
 */
export async function rememberProjectQuestion(conversationId: string, context: string, code: unknown, now = Date.now(), candidateNames?: unknown): Promise<RememberedProjectQuestion> {
  const none = { recorded: false, replaced: null };
  if (typeof code !== "string" || !PROJECT_QUESTION_CODES.has(code) || !context.trim()) return none;
  const run = liveOwnerRelayRunRecord(conversationId);
  const turn = run?.ownerTurn;
  // An explicit forward already has a destination and frozen message text.
  if (!run || !turn?.request || turn.entry?.tier !== "owner" || turn.prototype || turn.context?.forward) return none;
  // An accepted or unresolved handoff in this turn may already have reached a seat.
  if (turn.handoffOutcome && turn.handoffOutcome.status !== "refused") return none;
  const raw = turn.rawRequest as RequestKeys | undefined;
  const chatKey = raw?.chat?.key, requesterKey = raw?.input?.requester?.key;
  if (typeof chatKey !== "string" || typeof requesterKey !== "string") return none;
  const file = questionPath(identityOf(run.relayId, run.targetId, chatKey, requesterKey));
  const question: OwnerProjectQuestion = {
    entryId: turn.entry.id, requestId: run.requestId, conversationId, code,
    request: { text: turn.request.text.slice(0, 20_000), requestText: turn.request.requestText?.slice(0, 20_000) ?? null },
    quoted: ownerChain(raw).slice(0, 12).map(text => text.slice(0, 4_000)),
    context: context.slice(0, 40_000), language: relayLanguage(ownerTexts(raw, turn.request)),
    ...(code === "ambiguous_project" ? questionCandidates(candidateNames) : {}),
    createdAt: new Date(now).toISOString(), expiresAt: new Date(now + LIFETIME_MS).toISOString(),
  };
  if (!questionSchema.safeParse(question).success) return none;
  return withFileLockAsync<RememberedProjectQuestion>(file, () => {
    const prior = readRecord(file);
    const record: QuestionRecord = prior && prior.relayId === run.relayId && prior.targetId === run.targetId
      ? { ...prior, handovers: liveHandovers(prior, now) }
      : { v: 2, relayId: run.relayId, targetId: run.targetId, chatKey, requesterKey, open: null, handovers: [] };
    // A request handed over once is never asked about again, also on a retried turn.
    if (record.handovers.some(handover => handover.question.requestId === run.requestId)) return none;
    const open = liveOpen(record, now);
    const replaced = open && open.requestId !== run.requestId ? { requestId: open.requestId, excerpt: requestExcerpt(open) }
      : open?.replaced;
    writeRecord(file, { ...record, open: { ...question, ...(replaced ? { replaced } : {}) } });
    return { recorded: true, replaced: replaced?.excerpt ?? null };
  }, now + LOCK_MS);
}

function recordFileFor(run: Pick<RunRecord, "relayId" | "targetId" | "ownerTurn"> | null): string | null {
  const raw = run?.ownerTurn?.rawRequest as RequestKeys | undefined;
  const chatKey = raw?.chat?.key, requesterKey = raw?.input?.requester?.key;
  return run && typeof chatKey === "string" && typeof requesterKey === "string"
    ? questionPath(identityOf(run.relayId, run.targetId, chatKey, requesterKey)) : null;
}

/** An accepted handoff in the same turn leaves nothing to ask. */
export async function forgetProjectQuestion(run: Pick<RunRecord, "relayId" | "targetId" | "requestId" | "ownerTurn"> | null): Promise<void> {
  const file = recordFileFor(run);
  if (!run || !file) return;
  await withFileLockAsync(file, () => {
    const record = readRecord(file);
    if (record?.open?.requestId === run.requestId) writeRecord(file, { ...record, open: null });
  }, Date.now() + LOCK_MS);
}

export function forgetProjectQuestionFor(conversationId: string): Promise<void> {
  return forgetProjectQuestion(liveOwnerRelayRunRecord(conversationId));
}

function questionFileFor(relayId: string, request: ExternalRelayRequest): string | null {
  const chatKey = request.chat?.key, requesterKey = request.input.requester?.key;
  return chatKey && requesterKey ? questionPath(identityOf(relayId, request.target_id, chatKey, requesterKey)) : null;
}

function recordFor(relayId: string, request: ExternalRelayRequest): QuestionRecord | null {
  const file = questionFileFor(relayId, request);
  const record = file ? readRecord(file) : null;
  return record && record.relayId === relayId && record.targetId === request.target_id ? record : null;
}

/** The question this request's own failed handoff left, for its reply. */
export function projectQuestionFor(relayId: string, request: ExternalRelayRequest, now = Date.now()): OwnerProjectQuestion | null {
  const open = liveOpen(recordFor(relayId, request), now);
  return open?.requestId === request.request_id ? open : null;
}

/** The handover this exact follow-up made, which its redelivery replays or resumes. */
function ownHandover(record: QuestionRecord, request: ExternalRelayRequest, now: number): Handover | null {
  return liveHandovers(record, now).find(handover => handover.followUpRequestId === request.request_id) ?? null;
}

/**
 * The question this owner message may answer: an open question from an
 * earlier request, or the handover this same message already started.
 * Cheap: one file read. Whether the message is an answer at all is decided
 * by `answerProjectFollowUp`.
 */
export function openProjectQuestion(relay: Pick<PairedRelay, "id">, request: ExternalRelayRequest, now = Date.now()): OwnerProjectQuestion | null {
  const record = recordFor(relay.id, request);
  if (!record) return null;
  const own = ownHandover(record, request, now);
  if (own) return own.question;
  const open = liveOpen(record, now);
  return open && open.requestId !== request.request_id ? open : null;
}

const seats = () => authorizedManagerSeats(productionManagerAuthoritySources()).filter(seat => seat.project !== null);
/** Projects that can receive an owner handoff: a designated seat, never the Legatus service project. */
const receivers = (directory: Pick<NamedProjectDirectory, "active">) => new Set([...directory.active].filter(project => !isLegatusProject(project)));

const COPY = {
  uk: {
    handed: (project: string | null, request: string) => `${project ? `Передано оркестратору проєкту ${project}` : "Передано оркестратору названого проєкту"}${request ? `: «${request}»` : ""}.`,
    unconfirmed: (project: string | null, request: string) => `Запит${request ? ` «${request}»` : ""} надіслано оркестратору ${project ? `проєкту ${project}` : "названого проєкту"}, але доставку ще не підтверджено.`,
    refused: (project: string | null, request: string) => `Запит${request ? ` «${request}»` : ""} не передано: ${project ? `проєкт ${project}` : "названий проєкт"} зараз не може його прийняти. Назвіть інший проєкт.`,
    refusedClosed: (project: string | null, request: string) => `Запит${request ? ` «${request}»` : ""} не передано: ${project ? `проєкт ${project}` : "названий проєкт"} зараз не може його прийняти. Надішліть цей запит ще раз.`,
    several: "Запит ще не передано: під цю назву підходить кілька проєктів. Напишіть точну назву.",
    ask: {
      project_required: "Запит не передано, бо не вказано проєкт. Напишіть назву проєкту наступним повідомленням, і я передам цей самий запит.",
      ambiguous_project: "Запит не передано, бо під цю назву підходить кілька проєктів. Напишіть точну назву наступним повідомленням, і я передам цей самий запит.",
      unknown_project: "Запит не передано, бо проєкту з такою назвою не знайдено. Напишіть назву проєкту наступним повідомленням, і я передам цей самий запит.",
    } as Record<string, string>,
    replaced: (request: string) => `Попередній запит «${request}» не передано, і він більше не чекає на назву проєкту.`,
    projects: "Проєкти",
    unnamed: "Проєкт без назви",
  },
  ru: {
    handed: (project: string | null, request: string) => `${project ? `Передано оркестратору проекта ${project}` : "Передано оркестратору названного проекта"}${request ? `: «${request}»` : ""}.`,
    unconfirmed: (project: string | null, request: string) => `Запрос${request ? ` «${request}»` : ""} отправлен оркестратору ${project ? `проекта ${project}` : "названного проекта"}, но доставка ещё не подтверждена.`,
    refused: (project: string | null, request: string) => `Запрос${request ? ` «${request}»` : ""} не передан: ${project ? `проект ${project}` : "названный проект"} сейчас не может его принять. Назовите другой проект.`,
    refusedClosed: (project: string | null, request: string) => `Запрос${request ? ` «${request}»` : ""} не передан: ${project ? `проект ${project}` : "названный проект"} сейчас не может его принять. Отправьте этот запрос ещё раз.`,
    several: "Запрос ещё не передан: этому названию подходят несколько проектов. Напишите точное название.",
    ask: {
      project_required: "Запрос не передан, потому что не указан проект. Напишите название проекта следующим сообщением, и я передам этот же запрос.",
      ambiguous_project: "Запрос не передан, потому что этому названию подходят несколько проектов. Напишите точное название следующим сообщением, и я передам этот же запрос.",
      unknown_project: "Запрос не передан, потому что проекта с таким названием не найдено. Напишите название проекта следующим сообщением, и я передам этот же запрос.",
    } as Record<string, string>,
    replaced: (request: string) => `Предыдущий запрос «${request}» не передан и больше не ждёт названия проекта.`,
    projects: "Проекты",
    unnamed: "Проект без названия",
  },
  en: {
    handed: (project: string | null, request: string) => `Handed over to the ${project ? `${project} project's` : "named project's"} orchestrator${request ? `: "${request}"` : ""}.`,
    unconfirmed: (project: string | null, request: string) => `The request${request ? ` "${request}"` : ""} was sent to the ${project ? `${project} project's` : "named project's"} orchestrator; delivery is not confirmed yet.`,
    refused: (project: string | null, request: string) => `The request${request ? ` "${request}"` : ""} was not handed over: ${project ? `the ${project} project` : "the named project"} cannot take it now. Name another project.`,
    refusedClosed: (project: string | null, request: string) => `The request${request ? ` "${request}"` : ""} was not handed over: ${project ? `the ${project} project` : "the named project"} cannot take it now. Send that request again.`,
    several: "Not handed over yet: several projects fit that name. Reply with the exact name.",
    ask: {
      project_required: "Not handed over: no project was named. Reply with the project's name and I will pass on this same request.",
      ambiguous_project: "Not handed over: several projects fit that name. Reply with the exact name and I will pass on this same request.",
      unknown_project: "Not handed over: no project has that name. Reply with the project's name and I will pass on this same request.",
    } as Record<string, string>,
    replaced: (request: string) => `The earlier request "${request}" was not handed over and no longer waits for a project.`,
    projects: "Projects",
    unnamed: "Unnamed project",
  },
} as const;

/** Only the owner's private chat with the relay may list project names it has not seen. */
const privateOwnerChat = (request: ExternalRelayRequest) => request.delivery !== "guest" && request.chat?.type === "private";

/** A project's name as this chat reads it, never its key. */
const shownLabel = (directory: Pick<NamedProjectDirectory, "nameOf">, project: string, language: RelayLanguage) =>
  directory.nameOf(project) ?? COPY[language].unnamed;

/** Names this chat may show: every candidate in the owner's private chat, else
 * only those whose whole label the chat's own messages already contain. */
function visibleNames(request: ExternalRelayRequest, directory: Pick<NamedProjectDirectory, "nameOf">, projects: readonly string[], language: RelayLanguage): string[] {
  const labels = projects.map(project => shownLabel(directory, project, language)).sort((a, b) => a.localeCompare(b));
  if (privateOwnerChat(request)) return labels;
  const words = messageWords(request.input.conversation.map(message => message.text).join("\n"));
  return labels.filter(label => labelInWords(words, label));
}

/** The visible labels, each repeated label followed by what tells its projects apart. */
function distinguishedNames(request: ExternalRelayRequest, directory: Pick<NamedProjectDirectory, "nameOf" | "detail">, projects: readonly string[], language: RelayLanguage): string[] {
  const shown = visibleNames(request, directory, projects, language);
  const repeated = new Set(shown.filter((label, index) => shown.indexOf(label) !== index));
  if (!repeated.size) return shown;
  const folders = privateOwnerChat(request);
  return projects.map(project => ({ project, label: shownLabel(directory, project, language) })).filter(row => repeated.has(row.label))
    .map(row => `${row.label} [${projectHint(directory.detail(row.project), folders)}]`)
    .concat(shown.filter(label => !repeated.has(label)));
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

/** The candidates this chat may be told about: all of them, with their folders,
 * in the owner's private chat; elsewhere only those whose whole label the chat's
 * own messages already contain, without folders. */
export function visibleQuestionCandidates(request: ExternalRelayRequest, question: Pick<OwnerProjectQuestion, "candidates">, language: RelayLanguage): string[] {
  const candidates = question.candidates ?? [];
  const privateChat = privateOwnerChat(request);
  const words = privateChat ? null : messageWords(request.input.conversation.map(message => message.text).join("\n"));
  return candidates.filter(candidate => !words || labelInWords(words, candidate.name))
    .map(candidate => `${readableProjectName(candidate.name) ?? COPY[language].unnamed} [${projectHint(candidate, privateChat)}]`);
}

/** The first question, for a guest handoff whose own reply is fixed text.
 * It names only the candidates `shown` allows, so a guest chat hears no project
 * the chat has not shown. */
export function projectQuestionText(question: OwnerProjectQuestion, language: RelayLanguage, shown: readonly string[] = []): string {
  const copy = COPY[language];
  const ask = copy.ask[question.code] ?? copy.ask.project_required!;
  const named = question.code === "ambiguous_project" ? withNames(ask, language, shown) : ask;
  return question.replaced ? `${named} ${copy.replaced(question.replaced.excerpt)}` : named;
}

/** A project selection can be addressed to the bot and punctuated. The text
 * before any comma must be the name itself or an explicit project field; a
 * qualifier after the comma belongs to the pending request. */
function selectionName(text: string): string | null {
  const selection = text.trim().replace(/^(?:@[\w]+[ \t]+)+/u, "")
    .replace(/^(?:project|проєкт|проект)[ \t]*:[ \t]*/iu, "").replace(/[.!]+$/u, "").trimEnd();
  // The handover payload keeps the full reply, qualifier included.
  const name = selection.split(",", 1)[0]!.trimEnd();
  return name.length <= 256 && /^[\p{L}\p{N}][\p{L}\p{M}\p{N}._ \t-]*$/u.test(name)
    && !/^(?:repo|dir)[._-]+[a-f0-9]{7,}$/iu.test(name) ? name : null;
}

function projectSelectionMatches(name: string, directory: NamedProjectDirectory): string[] {
  const allowed = receivers(directory);
  try {
    const project = resolveNamedProject(name, directory);
    return allowed.has(project) ? [project] : [];
  } catch (error) {
    if (!(error instanceof ProjectNameRefusal)) throw error;
    // A name the resolver does not know is not matched by sound: the owner turn's agent reads it with the seat list.
    if (error.details.code === "unknown_project") return [];
    const candidates = Array.isArray(error.details.candidates)
      ? error.details.candidates.filter((project): project is string => typeof project === "string" && allowed.has(project)) : [];
    // Eligibility may hide candidates, but it does not disambiguate an identity collision.
    return candidates.length > 1 ? candidates : [];
  }
}

export type ProjectFollowUpPorts = { deliver?: typeof submitDirective; now?: () => number };

/**
 * Answer the owner's message while a question is open, or return null to let
 * ordinary routing take it. A selection of exactly one fitting project hands
 * the original request over. An ambiguous selection asks once more, naming
 * what this chat may see. Other messages leave the question open.
 */
export async function answerProjectFollowUp(relay: PairedRelay, request: ExternalRelayRequest,
  caps: Pick<AnswerCapabilities, "rich" | "plainMax">, leaseHeld: () => boolean, ports: ProjectFollowUpPorts = {}): Promise<ExternalRelayAnswer | null> {
  const file = questionFileFor(relay.id, request);
  const trigger = ownerRequesterTrigger(request.input);
  if (!file || !trigger) return null;
  const now = ports.now ?? Date.now;
  const deliver = ports.deliver ?? submitDirective;
  return withFileLockAsync(file, async () => {
    let record = recordFor(relay.id, request);
    if (!record || !leaseHeld()) return null;
    const at = now();
    let handover = ownHandover(record, request, at);
    const question = handover?.question ?? liveOpen(record, at);
    if (!question || (!handover && question.requestId === request.request_id)) return null;
    const entryId = liveOwnerEntry(relay, request);
    if (!entryId || entryId !== question.entryId) return null;
    const selection = handover ? null : selectionName(trigger.text);
    if (!handover && selection === null) return null;
    // A bare Latin project name says nothing about the owner's language.
    const said = request.input.request_text || trigger.text;
    const language = /\p{Script=Cyrillic}/u.test(said) || (said.match(/\p{L}+/gu) ?? []).length >= 3
      ? relayLanguage([said], question.language) : question.language;
    const copy = COPY[language];
    const reply = (text: string) => relayReply(request, caps, trigger.id, text);
    const directory = namedProjectDirectory({ includeActiveSeats: false, authorizedSeats: seats });
    const shownName = (project: string, label: string, followUp: string) => privateOwnerChat(request)
      || visibleNames(request, directory, [project], language).length ? label : ownerSpelling(followUp, label);

    if (!handover) {
      const matches = projectSelectionMatches(selection!, directory);
      if (!matches.length) return null;
      if (matches.length > 1) {
        if (question.askedAgain && question.askedAgain.requestId !== request.request_id) {
          writeRecord(file, { ...record, open: null });
          return null;
        }
        writeRecord(file, { ...record, open: { ...question, askedAgain: { requestId: request.request_id, text: trigger.text.slice(0, 4_000) } } });
        return reply(withNames(copy.several, language, distinguishedNames(request, directory, matches, language)));
      }
      const project = matches[0]!;
      const label = shownLabel(directory, project, language);
      const key = bridgeDirectiveId(`relay_owner_project_${createHash("sha256").update(JSON.stringify([file, question.requestId, project])).digest("hex").slice(0, 40)}`, 0);
      handover = { question, project, label: label.slice(0, 256), key, followUpRequestId: request.request_id,
        followUp: trigger.text.slice(0, 20_000), state: "sending", keepUntil: new Date(at + HANDOVER_KEEP_MS).toISOString() };
      // Intent first, in the same write that closes the question: a restart or
      // a retried request resends with this same key, and no later message can
      // answer the question again.
      record = { ...record, open: null, handovers: [...liveHandovers(record, at), handover].slice(-MAX_HANDOVERS) };
      writeRecord(file, record);
    }
    const current = handover;
    const name = shownName(current.project, current.label, current.followUp);
    const excerpt = requestExcerpt(current.question);
    if (current.state === "delivered") return reply(copy.handed(name, excerpt));
    const serviceLanguage = relayServiceLanguage(relay, request);
    const quoted = current.question.quoted.length ? `Owner messages this request replied to: ${JSON.stringify(current.question.quoted)}\n\n` : "";
    const text = bridgeDirectiveBody(`${OWNER_RELAY_DIRECTIVE}\n\nOwner request: ${JSON.stringify(current.question.request)}\n\n${quoted}`
      + `The relay asked which project should receive this request. The owner answered: ${JSON.stringify(current.followUp)}\n\n`
      + `Relay context:\n${current.question.context}`);
    const allowed = () => leaseHeld() && liveOwnerEntry(relay, request) === current.question.entryId
      && seats().some(seat => directory.canonical(seat.project!) === current.project);
    let delivered: boolean | null;
    try {
      delivered = await deliver(current.project, current.key, text, allowed,
        { kind: "agent", role: "owner-relay", conversationId: current.question.conversationId });
    } catch { delivered = null; }
    // The lock is held across the send, so the record read above is current.
    const others = record.handovers.filter(item => item.followUpRequestId !== current.followUpRequestId);
    if (delivered === true) {
      writeRecord(file, { ...record, handovers: [...others, { ...current, state: "delivered" }] });
      return reply(copy.handed(name, excerpt));
    }
    if (delivered === false) {
      // Proved not admitted under this key: the question opens again, so the
      // owner may name another project. A newer open question is never
      // displaced; this request then has to be sent again.
      const newer = liveOpen(record, now());
      const reopened: OwnerProjectQuestion = { ...current.question };
      delete reopened.askedAgain;
      writeRecord(file, { ...record, open: newer ?? reopened, handovers: others });
      return reply(newer ? copy.refusedClosed(name, excerpt) : copy.refused(name, excerpt));
    }
    // Unknown: the handover stays in flight under its key. Only a redelivery
    // of this same follow-up resends it; no other project is offered.
    return markRelayServiceReply(reply(COPY[serviceLanguage ?? language].unconfirmed(name, excerpt)),
      "handoff_uncertain", serviceLanguage);
  }, now() + LOCK_MS);
}
