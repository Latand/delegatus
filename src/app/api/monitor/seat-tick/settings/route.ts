import { releaseControlChange } from "@/lib/release/store";
import { NextRequest, NextResponse } from "next/server";

import { agentRegistry } from "@/lib/agent/registry";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/spawnPolicy";
import { callerConversationId, operatorBrowserRequest } from "@/lib/agent/operatorAuthority";
import {
  changeSeatTickSettings,
  legatusSettingsActor,
  seatNotesIn,
  seatTickSettingsActorCanReach,
  type SeatTickSettingsActor,
  type SeatTickSettingsChange,
} from "@/lib/monitor/seatTickSettings";
import { seatTickSettingsAnswer, seatTickSettingsAnswerCooperatively, type SeatTickSettingsAnswer } from "@/lib/monitor/seatTickSettingsAnswer";
import { kickTurbo, turboAnswer, turboChangeContext, type TurboAnswer } from "@/lib/monitor/turboRuntime";
import { turboNeedsPlan, type TurboChangeContext } from "@/lib/monitor/turbo";
import { activeOrchestratorSeats, canonicalOrchestratorProject, orchestratorSeatFor } from "@/lib/orchestrator/seats";
import { isLegatusProject } from "@/lib/projects/serviceProject";
import { panelOrders, strikeOrdersOf } from "@/lib/decisions/orderReads";
import { statePath } from "@/lib/configDir";
import { ChatDecisionRefusal } from "@/lib/decisions/chatDecision";
import { stateTransactionAsync } from "@/lib/state/sqliteStateStore";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import type { ApiError } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * One project's seat tick, read and changed from the browser (#1681).
 *
 * A thin route over the authoritative module:
 * every rule, every refusal's wording, the redaction and the prompt limit are
 * `applySeatTickSettingsChange`'s, exactly as they are for the
 * `seat_tick_settings` tool. There is no second settings model here. The
 * route also owns the UI-only removal action for legacy lines whose author is
 * unknown, and admits it only for the operator's same-origin browser request.
 *
 * Two properties worth stating:
 *
 * - **The answer is a READ of the record.** A write is followed by
 *   `readSeatTickSettings`, so what comes back is what a later check will
 *   read rather than the echo of what was sent. A change with no fields is a
 *   read, as the tool's is.
 * - **Every change is attributed.** Guarded sub-settings apply their actor rules.
 *   Controls are a capability
 *   (`rotationActor`, #1402): the browser records as `gateway` — the
 *   operator's own session, which is what the board card already calls it — a
 *   caller that named itself with the target project's active seat records as
 *   `manager` with that seat's epoch, and any other identified caller records
 *   as `agent` with its conversation. Nothing in the body can name who made a
 *   change. Instruction authorship separately requires an identified session
 *   or a browser fetch; unverified scripts cannot author lines. The perimeter
 *   is `rejectCrossOrigin`, which runs first on the
 *   write, as it does on every other mutating route here.
 */

function projectFrom(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? canonicalOrchestratorProject(value.trim()) : null;
}

/**
 * The caller's OWN canonical project, resolved the way the tool resolves it
 * (`seat_tick_settings`): the project whose active seat it holds, else the
 * project the registry records it owning. Server records only — a body cannot
 * claim a project.
 *
 * `null` is a real answer and stays one. The tool has a third fallback, the
 * launch directory of the calling PROCESS, which an HTTP request has no
 * standing to resolve; a caller that holds no seat and owns no project has no
 * own project the record can prove, and the card says exactly that by leaving
 * the clause off.
 */
function callerOwnProject(conversationId: string): string | null {
  const seat = activeOrchestratorSeats().find((candidate) => candidate.conversationId === conversationId);
  if (seat?.project) return canonicalOrchestratorProject(seat.project);
  const owned = agentRegistry().conversation(conversationId as `conversation_${string}`)?.projectOwnership?.project;
  return owned ? canonicalOrchestratorProject(owned) : null;
}

/**
 * Who this request is, decided from the request alone.
 *
 * A seat governing its OWN project is the `manager` the record already knows,
 * carrying the epoch of the seat it holds; the same seat naming another
 * project is an `agent` there, and it carries its own project so the board
 * card can say «whose own project is X» (`seatTickSettingsCardText`) — the
 * whole point of attributing a foreign change rather than refusing it.
 */
function settingsActor(req: NextRequest, project: string): SeatTickSettingsActor {
  const conversationId = callerConversationId(req);
  if (!conversationId) return { kind: "gateway", conversationId: null, project: null, seatEpoch: null };
  const legatus = legatusSettingsActor(conversationId);
  if (legatus) return legatus;
  const active = orchestratorSeatFor(project).active ?? null;
  if (active && active.conversationId === conversationId) {
    return { kind: "manager", conversationId, project, seatEpoch: active.seatEpoch };
  }
  const own = callerOwnProject(conversationId);
  return { kind: own && isLegatusProject(own) ? "legatus" : "agent", conversationId, project: own, seatEpoch: null };
}

const NO_STORE = { "Cache-Control": "no-store" };

function scopeRefusal() {
  return NextResponse.json({ error: "Legatus cannot reach this project's tick settings" }, { status: 403, headers: NO_STORE });
}

/** Turbo beside the record (docs/design/turbo-mode.md §2.1); `preview` only when the dialog asks for it. */
async function withTurbo(answer: SeatTickSettingsAnswer, preview: boolean): Promise<SeatTickSettingsAnswer & { turbo: TurboAnswer }> {
  return { ...answer, turbo: await turboAnswer(answer.project, answer.settings, Date.parse(answer.at) || Date.now(), preview) };
}

/** Closed controls receive the same stored schedule without opening panel stores. */
async function readAnswer(req: NextRequest, project: string, changed: boolean, actor: SeatTickSettingsActor): Promise<SeatTickSettingsAnswer> {
  if (req.nextUrl.searchParams.get("view") === "summary") {
    return seatTickSettingsAnswer(project, changed, actor, { summary: true });
  }
  const answer = { ...await seatTickSettingsAnswerCooperatively(project, changed, actor, req.signal), orders: panelOrders(project) };
  return withTurbo(answer, req.method === "GET" && req.nextUrl.searchParams.get("turboPreview") === "1");
}

const strikeAlone = (strike: ReturnType<typeof strikeOrdersOf>) => stateTransactionAsync(statePath("state.sqlite"), "operator-orders.strike", strike);

export async function GET(req: NextRequest): Promise<NextResponse<SeatTickSettingsAnswer | ApiError>> {
  const project = projectFrom(req.nextUrl.searchParams.get("project"));
  if (!project) return NextResponse.json({ error: "project is required" }, { status: 400 });
  try {
    const actor = settingsActor(req, project);
    if (!seatTickSettingsActorCanReach(actor, project)) return scopeRefusal();
    const answer = await readAnswer(req, project, false, actor);
    if (!seatTickSettingsActorCanReach(actor, project)) return scopeRefusal();
    return NextResponse.json(answer, { headers: NO_STORE });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "seat tick settings are unreadable" }, { status: 500 });
  }
}

export async function PUT(req: NextRequest): Promise<NextResponse<SeatTickSettingsAnswer | ApiError>> {
  const rejection = rejectCrossOrigin(req);
  if (rejection) return rejection;
  let body: Record<string, unknown>;
  try {
    const parsed = (await req.json()) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    body = parsed as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
  }
  const project = projectFrom(body.project);
  if (!project) return NextResponse.json({ error: "project is required" }, { status: 400 });

  /* Handed through unchecked and untyped on purpose: the module below is the
     one place that decides what each field may be, and it names the field and
     the rule in the refusal it returns. */
  const change: SeatTickSettingsChange = {};
  if (body.autonomy !== undefined) change.autonomy = body.autonomy as SeatTickSettingsChange["autonomy"];
  if (body.turbo !== undefined) change.turbo = body.turbo as SeatTickSettingsChange["turbo"];
  if (body.release !== undefined) change.release = body.release as SeatTickSettingsChange["release"];
  if (body.autoRotate !== undefined) change.autoRotate = body.autoRotate as SeatTickSettingsChange["autoRotate"];
  if (body.maintenance !== undefined) change.maintenance = body.maintenance as SeatTickSettingsChange["maintenance"];
  if (body.curation !== undefined) change.curation = body.curation as SeatTickSettingsChange["curation"];
  if (body.enabled !== undefined) change.enabled = body.enabled as boolean;
  if (body.wakeIntervalMinutes !== undefined) change.wakeIntervalMinutes = body.wakeIntervalMinutes as number | null;
  if (body.reason !== undefined) change.reason = body.reason as string | null;
  if (body.monitorPrompt !== undefined) change.monitorPrompt = body.monitorPrompt as string | null;
  if (body.noteOrigin !== undefined) change.noteOrigin = body.noteOrigin as SeatTickSettingsChange["noteOrigin"];
  if (body.noteSource !== undefined) change.noteSource = body.noteSource as string;
  if (body.clearUnknownInstructions !== undefined && typeof body.clearUnknownInstructions !== "boolean") {
    return NextResponse.json({ error: "clearUnknownInstructions must be a boolean" }, { status: 400 });
  }
  if (body.replaceOtherInstructions !== undefined && typeof body.replaceOtherInstructions !== "boolean") {
    return NextResponse.json({ error: "replaceOtherInstructions must be a boolean" }, { status: 400 });
  }
  /* Converted exactly as the tool converts it: an expiry is offered in minutes
     from now, because that is the form the caller decided in. */
  if (body.untilMinutes !== undefined) {
    const minutes = body.untilMinutes;
    if (minutes === null) change.until = null;
    else if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0) {
      return NextResponse.json({ error: "untilMinutes must be a positive number of minutes, or null for a setting that stands until it is changed" }, { status: 400 });
    } else {
      change.until = new Date(Date.now() + minutes * 60_000).toISOString();
    }
  }

  try {
    /* Inside the try: attribution reads the seat file, and an unreadable one
       must answer as a failure rather than as an uncaught throw. */
    const actor = settingsActor(req, project);
    if (!seatTickSettingsActorCanReach(actor, project)) return scopeRefusal();
    if (change.autonomy?.proactive?.enabled === true
      && (actor.kind !== "gateway" || !operatorBrowserRequest(req) || req.headers.has(VIEWER_SPAWN_CAPABILITY_HEADER))) {
      return NextResponse.json({ error: "only the operator browser may enable proactive autonomy" }, { status: 403 });
    }
    if (body.clearUnknownInstructions === true) {
      if (actor.kind !== "gateway" || !operatorBrowserRequest(req) || req.headers.has(VIEWER_SPAWN_CAPABILITY_HEADER)) {
        return NextResponse.json({ error: "only the operator browser can remove instructions with unknown authors" }, { status: 403 });
      }
      change.clearUnknownInstructions = true;
    }
    if (body.replaceOtherInstructions === true) {
      if (actor.kind !== "gateway" || !operatorBrowserRequest(req) || req.headers.has(VIEWER_SPAWN_CAPABILITY_HEADER)) {
        return NextResponse.json({ error: "only the operator browser can replace other authors’ instructions" }, { status: 403 });
      }
      change.replaceOtherInstructions = true;
    }
    if (body.removeSeatNotes !== undefined) {
      if (actor.kind !== "gateway" || !operatorBrowserRequest(req) || req.headers.has(VIEWER_SPAWN_CAPABILITY_HEADER)) {
        return NextResponse.json({ error: "only the operator browser can remove seat notes" }, { status: 403 });
      }
      change.removeSeatNotes = body.removeSeatNotes as SeatTickSettingsChange["removeSeatNotes"];
    }
    if (body.removeNoteLines !== undefined) {
      if (actor.kind !== "gateway" || !operatorBrowserRequest(req) || req.headers.has(VIEWER_SPAWN_CAPABILITY_HEADER)) {
        return NextResponse.json({ error: "only the operator browser can remove lines of the standing note" }, { status: 403 });
      }
      change.removeNoteLines = body.removeNoteLines as SeatTickSettingsChange["removeNoteLines"];
    }
    const struck = body.strikeOrders;
    if (struck !== undefined) {
      if (actor.kind !== "gateway" || !operatorBrowserRequest(req) || req.headers.has(VIEWER_SPAWN_CAPABILITY_HEADER)) {
        return NextResponse.json({ error: "only the operator browser can strike out orders" }, { status: 403 });
      }
      if (!Array.isArray(struck) || !struck.length || struck.length > 200 || struck.some(id => typeof id !== "string")) {
        return NextResponse.json({ error: "strikeOrders must be a list of order ids" }, { status: 400 });
      }
    }
    const strike = struck === undefined ? undefined : strikeOrdersOf(project, struck as string[], new Date().toISOString());
    if (Object.keys(change).length === 0) {
      if (strike) await strikeAlone(strike);
      const answer = await readAnswer(req, project, strike !== undefined, actor);
      if (!seatTickSettingsActorCanReach(actor, project)) return scopeRefusal();
      return NextResponse.json(answer, { headers: NO_STORE });
    }
    const instructionActor = actor.kind === "gateway" && (req.headers.has(VIEWER_SPAWN_CAPABILITY_HEADER) || !operatorBrowserRequest(req))
      ? { ...actor, kind: "unidentified" as const } : actor;
    /* Paid credits spend money: approved only from the operator's own browser,
       never by a script that merely named no conversation. */
    const turboRaw = change.turbo as Record<string, unknown> | undefined;
    if (turboRaw && typeof turboRaw === "object" && turboRaw.credits === true
      && (actor.kind !== "gateway" || !operatorBrowserRequest(req) || req.headers.has(VIEWER_SPAWN_CAPABILITY_HEADER))) {
      return NextResponse.json({ error: "only the operator's own browser can approve paid credits" }, { status: 403 });
    }
    if (change.turbo !== undefined && actor.kind === "gateway"
      && (!operatorBrowserRequest(req) || req.headers.has(VIEWER_SPAWN_CAPABILITY_HEADER))) {
      return NextResponse.json({ error: "only the operator's own browser or the identified project seat may change Turbo" }, { status: 403 });
    }
    let turbo: TurboChangeContext | undefined;
    if (turboNeedsPlan(change.turbo)) {
      try { turbo = turboChangeContext(project); }
      catch (error) { return NextResponse.json({ error: `the project's account bindings are unreadable: ${error instanceof Error ? error.message : "unknown"}` }, { status: 503 }); }
    }
    /* One transaction, unless the settings were moved out of the state database. */
    const besideSettings = seatNotesIn(statePath("state.sqlite"));
    const applied = changeSeatTickSettings(project, change, { at: new Date().toISOString(), actor, instructionActor, ...(turbo ? { turbo } : {}) }, undefined, besideSettings ? strike : undefined);
    if (!applied.ok) return applied.code === "workspace_forbidden" ? scopeRefusal() : NextResponse.json({ error: applied.error }, { status: 400 });
    if (strike && !besideSettings) await strikeAlone(strike);
    if (change.release) releaseControlChange(project, change.release, actor, applied.settings.updatedAt!);
    /* The switch runs off the request path; the answer returns at once. */
    if (change.turbo !== undefined) void kickTurbo(project);
    if (!seatTickSettingsActorCanReach(actor, project)) return scopeRefusal();
    const answer = await readAnswer(req, project, true, actor);
    if (!seatTickSettingsActorCanReach(actor, project)) return scopeRefusal();
    return NextResponse.json({ ...answer, ...(applied.notes ? { notes: applied.notes } : {}) }, { headers: NO_STORE });
  } catch (error) {
    if (error instanceof ChatDecisionRefusal) return NextResponse.json({ error: error.message }, { status: 409 });
    return NextResponse.json({ error: error instanceof Error ? error.message : "seat tick settings could not be written" }, { status: 500 });
  }
}
