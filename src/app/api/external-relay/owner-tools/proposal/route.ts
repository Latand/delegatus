import { NextRequest, NextResponse } from "next/server";
import { ownerToolsProposalInput, ownerToolsProposerAuthority, proposeOwnerToolsSwitch } from "@/lib/externalRelay/ownerToolsSwitch";
import { refusedHere, relayRouteError } from "@/lib/externalRelay/routeGuard";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { isStagingMode } from "@/lib/staging";

/** An agent's proposal to change the owner-tools switch (clone-telegram-hands.md D0); nothing changes here. */
export async function POST(req: NextRequest) {
  const rejection = rejectCrossOrigin(req);
  if (rejection) return rejection;
  if (isStagingMode()) return NextResponse.json({ error: "staging" }, { status: 409 });
  try {
    const { conversation, check } = ownerToolsProposerAuthority(req);
    const input = ownerToolsProposalInput.safeParse(await req.json());
    if (!input.success) return refusedHere();
    return NextResponse.json(proposeOwnerToolsSwitch(input.data.state, conversation, check), { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return relayRouteError(error); }
}
