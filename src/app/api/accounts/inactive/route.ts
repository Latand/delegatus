import { NextRequest, NextResponse } from "next/server";
import { directOperatorActivityAuthority } from "@/lib/agent/operatorAuthority";
import { internalServiceClaim } from "@/lib/agent/callerClaims";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { AccountMutationBusyError } from "@/lib/accounts/accountMutation";
import { CorruptClaudeAccountsError, UnknownClaudeAccountError } from "@/lib/accounts/claude";
import { CorruptCodexAccountsError, UnknownAccountError } from "@/lib/accounts/codex";
import { DefaultAccountHideRefusedError } from "@/lib/accounts/inactiveAccounts";
import { setEngineAccountInactive } from "@/lib/accounts/manager";

export const runtime = "nodejs";

/**
 * The accounts panel's «Сховати» and «Показати»: hides one account from work or
 * shows it again. Only the operator may change it; bindings, home and sign-in
 * stay as they are.
 */
export async function PATCH(req: NextRequest) {
  const rejected = rejectCrossOrigin(req); if (rejected) return rejected;
  const authority = directOperatorActivityAuthority(req);
  if (!authority.ok) return NextResponse.json({ error: authority.error }, { status: authority.status });
  if (internalServiceClaim(req).claim === "valid") return NextResponse.json({ error: "only the operator may hide or show an account", code: "operator_only" }, { status: 403 });
  let body: { engine?: unknown; accountId?: unknown; inactive?: unknown };
  try { body = await req.json(); } catch { return NextResponse.json({ error: "invalid JSON" }, { status: 400 }); }
  if (!body || (body.engine !== "claude" && body.engine !== "codex") || typeof body.accountId !== "string" || !body.accountId || typeof body.inactive !== "boolean") {
    return NextResponse.json({ error: "engine (claude or codex), accountId and boolean inactive are required", code: "invalid_request" }, { status: 400 });
  }
  const engine = body.engine;
  const accountId = body.accountId;
  const inactive = body.inactive;
  try {
    await setEngineAccountInactive(engine, accountId, inactive);
    return NextResponse.json({ engine, accountId, inactive });
  } catch (error) {
    if (error instanceof DefaultAccountHideRefusedError) return NextResponse.json({ error: error.message, code: "default_account" }, { status: 409 });
    if (error instanceof UnknownClaudeAccountError || error instanceof UnknownAccountError) return NextResponse.json({ error: `unknown ${engine} account`, code: "unknown_account" }, { status: 404 });
    if (error instanceof CorruptClaudeAccountsError || error instanceof CorruptCodexAccountsError) return NextResponse.json({ error: `${engine} accounts require registry repair`, code: "accounts_locked" }, { status: 409 });
    if (error instanceof AccountMutationBusyError) return NextResponse.json({ error: "the account store is busy; try again", code: "account_store_busy" }, { status: 503 });
    return NextResponse.json({ error: "could not change the account's visibility", code: "visibility_failed" }, { status: 500 });
  }
}
