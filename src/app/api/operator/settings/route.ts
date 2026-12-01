import { NextRequest, NextResponse } from "next/server";

import {
  isOperatorLocale,
  isTimeZone,
  readOperatorSettings,
  updateOperatorSettings,
  type OperatorSettings,
} from "@/lib/operator/settings";
import { forgeCommitAccountStatus, resolveForgeCommitAccount, type CommitAccountStatus } from "@/lib/git/forgeCommitAccount";
import { diskCleanerEnvironment, diskCleanerMode, type DiskCleanerOverride } from "@/lib/cleaner/mode";
import { clearBackoff } from "@/lib/maintenance/passLedger";
import { rejectCrossOrigin } from "@/lib/sameOrigin";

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
  if (new URL(request.url).searchParams.get("refreshCommitAccount") === "1") {
    await resolveForgeCommitAccount({ forceRefresh: true });
  }
  return NextResponse.json(response(readOperatorSettings()), { headers });
}

function response(settings: OperatorSettings): OperatorSettingsResponse {
  return { ok: true, ...settings, commitAccount: forgeCommitAccountStatus(), diskCleanerEnvironment: diskCleanerEnvironment(process.env),
    diskCleanerMode: diskCleanerMode(process.env, settings.diskCleaner?.value !== false) ?? "off" };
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
  const diskCleaner = record?.diskCleaner;
  const shapeOk = !!record
    && (locale === undefined || isOperatorLocale(locale))
    && (source === undefined || source === "chosen" || source === "detected")
    && (timeZone === undefined || isTimeZone(timeZone))
    && (commitAttribution === undefined || typeof commitAttribution === "boolean")
    && (diskCleaner === undefined || typeof diskCleaner === "boolean")
    && (locale !== undefined || timeZone !== undefined || commitAttribution !== undefined || diskCleaner !== undefined);
  if (!shapeOk) {
    return NextResponse.json({ error: "INVALID_REQUEST", message: "locale (en or uk) with an optional source (chosen or detected), a timeZone, a boolean commitAttribution or a boolean diskCleaner is required" }, { status: 400, headers });
  }
  const updated = updateOperatorSettings({
    ...(isOperatorLocale(locale) ? { locale } : {}),
    ...(source === "chosen" || source === "detected" ? { source } : {}),
    ...(typeof timeZone === "string" ? { timeZone } : {}),
    ...(typeof commitAttribution === "boolean" ? { commitAttribution } : {}),
    ...(typeof diskCleaner === "boolean" ? { diskCleaner } : {}),
  });
  if (!updated) {
    return NextResponse.json({ error: "INTERNAL_ERROR", message: "could not persist the setting" }, { status: 500, headers });
  }
  // Switching the cleaner back on asks for a pass now, past any error back-off.
  if (diskCleaner === true) clearBackoff("disk-cleaner");
  return NextResponse.json(response(updated), { headers });
}
