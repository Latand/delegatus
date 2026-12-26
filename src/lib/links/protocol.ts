import { validTelegramPublicationPart } from "./telegramPublication";
import { sharedLinkState } from "./runtimeState";
import { randomBytes, randomUUID } from "node:crypto";

import { tokensMatch } from "@/lib/authToken";
import { currentSelf, readSelf, checkSavedAddress, markOpenToInternet, type CheckCode } from "@/lib/links/self";
import { publicEntry } from "@/lib/links/publicEntry";
import { forgetGrantCount, grantView, isSharedProject, patchShared, readGrants, readPeers, safeEqual, sha, sharedProjects, usedGrant, writeGrants, writePeers, type Grant, type Link, type PairCode, type SharedProject } from "./state";
export { remoteProjects, updateRemoteProjects } from "./boardLinks";
import { dropRemoteProjects, rememberRevokedSeatLink, ownBoardStoreId, remoteProjects, remoteStore, updateRemoteProjects } from "./boardLinks";
import { serveTasks } from "./taskServe";
import { TASK_WIRE_VERSION } from "./taskWire";
import { acceptAgents, agentPart, decodeCursor, dropAgents, touchAgents } from "./agentFeed";
import { acceptSeatMessages, validSeatMessagePart } from "./seatMessages";
import { recordSeatMessages } from "./boardLinks";
import { linkedContext, linkedPeer, type LinkedContext } from "./linked";
import { linkStoreStep } from "./syncFailure";
import { machineName } from "./handoff";
import { labelHolder, settleLabel } from "./labels";

const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const encode = (bytes: Uint8Array, count: number) => [...bytes].slice(0, count).map((value) => alphabet[value & 31]).join("");
export const normalizeCode = (value: string) => value.toUpperCase().replace(/[IL]/g, "1").replace(/O/g, "0").replace(/-/g, "");
const validCode = (value: string) => /^[0-9A-HJKMNP-TV-Z]{16}$/.test(value);
const codeId = (value: string) => value.slice(0, 6);
const codeSecret = (value: string) => value.slice(6);
const stamp = (code: PairCode) => ({ id: code.id, expiresAt: code.expires, attempts: code.attempts, wrongAttempts: 20 - code.attempts, used: code.used, burned: code.burned === true });

/** Whether a check lets this install hand out and redeem pairing codes. An
 * address this server cannot reach (no hairpin route, for one) still counts
 * while no local entry vouches: then no proxy can deliver a request as the
 * operator. With a vouching entry, only a passed check proves the proxy points
 * past it. The gateway is re-read each call: its trust can flip at any time. */
const pairable = (code: CheckCode | null | undefined) => code === "ok" || (code === "unverified" && !publicEntry().localVouches);

/** Every reason mintCode refuses: the saved address's standing state or a fresh check. */
export type MintRefusal = "invalid-address" | Exclude<CheckCode, "ok">;

/** What the saved state already refuses a code for, without probing. */
export function standingRefusal(): MintRefusal | null {
  const state = currentSelf();
  if (!process.env.LLV_TOKEN) return "needs-access-key";
  if (!state.self?.publicUrl) return "invalid-address";
  return state.state === "needs-remote-entry" || state.state === "http-public" || state.state === "open-to-internet" ? state.state : null;
}

/** `binding` ties a code to the one install that asked for it, with the
    projects its confirmation shares once that install redeems it. */
export async function mintCode(binding?: { install: string; share: string[] }): Promise<{ code?: string; expiresAt?: number; error?: MintRefusal }> {
  const refused = standingRefusal();
  if (refused) return { error: refused };
  const check = await checkSavedAddress();
  if (check.code !== "ok" && !pairable(check.code)) return { error: check.code };
  const file = readGrants();
  file.codes = file.codes.filter((entry) => entry.expires > Date.now() - 86_400_000);
  for (const entry of file.codes) if (!entry.used && entry.expires > Date.now()) entry.used = true;
  let id: string;
  do { id = encode(randomBytes(6), 6); } while (file.codes.some((entry) => entry.id === id));
  const tail = encode(randomBytes(10), 10);
  const code = `${id}-${tail.slice(0, 5)}-${tail.slice(5)}`;
  const expiresAt = Date.now() + 600_000;
  file.codes.push({ id, hash: sha(tail), expires: expiresAt, attempts: 20, failures: [], scopes: ["board:sync"], used: false,
    ...(binding ? { install: binding.install, share: binding.share } : {}) });
  writeGrants(file);
  return { code, expiresAt };
}

export function listCodes() {
  return readGrants().codes.filter((code) => code.expires > Date.now()).map(stamp);
}

export function cancelCode(id: string): void {
  const file = readGrants();
  const before = file.codes.length;
  file.codes = file.codes.filter((code) => code.id !== id);
  if (before !== file.codes.length) writeGrants(file);
}

export function probePair(id: unknown, authorization: string | null): { status: number; body: object } {
  if (typeof id !== "string" || !/^[0-9A-HJKMNP-TV-Z]{6}$/.test(id)) return { status: 401, body: { error: "unauthorized" } };
  const file = readGrants();
  const code = file.codes.find((item) => item.id === id && !item.used && item.expires > Date.now());
  if (!code) return { status: 401, body: { error: "unauthorized" } };
  const bearer = authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
  const vouched = Boolean(bearer && process.env.LLV_TOKEN && tokensMatch(bearer, process.env.LLV_TOKEN));
  if (vouched) {
    code.used = true;
    writeGrants(file);
    // Saving the unsafe check also disables any further code minting.
    markOpenToInternet();
  }
  return { status: 200, body: { vouched } };
}

export function pairIncoming(value: unknown): { status: number; body: object } {
  if (!value || typeof value !== "object") return { status: 401, body: { error: "unauthorized" } };
  const input = value as Record<string, unknown>;
  const raw = typeof input.code === "string" ? normalizeCode(input.code) : "";
  if (!validCode(raw)) return { status: 401, body: { error: "unauthorized" } };
  const file = readGrants();
  const code = file.codes.find((item) => item.id === codeId(raw));
  // Keep the hash work identical for an unknown id.
  const matches = safeEqual(code?.hash ?? sha("dummy-code"), sha(codeSecret(raw)));
  if (!code) return { status: 401, body: { error: "unauthorized" } };
  if (matches && (code.used || code.expires <= Date.now())) return { status: 410, body: { error: "code-spent" } };
  if (code.used || code.expires <= Date.now()) return { status: 401, body: { error: "unauthorized" } };
  const recent = code.failures.filter((at) => at > Date.now() - 60_000);
  if (recent.length >= 5) return { status: 429, body: { error: "rate-limited" } };
  if (!matches || typeof input.install !== "string" || !/^[0-9a-f-]{36}$/.test(input.install) || typeof input.label !== "string"
    || (code.install !== undefined && code.install !== input.install)) {
    code.attempts--;
    code.failures = [...recent, Date.now()];
    if (code.attempts <= 0) { code.used = true; code.burned = true; }
    writeGrants(file);
    return { status: 401, body: { error: "unauthorized" } };
  }
  if (!process.env.LLV_TOKEN || !pairable(currentSelf().state)) return { status: 401, body: { error: "unauthorized" } };
  const self = readSelf();
  if (!self) return { status: 401, body: { error: "unauthorized" } };
  // The code stays unspent, so the other install can rename itself and retry.
  const label = machineName(input.label, input.install) || input.install.slice(0, 8);
  if (labelHolder(label, input.install)) return { status: 409, body: { error: "label-taken" } };
  const storeId = ownBoardStoreId();
  const token = randomBytes(32).toString("base64url");
  const grant: Grant = { id: randomUUID(), hash: sha(token), install: input.install, label, scopes: code.scopes,
    created: Date.now(), lastUsed: null, requests: 0, movedAt: null, flushedAt: null };
  code.used = true;
  file.grants.push(grant);
  writeGrants(file);
  // What the confirmation said it would share, now that the install it named holds the grant.
  for (const project of code.share ?? []) {
    try { patchShared({ project, enabled: true }); }
    catch { console.warn("[linked boards] a confirmed project can no longer be shared from here"); }
  }
  return { status: 200, body: { grant: { id: grant.id, token, scopes: grant.scopes }, install: { id: self.installId, label: self.label }, storeId, feeds: ["boards"] } };
}

export function authorizePeer(header: string | null, scope?: "board:sync"): Grant | null {
  const state = currentSelf().state;
  if (!process.env.LLV_TOKEN || state === "needs-remote-entry" || state === "open-to-internet" || state === "http-public") return null;
  const match = header?.match(/^([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/);
  const file = readGrants();
  const grant = match ? file.grants.find((entry) => entry.id === match[1]) : undefined;
  const equal = safeEqual(grant?.hash ?? sha("dummy-token"), sha(match?.[2] ?? ""));
  return equal && grant && (!scope || grant.scopes.includes(scope)) ? grant : null;
}

export function revokeGrant(id: string): boolean {
  const file = readGrants();
  const removed = file.grants.find(grant => grant.id === id);
  const before = file.grants.length;
  file.grants = file.grants.filter((grant) => grant.id !== id);
  if (file.grants.length === before) return false;
  rememberRevokedSeatLink("grant", id, removed!.install, removed!.label);
  dropRemoteProjects(id);
  dropAgents(`grant:${id}`);
  writeGrants(file);
  forgetGrantCount(id);
  grantSync.delete(id);
  settledUnder.delete(`grant:${id}`);
  toldName.delete(id);
  partialShared.delete(id);
  return true;
}

const grantSync = sharedLinkState("protocol.grantSync", () => new Map<string, { lastCall: number | null; state: "active" | "failing"; error: string | null; detail: string | null }>());
export function markGrantSync(grant: Grant, error: string | null, detail: string | null = null): void {
  const id = grant.id;
  const held = grantSync.get(id);
  const lastCall = error ? held?.lastCall ?? grant.lastCall ?? null : Date.now();
  grantSync.set(id, { lastCall, state: error ? "failing" : "active", error, detail });
  // Persist the first success and state transitions. Quiet successful calls
  // update memory only, matching the outgoing peer's cheap freshness path.
  if ((grant.syncError ?? null) !== error || (grant.syncDetail ?? null) !== detail || (!error && grant.lastCall == null)) {
    const file = readGrants();
    const current = file.grants.find((row) => row.id === id);
    if (!current) return;
    current.lastCall = lastCall;
    current.syncError = error;
    if (detail) current.syncDetail = detail; else delete current.syncDetail;
    writeGrants(file);
  }
}
export function grantRows() { return readGrants().grants.map((grant) => ({ ...grantView(grant), ...grantSync.get(grant.id) ?? { lastCall: grant.lastCall ?? null, state: grant.syncError ? "failing" : "active", error: grant.syncError ?? null, detail: grant.syncDetail ?? null } })); }
const peerCalls = sharedLinkState("protocol.peerCalls", () => new Map<string, number>());
export function markPeerCall(id: string, at: number): void { peerCalls.set(id, at); }
export function peerRows() { return readPeers().peers.map(({ token: _token, ...peer }) => ({ ...peer, lastCall: peerCalls.get(peer.id) ?? peer.lastCall })); }
export function findPeer(id: string): Link | undefined { return readPeers().peers.find((peer) => peer.id === id); }
export function putPeer(peer: Link): void {
  const file = readPeers();
  const index = file.peers.findIndex((row) => row.id === peer.id);
  if (index < 0) file.peers.push(peer); else file.peers[index] = peer;
  writePeers(file);
}
/** The link state each row's label was last judged under, so an idle call reads no file for it. */
const settledUnder = sharedLinkState("protocol.settledUnder", () => new Map<string, LinkedContext>());
/** The name of this machine each grant's caller was last told. */
const toldName = sharedLinkState("protocol.toldName", () => new Map<string, string>());
/** Takes the name a synced peer reports for itself (`n` on the wire); writes only a change. */
function settleRow(row: Link | Grant | undefined, reported: unknown): boolean {
  const settled = row && settleLabel(row, reported);
  if (!settled) return false;
  row.label = settled.label;
  if (settled.labelClash) row.labelClash = settled.labelClash; else delete row.labelClash;
  if (settled.labelClash) console.warn("[linked installs] a peer's own name is taken here; its link keeps a distinct label");
  return true;
}
function unlessSettled(key: string, reported: unknown, settle: () => void): LinkedContext {
  const held = linkedContext();
  if (reported === undefined && settledUnder.get(key) === held) return held;
  settle();
  const context = linkedContext();
  settledUnder.set(key, context);
  return context;
}
export function refreshPeerLabel(id: string, reported: unknown): void {
  unlessSettled(`peer:${id}`, reported, () => {
    const file = readPeers();
    if (settleRow(file.peers.find((row) => row.id === id), reported)) writePeers(file);
  });
}
export function refreshGrantLabel(id: string, reported: unknown): LinkedContext {
  return unlessSettled(`grant:${id}`, reported, () => {
    const file = readGrants();
    if (settleRow(file.grants.find((row) => row.id === id), reported)) writeGrants(file);
  });
}
/** This machine's name for the answer: to a caller that sent its own, which
    it repeats until it hears one back, and once after a rename here. */
function nameFor(grant: Grant, label: string | undefined, asked: boolean): { n?: string } {
  if (label === undefined || (!asked && toldName.get(grant.id) === label)) return {};
  toldName.set(grant.id, label);
  return { n: label };
}
export function removePeer(id: string): Link | undefined {
  const file = readPeers();
  const peer = file.peers.find((row) => row.id === id);
  if (peer) { rememberRevokedSeatLink("peer", id, peer.install, peer.label); file.peers = file.peers.filter((row) => row.id !== id); dropRemoteProjects(id); dropAgents(`peer:${id}`); writePeers(file); peerCalls.delete(id); settledUnder.delete(`peer:${id}`); }
  return peer;
}

export const sharedDigest = (projects: SharedProject[]) => sha(JSON.stringify(projects)).slice(0, 8);
const partialShared = sharedLinkState("protocol.partialShared", () => new Map<string, { hash: string; total: number; rows: SharedProject[]; at: number }>());

export async function incomingSync(grant: Grant, input: unknown): Promise<{ status: number; body: object; agreed?: boolean; limit?: string }> {
  // Every refusal names the limit or field it failed, for the caller's message.
  const malformed = (limit: string) => ({ status: 400, body: { error: "malformed" }, limit });
  const changed = { status: 409, body: { error: "sharing-changed" } };
  if (partialShared.size) for (const [id, pending] of partialShared) if (Date.now() - pending.at > 600_000) partialShared.delete(id);
  if (!input || typeof input !== "object" || (input as Record<string, unknown>).v !== 1) return malformed("version");
  const wire = input as Record<string, unknown>;
  if (wire.tp !== undefined && !validTelegramPublicationPart(wire.tp)) return malformed("tp");
  if (wire.sm !== undefined && !validSeatMessagePart(wire.sm)) return malformed("sm");
  if (typeof wire.store !== "string" || !/^[0-9a-f-]{36}$/.test(wire.store)) return malformed("store");
  if (typeof wire.now !== "number" || !Number.isSafeInteger(wire.now)) return malformed("now");
  const store = wire.store;
  // A recreated store on A is rebuilt by A's own resync (M.8); B only records it.
  const heldStore = remoteStore(grant.id);
  if (heldStore && heldStore !== store) await linkStoreStep("remote-store", () => updateRemoteProjects(grant.id, remoteProjects(grant.id), store));
  if (typeof wire.s !== "string" || !/^[0-9a-f]{8}$/.test(wire.s) || typeof wire.have !== "string" || !/^[0-9a-f]{8}$/.test(wire.have)) return malformed("digest");
  const list = wire.shared;
  if (list !== undefined) {
    if (!Array.isArray(list) || list.length > 100 || !list.every(isSharedProject)) return malformed("shared");
    const index = wire.index ?? 0, total = wire.total ?? list.length;
    if (!Number.isInteger(index) || !Number.isInteger(total) || (index as number) < 0 || (total as number) > 10_000 || (index as number) + list.length > (total as number)) return malformed("shared");
    if (index === 0) partialShared.set(grant.id, { hash: wire.s, total: total as number, rows: [], at: Date.now() });
    const pending = partialShared.get(grant.id);
    if (!pending || pending.hash !== wire.s || pending.total !== total || pending.rows.length < (index as number) || Date.now() - pending.at > 600_000) return malformed("shared-order");
    // A page sent again, after an answer that never arrived, replaces its first copy.
    pending.rows.length = index as number;
    pending.rows.push(...list as SharedProject[]);
    if (pending.rows.length === pending.total) {
      if (new Set(pending.rows.map((row) => row.key)).size !== pending.rows.length) return malformed("shared-duplicate");
      if (sharedDigest(pending.rows) !== wire.s) return malformed("shared-digest");
      const rows = [...pending.rows];
      await linkStoreStep("remote-projects", () => updateRemoteProjects(grant.id, rows, store));
      partialShared.delete(grant.id);
    }
  }
  const local = sharedProjects();
  const localHash = sharedDigest(local);
  const want = typeof wire.want === "number" && Number.isInteger(wire.want) && wire.want >= 0 && wire.want <= local.length ? wire.want : 0;
  const sendLocal = wire.have !== localHash;
  const remoteHash = sharedDigest(remoteProjects(grant.id));
  const agreed = wire.s === remoteHash && !sendLocal;
  const agentAfter = wire.agents === undefined ? undefined : decodeCursor(wire.agents);
  if (wire.agents !== undefined && agentAfter === undefined) return malformed("agents");
  const agentPage = wire.agentPage === undefined ? 0 : wire.agentPage;
  if (!Number.isInteger(agentPage) || (agentPage as number) < 0 || (agentPage as number) > 400) return malformed("agent-page");
  const push = wire.push && typeof wire.push === "object" && !Array.isArray(wire.push) ? wire.push as Record<string, unknown> : null;
  const pushAgents = push?.agents;
  const served = await serveTasks(grant, { ...wire, ...(push && push.rows === undefined ? { push: undefined } : {}) }, agreed);
  if ("error" in served) {
    usedGrant(grant, false);
    if (served.error === "sharing-changed") return changed;
    return served.error === "malformed" ? malformed(served.limit ?? "tasks")
      : { status: served.error === "quota" ? 429 : 409, body: { error: served.error } };
  }
  const stillGranted = () => readGrants().grants.some(row => row.id === grant.id && row.hash === grant.hash && row.install === grant.install && row.scopes.includes("board:sync"))
    && sharedDigest(sharedProjects()) === localHash && sharedDigest(remoteProjects(grant.id)) === remoteHash;
  if (!stillGranted()) return changed;
  const ownLabel = refreshGrantLabel(grant.id, wire.n).selfLabel;
  const projects = linkedPeer("grant", grant.id)?.projects ?? new Set<string>();
  await linkStoreStep("seat-capability", () => recordSeatMessages(`grant:${grant.id}`, wire.sm !== undefined));
  const messageMoved = agreed && wire.sm !== undefined ? await linkStoreStep("seat-messages", () => {
    const messageLink = linkedPeer("grant", grant.id);
    return messageLink ? acceptSeatMessages(messageLink, wire.sm as import("./seatMessages").SeatMessagePart, wire.smAuthors) : 0;
  }) : 0;
  let agentAck: string | null | undefined;
  if (agreed && pushAgents !== undefined) {
    if (!acceptAgents(`grant:${grant.id}`, pushAgents, projects)) return malformed("agent-rows");
    agentAck = (pushAgents as { cursor: string }).cursor;
  }
  if (agreed) touchAgents(`grant:${grant.id}`);
  const agents = agreed && agentAfter !== undefined && projects.size ? await agentPart(`grant:${grant.id}`, agentAfter, projects, agentPage as number) : undefined;
  const ownStore = await linkStoreStep("own-store", ownBoardStoreId);
  // Filtering yields: revoke a changed grant or sharing scope before serialization.
  if (!stillGranted()) return changed;
  // M.10: an idle call writes no grant file; a page with rows counts as movement.
  usedGrant(grant, !!messageMoved || served.moved || Boolean((pushAgents as { rows?: unknown[] } | undefined)?.rows?.length) || Boolean(agents && "rows" in agents));
  return { status: 200, agreed, body: { v: 1, ...nameFor(grant, ownLabel, wire.n !== undefined), sm: { v: 1 }, now: Date.now(), store: ownStore, s: localHash, taskWireVersion: TASK_WIRE_VERSION,
    ...(wire.s !== remoteHash ? { need: true } : {}),
    ...(sendLocal ? { shared: local.slice(want, want + 100), index: want, total: local.length } : {}), ...served.parts,
    ...(agents ? { agents } : {}), ...(agentAck !== undefined ? { agentAck } : {}) } };
}
