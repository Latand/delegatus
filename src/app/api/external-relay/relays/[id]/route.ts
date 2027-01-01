import { revokeOwnerRuns } from "@/lib/externalRelay/ownerRun";
import { NextRequest, NextResponse } from "next/server";
import { CODEX_CLOUD_MODEL_IDS, validateLaunchModel } from "@/lib/agent/models";
import { effortScale, PERSISTENT_EFFORT } from "@/lib/agent/efforts";
import { listCodexAccounts } from "@/lib/accounts/codex";
import { askCliForModeOffer } from "@/lib/accounts/codexPersistent";
import { roleModeRefusal } from "@/lib/roles/mcpMapping";
import {
  guardRelayRoute,
  refusedHere,
  relayRouteError,
} from "@/lib/externalRelay/routeGuard";
import { refreshExternalRelayPollers } from "@/lib/externalRelay/poller";
import { unpairRelay } from "@/lib/externalRelay/pairing";
import { ExternalRelayError } from "@/lib/externalRelay/client";
import { teamActor } from "@/lib/team/actor";
import { canonicalRelayProject } from "@/lib/externalRelay/trustedRequesters";
import { materializeEarlierSwitch } from "@/lib/externalRelay/trustedRequesterStore";
import {
  publicRelay,
  updateRelayStoreAsync,
  type RelayTargetSettings,
} from "@/lib/externalRelay/store";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type Context = { params: Promise<{ id: string }> };
/** Why this target may not hold persistent mode, in the words that name its model. */
class ModeRefusedError extends Error {}

export async function PATCH(req: NextRequest, context: Context) {
  const denied = guardRelayRoute(req);
  if (denied) return denied;
  try {
    const id = (await context.params).id;
    const body = await req.json();
    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      Object.keys(body).some((key) => !["paused", "target"].includes(key)) ||
      (body.paused !== undefined && typeof body.paused !== "boolean") ||
      (body.target !== undefined &&
        (typeof body.target !== "object" ||
          !body.target ||
          Array.isArray(body.target) ||
          typeof body.target.id !== "string" ||
          Object.keys(body.target).some(
            (key) =>
              ![
                "id",
                "enabled",
                "engine",
                "cloudEnvironmentId",
                "model",
                "effort",
                "project",
                "concurrency",
                "hardCapMinutes",
                "memberLimitPerHour",
              ].includes(key),
          )))
    )
      return refusedHere();
    let updated: ReturnType<typeof publicRelay> | null = null;
    await askCliForModeOffer(listCodexAccounts());
    await updateRelayStoreAsync(async store => ({
      ...store,
      relays: await Promise.all(store.relays.map(async relay => {
        if (relay.id !== id) return relay;
        let targets = relay.targets;
        if (body.target) {
          const patch = body.target as Partial<RelayTargetSettings> & {
            id: string;
          };
          if (!targets.some((target) => target.id === patch.id))
            throw new ExternalRelayError("not_found", 404);
          targets = await Promise.all(targets.map(async target => {
            if (target.id !== patch.id) return target;
            const next = { ...target, ...patch };
            /* Persistent mode is judged when it is chosen, moved or switched on. A target that
               has lost it since can still be disabled, edited and taken out of the mode; each
               launch asks the account and the CLI again. */
            if (next.effort === PERSISTENT_EFFORT && (patch.enabled === true || ["effort", "engine", "model", "project"].some((key) => key in patch))) {
              const refusal = roleModeRefusal({ engine: next.engine as "codex", model: typeof next.model === "string" ? next.model : "", effort: next.effort },
                typeof next.project === "string" && next.project ? next.project : null);
              if (refusal) throw new ModeRefusedError(refusal);
            }
            if (
              (next.engine !== null &&
                next.engine !== "claude" &&
                next.engine !== "codex" && next.engine !== "codex-cloud") ||
              (next.model !== null &&
                (typeof next.model !== "string" ||
                  !next.engine ||
                  (next.engine === "codex-cloud" ? !CODEX_CLOUD_MODEL_IDS.includes(next.model) : "error" in validateLaunchModel(next.engine, next.model)))) ||
              (next.effort !== null &&
                (!next.engine ||
                  (next.effort !== PERSISTENT_EFFORT &&
                    !effortScale(next.engine === "codex-cloud" ? "codex" : next.engine, next.model)?.includes(next.effort)))) ||
              (next.project !== null &&
                (typeof next.project !== "string" ||
                  next.project.length > 256)) ||
              !Number.isInteger(next.concurrency) ||
              next.concurrency < 1 ||
              next.concurrency > 4 ||
              !Number.isInteger(next.hardCapMinutes) ||
              next.hardCapMinutes < 1 ||
              next.hardCapMinutes > 240 ||
              (next.memberLimitPerHour !== undefined &&
                next.memberLimitPerHour !== null &&
                (!Number.isInteger(next.memberLimitPerHour) ||
                  next.memberLimitPerHour < 0 ||
                  next.memberLimitPerHour > 1000)) ||
              (next.cloudEnvironmentId != null && (typeof next.cloudEnvironmentId !== "string" || !next.cloudEnvironmentId.trim() || next.cloudEnvironmentId.length > 256)) ||
              typeof next.enabled !== "boolean"
            )
              throw new ExternalRelayError("refused_here", 400);
            if (target.ownerTier === true && canonicalRelayProject(target.project) !== canonicalRelayProject(next.project)) {
              const actor = teamActor(req);
              const carried = await materializeEarlierSwitch(relay, target, {
                surface: "board", approvedBy: actor.kind === "member" ? actor.memberId : actor.kind,
              });
              return { ...carried, ...patch };
            }
            return next;
          }));
        }
        const next = { ...relay, paused: body.paused ?? relay.paused, targets };
        updated = publicRelay(next);
        return next;
      })),
    }));
    if (!updated)
      return NextResponse.json({ error: "not_found" }, { status: 404 });
    await revokeOwnerRuns(id);
    refreshExternalRelayPollers(id);
    return NextResponse.json({ relay: updated });
  } catch (error) {
    if (error instanceof ModeRefusedError) return NextResponse.json({ error: "refused_here", reason: error.message }, { status: 400 });
    return relayRouteError(error);
  }
}
export async function DELETE(req: NextRequest, context: Context) {
  const denied = guardRelayRoute(req);
  if (denied) return denied;
  try {
    const result = await unpairRelay((await context.params).id);
    refreshExternalRelayPollers((await context.params).id);
    return NextResponse.json(result);
  } catch (error) {
    return relayRouteError(error);
  }
}
