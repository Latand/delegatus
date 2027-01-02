import { NextRequest, NextResponse } from "next/server";
import { guardRelayRoute } from "@/lib/externalRelay/routeGuard";
import { selectOwnerDestination } from "@/lib/externalRelay/ownerDestination";
import {
  externalRelayRows,
  refreshTargetsForRead,
} from "@/lib/externalRelay/poller";
import {
  publicPending,
  publicRelay,
  readRelayStore,
} from "@/lib/externalRelay/store";
import { canonicalRelayProject } from "@/lib/externalRelay/trustedRequesters";
import { activeOrchestratorSeats, canonicalOrchestratorProject } from "@/lib/orchestrator/seats";
import { operatorLocale } from "@/lib/operator/settings";
import { distinctProjectLabels } from "@/lib/projects/projectName";
import { isLegatusProject } from "@/lib/projects/serviceProject";
import { ownerToolsView } from "@/lib/externalRelay/ownerToolsSwitch";
export const runtime = "nodejs";

/** Projects a relay target can hand the owner's requests to: those with a designated seat. */
function relayProjectOptions(): { project: string; label: string }[] {
  try {
    const projects = activeOrchestratorSeats().map(seat => canonicalOrchestratorProject(seat.project)).filter(project => !isLegatusProject(project));
    return [...distinctProjectLabels(projects.sort(), operatorLocale() ?? "en")]
      .map(([project, label]) => ({ project, label }))
      .sort((a, b) => a.label.localeCompare(b.label));
  } catch {
    return [];
  }
}
export const dynamic = "force-dynamic";
export async function GET(req: NextRequest) {
  const denied = guardRelayRoute(req);
  if (denied) return denied;
  await refreshTargetsForRead();
  const store = readRelayStore();
  const destination = selectOwnerDestination(store.relays);
  return NextResponse.json({
    // A stored key the project has since moved from reads as its current one, so it matches its option.
    relays: store.relays.map(publicRelay).map(relay => ({ ...relay,
      targets: relay.targets.map(target => ({ ...target, project: canonicalRelayProject(target.project) })) })),
    reviewDestination: destination.reason ? { reason: destination.reason } : {
      targetName: destination.relay.targets.find(target => target.id === destination.targetId)!.name,
      installationOwner: destination.installationOwner,
    },
    pending: store.pending.map(publicPending),
    status: externalRelayRows(),
    projects: relayProjectOptions(),
    // The owner-tools switch (clone-telegram-hands.md D0): read-only here; an agent proposes and the owner approves.
    ownerTools: ownerToolsView(),
  });
}
