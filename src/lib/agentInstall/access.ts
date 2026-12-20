import { NextResponse, type NextRequest } from "next/server";

import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/capabilityHeader";
import { operatorBrowserRequest } from "@/lib/agent/operatorAuthority";
import { agentInstallCommand, hostPlatformOf } from "@/lib/onboarding/agentInstallCommands";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { accessKeyWithheld } from "@/lib/team";

import { installHost, installOffer } from "./service";
import type { InstallProgram } from "./sources";

/*
 * Who may start, read and stop an install (docs/design/onboarding-v2.md §4.3
 * item 8 and §12.4, "What the route answers under each gate"). The Viewer
 * downloads a vendor's code and runs it as the user, so the start is the
 * owner's own press in a Delegatus page and nothing else:
 *
 * - the perimeter first: a cross-origin request is rejected;
 * - no agent: a caller presenting any spawn capability, valid or not, answers
 *   403, and so does anything that is not a verified browser session;
 * - on a team install, a member answers 403: they see the row's state and no
 *   Install button;
 * - a staging release answers 409, and so does a Viewer in a container, with
 *   the command to run on the host.
 */

const NO_STORE = { "Cache-Control": "no-store" };

export function installJson<T>(body: T, status = 200): NextResponse<T> {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

/** The refusal for a caller that is no Delegatus page, or null. */
export function installPageGate(req: NextRequest): NextResponse | null {
  const rejection = rejectCrossOrigin(req);
  if (rejection) return rejection;
  if (req.headers.has(VIEWER_SPAWN_CAPABILITY_HEADER) || !operatorBrowserRequest(req)) {
    return installJson({ error: "programs are installed only from a Delegatus page", code: "operator_only" }, 403);
  }
  return null;
}

/** Whether the page belongs to the owner of the install; a team member's does not. */
export function installOwner(req: NextRequest): boolean {
  return !accessKeyWithheld(req);
}

/** The refusal for a caller who may not start or stop an install, whatever the host is. */
export function installActorGate(req: NextRequest): NextResponse | null {
  const page = installPageGate(req);
  if (page) return page;
  return installOwner(req) ? null : installJson({ error: "only the owner can install a program", code: "owner_required" }, 403);
}

/** The refusal of a host that runs no installer, or null. A host that shows a command instead answers with it for the named program. */
export function installHostGate(program: InstallProgram | null): NextResponse | null {
  const host = installHost();
  const offer = installOffer(true, host);
  if (offer.mode === "button") return null;
  const command = program && offer.mode === "command" ? agentInstallCommand(program, hostPlatformOf(host.platform)).command : null;
  return installJson({ error: "this Delegatus cannot install a program here", code: offer.reason === "platform" ? "unsupported_platform" : offer.reason, ...(command ? { command } : {}) }, 409);
}
