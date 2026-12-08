import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { bridgeDirectiveBody, bridgeDirectiveId } from "@/lib/bridge/directive";
import { statePath } from "@/lib/configDir";
import { authorizedManagerSeats } from "@/lib/orchestrator/authority";
import { productionManagerAuthoritySources } from "@/lib/orchestrator/managerAuthoritySources";
import { namedProjectDirectory } from "@/lib/projects/nameResolution";
import { isLegatusProject } from "@/lib/projects/serviceProject";
import type { AnswerCapabilities } from "./answerV2";
import { chooseRelayRoute, routeEvidence, routeLabelsShown, type RelayRoute } from "./contextRoute";
import { submitDirective } from "./dmTask";
import { OWNER_RELAY_DIRECTIVE } from "./ownerAuthority";
import { liveOwnerEntry } from "./ownerProjectQuestion";
import { ownerRequesterTrigger, type ExternalRelayAnswer, type ExternalRelayRequest } from "./protocol";
import { relayLanguage, type RelayLanguage } from "./spokenProjects";
import { readRelayStore, RelayStoreBusy, withFileLockAsync, writeRelayFile, type PairedRelay } from "./store";

/**
 * A verified owner's relay request that arrives while every account the
 * target may use is at its limit is saved here before anything that needs a
 * model, and handed to the designated seat of the project its own context
 * points to. No agent, intent probe or account is needed for that: the route
 * comes from the request and its chat, and the seat's durable queue holds the
 * directive until its own conversation can take it.
 *
 * The record's identity is the relay, target, chat and Telegram message, so a
 * redelivered claim of the same message reads the same record. Every attempt
 * sends one directive key fixed by that identity, so a restart, a repeated
 * claim or an unknown admission recovers the first send instead of making a
 * second one. A record is written before the first send and changes state only
 * on the seat's own answer.
 */

const LOCK_MS = 5_000;
/** A saved request the seat never admitted raises an alarm and stops retrying after this. */
export const OWNER_PARKED_LIFETIME_MS = 7 * 24 * 60 * 60_000;
/** A queued request's record stays readable for the owner's follow-up questions this long. */
const KEEP_MS = 7 * 24 * 60 * 60_000;
const MAX_RECORDS = 256;
const RECOVERY_BATCH = 8;
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const bounded = (max: number) => z.string().min(1).max(max);
const parkedSchema = z.strictObject({
  v: z.literal(1),
  identity: hash, relayId: bounded(128), targetId: bounded(128), chatKey: bounded(64),
  chatType: z.enum(["private", "group", "supergroup", "channel"]).nullable(), guest: z.boolean(),
  requester: z.strictObject({ key: bounded(128), is_admin: z.boolean(), can_restrict_members: z.boolean(),
    can_delete_messages: z.boolean(), is_anonymous_admin: z.boolean(), is_owner: z.boolean() }),
  trigger: z.strictObject({ id: bounded(128), text: z.string().max(20_000) }),
  requestText: z.string().max(4_000).nullable(),
  /** The owner's own messages the trigger replies to, nearest first. */
  quoted: z.array(z.string().max(4_000)).max(12),
  entryId: bounded(128), requestId: bounded(128),
  /** installLabel names this installation, which receives the request; mentionedInstallLabel is a linked install the chat named, as context only. */
  project: bounded(256), label: bounded(256), installLabel: bounded(256).nullable(), mentionedInstallLabel: bounded(256).nullable().optional(),
  /** target: the relay target's configured project, as on the live handoff path. */
  basis: z.enum(["named", "target", "context", "default"]),
  key: bounded(200),
  /** parked: no seat admission yet (uncertain when the last answer was unknown); queued: the seat admitted it; expired: never admitted. */
  state: z.enum(["parked", "queued", "expired"]), uncertain: z.boolean(),
  attempts: z.number().int().min(0).max(1_000_000),
  receivedAt: z.iso.datetime(), updatedAt: z.iso.datetime(),
});
export type ParkedOwnerRequest = z.infer<typeof parkedSchema>;

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const root = () => statePath("external-relay/owner-parked");
const chatDirectory = (relayId: string, targetId: string, chatKey: string, requesterKey: string) =>
  path.join(root(), digest([relayId, targetId, chatKey, requesterKey]));
const fileName = /^[a-f0-9]{64}\.json$/;

function readParked(file: string): ParkedOwnerRequest | null {
  try { return parkedSchema.parse(JSON.parse(fs.readFileSync(file, "utf8"))); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    console.warn("Relay saved owner request unreadable", error instanceof Error ? error.name : "unknown");
    return null;
  }
}

function writeParked(file: string, record: ParkedOwnerRequest) { writeRelayFile(file, parkedSchema.parse(record)); }

type Located = { file: string; identity: string; trigger: NonNullable<ReturnType<typeof ownerRequesterTrigger>> };
function locate(relay: Pick<PairedRelay, "id">, request: ExternalRelayRequest): Located | null {
  const trigger = ownerRequesterTrigger(request.input);
  const chatKey = request.chat?.key, requesterKey = request.input.requester?.key;
  if (!trigger || !chatKey || !requesterKey) return null;
  const identity = digest([relay.id, request.target_id, chatKey, trigger.id]);
  return { file: path.join(chatDirectory(relay.id, request.target_id, chatKey, requesterKey), `${identity}.json`), identity, trigger };
}

/** True when this exact owner message was already saved. One stat, no parse. */
export function ownerRequestParked(relay: Pick<PairedRelay, "id">, request: ExternalRelayRequest): boolean {
  const found = locate(relay, request);
  return !!found && fs.existsSync(found.file);
}

/** The owner's own messages the trigger replies to, nearest first. */
function ownerChain(request: ExternalRelayRequest, triggerId: string): string[] {
  const byId = new Map(request.input.conversation.map(message => [message.id, message]));
  const author = request.input.requester?.key;
  const texts: string[] = [];
  let current = byId.get(byId.get(triggerId)?.reply_to ?? "");
  for (let depth = 0; current && depth < 12; depth++) {
    if (current.author.key === author && !current.author.self) texts.push(current.text.slice(0, 4_000));
    current = current.reply_to ? byId.get(current.reply_to) : undefined;
  }
  return texts;
}

const seats = () => authorizedManagerSeats(productionManagerAuthoritySources()).filter(seat => seat.project !== null);
const directoryNow = () => namedProjectDirectory({ includeActiveSeats: false, authorizedSeats: seats });
/** The project directory, and the projects with a designated seat an owner request may be routed to. */
export function ownerRouteScope() {
  const directory = directoryNow();
  return { directory, eligible: new Set([...directory.active].filter(project => !isLegatusProject(project))) };
}

function countRecords(): number {
  let count = 0;
  try {
    for (const chat of fs.readdirSync(root())) {
      try { count += fs.readdirSync(path.join(root(), chat)).filter(name => fileName.test(name)).length; }
      catch { /* A chat directory removed meanwhile holds nothing. */ }
    }
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  return count;
}

/** The request the saved record came from, rebuilt for the live authority checks. */
function savedRequest(record: ParkedOwnerRequest): ExternalRelayRequest {
  return {
    target_id: record.targetId, ...(record.guest ? { delivery: "guest" } : {}),
    chat: { key: record.chatKey, ...(record.chatType ? { type: record.chatType } : {}) },
    input: { requester: record.requester, respond_to: record.trigger.id, request_text: record.requestText,
      conversation: [{ id: record.trigger.id, text: record.trigger.text, reply_to: null,
        author: { key: record.requester.key, name: "owner", self: false }, sent_at: record.receivedAt }] },
  } as unknown as ExternalRelayRequest;
}

function directiveText(record: ParkedOwnerRequest): string {
  const quoted = record.quoted.length ? `\n\nOwner messages this request replied to: ${JSON.stringify(record.quoted)}` : "";
  const mentioned = record.mentionedInstallLabel ? ` The chat names the linked installation ${JSON.stringify(record.mentionedInstallLabel)}, which shares this project; relay to its seat if the work is there.` : "";
  return bridgeDirectiveBody(`${OWNER_RELAY_DIRECTIVE}\n\nThe Telegram relay saved this owner request at ${record.receivedAt}, while every model account its target may use was at its limit, and hands it to this project's orchestrator unchanged. Its project was chosen from the request and its chat; the request may concern work on another linked installation that shares this project.${mentioned}\n\nOwner request: ${JSON.stringify({ text: record.trigger.text, requestText: record.requestText })}${quoted}`);
}

export type ParkedPorts = { deliver?: typeof submitDirective; now?: () => number };

/** One delivery attempt under the record's lock. The seat's answer alone moves the state. */
async function attempt(relay: PairedRelay, file: string, record: ParkedOwnerRequest, ports: ParkedPorts, extraAllowed: () => boolean = () => true): Promise<ParkedOwnerRequest> {
  if (record.state !== "parked") return record;
  const now = ports.now ?? Date.now;
  const request = savedRequest(record);
  const allowed = () => extraAllowed() && liveOwnerEntry(relay, request) === record.entryId
    && seats().some(seat => directoryNow().canonical(seat.project!) === record.project);
  if (!allowed()) return record;
  let delivered: boolean | null;
  try { delivered = await (ports.deliver ?? submitDirective)(record.project, record.key, directiveText(record), allowed); }
  catch { delivered = null; }
  const next: ParkedOwnerRequest = { ...record, attempts: record.attempts + 1, updatedAt: new Date(now()).toISOString(),
    ...(delivered === true ? { state: "queued" as const, uncertain: false } : { uncertain: delivered === null }) };
  writeParked(file, next);
  return next;
}

const COPY: Record<RelayLanguage, {
  where: (project: string | null, install: string | null) => string;
  mentioned: (install: string) => string;
  queued: (where: string) => string; parked: (where: string) => string; uncertain: (where: string) => string; expired: (where: string) => string;
}> = {
  uk: {
    where: (project, install) => project ? `проєкту ${project}${install ? ` (інсталяція ${install})` : ""}` : "обраного проєкту",
    mentioned: install => ` У чаті згадано пов'язану інсталяцію ${install}; цей оркестратор передасть їй роботу, якщо потрібно.`,
    queued: where => `Моделі асистента зараз на ліміті, тому запит збережено й передано оркестратору ${where}. Він у черзі оркестратора; згадувати мене ще раз не треба.`,
    parked: where => `Моделі асистента зараз на ліміті, тому запит збережено. Його буде передано оркестратору ${where}, щойно той зможе прийняти; згадувати мене ще раз не треба.`,
    uncertain: where => `Моделі асистента зараз на ліміті, тому запит збережено й надіслано оркестратору ${where}. Доставку ще не підтверджено; буде повторено з тим самим ключем.`,
    expired: where => `Цей запит було збережено, але оркестратор ${where} так і не прийняв його. Надішліть запит ще раз.`,
  },
  ru: {
    where: (project, install) => project ? `проекта ${project}${install ? ` (инсталляция ${install})` : ""}` : "выбранного проекта",
    mentioned: install => ` В чате упомянута связанная инсталляция ${install}; этот оркестратор передаст ей работу, если нужно.`,
    queued: where => `Модели ассистента сейчас на лимите, поэтому запрос сохранён и передан оркестратору ${where}. Он в очереди оркестратора; упоминать меня ещё раз не нужно.`,
    parked: where => `Модели ассистента сейчас на лимите, поэтому запрос сохранён. Он будет передан оркестратору ${where}, как только тот сможет принять; упоминать меня ещё раз не нужно.`,
    uncertain: where => `Модели ассистента сейчас на лимите, поэтому запрос сохранён и отправлен оркестратору ${where}. Доставка ещё не подтверждена; попытка повторится с тем же ключом.`,
    expired: where => `Этот запрос был сохранён, но оркестратор ${where} так и не принял его. Отправьте запрос ещё раз.`,
  },
  en: {
    where: (project, install) => project ? `the ${project} project${install ? ` on installation ${install}` : ""}` : "the chosen project",
    mentioned: install => ` The chat mentions linked installation ${install}; this orchestrator relays the work there if needed.`,
    queued: where => `The assistant's model accounts are at their limit, so this request was saved and handed to the orchestrator of ${where}. It is in that orchestrator's queue; no need to mention me again.`,
    parked: where => `The assistant's model accounts are at their limit, so this request was saved. It goes to the orchestrator of ${where} as soon as that orchestrator can accept it; no need to mention me again.`,
    uncertain: where => `The assistant's model accounts are at their limit, so this request was saved and sent to the orchestrator of ${where}. Delivery is not confirmed yet; it is retried under the same key.`,
    expired: where => `This request was saved, but the orchestrator of ${where} never accepted it. Please send it again.`,
  },
};

function statusReply(record: ParkedOwnerRequest, request: ExternalRelayRequest, caps: Pick<AnswerCapabilities, "rich" | "plainMax">): ExternalRelayAnswer {
  const language = relayLanguage([record.requestText, record.trigger.text, ...record.quoted]);
  const copy = COPY[language];
  // A group hears a project or installation name only when its own messages already contain it.
  const privateChat = !record.guest && record.chatType === "private";
  const mentionedLabel = record.mentionedInstallLabel ?? null;
  const shown = routeLabelsShown(privateChat, request.input.conversation,
    [record.label, ...(record.installLabel ? [record.installLabel] : []), ...(mentionedLabel ? [mentionedLabel] : [])]);
  const where = copy.where(shown.has(record.label) ? record.label : null, record.installLabel && shown.has(record.installLabel) ? record.installLabel : null);
  const state = record.state === "queued" ? copy.queued(where) : record.state === "expired" ? copy.expired(where)
    : record.uncertain ? copy.uncertain(where) : copy.parked(where);
  const text = state + (mentionedLabel && record.state !== "expired" && shown.has(mentionedLabel) ? copy.mentioned(mentionedLabel) : "");
  const points = [...text];
  return { action: "reply", reply_to: request.delivery === "guest" ? null : record.trigger.id,
    text: points.length > caps.plainMax ? points.slice(0, caps.plainMax - 1).join("") + "…" : text,
    ...(caps.rich ? { format: "plain" as const, buttons: [] } : {}) };
}

/**
 * Save a verified owner's request that met an account limit, hand it to its
 * routed seat once, and answer with the durable state. Returns null when the
 * request cannot be saved (no owner trigger, no eligible project, the store is
 * full or busy), so the caller keeps its ordinary limit answer.
 */
export async function parkOwnerRequest(relay: PairedRelay, request: ExternalRelayRequest, entryId: string,
  caps: Pick<AnswerCapabilities, "rich" | "plainMax">, leaseHeld: () => boolean,
  ports: ParkedPorts = {}): Promise<ExternalRelayAnswer | null> {
  const found = locate(relay, request);
  if (!found) return null;
  const now = ports.now ?? Date.now;
  try {
    return await withFileLockAsync(found.file, async () => {
      let record = readParked(found.file);
      if (record && (record.requester.key !== request.input.requester?.key || record.entryId !== entryId)) return null;
      if (!record) {
        if (liveOwnerEntry(relay, request) !== entryId) return null;
        if (countRecords() >= MAX_RECORDS) {
          console.warn("Relay saved owner requests are at their bound; the limit answer stands");
          return null;
        }
        const { directory, eligible } = ownerRouteScope();
        const evidence = routeEvidence(request.input);
        let route: RelayRoute | null = chooseRelayRoute(evidence, directory, eligible);
        if (!route) return null;
        // As on the live handoff path, the target's configured project takes a
        // request that does not name another project in its own words.
        const configured = relay.targets.find(target => target.id === request.target_id)?.project;
        const targetProject = configured ? directory.canonical(configured) : null;
        let basis: ParkedOwnerRequest["basis"] = route.basis;
        if (route.basis !== "named" && targetProject && eligible.has(targetProject) && targetProject !== route.project) {
          route = chooseRelayRoute(evidence, directory, new Set([targetProject]));
          if (!route) return null;
        }
        if (route.basis !== "named" && targetProject === route.project) basis = "target";
        const at = new Date(now()).toISOString();
        record = {
          v: 1, identity: found.identity, relayId: relay.id, targetId: request.target_id, chatKey: request.chat!.key,
          chatType: request.chat?.type ?? null, guest: request.delivery === "guest", requester: { ...request.input.requester! },
          trigger: { id: found.trigger.id, text: found.trigger.text.slice(0, 20_000) },
          requestText: request.input.request_text?.slice(0, 4_000) ?? null, quoted: ownerChain(request, found.trigger.id),
          entryId, requestId: request.request_id,
          project: route.project, label: route.label.slice(0, 256) || route.project, installLabel: route.install.label?.slice(0, 256) || null,
          mentionedInstallLabel: route.mentioned?.label?.slice(0, 256) || null,
          basis, key: bridgeDirectiveId(`relay_owner_parked_${found.identity.slice(0, 48)}`, 0),
          state: "parked", uncertain: false, attempts: 0, receivedAt: at, updatedAt: at,
        };
        // Saved before any send: a crash after this line still has the request.
        writeParked(found.file, record);
      }
      record = await attempt(relay, found.file, record, ports, leaseHeld);
      return leaseHeld() ? statusReply(record, request, caps) : null;
    }, now() + LOCK_MS);
  } catch (error) {
    if (error instanceof RelayStoreBusy) return null;
    throw error;
  }
}

/** Saved requests from this owner in this chat, newest first, for the owner's next turn. */
export function savedOwnerRequests(relayId: string, request: ExternalRelayRequest, limit = 8): Array<{
  received_at: string; state: "waiting" | "unconfirmed" | "queued" | "expired"; project: string; request: string }> {
  const chatKey = request.chat?.key, requesterKey = request.input.requester?.key;
  if (!chatKey || !requesterKey) return [];
  const directory = chatDirectory(relayId, request.target_id, chatKey, requesterKey);
  let names: string[];
  try { names = fs.readdirSync(directory).filter(name => fileName.test(name)); }
  catch { return []; }
  const privateChat = request.delivery !== "guest" && request.chat?.type === "private";
  // Every record of this chat is read before the newest are taken; MAX_RECORDS bounds them all.
  return names.slice(0, MAX_RECORDS).flatMap(name => { const record = readParked(path.join(directory, name)); return record ? [record] : []; })
    .filter(record => record.relayId === relayId && record.targetId === request.target_id)
    .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt)).slice(0, limit)
    .map(record => {
      const shown = routeLabelsShown(privateChat, request.input.conversation, [record.label]);
      return { received_at: record.receivedAt,
        state: record.state === "parked" ? record.uncertain ? "unconfirmed" as const : "waiting" as const : record.state,
        project: shown.has(record.label) ? record.label : "a project chosen from that request's context",
        request: [...(record.requestText || record.trigger.text)].slice(0, 280).join("") };
    });
}

/**
 * The serving poller retries saved requests the seat has not admitted, a few
 * per tick, under the same key. A request never admitted within its lifetime
 * raises an alarm and stops retrying; finished records leave after a week.
 */
export class OwnerParkedRecovery {
  private queue: string[] = [];
  private running: Promise<void> | null = null;
  private stopped = false;

  constructor(private readonly canRun: () => boolean, private readonly ports: ParkedPorts = {}) {}

  run(): Promise<void> {
    return this.running ??= this.scan().finally(() => { this.running = null; });
  }

  async close(): Promise<void> {
    this.stopped = true;
    await this.running;
  }

  private enabled = () => !this.stopped && this.canRun();

  private refill() {
    try {
      this.queue = fs.readdirSync(root()).flatMap(chat => {
        try { return fs.readdirSync(path.join(root(), chat)).filter(name => fileName.test(name)).map(name => path.join(root(), chat, name)); }
        catch { return []; }
      }).sort();
    } catch (error) {
      this.queue = [];
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  private async scan() {
    if (!this.enabled()) return;
    if (!this.queue.length) this.refill();
    const now = this.ports.now ?? Date.now;
    let relays: PairedRelay[] | null = null;
    for (let count = 0; count < RECOVERY_BATCH && this.queue.length && this.enabled(); count++) {
      const file = this.queue.shift()!;
      try {
        relays ??= readRelayStore().relays;
        const current = relays;
        await withFileLockAsync(file, async () => {
          const record = readParked(file);
          if (!record || !this.enabled()) return;
          const age = now() - Date.parse(record.receivedAt);
          if (record.state !== "parked") {
            if (now() - Date.parse(record.updatedAt) >= KEEP_MS) fs.rmSync(file, { force: true });
            return;
          }
          if (age >= OWNER_PARKED_LIFETIME_MS) {
            console.error("Relay saved owner request was never admitted by its seat", JSON.stringify({ request: record.requestId.slice(0, 8), attempts: record.attempts }));
            writeParked(file, { ...record, state: "expired", updatedAt: new Date(now()).toISOString() });
            return;
          }
          const relay = current.find(item => item.id === record.relayId);
          if (relay) await attempt(relay, file, record, this.ports, this.enabled);
        }, now() + LOCK_MS);
      } catch (error) {
        if (!(error instanceof RelayStoreBusy) && (error as NodeJS.ErrnoException).code !== "ENOENT")
          console.warn("Relay saved owner request deferred", error instanceof Error ? error.name : "unknown");
      }
    }
  }
}
