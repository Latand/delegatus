import type { NextRequest } from "next/server";
import { keysJson, keysOwnerRequest } from "@/lib/keys/access";
import { legatusChangeView, listLegatusChanges } from "@/lib/orchestrator/legatusChanges";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** What Legatus changed on its standing authority, newest first (docs/design/legatus/authority.md). */
export async function GET(request: NextRequest) {
  if (!keysOwnerRequest(request)) return keysJson({ error: "operator_only", message: "only the operator reads Legatus's changes here" }, 403);
  const { searchParams } = request.nextUrl;
  const after = searchParams.get("after") ?? undefined;
  if (after !== undefined && !/^chg_[a-f0-9]{40}$/.test(after)) return keysJson({ error: "invalid cursor" }, 400);
  const page = listLegatusChanges({ limit: Number(searchParams.get("limit")) || 20, after });
  return keysJson({ changes: page.changes.map(legatusChangeView), next: page.next });
}
