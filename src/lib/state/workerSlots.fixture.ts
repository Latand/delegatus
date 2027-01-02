/** Releases the lane workers a finished case still holds. Its simulated hosts
 * were discarded without an exit, and the next case reuses the private store.
 * The module loads on call, after the test chose its state directory. */
export async function releaseSimulatedWorkers(): Promise<void> {
  const { activeWorkers, releaseWorker } = await import("./workerSlots");
  for (const worker of activeWorkers()) {
    if (worker.owner.startsWith("lane:")) await releaseWorker(worker.grant_id, "verified-exit");
  }
}
