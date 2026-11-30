import { NextRequest, NextResponse } from "next/server";

import { activeClaudeAccountId, claudeManagedEnvironment, listClaudeAccounts, listSavedClaudeProviderModels } from "@/lib/accounts/claude";
import { claudeModelCatalogFor, claudeProviderCatalogFor, registerStoredClaudeModelCatalogs } from "@/lib/agent/claudeModels";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The models one Claude account may run. A Claude Code account: as its
    installed Claude Code lists them. A provider account: as its endpoint's
    `GET /v1/models` lists them, its configured model first (`provider`).
    `models` is empty while none is known; the pickers then offer the
    reviewed rows. */
export async function GET(request: NextRequest) {
  const requested = request.nextUrl.searchParams.get("account")?.trim() || activeClaudeAccountId();
  const account = listClaudeAccounts().find((candidate) => candidate.id === requested);
  if (!account) return NextResponse.json({ error: "Claude account was not found" }, { status: 404 });
  if (!account.authPresent) return NextResponse.json({ accountId: account.id, provider: Boolean(account.provider), capturedAt: null, models: [] });
  if (account.provider) {
    const catalog = await claudeProviderCatalogFor(account.home, account.provider, () => listSavedClaudeProviderModels(account));
    return NextResponse.json({ accountId: account.id, provider: true, capturedAt: catalog.capturedAt, models: catalog.models });
  }
  const catalog = await claudeModelCatalogFor(account.home, claudeManagedEnvironment(account.home));
  /* A launch may have kept a newer list in another process. */
  registerStoredClaudeModelCatalogs();
  return NextResponse.json({ accountId: account.id, provider: false, capturedAt: catalog?.capturedAt ?? null, models: catalog?.models ?? [] });
}
