import { bridgeDirectiveBody } from "@/lib/bridge/directive";
import { submitDirective } from "./dmTask";
import { canonicalRelayProject } from "./trustedRequesters";

export type OwnerSeatQueueInput = { requestId: string; project: string | null; request: { text: string; requestText: string | null } };
export type OwnerSeatQueue = (input: OwnerSeatQueueInput) => Promise<boolean>;

/** When no conversation route can start an owner's request, hand it to the
 * designated seat of the relay target's project. The request key makes a
 * retry, including one after a restart, the same delivery. True only when
 * the seat admitted it; without a project or a seat nothing is queued. */
export const queueOwnerRequestWithSeat: OwnerSeatQueue = async ({ requestId, project, request }) => {
  const key = canonicalRelayProject(project);
  if (!key) return false;
  const text = bridgeDirectiveBody("Owner request via the Telegram relay. No allowed agent account could start it on this install, "
    + "so it is handed to this project's seat. Carry it out within this project's scope and report the result to the owner.\n\n"
    + `Request: ${JSON.stringify(request)}`);
  try { return await submitDirective(key, `relay-owner-queue-${requestId}`, text, () => true); }
  catch { return false; }
};
