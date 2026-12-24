import { agentRegistry, type RegistryConversation } from "@/lib/agent/registry";
import { readOperatorSettings } from "@/lib/operator/settings";
import { canonicalProject } from "@/lib/projects/aliases";
import { isLegatusProject } from "@/lib/projects/serviceProject";
import { existingTeamStore } from "@/lib/team/store";
import { conversationWorkspacePrincipal, workspacePrincipalAccess } from "@/lib/team/workspacePrincipal";
import { LegatusRefusal, WHOLE_INSTALLATION, type LegatusDesignation, type LegatusExecution } from "./legatusExecution";
import { currentLegatusSeat } from "./legatusSeat";

/** The server-resolved caller. Its evidence pins one authenticated session. */
export interface LegatusCaller { conversationId: string | null; evidence?: string; nativeProof?: string }
type Lookup = (identity: string) => RegistryConversation | null;
const registryLookup: Lookup = identity => identity.startsWith("conversation_")
  ? agentRegistry().conversation(identity as `conversation_${string}`) : agentRegistry().conversationForPath(identity);

const ended = (): never => { throw new LegatusRefusal("Legatus's standing authority ended: the seat, its switch or its reach changed. Nothing was done."); };

function liveDesignation(conversationId: string, lookup: Lookup): LegatusDesignation | null {
  const seat = currentLegatusSeat(conversationId);
  const setting = readOperatorSettings().legatus;
  const record = lookup(conversationId);
  const generation = record?.generations.at(-1);
  if (!seat || seat.state !== "active" || !setting?.enabled || !record || record.supersededBy || !generation || generation.archivedAt) return null;
  const principal = conversationWorkspacePrincipal(lookup, conversationId);
  const bindings = [seat.workspace, principal].filter(value => !!value);
  const team = bindings.length ? existingTeamStore() : null;
  if (bindings.some(bound => team?.member(bound.memberId)?.status !== "active")) return null;
  return { conversationId, project: seat.project, seatEpoch: seat.seatEpoch, switchRevision: setting.changedAt,
    workspace: JSON.stringify([seat.workspace ?? null, principal]) };
}

/**
 * The grant of the caller, or null when it holds none: another conversation,
 * or Legatus while its switch is off. `expected` resumes a recorded grant in
 * another process and refuses instead when it no longer holds.
 */
export function legatusGrant(caller: () => LegatusCaller, reason: string, lookup: Lookup = registryLookup, expected?: LegatusDesignation): LegatusExecution | null {
  const first = caller();
  const initial = first.conversationId ? liveDesignation(first.conversationId, lookup) : null;
  if (!initial) return expected ? ended() : null;
  const pinned = expected ?? initial;
  const current = (): LegatusDesignation => {
    const now = caller();
    if (now.conversationId !== first.conversationId || now.nativeProof !== first.nativeProof || now.evidence !== first.evidence) return ended();
    const live = liveDesignation(pinned.conversationId, lookup);
    if (!live || (Object.keys(live) as (keyof LegatusDesignation)[]).some(key => live[key] !== pinned[key])) return ended();
    return live;
  };
  const assert = (project?: string) => {
    const live = current();
    if (project === undefined) return;
    const key = project && project !== "project_unresolved" ? canonicalProject(project) : ended();
    if (key === live.project) return;
    const bindings = (JSON.parse(live.workspace) as Parameters<typeof workspacePrincipalAccess>[0][]).filter(value => !!value);
    if (isLegatusProject(key) || !bindings.every(bound => workspacePrincipalAccess(bound)(key))) {
      throw new LegatusRefusal("That project is outside Legatus's reach on this installation. Nothing was done.", "legatus_reach");
    }
  };
  assert();
  return { designation: pinned, reason, assert, standing: () => { current(); }, installation: () => {
    if (current().workspace !== WHOLE_INSTALLATION) {
      throw new LegatusRefusal("This Legatus acts for one member; accounts and installation settings belong to the whole installation. Nothing was done.", "legatus_reach");
    }
  } };
}
