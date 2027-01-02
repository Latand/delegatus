import { DeliveryAdmissionRefusedError } from "@/lib/deliveryAdmission";
/** Durable, one-hop seat messages riding the existing linked-board exchange. */
import { randomUUID } from "node:crypto";
import { statePath } from "@/lib/configDir";
import { procBackend } from "@/lib/proc";
import { canonicalProject } from "@/lib/projects/aliases";
import type { LinkedSeatOrigin } from "@/lib/runtime/messageOrigin";
import { initializeStateCollections, SqliteStateCollection, stateCollectionsInitialized, stateDatabaseSignature } from "@/lib/state/sqliteStateStore";
import { peerSeatMessages, seatCapability, wasSeatLinkRevoked } from "./boardLinks";
import { legatusConnection, linkedContext, permissionRevision, seatMessageConnection as connection, type LinkedPeer } from "./linked";
import { grantRows, peerRows } from "./protocol";
import { readSelf } from "./self";
import { sha, sharedProjects } from "./state";
import { LINKED_LEGATUS_RECEIPT_SCOPE, LINKED_SEAT_RECEIPT_SCOPE } from "./seatMessageContract";
import { deliverLinkedSeatMessage, linkedSeatAuthor, linkedSeatMessageLabel } from "./seatMessageDelivery";
import { linkStoreStep } from "./syncFailure";

type Ack = { id: string; st: "accepted" | "refused"; code?: string };
const DISABLED = "legatus_messages_disabled";
const ENABLE_GUIDANCE = "Turn on “Legatus seats can write to each other” for this link in Linked installs on both machines.";
const UPDATE_CODE = "peer_cannot_relay_legatus";
// A v1 reader counts every outbound row without an ack against project
// capacity. Give it a conservative local receipt. Only the matching generation
// can offer the words. A real wire ack replaces this local record.
type DirectPending = { st: "unknown"; code: typeof UPDATE_CODE; linkKey: string; generation: string };
export type SeatMessage = { id: string; p: string; at: number; k: string; t: string };
export type SeatMessagePart = { v: 1; out?: SeatMessage[]; ack?: Ack[] };
type SeatMessageAuthor = { installationId: string; seatEpoch: number };
type SeatMessageExchange = { sm: SeatMessagePart; smAuthors?: Record<string, SeatMessageAuthor>; smMore?: true; smTo?: number };
type Row = { key: string; dir: "out" | "in"; id: string; link: string; connection: string; p: string; at: number; k: string;
  t?: string; ackPending?: boolean; digest: string; sentAt?: number; ack?: Ack | DirectPending; receivedAt?: number; prelude?: string;
  sender?: SeatMessageAuthor; linkedSeat?: LinkedSeatOrigin;
  st?: "received" | "delivering" | "accepted" | "refused" | "not-delivered"; admissionFence?: string; code?: string; operationId?: string;
  ownerRequestId?: string; reply?: { t: string; at: number };
  lease?: { pid: number; identity: string | null; token: string } };
const DAY = 86_400_000;
export const SEAT_BACKLOG = 20;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CODE = /^[a-zA-Z0-9_-]{1,64}$/;
const OBJECT = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const seed = { collection: "link_messages", schemaVersion: 1, migrationId: "linked-seat-messages-v1", key: (row: Row) => row.key, loadRecords: (): Row[] => [] };
const stores = new Map<string, SqliteStateCollection<Row>>();
const missing = new Map<string, string>();
function collection(create = false): SqliteStateCollection<Row> | null {
  const file = statePath("state.sqlite");
  const held = stores.get(file);
  if (held) return held;
  if (!create) {
    const signature = stateDatabaseSignature(file);
    if (missing.get(file) === signature) return null;
    if (!stateCollectionsInitialized(file, [seed])) { missing.set(file, signature); return null; }
  }
  missing.delete(file);
  if (create) initializeStateCollections(file, [seed]);
  const opened = new SqliteStateCollection<Row>(file, { collection: seed.collection, schemaVersion: 1,
    busyMessage: "linked seat messages busy", key: seed.key, clone: structuredClone, strictDecode: true,
    decode: v => OBJECT(v) && typeof v.key === "string" && (v.dir === "in" || v.dir === "out") && typeof v.id === "string"
      && (v.admissionFence === undefined || (v.dir === "out" && typeof v.admissionFence === "string" && UUID.test(v.admissionFence)))
      && (v.st !== "not-delivered" || typeof v.admissionFence === "string") ? v as Row : null });
  stores.set(file, opened); return opened;
}
const snapshots = new WeakMap<SqliteStateCollection<Row>, { revision: number; rows: Row[] }>();
function rows(): readonly Row[] {
  const opened = collection();
  if (!opened) return [];
  const revision = opened.revision();
  let held = snapshots.get(opened);
  if (!held || held.revision !== revision) { held = { revision, rows: opened.snapshot() }; snapshots.set(opened, held); }
  return held.rows;
}
export class SeatMessageRefusal extends Error { constructor(readonly code: string, message: string) { super(message); } }
function refuse(code: string, message: string): never { throw new SeatMessageRefusal(code, message); }
export function seatMessageTextValid(text: string): boolean { return text.length <= 8_000 && !!text.trim() && !/<!--\s*llv:|\[bridge\b/i.test(text); }

/** Resolve and refuse before binding a logical MCP request. `null` is local. */
export function resolveSeatMessageMachine(machine: string, project: string, options: { exactInstallOnly?: boolean } = {}): LinkedPeer | null {
  const context = linkedContext();
  const wanted = machine.trim().toLowerCase();
  if (wanted === "here") return null;
  // A revoked installation ID remains reserved even when another peer has
  // since adopted that value as its display label.
  if (UUID.test(wanted) && peerRows().some(peer => peer.state === "revoked" && (peer.id === wanted || peer.install === wanted))) {
    refuse("link_revoked", `${machine} is no longer linked to this machine.`);
  }
  // Full install IDs disambiguate labels and prefixes.
  const exact = context.links.filter(link => wanted === link.install);
  // Fresh selectors may be UUID-shaped labels. A previously bound remote
  // target opts into exact identity so a vanished install cannot resolve to a
  // different peer whose label happens to equal that install ID.
  const byName = exact.length === 0 && !options.exactInstallOnly;
  const matches = byName ? context.links.filter(link => wanted === link.label.trim().toLowerCase() || wanted === link.prefix) : exact;
  const self = context.self;
  const selfLabel = readSelf()?.label.trim().toLowerCase();
  const local = byName && (wanted === "this machine" || wanted === selfLabel || wanted === self?.id);
  if (!matches.length) {
    if (local) return null;
    const revoked = peerRows().some(peer => peer.state === "revoked" && [peer.id, peer.install, peer.install.slice(0, 8), peer.label.trim().toLowerCase()].includes(wanted));
    const previous = wasSeatLinkRevoked(wanted) || rows().some(row => row.link === wanted || row.link.slice(0, 8) === wanted);
    refuse(revoked || previous ? "link_revoked" : "machine_unknown", `${machine} is ${revoked || previous ? "no longer linked" : "not linked"} to this machine.`);
  }
  if (local || matches.length > 1) {
    const installs = matches.map(link => `${link.label} (${link.install})`);
    if (local && context.self) installs.unshift(`this machine (${context.self.id})`);
    refuse("machine_ambiguous", `The machine name is ambiguous. Choose an installation by its full ID (${installs.join(", ")}).`);
  }
  const link = matches[0]!;
  if (project === "legatus") {
    requireLegatusGeneration(link);
    // A previous failed call does not revoke the link. Queue until it recovers.
    return link;
  }
  if (!link.projects.has(canonicalProject(project))) refuse("project_not_linked", `The project is not shared with ${link.label}; both machines must share it.`);
  const health = link.side === "peer" ? peerRows().find(peer => peer.id === link.id) : grantRows().find(grant => grant.id === link.id);
  if (health?.state === "failing" || (link.side === "grant" && Date.now() - (health?.lastCall ?? 0) > 900_000)) refuse("peer_unreachable", `${link.label} has not been reachable recently.`);
  if (!peerSeatMessages(link.key)) refuse("peer_cannot_relay", `${link.label} runs a Delegatus without seat messages; update it.`);
  return link;
}

/** Return a linked-seat address that resolves back to this exact installation. */
export function seatMessageMachineAddress(link: LinkedPeer): string {
  const context = linkedContext();
  const label = link.label.trim().toLowerCase();
  const selfLabel = readSelf()?.label.trim().toLowerCase();
  const collidesWithSelector = label === "here" || label === "this machine" || label === selfLabel || label === context.self?.id;
  const collidesWithLink = context.links.some(candidate => candidate.install !== link.install && (
    label === candidate.label.trim().toLowerCase() || label === candidate.install || label === candidate.prefix
  ));
  // Labels shaped like an install ID are reserved for exact identity routing.
  return collidesWithSelector || collidesWithLink || UUID.test(label) ? link.install : link.label;
}

// The reserved address is never a local project alias, even during recovery.
function messageProject(project: string) {
  return project === "legatus" ? project : canonicalProject(project);
}
function generationFor(link: LinkedPeer, capability = seatCapability(link.key)) {
  const local = permissionRevision(link);
  if (capability?.legatus && local > 0 && (capability.remotePermission ?? 0) > 0)
    return `${capability.legatus}:${local}:${capability.remotePermission}`;
}
function requireLegatusGeneration(link: LinkedPeer) {
  const capability = seatCapability(link.key);
  if (!capability?.legatus) refuse(UPDATE_CODE, `Update Delegatus on ${link.label} to receive messages for Legatus.`);
  return generationFor(link, capability) ?? refuse(DISABLED, ENABLE_GUIDANCE);
}

function awaitingAnswer(row: Row, generation: string | undefined): boolean {
  if (row.st === "not-delivered") return false;
  if (row.p !== "legatus") return !row.ack;
  return row.ack?.st === "unknown" && !!generation && row.ack.generation === generation;
}

function eligible(row: Row, link: LinkedPeer, generation: string | undefined, offered?: ReadonlySet<string>) {
  return row.dir === "out" && row.link === link.install && !offered?.has(row.id)
    && (row.p === "legatus" || link.projects.has(row.p))
    && Date.now() - row.at <= 30 * DAY && awaitingAnswer(row, generation) && row.connection === connection(link);
}

function disposition(row: Row) {
  if (row.p === "legatus" && row.ack?.st === "refused" && row.ack.code === DISABLED)
    return { state: "not-delivered", code: DISABLED, reason: ENABLE_GUIDANCE, duplicateRisk: false };
  if (row.ack && row.ack.st !== "unknown") return { state: row.ack.st, ...(row.ack.code ? { code: row.ack.code } : {}) };
  if (row.p === "legatus") {
    const pending = row.ack;
    const link = linkedContext().links.find(item => item.key === pending?.linkKey && item.install === row.link);
    if (!link || connection(link) !== row.connection) return;
    const capability = seatCapability(link.key);
    if (awaitingAnswer(row, generationFor(link, capability))) return;
    const offered = row.sentAt !== undefined;
    if (capability?.legatus && pending?.generation.startsWith(capability.legatus + ":"))
      return { state: offered ? "unknown" : "not-delivered", code: DISABLED, duplicateRisk: offered, reason: ENABLE_GUIDANCE };
    return { state: offered ? "unknown" : "refused", code: UPDATE_CODE, duplicateRisk: offered,
      reason: "This link lost Legatus support. Update Delegatus on both machines." +
        (offered ? " Verify delivery there before sending again." : " This message was never offered.") };
  }
}
function receiptScope(row: Row) {
  return row.p === "legatus" ? LINKED_LEGATUS_RECEIPT_SCOPE : LINKED_SEAT_RECEIPT_SCOPE;
}

const replyPrefix = /^\s*Relay reply ([0-9a-f]{16}):\s*/;
const replyToken = (key: string) => sha("relay-reply:" + key).slice(0, 16);

export function queueSeatMessage(link: LinkedPeer, project: string, words: string, seatConversationId: string, clientMessageId: string, admissionFence?: string, seatEpoch?: number, ownerRequestId?: string) {
  const key = `out:${link.install}:${sha(clientMessageId)}`;
  // Recovery reconstructs the server quote. Keep routing instructions outside its digest.
  const text = ownerRequestId ? words + `\n\nFor the relay to read your answer, begin it with "Relay reply ${replyToken(key)}:" and send it to machine "${readSelf()?.installId ?? "the sending machine"}" for this project.` : words;
  if (!words.trim()) refuse("message_empty", "Message text is required.");
  if (text.length > 8_000) refuse("message_too_long", "Seat messages are limited to 8000 UTF-16 units.");
  if (!seatMessageTextValid(text)) refuse("relay_reserved_metadata", "Relay the words without Delegatus authority markers or bridge trailers.");
  const p = messageProject(project), k = sha(seatConversationId).slice(0, 16);
  const digest = sha(JSON.stringify({ p, k, t: words }));
  const installationId = seatEpoch === undefined ? undefined : readSelf()?.installId;
  const sender = readSeatMessageAuthor({ installationId, seatEpoch });
  if (p === "legatus" && !sender) refuse("orchestrator_relay_refused", "The sending Legatus identity is unavailable.");
  const opened = collection(true)!;
  return opened.boundedPatch(2, tx => {
    const prior = tx.get(key);
    if (prior) {
      if (prior.digest !== digest) refuse("idempotency_conflict", "The message key does not match its original words or sender.");
      if (prior.st !== "not-delivered") return seatMessageAcceptance(prior, link.label);
      if (prior.admissionFence !== admissionFence) refuse("seat_message_fenced", "The MCP-to-outbox hop was fenced before admission; retry the original clientRequestId.");
    }
    const all = rows().filter(row => row.dir === "out" && row.link === link.install && row.st !== "not-delivered");
    const connectionKey = connection(link);
    const direct: DirectPending | undefined = p === "legatus"
      ? { st: "unknown", code: UPDATE_CODE, linkKey: link.key, generation: requireLegatusGeneration(link) } : undefined;
    const generation = direct?.generation ?? generationFor(link);
    const waiting = all.filter(row => Date.now() - row.at <= 30 * DAY && awaitingAnswer(row, generation)
      && (row.p !== "legatus" || row.connection === connectionKey));
    if (waiting.length >= SEAT_BACKLOG) refuse("message_backlog", `${SEAT_BACKLOG} messages to ${link.label} are still waiting.`);
    if (all.filter(row => row.at >= Date.now() - DAY).length >= 200) refuse("quota", "The link's daily seat-message quota was reached.");
    const row: Row = { key, dir: "out", id: prior?.id ?? randomUUID(), link: link.install, connection: connectionKey, p, k, t: text, at: Date.now(), digest,
      ...(sender ? { sender } : {}), ...(direct ? { ack: direct } : {}), ...(ownerRequestId ? { ownerRequestId } : {}),
      ...(prior?.admissionFence ? { admissionFence: prior.admissionFence } : {}) };
    tx.put(row); return seatMessageAcceptance(row, link.label);
  });
}
function seatMessageAcceptance(row: Row, machine?: string) {
  return { outcome: "accepted", operationId: `seatmsg_${row.id}`, ...receiptScope(row),
    ...(machine ? { machine } : {}), ...(disposition(row) ?? { state: "queued" }) };
}
/** Explicit retries bind the current fence before atomically reclaiming their
 * MCP receipt. Old HTTP requests cannot revive a fenced attempt. */
export function seatMessageRetryFence(install: string, clientMessageId: string): string | undefined {
  const row = collection()?.get(`out:${install}:${sha(clientMessageId)}`);
  return row?.st === "not-delivered" ? row.admissionFence : undefined;
}

export function recoverSeatMessage(install: string, clientMessageId: string, request?: {
  project: string; text: string; caller: string; claimedAt: string; admissionFence?: string; fence?: boolean;
}, now = Date.now()) {
  const key = `out:${install}:${sha(clientMessageId)}`;
  const opened = collection();
  const row = opened?.get(key);
  const p = request ? messageProject(request.project) : "", k = request ? sha(request.caller).slice(0, 16) : "";
  const digest = request ? sha(JSON.stringify({ p, k, t: request.text })) : "";
  if (row && request && row.digest !== digest) refuse("idempotency_conflict", "The recovery payload contradicts the outbound message.");
  if (row && row.st !== "not-delivered") return seatMessageAcceptance(row);
  // An absent row older than retention may have been delivered and pruned.
  // Close recovery without granting a resend that could duplicate delivery.
  if (!row && request && Number.isFinite(Date.parse(request.claimedAt)) && now - Date.parse(request.claimedAt) > 35 * DAY) {
    return { outcome: "history-expired", state: "history-expired", resend: "manual-check", duplicateRisk: true };
  }
  // Allow the original admission a bounded window. The CAS below, rather
  // than elapsed time or peer reachability, is the proof of non-delivery.
  if (!request || request.fence === false || !Number.isFinite(Date.parse(request.claimedAt)) || now - Date.parse(request.claimedAt) < 30_000) return null;
  return collection(true)!.boundedPatch(2, tx => {
    const current = tx.get(key);
    if (current && current.digest !== digest) refuse("idempotency_conflict", "The recovery payload contradicts the outbound message.");
    if (current && current.st !== "not-delivered") return seatMessageAcceptance(current);
    // Rotate once for each admitted retry attempt, including one interrupted
    // before it reached the outbox. Repeated lookups keep the fence stable.
    const fence = current && current.admissionFence !== request.admissionFence ? current.admissionFence! : randomUUID();
    tx.put({ key, dir: "out", id: current?.id ?? randomUUID(), link: install, connection: "", p, k,
      at: current?.at ?? now, digest, st: "not-delivered", admissionFence: fence });
    return { outcome: "not-executed", state: "not-delivered", hop: "mcp-to-outbox", resend: "safe", duplicateRisk: false };
  });
}

export function seatMessageReceipt(operationId: string, reader?: { conversationId: string; requestId: string; allowed(project: string): boolean }) {
  const row = rows().find(row => row.dir === "out" && `seatmsg_${row.id}` === operationId);
  if (!row) return null;
  if (row.st === "not-delivered") return { operationId, state: "not-delivered", ...receiptScope(row) };
  const linked = linkedContext().links.some(link => link.install === row.link && row.connection === connection(link)
    && (row.p === "legatus" || link.projects.has(row.p)) && peerSeatMessages(link.key));
  const expired = Date.now() - row.at > 30 * DAY;
  const reply = row.reply && row.ack?.st !== "refused" && linked && !expired && reader && row.ownerRequestId === reader.requestId
    && row.k === sha(reader.conversationId).slice(0, 16) && reader.allowed(row.p)
    ? { reply: { text: row.reply.t, receivedAt: new Date(row.reply.at).toISOString() } } : {};
  const result = disposition(row);
  if (result) return { operationId, ...receiptScope(row), ...result, ...reply };
  return { operationId, ...receiptScope(row), state: !linked || expired ? row.sentAt !== undefined ? "unknown" : "not-delivered" : "queued", ...reply };
}
/** Work a sync with this peer still holds: a word without an answer, or an
 * answer owed. `offered` leaves out words already carried by the sync asking. */
export function messagesPending(id: string, offered?: ReadonlySet<string>): boolean {
  const link = linkedContext().links.find(link => link.side === "peer" && link.id === id);
  if (!link) return false;
  const capability = seatCapability(link.key);
  const generation = generationFor(link, capability);
  return !!capability && rows().some(row => row.dir === "in"
    ? row.ackPending && (row.st === "accepted" || row.st === "refused") && row.link === link.install && row.connection === connection(link)
    : eligible(row, link, generation, offered));
}

/** The envelope is strict. Invalid individual rows with a valid id get a refusal. */
export function validSeatMessagePart(value: unknown): value is SeatMessagePart {
  if (!OBJECT(value) || value.v !== 1 || Object.keys(value).some(k => !["v", "out", "ack"].includes(k)) || Buffer.byteLength(JSON.stringify(value)) > 160_000) return false;
  if (value.out !== undefined && (!Array.isArray(value.out) || value.out.length > 10 || value.out.some(row => !OBJECT(row) || typeof row.id !== "string" || !UUID.test(row.id)))) return false;
  if (value.ack !== undefined && (!Array.isArray(value.ack) || value.ack.length > 10 || value.ack.some(row => !OBJECT(row) || typeof row.id !== "string" || !UUID.test(row.id)
    || !["accepted", "refused"].includes(String(row.st)) || (row.code !== undefined && (typeof row.code !== "string" || !CODE.test(row.code))) || Object.keys(row).some(k => !["id", "st", "code"].includes(k))))) return false;
  return true;
}
function validMessage(row: SeatMessage, projects: ReadonlySet<string>, legatus: boolean): boolean {
  return Object.keys(row).every(k => ["id", "p", "at", "k", "t"].includes(k)) && typeof row.p === "string"
    && (row.p === "legatus" ? legatus : projects.has(row.p) && /^repo-[0-9a-f]{32}$/.test(row.p))
    && Number.isSafeInteger(row.at) && row.at >= 0 && typeof row.k === "string" && /^[0-9a-f]{16}$/.test(row.k)
    && typeof row.t === "string" && seatMessageTextValid(row.t);
}

function readSeatMessageAuthor(value: unknown): SeatMessageAuthor | undefined {
  if (!OBJECT(value)) return;
  const { installationId, seatEpoch } = value;
  if (typeof installationId === "string" && UUID.test(installationId) && typeof seatEpoch === "number"
    && Number.isSafeInteger(seatEpoch) && seatEpoch > 0) return { installationId, seatEpoch };
}

export function acceptSeatMessages(link: LinkedPeer, part: SeatMessagePart, authors?: unknown, legatus = false, targetRevision?: unknown): number {
  if (!part.out?.length && !part.ack?.length) return 0;
  const newMessages = (part.out ?? []).filter(message => !rows().some(row => row.key === `in:${link.install}:${message.id}`));
  const today = rows().filter(row => row.dir === "in" && row.link === link.install && (row.receivedAt ?? 0) >= Date.now() - DAY).length;
  if (today + newMessages.length > 200) refuse("quota", "The link's daily seat-message quota was reached.");
  const self = part.out?.length ? readSelf()?.installId : undefined;
  let moved = 0;
  for (const message of part.out ?? []) {
    const key = `in:${link.install}:${message.id}`;
    const prior = rows().find(row => row.key === key);
    if (prior) {
      if (!prior.ackPending && (prior.st === "accepted" || prior.st === "refused")) collection(true)!.boundedPatch(2, tx => {
        const current = tx.get(key); if (current && !current.ackPending) { current.ackPending = true; tx.put(current); }
      });
      continue;
    }
    const sender = OBJECT(authors) && Object.hasOwn(authors, message.id) ? readSeatMessageAuthor(authors[message.id]) : undefined;
    const verified = sender && sender.installationId === link.install && sender.installationId !== self;
    const malformed = !validMessage(message, link.projects, legatus) || (message.p === "legatus" && !verified);
    const proof = message.p === "legatus" && targetRevision === permissionRevision(link) ? legatusConnection(link) : undefined;
    const code = malformed ? "malformed" : message.p === "legatus" && !proof ? DISABLED : Date.now() - message.at > 30 * DAY ? "expired" : message.at > Date.now() + 3_600_000 ? "malformed" : null;
    const display = malformed ? "" : message.p === "legatus" ? "Legatus" : sharedProjects().find(project => project.key === message.p)?.name ?? "";
    const connectionKey = connection(link);
    const installationLabel = linkedSeatMessageLabel(link.label, "Linked machine");
    const linkedSeat: LinkedSeatOrigin = {
      project: message.p, installationLabel, decisionScope: "foreign-only",
      ...(proof ? { connectionId: proof } : {}),
      ...(verified ? { source: { ...sender, seatId: message.k } } : {}),
    };
    const token = code ? undefined : replyPrefix.exec(message.t)?.[1];
    const asked = token && rows().find(row => row.dir === "out" && row.ownerRequestId && row.link === link.install
      && row.connection === connectionKey && row.p === message.p && !row.reply && replyToken(row.key) === token);
    collection(true)!.boundedPatch(4, tx => {
      if (tx.get(key)) return;
      const original = asked && tx.get(asked.key);
      if (original && !original.reply && original.connection === connectionKey && original.st !== "not-delivered" && original.ack?.st !== "refused") {
        tx.put({ ...original, reply: { t: message.t.replace(replyPrefix, ""), at: Date.now() } });
      }
      tx.put({ key, dir: "in", id: message.id, link: link.install, connection: connectionKey, p: malformed ? "" : message.p, at: malformed ? Date.now() : message.at,
        k: malformed ? "" : message.k, receivedAt: Date.now(), digest: sha(JSON.stringify(message)),
        ...(code ? { st: "refused", code, ackPending: true } : {
          st: "received", t: message.t, prelude: linkedSeatAuthor(display, installationLabel), linkedSeat,
        }) }); moved++;
    });
  }
  for (const ack of part.ack ?? []) {
    const original = rows().find(row => row.dir === "out" && row.link === link.install && row.connection === connection(link) && row.id === ack.id);
    if (!original || (original.ack && original.ack.st !== "unknown")) continue;
    collection(true)!.boundedPatch(2, tx => {
      const held = tx.get(original.key);
      if (!held || held.st === "not-delivered" || (held.ack && held.ack.st !== "unknown")) return;
      if (held.p === "legatus" && held.sentAt === undefined) return;
      delete held.t; held.ack = ack; tx.put(held); moved++;
    });
  }
  return moved;
}

// This optional v9 hint only skips offers for this reply. It never retires a
// message or acknowledges it on the recipient's behalf.
export function replyExclusions(input: unknown): ReadonlySet<string> | undefined {
  const seen = OBJECT(input) && input.smSeen;
  return Array.isArray(seen) && seen.length <= SEAT_BACKLOG && seen.every(id => typeof id === "string" && UUID.test(id))
    ? new Set(seen) : undefined;
}

// Keep the request's negotiation even if another exchange updates the stored
// capability while this one waits for the recipient.
export function seatMessagesPart(link: LinkedPeer | null, legatus = false, offered?: ReadonlySet<string>): SeatMessageExchange {
  const capability = link && seatCapability(link.key);
  if (!link || !capability) return { sm: { v: 1 } };
  const generation = legatus ? generationFor(link, capability) : undefined;
  const all = rows();
  const candidates = all.filter(row => eligible(row, link, generation, offered))
    .sort((a, b) => (a.sentAt ?? 0) - (b.sentAt ?? 0) || a.at - b.at || a.id.localeCompare(b.id));
  const pending: Row[] = [];
  const out: SeatMessage[] = [];
  for (const row of candidates) {
    if (out.length === 10) break;
    const message = { id: row.id, p: row.p, at: row.at, k: row.k, t: row.t! };
    // Reserve room for ten acknowledgements before adding escaped text.
    if (Buffer.byteLength(JSON.stringify({ v: 1, out: [...out, message] })) > 158_000) break;
    pending.push(row); out.push(message);
  }
  const ack = all.filter(row => row.dir === "in" && row.ackPending && row.link === link.install && row.connection === connection(link) && (row.st === "accepted" || row.st === "refused"))
    .sort((a, b) => (b.receivedAt ?? 0) - (a.receivedAt ?? 0)).slice(0, 10)
    .map(row => ({ id: row.id, st: row.st as Ack["st"], ...(row.code ? { code: row.code } : {}) }));
  const more = link.side === "grant" && pending.length < candidates.length;
  // Rotate a full reply even if the caller disconnects before the next page.
  const mark = pending.filter(row => more || row.sentAt === undefined);
  // One commit: a refused write leaves every answer still owed.
  if (ack.length || mark.length) collection(true)!.boundedPatch((ack.length + mark.length) * 2, tx => {
    const stamp = more ? Math.max(Date.now(), (candidates.at(-1)?.sentAt ?? 0) + 1) : Date.now();
    for (const item of ack) {
      const row = tx.get(`in:${link.install}:${item.id}`);
      if (row?.ackPending) { row.ackPending = false; tx.put(row); }
    }
    const liveGeneration = generation && generationFor(link);
    for (const row of mark) {
      const held = tx.get(row.key);
      if (!held || held.id !== row.id || !eligible(held, link, liveGeneration, offered)) {
        const index = pending.indexOf(row);
        pending.splice(index, 1);
        out.splice(index, 1);
        continue;
      }
      held.sentAt = stamp; tx.put(held);
    }
  });
  // v1 readers validate sm and its rows strictly, and ignore other board
  // exchange fields. Only export authors for messages in this page.
  const authors = pending.flatMap(row => row.sender ? [[row.id, row.sender] as const] : []);
  return { sm: { v: 1, ...(out.length ? { out } : {}), ...(ack.length ? { ack } : {}) },
    ...(pending.some(row => row.p === "legatus") ? { smTo: capability.remotePermission } : {}),
    ...(legatus && more ? { smMore: true as const } : {}),
    ...(authors.length ? { smAuthors: Object.fromEntries(authors) } : {}) };
}

/** A per-message process lease fences overlapping Viewer generations. The
 * local delivery key recovers a send admitted before an outcome was saved. */
export async function drainSeatMessages(link: LinkedPeer): Promise<void> {
  const snapshot = rows();
  const pending = snapshot.filter(row => row.dir === "in" && row.link === link.install && row.connection === connection(link) && (row.st === "received" || row.st === "delivering"));
  for (const row of pending) {
    if (row.lease && procBackend.pidAlive(row.lease.pid) && !procBackend.processExited(row.lease.pid)
      && (row.lease.identity === null || procBackend.processIdentity(row.lease.pid) === row.lease.identity)) continue;
    const lease = { pid: process.pid, identity: procBackend.processIdentity(process.pid), token: randomUUID() };
    const held = await linkStoreStep("seat-lease", () => collection(true)!.boundedPatch(2, tx => {
      const current = tx.get(row.key);
      if (!current || current.st !== row.st || current.lease?.token !== row.lease?.token) return null;
      current.st = "delivering"; current.lease = lease; tx.put(current); return current;
    }));
    if (!held) continue;
    try {
      const admissionGuard = () => {
        const live = linkedContext().links.find(current => current.key === link.key && current.install === link.install && connection(current) === held.connection);
        if (!live) throw new DeliveryAdmissionRefusedError("link_revoked");
        if (held.p === "legatus" && (!held.linkedSeat?.connectionId || legatusConnection(live) !== held.linkedSeat.connectionId))
          throw new DeliveryAdmissionRefusedError(DISABLED);
        if (held.p !== "legatus" && !live.projects.has(held.p)) throw new DeliveryAdmissionRefusedError("project_not_linked");
      };
      const author = linkedSeatMessageLabel(held.prelude ?? "", "Shared project on linked machine");
      const linkedSeat: LinkedSeatOrigin = held.linkedSeat ?? { project: held.p, decisionScope: "foreign-only" };
      // Old inbox rows may already own a reservation under the original key.
      const sourceKey = held.linkedSeat ? link.install : link.prefix;
      const outcome = await deliverLinkedSeatMessage(held.p, held.t!, author, linkedSeat, `peer:${sourceKey}:${held.id}`, admissionGuard);
      await linkStoreStep("seat-outcome", () => collection(true)!.boundedPatch(2, tx => {
        const current = tx.get(held.key); if (current?.lease?.token !== lease.token) return;
        delete current.lease;
        if (outcome.st === "retry") { current.st = "received"; }
        else { current.st = outcome.st; current.ackPending = true; current.code = outcome.code; current.operationId = outcome.operationId; delete current.t; }
        tx.put(current);
      }));
    } catch (error) {
      await linkStoreStep("seat-release", () => collection(true)!.boundedPatch(2, tx => {
        const current = tx.get(held.key); if (current?.lease?.token !== lease.token) return;
        current.st = "received"; delete current.lease; tx.put(current);
      }));
      throw error;
    }
  }
  // A retained id outlives the replay window. Prune in bounded batches.
  // Negative fences and their admitted retries retain the key permanently:
  // an old HTTP request must never regain admission through expiry.
  const expired = (pending.length ? rows() : snapshot).filter(row => !row.admissionFence && Date.now() - (row.receivedAt ?? row.at) > 35 * DAY).slice(0, 100);
  if (expired.length) await linkStoreStep("seat-prune", () => collection(true)!.boundedPatch(expired.length, tx => { for (const row of expired) tx.delete(row.key); }));
}
