import type { TeamStore } from "@/lib/team/store";
import { ACT_SCOPE, scopeIncludes } from "./config";
import { oauthNow } from "./server";

/** Server-only identity that survives the task executor hop. */
export interface ActionCaller {
  memberId: string;
  grantId: string;
  action: { tokenHash: string; resource: string; clientId: string };
}

export function actionGrantActive(store: TeamStore | null, caller: ActionCaller): boolean {
  if (!store?.hasActiveOwner()) return false;
  const now = oauthNow();
  const records = store.oauth();
  const token = records.token(caller.action.tokenHash);
  if (!token || token.kind !== "access" || token.grantId !== caller.grantId || token.revokedAt !== null || token.expiresAt <= now) return false;
  const grant = records.grant(caller.grantId);
  return !!grant && grant.memberId === caller.memberId && grant.clientId === caller.action.clientId
    && grant.resource === caller.action.resource && grant.revokedAt === null && grant.expiresAt > now
    && scopeIncludes(grant.scope, ACT_SCOPE) && store.member(caller.memberId)?.status === "active";
}
