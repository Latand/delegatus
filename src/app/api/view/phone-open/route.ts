import { NextRequest, NextResponse } from "next/server";

import { statePath } from "@/lib/configDir";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { isHumanActor, teamActor } from "@/lib/team/actor";
import { MEMBER_REQUIRED_CODE } from "@/lib/team/contract";
import { existingTeamStore } from "@/lib/team/store";
import { requestSurface } from "@/lib/view/device";
import { MAX_PHONE_OPEN_BYTES, validatePhoneOpen } from "@/lib/view/phoneOpen";
import { createPhoneOpenLog, PHONE_OPENS_FILE } from "@/lib/view/phoneOpenLog";
import { readBoundedJson, ViewValidationError } from "@/lib/view/validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store" };
const log = createPhoneOpenLog(() => statePath(PHONE_OPENS_FILE));

/** One phone open of the board: saved copy or not, and milliseconds to the
    first card. See `src/lib/view/phoneOpen.ts` for the closed shape,
    `phoneOpenLog.ts` for the file and its bound. */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const rejection = rejectCrossOrigin(request);
  if (rejection) { rejection.headers.set("Cache-Control", "no-store"); return rejection; }
  const actor = teamActor(request);
  if (!isHumanActor(actor)) return NextResponse.json({ error: "sign in required", code: MEMBER_REQUIRED_CODE }, { status: 401, headers });
  try {
    const report = validatePhoneOpen(await readBoundedJson(request, MAX_PHONE_OPEN_BYTES));
    if (requestSurface(request.headers.get("user-agent")) !== "phone") return NextResponse.json({ ok: true, recorded: false }, { headers });
    const owner = actor.kind === "operator" || existingTeamStore()?.member(actor.memberId)?.role === "owner";
    await log.record(report, owner);
    return NextResponse.json({ ok: true, recorded: true }, { headers });
  } catch (error) {
    if (!(error instanceof ViewValidationError)) return NextResponse.json({ error: "NOT_RECORDED" }, { status: 503, headers });
    return NextResponse.json({ error: error.code, message: error.message }, { status: error.status, headers });
  }
}
