import { exchangeTelegramPublications, validTelegramPublicationPart, type TelegramPublicationPart } from "./telegramPublication";
import { sharedLinkState } from "./runtimeState";
import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { pageWithin } from "@/lib/externalRelay/pageUrlPolicy";
import { isPublicAddress } from "@/lib/oauth/clients";

import { ensureSelf, readSelf } from "./self";
import { findPeer, grantRows, markPeerCall, peerRows, putPeer, remoteProjects, removePeer, sharedDigest, updateRemoteProjects } from "./protocol";
import { isSharedProject, projectsFor, readPeers, sharedProjects, type LinkAccess, type Link, type SharedProject } from "./state";
import { LOOPBACK_PROBE_HOSTS } from "@/runtime-host/deploymentProxy";
import { ownBoardStoreId, permissionExchange, recordSeatMessages } from "./boardLinks";
import { linkedContext, linkedPeer, permissionRevision } from "./linked";
import { forgetTaskExchange, taskExchange, TaskSyncError } from "./taskExchange";
import { BOARD_SYNC_VERSION, supportsLinkedLegatus } from "./taskWire";
import { acceptAgents, agentCursors, agentPart, decodeCursor, dropAgents, encodeCursor } from "./agentFeed";

import { acceptSeatMessages, drainSeatMessages, messagesPending, SEAT_BACKLOG, seatMessagesPart, validSeatMessagePart, SeatMessageRefusal, type SeatMessagePart } from "./seatMessages";
import { linkStoreBusy, linkStoreStep, SYNC_BODY_BYTES, SYNC_LIMIT_HEADER, syncCause, syncDetail } from "./syncFailure";

/** `detail` names the limit, field or cause behind `code`. */
export class LinkError extends Error { constructor(readonly code: string, readonly detail?: string) { super(code); } }
/** Shared-list pages, task pages both ways and scans, bounded per sync. A sync
    that is still moving rows there ends and the next one continues. */
const MAX_SYNC_CALLS = 1_000;
/** One sync call can wait for the other install's store before it answers. */
const SYNC_CALL_TIMEOUT_MS = 45_000;
/** Waits before the same call is sent again to an install that said it is busy. */
const SYNC_RETRY_DELAYS_MS = [250, 1_000, 3_000];
const LOGGED_CODES = new Set(["malformed", "clock", "quota", "revoked", "not-found", "unreachable", "not-delegatus", "sharing-changed", "busy", "peer-failed", "local-busy", "local-failed", "version", "invalid-address", "http-public"]);
const lastMoved = sharedLinkState("client.lastMoved", () => new Map<string, number>());
/** Rows the last completed sync with this link moved, for A's schedule. */
export function lastSyncMoved(id: string): number { return lastMoved.get(id) ?? 0; }
const lastSent = sharedLinkState("client.lastSent", () => new Map<string, string>());
/** A pre-M3 board peer ignores the optional agents request. Never send it a
    push-only payload, which its task parser would reject. */
const agentCapable = sharedLinkState("client.agentCapable", () => new Set<string>());
const remoteAgentEpoch = sharedLinkState("client.remoteAgentEpoch", () => new Map<string, string>());
const syncQueues = sharedLinkState("client.syncQueues", () => new Map<string, Promise<void>>());
const sameLink = (current: Link | undefined, expected: Link): current is Link => !!current &&
  current.id === expected.id && current.grantId === expected.grantId && current.token === expected.token &&
  current.store === expected.store && current.url === expected.url &&
  JSON.stringify(current.allowedProjects) === JSON.stringify(expected.allowedProjects);
type Target = { url: URL; address: string };
const bare = (host: string) => host.replace(/^\[|\]$/g, "");
const loopback = (host: string) => host === "::1" || net.isIP(host) === 4 && host.split(".")[0] === "127";

export async function peerTarget(input: string, scope: "board:sync" = "board:sync", publicOnly = false): Promise<Target> {
  let url: URL;
  try { url = new URL(input); } catch { throw new LinkError("invalid-address"); }
  if (!(["http:", "https:"].includes(url.protocol)) || url.username || url.password || url.pathname !== "/" || url.search || url.hash) throw new LinkError("invalid-address");
  let addresses: string[];
  const host = bare(url.hostname);
  if (publicOnly && (url.protocol !== "https:" || net.isIP(host) || !host.includes(".") || host.endsWith(".localhost"))) throw new LinkError("invalid-address");
  try { addresses = net.isIP(host) ? [host] : (await pageWithin(() => dns.lookup(host, { all: true }), AbortSignal.timeout(5000))).map((entry) => entry.address); }
  catch { throw new LinkError("unreachable"); }
  if (!addresses.length) throw new LinkError("unreachable");
  if (publicOnly && !addresses.every(isPublicAddress)) throw new LinkError("invalid-address");
  // A board grant can write tasks, so its token travels on HTTPS or loopback only.
  if (url.protocol === "http:" && scope === "board:sync" && !addresses.every(loopback)) throw new LinkError("http-public");
  return { url, address: addresses[0]! };
}

/** Verify the certificate for the requested name on a pinned socket. No
 * request, peer identity or HTTP headers travel during a preview. */
export async function verifyLinkSite(origin: string): Promise<void> {
  const { url, address } = await peerTarget(origin, "board:sync", true);
  await new Promise<void>((resolve, reject) => {
    const socket = tls.connect({ host: address, port: Number(url.port || 443), servername: url.hostname, rejectUnauthorized: true });
    const timer = setTimeout(() => socket.destroy(new LinkError("unreachable")), 5000);
    const finish = (error?: Error) => {
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(new LinkError("unreachable")); else resolve();
    };
    socket.once("secureConnect", () => finish(socket.authorized ? undefined : new Error("certificate")));
    socket.once("error", finish);
    socket.once("close", () => finish(new Error("closed")));
  });
}

/** `limit` is the check a refused page failed, when the other install names it. */
export async function call(target: Target, route: string, method: "GET" | "POST" | "DELETE", body?: object, headers: Record<string, string> = {}, hostOverride?: string, timeout = 5000): Promise<{ status: number; body: Record<string, unknown>; limit?: string; bytesRead: number; bytesWritten: number }> {
  const encoded = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  if (encoded && encoded.length > SYNC_BODY_BYTES) throw new LinkError("malformed", "request-bytes");
  const lost = (error: Error) => error instanceof LinkError ? error : new LinkError("unreachable");
  const transport = target.url.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const request = transport.request({ hostname: target.address, port: target.url.port || (target.url.protocol === "https:" ? 443 : 80),
      servername: net.isIP(bare(target.url.hostname)) ? undefined : bare(target.url.hostname), path: route, method, timeout,
      headers: { host: hostOverride ?? target.url.host, ...(encoded ? { "content-type": "application/json", "content-length": String(encoded.length) } : {}), ...headers },
      agent: false,
    }, (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => { size += chunk.length; if (size > SYNC_BODY_BYTES) { response.destroy(new LinkError("malformed", "reply-bytes")); return; } chunks.push(chunk); });
      response.on("end", () => {
        if (!response.complete) { reject(new LinkError("unreachable")); return; }
        try { resolve({ status: response.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString("utf8")), limit: syncDetail(response.headers[SYNC_LIMIT_HEADER]), bytesRead: response.socket?.bytesRead ?? 0, bytesWritten: response.socket?.bytesWritten ?? 0 }); }
        catch { reject(new LinkError("not-delegatus")); }
      });
      response.on("error", error => reject(lost(error)));
    });
    request.on("timeout", () => request.destroy(new LinkError("unreachable")));
    request.on("error", error => reject(lost(error)));
    request.end(encoded);
  });
}

/** `keepFailedSync` answers with the link even when its first sync fails: the
    link exists once the code is redeemed, and its row says what failed. */
export async function connectPeer(input: { url: string; code: string; name?: string }, options: LinkAccess & { proposalId?: string; resume?: string; keepFailedSync?: boolean; publicOnly?: boolean; install?: string; authorized?(): boolean } = {}): Promise<Link> {
  const target = await peerTarget(input.url, "board:sync", options.publicOnly);
  const code = input.code.toUpperCase().replace(/[IL]/g, "1").replace(/O/g, "0").replace(/-/g, "");
  if (!/^[0-9A-HJKMNP-TV-Z]{16}$/.test(code)) throw new LinkError("invalid-code");
  const self = ensureSelf();
  if (!self || (options.install && options.install !== self.installId)) throw new LinkError("this-install-unset");
  const ownStore = await linkStoreStep("own-store", ownBoardStoreId);
  const id = code.slice(0, 6);
  const port = target.url.port || (target.url.protocol === "https:" ? "443" : "80");
  const check = () => {
    if (readSelf()?.installId !== self.installId) throw new LinkError("this-install-unset");
    if (options.authorized && !options.authorized()) throw new LinkError("owner-required");
  };
  for (const host of LOOPBACK_PROBE_HOSTS(port)) {
    check();
    try {
      const answer = await call(target, "/api/peer/v1/pair/probe", "POST", { id }, {}, host);
      if (answer.status === 200 && answer.body.vouched === true) throw new LinkError("peer-open");
    } catch (error) { if (error instanceof LinkError && error.code === "peer-open") throw error; }
  }
  check();
  const answer = await call(target, "/api/peer/v1/pair", "POST", { code: input.code, install: self.installId, label: self.label, resume: options.resume });
  if (answer.status !== 200) {
    // The peer saw a verifier and a pairing code. Its diagnostics are private.
    const expected = new Map([[401, "unauthorized"], [410, "code-spent"], [429, "rate-limited"], [409, "already-linked"]]).get(answer.status);
    throw new LinkError(expected && answer.body.error === expected ? expected : "not-delegatus");
  }
  const remote = answer.body.install as { id?: unknown; label?: unknown } | undefined;
  const grant = answer.body.grant as { id?: unknown; token?: unknown; scopes?: unknown } | undefined;
  if (typeof remote?.id !== "string" || !/^[0-9a-f-]{36}$/.test(remote.id) || typeof remote.label !== "string" || typeof grant?.id !== "string" || !/^[0-9a-f-]{36}$/.test(grant.id) || typeof grant.token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(grant.token) || !Array.isArray(grant.scopes)) throw new LinkError("not-delegatus");
  const credential = { "x-delegatus-peer": `${grant.id}.${grant.token}` };
  const rejectGrant = async (code: string): Promise<never> => {
    try {
      const removed = await call(target, "/api/peer/v1/grant", "DELETE", undefined, credential);
      if (removed.status !== 200) throw new Error("grant revocation unconfirmed");
    } catch { throw new LinkError("grant-cleanup-needed"); }
    throw new LinkError(code);
  };
  let info: Awaited<ReturnType<typeof call>>;
  try { info = await call(target, "/api/peer/v1/info", "GET", undefined, credential); }
  catch (error) { return rejectGrant(error instanceof LinkError ? error.code : "unreachable"); }
  if (info.status !== 200 || info.body.v !== 1 || (info.body.feeds as { boards?: unknown } | undefined)?.boards !== 1 || !grant.scopes.includes("board:sync")) {
    return rejectGrant("version");
  }
  if (typeof answer.body.storeId !== "string" || !/^[0-9a-f-]{36}$/.test(answer.body.storeId)) {
    return rejectGrant("not-delegatus");
  }
  try { check(); } catch { return rejectGrant("owner-required"); }
  if (remote.id === self.installId || answer.body.storeId === ownStore || readPeers().peers.some((peer) => peer.install === remote.id || peer.id === remote.id || peer.store === answer.body.storeId)) {
    return rejectGrant("already-linked");
  }
  const link: Link = { ...(options.publicOnly ? { publicOnly: true } : {}),
    allowedProjects: options.allowedProjects, legatus: options.legatus, legatusRevision: options.legatus ? 1 : undefined,
    id: options.proposalId ?? remote.id, url: target.url.origin, token: grant.token, grantId: grant.id, install: remote.id,
    label: input.name?.trim().slice(0, 100) || remote.label.slice(0, 100), store: answer.body.storeId, state: "active", lastCall: null, error: null };
  putPeer(link);
  try { await syncPeer(link.id); }
  catch (error) { if (!options.keepFailedSync) throw error; }
  const saved = findPeer(link.id);
  if (!saved) throw new LinkError("not-found");
  return saved;
}

export async function syncPeer(id: string, options: { recover?: boolean } = {}): Promise<{ peer: Link; remote: SharedProject[] }> {
  const previous = syncQueues.get(id);
  if (previous && !findPeer(id)) throw new LinkError("not-found");
  let release = () => {};
  const current = new Promise<void>((resolve) => { release = resolve; });
  syncQueues.set(id, current);
  try {
    if (previous) await previous;
    return await runSyncPeer(id, options.recover === true);
  } finally {
    release();
    if (syncQueues.get(id) === current) syncQueues.delete(id);
  }
}

async function runSyncPeer(id: string, recover: boolean): Promise<{ peer: Link; remote: SharedProject[] }> {
  let peer = findPeer(id);
  if (!peer) throw new LinkError("not-found");
  // Only an explicit operator sync can probe a saved authentication refusal.
  // Keep the link revoked until authentication and fresh sharing both agree.
  let recovering = peer.state === "revoked" && recover;
  const stillLinked = (): Link => {
    const current = findPeer(id);
    if (!sameLink(current, peer!)) throw new LinkError("not-found");
    if (current.state === "revoked" && !recovering) throw new LinkError("revoked");
    return current;
  };
  const self = linkedContext().self;
  let exchange: ReturnType<typeof taskExchange> | null = null;
  try {
    const target = await peerTarget(peer.url, "board:sync", peer.publicOnly);
    stillLinked();
    if (recovering) {
      const info = await call(target, "/api/peer/v1/info", "GET", undefined, { "x-delegatus-peer": `${peer.grantId}.${peer.token}` });
      stillLinked();
      if (info.status === 401) throw new LinkError("revoked");
      if (info.status !== 200 || info.body.v !== 1 || (info.body.install as { id?: unknown } | undefined)?.id !== peer.install) throw new LinkError("not-delegatus");
      if ((info.body.feeds as { boards?: unknown } | undefined)?.boards !== 1 || !Array.isArray(info.body.scopes) || !info.body.scopes.includes("board:sync")) throw new LinkError("version");
      // An unacknowledged page from the refused call belongs to the old
      // agreement. Replay from durable cursors after the fresh handshake.
      forgetTaskExchange(id);
    }
    exchange = self ? taskExchange({ id, install: peer.install, store: peer.store }, self) : null;
    exchange?.begin();
    let local = projectsFor(peer);
    let localHash = sharedDigest(local);
    const sentKey = `${peer.url}:${id}`;
    let send = recovering || lastSent.get(sentKey) !== localHash;
    let sent = send ? 0 : local.length;
    let received: SharedProject[] = [];
    let remote = recovering ? [] : remoteProjects(id);
    let remoteHash = sharedDigest(remote);
    let remoteTotal: number | null = null;
    let receivingHash: string | null = null;
    let remoteRestarts = 0;
    let store = peer.store;
    const agentState = agentCursors(`peer:${id}`);
    let agentMore = false;
    let messageMoved = 0;
    const offeredMessages = new Set<string>();
    let receivedMessages: Set<string> | undefined;
    let retries = 0;
    let tp: TelegramPublicationPart = { v: 1 };
    let publicationCalls = 0;
    // Each sync confirms the current lists before exporting queued words.
    let messagesAgreed = false, legatus = false;
    let acknowledgePermission: unknown;
    for (let calls = 0; calls < MAX_SYNC_CALLS; calls++) {
      stillLinked();
      // A prior delivery can wait for the runtime host. Build every wire part
      // after checking the live authorization and sharing boundary again.
      const currentLocal = projectsFor(peer);
      const currentHash = sharedDigest(currentLocal);
      // Recovery negotiates from an empty wire digest. Check for changes
      // across the awaits against the sharing list actually stored locally.
      const currentRemoteHash = recovering ? sharedDigest(remoteProjects(id)) : remoteHash;
      if (currentHash !== localHash) {
        local = currentLocal;
        localHash = currentHash;
        messagesAgreed = false;
        send = true;
        sent = 0;
        lastSent.delete(sentKey);
      }
      const batch = send ? local.slice(sent, sent + 100) : undefined;
      const remoteKeys = new Set(remote.map((project) => project.key));
      const linked = new Set(recovering ? [] : local.map((project) => project.key).filter((key) => remoteKeys.has(key)));
      const agentProjectsKey = [...linked].sort().join("|");
      if (agentState.projectsKey !== agentProjectsKey) {
        agentState.projectsKey = agentProjectsKey;
        agentState.pull = null; agentState.pushed = null;
        agentState.pullOffset = 0; agentState.pushOffset = 0;
      }
      const taskParts = await exchange?.request(linked) ?? {};
      stillLinked();
      if (sharedDigest(projectsFor(peer)) !== currentHash || sharedDigest(remoteProjects(id)) !== currentRemoteHash) throw new LinkError("sharing-changed");
      const outboundAgents = linked.size && agentCapable.has(id) ? await agentPart(`peer:${id}`, agentState.pushed, linked, agentState.pushOffset) : null;
      const ownStore = await linkStoreStep("own-store", ownBoardStoreId);
      const seatExchange: ReturnType<typeof seatMessagesPart> = messagesAgreed && !send && remoteTotal === null
        ? await linkStoreStep("seat-part", () => { stillLinked(); return seatMessagesPart(linkedPeer("peer", id), legatus, offeredMessages); })
        : { sm: { v: 1 } };
      const { sm } = seatExchange;
      const permission = permissionRevision(stillLinked());
      if (sharedDigest(projectsFor(peer)) !== currentHash || sharedDigest(remoteProjects(id)) !== currentRemoteHash) throw new LinkError("sharing-changed");
      const pushAgents = outboundAgents && ("rows" in outboundAgents || "reset" in outboundAgents) ? outboundAgents : null;
      const push = pushAgents ? { ...(taskParts.push ?? {}), agents: pushAgents } : taskParts.push;
      for (const message of sm.out ?? []) offeredMessages.add(message.id);
      const answer = await call(target, "/api/peer/v1/boards/sync", "POST", { v: 1, ...seatExchange, ...(messagesAgreed && publicationCalls < 4 && (tp.destination || tp.out?.length || tp.ack?.length) ? { tp } : {}), store: ownStore, now: Date.now(), s: localHash, have: remoteHash, taskWireVersion: BOARD_SYNC_VERSION,
        ...(permission || acknowledgePermission ? permissionExchange(`peer:${id}`, permission, acknowledgePermission) : {}),
        ...(legatus && receivedMessages ? { smSeen: [...receivedMessages] } : {}),
        ...(batch ? { shared: batch, index: sent, total: local.length } : {}),
        ...(remoteTotal !== null ? { want: received.length } : {}), ...taskParts,
        ...(linked.size ? { agents: encodeCursor(agentState.pull), ...(agentState.pullOffset ? { agentPage: agentState.pullOffset } : {}) } : {}), ...(push ? { push } : {}) }, { "x-delegatus-peer": `${peer.grantId}.${peer.token}` }, undefined, SYNC_CALL_TIMEOUT_MS);
      const live = stillLinked();
      // Discard a stale page and restart with the current local list. A
      // disconnect or per-link change has already failed stillLinked().
      if (answer.status === 200 && sharedDigest(projectsFor(live)) !== currentHash) {
        if (calls === MAX_SYNC_CALLS - 1) throw new LinkError("sharing-changed");
        continue;
      }
      if (answer.status === 401) {
        putPeer({ ...live, state: "revoked", error: "revoked", detail: undefined });
        dropAgents(`peer:${id}`);
        agentCapable.delete(id);
        remoteAgentEpoch.delete(id);
        throw new LinkError("revoked");
      }
      if (answer.status === 429 && answer.body.error === "quota") throw new LinkError("quota");
      if (answer.status === 409 && answer.body.error === "clock") throw new LinkError("clock");
      // An install that names no limit predates the naming.
      if (answer.status === 400 && answer.body.error === "malformed") throw new LinkError("malformed", answer.limit ?? "peer-refusal");
      if ((answer.status === 503 && answer.body.error === "busy") || (answer.status === 409 && answer.body.error === "sharing-changed")) {
        // Nothing was acknowledged, so the next call carries the same cursors.
        if (retries >= SYNC_RETRY_DELAYS_MS.length) throw new LinkError(answer.body.error as string);
        await new Promise(resolve => setTimeout(resolve, SYNC_RETRY_DELAYS_MS[retries++]));
        continue;
      }
      if (answer.status === 500 && answer.body.error === "peer-failed") throw new LinkError("peer-failed", syncDetail(answer.body.cause) ?? "internal");
      retries = 0;
      if (answer.status !== 200 || answer.body.v !== 1 || typeof answer.body.s !== "string" || !/^[0-9a-f]{8}$/.test(answer.body.s)) throw new LinkError("not-delegatus");
      if (typeof answer.body.store !== "string" || !/^[0-9a-f-]{36}$/.test(answer.body.store)) throw new LinkError("malformed", "store");
      if (answer.body.store !== peer.store) {
        // M.8: a recreated store on B is rebuilt by a resync in both directions.
        peer = { ...live, store: answer.body.store };
        putPeer(peer);
        exchange = self ? taskExchange({ id, install: peer.install, store: peer.store }, self) : null;
        exchange?.begin();
        store = answer.body.store;
        continue;
      }
      store = answer.body.store;
      let publicationMore = false;
      if (answer.body.tp !== undefined && !validTelegramPublicationPart(answer.body.tp)) throw new LinkError("malformed", "tp");

      if (answer.body.sm !== undefined && !validSeatMessagePart(answer.body.sm)) throw new LinkError("malformed", "sm");
      legatus = supportsLinkedLegatus(answer.body.taskWireVersion);
      const messages = answer.body.sm as SeatMessagePart | undefined;
      let replyMore = false;
      await linkStoreStep("seat-capability", () => { stillLinked(); recordSeatMessages(`peer:${id}`, messages !== undefined, legatus, answer.body.lg, answer.body.lgAck); });
      acknowledgePermission = legatus ? answer.body.lg : undefined;
      if (messages !== undefined) {
        messageMoved += await linkStoreStep("seat-messages", () => {
          stillLinked();
          const link = linkedPeer("peer", id);
          return link ? acceptSeatMessages(link, messages, answer.body.smAuthors, legatus, answer.body.smTo) : 0;
        });
        if (legatus && messages.out?.length) {
          receivedMessages ??= new Set();
          const before = receivedMessages.size;
          for (const message of messages.out) {
            if (receivedMessages.size === SEAT_BACKLOG) break;
            receivedMessages.add(message.id);
          }
          // A repeated page or a hint alone cannot prolong a sync.
          replyMore = answer.body.smMore === true && receivedMessages.size > before && receivedMessages.size < SEAT_BACKLOG;
        }
        if (sm.out?.length || sm.ack?.length || messages.out?.length || messages.ack?.length) messageMoved++;
      }
      try {
        await exchange?.accept(answer.body, linked, () => { stillLinked(); });
      } catch (error) {
        if (error instanceof TaskSyncError) throw new LinkError(error.code, error.detail);
        throw error;
      }
      stillLinked();
      if (pushAgents) {
        if (answer.body.agentAck === undefined && (answer.body.need === true || answer.body.s !== remoteHash)) {
          // B cannot accept agent rows until both shared lists agree. Keep the
          // cursor and retry the same delta after processing its new list.
          agentMore = true;
        } else {
          if (answer.body.agentAck !== pushAgents.cursor) throw new LinkError("malformed", "agent-ack");
          const resetting = agentState.pushOffset > 0 || pushAgents.reset === true;
          if (pushAgents.more && resetting) agentState.pushOffset = (pushAgents.reset ? 0 : agentState.pushOffset) + (pushAgents.rows?.length ?? 0);
          else { agentState.pushed = decodeCursor(pushAgents.cursor)!; agentState.pushOffset = 0; }
          agentMore = pushAgents.more === true;
        }
      }
      if (answer.body.agents !== undefined) {
        const part = answer.body.agents as { cursor?: unknown; more?: unknown; reset?: unknown; rows?: unknown[] };
        if (!acceptAgents(`peer:${id}`, part, linked)) throw new LinkError("malformed", "agent-rows");
        const nextEpoch = decodeCursor(part.cursor)!.epoch;
        const previousEpoch = remoteAgentEpoch.get(id);
        if (previousEpoch && previousEpoch !== nextEpoch) { agentState.pushed = null; agentState.pushOffset = 0; agentMore = true; }
        remoteAgentEpoch.set(id, nextEpoch);
        if (!agentCapable.has(id)) { agentCapable.add(id); agentMore = true; }
        const resetting = agentState.pullOffset > 0 || part.reset === true;
        if (part.more === true && resetting) agentState.pullOffset = (part.reset ? 0 : agentState.pullOffset) + (part.rows?.length ?? 0);
        else { agentState.pull = decodeCursor(part.cursor)!; agentState.pullOffset = 0; }
        agentMore ||= part.more === true;
      }
      await linkStoreStep("task-cursor", () => { stillLinked(); exchange?.save(); });
      if (batch) {
        sent += batch.length;
        if (sent === local.length) { send = false; lastSent.set(sentKey, localHash); }
      }
      const changedRemote = remoteTotal !== null && answer.body.s !== receivingHash;
      if (changedRemote) {
        if (++remoteRestarts > 2) throw new LinkError("malformed", "shared-restarts");
        remoteTotal = null;
        receivingHash = null;
        received = [];
      }
      if (!changedRemote && answer.body.shared !== undefined) {
        const page = answer.body.shared;
        if (!Array.isArray(page) || page.length > 100 || !page.every(isSharedProject) ||
            answer.body.index !== received.length || typeof answer.body.total !== "number" || answer.body.total > 10_000 || received.length + page.length > answer.body.total) throw new LinkError("malformed", "shared");
        if (remoteTotal === null) receivingHash = answer.body.s;
        remoteTotal = answer.body.total;
        received.push(...page);
        if (received.length === remoteTotal) {
          if (sharedDigest(received) !== answer.body.s) throw new LinkError("malformed", "shared-digest");
          remote = received;
          remoteHash = sharedDigest(remote);
          const rows = remote, held = store;
          await linkStoreStep("remote-projects", () => { stillLinked(); updateRemoteProjects(id, rows, held); });
          remoteTotal = null;
          receivingHash = null;
          received = [];
        }
      } else if (remoteTotal === null && answer.body.s === remoteHash) {
        const rows = remote, held = store;
        await linkStoreStep("remote-projects", () => { stillLinked(); updateRemoteProjects(id, rows, held); });
      }
      if (answer.body.need === true && !send && sent === local.length) {
        send = true; sent = 0; lastSent.delete(sentKey);
      }
      // A shared list that changed in this answer can link a project whose
      // rows have not moved yet; one more call carries them.
      messagesAgreed = !send && remoteTotal === null && answer.body.s === remoteHash && answer.body.need !== true;
      if (messagesAgreed && answer.body.tp !== undefined && publicationCalls < 4) {
        stillLinked();
        const advertised = !!tp.destination;
        tp = await exchangeTelegramPublications(linkedPeer("peer", id), answer.body.tp, undefined, () => { stillLinked(); });
        stillLinked();
        publicationCalls++;
        const receivedPublication = answer.body.tp as TelegramPublicationPart;
        if (tp.out?.length || tp.ack?.length || receivedPublication.out?.length || receivedPublication.ack?.length) messageMoved++;
        publicationMore = publicationCalls < 4 && !!(tp.out?.length || tp.ack?.length || (!advertised && tp.destination));
      }
      if (recovering && messagesAgreed) {
        putPeer({ ...stillLinked(), state: "active", error: null, detail: undefined });
        recovering = false;
      }
      const deliveryLink = linkedPeer("peer", id);
      if (messagesAgreed && deliveryLink) await drainSeatMessages(deliveryLink);
      stillLinked();
      const localKeys = new Set(local.map((project) => project.key));
      const linkedAfter = new Set(remote.map((project) => project.key).filter((key) => localKeys.has(key)));
      const linkedSame = linkedAfter.size === linked.size && [...linkedAfter].every((key) => linked.has(key));
      // A word the peer holds without answering waits for the next sync.
      if (!send && remoteTotal === null && answer.body.s === remoteHash && answer.body.need !== true && (!linked.size || !exchange?.pending()) && !agentMore && !publicationMore && !replyMore && !(calls === 0 && acknowledgePermission) && !messagesPending(id, offeredMessages) && (linkedSame || !exchange)) break;
      agentMore = false;
      if (calls === MAX_SYNC_CALLS - 1) {
        // Cursors are saved page by page, so a long sync resumes where it
        // stopped. Only one that moved nothing at all is a failure.
        if (!exchange?.movedRows) throw new LinkError("malformed", "sync-calls");
        break;
      }
    }
    await linkStoreStep("task-cursor", () => { stillLinked(); exchange?.save(); });
    lastMoved.set(id, (exchange?.movedRows ?? 0) + messageMoved);
    const live = stillLinked();
    const current = { ...live, state: "active" as const, lastCall: Date.now(), error: null, detail: undefined };
    if (live.state !== "active" || live.error !== null || live.lastCall === null) putPeer(current);
    // Last-call freshness is only needed in memory; do not rewrite peers.json on idle calls.
    markPeerCall(id, current.lastCall);
    return { peer: current, remote };
  } catch (error) {
    if (error instanceof LinkError && error.code === "revoked") throw error;
    const live = findPeer(id);
    // Anything this machine raised itself is said as its own, by a fixed cause.
    const failure = error instanceof LinkError ? error
      : error instanceof SeatMessageRefusal ? new LinkError(error.code)
      : linkStoreBusy(error) ? new LinkError("local-busy") : new LinkError("local-failed", syncCause(error));
    if (sameLink(live, peer) && live.state !== "revoked" && (live.state !== "failing" || live.error !== failure.code || live.detail !== failure.detail)) {
      putPeer({ ...live, state: "failing", error: failure.code, detail: failure.detail });
    }
    console.warn(`[linked boards] sync failed: ${LOGGED_CODES.has(failure.code) ? failure.code : "unavailable"}${failure.detail ? ` (${failure.detail})` : ""}`);
    throw failure;
  }
}

export async function removeConnectedPeer(id: string): Promise<{ warned: boolean }> {
  const peer = findPeer(id);
  if (!peer) throw new LinkError("not-found");
  // Cut off pending calls before DNS or the best-effort remote revocation.
  removePeer(id);
  forgetTaskExchange(id);
  agentCapable.delete(id);
  remoteAgentEpoch.delete(id);
  lastSent.delete(`${peer.url}:${id}`);
  let warned = false;
  try {
    const target = await peerTarget(peer.url, "board:sync", peer.publicOnly);
    const answer = await call(target, "/api/peer/v1/grant", "DELETE", undefined, { "x-delegatus-peer": `${peer.grantId}.${peer.token}` });
    warned = answer.status !== 200;
  } catch { warned = true; }
  return { warned };
}

export function projectLinkStates() {
  const shared = sharedProjects();
  const linked = [
    ...peerRows().map((peer) => ({ id: peer.id, label: peer.label, allowedProjects: peer.allowedProjects, state: peer.state })),
    ...grantRows().map((grant) => ({ id: grant.id, label: grant.label, allowedProjects: grant.allowedProjects, state: "active" })),
  ];
  return linked.map((peer) => {
    const local = new Set(projectsFor(peer, shared).map(p => p.key));
    if (peer.state === "revoked") return { id: peer.id, label: peer.label, state: peer.state, projects: [] };
    const remoteRows = remoteProjects(peer.id);
    const remote = new Set(remoteRows.map((project) => project.key));
    const names = new Map([...remoteRows, ...shared].map((project) => [project.key, project.name]));
    return { id: peer.id, label: peer.label, state: peer.state, projects: [...new Set([...local, ...remote])].sort().map((key) => ({ key,
      name: names.get(key) ?? key, state: local.has(key) && remote.has(key) ? "linked" : local.has(key) ? "only-here" : "only-there" })) };
  });
}
