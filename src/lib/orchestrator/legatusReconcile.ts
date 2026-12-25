import { conversationProjectKey } from "@/lib/accounts/conversationProject";
import type { AgentRegistry } from "@/lib/agent/registry";
import { finishLegatusChange, openLegatusChanges } from "./legatusChanges";

/** Longer than any call may take, so a row this old has nobody left to settle it. */
const ABANDONED_MS = 15 * 60_000;

/**
 * Settles the calls whose process never came back
 * (docs/design/legatus/authority.md). A helper launch is settled from its own
 * receipt, so the log names the one launch that ran; anything else ended
 * without evidence and stays unconfirmed. Settling is once per row, and with
 * it the notice to the project's seat.
 */
export async function reconcileLegatusChanges(registry: Pick<AgentRegistry, "spawnReceiptForClientAttempt" | "conversation">, limit: number, now = Date.now()): Promise<void> {
  for (const change of openLegatusChanges(now - ABANDONED_MS, limit)) {
    if (change.subject.kind !== "launch") {
      await finishLegatusChange(change.id, null, { phase: "unknown", outcome: "The call ended without an answer.", now });
      continue;
    }
    const receipt = registry.spawnReceiptForClientAttempt(change.subject.id);
    if (!receipt) {
      await finishLegatusChange(change.id, null, { phase: "refused", outcome: "The launch was never admitted.", now });
      continue;
    }
    const failed = receipt.state === "failed" || receipt.state === "conflicted";
    await finishLegatusChange(change.id, null, { phase: failed ? "refused" : "accepted", now,
      outcome: `launchId: ${receipt.launchId}, state: ${receipt.state}${failed && receipt.error ? `, ${receipt.error}` : ""}`,
      note: { subject: { kind: "launch", id: receipt.launchId },
        project: conversationProjectKey(registry.conversation(receipt.conversationId)?.projectOwnership, receipt.launchProfile) ?? change.project } });
  }
}
