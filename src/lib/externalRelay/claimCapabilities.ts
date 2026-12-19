import { RELAY_DM_TASK_CHOICES, RELAY_OWNER_TOOLS, RELAY_SERVICE_STATUS, RELAY_TOOLS_ON_DEMAND } from "./protocol";
import { offersRelayServiceStatus } from "./serviceStatus";
import { RELAY_HISTORY_MEDIA, RELAY_MEDIA_ANY_DOCUMENT, RELAY_MEDIA_LARGE, RELAY_MEDIA_VIDEO } from "./mediaInputValidation";
import { readRelaySwitches } from "./switches";
import type { PairedRelay } from "./store";

/* What a claim offers. Kept apart from the poller so the runtime host's
   standby claimer (standby.ts) advertises exactly what the Viewer does
   without loading the runner. */
/** Enable only after the paired service releases guest-only isolated routing. */
export const ISOLATED_GUEST_REQUESTERS_ENABLED = false;
/** What this install implements of the optional parts of v1 (§A.2 rule 11). */
export const CLAIM_FEATURES = ["requester_context", "relay_tool_calls", "relay_tool_actions", "request_deadline", "relay_guest_answers",
  ...(ISOLATED_GUEST_REQUESTERS_ENABLED ? ["relay_isolated_requesters"] : [])];
export function relayClaimCapabilities(relay?: Pick<PairedRelay, "features">) {
  const switches = readRelaySwitches();
  const rich = switches.rich_media && relay?.features?.includes("relay_rich_messages");
  const features = [...CLAIM_FEATURES,
    ...(relay?.features?.includes(RELAY_DM_TASK_CHOICES) ? [RELAY_DM_TASK_CHOICES] : []),
    ...(offersRelayServiceStatus(relay) ? [RELAY_SERVICE_STATUS] : []),
    ...(relay?.features?.includes(RELAY_TOOLS_ON_DEMAND) ? [RELAY_TOOLS_ON_DEMAND] : []),
    ...(relay?.features?.includes("relay_media_in") ? ["relay_media_in"] : []),
    ...(relay?.features?.includes("relay_media_in") && relay.features.includes(RELAY_HISTORY_MEDIA) ? [RELAY_HISTORY_MEDIA] : []),
    ...(relay?.features?.includes("relay_media_in") && relay.features.includes(RELAY_MEDIA_ANY_DOCUMENT) ? [RELAY_MEDIA_ANY_DOCUMENT] : []),
    ...(relay?.features?.includes("relay_media_in") && relay.features.includes(RELAY_MEDIA_VIDEO) ? [RELAY_MEDIA_VIDEO] : []),
    ...(relay?.features?.includes("relay_media_in") && relay.features.includes(RELAY_MEDIA_VIDEO) && relay.features.includes(RELAY_MEDIA_LARGE) ? [RELAY_MEDIA_LARGE] : []),
    ...(rich ? ["relay_rich_messages", ...(relay?.features?.includes("relay_media_out") ? ["relay_media_out"] : [])] : [])];
  return { kinds: switches.compact ? ["answer", "compact"] : ["answer"],
    features: switches.owner_tools && relay?.features?.includes(RELAY_OWNER_TOOLS)
      ? [...features, RELAY_OWNER_TOOLS] : features };
}
