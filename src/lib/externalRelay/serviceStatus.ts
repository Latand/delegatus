import { operatorLocale } from "@/lib/operator/settings";
import { RELAY_SERVICE_STATUS, type ExternalRelayRequest, type ExternalRelayDecision, type RelayServiceStatus } from "./protocol";
import type { PairedRelay } from "./store";

export const offersRelayServiceStatus = (relay?: Pick<PairedRelay, "features">) =>
  relay?.features?.includes(RELAY_SERVICE_STATUS) === true;

/** Called after the claim's trigger is bound to the installation owner. */
export function relayServiceLanguage(relay: PairedRelay, request: ExternalRelayRequest): RelayServiceStatus["language"] | undefined {
  return offersRelayServiceStatus(relay) && request.features?.includes(RELAY_SERVICE_STATUS) ? operatorLocale() : undefined;
}

// The local owner result crosses the same answer sanitizer as model output.
// Object identity lets the runner carry this field across that boundary.
const authoredStatuses = new WeakMap<object, RelayServiceStatus>();

export function markRelayServiceReply(answer: ExternalRelayDecision | null, code: RelayServiceStatus["code"], language: RelayServiceStatus["language"] | undefined) {
  if (answer?.action !== "reply") return null;
  if (language === undefined) return answer;
  const service = { code, language };
  const reply = { ...answer, service };
  authoredStatuses.set(reply, service);
  return reply;
}

export function authoredRelayServiceStatus(value: unknown): RelayServiceStatus | undefined {
  return value && typeof value === "object" ? authoredStatuses.get(value) : undefined;
}
