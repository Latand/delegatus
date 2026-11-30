import { NextRequest, NextResponse } from "next/server";

import { activeClaudeAccountId, claudeManagedEnvironment, listClaudeAccounts } from "@/lib/accounts/claude";
import { claudeModelCatalogFor, registerStoredClaudeModelCatalogs } from "@/lib/agent/claudeModels";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The Claude models one account may run, as its installed Claude Code lists
    them. `models` is empty while none is known (the pickers then offer the
    reviewed rows) and for a provider account, whose endpoint names its own. */
export async function GET(request: NextRequest) {
  const requested = request.nextUrl.searchParams.get("account")?.trim() || activeClaudeAccountId();
  const account = listClaudeAccounts().find((candidate) => candidate.id === requested);
  if (!account) return NextResponse.json({ error: "Claude account was not found" }, { status: 404 });
  if (account.provider || !account.authPresent) return NextResponse.json({ accountId: account.id, capturedAt: null, models: [] });
  const catalog = await claudeModelCatalogFor(account.home, claudeManagedEnvironment(account.home));
  /* A launch may have kept a newer list in another process. */
  registerStoredClaudeModelCatalogs();
  return NextResponse.json({ accountId: account.id, capturedAt: catalog?.capturedAt ?? null, models: catalog?.models ?? [] });
}
