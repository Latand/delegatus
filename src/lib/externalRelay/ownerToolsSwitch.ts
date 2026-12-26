import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import type { NextRequest } from "next/server";
import { z } from "zod";
import { statePath } from "@/lib/configDir";
import { FileTransactionBusyError } from "@/lib/state/fileTransaction";
import { callerConversationId } from "@/lib/agent/operatorAuthority";
import { internalServiceClaim } from "@/lib/agent/callerClaims";
import { agentRegistry } from "@/lib/agent/registry";
import { isCurrentOperatorSeat } from "@/lib/orchestrator/managerAuthoritySources";
import { ExternalRelayError } from "./errors";
import { hasRequesterRelayCustody, liveOwnerRelayConversation, liveOwnerRelayRunRecord, relayRunPrincipal } from "./ownerAuthority";
import { requesterMcpAuthority } from "./requesterEnrolmentHttp";
import { readRelayStore, withRelayStoreLock, type RelayStore } from "./store";
import { readRelaySwitches, setRelaySwitch } from "./switches";

/*
 * D0 of docs/design/clone-telegram-hands.md: the owner-tools switch changes
 * only through an agent's proposal and the installation owner's approval,
 * the single-use browser approval relay_trusted_requesters uses. There is no
 * Settings toggle (agent first, 02.11). A proposal lives in this process for
 * ten minutes; a restart forgets it, and its link then answers
 * confirmation_expired without changing anything.
 */
const VALID_MS = 10 * 60_000;
const MAX_PROPOSALS = 64;
export const OWNER_TOOLS_CONFIRMATION_PREFIX = "/#relay-owner-tools=";
export const ownerToolsProposalId = z.string().regex(/^[a-f0-9]{48}$/);
export const ownerToolsProposalInput = z.strictObject({ state: z.enum(["on", "off"]) });
export type OwnerToolsProposer = "owner-relay" | "seat" | "operator";
type Approval = { approvedBy: string; session: string };
type Authorize = (store: RelayStore) => Approval;
type Proposal = { value: boolean; conversation: string; proposer: OwnerToolsProposer; created: number; expires: number };

const globalState = globalThis as typeof globalThis & { __llvOwnerToolsProposals?: Map<string, Proposal> };
const proposals = globalState.__llvOwnerToolsProposals ??= new Map();
/** A fresh process: what a restart leaves behind. */
export function forgetOwnerToolsProposalsForTests() { proposals.clear(); }

const problem = (code: string, status = 409) => new ExternalRelayError(code, status);
const refusedProposer = () => problem("owner_tools_refused", 403);
const stateName = (value: boolean) => value ? "on" as const : "off" as const;
const confirmationPath = (id: string) => `${OWNER_TOOLS_CONFIRMATION_PREFIX}${id}`;

function prune(now: number) {
  for (const [id, proposal] of proposals) if (proposal.expires <= now) proposals.delete(id);
}

/**
 * Who may propose: a live owner relay run, a designated seat (Legatus
 * included), or the operator's own root conversation as the trusted
 * requesters admit it. A trusted requester's run and a guest run are refused,
 * live or settled, and so is a settled owner run, which no longer carries an
 * owner request. Unreadable relay records refuse every proposer.
 */
export function ownerToolsProposerAuthority(req: NextRequest,
  isSeat: (conversation: string) => boolean = conversation => isCurrentOperatorSeat(conversation, agentRegistry())): { conversation: string; check: () => OwnerToolsProposer } {
  const service = internalServiceClaim(req, { readOnly: true });
  if (service.claim !== "valid" || service.service !== "mcp") throw refusedProposer();
  const conversation = callerConversationId(req);
  if (!conversation) throw refusedProposer();
  const check = (): OwnerToolsProposer => {
    if (req.signal.aborted || callerConversationId(req) !== conversation) throw refusedProposer();
    const principal = relayRunPrincipal(conversation);
    if (principal === "requester" || principal === "guest" || principal === "unreadable") throw refusedProposer();
    let requester: boolean;
    try { requester = hasRequesterRelayCustody(conversation); }
    catch { throw refusedProposer(); }
    if (requester) throw refusedProposer();
    const live = liveOwnerRelayRunRecord(conversation);
    // A lease the service ended carries no owner request, even before its stop is written.
    if (live?.ownerTurn?.leaseLoss) throw refusedProposer();
    if (live) return "owner-relay";
    if (principal === "owner" || liveOwnerRelayConversation(conversation)) throw refusedProposer();
    if (isSeat(conversation)) return "seat";
    try { requesterMcpAuthority(req); } catch { throw refusedProposer(); }
    return "operator";
  };
  check();
  return { conversation, check };
}

export function proposeOwnerToolsSwitch(state: "on" | "off", conversation: string, check: () => OwnerToolsProposer) {
  const proposer = check();
  const value = state === "on", now = Date.now();
  prune(now);
  if (readRelaySwitches().owner_tools === value) return { status: "unchanged" as const, state };
  // A repeated ask from the same conversation returns the link it already has.
  for (const [id, proposal] of proposals) if (proposal.conversation === conversation && proposal.value === value)
    return { status: "awaiting_owner" as const, state, confirmationPath: confirmationPath(id), expiresAt: new Date(proposal.expires).toISOString() };
  if (proposals.size >= MAX_PROPOSALS) throw problem("proposal_limit");
  const id = randomBytes(24).toString("hex");
  proposals.set(id, { value, conversation, proposer, created: now, expires: now + VALID_MS });
  return { status: "awaiting_owner" as const, state, confirmationPath: confirmationPath(id), expiresAt: new Date(now + VALID_MS).toISOString() };
}

function readProposal(id: string) {
  const proposal = proposals.get(id);
  if (!proposal || Date.now() >= proposal.expires) {
    proposals.delete(id);
    throw problem("confirmation_expired", 410);
  }
  return proposal;
}

export type OwnerToolsProposalView = { state: "on" | "off"; current: "on" | "off"; proposer: OwnerToolsProposer; expiresAt: string };
export function previewOwnerToolsProposal(id: string, authorize: Authorize): OwnerToolsProposalView {
  authorize(readRelayStore());
  const proposal = readProposal(id);
  return { state: stateName(proposal.value), current: stateName(readRelaySwitches().owner_tools), proposer: proposal.proposer,
    expiresAt: new Date(proposal.expires).toISOString() };
}

/** What the pairing row shows: the switch, and the newest open proposal with its approval link. */
export function ownerToolsView() {
  prune(Date.now());
  let newest: [string, Proposal] | null = null;
  for (const entry of proposals) if (!newest || entry[1].created >= newest[1].created) newest = entry;
  return { enabled: readRelaySwitches().owner_tools,
    pending: newest ? { state: stateName(newest[1].value), expiresAt: new Date(newest[1].expires).toISOString(), confirmationPath: confirmationPath(newest[0]) } : null };
}

/*
 * The audit is append-only and written in two steps around the switch write.
 * The "intent" row names who proposed and who approved and is fsynced before
 * switches.json changes, so no change exists without its row. The outcome row
 * that follows says whether the switch moved: "applied" with the state now
 * stored, or "failed" with a reason code. An intent with no outcome is a write
 * that was interrupted; switches.json says where it landed.
 */
export type OwnerToolsAuditIntent = { time: string; action: "owner_tools"; outcome: "intent"; attempt: string; state: "on" | "off"; before: "on" | "off";
  approvedBy: string; surface: "mcp"; proposer: OwnerToolsProposer; proposingConversation: string; proposal: string };
export type OwnerToolsAuditOutcome = { time: string; action: "owner_tools"; outcome: "applied"; attempt: string; state: "on" | "off" }
  | { time: string; action: "owner_tools"; outcome: "failed"; attempt: string; reason: string };
export type OwnerToolsAuditRow = OwnerToolsAuditIntent | OwnerToolsAuditOutcome;
export const ownerToolsAuditFile = () => statePath("external-relay", "owner-tools-audit.jsonl");

/** Called under the relay-store lock. */
async function appendAudit(row: OwnerToolsAuditRow) {
  const file = ownerToolsAuditFile();
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const handle = await fs.open(file, "a", 0o600);
  try { await handle.appendFile(JSON.stringify(row) + "\n"); await handle.sync(); }
  finally { await handle.close(); }
}

const failureReason = (error: unknown) => error instanceof ExternalRelayError ? error.code
  : error instanceof FileTransactionBusyError ? "switches_busy" : "switch_write_failed";

/**
 * The owner's approval. Expiry is checked once, before anything is written;
 * an approval accepted then is carried through. The intent row comes next,
 * then the switch, then its outcome. A failed switch write records "failed"
 * and leaves the proposal open, so the same link can be approved again.
 */
export async function applyOwnerToolsProposal(id: string, authorize: Authorize) {
  return withRelayStoreLock(async store => {
    const approval = authorize(store);
    const proposal = readProposal(id);
    const before = readRelaySwitches().owner_tools;
    const attempt = randomBytes(8).toString("hex");
    await appendAudit({ time: new Date().toISOString(), action: "owner_tools", outcome: "intent", attempt, state: stateName(proposal.value),
      before: stateName(before), approvedBy: approval.approvedBy, surface: "mcp", proposer: proposal.proposer,
      proposingConversation: proposal.conversation, proposal: createHash("sha256").update(id).digest("hex").slice(0, 16) });
    let after: boolean;
    try { after = setRelaySwitch("relay:owner_tools:enabled", proposal.value).owner_tools; }
    catch (error) {
      // The intent row already stands; a lost outcome row leaves it reading as interrupted, never as applied.
      await appendAudit({ time: new Date().toISOString(), action: "owner_tools", outcome: "failed", attempt, reason: failureReason(error) }).catch(() => {});
      throw error;
    }
    proposals.delete(id);
    // The switch moved and its intent row is durable; a lost outcome row must not report the change as failed.
    await appendAudit({ time: new Date().toISOString(), action: "owner_tools", outcome: "applied", attempt, state: stateName(after) }).catch(() => {});
    return { state: stateName(after), changed: after !== before };
  });
}
