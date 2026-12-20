import { NextRequest, NextResponse } from "next/server";
import { directOperatorActivityAuthority } from "@/lib/agent/operatorAuthority";
import { internalServiceClaim } from "@/lib/agent/callerClaims";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { afterAccountMutationAdmission, AccountMutationBusyError } from "@/lib/accounts/accountMutation";
import { InvalidReserveError, setAccountReserve, validReserveDaytime, validReservePercent, type ReserveSetting } from "@/lib/accounts/accountReserve";
import { listClaudeAccounts } from "@/lib/accounts/claude";
import { listCodexAccounts } from "@/lib/accounts/codex";

export const runtime = "nodejs";

/**
 * The operator's reserve on one account (`accountReserve.ts`). Only the
 * operator may set it, with the same authority as paid spending: an agent, an
 * MCP call or any other internal service is refused, and the operator's proof
 * is checked again once the account mutation is admitted.
 *
 * Body: `{ engine, accountId, reserve: { shape: "ceiling" | "pace", percent, daytime: { start, end } | null } | null }`.
 * `null` clears the reserve. Running work is never touched; only new launches
 * and automatic moves answer to the reserve.
 */
export async function PATCH(req: NextRequest) {
  const rejected = rejectCrossOrigin(req); if (rejected) return rejected;
  const authority = directOperatorActivityAuthority(req);
  if (!authority.ok) return NextResponse.json({ error: authority.error }, { status: authority.status });
  if (internalServiceClaim(req).claim === "valid") return NextResponse.json({ error: "only the operator may change an account reserve" }, { status: 403 });
  let body: { engine?: unknown; accountId?: unknown; reserve?: unknown };
  try { body = await req.json(); } catch { return NextResponse.json({ error: "invalid JSON" }, { status: 400 }); }
  const setting = parseSetting(body?.reserve);
  if (!body || (body.engine !== "claude" && body.engine !== "codex") || typeof body.accountId !== "string" || !body.accountId.trim() || setting === undefined) {
    return NextResponse.json({ error: "engine, accountId and reserve ({ shape, percent, daytime } or null) are required" }, { status: 400 });
  }
  const engine = body.engine;
  const accountId = body.accountId.trim();
  const listed = (engine === "claude" ? listClaudeAccounts() : listCodexAccounts()).some(account => account.id === accountId);
  if (!listed) return NextResponse.json({ error: "unknown account" }, { status: 404 });
  try {
    const admitted = await afterAccountMutationAdmission(() => {
      const currentAuthority = directOperatorActivityAuthority(req);
      if (!currentAuthority.ok) return currentAuthority;
      return { ok: true as const, reserve: setAccountReserve(engine, accountId, setting) };
    }, { caller: "account reserve", holder: "account reserve setting" });
    if (!admitted.ok) return NextResponse.json({ error: admitted.error }, { status: admitted.status });
    return NextResponse.json({ engine, accountId, reserve: admitted.reserve });
  } catch (error) {
    if (error instanceof InvalidReserveError) return NextResponse.json({ error: error.message }, { status: 400 });
    return NextResponse.json({ error: "could not update the account reserve" }, { status: error instanceof AccountMutationBusyError ? 503 : 409 });
  }
}

/** The submitted reserve, `null` to clear it, or undefined when malformed. */
function parseSetting(value: unknown): ReserveSetting | undefined {
  if (value === null) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (record.shape !== "ceiling" && record.shape !== "pace") return undefined;
  if (!validReservePercent(record.percent)) return undefined;
  const daytime = record.daytime === undefined ? null : record.daytime;
  if (daytime !== null && !validReserveDaytime(daytime)) return undefined;
  return { shape: record.shape, percent: record.percent, daytime };
}
