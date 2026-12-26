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

import { CHALLENGE, challengeOf, LINK_REQUEST_PROJECTS, LINK_REQUEST_TTL_MS, machineName, matchCode, REQUEST_ID, VERIFIER } from "./handoff";
import { labelHolder } from "./labels";
import { cancelCode, mintCode, standingRefusal, type MintRefusal } from "./protocol";
import { checkSavedAddress, readSelf } from "./self";
import { atomicWrite, isSharedProject, safeEqual, shareable, sharedProjects, knownProjects, type SharedProject } from "./state";

/** Requests awaiting an answer or their code, at once. */
const OPEN_LIMIT = 5;
/** Requests accepted within one request lifetime. */
const CREATE_LIMIT = 10;
/** Wrong secrets before a request is refused for good. */
const FAILURE_LIMIT = 5;
/** A claim that never finished minting, as after a restart, can be made again. */
const CLAIM_STALE_MS = 60_000;

type Status = "pending" | "approved" | "claiming" | "claimed" | "refused";
export type IncomingRequest = { id: string; challenge: string; install: string; label: string; projects: SharedProject[]; share: string[];
  status: Status; failures: number; created: number; expires: number; claiming?: number };

const file = () => statePath("links/requests.json");
const INSTALL = /^[0-9a-f-]{36}$/;
const STATUSES: readonly string[] = ["pending", "approved", "claiming", "claimed", "refused"];

function isRequest(value: unknown): value is IncomingRequest {
  if (!value || typeof value !== "object") return false;
  const row = value as Partial<IncomingRequest>;
  return typeof row.id === "string" && REQUEST_ID.test(row.id) && typeof row.challenge === "string" && CHALLENGE.test(row.challenge)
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
  const rows = (parsed as { requests?: unknown } | null)?.requests;
  return (Array.isArray(rows) ? rows : []).filter(isRequest).filter((row) => now < row.expires + LINK_REQUEST_TTL_MS);
}
const writeRequests = (requests: IncomingRequest[]) => atomicWrite(file(), { v: 1, requests });
const open = (row: IncomingRequest, now: number) => now < row.expires && row.status !== "claimed" && row.status !== "refused";

type Answer = { status: number; body: Record<string, unknown> };
const answer = (status: number, body: Record<string, unknown>): Answer => ({ status, body });
const unauthorized = () => answer(401, { error: "unauthorized" });

/** `POST /api/peer/v1/link/request`: unauthenticated, so a refusal says only
    that this install is not ready; its own address check says why. */
export function createLinkRequest(value: unknown, now = Date.now()): Answer {
  const input = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  const projects = input?.projects ?? [];
  if (!input || input.v !== 1 || typeof input.install !== "string" || !INSTALL.test(input.install)
    || typeof input.label !== "string" || input.label.length > 400 || !machineName(input.label, input.install)
    || typeof input.challenge !== "string" || !CHALLENGE.test(input.challenge)
    || !Array.isArray(projects) || projects.length > LINK_REQUEST_PROJECTS || !projects.every(isSharedProject)) {
    return answer(400, { error: "malformed" });
  }
  const self = readSelf();
  if (isStagingMode() || !self || standingRefusal()) return answer(409, { error: "not-ready" });
  const challenge = input.challenge;
  const rows = readRequests(now);
  const held = rows.find((row) => row.challenge === challenge && open(row, now));
  const row = held ?? {
    id: randomBytes(16).toString("hex"), challenge, install: input.install, label: machineName(input.label, input.install),
    projects: (projects as SharedProject[]).map(({ key, name }) => ({ key, name })), share: [],
    status: "pending" as const, failures: 0, created: now, expires: now + LINK_REQUEST_TTL_MS,
  };
  if (!held) {
    if (input.install === self.installId) return answer(409, { error: "not-ready" });
    if (rows.filter((entry) => now - entry.created < LINK_REQUEST_TTL_MS).length >= CREATE_LIMIT
      || rows.filter((entry) => open(entry, now)).length >= OPEN_LIMIT) return answer(429, { error: "rate-limited" });
    // The refused row counts against the creation limit, so labels here cannot be guessed freely.
    if (labelHolder(row.label, row.install)) {
      writeRequests([...rows, { ...row, status: "refused" }]);
      return answer(409, { error: "label-taken" });
    }
    writeRequests([...rows, row]);
  }
  return answer(200, { v: 1, request: row.id, expiresAt: row.expires, match: matchCode(challenge) });
}

export type LinkRequestState = "pending" | "approved" | "linked" | "refused" | "expired";
export type LinkRequestView = {
  id: string; state: LinkRequestState; peer: string; peerId: string; match: string; expiresAt: number;
  here: { label: string; url: string | null };
  /** What the request proposes to share; `here` says this machine has it. */
  projects: { key: string; name: string; here: boolean; shared: boolean }[];
  /** Why this install cannot hand out a code as things stand. */
  refusal: MintRefusal | "staging" | "label-taken" | null;
  /** The machine here that already has the asking one's name. */
  labelHolder?: string;
};

function stateOf(row: IncomingRequest, now: number): LinkRequestState {
  if (row.status === "refused") return "refused";
  if (row.status === "claimed") return "linked";
  if (now >= row.expires) return "expired";
  return row.status === "pending" ? "pending" : "approved";
}

function view(row: IncomingRequest, now: number): LinkRequestView {
  const self = readSelf();
  const holder = labelHolder(row.label, row.install);
  const shared = new Set(sharedProjects().map((project) => project.key));
  const known = new Map(knownProjects().map((project) => [project.key, project.name]));
  return { id: row.id, state: stateOf(row, now), peer: row.label, peerId: row.install.slice(0, 8), match: matchCode(row.challenge), expiresAt: row.expires,
    here: { label: self?.label ?? "", url: self?.publicUrl ?? null },
    projects: row.projects.map((project) => ({ key: project.key, name: known.get(project.key) ?? project.name, here: known.has(project.key), shared: shared.has(project.key) })),
    refusal: isStagingMode() ? "staging" : standingRefusal() ?? (holder ? "label-taken" : null), ...(holder ? { labelHolder: holder } : {}) };
}

/** The confirm page's read: only the request its address names. */
export function readLinkRequest(id: string, now = Date.now()): LinkRequestView | null {
  const row = REQUEST_ID.test(id) ? readRequests(now).find((entry) => entry.id === id) : undefined;
  return row ? view(row, now) : null;
}

export type Decision = { ok: true; view: LinkRequestView } | { ok: false; status: number; error: string };

/** The operator's one confirmation, or refusal. Confirming runs a fresh address
    check first, so an unsafe entry is refused before anything is promised. */
export async function decideLinkRequest(id: string, decision: "link" | "refuse", share: readonly string[], clock: () => number = Date.now): Promise<Decision> {
  const refused = (status: number, error: string): Decision => ({ ok: false, status, error });
  const find = () => {
    const rows = readRequests(clock());
    return { rows, row: rows.find((entry) => entry.id === id) };
  };
  const answerable = (row: IncomingRequest | undefined): Decision | null => {
    if (!row) return refused(404, "not-found");
    if (clock() >= row.expires) return refused(410, "expired");
    // A confirmation can still be withdrawn until the code has left.
    return row.status === "pending" || (decision === "refuse" && (row.status === "approved" || row.status === "claiming")) ? null : refused(409, "already-decided");
  };
  const before = answerable(find().row);
  if (before) return before;
  if (decision === "link") {
    const check = await checkSavedAddress();
    // `mintCode` rules again at collection; this refuses early and says why.
    const unsafe = standingRefusal() ?? (check.code !== "ok" && check.code !== "unverified" ? check.code : null);
    if (unsafe) return refused(409, unsafe);
  }
  // The check yielded: the request is judged again as it stands now.
  const { rows, row } = find();
  const after = answerable(row);
  if (after) return after;
  if (decision === "refuse") row!.status = "refused";
  else {
    if (labelHolder(row!.label, row!.install)) return refused(409, "label-taken");
    const proposed = new Set(row!.projects.map((project) => project.key));
    row!.share = [...new Set(share)].filter((key) => proposed.has(key) && shareable(key));
    row!.status = "approved";
  }
  writeRequests(rows);
  return { ok: true, view: view(row!, clock()) };
}

/** `POST /api/peer/v1/link/claim`: the connecting install collects its code. */
export async function claimLinkRequest(value: unknown, clock: () => number = Date.now): Promise<Answer> {
  const input = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  if (!input || input.v !== 1 || typeof input.request !== "string" || !REQUEST_ID.test(input.request)
    || typeof input.verifier !== "string" || !VERIFIER.test(input.verifier)) return unauthorized();
  const now = clock();
  const rows = readRequests(now);
  const row = rows.find((entry) => entry.id === input.request);
  const matches = safeEqual(row?.challenge ?? challengeOf("unknown"), challengeOf(input.verifier));
  if (!row) return unauthorized();
  if (!matches) {
    // Only an open request counts its wrong secrets; a closed one is written no more.
    if (open(row, now)) {
      if (++row.failures >= FAILURE_LIMIT) row.status = "refused";
      writeRequests(rows);
    }
    return unauthorized();
  }
  if (row.status === "refused") return answer(200, { state: "refused" });
  if (row.status === "claimed") return answer(410, { error: "spent" });
  if (now >= row.expires) return answer(410, { error: "expired" });
  if (row.status === "pending" || (row.status === "claiming" && now - (row.claiming ?? 0) < CLAIM_STALE_MS)) return answer(200, { state: "pending" });
  if (isStagingMode()) return answer(200, { state: "blocked" });
  row.status = "claiming";
  row.claiming = now;
  writeRequests(rows);
  let minted: Awaited<ReturnType<typeof mintCode>>;
  try { minted = await mintCode({ install: row.install, share: row.share }); }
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
  row.status = status;
  delete row.claiming;
  writeRequests(rows);
  return true;
}
