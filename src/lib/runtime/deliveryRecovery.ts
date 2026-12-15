import type { AgentRegistry } from "@/lib/agent/registry";
import { recoverConversationDeliveries } from "@/lib/accounts/migration/manualSwitch";
import { createMigrationDeliveryPort } from "@/lib/accounts/migration/deliveryPort";
import { RegisteredSuccessorProvider } from "@/lib/accounts/migration/provider";
import { DELIVERY_RECOVERY_INTERVAL_MS, registerDeliveryRecoveryTick, requestDeliveryRecoveryTick } from "@/lib/runtime/deliveryRecoverySignal";
import { requestStructuredDeliveryQueue } from "./structuredDeliverySignal";
import { withoutOperationLease } from "@/lib/operationLease";

const started = new WeakSet<AgentRegistry>();

/** Only the serving process may settle sends and finish explicit conversation switches. */
export function startDeliveryRecovery(registry: AgentRegistry): void {
  if (started.has(registry)) return;
  started.add(registry);
  const delivery = createMigrationDeliveryPort();
  const provider = new RegisteredSuccessorProvider();
  let active = false;
  let pending = false;
  registerDeliveryRecoveryTick(async () => {
    if (active) { pending = true; return; }
    active = true;
    try {
      await withoutOperationLease(() => recoverConversationDeliveries(provider, delivery, registry));
    } finally {
      active = false;
      if (pending) { pending = false; requestDeliveryRecoveryTick(); }
      await withoutOperationLease(() => requestStructuredDeliveryQueue(5_000));
    }
  });
  requestDeliveryRecoveryTick();
  setInterval(requestDeliveryRecoveryTick, DELIVERY_RECOVERY_INTERVAL_MS).unref();
}
