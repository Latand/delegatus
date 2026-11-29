import { tickPipelinesController } from "../controllerPass";
import type { ProvisioningRecord } from "../provisioningRecord";

export function incompleteInstallerCensusRetryAt(slot: ProvisioningRecord | undefined): number | undefined {
  if (slot?.step === "waitingForLegacyInstaller" && slot.status === "waiting" && !slot.legacyWriter) return slot.retryAt;
}

export async function driveProvisioning(ports: Parameters<typeof tickPipelinesController>[1], done: () => Promise<boolean>) {
  const stop = performance.now() + 8_000;
  while (!await done()) {
    if (performance.now() >= stop) throw new Error("fixture did not converge");
    await tickPipelinesController([], ports);
    await Bun.sleep(20);
  }
}
