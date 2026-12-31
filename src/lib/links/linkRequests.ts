/**
 * One-click linking on the accepting install (docs/design/linked-installs.md
 * M.14). A connecting install asks, this install's operator confirms on the
 * page the request names, and the connecting install then collects a pairing
 * code with the secret only it holds. The code is minted at that moment by
 * `mintCode`, so every check a hand-copied code passes applies again; nobody
 * reads, copies or types it.
 *
 * Anyone who can reach the address can file a request, as anyone can try a
 * code. So requests are few, short-lived and never listed: the confirm page
 * shows the one its own address names, with the match code both sides derive.
 */
import fs from "node:fs";
import { randomBytes } from "node:crypto";

import { statePath } from "@/lib/configDir";
import { isStagingMode } from "@/lib/staging";

import { CHALLENGE, challengeOf, LINK_REQUEST_PROJECTS, LINK_REQUEST_TTL_MS, matchCode, peerLabel, REQUEST_ID, VERIFIER } from "./handoff";
import { cancelCode, mintCode, resumeCode, standingRefusal, type MintRefusal } from "./protocol";
import { checkAddress, checkSavedAddress, ensureSelf, readSelf } from "./self";
import { readGrants, atomicWrite, isSharedProject, safeEqual, shareable, sharedProjects, knownProjects, sha, validAccess, type LinkAccess, type SharedProject } from "./state";

/** Requests awaiting an answer or their code, at once. */
const OPEN_LIMIT = 5;
/** Requests accepted within one request lifetime. */
const CREATE_LIMIT = 10;
/** Wrong secrets before a request is refused for good. */
const FAILURE_LIMIT = 5;
/** A claim that never finished minting, as after a restart, can be made again. */
const CLAIM_STALE_MS = 60_000;

type Status = "pending" | "approved" | "claiming" | "claimed" | "refused";
export type IncomingRequest = LinkAccess & { requestedName?: string; origin?: string; id: string; challenge: string; install: string; label: string; projects: SharedProject[]; share: string[];
  status: Status; failures: number; created: number; expires: number; claiming?: number };

const file = () => statePath("links/requests.json");
const INSTALL = /^[0-9a-f-]{36}$/;
const STATUSES: readonly string[] = ["pending", "approved", "claiming", "claimed", "refused"];

function isRequest(value: unknown): value is IncomingRequest {
  if (!value || typeof value !== "object") return false;
  const row = value as Partial<IncomingRequest>;
  if (row.origin !== undefined) {
    try { if (typeof row.origin !== "string" || !row.origin.startsWith("https://") || new URL(row.origin).origin !== row.origin) return false; }
    catch { return false; }
  }
  if (row.requestedName !== undefined && (typeof row.requestedName !== "string" || !row.requestedName || peerLabel(row.requestedName) !== row.requestedName)) return false;
  return validAccess(row) && typeof row.id === "string" && REQUEST_ID.test(row.id) && typeof row.challenge === "string" && CHALLENGE.test(row.challenge)
    && typeof row.install === "string" && INSTALL.test(row.install) && typeof row.label === "string"
    && Array.isArray(row.projects) && row.projects.every(isSharedProject) && Array.isArray(row.share) && row.share.every((key) => typeof key === "string")
    && STATUSES.includes(row.status as string) && Number.isSafeInteger(row.failures) && Number.isSafeInteger(row.created) && Number.isSafeInteger(row.expires);
}

/** Rows kept long enough to count against the creation limit, then dropped. */
function readRequests(now: number): IncomingRequest[] {
  let parsed: unknown;
  try { parsed = JSON.parse(fs.readFileSync(file(), "utf8")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const fileRows = parsed as { requests?: unknown; limitedRequests?: unknown } | null;
  const rows = Array.isArray(fileRows?.requests) ? fileRows.requests : [];
  if (Array.isArray(fileRows?.limitedRequests)) rows.push(...fileRows.limitedRequests.filter(row => Array.isArray(row?.allowedProjects)));
  return rows.filter(isRequest).filter((row) => now < row.expires + LINK_REQUEST_TTL_MS);
}
const writeRequests = (requests: IncomingRequest[]) => atomicWrite(file(), { v: 1,
  requests: requests.filter(row => !row.allowedProjects), limitedRequests: requests.filter(row => row.allowedProjects) });
const open = (row: IncomingRequest, now: number) => now < row.expires && row.status !== "claimed" && row.status !== "refused";

type Answer = { status: number; body: Record<string, unknown> };
const answer = (status: number, body: Record<string, unknown>): Answer => ({ status, body });
const unauthorized = () => answer(401, { error: "unauthorized" });

/** `POST /api/peer/v1/link/request`: unauthenticated, so a refusal says only
    that this install is not ready; its own address check says why. */
export function createLinkRequest(value: unknown, now = Date.now(), admitted?: string): Answer {
  const input = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  const projects = input?.projects ?? [];
  if (!input || input.v !== 1 || typeof input.install !== "string" || !INSTALL.test(input.install)
    || (input.legatus !== undefined && typeof input.legatus !== "boolean")
    || typeof input.label !== "string" || input.label.length > 400 || !peerLabel(input.label)
    || (input.requestedName !== undefined && (typeof input.requestedName !== "string" || input.requestedName.length > 100 || !peerLabel(input.requestedName)))
    || typeof input.challenge !== "string" || !CHALLENGE.test(input.challenge)
    || !Array.isArray(projects) || projects.length > LINK_REQUEST_PROJECTS || !projects.every(isSharedProject)) {
    return answer(400, { error: "malformed" });
  }
  const origin = !readSelf()?.publicUrl ? admitted : undefined;
  if (isStagingMode() || standingRefusal(origin)) return answer(409, { error: "not-ready" });
  const self = ensureSelf();
  if (!self) return answer(409, { error: "not-ready" });
  const challenge = input.challenge;
  const requestedName = typeof input.requestedName === "string" ? peerLabel(input.requestedName) : undefined;
  const rows = readRequests(now);
  const held = rows.find((row) => row.challenge === challenge);
  if (held && (!open(held, now) || held.origin !== origin || held.legatus !== input.legatus || held.requestedName !== requestedName || held.install !== input.install || held.label !== peerLabel(input.label))) return answer(409, { error: "not-ready" });
  const row = held ?? {
    origin, requestedName, legatus: input.legatus, allowedProjects: [],
    id: randomBytes(16).toString("hex"), challenge, install: input.install, label: peerLabel(input.label),
    projects: (projects as SharedProject[]).map(({ key, name }) => ({ key, name })), share: [],
    status: "pending" as const, failures: 0, created: now, expires: now + LINK_REQUEST_TTL_MS,
  };
  if (!held) {
    if (input.install === self.installId) return answer(409, { error: "not-ready" });
    if (rows.filter((entry) => now - entry.created < LINK_REQUEST_TTL_MS).length >= CREATE_LIMIT
      || rows.filter((entry) => open(entry, now)).length >= OPEN_LIMIT) return answer(429, { error: "rate-limited" });
    writeRequests([...rows, row]);
  }
  return answer(200, { v: 1, request: row.id, expiresAt: row.expires, match: matchCode(challenge) });
}

export type LinkRequestState = "pending" | "approved" | "linked" | "refused" | "expired";
export type LinkRequestView = {
  visible: string[]; review: string; legatus: boolean;
  requestedName?: string;
  id: string; state: LinkRequestState; peer: string; peerId: string; match: string; expiresAt: number;
  here: { label: string; url: string | null };
  /** What the request proposes to share; `here` says this machine has it. */
  projects: { key: string; name: string; here: boolean; shared: boolean }[];
  /** Why this install cannot hand out a code as things stand. */
  refusal: MintRefusal | "staging" | null;
};

function stateOf(row: IncomingRequest, now: number): LinkRequestState {
  if (row.status === "refused") return "refused";
  if (row.status === "claimed") {
    const { codes, grants } = readGrants();
    const code = codes.find(entry => entry.request === row.id && entry.redeemed);
    if (code) return grants.some(grant => grant.id === code.redeemed) ? "linked" : "refused";
  }
  if (now >= row.expires) return "expired";
  return row.status === "pending" ? "pending" : "approved";
}

function view(row: IncomingRequest, now: number, local = sharedProjects(false)): LinkRequestView {
  const self = readSelf();
  const shared = new Set(local.map((project) => project.key));
  const known = new Map(knownProjects().map((project) => [project.key, project.name]));
  const projects = row.projects.map(project => ({ key: project.key, name: known.get(project.key) ?? project.name,
    here: known.has(project.key), shared: shared.has(project.key) }));
  const review = sha(JSON.stringify([row.id, self?.installId, self?.label, local, projects, row.legatus]));
  return { visible: local.map(p => p.name), review, legatus: row.legatus === true, id: row.id, state: stateOf(row, now), peer: row.label, peerId: row.install.slice(0, 8), match: matchCode(row.challenge), expiresAt: row.expires,
    requestedName: row.requestedName,
    here: { label: peerLabel(self?.label ?? ""), url: row.origin ?? self?.publicUrl ?? null },
    projects,
    refusal: isStagingMode() ? "staging" : standingRefusal(row.origin) };
}

/** The confirm page's read: only the request its address names. */
export function readLinkRequest(id: string, now = Date.now(), origin?: string): LinkRequestView | null {
  const row = REQUEST_ID.test(id) ? readRequests(now).find((entry) => entry.id === id) : undefined;
  return row && (!row.origin || row.origin === origin) ? view(row, now) : null;
}

export type Decision = { ok: true; view: LinkRequestView } | { ok: false; status: number; error: string };

/** The operator's one confirmation, or refusal. Confirming runs a fresh address
    check first, so an unsafe entry is refused before anything is promised. */
export async function decideLinkRequest(id: string, decision: "link" | "refuse", share: readonly string[], clock: () => number = Date.now, origin?: string, authorized = () => true, review?: unknown): Promise<Decision> {
  const refused = (status: number, error: string): Decision => ({ ok: false, status, error });
  const find = () => {
    const rows = readRequests(clock());
    return { rows, row: rows.find((entry) => entry.id === id) };
  };
  const answerable = (row: IncomingRequest | undefined): Decision | null => {
    if (!row || (row.origin && row.origin !== origin)) return refused(404, "not-found");
    if (clock() >= row.expires) return refused(410, "expired");
    // A confirmation can still be withdrawn until the code has left.
    return row.status === "pending" || (decision === "refuse" && (row.status === "approved" || row.status === "claiming")) ? null : refused(409, "already-decided");
  };
  const initial = find().row;
  const before = answerable(initial);
  if (before) return before;
  if (decision === "link") {
    const site = initial?.origin;
    const self = readSelf();
    const check = site ? await checkAddress(new URL(site)) : await checkSavedAddress();
    if (!authorized()) return refused(403, "owner-required");
    if (isStagingMode() || !self || self.saveRevision !== readSelf()?.saveRevision) return refused(409, "invalid-address");
    // `mintCode` rules again at collection; this refuses early and says why.
    const unsafe = standingRefusal(site) ?? (check.code !== "ok" && (site || check.code !== "unverified") ? check.code : null);
    if (unsafe) return refused(409, unsafe);
  }
  // The check yielded: the request is judged again as it stands now.
  const { rows, row } = find();
  const after = answerable(row);
  if (after) return after;
  if (decision === "refuse") row!.status = "refused";
  else {
    const local = sharedProjects(false);
    const current = view(row!, clock(), local);
    if (review !== current.review) return refused(409, "sharing-changed");
    const proposed = new Set(current.projects.filter(project => project.here && !project.shared).map(project => project.key));
    row!.share = [...new Set(share)].filter((key) => proposed.has(key) && shareable(key));
    row!.allowedProjects = [...new Set([...local.map(p => p.key), ...row!.share])].sort();
    row!.status = "approved";
  }
  writeRequests(rows);
  return { ok: true, view: view(row!, clock()) };
}

/** `POST /api/peer/v1/link/claim`: the connecting install collects its code. */
export async function claimLinkRequest(value: unknown, clock: () => number = Date.now, origin?: string): Promise<Answer> {
  const input = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  if (!input || input.v !== 1 || typeof input.request !== "string" || !REQUEST_ID.test(input.request)
    || typeof input.verifier !== "string" || !VERIFIER.test(input.verifier)) return unauthorized();
  const now = clock();
  const rows = readRequests(now);
  const row = rows.find((entry) => entry.id === input.request);
  const matches = safeEqual(row?.challenge ?? challengeOf("unknown"), challengeOf(input.verifier));
  if (!row || (row.origin && row.origin !== origin)) return unauthorized();
  if (!matches) {
    // Only an open request counts its wrong secrets; a closed one is written no more.
    if (open(row, now)) {
      if (++row.failures >= FAILURE_LIMIT) row.status = "refused";
      writeRequests(rows);
    }
    return unauthorized();
  }
  if (row.status === "refused") return answer(200, { state: "refused" });
  if (row.status === "claimed") {
    if (input.resume === true && now < row.expires && !isStagingMode() && !standingRefusal(row.origin)) {
      const resumed = resumeCode(row.id);
      if (resumed) return answer(200, { state: "approved", ...resumed });
    }
    return answer(410, { error: "spent" });
  }
  if (now >= row.expires) return answer(410, { error: "expired" });
  if (row.status === "pending" || (row.status === "claiming" && now - (row.claiming ?? 0) < CLAIM_STALE_MS)) return answer(200, { state: "pending" });
  if (isStagingMode()) return answer(200, { state: "blocked" });
  row.status = "claiming";
  row.claiming = now;
  writeRequests(rows);
  let minted: Awaited<ReturnType<typeof mintCode>>;
  try { minted = await mintCode({ allowedProjects: row.allowedProjects, legatus: row.legatus, install: row.install, share: row.share, origin: row.origin, request: row.id, challenge: row.challenge, until: row.expires }); }
  catch (error) { settle(row.id, now, "approved", clock()); throw error; }
  if (!minted.code) {
    settle(row.id, now, "approved", clock());
    return answer(200, { state: "blocked" });
  }
  // A refusal made while the code was minted wins; the code is withdrawn.
  if (!settle(row.id, now, "claimed", clock())) {
    cancelCode(minted.code.slice(0, 6));
    return answer(200, { state: "refused" });
  }
  return answer(200, { state: "approved", code: minted.code, expiresAt: minted.expiresAt });
}

/** Ends the claim that started at `claim`, unless the request moved meanwhile. */
function settle(id: string, claim: number, status: Status, now: number): boolean {
  const rows = readRequests(now);
  const row = rows.find((entry) => entry.id === id);
  if (!row || row.status !== "claiming" || row.claiming !== claim) return false;
  if (status === "claimed" && (now >= row.expires || isStagingMode() || standingRefusal(row.origin))) {
    row.status = "refused";
    writeRequests(rows);
    return false;
  }
  row.status = status;
  delete row.claiming;
  writeRequests(rows);
  return true;
}
