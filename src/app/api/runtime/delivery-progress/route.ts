import { teamActor } from "@/lib/team/actor";
import { canDiscardOperation } from "@/lib/runtime/queuedAuthor";
import { NextRequest, NextResponse } from "next/server";
import { agentRegistry } from "@/lib/agent/registry";
import { deliveryProgressView } from "@/lib/runtime/deliveryProgressView";
import { operationConversation, operationText, operatorMessageDelivery } from "@/lib/runtime/operatorMessageDelivery";
import type { OperatorMessageReference } from "@/lib/runtime/operatorMessageState";
import { requestWorkspaceScope, workspaceConversationResolver, workspaceDenied, workspaceRoute } from "@/lib/team/workspaceRoute";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function workspaceGET(request: Request): Promise<NextResponse> {
  const params = new URL(request.url).searchParams;
  const conversationIds = params.getAll("conversationId");
  const operationIds = params.getAll("operationId");
  const keys = params.getAll("submissionId");
  if ((!conversationIds.length && !operationIds.length) || conversationIds.length > 16 || Math.max(operationIds.length, keys.length) > 64
    || (keys.length && (conversationIds.length !== 1 || operationIds.length && operationIds.length !== keys.length))
    || [...conversationIds, ...operationIds, ...keys].some(id => !id || Object.hasOwn(Object.prototype, id) || id.length > 256 || /[\r\n\0]/.test(id))) {
    return NextResponse.json({ error: "Invalid delivery references" }, { status: 400 });
  }
  // An original-key lookup never returns unrelated progress from the conversation.
  const view = deliveryProgressView(keys.length ? {} : { conversationIds, operationIds });
  const registry = agentRegistry();
  const scope = requestWorkspaceScope(request);
  const resolve = scope && !scope.owner ? await workspaceConversationResolver() : null;
  const recipients = new Set<string>();
  const allowed = (id: string) => {
    recipients.add(id);
    return !resolve || scope!.access(resolve(id)) !== "none";
  };
  for (const record of view.records) {
    const owner = operationConversation(registry, record.operationId);
    if (!allowed(record.conversationId) || owner && (owner !== record.conversationId || !allowed(owner))) return workspaceDenied();
  }
  /* `text=1`: the named operations' full words, for a row whose receipt holds
     only the journal's summary. Whoever may read the recipient may read them. */
  const textOnly = params.get("text") === "1" && !keys.length;
  const texts: { operationId: string; text: string }[] = [];
  if (textOnly) for (const operationId of new Set(operationIds)) {
    const owner = operationConversation(registry, operationId);
    if (!owner) continue;
    if (!allowed(owner)) return workspaceDenied();
    const text = operationText(registry, operationId);
    if (text) texts.push({ operationId, text });
  }
  const refs: OperatorMessageReference[] = keys.length
    ? keys.map((submissionId, i) => ({ conversationId: conversationIds[0]!, submissionId, operationId: operationIds[i] }))
    : (operationIds.length ? operationIds : view.records.map(r => r.operationId)).map(operationId => ({ operationId }));
  const operatorMessages = textOnly || !keys.length && params.get("progressOnly") === "1" ? [] : await operatorMessageDelivery(registry, refs, {
    authorize: async id => allowed(id), poll: params.get("poll") === "1",
  });
  // Membership may change while reading the recipient's transcript. Check
  // the complete batch again, including any verified redirect destination.
  if (recipients.size) {
    const current = requestWorkspaceScope(request);
    if (scope && current?.memberId !== scope.memberId) return workspaceDenied();
    if (current && !current.owner) {
      if (!resolve || [...recipients].some(id => current.access(resolve(id)) === "none")) return workspaceDenied();
    }
  }
  const actor = teamActor(request instanceof NextRequest ? request : new NextRequest(request.url, { headers: request.headers }));
  const removable = !keys.length && params.get("progressOnly") === "1"
    ? operationIds.filter(id => canDiscardOperation(actor, registry, registry.deliverySnapshotForOperation(id), id))
    : undefined;
  return NextResponse.json({ ...view, operatorMessages, removable, ...(textOnly ? { texts } : {}) }, { headers: { "cache-control": "private, no-store" } });
}

export const GET = workspaceRoute("/api/runtime/delivery-progress", workspaceGET);
