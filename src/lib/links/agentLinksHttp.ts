/**
 * What the Delegatus MCP link tools call (docs/design/linked-installs.md M.14):
 * a project's seat, or the operator's own session, checks this install's public
 * address, proposes a link and shares its project. A proposal only asks: the
 * grant stays with the operator of the other install, who confirms on its page.
 *
 * Links belong to the whole install. An agent a team member directs holds that
 * member's project reach and is refused here, and on a team install sharing
 * stays the owner's, as on `/api/links/shared`.
 */
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { agentRegistry } from "@/lib/agent/registry";
import { canonicalProject } from "@/lib/projects/aliases";
import { prototypeWorld, type PrototypeWorld } from "@/lib/prototypeReview/world";
import { PrototypeError } from "@/lib/prototypeReview/input";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { isStagingMode } from "@/lib/staging";
import { refuseAnonymous, teamActor } from "@/lib/team";
import { teamMode } from "@/lib/team/sessions";
import { requestWorkspaceScope } from "@/lib/team/workspaceRoute";

import { LinkError, projectLinkStates, syncPeer } from "./client";
import { cancelProposal, listProposals, proposalOpen, proposalView, readProposals, startLinkProposal, type LinkProposal, type ProposalView } from "./linkProposals";
import { answerOwedHere, publishLinkProposalForm } from "./linkProposalSeat";
import { grantRows, peerRows, standingRefusal } from "./protocol";
import { proxyAdvice } from "./proxySnippet";
import { checkSavedAddress, currentSelf } from "./self";
import { knownProjects, patchShared, shareable, sharedProjects } from "./state";

const requestKey = z.string().min(1).max(160);
export const agentLinksInput = z.discriminatedUnion("action", [
  z.object({ action: z.literal("check"), clientRequestId: requestKey.optional() }).strict(),
  z.object({ action: z.literal("propose"), clientRequestId: requestKey, address: z.string().min(1).max(2048), name: z.string().min(1).max(100).optional(), project: z.string().min(1).max(512).optional() }).strict(),
  z.object({ action: z.literal("share"), clientRequestId: requestKey, project: z.string().min(1).max(512).optional(), machine: z.string().min(1).max(100).optional() }).strict(),
]);

const MESSAGES: Record<string, string> = {
  not_permitted: "Only a project's designated seat or the operator's own session manages linked installs.",
  invalid_request: "The link request is not in the shape this tool takes.",
  staging: "A staging install links with nothing.",
  "invalid-address": "The address is not one this install can link to: pass an https:// origin with no path.",
  "http-public": "A public address must start with https://.",
  unreachable: "The address could not be reached.",
  "already-linked": "This install is already linked to that address.",
  "peer-old": "The install at that address does not offer one-click linking: update it, or link with a pair code in Linked installs.",
  "peer-not-ready": "The install at that address cannot accept a link yet: run link_check_address there and fix what it reports.",
  "rate-limited": "The install at that address has too many link requests waiting. Try again in a few minutes.",
  "not-delegatus": "The address did not answer as Delegatus.",
  "cannot-share": "That project cannot be shared: only a repository with a network remote can be.",
  "this-install-unset": "This install has no identity yet: its own state could not be read.",
  machine_unknown: "No linked machine has that name or install id.",
  form_refused: "The decision form could not be published; call again.",
  owner_shares: "On a team install an owner shares a project with linked machines: ask the owner to turn it on in Linked installs, or propose a new link with this project, which the owner answers on its form.",
};
class Refusal extends Error { constructor(readonly code: string, readonly status = 409) { super(MESSAGES[code] ?? code); } }

export interface AgentLinksWorld extends PrototypeWorld { root(id: string): boolean }
const production: AgentLinksWorld = { ...prototypeWorld,
  root: (id) => agentRegistry().mcpCallerSnapshot(id, [], process.env.LLV_ROOT_CONVERSATION_ID?.trim() || null).rootConversationId === id,
};
/** Whether the caller holds only a team member's project reach. An unreadable
    or conflicting workspace authority counts as restricted. */
function memberReach(request: NextRequest): boolean {
  try { const scope = requestWorkspaceScope(request); return !!scope && !scope.owner; }
  catch { return true; }
}

const machines = (project: string) => projectLinkStates().map((link) => ({ machine: link.label, id: link.id,
  state: link.state, project: link.projects.find((row) => row.key === project)?.state ?? "not-shared" }));

async function check(project: string) {
  const before = currentSelf();
  const checked = before.self?.publicUrl ? await checkSavedAddress() : null;
  const { self, state, entry } = currentSelf();
  const refusal = standingRefusal();
  const ready = !!self?.publicUrl && !refusal && (checked?.code === "ok" || (checked?.code === "unverified" && !entry.localVouches));
  const advice = !ready && checked && checked.code !== "ok" ? proxyAdvice(checked.code, self?.publicUrl ?? "", entry) : null;
  return { install: self ? { label: self.label, id: self.installId } : null, address: self?.publicUrl ?? null,
    check: checked?.code ?? null, state: refusal ?? state, canAcceptLinks: ready,
    nextStep: ready ? "This install can accept a link: propose it from the other install with this address."
      : !self?.publicUrl ? "No public address is saved. The operator saves it in Linked installs; an install without one can still link out with link_propose."
        : advice ? "Fix the reverse proxy as shown, then check again." : "Open Linked installs on this install: the address check explains what to fix.",
    ...(advice ? { proxy: advice } : {}),
    linked: machines(project), proposals: listProposals().map(({ confirmUrl: _confirmUrl, ...row }: ProposalView) => row) };
}

/** The answer about one proposal whose form is in front of the operator. The
    confirmation address stays on the form: the operator opens it, no agent does. */
function proposalAnswer(proposal: LinkProposal) {
  const { confirmUrl: _confirmUrl, ...view } = proposalView(proposal);
  const owed = answerOwedHere(proposal.url);
  const here = owed === "owner" ? " and an owner's answer on the form (this is a team install)"
    : owed === "operator" ? " and the operator allowing it on the form (this install has no link record for that address)" : "";
  return { proposal: view,
    nextStep: `One decision form is in front of the operator. Its link opens the confirmation on the other install; after that press${here}, this install collects the code and links by itself, and you get the outcome as a message. Do not open the link or ask for a code.` };
}

/** The proposal this conversation filed for the same address and project while
    it held the seat, as long as it still waits. Reading it starts nothing. */
function ownProposal(conversationId: string, own: string, input: { address: string; project?: string }): LinkProposal | undefined {
  let url: string;
  try { url = new URL(input.address.trim()).origin; } catch { return undefined; }
  const asked = input.project === undefined ? "" : canonicalProject(knownProjects().find((project) => project.name === input.project)?.key ?? input.project);
  return readProposals().find((row) => proposalOpen(row) && !!row.reviewId && row.url === url && row.source.kind === "seat"
    && row.source.conversationId === conversationId && canonicalProject(row.source.project) === own
    && row.projects.map((project) => project.key).join("|") === asked);
}

export async function agentLinksPOST(request: NextRequest, source: AgentLinksWorld = production): Promise<NextResponse> {
  const crossOrigin = rejectCrossOrigin(request);
  if (crossOrigin) return crossOrigin;
  const anonymous = refuseAnonymous(teamActor(request));
  if (anonymous) return anonymous;
  try {
    const parsed = agentLinksInput.safeParse(await request.json().catch(() => null));
    if (!parsed.success) throw new Refusal("invalid_request", 400);
    const input = parsed.data;
    const caller = source.caller(request);
    if (!caller.conversationId || !caller.project || source.stage(caller.conversationId)) throw new Refusal("not_permitted", 403);
    const id = caller.conversationId, own = canonicalProject(caller.project);
    // Authority is resolved again after every wait.
    const authorize = () => {
      const current = source.caller(request);
      if (current.conversationId !== id || !current.project || canonicalProject(current.project) !== own || source.stage(id)
        || memberReach(request) || (!source.root(id) && source.orchestrator(own) !== id)) throw new Refusal("not_permitted", 403);
    };
    const respond = (body: object) => NextResponse.json(body, { headers: { "cache-control": "private, no-store" } });
    try { authorize(); }
    catch (error) {
      const earlier = input.action === "propose" && !memberReach(request) ? ownProposal(id, own, input) : undefined;
      if (!earlier) throw error;
      return respond(proposalAnswer(earlier));
    }
    const named = (value: string | undefined) => {
      if (value === undefined) return own;
      const key = canonicalProject(knownProjects().find((project) => project.name === value)?.key ?? value);
      if (key !== own && !source.root(id)) throw new Refusal("not_permitted", 403);
      return key;
    };
    if (input.action === "check") {
      const body = await check(own);
      authorize();
      return respond(body);
    }
    if (isStagingMode()) throw new Refusal("staging");
    if (input.action === "share") {
      if (teamMode() === "team") throw new Refusal("owner_shares", 403);
      const project = named(input.project);
      if (!shareable(project)) throw new Refusal("cannot-share");
      const wanted = input.machine?.trim().toLowerCase();
      const linked = [...peerRows(), ...grantRows()];
      const target = wanted ? linked.filter((row) => [row.label.trim().toLowerCase(), row.id].includes(wanted) || ("install" in row && String(row.install).startsWith(wanted))) : linked;
      if (wanted && !target.length) throw new Refusal("machine_unknown", 404);
      patchShared({ project, enabled: true });
      // Tell the other side now; the schedule repeats it if this call fails.
      for (const peer of peerRows()) if (target.some((row) => row.id === peer.id) && peer.state !== "revoked") await syncPeer(peer.id).catch(() => {});
      authorize();
      const states = machines(project).filter((row) => target.some((entry) => entry.id === row.id));
      return respond({ project: { key: project, name: sharedProjects().find((row) => row.key === project)?.name ?? project }, shared: true, machines: states,
        nextStep: !states.length ? "No machine is linked yet: call link_propose with the other install's address."
          : states.every((row) => row.project === "linked") ? "Linked on both sides: seat messages and the board cross now."
            : "The other machine shares it too before it is linked: turn it on there (link_share_project from its seat, or Linked installs). A machine that accepted this one shows here after its next sync." });
    }
    const project = input.project === undefined ? undefined : named(input.project);
    const proposal = await startLinkProposal({ url: input.address, name: input.name, projects: project ? [project] : [], source: { kind: "seat", project: own, conversationId: id } });
    authorize();
    let reviewId = proposal.reviewId;
    if (!reviewId) {
      try { reviewId = await publishLinkProposalForm(proposal, authorize); }
      catch (error) {
        cancelProposal(proposal.id, "form-refused");
        if (error instanceof Refusal) throw error;
        console.warn("[linked installs] link form refused", error instanceof Error ? error.name : "unknown");
        throw new Refusal("form_refused", 503);
      }
    }
    return respond(proposalAnswer({ ...proposal, reviewId }));
  } catch (error) {
    if (error instanceof PrototypeError && error.status === 403) error = new Refusal("not_permitted", 403);
    const code = error instanceof Refusal || error instanceof LinkError ? error.code : "links_unavailable";
    return NextResponse.json({ error: MESSAGES[code] ?? "Linked installs are unavailable.", code },
      { status: error instanceof Refusal ? error.status : error instanceof LinkError ? 409 : 503 });
  }
}
