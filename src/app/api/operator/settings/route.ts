import { NextRequest, NextResponse } from "next/server";

import {
  isOperatorLocale,
  isTimeZone,
  readOperatorSettings,
  updateOperatorSettingsFromRequest,
  type OperatorSettingsUpdate,
  type OperatorSettings,
} from "@/lib/operator/settings";
import { forgeCommitAccountStatus, resolveForgeCommitAccount, type CommitAccountStatus } from "@/lib/git/forgeCommitAccount";
import { diskCleanerEnvironment, diskCleanerMode, type DiskCleanerOverride } from "@/lib/cleaner/mode";
import { clearBackoff } from "@/lib/maintenance/passLedger";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { keysOwnerRequest } from "@/lib/keys/access";
import { TeamError } from "@/lib/team/members";
import { isHumanActor, teamActor } from "@/lib/team";
import { notifyLegatus } from "@/lib/monitor/seatAgenda";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store" };

/** The operator's interface language and time zone
    (docs/design/orchestrator-reports.md §4.2). */
export interface OperatorSettingsResponse extends OperatorSettings {
  ok: true;
  commitAccount: CommitAccountStatus;
  /** What the disk cleaner does now: the switch, lowered by the environment. */
  diskCleanerMode: "on" | "dry-run" | "off";
  /** What the service environment forces on the disk cleaner, over the switch. */
  diskCleanerEnvironment: DiskCleanerOverride | null;
}

export async function GET(request: Request): Promise<NextResponse> {
  const settings = readOperatorSettings();
  if (settings.protectCommitEmail?.value === true && new URL(request.url).searchParams.get("refreshCommitAccount") === "1") {
    await resolveForgeCommitAccount({ forceRefresh: true });
  }
  return NextResponse.json(response(readOperatorSettings()), { headers });
}

function response(settings: OperatorSettings): OperatorSettingsResponse {
  return { ok: true, ...settings, commitAccount: forgeCommitAccountStatus(), diskCleanerEnvironment: diskCleanerEnvironment(process.env),
    diskCleanerMode: diskCleanerMode(process.env) ?? "off" };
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
  const diskCleaner = record?.diskCleaner;
  const protectCommitEmail = record?.protectCommitEmail;
  const shapeOk = !!record
    && (locale === undefined || isOperatorLocale(locale))
    && (source === undefined || source === "chosen" || source === "detected")
    && (timeZone === undefined || isTimeZone(timeZone))
    && (commitAttribution === undefined || typeof commitAttribution === "boolean")
    && (legatusEnabled === undefined || typeof legatusEnabled === "boolean")
    && (diskCleaner === undefined || typeof diskCleaner === "boolean")
    && (protectCommitEmail === undefined || typeof protectCommitEmail === "boolean")
    && (locale !== undefined || timeZone !== undefined || commitAttribution !== undefined || legatusEnabled !== undefined
      || diskCleaner !== undefined || protectCommitEmail !== undefined);
  if (!shapeOk) {
    return NextResponse.json({ error: "INVALID_REQUEST", message: "locale (en or uk) with an optional source (chosen or detected), a timeZone, a boolean commitAttribution, a boolean legatusEnabled, a boolean diskCleaner or a boolean protectCommitEmail is required" }, { status: 400, headers });
  }
  const ownerRequired = () => NextResponse.json({ error: "operator_only", message: "only the operator may change Legatus decisions" }, { status: 403, headers });
  if (typeof legatusEnabled === "boolean" && !keysOwnerRequest(request)) return ownerRequired();
  const update: OperatorSettingsUpdate = {
    ...(isOperatorLocale(locale) ? { locale } : {}),
    ...(source === "chosen" || source === "detected" ? { source } : {}),
    ...(typeof timeZone === "string" ? { timeZone } : {}),
    ...(typeof commitAttribution === "boolean" ? { commitAttribution } : {}),
    ...(typeof diskCleaner === "boolean" ? { diskCleaner } : {}),
    ...(typeof protectCommitEmail === "boolean" ? { protectCommitEmail } : {}),
  };
  let updated: OperatorSettings | null;
  try {
    updated = await updateOperatorSettingsFromRequest(() => {
      if (typeof legatusEnabled !== "boolean") return update;
      const actor = teamActor(request);
      if (!isHumanActor(actor) || !keysOwnerRequest(request)) {
        throw new TeamError("operator_only", "only the operator may change Legatus decisions", 403);
      }
      return { ...update, legatus: { enabled: legatusEnabled, changedBy: actor } };
    });
  } catch (error) {
    if (error instanceof TeamError && error.code === "operator_only") return ownerRequired();
    throw error;
  }
  if (!updated) {
    return NextResponse.json({ error: "INTERNAL_ERROR", message: "could not persist the setting" }, { status: 500, headers });
  }
  if (legatusEnabled === true) {
    try { notifyLegatus(); }
    catch { console.error("[seat tick] Legatus settings wake deferred"); }
  }
  // Switching the cleaner back on asks for a pass now, past any error back-off.
  if (diskCleaner === true) clearBackoff("disk-cleaner");
  return NextResponse.json(response(updated), { headers });
}
