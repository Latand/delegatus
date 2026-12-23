import { dispatchConversationMessage } from "@/lib/conversation/messageDispatch";
import { DeliveryAdmissionRefusedError } from "@/lib/deliveryAdmission";
import { agentRegistry } from "@/lib/agent/registry";
import { deliverConversationMessage } from "@/lib/delivery";
import { resolveOrchestratorRelay } from "@/lib/orchestrator/relay";
import { PARENTHESES } from "@/lib/links/handoff";
import { linkedSeatRelayMessageText } from "@/lib/orchestrator/relayText";
import type { LinkedSeatOrigin } from "@/lib/runtime/messageOrigin";
import { sendReceiptFor } from "@/lib/runtime/sendSettlement";
import { enqueueStructuredMessage, type StructuredMessageRequest, type StructuredMessageResult } from "@/lib/runtime/structuredMessageDelivery";

/** A peer's legal presentation labels can exceed the durable origin grammar.
 * Freeze one marker-safe author for both the prelude and recovery binding. */
export function linkedSeatMessageLabel(label: string, fallback: string): string {
  return label.replace(/[\u0000-\u001f<>]/g, " ").replace(/\s+/g, " ")
    .trim().replace(/^[/\\]+/, "").trim().slice(0, 120).trim() || fallback;
}

const ANY_PARENTHESIS = new RegExp(`[${PARENTHESES}]`, "g");
/** The sender name every consumer reads (origin.project, the feed chip) must
 * name the source installation: its label and the first 8 characters of its
 * id, since two labels can read alike. The id is the only parenthesis: one in
 * the label could pass for it, or for the clause that follows. Keep the label
 * whole within the 120-unit origin grammar by shortening the project display
 * name first. */
export function linkedSeatAuthor(display: string, installationLabel: string, install: string): string {
  const id = ` (${install.slice(0, 8)})`;
  const suffix = ` on ${installationLabel.replace(id, "").replace(ANY_PARENTHESIS, " ")}${id}`;
  const project = linkedSeatMessageLabel(display, "Shared project").slice(0, Math.max(1, 120 - suffix.length)).trim() || "Shared project";
  return linkedSeatMessageLabel(`${project}${suffix}`, "Shared project on linked machine");
}

type Enqueue = (request: StructuredMessageRequest) => Promise<StructuredMessageResult | null>;
let enqueue: Enqueue = enqueueStructuredMessage;
/** Harness replaces the runtime transport, retaining real registry admission. */
export function setLinkedSeatEnqueueForTests(value: Enqueue | null): void { enqueue = value ?? enqueueStructuredMessage; }

/** Called only after the peer token and shared-project intersection admit the
 * wire row. Authorship is frozen by the receiving install, never by headers. */
export async function deliverLinkedSeatMessage(project: string, text: string, author: string, linkedSeat: LinkedSeatOrigin, clientMessageId: string, admissionGuard: () => void): Promise<{
  st: "accepted" | "refused" | "retry"; code?: string; operationId?: string;
}> {
  const payload = { text: linkedSeatRelayMessageText(text, author, linkedSeat),
    origin: { kind: "agent" as const, role: "orchestrator", project: author, linkedSeat } };
  const admitted = resolveOrchestratorRelay(project, undefined, payload, text, clientMessageId);
  if (!admitted.ok) return { st: admitted.status >= 500 ? "retry" : "refused", code: admitted.code };
  if (admitted.terminalReceipt?.state === "failed") return { st: "refused", code: admitted.terminalReceipt.duplicateRisk ? "delivery_unverified" : "delivery_failed", operationId: admitted.operationId };
  // An earlier reservation already owns these words, including after rotation.
  if (admitted.operationId) return { st: "accepted", operationId: admitted.operationId };
  try { admissionGuard(); }
  catch (error) {
    if (error instanceof DeliveryAdmissionRefusedError) return { st: "refused", code: error.code };
    throw error;
  }
  const conversation = agentRegistry().readOnlySnapshot().conversations[admitted.recipient];
  const path = conversation?.generations.at(-1)?.path ?? "";
  const request = { conversationId: admitted.recipient, path, text: admitted.text, origin: admitted.origin,
    clientMessageId, admissionGuard, policy: "steer-or-queue" as const, images: [] };
  const selected = await dispatchConversationMessage(request, { ...request, pid: null }, {
    structured: enqueue, legacy: deliverConversationMessage,
  });
  if (selected.transport === "structured") {
    const structured = selected.result;
    if (structured.ok) return { st: "accepted", operationId: structured.operationId };
    if (structured.operationId) {
      const receipt = sendReceiptFor(agentRegistry().readOnlySnapshot(), structured.operationId);
      if (receipt?.state === "failed") return { st: "refused", code: receipt.duplicateRisk ? "delivery_unverified" : "delivery_failed", operationId: structured.operationId };
      if (receipt) return { st: "accepted", operationId: structured.operationId };
      return { st: "retry" };
    }
    return { st: structured.status >= 500 ? "retry" : "refused", code: structured.code ?? "delivery_refused" };
  }
  const legacy = selected.result;
  if (legacy.ok) return { st: "accepted", operationId: legacy.operationId ?? undefined };
  if (legacy.code) return { st: "refused", code: legacy.code };
  return { st: "retry" };
}
