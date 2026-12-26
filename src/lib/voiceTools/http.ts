import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { ownerReviewDestination } from "@/lib/externalRelay/telegramPublication";
import { authenticatedOwner } from "@/lib/team";
import { companionOperator } from "@/lib/voiceCompanion/http";
import { internalServiceClaim } from "@/lib/agent/callerClaims";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/capabilityHeader";
import { callerConversationId } from "@/lib/agent/operatorAuthority";
import { prepareAgentRegistry, type AgentRegistry } from "@/lib/agent/registry";
import { turnWorkspacePrincipal } from "@/lib/runtime/telegramAuthority";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { existingTeamStore } from "@/lib/team/store";
import { voiceToolHub } from "./hub";
import { uncontainedConsentSchema, proposalSchema, selectionSchema, secretsSchema, serverName } from "./contracts";
import { VoiceToolsError } from "./store";

export function voiceToolsOperator(req: NextRequest): NextResponse | null {
  const rejection = companionOperator(req);
  if (rejection) return rejection;
  let pairedOwner: string | undefined;
  try { pairedOwner = ownerReviewDestination().chatId; }
  catch { return failure("OPERATOR_REQUIRED", 401); }
  if (!authenticatedOwner(req, pairedOwner)) return failure("OPERATOR_REQUIRED", 401);
  return null;
}
const common = { name: serverName, digest: z.string().regex(/^sha256:[a-f0-9]{64}$/) };
const browserSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("dry-run"), ...common, confirmUncontained: uncontainedConsentSchema.optional() }).strict(),
  z.object({ action: z.enum(["approve", "reject", "remove", "disable"]), ...common }).strict(),
  z.object({ action: z.literal("configure"), ...common, tools: selectionSchema.optional(), askBeforeActing: z.boolean().optional(), reapprove: z.literal(true).optional() }).strict(),
  z.object({ action: z.literal("secrets"), secrets: secretsSchema }).strict(),
  z.object({ action: z.literal("propose"), proposal: proposalSchema }).strict(),
]);
const mcpSchema = z.object({ action: z.enum(["list", "status", "propose"]), proposal: proposalSchema.optional(),
  clientRequestId: z.string().min(1).max(256), conversationId: z.string().regex(/^conversation_[\w-]+$/).max(200).nullable() }).strict();
async function body(req: NextRequest): Promise<unknown> {
  if (!req.body) throw new VoiceToolsError("INVALID_REQUEST");
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const next = await reader.read(); if (next.done) break;
      bytes += next.value.length;
      if (bytes > 96_000) throw new VoiceToolsError("INVALID_REQUEST");
      chunks.push(next.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally { await reader.cancel().catch(() => undefined); }
}
function failure(code: string, status = 409) { return NextResponse.json({ code }, { status, headers: { "Cache-Control": "no-store" } }); }
function invalidBody(error: z.ZodError) {
  return failure(error.issues.some(issue => issue.path[0] === "proposal") ? "INVALID_PROPOSAL" : "INVALID_REQUEST", 400);
}
export function voiceToolsFailure(error: unknown) {
  const code = error instanceof VoiceToolsError ? error.code : "VOICE_TOOLS_UNAVAILABLE";
  return failure(code, code === "OPERATOR_REQUIRED" || code === "MEMBER_REQUIRED" ? 403 : code.startsWith("INVALID") ? 400 : 409);
}
export async function readVoiceTools(req: NextRequest) {
  const rejection = voiceToolsOperator(req); if (rejection) return rejection;
  try {
    const view = await voiceToolHub().store.view();
    const recheck = voiceToolsOperator(req); if (recheck) return recheck;
    return NextResponse.json(view, { headers: { "Cache-Control": "no-store" } });
  }
  catch (error) { return voiceToolsFailure(error); }
}
export async function changeVoiceTools(req: NextRequest) {
  const rejection = voiceToolsOperator(req); if (rejection) return rejection;
  try {
    const parsed = browserSchema.safeParse(await body(req));
    if (!parsed.success) return invalidBody(parsed.error);
    // Reading the body can await a disconnected or newly revoked member.
    const recheck = voiceToolsOperator(req); if (recheck) return recheck;
    const input = parsed.data;
    const hub = voiceToolHub();
    const authorize = () => { if (voiceToolsOperator(req)) throw new VoiceToolsError("OPERATOR_REQUIRED"); };
    if (input.action === "propose") await hub.store.propose(input.proposal, { kind: "operator", conversationId: null, at: new Date().toISOString() }, { authorize });
    else if (input.action === "secrets") await hub.store.saveSecrets(input.secrets, authorize);
    else if (input.action === "dry-run") await hub.dryRun(input.name, input.digest, req.signal, authorize, input.confirmUncontained);
    else await hub.store.operatorChange(input.name, input.digest, input.action, input.action === "configure" ? { tools: input.tools, askBeforeActing: input.askBeforeActing, reapprove: input.reapprove } : {}, authorize);
    return await readVoiceTools(req);
  } catch (error) { return voiceToolsFailure(error); }
}

function voiceToolCallerScope(registry: AgentRegistry, conversationId: `conversation_${string}`): string {
  const conversation = registry.conversation(conversationId);
  const profile = conversation?.generations.at(-1)?.launchProfile;
  const team = existingTeamStore();
  if (!conversation || !profile) throw new VoiceToolsError("MEMBER_REQUIRED");
  const binding = profile.workspace;
  const root = conversation.delegationDepth === 0 && !conversation.agentRole && !profile.parentConversationId;
  const author = team?.latestConversationMember(conversation.id);
  if (binding) {
    if (team?.member(binding.memberId)?.status !== "active" || (author && author !== binding.memberId))
      throw new VoiceToolsError("MEMBER_REQUIRED");
    if (root && !binding.fromMessage) return `member:${binding.memberId}`;
  } else if (root && team) {
    const owner = team.owner();
    let pairedOwner: string | undefined;
    try { pairedOwner = ownerReviewDestination().chatId; } catch { /* A conversation without that proof keeps its own scope. */ }
    if (owner?.status === "active" && pairedOwner && owner.telegram?.userId === pairedOwner
      && author === owner.id
      && !turnWorkspacePrincipal(id => registry.conversation(id as `conversation_${string}`), conversation.id, team)
      && team.events({ subjectId: conversation.id, actions: ["agent.started"], limit: 1 })
        .some(event => event.actor.kind === "member" && event.actor.memberId === owner.id))
      return `owner:${owner.id}`;
  }
  return `conversation:${conversation.id}`;
}

/** The MCP transport can propose; this route has no approval or execution branch. */
export async function mcpVoiceTools(req: NextRequest) {
  const rejection = rejectCrossOrigin(req); if (rejection) return rejection;
  const claim = internalServiceClaim(req, { readOnly: true });
  if (claim.claim !== "valid" || claim.service !== "mcp") return failure("MCP_REQUIRED", 403);
  try {
    const parsed = mcpSchema.safeParse(await body(req));
    if (!parsed.success) return invalidBody(parsed.error);
    const input = parsed.data;
    // Service authentication admits a new proposal. Only the matching
    // conversation capability can disclose or replace an existing connector.
    const registry = req.headers.has(VIEWER_SPAWN_CAPABILITY_HEADER) ? await prepareAgentRegistry(req.signal) : null;
    const resolveScope = () => {
      if (!registry) return null;
      if (!input.conversationId || callerConversationId(req) !== input.conversationId)
        throw new VoiceToolsError("OPERATOR_REQUIRED");
      return voiceToolCallerScope(registry, input.conversationId as `conversation_${string}`);
    };
    const scope = resolveScope();
    const authorize = () => {
      if (resolveScope() !== scope) throw new VoiceToolsError("OPERATOR_REQUIRED");
    };
    const hub = voiceToolHub();
    if (input.action === "propose") {
      if (!input.proposal) return failure("INVALID_REQUEST", 400);
      await hub.store.propose(input.proposal, { kind: "conversation", conversationId: input.conversationId,
        at: new Date().toISOString(), ...(scope ? { scope } : {}) }, { authorize, restrictToCaller: true });
      return NextResponse.json({ proposed: input.proposal.name }, { headers: { "Cache-Control": "no-store" } });
    }
    const status = await hub.store.callerStatus(scope);
    authorize();
    return NextResponse.json(status, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return voiceToolsFailure(error); }
}
