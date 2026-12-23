import { NextRequest } from "next/server";
import { requireOperatorAuthority } from "@/lib/agent/operatorAuthority";
import { scheduleProjectMemoryImport } from "@/lib/memory/importController";
import { memorySource, projectMemoryTrial, selectMemorySource, selectProjectMemorySource, validMemoryProject } from "@/lib/memory/source";
import { memoryImportFailure, memoryImportStatus, memorySyncState } from "@/lib/memory/importStatus";
import { memoryImportAdmissionHold, memoryImportUndo } from "@/lib/memory/importState";
import { setMemorySyncInterval, validSyncInterval } from "@/lib/memory/importSync";
import { activeOrchestratorSeatsOrUnknown, orchestratorSeatForOrUnknown } from "@/lib/orchestrator/seats";
import { canonicalProject } from "@/lib/projects/aliases";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import type { MemorySourceView } from "@/lib/memory/viewTypes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** A place for the import to run. An unreadable seat store answers true: nothing is held back on a guess. */
function installationHasOrchestrator(): boolean {
  const seats = activeOrchestratorSeatsOrUnknown();
  return seats === null || seats.length > 0;
}

function hasSeat(project: string) {
  return Boolean(orchestratorSeatForOrUnknown(project)?.active);
}

function sourceView(project?: string) {
  const source = memorySource(project);
  const trial = projectMemoryTrial(project);
  const includeImport = !project || trial && !trial.undo && !trial.failed;
  const status = includeImport ? memoryImportStatus(project) : null;
  const sync = source.choice === "engines" ? memorySyncState() : null;
  const failure = memoryImportFailure(project);
  const admission = status ? memoryImportAdmissionHold(project) : null;
  const undo = status ? memoryImportUndo(project) : null;
  const imported = status ? { ...status, ...(admission ? { admission } : {}), ...(undo ? { undo } : {}) } : null;
  const body: MemorySourceView = {
    ...source, project, orchestrator: project ? hasSeat(project) : installationHasOrchestrator(),
    ...(trial && !trial.failed ? { trial: { id: trial.source.importId!, startedAt: trial.source.importStartedAt!,
      previousChoice: trial.previous?.source === "engines" ? "engines" : null, drainedAt: trial.source.drainedAt,
      ...(trial.undo ? { undo: { at: trial.undo.at, by: trial.undo.by } } : {}) } } : {}),
    ...(imported ? { import: imported } : {}), ...(sync ? { sync } : {}), ...(failure ? { lastFailure: failure } : {}),
  };
  return Response.json(body, { headers: { "Cache-Control": "no-store" } });
}

export async function GET(request: Request) {
  const project = new URL(request.url).searchParams.get("project");
  if (project != null && !validMemoryProject(project)) return Response.json({}, { status: 400 });
  return sourceView(project ? canonicalProject(project) : undefined);
}

export async function PUT(request: NextRequest) {
  const rejection = rejectCrossOrigin(request); if (rejection) return rejection;
  const authority = requireOperatorAuthority(request);
  if (!authority.ok) return Response.json({ error: authority.error }, { status: authority.status });
  let body: unknown;
  try { body = await request.json(); } catch { return Response.json({}, { status: 400 }); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return Response.json({}, { status: 400 });
  const { source, syncIntervalHours, project, undo } = body as Record<string, unknown>;
  const sync = project === undefined && source === undefined && undo === undefined && validSyncInterval(syncIntervalHours);
  const reverseInstallation = project === undefined && source === "engines" && undo === undefined && syncIntervalHours === undefined;
  const start = source === "delegatus" && undo === undefined;
  const revert = source === undefined && typeof undo === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(undo);
  if (!sync && !reverseInstallation && (!validMemoryProject(project) || syncIntervalHours !== undefined || !(start || revert))) return Response.json({}, { status: 400 });
  try {
    // The periodic sync's interval (memory-source-switch.md §4.9); 0 turns it off.
    if (sync) {
      setMemorySyncInterval(syncIntervalHours);
      return sourceView();
    }
    if (reverseInstallation) {
      const error = await selectMemorySource("engines");
      return error ? Response.json({ error }, { status: 409 }) : sourceView();
    }
    if (!validMemoryProject(project)) return Response.json({}, { status: 400 });
    const key = canonicalProject(project);
    const error = await selectProjectMemorySource(key, revert ? undo : null, () => hasSeat(key));
    if (!error && start) void scheduleProjectMemoryImport(key);
    return error ? Response.json({ error }, { status: 409 }) : sourceView(key);
  } catch { return Response.json({ error: "write_failed" }, { status: 500 }); }
}
