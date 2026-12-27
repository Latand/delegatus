import { conversationWorkspacePrincipal } from "@/lib/team/workspacePrincipal";
import { agentRegistry, readConversationEntry } from "@/lib/agent/registry";
import { teamActor } from "@/lib/team/actor";
import { workspaceRoute, requestWorkspaceScope } from "@/lib/team/workspaceRoute";
import { resolveSeatProject } from "@/lib/orchestrator/seatProjectIdentity";
import { ProjectNameRefusal } from "@/lib/projects/nameResolution";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";

import { NextRequest, NextResponse } from "next/server";

import { readOrchestratorSeatStore } from "@/lib/orchestrator/seatStore";
import { canonicalProject } from "@/lib/projects/aliases";
import { isCanonicalProjectId } from "@/lib/projects/identity";
import { requireOperatorAuthority } from "@/lib/agent/operatorAuthority";
import { viewerMcpRegistered } from "@/lib/agent/spawnPolicy";
import { executeOrchestratorSeatRequest, productionSeatCommandDependencies, reconcileOrchestratorSeatLaunch, seatRequestAdmission, seatTransitionBlocker } from "@/lib/orchestrator/seatCommand";
import type { SeatTransitionBlocker } from "@/lib/orchestrator/seatRecords";
import { deputiesForSeatIn, deputyConversationRefsIn, readDeputyFileOrNull, type OrchestratorDeputy, type RetiredDeputyRef } from "@/lib/orchestrator/deputies";
import { seatDeputyView, type SeatDeputyView } from "@/lib/orchestrator/deputyView";
import { allSeatConversationsIn, orchestratorSeatIn, orchestratorSeatSlotFor, previousOrchestratorSeatsIn, seatTaskLookup, type OrchestratorSeat, type PreviousOrchestratorSeat, type SeatConversations, type SeatNotesTask } from "@/lib/orchestrator/seats";
import { currentSeatFailure, type SeatHostObservation } from "@/lib/orchestrator/seatFailure";
import type { ViewerConversationId } from "@/lib/accounts/migration/contracts";
import { loadTasksForList } from "@/lib/tasks/store";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import type { ApiError } from "@/lib/types";

import { seatTickSettingsAnswer, type SeatTickSettingsAnswer } from "@/lib/monitor/seatTickSettingsAnswer";
import { seatRecoveryAlarmView } from "@/lib/monitor/seatRecoveryAlarmRead";
import { peekSeatTickState } from "@/lib/monitor/seatTickState";
import type { SeatRecoveryAlarmView } from "@/lib/orchestrator/seatRecoveryAlarm";

import { productionIncumbentDependencies } from "./status/incumbent";

/* The board draft's Orchestrator confirm surface (designate + inject) and its
   status read. Everything with behavior lives in
   `@/lib/orchestrator/seatCommand` — a route module may export only the
   documented route fields, so the logic sits where its tests can import it. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface SeatStatus {
  project: string;
  displayName: string;
  seat: OrchestratorSeat | null;
  pending: OrchestratorSeat | null;
  /** What the pending intent waits on and whether it may be closed; owners only. */
  pendingBlocker: SeatTransitionBlocker | null;
  /** The latest terminal failure still needing attention. Its durable history
      remains available after host recovery or a later successful designation. */
  lastFailure: SeatFailure | null;
  settledFailureRequestId: string | null;
  hostObservation: SeatHostObservation | null;
  /** The standing block on the active seat's recovery, as the operator reads it. Owners only. */
  recoveryAlarm: SeatRecoveryAlarmView | null;
  /** Whether the active seat's transcript is still on disk; false invites a
      resume or a replacement from the same draft surface. */
  exists: boolean;
  viewerMcpRegistered: boolean;
  /** The seats that held the project before this one, newest first (#1841),
      each with the task that keeps its notes. */
  previous: PreviousSeatRow[];
  /** The task that keeps the CURRENT seat's notes, with its title and whether
      it has notes at all (#1841). Carried on the answer because the phone's
      seat screens and the collapsed strip name the live seat without holding
      the project's task list. */
  currentTask: SeatNotesTask | null;
  /** Every conversation ANY project's seat record names (#1841), from the same
      read. A surface that spans projects — the Overview's board — keeps seat conversations out of its rows wherever they are seated, and a
      seat of another project is no more a task than this project's is. Null
      when the record could not be read, which hides nothing. */
  all: SeatConversations | null;
  /** The active seat's deputies, the live one and the newest ended ones;
      absent when it has none, so an answer without them is unchanged. */
  deputies?: SeatDeputyView[];
  /** The tick's stored schedule and recorded state in the closed switch's own
      summary shape, so the card's first frame shows the toggle without waiting
      for its own request, which then only refreshes it. Owner reads only, as
      the settings route is; absent without a seat or when it cannot be read. */
  tick?: SeatTickSettingsAnswer;
}

/** The project-less read (`?scope=all`): the Overview names no project, so it
    is answered with the cross-project seat conversations alone. */
interface SeatConversationsAnswer {
  all: SeatConversations | null;
}

interface PreviousSeatRow extends PreviousOrchestratorSeat {
  title: string | null;
  taskId: string | null;
  /** Whether that task carries notes; a seat with none draws no Notes control. */
  hasNotes: boolean;
}

interface SeatFailure {
  error: string;
  clientRequestId: string;
  seatEpoch: number;
  conversationId: string | null;
  predecessorConversationId?: string | null;
  designatedAt: string;
  terminalizedAt: string;
  automaticReplacement?: { conversationId: string; seatEpoch: number };
}

function panelSeats() {
  // These read-only selectors use slots, revocations and history. Serializing
  // their answer never mutates the store's shared snapshot.
  return readOrchestratorSeatStore(["slots", "revocations", "history"]).file;
}

async function workspaceGET(req: NextRequest): Promise<NextResponse<SeatStatus | SeatConversationsAnswer | ApiError | { unchanged: true; tick?: SeatTickSettingsAnswer }>> {
  return withViewerOperation("seat.panel", async () => {
  let project = req.nextUrl.searchParams.get("project")?.trim() ?? "";
  let displayName = project;
  const cwd = req.nextUrl.searchParams.get("cwd")?.trim() || undefined;
  if (req.nextUrl.searchParams.get("scope")?.trim() === "all") {
    return NextResponse.json({ all: requestWorkspaceScope(req)?.owner === false ? null : withDeputyRefs(allSeatConversationsIn(panelSeats()), readDeputyFileOrNull()) });
  }
  if (!project) return NextResponse.json({ error: "project is required" }, { status: 400 });
  try {
    ({ project, displayName } = resolveSeatProject(project, cwd, undefined, isCanonicalProjectId(canonicalProject(project))
      ? { reconcileExistingSeats: false, includeActiveSeats: false }
      : {}));
  }
  catch (error) {
    // Historical unknown keys remain readable while their identity is unproven.
    if (!(error instanceof ProjectNameRefusal)) throw error;
    if (error.details.code !== "unknown_project") return NextResponse.json({ error: error.message, ...error.details }, { status: 400 });
  }
  const home = process.env.HOME?.trim() || os.homedir();
  /* ONE read of the seat record for the whole answer. Every part of it — this
     project's seat, the seats that held it before, and the conversations every
     OTHER project's seat names — comes out of the same parse: this is a poll,
     and three readers of one document would re-read and re-parse it three
     times per tick for one answer. */
  const record = await seatRecordReconciled(project);
  const deputyFile = readDeputyFileOrNull();
  const deputies = deputyFile?.deputies ?? null;
  const { active, pending, history } = orchestratorSeatIn(record, project);
  const failed = [...history].reverse().find((entry) => entry.seat.intent.error !== null);
  const failure: SeatFailure | null = failed ? {
    error: failed.seat.intent.error ?? "",
    clientRequestId: failed.seat.intent.clientRequestId,
    seatEpoch: failed.seat.seatEpoch,
    conversationId: failed.seat.conversationId,
    predecessorConversationId: failed.seat.predecessorConversationId ?? null,
    designatedAt: failed.seat.designatedAt,
    terminalizedAt: failed.terminalizedAt,
    ...(failed.seat.intent.automaticReplacement ? { automaticReplacement: failed.seat.intent.automaticReplacement } : {}),
  } : null;
  let hostObservation: SeatHostObservation | null = null;
  // Only a still-current failure needs the targeted host read; healthy polls
  // and failures superseded by a successful designation keep their cheap read.
  if (active?.conversationId && currentSeatFailure(failure, active)) {
    const observedAt = new Date().toISOString();
    try {
      const liveness = await productionIncumbentDependencies.liveness(active.conversationId as ViewerConversationId);
      if (liveness) hostObservation = { conversationId: active.conversationId, seatEpoch: active.seatEpoch, hostState: liveness.hostState, observedAt };
    } catch { /* Unknown liveness cannot clear a failure. The next poll retries. */ }
  }
  const retired = previousOrchestratorSeatsIn(record, project);
  /* The task store is read only when there is a seat to find notes for. A
     failed read leaves the rows without notes; the seat answer still stands. */
  let tasks: ReturnType<typeof loadTasksForList> = [];
  if (retired.length || active) {
    try { tasks = loadTasksForList(); } catch { tasks = []; }
  }
  const seatDeputies = active?.conversationId && deputies
    ? deputiesForSeatIn(deputies, active.conversationId).map(seatDeputyView)
    : [];
  const taskForSeat = seatTaskLookup(tasks, project);
  const previous: PreviousSeatRow[] = retired.map((seat) => {
    const task = taskForSeat(seat);
    return { ...seat, title: task?.title ?? null, taskId: task?.taskId ?? null, hasNotes: task?.hasNotes ?? false };
  });
  const tick = active && requestWorkspaceScope(req)?.owner !== false ? seatTickSeed(project) : null;
  /* Only an owner is offered the replacement, and the alarm's counts are read
     only when a block is recorded for this very seat. */
  let recoveryAlarm: SeatRecoveryAlarmView | null = null;
  if (active?.conversationId && requestWorkspaceScope(req)?.owner !== false) {
    try {
      recoveryAlarm = seatRecoveryAlarmView({ project, state: peekSeatTickState(project), seat: active, registry: agentRegistry(), projectName: displayName, now: Date.now() });
    } catch { /* An unreadable alarm shows nothing here; the board card still stands. */ }
  }
  let pendingBlocker: SeatTransitionBlocker | null = null;
  if (pending && pending.intent.error === null && requestWorkspaceScope(req)?.owner !== false) {
    try { pendingBlocker = seatTransitionBlocker(pending, productionSeatCommandDependencies); }
    catch { /* An unreadable launch offers no close; the next poll asks again. */ }
  }
  const status: SeatStatus = {
    project, displayName,
    seat: active,
    pending,
    pendingBlocker,
    lastFailure: currentSeatFailure(failure, active, hostObservation) ? failure : null,
    settledFailureRequestId: failure?.clientRequestId ?? null,
    hostObservation,
    recoveryAlarm,
    exists: active !== null && (active.path === null || fs.existsSync(active.path)),
    viewerMcpRegistered: viewerMcpRegistered(home, cwd),
    previous,
    currentTask: active ? taskForSeat(active) : null,
    all: requestWorkspaceScope(req)?.owner === false ? null : withDeputyRefs(allSeatConversationsIn(record), deputyFile),
    /* docs/design/ghost-seat.md §5: the seat's feed draws each deputy's block
       from these, and the seat head and card point at the live one. */
    ...(seatDeputies.length ? { deputies: seatDeputies } : {}),
  };
  const freshTick = tick ? { tick } : {};
  const base = req.headers.get("x-delegatus-seat-base");
  if (base !== null && requestWorkspaceScope(req)?.owner !== false) {
    const revision = createHash("sha256").update(JSON.stringify(status)).digest("hex");
    const headers = { "x-delegatus-seat-revision": revision, "cache-control": "private, no-store", vary: "x-delegatus-seat-base" };
    if (revision === base) return NextResponse.json({ unchanged: true as const, ...freshTick }, { headers });
    return NextResponse.json({ ...status, ...freshTick }, { headers });
  }
  return NextResponse.json({ ...status, ...freshTick });
  });
}

/** The tick's summary without its journal: settings and the persisted row only,
    so the poll stays cheap. An unreadable record leaves the card on its own
    request instead of failing the seat answer. */
function seatTickSeed(project: string): SeatTickSettingsAnswer | null {
  try {
    return seatTickSettingsAnswer(project, false, { kind: "gateway", conversationId: null, project: null, seatEpoch: null }, { summary: true, skipJournal: true });
  } catch {
    return null;
  }
}

/**
 * The seat record, with this project's designation brought up to date with the
 * launch it rests on.
 *
 * Only a designation that still WAITS on a launch costs anything: a pending
 * spawn intent, or a seat activated on an accepted launch whose transcript has
 * not appeared. Those are the two records that used to stay as they were until
 * somebody posted to the seat route again, so the pane read «creating» for as
 * long as it was open while the task card said the launch had failed. Every
 * other read is the one parse it always was.
 */
async function seatRecordReconciled(project: string): Promise<ReturnType<typeof panelSeats>> {
  const record = panelSeats();
  const { active, pending } = orchestratorSeatIn(record, project);
  const waiting = (pending?.intent.mode === "spawn" && pending.intent.error === null)
    || (active?.intent.mode === "spawn" && active.path === null && active.conversationId !== null);
  if (!waiting) return record;
  try {
    await reconcileOrchestratorSeatLaunch(project);
  } catch (error) {
    /* A busy store or a registry that could not be read changes nothing: the
       record is answered as it stands and the next poll asks again. */
    console.warn("[orchestrator seat] the designation could not be reconciled", error instanceof Error ? error.name : "unknown");
    return record;
  }
  return panelSeats();
}

/** The seat record's conversations with every deputy's beside them (trimmed
    ones included, from what their records left on file), so the
    task bands and lists leave a seat's parallel self out with the seat. An
    unreadable deputy file, or one with no deputy, adds nothing. */
function withDeputyRefs(all: SeatConversations | null, file: { deputies: readonly OrchestratorDeputy[]; retired: readonly RetiredDeputyRef[] } | null): (SeatConversations & { deputies?: { conversationIds: string[]; paths: string[] } }) | null {
  if (!all) return null;
  const refs = file ? deputyConversationRefsIn(file.deputies, file.retired) : null;
  return refs && (refs.conversationIds.length || refs.paths.length) ? { ...all, deputies: refs } : all;
}

async function workspacePOST(req: NextRequest): Promise<NextResponse<Record<string, unknown> | ApiError>> {
  const rejection = rejectCrossOrigin(req);
  if (rejection) return NextResponse.json({ ...await rejection.json(), admission: "refused" }, { status: rejection.status });
  /* Designation is operator-only for the same reason the legacy record's is:
     every manager gate keys off "is this a designated conversation", so a
     worker able to seat itself would inherit the manager surface in one move.
     Checked before the body is read; a refusal changes nothing. */
  const operator = requireOperatorAuthority(req);
  if (!operator.ok) {
    return NextResponse.json({ error: operator.error, admission: "refused" }, { status: operator.status });
  }
  const caller = teamActor(req);
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "invalid JSON", admission: "refused" }, { status: 400 });
  }
  const admission = caller.kind === "agent"
    ? { workspace: conversationWorkspacePrincipal((id: string) => agentRegistry().conversation(id as `conversation_${string}`), caller.conversationId) ?? undefined }
    : seatRequestAdmission(req, caller);
  const result = await executeOrchestratorSeatRequest(body, undefined, null, admission);
  return NextResponse.json(result.body, { status: result.status });
}

/** Which conversation holds the seat, and nothing else. A cold screen can open
    the chat on this answer while the full status is still being read: it takes
    one seat slot and one registry record, resolves no names, reconciles no
    launch and starts no scan. `path` is the conversation's current transcript,
    which outlives the path recorded when the seat was taken. */
async function seatIdentityGET(req: NextRequest): Promise<NextResponse> {
  return withViewerOperation("seat.identity", async () => {
    const headers = { "cache-control": "private, no-store" };
    const { searchParams } = req.nextUrl;
    const project = canonicalProject(searchParams.get("project")?.trim() ?? "");
    if (searchParams.size !== 2 || searchParams.get("view") !== "identity" || !isCanonicalProjectId(project)) {
      return NextResponse.json({ error: "a durable project key is required" }, { status: 400, headers });
    }
    const compact = (seat: OrchestratorSeat | null) => seat && {
      project, conversationId: seat.conversationId, path: seat.path, seatEpoch: seat.seatEpoch, state: seat.state,
      mandate: "", intent: { mode: seat.intent.mode, clientRequestId: seat.intent.clientRequestId },
    };
    const { active, pending } = orchestratorSeatSlotFor(project);
    const seat = compact(active);
    if (seat?.conversationId) {
      try {
        const target = await readConversationEntry({ conversationId: seat.conversationId }, AbortSignal.any([req.signal, AbortSignal.timeout(2_000)]));
        if (target.kind === "ready") Object.assign(seat, { conversationId: target.id, path: target.path });
      } catch { /* The recorded identity still names the seat; the entry read answers for itself. */ }
    }
    return NextResponse.json({ project, seat, pending: compact(pending), exists: seat !== null, state: pending ? "pending" : seat ? "ready" : "vacant" }, { headers });
  });
}

export const GET = workspaceRoute("/api/orchestrator/seat", (request: NextRequest) =>
  request.nextUrl.searchParams.has("view") ? seatIdentityGET(request) : workspaceGET(request));

export const POST = workspaceRoute("/api/orchestrator/seat", workspacePOST);
