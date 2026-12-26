import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";
import { agentRegistry } from "@/lib/agent/registry";
import { appendTeamEvent } from "@/lib/team/events";
import { teamStore } from "@/lib/team/store";

const at = "2026-12-18T09:00:00.000Z";
let serial = 0;

/** A real root conversation with its live capability; launched by the team owner unless told otherwise. */
export function rootConversation(origin: "operator" | "external" = "operator", launchedBy: "owner" | "member" | null = "owner") {
  const team = teamStore();
  for (const role of ["owner", "member"] as const) if (!team.member(role)) team.insertMember({ id: role, name: role, role, status: "active",
    color: "coral", createdAt: at, createdBy: "fixture", revokedAt: null, telegram: null });
  const id = ++serial, registry = agentRegistry();
  const begun = registry.beginSpawnRequest({ engine: "codex", cwd: "/fixture", origin: { kind: origin },
    launchProfile: emptyLaunchProfile({ cwd: "/fixture", title: "Owner root fixture" }) });
  if (begun.kind !== "created") throw new Error("expected fresh admission");
  const settled = registry.settleSpawn(begun.receipt.launchId, { key: { engine: "codex", sessionId: `owner-root-${id}` },
    artifactPath: `/fixture/owner-root-${id}.jsonl`, cwd: "/fixture", accountId: "fixture", status: "live",
    host: null, claimEpoch: 0, claimOwner: null, pendingAction: null });
  if (settled.kind !== "settled") throw new Error("expected settled root");
  if (launchedBy) appendTeamEvent(team, { actor: { kind: "member", memberId: launchedBy },
    action: "agent.started", subject: { kind: "conversation", id: settled.conversation.id, title: null } });
  return { token: registry.rotateSpawnCapabilityForReceipt(begun.receipt.launchId), conversation: settled.conversation.id };
}
