import { dispatchConversationMessage } from "@/lib/conversation/messageDispatch";
import { DeliveryAdmissionRefusedError } from "@/lib/deliveryAdmission";
import { agentRegistry } from "@/lib/agent/registry";
import { deliverConversationMessage } from "@/lib/delivery";
import { relayRunPrincipal } from "@/lib/externalRelay/ownerAuthority";
import { currentLegatusSeat, legatusConversationPrincipal, localLegatusProject } from "@/lib/orchestrator/legatusSeat";
import { resolveOrchestratorRelay } from "@/lib/orchestrator/relay";
import { linkedSeatRelayMessageText } from "@/lib/orchestrator/relayText";
import type { LinkedSeatOrigin } from "@/lib/runtime/messageOrigin";
import { sendReceiptFor } from "@/lib/runtime/sendSettlement";
import { enqueueStructuredMessage, type StructuredMessageRequest, type StructuredMessageResult } from "@/lib/runtime/structuredMessageDelivery";

/** A link spans the whole installation. Both the designation and an
 * adopted conversation must be unrestricted, including at final admission. */
export function mainLegatusSeat(conversationId: string | null) {
  const seat = currentLegatusSeat(conversationId);
  return conversationId && seat?.state === "active" && !seat.workspace
    && !legatusConversationPrincipal(seat) && relayRunPrincipal(conversationId) === null ? seat : null;
}

/** A peer's legal presentation labels can exceed the durable origin grammar.
 * Freeze one marker-safe author for both the prelude and recovery binding. */
export function linkedSeatMessageLabel(label: string, fallback: string): string {
  return label.replace(/[\u0000-\u001f<>]/g, " ").replace(/\s+/g, " ")
    .trim().replace(/^[/\\]+/, "").trim().slice(0, 120).trim() || fallback;
}

/** The sender name every consumer reads (origin.project, the feed chip) must
 * name the source installation. Keep the label whole within the 120-unit
 * origin grammar by shortening the project display name first. */
export function linkedSeatAuthor(display: string, installationLabel: string): string {
  const suffix = ` on ${installationLabel}`;
  const project = linkedSeatMessageLabel(display, "Shared project").slice(0, Math.max(1, 120 - suffix.length)).trim() || "Shared project";
  return linkedSeatMessageLabel(`${project}${suffix}`, "Shared project on linked machine");
}

type Enqueue = (request: StructuredMessageRequest) => Promise<StructuredMessageResult | null>;
let enqueue: Enqueue = enqueueStructuredMessage;
/** Harness replaces the runtime transport, retaining real registry admission. */
export function setLinkedSeatEnqueueForTests(value: Enqueue | null): void { enqueue = value ?? enqueueStructuredMessage; }

/** Called only after the peer token and address checks admit the
 * wire row. Authorship is frozen by the receiving install, never by headers. */
export async function deliverLinkedSeatMessage(project: string, text: string, author: string, linkedSeat: LinkedSeatOrigin, clientMessageId: string, admissionGuard: () => void): Promise<{
  st: "accepted" | "refused" | "retry"; code?: string; operationId?: string;
}> {
  const payload = { text: linkedSeatRelayMessageText(text, author, linkedSeat),
    origin: { kind: "agent" as const, role: "orchestrator", project: author, linkedSeat } };
  const legatus = project === "legatus";
  const target = legatus ? localLegatusProject() : project;
  if (!target) return { st: "refused", code: "legatus_not_designated" };
  const admitted = resolveOrchestratorRelay(target, undefined, payload, text, clientMessageId);
  if (!admitted.ok) return { st: admitted.status >= 500 ? "retry" : "refused",
    code: legatus && admitted.code === "orchestrator_not_designated" ? "legatus_not_designated" : admitted.code };
  if (admitted.terminalReceipt?.state === "failed") return { st: "refused", code: admitted.terminalReceipt.duplicateRisk ? "delivery_unverified" : "delivery_failed", operationId: admitted.operationId };
  // An earlier reservation already owns these words, including after rotation.
  if (admitted.operationId) return { st: "accepted", operationId: admitted.operationId };
  const guard = !legatus ? admissionGuard : () => {
    admissionGuard();
    if (mainLegatusSeat(admitted.recipient)?.project !== target)
      throw new DeliveryAdmissionRefusedError("legatus_not_designated");
  };
  try { guard(); }
  catch (error) {
    if (error instanceof DeliveryAdmissionRefusedError) return { st: "refused", code: error.code };
    throw error;
  }
  const conversation = agentRegistry().readOnlySnapshot().conversations[admitted.recipient];
  const path = conversation?.generations.at(-1)?.path ?? "";
  const request = { conversationId: admitted.recipient, path, text: admitted.text, origin: admitted.origin,
    clientMessageId, admissionGuard: guard, policy: "steer-or-queue" as const, images: [] };
  const selected = await dispatchConversationMessage(request, { ...request, pid: null }, {
    structured: enqueue, legacy: deliverConversationMessage,
  });
  // A rotation while the host was being read leaves the inbox row for
  // the next sync. A durable reservation always wins over a fresh dispatch.
  if (legatus && !selected.result.ok && !selected.result.operationId
    && (selected.result.code === "legatus_not_designated" || selected.result.code === "orchestrator-recipient-revoked"))
    return { st: "retry" };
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
