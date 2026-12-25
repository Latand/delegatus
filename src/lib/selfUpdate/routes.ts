/* The Update surface's routes (#2007). They live here, where their tests
   import them: a route module may export only the documented route fields.

   Every mutating route asks what the Viewer's other operator-only routes ask
   (the setup guide's health check, designation): the request must be
   same-origin (`rejectCrossOrigin`, the perimeter) and must not come from an
   agent (`requireOperatorAuthority` refuses any caller presenting the
   conversation capability the registry issued it). An update or a restart is
   the operator's alone. */
import { NextResponse, type NextRequest } from "next/server";

import { INTERNAL_SERVICE_HEADER, internalServiceClaim } from "@/lib/agent/callerClaims";
import { operatorBrowserRequest, requireOperatorAuthority } from "@/lib/agent/operatorAuthority";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/capabilityHeader";
import { operatorLocale } from "@/lib/operator/settings";
import { validUpdateId } from "@/lib/orchestrator/deployerGrant";
import { requestSession } from "@/lib/team/sessions";
import { existingTeamStore } from "@/lib/team/store";
import { currentLegatusExecution } from "@/lib/orchestrator/legatusExecution";
import { rejectCrossOrigin } from "@/lib/sameOrigin";

import { DIALOG_WRITER, type AutoWriter } from "./auto";
import { selfUpdateService, snapshotFailure, snapshotStream } from "./instance";
import { refuse, type ActionResult } from "./service";
import { CHECKOUT_STEPS, type CheckoutStepName } from "./types";

function operatorGate(request: NextRequest): NextResponse | null {
  const rejection = rejectCrossOrigin(request);
  if (rejection) return rejection;
  const operator = requireOperatorAuthority(request);
  return operator.ok ? null : NextResponse.json({ error: operator.error }, { status: operator.status });
}

const noStore = { "cache-control": "no-store" };

/* A refusal answers `code` (worded by the surface in the operator's
   language), `error` (the same in English, for API readers) and `detail`
   (machine output), with the snapshot and any CI verdict. Successful
   manual updates can also carry the names of failing optional checks. */
async function answer(result: ActionResult): Promise<NextResponse> {
  const snapshot = result.ok && result.replaySnapshot ? result.replaySnapshot : await selfUpdateService().observe();
  if (result.ok) {
    return NextResponse.json(result.optionalCheckFailures ? { ...snapshot, optionalCheckFailures: result.optionalCheckFailures } : snapshot,
      { status: 202, headers: noStore });
  }
  return NextResponse.json({
    error: result.error, code: result.code, ...(result.detail ? { detail: result.detail } : {}),
    ...(result.green ? { green: result.green } : {}), snapshot,
  }, { status: result.status, headers: noStore });
}

/* A malformed request is refused before anything is read. */
function invalid(code: "bad-key" | "bad-role" | "confirm-required", error: string): NextResponse {
  return NextResponse.json({ error, code }, { status: 400, headers: noStore });
}

async function body(request: NextRequest): Promise<Record<string, unknown>> {
  try {
    const parsed = await request.json() as unknown;
    return parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/* Reading the snapshot is open like the Viewer's other reads, but opening
   the surface also starts a check (network: ls-remote, fetch), and that
   stays behind the same gate as POST /check. */
function mayStartCheck(request: Request): boolean {
  if (new URL(request.url).searchParams.get("readOnly") === "1") return false;
  return rejectCrossOrigin(request as NextRequest) === null && requireOperatorAuthority(request).ok;
}

/* The work in progress is read only for a reader that shows it; the Viewer's
   background feed asks with `work=0` and never starts that reading (#2594). */
function wantsWork(request: Request): boolean {
  return new URL(request.url).searchParams.get("work") !== "0";
}

export async function getSnapshot(request: Request): Promise<NextResponse> {
  const service = selfUpdateService();
  if (mayStartCheck(request)) service.ensureChecked();
  try {
    return NextResponse.json(wantsWork(request) ? await service.observe() : await service.snapshot(), { headers: noStore });
  } catch (error) {
    return NextResponse.json(snapshotFailure(error), { status: 503, headers: noStore });
  }
}

export function getEvents(request: Request): Response {
  const service = selfUpdateService();
  if (mayStartCheck(request)) service.ensureChecked();
  return new Response(snapshotStream(service, request.signal, { work: wantsWork(request) }), {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
    },
  });
}

export async function postCheck(request: NextRequest): Promise<NextResponse> {
  const refused = operatorGate(request);
  if (refused) return refused;
  const service = selfUpdateService();
  const snapshot = await service.snapshot();
  if (snapshot.mode === "unsupported") return answer(refuse(409, "cannot-check", "This install cannot check for updates"));
  if (snapshot.busy === "update") return answer(refuse(409, "busy-update", "An update is running"));
  void service.check();
  return answer({ ok: true });
}

export async function postAuto(request: NextRequest): Promise<NextResponse> {
  const refused = operatorGate(request);
  if (refused) return refused;
  const input = await body(request);
  if (input.choice === "deploy-now" || input.choice === "keep-waiting") {
    if (typeof input.decisionId !== "string") return invalid("bad-key", "decisionId is required");
    return answer(await selfUpdateService().decideDrain(input.decisionId, input.choice));
  }
  if (typeof input.enabled !== "boolean") {
    return NextResponse.json({ error: "enabled must be a boolean", code: "bad-enabled" }, { status: 400, headers: noStore });
  }
  const requestId = typeof input.clientRequestId === "string" && input.clientRequestId.length > 0 ? input.clientRequestId : undefined;
  return answer(await selfUpdateService().setAuto(input.enabled, autoWriter(request, input.writer), requestId));
}

const WRITER_CONVERSATION = /^[A-Za-z0-9_-]{1,128}$/;

/* Who switched. The dialog is the operator. The `auto_updates` MCP tool
   decides its caller's authority itself (the Delegatus seat or the operator's
   own session) and names that caller as `writer`; the name is read only from
   a request carrying the MCP server's verified service tag, so a page or a
   script that writes one into the body is still recorded as the operator. */
function autoWriter(request: NextRequest, claimed: unknown): AutoWriter {
  const legatus = currentLegatusExecution();
  if (legatus) return { kind: "seat", conversationId: legatus.designation.conversationId, via: "mcp" };
  const service = internalServiceClaim(request, { readOnly: true });
  if (service.claim !== "valid" || service.service !== "mcp") return DIALOG_WRITER;
  const writer = claimed && typeof claimed === "object" ? claimed as Record<string, unknown> : {};
  const conversationId = typeof writer.conversationId === "string" && WRITER_CONVERSATION.test(writer.conversationId) ? writer.conversationId : null;
  return writer.kind === "seat" && conversationId
    ? { kind: "seat", conversationId, via: "mcp" }
    : { kind: "operator", conversationId, via: "mcp" };
}

/** `{ key, retry? }`: `key` is the browser's id for this one press, so a
    repeated POST of the same press is the same deployment. */
export async function postUpdate(request: NextRequest): Promise<NextResponse> {
  const refused = operatorGate(request);
  if (refused) return refused;
  const input = await body(request);
  const key = typeof input.key === "string" ? input.key : "";
  if (!/^[A-Za-z0-9-]{1,64}$/.test(key)) return invalid("bad-key", "key must be 1–64 letters, digits or dashes");
  const service = selfUpdateService();
  return answer(input.retry === true ? await service.retry() : await service.startUpdate(key));
}

/** Starts or opens the deployer for the failed update displayed by the panel. */
export async function postAgent(request: NextRequest): Promise<NextResponse> {
  const rejection = rejectCrossOrigin(request);
  if (rejection) return rejection;
  const ownerBrowser = () => {
    if (request.headers.has(VIEWER_SPAWN_CAPABILITY_HEADER) || request.headers.has(INTERNAL_SERVICE_HEADER)
      || !operatorBrowserRequest(request)) return false;
    try {
      return !existingTeamStore()?.hasActiveOwner() || requestSession(request)?.member.role === "owner";
    } catch { return false; }
  };
  const denied = () => NextResponse.json({ error: "A signed-in owner browser session is required" }, { status: 403, headers: noStore });
  if (!ownerBrowser()) return denied();
  const { updateId } = await body(request);
  if (!validUpdateId(updateId)) return NextResponse.json({ code: "stale-update", error: "A failed update id is required" }, { status: 409, headers: noStore });
  const { viewerTitleLocale } = await import("@/lib/agent/spawnCommand");
  if (!ownerBrowser()) return denied();
  const language = viewerTitleLocale(operatorLocale(), request.headers.get("accept-language"));
  const result = await selfUpdateService().startUpdateAgent(updateId, language, ownerBrowser);
  if (!ownerBrowser()) return denied();
  if (result.ok && "conversationId" in result) {
    return NextResponse.json({ state: result.state, conversationId: result.conversationId }, { status: result.state === "live" ? 200 : 202, headers: noStore });
  }
  return answer(result);
}

/** `{ role: "web" | "runtime-host", confirm }`. The runtime host drops the
    agents it supervises, so its restart carries the surface's confirmation. */
export async function postRestart(request: NextRequest): Promise<NextResponse> {
  const refused = operatorGate(request);
  if (refused) return refused;
  const input = await body(request);
  if (input.role !== "web" && input.role !== "runtime-host") {
    return invalid("bad-role", "role must be web or runtime-host");
  }
  if (input.role === "runtime-host" && input.confirm !== true) {
    return invalid("confirm-required", "Restarting the runtime host needs {\"confirm\":true}");
  }
  return answer(await selfUpdateService().restart(input.role));
}

export function getStepLog(step: string): Response {
  if (!(CHECKOUT_STEPS as readonly string[]).includes(step)) return new Response("Unknown step\n", { status: 404 });
  const text = selfUpdateService().stepLog(step as CheckoutStepName);
  return new Response(text ?? "", { headers: { "content-type": "text/plain; charset=utf-8", ...noStore } });
}

export async function postInstallAction(request: NextRequest): Promise<NextResponse> {
  const refused = operatorGate(request);
  if (refused) return refused;
  return answer(await selfUpdateService().performInstallAction());
}
