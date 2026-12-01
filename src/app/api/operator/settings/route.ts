import { NextRequest, NextResponse } from "next/server";

import {
  isOperatorLocale,
  isTimeZone,
  readOperatorSettings,
  updateOperatorSettings,
  type OperatorSettings,
} from "@/lib/operator/settings";
import { forgeCommitAccountStatus, resolveForgeCommitAccount, type CommitAccountStatus } from "@/lib/git/forgeCommitAccount";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { keysOwnerRequest } from "@/lib/keys/access";
import { teamActor } from "@/lib/team";
import { notifyLegatus } from "@/lib/monitor/seatAgenda";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store" };

/** The operator's interface language and time zone
    (docs/design/orchestrator-reports.md §4.2). */
export interface OperatorSettingsResponse extends OperatorSettings {
  ok: true;
  commitAccount: CommitAccountStatus;
}

export async function GET(request: Request): Promise<NextResponse> {
  if (new URL(request.url).searchParams.get("refreshCommitAccount") === "1") {
    await resolveForgeCommitAccount({ forceRefresh: true });
  }
  return NextResponse.json({ ok: true, ...readOperatorSettings(), commitAccount: forgeCommitAccountStatus() } satisfies OperatorSettingsResponse, { headers });
}

/** The client's write: the toggle sends `{ locale, source: "chosen" }`, a
    client with nothing stored sends what it shows as `detected`, and every
    client reports its time zone. A detected language never replaces a chosen
    one; the store enforces that. */
export async function PUT(request: NextRequest): Promise<NextResponse> {
  const rejection = rejectCrossOrigin(request);
  if (rejection) { rejection.headers.set("Cache-Control", "no-store"); return rejection; }
  let payload: unknown = null;
  try {
    payload = await request.json();
  } catch {
    // fall through to the shape check
  }
  const record = payload && typeof payload === "object" && !Array.isArray(payload) ? payload as Record<string, unknown> : null;
  const locale = record?.locale;
  const source = record?.source;
  const timeZone = record?.timeZone;
  const commitAttribution = record?.commitAttribution;
  const legatusEnabled = record?.legatusEnabled;
  const shapeOk = !!record
    && (locale === undefined || isOperatorLocale(locale))
    && (source === undefined || source === "chosen" || source === "detected")
    && (timeZone === undefined || isTimeZone(timeZone))
    && (commitAttribution === undefined || typeof commitAttribution === "boolean")
    && (legatusEnabled === undefined || typeof legatusEnabled === "boolean")
    && (locale !== undefined || timeZone !== undefined || commitAttribution !== undefined || legatusEnabled !== undefined);
  if (!shapeOk) {
    return NextResponse.json({ error: "INVALID_REQUEST", message: "provide locale, timeZone, commitAttribution or legatusEnabled with its expected type" }, { status: 400, headers });
  }
  let legatus: Parameters<typeof updateOperatorSettings>[0]["legatus"];
  if (typeof legatusEnabled === "boolean") {
    if (!keysOwnerRequest(request)) return NextResponse.json({ error: "operator_only", message: "only the operator may change Legatus decisions" }, { status: 403, headers });
    const actor = teamActor(request);
    if (actor.kind !== "member" && actor.kind !== "operator") return NextResponse.json({ error: "operator_only" }, { status: 403, headers });
    legatus = { enabled: legatusEnabled, changedBy: actor };
  }
  const updated = updateOperatorSettings({
    ...(isOperatorLocale(locale) ? { locale } : {}),
    ...(source === "chosen" || source === "detected" ? { source } : {}),
    ...(typeof timeZone === "string" ? { timeZone } : {}),
    ...(typeof commitAttribution === "boolean" ? { commitAttribution } : {}),
    ...(legatus ? { legatus } : {}),
  });
  if (!updated) {
    return NextResponse.json({ error: "INTERNAL_ERROR", message: "could not persist the setting" }, { status: 500, headers });
  }
  if (legatus?.enabled) {
    try { notifyLegatus(); }
    catch { console.error("[seat tick] Legatus settings wake deferred"); }
  }
  return NextResponse.json({ ok: true, ...updated, commitAccount: forgeCommitAccountStatus() } satisfies OperatorSettingsResponse, { headers });
}
