import { DeliveryAdmissionRefusedError } from "@/lib/deliveryAdmission";
/** Durable, one-hop seat messages riding the existing linked-board exchange. */
import { randomUUID } from "node:crypto";
import { statePath } from "@/lib/configDir";
import { procBackend } from "@/lib/proc";
import { canonicalProject } from "@/lib/projects/aliases";
import type { LinkedSeatOrigin } from "@/lib/runtime/messageOrigin";
import { initializeStateCollections, SqliteStateCollection, stateCollectionsInitialized, stateDatabaseSignature } from "@/lib/state/sqliteStateStore";
import { peerSeatMessages, recordSeatMessages, wasSeatLinkRevoked } from "./boardLinks";
import { linkedContext, type LinkedPeer } from "./linked";
import { grantRows, peerRows } from "./protocol";
import { readSelf } from "./self";
import { sha, sharedProjects } from "./state";
import { LINKED_SEAT_RECEIPT_SCOPE } from "./seatMessageContract";
import { deliverLinkedSeatMessage, linkedSeatAuthor, linkedSeatMessageLabel } from "./seatMessageDelivery";
import { linkStoreStep } from "./syncFailure";

type Ack = { id: string; st: "accepted" | "refused"; code?: string };
export type SeatMessage = { id: string; p: string; at: number; k: string; t: string };
export type SeatMessagePart = { v: 1; out?: SeatMessage[]; ack?: Ack[] };
type SeatMessageAuthor = { installationId: string; seatEpoch: number };
type SeatMessageExchange = { sm: SeatMessagePart; smAuthors?: Record<string, SeatMessageAuthor> };
type Row = { key: string; dir: "out" | "in"; id: string; link: string; connection: string; p: string; at: number; k: string;
  t?: string; ackPending?: boolean; digest: string; sentAt?: number; ack?: Ack; receivedAt?: number; prelude?: string;
  sender?: SeatMessageAuthor; linkedSeat?: LinkedSeatOrigin;
  st?: "received" | "delivering" | "accepted" | "refused" | "not-delivered"; admissionFence?: string; code?: string; operationId?: string;
  lease?: { pid: number; identity: string | null; token: string };
  /** The linked seat's answer to an owner relay's request, matched by its reply token. */
  reply?: { t: string; at: number } };
const DAY = 86_400_000;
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
  if (!link.projects.has(canonicalProject(project))) refuse("project_not_linked", `The project is not shared with ${link.label}; both machines must share it.`);
  const health = link.side === "peer" ? peerRows().find(peer => peer.id === link.id) : grantRows().find(grant => grant.id === link.id);
  if (health?.state === "failing" || (link.side === "grant" && Date.now() - (health?.lastCall ?? 0) > 900_000)) refuse("peer_unreachable", `${link.label} has not been reachable recently.`);
  if (!peerSeatMessages(link.key)) refuse("peer_cannot_relay", `${link.label} runs a Delegatus without seat messages; update it.`);
  return link;
}

/** An owner relay's request asks the linked seat to start its answer with
 * this token, so the answer can come back to the relay's chat. It is derived
 * from the outbound key: a retry under the same key carries the same words. */
export function seatMessageReplyToken(install: string, clientMessageId: string): string {
  return replyTokenForKey(`out:${install}:${sha(clientMessageId)}`);
}
function replyTokenForKey(key: string): string { return sha(`relay-reply:${key}`).slice(0, 12); }
const REPLY = /^\s*Relay reply ([0-9a-f]{12}):\s*/;
/** The words an owner relay adds so the linked seat's answer finds its way back. */
export function seatMessageReplyRequest(install: string, clientMessageId: string, project: string): string {
  const self = readSelf();
  return `\n\nThis request came from the install owner's relay chat on ${self?.label || "the sending machine"}. Send the result back with send_message_to_orchestrator, `
    + `machine "${self?.installId ?? "the sending machine"}", project "${project}", and begin it with "Relay reply ${seatMessageReplyToken(install, clientMessageId)}:" `
    + "so the relay can post it in that chat.";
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

/** `replyRequest` appends the owner relay's reply request to the words sent.
 * The key's digest covers the sender's words alone, so a recovery or a retry
 * that rebuilds those words from its binding matches the stored row. */
export function queueSeatMessage(link: LinkedPeer, project: string, words: string, seatConversationId: string, clientMessageId: string, admissionFence?: string, seatEpoch?: number,
  options: { replyRequest?: boolean } = {}) {
  if (!words.trim()) refuse("message_empty", "Message text is required.");
  const text = options.replyRequest ? words + seatMessageReplyRequest(link.install, clientMessageId, project) : words;
  if (text.length > 8_000) refuse("message_too_long", "Seat messages are limited to 8000 UTF-16 units.");
  if (!seatMessageTextValid(text)) refuse("relay_reserved_metadata", "Relay the words without Delegatus authority markers or bridge trailers.");
  const p = canonicalProject(project), k = sha(seatConversationId).slice(0, 16);
  const key = `out:${link.install}:${sha(clientMessageId)}`;
  const digest = sha(JSON.stringify({ p, k, t: words }));
  const installationId = seatEpoch === undefined ? undefined : readSelf()?.installId;
  const sender = readSeatMessageAuthor({ installationId, seatEpoch });
  const opened = collection(true)!;
  return opened.boundedPatch(2, tx => {
    const prior = tx.get(key);
    if (prior) {
      if (prior.digest !== digest) refuse("idempotency_conflict", "The message key does not match its original words or sender.");
      if (prior.st !== "not-delivered") return seatMessageAcceptance(prior, link.label);
      if (prior.admissionFence !== admissionFence) refuse("seat_message_fenced", "The MCP-to-outbox hop was fenced before admission; retry the original clientRequestId.");
    }
    const all = rows().filter(row => row.dir === "out" && row.link === link.install && row.st !== "not-delivered");
    if (all.filter(row => !row.ack && Date.now() - row.at <= 30 * DAY).length >= 20) refuse("message_backlog", `20 messages to ${link.label} are still waiting.`);
    if (all.filter(row => row.at >= Date.now() - DAY).length >= 200) refuse("quota", "The link's daily seat-message quota was reached.");
    const row: Row = { key, dir: "out", id: prior?.id ?? randomUUID(), link: link.install, connection: connection(link), p, k, t: text, at: Date.now(), digest,
      ...(sender ? { sender } : {}),
      ...(prior?.admissionFence ? { admissionFence: prior.admissionFence } : {}) };
    tx.put(row); return seatMessageAcceptance(row, link.label);
  });
}
function seatMessageAcceptance(row: Row, machine?: string) {
  return { outcome: "accepted", operationId: `seatmsg_${row.id}`, ...LINKED_SEAT_RECEIPT_SCOPE,
    ...(machine ? { machine } : {}), state: row.ack?.st ?? "queued", ...(row.ack?.code ? { code: row.ack.code } : {}) };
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
  const p = request ? canonicalProject(request.project) : "", k = request ? sha(request.caller).slice(0, 16) : "";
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

function connection(link: LinkedPeer): string {
  return link.side === "grant" ? link.key : `${link.key}:${peerRows().find(peer => peer.id === link.id)?.grantId ?? "missing"}`;
}
export function seatMessageReceipt(operationId: string) {
  const row = rows().find(row => row.dir === "out" && `seatmsg_${row.id}` === operationId);
  if (!row) return null;
  if (row.st === "not-delivered") return { operationId, state: "not-delivered", ...LINKED_SEAT_RECEIPT_SCOPE };
  const reply = row.reply ? { reply: { text: row.reply.t, receivedAt: new Date(row.reply.at).toISOString() } } : {};
  const linked = linkedContext().links.some(link => link.install === row.link && row.connection === connection(link) && link.projects.has(row.p) && peerSeatMessages(link.key));
  const expired = Date.now() - row.at > 30 * DAY;
  return { operationId, ...LINKED_SEAT_RECEIPT_SCOPE, state: row.ack?.st ?? (!linked || expired ? row.sentAt ? "unknown" : "not-delivered" : "queued"),
    ...(row.ack?.code ? { code: row.ack.code } : {}), ...reply };
}
/** Work a sync with this peer still holds: a word without an answer, or an
 * answer owed. `offered` leaves out words already carried by the sync asking. */
export function messagesPending(id: string, offered?: ReadonlySet<string>): boolean {
  const link = linkedContext().links.find(link => link.side === "peer" && link.id === id);
  return !!link && peerSeatMessages(link.key) && rows().some(row => row.link === link.install && row.connection === connection(link) && (
    row.dir === "in" ? row.ackPending && (row.st === "accepted" || row.st === "refused")
      : row.st !== "not-delivered" && !row.ack && !offered?.has(row.id) && link.projects.has(row.p) && Date.now() - row.at <= 30 * DAY));
}

/** The envelope is strict. Invalid individual rows with a valid id get a refusal. */
export function validSeatMessagePart(value: unknown): value is SeatMessagePart {
  if (!OBJECT(value) || value.v !== 1 || Object.keys(value).some(k => !["v", "out", "ack"].includes(k)) || Buffer.byteLength(JSON.stringify(value)) > 160_000) return false;
  if (value.out !== undefined && (!Array.isArray(value.out) || value.out.length > 10 || value.out.some(row => !OBJECT(row) || typeof row.id !== "string" || !UUID.test(row.id)))) return false;
  if (value.ack !== undefined && (!Array.isArray(value.ack) || value.ack.length > 10 || value.ack.some(row => !OBJECT(row) || typeof row.id !== "string" || !UUID.test(row.id)
    || !["accepted", "refused"].includes(String(row.st)) || (row.code !== undefined && (typeof row.code !== "string" || !CODE.test(row.code))) || Object.keys(row).some(k => !["id", "st", "code"].includes(k))))) return false;
  return true;
}
function validMessage(row: SeatMessage, projects: ReadonlySet<string>): boolean {
  return Object.keys(row).every(k => ["id", "p", "at", "k", "t"].includes(k)) && typeof row.p === "string" && projects.has(row.p)
    && /^repo-[0-9a-f]{32}$/.test(row.p) && Number.isSafeInteger(row.at) && row.at >= 0 && typeof row.k === "string" && /^[0-9a-f]{16}$/.test(row.k)
    && typeof row.t === "string" && seatMessageTextValid(row.t);
}

function readSeatMessageAuthor(value: unknown): SeatMessageAuthor | undefined {
  if (!OBJECT(value)) return;
  const { installationId, seatEpoch } = value;
  if (typeof installationId === "string" && UUID.test(installationId) && typeof seatEpoch === "number"
    && Number.isSafeInteger(seatEpoch) && seatEpoch > 0) return { installationId, seatEpoch };
}

export function acceptSeatMessages(link: LinkedPeer, part: SeatMessagePart, authors?: unknown): number {
  recordSeatMessages(link.key, true);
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
    const malformed = !validMessage(message, link.projects);
    const code = malformed ? "malformed" : Date.now() - message.at > 30 * DAY ? "expired" : message.at > Date.now() + 3_600_000 ? "malformed" : null;
    const display = sharedProjects().find(project => project.key === message.p)?.name ?? "";
    const sender = OBJECT(authors) && Object.hasOwn(authors, message.id) ? readSeatMessageAuthor(authors[message.id]) : undefined;
    const installationLabel = linkedSeatMessageLabel(link.label, "Linked machine");
    const linkedSeat: LinkedSeatOrigin = {
      project: message.p, installationLabel, decisionScope: "foreign-only",
      ...(sender && sender.installationId === link.install && sender.installationId !== self
        ? { source: { ...sender, seatId: message.k } } : {}),
    };
    // An answer to an owner relay's request is kept beside that request, so
    // the relay can read it with message_receipt and post it in its chat.
    const token = code ? null : REPLY.exec(message.t)?.[1] ?? null;
    const asked = token ? rows().find(row => row.dir === "out" && row.link === link.install && row.p === message.p
      && row.st !== "not-delivered" && !row.reply && replyTokenForKey(row.key) === token) : undefined;
    collection(true)!.boundedPatch(4, tx => {
      if (tx.get(key)) return;
      tx.put({ key, dir: "in", id: message.id, link: link.install, connection: connection(link), p: malformed ? "" : message.p, at: malformed ? Date.now() : message.at,
        k: malformed ? "" : message.k, receivedAt: Date.now(), digest: sha(JSON.stringify(message)),
        ...(code ? { st: "refused", code, ackPending: true } : {
          st: "received", t: message.t, prelude: linkedSeatAuthor(display, installationLabel), linkedSeat,
        }) }); moved++;
      const original = asked && tx.get(asked.key);
      if (original && !original.reply) tx.put({ ...original, reply: { t: message.t.replace(REPLY, ""), at: Date.now() } });
    });
  }
  for (const ack of part.ack ?? []) {
    const original = rows().find(row => row.dir === "out" && row.link === link.install && row.connection === connection(link) && row.id === ack.id);
    if (!original || original.ack) continue;
    collection(true)!.boundedPatch(2, tx => {
      const held = tx.get(original.key);
      if (!held || held.ack) return;
      delete held.t; held.ack = ack; tx.put(held); moved++;
    });
  }
  return moved;
}

export function seatMessagesPart(link: LinkedPeer | null): SeatMessageExchange {
  if (!link || !peerSeatMessages(link.key)) return { sm: { v: 1 } };
  const all = rows();
  const candidates = all.filter(row => row.dir === "out" && row.link === link.install && row.connection === connection(link) && row.st !== "not-delivered" && !row.ack && link.projects.has(row.p) && Date.now() - row.at <= 30 * DAY)
    .sort((a, b) => a.at - b.at).slice(0, 10);
  const pending: Row[] = [];
  const out: SeatMessage[] = [];
  for (const row of candidates) {
    const message = { id: row.id, p: row.p, at: row.at, k: row.k, t: row.t! };
    // Reserve room for ten acknowledgements before adding escaped text.
    if (Buffer.byteLength(JSON.stringify({ v: 1, out: [...out, message] })) > 158_000) break;
    pending.push(row); out.push(message);
  }
  const ack = all.filter(row => row.dir === "in" && row.link === link.install && row.connection === connection(link) && row.ackPending && (row.st === "accepted" || row.st === "refused"))
    .sort((a, b) => (b.receivedAt ?? 0) - (a.receivedAt ?? 0)).slice(0, 10)
    .map(row => ({ id: row.id, st: row.st as Ack["st"], ...(row.code ? { code: row.code } : {}) }));
  const unsent = pending.filter(row => !row.sentAt);
  // One commit: a refused write leaves every answer still owed.
  if (ack.length || unsent.length) collection(true)!.boundedPatch((ack.length + unsent.length) * 2, tx => {
    for (const item of ack) {
      const row = tx.get(`in:${link.install}:${item.id}`);
      if (row?.ackPending) { row.ackPending = false; tx.put(row); }
    }
    for (const row of unsent) {
      const held = tx.get(row.key);
      if (held && !held.sentAt) { held.sentAt = Date.now(); tx.put(held); }
    }
  });
  // v1 readers validate sm and its rows strictly, and ignore other board
  // exchange fields. Only export authors for messages in this page.
  const authors = pending.flatMap(row => row.sender ? [[row.id, row.sender] as const] : []);
  return { sm: { v: 1, ...(out.length ? { out } : {}), ...(ack.length ? { ack } : {}) },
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
        if (!live.projects.has(held.p)) throw new DeliveryAdmissionRefusedError("project_not_linked");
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
