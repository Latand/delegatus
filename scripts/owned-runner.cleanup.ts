import { captureProcessIdentity, processIdentityMayRun } from "../src/lib/processIdentity";
import { OWNED_PROCESS_DRAIN_MS, waitForOwnedScopeDrain } from "../src/lib/testing/ownedDrain";

/** Broker shutdown can await workers that were in the service's cgroup.
 * Judge the current members only after that shutdown has settled. A vanished
 * cgroup entry is dead; an unverifiable live identity still refuses cleanup.
 * A member still leaving after its command finished gets the shared bounded
 * drain; one running after it is a survivor. A caller ending a command that
 * did not finish passes `drainMs` 0 and judges the members at once. */
export async function serviceSurvivors(members: () => number[], close: () => Promise<void>, drainMs = OWNED_PROCESS_DRAIN_MS) {
  await close();
  const running = () => members().map(pid => captureProcessIdentity(pid)).filter(identity => processIdentityMayRun(identity));
  return waitForOwnedScopeDrain({ members: running, wait: milliseconds => Bun.sleep(milliseconds), now: () => performance.now(), timeoutMs: drainMs });
}
