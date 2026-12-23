import { agentRegistry, type RegistryFile } from "@/lib/agent/registry";

/**
 * Who wrote each prompt an Antigravity host delivered, by delivery operation
 * id. The host records that id as the `entryId` of its `user.message`, and
 * the registry keeps the origin admitted with the operation, so the join
 * needs no marker in the prompt's text. An operation without a recorded
 * origin is left out, and any failed read leaves every prompt unattributed.
 */
export function antigravityMessageProvenance(
  transcriptPath: string,
  snapshot: () => RegistryFile = () => agentRegistry().conversationDeliverySnapshot({ path: transcriptPath }),
): Record<string, { origin: "agent" | "operator" }> {
  const provenance: Record<string, { origin: "agent" | "operator" }> = {};
  try {
    const { heldDeliveries, deliveryOperationOwners } = snapshot();
    for (const { command } of [...Object.values(heldDeliveries), ...Object.values(deliveryOperationOwners)]) {
      if (command.origin) provenance[command.operationId] = { origin: command.origin.kind };
    }
  } catch { return {}; }
  return provenance;
}
