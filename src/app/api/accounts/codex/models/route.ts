import { NextRequest, NextResponse } from "next/server";
import { activeCodexAccountId, listCodexAccounts } from "@/lib/accounts/codex";
import { askCliForModeOffer, usableCodexCatalog } from "@/lib/accounts/codexPersistent";
import { allowedAccountIdsForProject } from "@/lib/accounts/projectBindings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const named = request.nextUrl.searchParams.get("account")?.trim();
  const project = request.nextUrl.searchParams.get("project")?.trim();
  const allowed = project ? allowedAccountIdsForProject(project, "codex") : null;
  /* `*` is every account the caller may read, for a setting that names none. */
  const requested = named === "*" ? null : named || (project ? null : activeCodexAccountId());
  const accounts = listCodexAccounts().filter(account => (!requested || account.id === requested)
    && (allowed === null || allowed.includes(account.id)));
  if (requested && !accounts.length) return NextResponse.json({ error: "Codex account was not found in the requested pool" }, { status: 404 });
  await askCliForModeOffer(accounts);
  return NextResponse.json({ accounts: accounts.map(account => ({ id: account.id, label: account.label,
    models: usableCodexCatalog(account.home) })) });
}
