import { NextResponse } from "next/server";

import { claudeAccountListed } from "@/lib/accounts/claude";
import { codexAccountListed } from "@/lib/accounts/codex";
import { buildBurndownMonth, MONTH_HISTORY_DAYS, type MonthPayload } from "@/lib/burndownMonth";
import { weeklyHistorySamples } from "@/lib/limitsHistoryStore";
import { readAccountBurndown, readBurndown } from "@/lib/limits";
import type { BurndownPayload } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_ACCOUNT_ID = 200;

/** Burndown history for the quota chart.
    GET /api/limits/history                       the active account of each engine
    GET /api/limits/history?engine=&account=      any listed account of one engine
    Add &view=month for stored weekly windows of that account. */
export async function GET(request: Request): Promise<NextResponse<BurndownPayload | MonthPayload | { error: string }>> {
  const params = new URL(request.url).searchParams;
  const engine = params.get("engine");
  const account = params.get("account");
  const transcriptBackfill = params.get("backfill") !== "stored";
  const month = params.get("view") === "month";
  if (!month && engine === null && account === null) return NextResponse.json(await readBurndown());
  if (engine !== "claude" && engine !== "codex") return NextResponse.json({ error: "engine must be claude or codex" }, { status: 400 });
  if (!account || account.length > MAX_ACCOUNT_ID) return NextResponse.json({ error: "account is required" }, { status: 400 });
  if (month) {
    const listed = engine === "claude" ? claudeAccountListed(account) : codexAccountListed(account);
    if (!listed) return NextResponse.json({ error: "unknown account" }, { status: 404 });
    const now = Math.round(Date.now() / 1000);
    const samples = weeklyHistorySamples(engine, account, now, MONTH_HISTORY_DAYS);
    return NextResponse.json({ engine, accountId: account, ...buildBurndownMonth(samples, now) });
  }
  const payload = await readAccountBurndown(engine, account, { transcriptBackfill });
  if (!payload) return NextResponse.json({ error: "unknown account" }, { status: 404 });
  return NextResponse.json(payload);
}
