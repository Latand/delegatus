import type { NextRequest } from "next/server";

import { directOperatorActivityAuthority } from "@/lib/agent/operatorAuthority";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/spawnPolicy";
import { teamActor } from "@/lib/team";
import { existingTeamStore } from "@/lib/team/store";
import type { PatchTaskOptions } from "./commands";

/**
 * The person behind a browser write, for the wait only a person ends
 * (`pendingDecision.ts`). A caller that names a conversation, a Viewer service
 * or no verified session is nobody here, whatever the rest of the route lets
 * it do. "operator" is the solo operator or the team's owner.
 */
export function decisionAuthority(request: Pick<NextRequest, "headers" | "cookies">): PatchTaskOptions["decisionAuthority"] {
  if (request.headers.has(VIEWER_SPAWN_CAPABILITY_HEADER) || !directOperatorActivityAuthority(request).ok) return undefined;
  const actor = teamActor(request);
  if (actor.kind === "operator") return "operator";
  if (actor.kind !== "member") return undefined;
  const member = existingTeamStore()?.member(actor.memberId);
  if (member?.status !== "active") return undefined;
  return member.role === "owner" ? "operator" : "member";
}
