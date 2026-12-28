import { playCue } from "@/lib/audio/app";
import { captionTargetForRequest } from "@/lib/attention/projectBoundary";
import type { AttentionRequestV1 } from "@/lib/attention/types";
import { cleanTitle } from "@/lib/title";

/** How long the notice's caption stays: it is the whole of what the operator
    sees of an agent's request on a desktop, so it outlasts an ordinary toast. */
export const AGENT_NOTICE_MS = 8_000;

/**
 * The notice an agent's request is on a desktop: the cue it rings, with the
 * caption's click naming where it goes. The caption also shows when the sound
 * itself cannot play (sounds off, volume at zero, a voice call), because the
 * agent was told the request was raised. Keyed by the request id, so it rings
 * once however many polls or answers reach it.
 */
export function ringAgentNotice(request: AttentionRequestV1): void {
  playCue({
    cue: "your-move",
    eventId: `attention:${request.id}`,
    obligation: `attention:${request.id}`,
    caption: {
      what: "attention",
      subject: cleanTitle(request.reason, 90) || null,
      target: captionTargetForRequest(request),
      evenSilent: true,
      visibleMs: AGENT_NOTICE_MS,
    },
  });
}
