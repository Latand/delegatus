import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { applyOwnerToolsProposal, ownerToolsProposalId, previewOwnerToolsProposal } from "@/lib/externalRelay/ownerToolsSwitch";
import { requesterBrowserAuthority } from "@/lib/externalRelay/requesterEnrolmentHttp";
import { readRelayStore } from "@/lib/externalRelay/store";
import { guardRelayRoute, refusedHere, relayRouteError } from "@/lib/externalRelay/routeGuard";

/*
 * The installation owner's side of D0 (clone-telegram-hands.md §5): read an
 * agent's owner-tools proposal and approve it, with the same browser
 * authority that approves trusted-requester proposals.
 */
const noStore = { headers: { "Cache-Control": "no-store" } };
const commandSchema = z.strictObject({ confirmed: z.literal(true), proposalId: ownerToolsProposalId });

export async function GET(req: NextRequest) {
  const refusal = guardRelayRoute(req);
  if (refusal) return refusal;
  const authorize = requesterBrowserAuthority(req);
  try {
    authorize(readRelayStore());
    const id = ownerToolsProposalId.safeParse(req.nextUrl.searchParams.get("proposal"));
    return id.success ? NextResponse.json(previewOwnerToolsProposal(id.data, authorize), noStore) : refusedHere();
  } catch (error) { return relayRouteError(error); }
}

export async function POST(req: NextRequest) {
  const refusal = guardRelayRoute(req);
  if (refusal) return refusal;
  const authorize = requesterBrowserAuthority(req);
  try {
    authorize(readRelayStore());
    const input = commandSchema.safeParse(await req.json());
    if (!input.success) return refusedHere();
    return NextResponse.json(await applyOwnerToolsProposal(input.data.proposalId, authorize), noStore);
  } catch (error) { return relayRouteError(error); }
}
