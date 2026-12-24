import { NextResponse } from "next/server";
import { internalServiceClaim } from "@/lib/agent/callerClaims";
import { legatusGrant } from "./legatusAuthority";
import { admittedLegatusChange, legatusChangeHeldBy, type LegatusChange } from "./legatusChanges";
import { LEGATUS_CHANGE_HEADER, LegatusRefusal, withLegatusExecution, type LegatusExecution } from "./legatusExecution";

/*
 * The grant across the MCP-to-Viewer request
 * (docs/design/legatus/authority.md). The request names the row it was
 * admitted under; the Viewer rebuilds the grant from that row and asks the
 * stores again, so nothing the request carries is authority by itself.
 */

const HANDOFF = /^(chg_[a-f0-9]{40})\.([A-Za-z0-9_-]{32})$/;

/** The admitted change a request speaks for, null when it names none. Throws when it names one that no longer stands. */
export function legatusHandoff(request: Pick<Request, "headers">): { change: LegatusChange; grant: LegatusExecution } | null {
  const value = request.headers.get(LEGATUS_CHANGE_HEADER);
  if (value === null) return null;
  const parsed = HANDOFF.exec(value);
  const claim = internalServiceClaim(request, { readOnly: true });
  if (!parsed || claim.claim !== "valid" || claim.service !== "mcp") throw new LegatusRefusal("This request does not carry an admitted Legatus change. Nothing was done.");
  const [, id, token] = parsed as unknown as [string, string, string];
  const change = admittedLegatusChange(id, token);
  if (!change) throw new LegatusRefusal("This Legatus change is settled or was taken over by a newer attempt. Nothing was done.");
  const live = legatusGrant(() => ({ conversationId: change.designation.conversationId }), change.reason, undefined, change.designation)!;
  const current = () => { if (!legatusChangeHeldBy(id, token)) throw new LegatusRefusal("This Legatus change was taken over by a newer attempt. Nothing more was done."); };
  return { change, grant: { ...live, assert: project => { live.assert(project); current(); }, installation: () => { live.installation(); current(); }, change: { id, token, note: () => {} } } };
}

export const legatusRefusalResponse = (error: LegatusRefusal) =>
  NextResponse.json({ error: error.message, code: error.code, admission: "refused" }, { status: 403, headers: { "Cache-Control": "no-store" } });

/** Runs a route under the grant its request hands over. Every other request passes unchanged. */
export function withLegatusHandoff<F extends (request: never, ...rest: never[]) => Response | Promise<Response>>(handler: F): F {
  const run = handler as unknown as (request: Request, ...rest: unknown[]) => Response | Promise<Response>;
  const wrapped = async (request: Request, ...rest: unknown[]): Promise<Response> => {
    try {
      const handed = legatusHandoff(request);
      return handed ? await withLegatusExecution(handed.grant, async () => run(request, ...rest)) : await run(request, ...rest);
    } catch (error) {
      if (error instanceof LegatusRefusal) return legatusRefusalResponse(error);
      throw error;
    }
  };
  return Object.assign(wrapped, handler) as unknown as F;
}
