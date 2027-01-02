import { NextRequest, NextResponse } from "next/server";
import { companionBody, companionFailure, companionOperator, companionStarter, companionSessionOwner } from "@/lib/voiceCompanion/http";
import { companionSessions } from "@/lib/voiceCompanion/server";
import { resumeCursorValid, BROWSER_DROP_CAUSES, type CompanionCommand, type ConnectionEpisode, type DropCause, type DropDiagnostic, type ReconnectRecord, type ResumeCursor } from "@/lib/voiceCompanion/contract";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store" };
const id = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{1,200}$/.test(value);
const durationValid = (ms: number) => Number.isSafeInteger(ms) && ms >= 0 && ms <= 86_400_000;
const episodeValid = (value: unknown): value is ConnectionEpisode => !!value && typeof value === "object" && !Array.isArray(value)
  && durationValid((value as ConnectionEpisode).ms)
  && [null, "voice", "operator"].includes((value as ConnectionEpisode).speaking);
const dropValid = (value: unknown): value is DropDiagnostic => !!value && typeof value === "object" && !Array.isArray(value)
  && Object.keys(value).every(key => key === "cause" || key === "episode")
  && BROWSER_DROP_CAUSES.includes((value as DropDiagnostic).cause)
  && ((value as DropDiagnostic).episode === undefined || episodeValid((value as DropDiagnostic).episode));

/** Only operator browser actions reach session controls. Provider tool events,
 * final usage and transcripts have no browser-write route. */
export async function POST(req: NextRequest) {
  const denied = companionOperator(req); if (denied) return denied;
  try {
    const body = await companionBody(req, 100_000);
    const service = companionSessions();
    const owns = (sessionId: string) => {
      const session = service.storage.read().sessions[sessionId];
      if (!session) throw new Error("SESSION_UNAVAILABLE");
      companionSessionOwner(req, session);
    };
    if (body.action === "start") {
      if (typeof body.project !== "string" || !["en", "uk"].includes(body.locale as string) || typeof body.sdp !== "string" || !id(body.requestId)
        || (body.resume !== undefined && !id(body.resume))) throw new Error("INVALID_REQUEST");
      if (body.cursor !== undefined && (!body.resume || !resumeCursorValid(body.cursor))) throw new Error("INVALID_REQUEST");
      const reconnect = body.reconnect as ReconnectRecord | undefined;
      if (reconnect !== undefined && (!body.resume || !reconnect || typeof reconnect !== "object" || Array.isArray(reconnect) || reconnect.tier !== 2
        || !Number.isSafeInteger(reconnect.attempts) || reconnect.attempts < 1 || reconnect.attempts > 8 || typeof reconnect.automatic !== "boolean"
        || !Number.isSafeInteger(reconnect.noticedToStartMs) || reconnect.noticedToStartMs < 0 || reconnect.noticedToStartMs > 86_400_000)) throw new Error("INVALID_REQUEST");
      if (body.drop !== undefined && (!body.resume || !dropValid(body.drop))) throw new Error("INVALID_REQUEST");
      const previous = Object.values(service.storage.read().sessions).find(session => session.mintRequestId === body.requestId);
      if (previous) companionSessionOwner(req, previous);
      /* A reconnect continues only the caller's own call. */
      if (typeof body.resume === "string") owns(body.resume);
      return NextResponse.json(await service.start({ project: body.project, locale: body.locale as "en" | "uk", sdp: body.sdp, requestId: body.requestId,
        startedBy: companionStarter(req), ...(typeof body.resume === "string" ? { resume: body.resume } : {}), ...(body.cursor ? { cursor: body.cursor as ResumeCursor } : {}), ...(body.drop ? { drop: body.drop as DropDiagnostic } : {}), ...(reconnect ? { reconnect } : {}), ...(typeof body.timeZone === "string" ? { timeZone: body.timeZone } : {}) }), { status: 201, headers });
    }
    if (body.action === "close" && id(body.requestId) && body.sessionId === undefined) {
      const session = Object.values(service.storage.read().sessions).find(row => row.mintRequestId === body.requestId);
      if (session) companionSessionOwner(req, session);
      await service.closeRequest(body.requestId); return NextResponse.json({ ok: true }, { headers });
    }
    if (!id(body.sessionId)) throw new Error("INVALID_REQUEST");
    owns(body.sessionId);
    if (body.action === "close") {
      /* A browser whose media or network failed says so: the call dropped, and it is offered back. */
      if (body.reason !== undefined && body.reason !== "transport") throw new Error("INVALID_REQUEST");
      if (body.cause !== undefined && (body.reason !== "transport" || !BROWSER_DROP_CAUSES.includes(body.cause as typeof BROWSER_DROP_CAUSES[number]))) throw new Error("INVALID_REQUEST");
      const episode = body.episode;
      if (episode !== undefined && (body.reason !== "transport" || !episodeValid(episode))) throw new Error("INVALID_REQUEST");
      await service.close(body.sessionId, body.reason === "transport" ? "transport" : "operator", body.cause as DropCause | undefined, episode as ConnectionEpisode | undefined);
    }
    else if (body.action === "context") {
      if (body.project !== null && (typeof body.project !== "string" || !body.project.trim() || body.project.length > 200)) throw new Error("INVALID_REQUEST");
      await service.context(body.sessionId, body.project as string | null);
    }
    else if (body.action === "command") {
      const value = body.command;
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("INVALID_REQUEST");
      const command = value as CompanionCommand;
      if (command.type === "confirmation") {
        if (!id(command.proposalId) || command.via !== "tap" || !["send", "cancel"].includes(command.decision)) throw new Error("INVALID_REQUEST");
      } else if (command.type === "episode") {
        if (!episodeValid(command) || (command.episodeId !== undefined && !id(command.episodeId))) throw new Error("INVALID_REQUEST");
      } else if (command.type === "poll-recovered") {
        if (!id(command.episodeId) || !durationValid(command.ms) || !Number.isSafeInteger(command.failures) || command.failures < 1) throw new Error("INVALID_REQUEST");
      } else if (command.type === "cut") {
        if (!id(command.cutId) || !resumeCursorValid(command.cursor)) throw new Error("INVALID_REQUEST");
      } else if (command.type === "hands-free") {
        if (typeof command.enabled !== "boolean") throw new Error("INVALID_REQUEST");
      } else if (command.type === "mute") { if (typeof command.muted !== "boolean") throw new Error("INVALID_REQUEST"); }
      else if (command.type === "interrupt") { if (!id(command.responseId) || (command.cutId !== undefined && !id(command.cutId))) throw new Error("INVALID_REQUEST"); }
      else throw new Error("INVALID_REQUEST");
      await service.command(body.sessionId, command);
    } else throw new Error("INVALID_REQUEST");
    return NextResponse.json({ ok: true }, { headers });
  } catch (error) { return companionFailure(error); }
}

export async function GET(req: NextRequest) {
  const denied = companionOperator(req); if (denied) return denied;
  try {
    const sessionId = req.nextUrl.searchParams.get("sessionId");
    const after = Number(req.nextUrl.searchParams.get("after") ?? 0);
    if (!id(sessionId) || !Number.isSafeInteger(after) || after < 0) throw new Error("INVALID_REQUEST");
    const service = companionSessions();
    const view = req.nextUrl.searchParams.get("view");
    const stored = service.storage.read().sessions[sessionId];
    /* A retained call whose state row is gone opens from its journal, under the owner the journal recorded. */
    const session = stored ?? (view === "transcript" ? service.admission.records.journalSession(sessionId) : null);
    if (!session) throw new Error("SESSION_UNAVAILABLE");
    companionSessionOwner(req, session);
    if (view === "transcript") {
      if (!stored) return NextResponse.json({ sessionId, ...service.transcriptRecord(sessionId, true) }, { headers });
      // Opening an ended call is also its bounded report reconciliation path.
      // The shared event path speaks only while the provider call is active.
      await service.events(sessionId, after);
      return NextResponse.json({ sessionId, ...service.transcriptRecord(sessionId), usage: service.storage.usageFor(sessionId) }, { headers });
    }
    return NextResponse.json({ events: await service.events(sessionId, after), usage: service.storage.usageFor(sessionId) }, { headers });
  } catch (error) { return companionFailure(error); }
}
