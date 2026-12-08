import { readOperatorSettings } from "@/lib/operator/settings";
import { RELAY_SERVICE_STATUS, type ExternalRelayAnswer, type ExternalRelayRequest, type ExternalRelayDecision, type RelayServiceStatus } from "./protocol";
import type { PairedRelay } from "./store";

export const offersRelayServiceStatus = (relay?: Pick<PairedRelay, "features">) =>
  relay?.features?.includes(RELAY_SERVICE_STATUS) === true;

/** Called after the claim's trigger is bound to the installation owner. */
export function relayServiceLanguage(relay: PairedRelay, request: ExternalRelayRequest): RelayServiceStatus["language"] | undefined {
  if (!offersRelayServiceStatus(relay) || !request.features?.includes(RELAY_SERVICE_STATUS)) return undefined;
  try {
    const locale = readOperatorSettings().locale;
    return locale?.source === "chosen" ? locale.value : null;
  } catch {
    return null;
  }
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

// A withheld service notice crosses the same sanitizer as an agent's ignore.
// The runner reads this identity to settle it quietly, including past the
// service window, where an ignore has nothing to deliver.
const withheldNotices = new WeakSet<object>();

export function markRelayServiceNoticeWithheld(answer: ExternalRelayAnswer & { action: "ignore" }): ExternalRelayAnswer {
  withheldNotices.add(answer);
  return answer;
}

export function relayServiceNoticeWithheld(value: unknown): boolean {
  return !!value && typeof value === "object" && withheldNotices.has(value);
}
