/**
 * One-click linking on the connecting install (docs/design/linked-installs.md
 * M.14). A proposal asks the accepting install for a request, keeps the secret
 * that alone can collect its code, and waits. Once that install's operator
 * confirms, the code arrives here over the same address and is redeemed at
 * once by the ordinary pairing call; it is never stored, shown or logged.
 */
import fs from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";

import { statePath } from "@/lib/configDir";
import { canonicalProject } from "@/lib/projects/aliases";
import { isStagingMode } from "@/lib/staging";
import { viewerReleaseOwnsTraffic } from "@/lib/viewerReleaseTraffic";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";

import { call, connectPeer, LinkError, peerTarget, syncPeer } from "./client";
import { challengeOf, confirmPath, LINK_REQUEST_PROJECTS, LINK_REQUEST_TTL_MS, matchCode, REQUEST_ID, VERIFIER } from "./handoff";
import { sharedLinkState } from "./runtimeState";
import { ensureSelf, readSelf } from "./self";
import { atomicWrite, isSharedProject, knownProjects, patchShared, previouslyLinked, readPeers, shareable, sharedProjects, validAccess, type LinkAccess, type SharedProject } from "./state";

export type ProposalStatus = "waiting" | "connecting" | "linked" | "refused" | "expired" | "failed" | "cancelled";
export type ProposalSource = { kind: "operator" } | { kind: "seat"; project: string; conversationId: string };
export type LinkProposal = LinkAccess & {
  publicOnly?: boolean; install?: string;
  id: string; url: string; request: string; verifier: string; name?: string; projects: SharedProject[]; source: ProposalSource;
  status: ProposalStatus;
  /** Why it failed, or why the other install cannot hand out a code yet. */
  error?: string;
  /** The link this proposal made. */
  peer?: string;
  /** The seat's decision form, and whether the seat has heard the outcome. */
  reviewId?: string; notified?: boolean;
  created: number; expires: number; updated: number;
};
export type ProposalView = { id: string; url: string; host: string; match: string; status: ProposalStatus; expiresAt: number; projects: string[]; source: "operator" | "seat";
  error?: string; name?: string; peer?: string; reviewId?: string; confirmUrl?: string };

/** What the seat side of a proposal needs; absent for the operator's own. */
export interface ProposalSeatPorts {
  /** Whether the operator answered the form with a refusal. */
  declined(proposal: LinkProposal): boolean;
  /** Whether this install still needs an answer here before it may connect. */
  held(proposal: LinkProposal): boolean;
  /** Closes the form and tells the seat; false while the seat cannot hear it. */
  settled(proposal: LinkProposal): Promise<boolean>;
}
export interface ProposalPorts {
  now(): number;
  call: typeof call;
  connect: typeof connectPeer;
  ownsTraffic(): boolean;
  seat(): Promise<ProposalSeatPorts>;
}
export const proposalPorts: ProposalPorts = {
  now: Date.now, call, connect: connectPeer, ownsTraffic: viewerReleaseOwnsTraffic,
  seat: async () => (await import("./linkProposalSeat")).proposalSeatPorts,
};

const file = () => statePath("links/proposals.json");
/** Ended proposals stay readable this long, and this many are kept at most. */
const KEEP_MS = 24 * 60 * 60_000;
const KEEP = 20;
// Include failures saved by older releases in the same diagnostic boundary.
const PROPOSAL_ERRORS = new Set(["peer-not-ready", "request-lost", "interrupted", "cannot-share", "unreachable", "replaced",
  "declined", "form-refused", "this-install-unset", "owner-required", "not-delegatus", "invalid-address", "http-public",
  "invalid-code", "unauthorized", "already-linked", "grant-cleanup-needed", "code-spent", "version", "peer-open", "rate-limited", "malformed"]);
const safeError = (error: string) => PROPOSAL_ERRORS.has(error) ? error : "not-delegatus";
export const PROPOSAL_POLL_MS = 3_000;
const NOTICE_RETRY_MS = 30_000;
const STATUSES: readonly string[] = ["waiting", "connecting", "linked", "refused", "expired", "failed", "cancelled"];
export const proposalOpen = (row: Pick<LinkProposal, "status">) => row.status === "waiting" || row.status === "connecting";
const owesNotice = (row: LinkProposal, now: number) => !proposalOpen(row) && row.source.kind === "seat" && !row.notified && now - row.updated < KEEP_MS;

function isProposal(value: unknown): value is LinkProposal {
  if (!value || typeof value !== "object") return false;
  const row = value as Partial<LinkProposal>;
  const source = row.source as Partial<{ kind: string; project: string; conversationId: string }> | undefined;
  return validAccess(row) && typeof row.id === "string" && typeof row.url === "string" && typeof row.request === "string" && REQUEST_ID.test(row.request)
    && typeof row.verifier === "string" && VERIFIER.test(row.verifier) && Array.isArray(row.projects) && row.projects.every(isSharedProject)
    && STATUSES.includes(row.status as string) && Number.isSafeInteger(row.created) && Number.isSafeInteger(row.expires) && Number.isSafeInteger(row.updated)
    && !!source && (source.kind === "operator" || (source.kind === "seat" && typeof source.project === "string" && typeof source.conversationId === "string"));
}

export function readProposals(now = Date.now()): LinkProposal[] {
  let parsed: unknown;
  try { parsed = JSON.parse(fs.readFileSync(file(), "utf8")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const fileRows = parsed as { proposals?: unknown; limitedProposals?: unknown } | null;
  const rows = Array.isArray(fileRows?.proposals) ? fileRows.proposals : [];
  if (Array.isArray(fileRows?.limitedProposals)) rows.push(...fileRows.limitedProposals.filter(row => Array.isArray(row?.allowedProjects)));
  return rows.filter(isProposal).filter((row) => proposalOpen(row) || now - row.updated < KEEP_MS)
    .map(row => row.error ? { ...row, error: safeError(row.error) } : row);
}
function writeProposals(rows: LinkProposal[]) {
  const kept = [...rows.filter(row => !proposalOpen(row)).slice(-KEEP), ...rows.filter(proposalOpen)];
  atomicWrite(file(), { v: 1, proposals: kept.filter(row => !row.allowedProjects), limitedProposals: kept.filter(row => row.allowedProjects) });
}

/** Changes one proposal only while it still stands in one of `from`. */
function transition(id: string, from: readonly ProposalStatus[], patch: Partial<LinkProposal>, now: number): LinkProposal | null {
  const rows = readProposals(now);
  const row = rows.find((entry) => entry.id === id);
  if (!row || !from.includes(row.status)) return null;
  Object.assign(row, patch, { updated: now });
  writeProposals(rows);
  return row;
}

export function proposalView(row: LinkProposal): ProposalView {
  const url = new URL(row.url);
  return { id: row.id, url: row.url, host: url.host, match: matchCode(challengeOf(row.verifier)), status: row.status, expiresAt: row.expires,
    projects: row.projects.map((project) => project.name), source: row.source.kind,
    ...(row.error ? { error: row.error } : {}), ...(row.name ? { name: row.name } : {}), ...(row.peer ? { peer: row.peer } : {}),
    ...(row.reviewId ? { reviewId: row.reviewId } : {}),
    ...(row.status === "waiting" ? { confirmUrl: `${row.url}${confirmPath(row.request)}` } : {}) };
}
export const listProposals = (now = Date.now()) => readProposals(now).map(proposalView);

/** Asks the install at `url` for a link request. Nothing is shared and no
    grant exists until its operator confirms there. */
export async function startLinkProposal(input: { url: string; name?: string; projects?: readonly string[]; source: ProposalSource;
  validate?(): void; prepared?: { requestedName: string; verifier: string; publicOnly: boolean; shared: SharedProject[]; known: boolean; legatus: boolean } }, ports: ProposalPorts = proposalPorts): Promise<LinkProposal> {
  if (isStagingMode()) throw new LinkError("staging");
  const target = await peerTarget(input.url.trim().replace(/\/+$/, ""), "board:sync", input.prepared?.publicOnly);
  input.validate?.();
  const url = target.url.origin;
  const names = new Map(knownProjects().map((project) => [project.key, project.name]));
  const projects = [...new Set((input.projects ?? []).map(canonicalProject))].map((key) => {
    if (!shareable(key)) throw new LinkError("cannot-share");
    return { key, name: names.get(key) ?? key };
  });
  if (input.prepared && input.projects?.some(key => canonicalProject(key) !== key)) throw new LinkError("cannot-share");
  if (projects.length > LINK_REQUEST_PROJECTS) throw new LinkError("cannot-share");
  const linked = () => readPeers().peers.some((peer) => peer.url === url && peer.state !== "revoked")
    || readProposals(ports.now()).some(row => row.url === url && row.status === "connecting");
  if (linked()) throw new LinkError("already-linked");
  const self = ensureSelf();
  if (!self) throw new LinkError("this-install-unset");
  const same = (row: LinkProposal) => proposalOpen(row) && row.url === url && ports.now() < row.expires;
  const keys = (rows: SharedProject[]) => rows.map((project) => project.key).sort().join("|");
  const asker = (source: ProposalSource) => source.kind === "seat" ? `seat:${source.project}` : source.kind;
  // Asking again for what is already waiting answers with it.
  const held = readProposals(ports.now()).find(same);
  if (!input.prepared && held && asker(held.source) === asker(input.source) && keys(held.projects) === keys(projects)) return held;
  const verifier = input.prepared?.verifier ?? randomBytes(32).toString("base64url");
  const challenge = challengeOf(verifier);
  const prepared = input.prepared;
  if (prepared && (JSON.stringify(sharedProjects(false)) !== JSON.stringify(prepared.shared) ||
    previouslyLinked(url) !== prepared.known)) throw new LinkError("sharing-changed");
  // Only projects explicitly requested by the old proposal form or reviewed
  // locally may enter the ceiling. No part of the reply can add a key.
  const allowedProjects = [...new Set([...(prepared?.shared ?? []), ...projects].map(p => p.key))].sort();
  const answer = await ports.call(target, "/api/peer/v1/link/request", "POST", { v: 1, install: self.installId, label: self.label, challenge, projects,
    ...(input.prepared ? { requestedName: input.prepared.requestedName, legatus: input.prepared.legatus } : {}) });
  input.validate?.();
  // An install without this route answers a stranger's POST with 401.
  if (answer.status === 401 || answer.status === 404) throw new LinkError("peer-old");
  // 503: the other install is between releases and takes no writes just now.
  if (answer.status === 409 || answer.status === 503) throw new LinkError("peer-not-ready");
  if (answer.status === 429) throw new LinkError("rate-limited");
  const request = answer.body.request;
  if (answer.status !== 200 || typeof request !== "string" || !REQUEST_ID.test(request) || answer.body.match !== matchCode(challenge)) throw new LinkError("not-delegatus");
  const now = ports.now();
  if (linked()) throw new LinkError("already-linked");
  const row: LinkProposal = {
    allowedProjects, legatus: prepared?.legatus, install: self.installId, publicOnly: input.prepared?.publicOnly,
    id: randomUUID(), url, request, verifier, projects, source: input.source, status: "waiting",
    ...(input.name?.trim() ? { name: input.name.trim().slice(0, 100) } : {}), created: now, expires: now + LINK_REQUEST_TTL_MS, updated: now };
  // A newer proposal for the same address replaces the one still waiting.
  const rows = readProposals(now).map((entry) => entry.url === url && entry.status === "waiting" ? { ...entry, status: "cancelled" as const, error: "replaced", updated: now } : entry);
  writeProposals([...rows, row]);
  ensureLinkProposalPoller();
  return row;
}

export function setProposalForm(id: string, reviewId: string, now = Date.now()): LinkProposal | null {
  return transition(id, ["waiting"], { reviewId }, now);
}

/** Withdraws a proposal that has not started connecting. */
export function cancelProposal(id: string, error?: string, now = Date.now()): LinkProposal | null {
  const row = transition(id, ["waiting"], { status: "cancelled", ...(error ? { error } : {}) }, now);
  if (row) ensureLinkProposalPoller();
  return row;
}

/** The peer is visible while the first sync is still in flight. Its removal
 * must also end crash recovery before attempting a remote revocation. */
export function stopLinkRecovery(peer: string) {
  transition(peer, ["connecting"], { status: "cancelled" }, Date.now());
}

const connecting = sharedLinkState("link.connecting", () => new Set<string>());

async function advance(row: LinkProposal, ports: ProposalPorts): Promise<void> {
  const now = ports.now();
  if (row.status === "connecting") {
    if (connecting.has(row.id)) return;
    const peer = readPeers().peers.find((entry) => entry.url === row.url && (!row.allowedProjects || entry.id === row.id) && entry.state !== "revoked");
    if (peer) {
      await finish(row, peer.id, ports);
      return;
    }
    // A restart can lose either reply. Reclaim only this request with its
    // original verifier, leaving other reviews fenced during recovery.
    if (now >= row.expires) {
      transition(row.id, ["connecting"], { status: "expired", error: "interrupted" }, now);
      return;
    }
  }
  const seat = row.source.kind === "seat" ? await ports.seat() : null;
  if (seat?.declined(row)) { transition(row.id, [row.status], { status: "cancelled", error: "declined" }, ports.now()); return; }
  if (ports.now() >= row.expires) { transition(row.id, [row.status], { status: "expired", error: undefined }, ports.now()); return; }
  // Nothing is collected before both sides agreed, so no code waits unused.
  if (seat?.held(row)) return;
  let answer: Awaited<ReturnType<typeof call>>;
  try {
    const target = await peerTarget(row.url, "board:sync", row.publicOnly);
    if (ports.now() >= row.expires || seat?.held(row) || seat?.declined(row)
      || !readProposals(ports.now()).some(current => current.id === row.id && current.status === row.status)) return;
    if (row.install && readSelf()?.installId !== row.install) {
      transition(row.id, [row.status], { status: "failed", error: "this-install-unset" }, ports.now());
      return;
    }
    answer = await ports.call(target, "/api/peer/v1/link/claim", "POST", { v: 1, request: row.request, verifier: row.verifier, resume: true }, {}, undefined, 30_000);
  } catch { return; /* The next poll asks again until the request expires. */ }
  if (answer.status === 410) { transition(row.id, [row.status], { status: "expired", error: undefined }, ports.now()); return; }
  if (answer.status === 401) { transition(row.id, [row.status], { status: "failed", error: "request-lost" }, ports.now()); return; }
  if (answer.status !== 200) return;
  if (answer.body.state === "refused") { transition(row.id, [row.status], { status: "refused", error: undefined }, ports.now()); return; }
  if (answer.body.state === "blocked") { if (row.error !== "peer-not-ready") transition(row.id, [row.status], { error: "peer-not-ready" }, ports.now()); return; }
  const code = answer.body.code;
  if (answer.body.state !== "approved" || typeof code !== "string") return;
  if (ports.now() >= row.expires) { transition(row.id, [row.status], { status: "expired" }, ports.now()); return; }
  // The answer here is read again: it may have changed while the claim travelled.
  if (seat && (seat.declined(row) || seat.held(row))) { cancelProposal(row.id, "declined", ports.now()); return; }
  // The operator may have withdrawn it while the answer travelled.
  if (connecting.has(row.id) || !ports.ownsTraffic()) return;
  if (!transition(row.id, [row.status], { status: "connecting", error: undefined }, ports.now())) return;
  connecting.add(row.id);
  try {
    // The link stands once the code is redeemed; a first sync that fails says so on the link.
    const peer = await ports.connect({ url: row.url, code, ...(row.name ? { name: row.name } : {}) }, {
      proposalId: row.allowedProjects ? row.id : undefined, allowedProjects: row.allowedProjects, legatus: row.legatus,
      keepFailedSync: true, publicOnly: row.publicOnly, install: row.install, resume: row.verifier, authorized: ports.ownsTraffic,
    });
    await finish(row, peer.id, ports);
  } catch (error) {
    const reason = error instanceof LinkError ? safeError(error.code) : "unreachable";
    if (reason !== "unreachable") transition(row.id, ["connecting"], { status: "failed", error: reason }, ports.now());
  } finally { connecting.delete(row.id); }
}

async function finish(row: LinkProposal, peer: string, ports: ProposalPorts) {
  let unshared = false;
  for (const project of row.projects) {
    try { patchShared({ project: project.key, enabled: true }); }
    catch { unshared = true; }
  }
  if (row.projects.length) await syncPeer(peer).catch(() => {});
  transition(row.id, ["connecting"], { status: "linked", peer, error: unshared ? "cannot-share" : undefined }, ports.now());
}

let polling: Promise<boolean> | null = null;
/** One pass over every proposal; answers whether another pass is owed. */
export function pollLinkProposals(ports: ProposalPorts = proposalPorts): Promise<boolean> {
  return polling ??= withViewerOperation("links.proposals", async () => {
    const owed = () => readProposals(ports.now()).some((row) => proposalOpen(row) || owesNotice(row, ports.now()));
    // A release without the traffic collects nothing. It looks again later,
    // because a cutover can read as unowned for a moment.
    if (!ports.ownsTraffic()) return owed();
    for (const row of readProposals(ports.now()).filter(proposalOpen)) await advance(row, ports);
    for (const row of readProposals(ports.now()).filter((entry) => owesNotice(entry, ports.now()))) {
      if (await (await ports.seat()).settled(row)) transition(row.id, [row.status], { notified: true }, ports.now());
    }
    return owed();
  }).finally(() => { polling = null; });
}

// Next compiles instrumentation and routes apart; they share one timer.
const TIMER = Symbol.for("delegatus.link-proposals");
type Controller = { timer?: ReturnType<typeof setTimeout>; due?: number };
const host = globalThis as typeof globalThis & { [TIMER]?: Controller };

export function ensureLinkProposalPoller(delay = PROPOSAL_POLL_MS): void {
  const controller = host[TIMER] ??= {};
  const due = Date.now() + delay;
  // A sooner pass replaces a later one: a new proposal never waits out a notice retry.
  if (controller.timer) {
    if ((controller.due ?? 0) <= due) return;
    clearTimeout(controller.timer);
  }
  controller.due = due;
  controller.timer = setTimeout(() => {
    controller.timer = undefined;
    // A confirmation is followed closely; a seat that cannot yet hear the outcome is tried far less often.
    void pollLinkProposals().then((again) => { if (again) ensureLinkProposalPoller(viewerReleaseOwnsTraffic() && readProposals().some(proposalOpen) ? PROPOSAL_POLL_MS : NOTICE_RETRY_MS); }).catch((error) => {
      console.error("[linked installs] proposal poll failed", error instanceof Error ? error.name : "unknown");
      ensureLinkProposalPoller(NOTICE_RETRY_MS);
    });
  }, delay);
  controller.timer.unref?.();
}
/** At startup: a proposal that waited across a restart is picked up again. */
export function startLinkProposalPoller(): void {
  try { if (readProposals().some((row) => proposalOpen(row) || owesNotice(row, Date.now()))) ensureLinkProposalPoller(); }
  catch { console.error("[linked installs] saved proposals could not be read"); }
}
export function stopLinkProposalPoller(): void {
  const controller = host[TIMER];
  if (controller?.timer) clearTimeout(controller.timer);
  if (controller) controller.timer = undefined;
}
