import { NextRequest, NextResponse } from "next/server";

import { usesLinkedLegacyState } from "@/lib/onboarding/legacyState";
import { hasRoleOverrides } from "@/lib/roles/store";
import { applyOnboardingPatch, parseOnboardingPatch, readOnboardingMarker, resolveOnboardingMarker, writeOnboardingMarker } from "@/lib/onboarding/marker";
import { DEFAULT_SEAT_TICK_POLICY, seatTickPolicy } from "@/lib/monitor/seatTick";
import { readOrchestratorSeatFile } from "@/lib/orchestrator/seats";
import { loadPipelines } from "@/lib/pipelines/store";
import { wslContext } from "@/lib/projects/wslEnvironment";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { waitForStateLock } from "@/lib/state/lockWait";
import { loadTasksForList } from "@/lib/tasks/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Viewer-written state that marks an upgrade rather than a first run (#1876). */
function existingInstall(): boolean {
  const seats = readOrchestratorSeatFile();
  if (Object.keys(seats.seats).length || Object.keys(seats.pending).length || seats.revocations.length) return true;
  if (loadPipelines().length) return true;
  if (loadTasksForList().length) return true;
  return hasRoleOverrides();
}

/** The setup guide's marker; `marker: null` means it was never decided and the
    guide opens. The seat tick's check interval rides along for the tour's seat
    card, which names it; a tick turned off reads as the shipped interval. The
    host's system rides along for the Accounts step, whose rows differ on Windows. */
export async function GET(): Promise<NextResponse> {
  try {
    const { checkIntervalMs, marker } = await waitForStateLock("onboarding.read", () => ({
      checkIntervalMs: seatTickPolicy()?.checkIntervalMs ?? DEFAULT_SEAT_TICK_POLICY.checkIntervalMs,
      marker: resolveOnboardingMarker(existingInstall),
    }), { waitMs: 2_000 });
    return NextResponse.json({
      marker,
      legacyState: usesLinkedLegacyState(),
      seatTickCheckMinutes: Math.round(checkIntervalMs / 60_000),
      hostPlatform: process.platform,
      ...(wslContext() ? { hostWsl: true } : {}),
    });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}

export async function PUT(req: NextRequest): Promise<NextResponse> {
  const rejection = rejectCrossOrigin(req);
  if (rejection) return rejection;
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
  }
  const patch = parseOnboardingPatch(body);
  if (typeof patch === "string") return NextResponse.json({ error: patch }, { status: 400 });
  try {
    const marker = applyOnboardingPatch(readOnboardingMarker(), patch, new Date().toISOString());
    writeOnboardingMarker(marker);
    return NextResponse.json({ marker });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}
