import { validTelegramPublicationPart } from "./telegramPublication";
import { sharedLinkState } from "./runtimeState";
import { randomBytes, randomUUID } from "node:crypto";

import { installationKey } from "@/lib/agent/operatorSession";
import { challengeOf, VERIFIER } from "./handoff";
import { tokensMatch } from "@/lib/authToken";
import { currentSelf, readSelf, checkAddress, checkSavedAddress, markOpenToInternet, type CheckCode } from "@/lib/links/self";
import { publicEntry } from "@/lib/links/publicEntry";
import { forgetGrantCount, grantView, isSharedProject, patchShared, projectsFor, readGrants, readPeers, safeEqual, sha, usedGrant, writeGrants, writePeers, type Grant, type LinkAccess, type Link, type PairCode, type SharedProject } from "./state";
export { remoteProjects, updateRemoteProjects } from "./boardLinks";
import { dropRemoteProjects, rememberRevokedSeatLink, ownBoardStoreId, remoteProjects, remoteStore, updateRemoteProjects } from "./boardLinks";
import { serveTasks } from "./taskServe";
import { BOARD_SYNC_VERSION, TASK_WIRE_VERSION, supportsLinkedLegatus } from "./taskWire";
import { acceptAgents, agentPart, decodeCursor, dropAgents, touchAgents } from "./agentFeed";
import { acceptSeatMessages, validSeatMessagePart } from "./seatMessages";
import { recordSeatMessages } from "./boardLinks";
import { linkedPeer } from "./linked";
import { linkStoreStep } from "./syncFailure";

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
export function standingRefusal(origin?: string): MintRefusal | null {
  const state = currentSelf();
  if (!process.env.LLV_TOKEN) return "needs-access-key";
  if (origin !== undefined) {
    if (!origin.startsWith("https://") || (state.self?.publicUrl && state.self.publicUrl !== origin)) return "invalid-address";
    if (!state.entry.publishable) return "needs-remote-entry";
  } else if (!state.self?.publicUrl) return "invalid-address";
  return state.state === "needs-remote-entry" || state.state === "http-public" || state.state === "open-to-internet" ? state.state : null;
}

/** `binding` ties a code to the one install that asked for it, with the
    projects its confirmation shares once that install redeems it. */
export async function mintCode(binding?: LinkAccess & { install: string; share: string[]; origin?: string; request: string; challenge: string; until: number }, authorized = () => true): Promise<{ code?: string; expiresAt?: number; error?: MintRefusal }> {
  const origin = binding?.origin;
  const refused = standingRefusal(origin);
  if (refused) return { error: refused };
  const self = readSelf();
  const check = origin ? await checkAddress(new URL(origin)) : await checkSavedAddress();
  if (!authorized()) return { error: "invalid-address" };
  const changed = standingRefusal(origin);
  if (changed) return { error: changed };
  if (!self || readSelf()?.saveRevision !== self.saveRevision) return { error: "invalid-address" };
  if (check.code !== "ok" && (origin || !pairable(check.code))) return { error: check.code };
  const file = readGrants();
  file.codes = file.codes.filter((entry) => entry.expires > Date.now() - 86_400_000);
  for (const entry of file.codes) {
    const replaces = binding ? entry.request === binding.request : !entry.install;
    if (replaces && !entry.used && entry.expires > Date.now()) entry.used = true;
  }
  let id: string;
  do { id = encode(randomBytes(6), 6); } while (file.codes.some((entry) => entry.id === id));
  const tail = binding ? handoffTail(binding.request, id) : encode(randomBytes(10), 10);
  const code = `${id}-${tail.slice(0, 5)}-${tail.slice(5)}`;
  const expiresAt = Math.min(Date.now() + 600_000, binding?.until ?? Infinity);
  file.codes.push({ id, hash: sha(tail), expires: expiresAt, attempts: 20, failures: [], scopes: ["board:sync"], used: false,
    ...(binding && { allowedProjects: binding.allowedProjects, legatus: binding.legatus, install: binding.install, share: binding.share, origin, request: binding.request, challenge: binding.challenge }) });
  writeGrants(file);
  return { code, expiresAt };
}

// Keep digests only. An authenticated retry can reconstruct the same answer
// until the request expires. Neither a spent code nor a grant id suffices.
const handoffTail = (request: string, id: string) => encode(installationKey(`handoff/code/${request}/${id}`), 10);
const handoffToken = (id: string) => installationKey(`handoff/grant/${id}`).toString("base64url");

export function resumeCode(request: string) {
  const file = readGrants();
  const entry = file.codes.find(code => code.request === request && code.expires > Date.now() &&
    (!code.used || (code.redeemed && file.grants.some(grant => grant.id === code.redeemed))));
  if (!entry) return null;
  const tail = handoffTail(request, entry.id);
  if (!safeEqual(entry.hash, sha(tail))) return null;
  return { code: `${entry.id}-${tail.slice(0, 5)}-${tail.slice(5)}`, expiresAt: entry.expires };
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

async function safeEntry(origin: string): Promise<boolean> {
  const self = readSelf();
  if (!self || standingRefusal(origin)) return false;
  const check = await checkAddress(new URL(origin));
  const live = readSelf();
  return check.code === "ok" && !standingRefusal(origin) && live?.installId === self.installId && live.saveRevision === self.saveRevision;
}

export async function pairIncoming(value: unknown, origin?: string): Promise<{ status: number; body: object }> {
  // Probe only after validating the secret. Redemption rereads the file
  // after the network wait so a cancellation or a concurrent spend wins.
  const input = value as { code?: unknown } | null;
  if (typeof input?.code === "string") {
    const raw = normalizeCode(input.code);
    const entry = validCode(raw) && readGrants().codes.find(item => item.id === codeId(raw));
    if (entry && entry.origin && entry.origin === origin && safeEqual(entry.hash, sha(codeSecret(raw))) &&
      !await safeEntry(entry.origin)) return { status: 401, body: { error: "unauthorized" } };
  }
  return redeem(value, origin);
}

function redeem(value: unknown, origin?: string): { status: number; body: object } {
  if (!value || typeof value !== "object") return { status: 401, body: { error: "unauthorized" } };
  const input = value as Record<string, unknown>;
  const raw = typeof input.code === "string" ? normalizeCode(input.code) : "";
  if (!validCode(raw)) return { status: 401, body: { error: "unauthorized" } };
  const file = readGrants();
  const code = file.codes.find((item) => item.id === codeId(raw));
  // Keep the hash work identical for an unknown id.
  const matches = safeEqual(code?.hash ?? sha("dummy-code"), sha(codeSecret(raw)));
  if (!code || (code.origin !== undefined && code.origin !== origin)) return { status: 401, body: { error: "unauthorized" } };
  const recovered = code.redeemed && code.challenge && matches && code.expires > Date.now() &&
    typeof input.resume === "string" && VERIFIER.test(input.resume) && safeEqual(code.challenge, challengeOf(input.resume))
    ? file.grants.find(grant => grant.id === code.redeemed && grant.install === input.install) : undefined;
  if (matches && !recovered && (code.used || code.expires <= Date.now())) return { status: 410, body: { error: "code-spent" } };
  if (!recovered && (code.used || code.expires <= Date.now())) return { status: 401, body: { error: "unauthorized" } };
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
  if (code.origin ? standingRefusal(origin) : !process.env.LLV_TOKEN || !pairable(currentSelf().state)) return { status: 401, body: { error: "unauthorized" } };
  const self = readSelf();
  if (!self) return { status: 401, body: { error: "unauthorized" } };
  const storeId = ownBoardStoreId();
  if (!recovered && code.install && file.grants.some(grant => grant.install === code.install)) {
    return { status: 409, body: { error: "already-linked" } };
  }
  const id = recovered?.id ?? randomUUID();
  const token = code.request ? handoffToken(id) : randomBytes(32).toString("base64url");
  if (recovered && !safeEqual(recovered.hash, sha(token))) return { status: 401, body: { error: "unauthorized" } };
  const grant: Grant = recovered ?? { allowedProjects: code.allowedProjects, legatus: code.legatus,
    legatusRevision: code.legatus ? 1 : undefined, origin: code.origin, pendingUntil: code.request ? code.expires : undefined, id, hash: sha(token), install: input.install, label: input.label.slice(0, 100), scopes: code.scopes,
    created: Date.now(), lastUsed: null, requests: 0, movedAt: null, flushedAt: null };
  if (!recovered) {
    code.used = true;
    if (code.request) code.redeemed = grant.id;
    file.grants.push(grant);
    writeGrants(file);
  }
  // What the confirmation said it would share, now that the install it named holds the grant.
  for (const project of recovered ? [] : code.share ?? []) {
    try { patchShared({ project, enabled: true }); }
    catch { console.warn("[linked boards] a confirmed project can no longer be shared from here"); }
  }
  return { status: 200, body: { grant: { id: grant.id, token, scopes: grant.scopes }, install: { id: self.installId, label: self.label }, storeId, feeds: ["boards"] } };
}

/** Check the live unsaved entry on each authenticated HTTP operation.
 * Within that operation recheck revocation after each subsequent wait. */
export async function authorizePeer(header: string | null, origin: string, scope?: "board:sync"): Promise<Grant | null> {
  const grant = currentGrant(header, scope);
  if (!grant?.origin) return grant;
  if (grant.origin !== origin || !await safeEntry(origin)) return null;
  const current = currentGrant(header, scope);
  return current?.origin === origin ? current : null;
}

export function currentGrant(header: string | null, scope?: "board:sync"): Grant | null {
  const state = currentSelf().state;
  if (!process.env.LLV_TOKEN || state === "needs-remote-entry" || state === "open-to-internet" || state === "http-public") return null;
  const match = header?.match(/^([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/);
  const file = readGrants();
  const grant = match ? file.grants.find((entry) => entry.id === match[1]) : undefined;
  const equal = safeEqual(grant?.hash ?? sha("dummy-token"), sha(match?.[2] ?? ""));
  return equal && grant && (grant.origin === undefined || !standingRefusal(grant.origin)) && (!scope || grant.scopes.includes(scope)) ? grant : null;
}

export function revokeGrant(id: string): boolean {
  const file = readGrants();
  const removed = file.grants.find(grant => grant.id === id);
  const before = file.grants.length;
  file.grants = file.grants.filter((grant) => grant.id !== id);
  if (file.grants.length === before) return false;
  writeGrants(file);
  rememberRevokedSeatLink("grant", id, removed!.install, removed!.label);
  dropRemoteProjects(id);
  dropAgents(`grant:${id}`);
  forgetGrantCount(id);
  grantSync.delete(id);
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
  if (grant.pendingUntil !== undefined || (grant.syncError ?? null) !== error || (grant.syncDetail ?? null) !== detail || (!error && grant.lastCall == null)) {
    const file = readGrants();
    const current = file.grants.find((row) => row.id === id);
    if (!current) return;
    // A board call follows durable storage of the peer on the caller.
    // Even a failed first exchange proves that the grant reached it.
    delete current.pendingUntil;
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
export function removePeer(id: string): Link | undefined {
  const file = readPeers();
  const peer = file.peers.find((row) => row.id === id);
  if (peer) {
    file.previousOrigins = [...new Set([...(file.previousOrigins ?? []), sha(peer.url)])];
    file.peers = file.peers.filter(row => row.id !== id);
    writePeers(file);
    rememberRevokedSeatLink("peer", id, peer.install, peer.label);
    dropRemoteProjects(id);
    dropAgents(`peer:${id}`);
    peerCalls.delete(id);
  }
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
  const active = () => readGrants().grants.some(row => row.id === grant.id && row.hash === grant.hash &&
    row.install === grant.install && row.scopes.includes("board:sync") &&
    JSON.stringify(row.allowedProjects) === JSON.stringify(grant.allowedProjects));
  const heldStore = remoteStore(grant.id);
  if (heldStore && heldStore !== store) await linkStoreStep("remote-store", () => active() && updateRemoteProjects(grant.id, remoteProjects(grant.id), store));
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
      await linkStoreStep("remote-projects", () => active() && updateRemoteProjects(grant.id, rows, store));
      partialShared.delete(grant.id);
    }
  }
  if (!active()) return changed;
  const local = projectsFor(grant);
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
  const stillGranted = () => active()
    && sharedDigest(projectsFor(grant)) === localHash && sharedDigest(remoteProjects(grant.id)) === remoteHash;
  if (!stillGranted()) return changed;
  const projects = linkedPeer("grant", grant.id)?.projects ?? new Set<string>();
  const legatus = supportsLinkedLegatus(wire.taskWireVersion);
  await linkStoreStep("seat-capability", () => active() && recordSeatMessages(`grant:${grant.id}`, wire.sm !== undefined, legatus, wire.lg, wire.lgAck));
  const messageMoved = agreed && wire.sm !== undefined ? await linkStoreStep("seat-messages", () => {
    if (!stillGranted()) return 0;
    const messageLink = linkedPeer("grant", grant.id);
    return messageLink ? acceptSeatMessages(messageLink, wire.sm as import("./seatMessages").SeatMessagePart, wire.smAuthors, legatus, wire.smTo) : 0;
  }) : 0;
  if (!stillGranted()) return changed;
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
  return { status: 200, agreed, body: { v: 1, sm: { v: 1 }, now: Date.now(), store: ownStore, s: localHash, taskWireVersion: legatus ? BOARD_SYNC_VERSION : TASK_WIRE_VERSION,
    ...(wire.s !== remoteHash ? { need: true } : {}),
    ...(sendLocal ? { shared: local.slice(want, want + 100), index: want, total: local.length } : {}), ...served.parts,
    ...(agents ? { agents } : {}), ...(agentAck !== undefined ? { agentAck } : {}) } };
}
