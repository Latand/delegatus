import { RELAY_DM_TASK_CHOICES, RELAY_INVOCATION, RELAY_MENTIONABLE, RELAY_OWNER_TOOLS, RELAY_REPLY_TARGETS, RELAY_SERVICE_MESSAGES, RELAY_SERVICE_STATUS, RELAY_TOOLS_ON_DEMAND } from "./protocol";
import { offersRelayServiceStatus } from "./serviceStatus";
import { RELAY_HISTORY_DOCUMENTS, RELAY_HISTORY_MEDIA, RELAY_MEDIA_ANY_DOCUMENT, RELAY_MEDIA_LARGE, RELAY_MEDIA_VIDEO } from "./mediaInputValidation";
import { readRelaySwitches } from "./switches";
import type { PairedRelay } from "./store";

/** Enable only after the paired service releases guest-only isolated routing. */
export const ISOLATED_GUEST_REQUESTERS_ENABLED = false;
/** What this install implements of the optional parts of v1 (§A.2 rule 11). */
export const CLAIM_FEATURES = ["requester_context", "relay_tool_calls", "relay_tool_actions", "request_deadline", "relay_guest_answers",
  ...(ISOLATED_GUEST_REQUESTERS_ENABLED ? ["relay_isolated_requesters"] : [])];
export function relayClaimCapabilities(relay?: Pick<PairedRelay, "features">) {
  const switches = readRelaySwitches();
  const rich = switches.rich_media && relay?.features?.includes("relay_rich_messages");
  const features = [...CLAIM_FEATURES,
    ...(relay?.features?.includes("chat_rights") && CLAIM_FEATURES.includes("relay_tool_calls")
      && CLAIM_FEATURES.includes("requester_context") ? ["chat_rights"] : []),
    ...(relay?.features?.includes(RELAY_DM_TASK_CHOICES) ? [RELAY_DM_TASK_CHOICES] : []),
    ...[RELAY_INVOCATION, RELAY_SERVICE_MESSAGES].filter(feature => relay?.features?.includes(feature)),
    ...(offersRelayServiceStatus(relay) ? [RELAY_SERVICE_STATUS] : []),
    ...(relay?.features?.includes(RELAY_TOOLS_ON_DEMAND) ? [RELAY_TOOLS_ON_DEMAND] : []),
    ...(relay?.features?.includes(RELAY_REPLY_TARGETS) ? [RELAY_REPLY_TARGETS] : []),
    ...(relay?.features?.includes("relay_media_in") ? ["relay_media_in"] : []),
    ...(relay?.features?.includes("relay_media_in") && relay.features.includes(RELAY_HISTORY_MEDIA) ? [RELAY_HISTORY_MEDIA] : []),
    // History documents apply wherever history media does, which includes guest
    // delivery without relay_history_media; hasHistoryDocuments decides per request.
    ...(relay?.features?.includes("relay_media_in") && relay.features.includes(RELAY_HISTORY_DOCUMENTS) ? [RELAY_HISTORY_DOCUMENTS] : []),
    ...(relay?.features?.includes("relay_media_in") && relay.features.includes(RELAY_MEDIA_ANY_DOCUMENT) ? [RELAY_MEDIA_ANY_DOCUMENT] : []),
    ...(relay?.features?.includes("relay_media_in") && relay.features.includes(RELAY_MEDIA_VIDEO) ? [RELAY_MEDIA_VIDEO] : []),
    ...(relay?.features?.includes("relay_media_in") && relay.features.includes(RELAY_MEDIA_VIDEO) && relay.features.includes(RELAY_MEDIA_LARGE) ? [RELAY_MEDIA_LARGE] : []),
    ...(rich ? ["relay_rich_messages",
      ...(relay?.features?.includes("relay_media_out") ? ["relay_media_out"] : []),
      ...(relay?.features?.includes(RELAY_MENTIONABLE) ? [RELAY_MENTIONABLE] : [])] : [])];
  return { kinds: switches.compact ? ["answer", "compact"] : ["answer"],
    features: switches.owner_tools && relay?.features?.includes(RELAY_OWNER_TOOLS)
      ? [...features, RELAY_OWNER_TOOLS] : features };
}
