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
import { linkedOwnerRelayAllowed, liveOwnerRelayProject, liveOwnerRelayRequest } from "@/lib/externalRelay/ownerAuthority";
import { canonicalProject } from "@/lib/projects/aliases";
import { prototypeWorld, type PrototypeWorld } from "@/lib/prototypeReview/world";
import { PrototypeError } from "@/lib/prototypeReview/input";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { isStagingMode } from "@/lib/staging";
import { refuseAnonymous, teamActor } from "@/lib/team";
import { teamMode } from "@/lib/team/sessions";
import { requestWorkspaceScope } from "@/lib/team/workspaceRoute";

import { LinkError, projectLinkStates, syncPeer } from "./client";
import { peerLabel } from "./handoff";
import { linkOrigin, prepareLink } from "./linkPreview";
import { cancelProposal, listProposals, proposalView, readProposals, startLinkProposal, type ProposalView } from "./linkProposals";
import { answerOwedHere, publishLinkProposalForm } from "./linkProposalSeat";
import { grantRows, peerRows, standingRefusal } from "./protocol";
import { proxyAdvice } from "./proxySnippet";
import { checkAddress, currentSelf, localLinkOrigins } from "./self";
import { knownProjects, patchShared, shareable, sharedProjects } from "./state";

const requestKey = z.string().min(1).max(160);
export const agentLinksInput = z.discriminatedUnion("action", [
  z.object({ action: z.literal("check"), clientRequestId: requestKey.optional() }).strict(),
  z.object({ action: z.literal("propose"), clientRequestId: requestKey, preview: z.boolean().optional(), acceptHere: z.boolean().optional(), address: z.string().min(1).max(2048).optional(), name: z.string().min(1).max(400).optional(), project: z.string().min(1).max(512).optional() }).strict(),
  z.object({ action: z.literal("share"), clientRequestId: requestKey, project: z.string().min(1).max(512).optional(), machine: z.string().min(1).max(100).optional() }).strict(),
]);

const MESSAGES: Record<string, string> = {
  not_permitted: "Only a project's designated seat, the operator's own session or the owner's relay manages linked installs.",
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

export interface AgentLinksWorld extends PrototypeWorld {
  root(id: string): boolean;
  /** A live owner relay carrying the install owner's own request. */
  ownerRelay?(id: string, project?: string): { project: string | null; requestId: string } | null;
}
const production: AgentLinksWorld = { ...prototypeWorld,
  root: (id) => agentRegistry().mcpCallerSnapshot(id, [], process.env.LLV_ROOT_CONVERSATION_ID?.trim() || null).rootConversationId === id,
  ownerRelay(id, project) {
    const target = liveOwnerRelayProject(id);
    const request = liveOwnerRelayRequest(id);
    return request && linkedOwnerRelayAllowed(id, project ?? target ?? "") ? { project: target, requestId: request.requestId } : null;
  },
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
  const candidates = await Promise.all(localLinkOrigins().map(async origin => ({ origin, check: (await checkAddress(new URL(origin))).code })));
  const saved = before.self?.publicUrl;
  const checked = saved ? candidates.find(row => row.origin === saved)?.check ?? (await checkAddress(new URL(saved))).code : null;
  const { self, state, entry } = currentSelf();
  const available = candidates.filter(row => row.check === "ok");
  const route = !self?.publicUrl && available.length === 1 ? available[0].origin : null;
  const refusal = standingRefusal(route ?? undefined);
  const ready = !refusal && (!!route || (!!saved && saved === self?.publicUrl &&
    (checked === "ok" || (checked === "unverified" && !entry.localVouches))));
  const advice = !ready && checked && checked !== "ok" ? proxyAdvice(checked, self?.publicUrl ?? "", entry) : null;
  return { candidates, install: self ? { label: self.label, id: self.installId } : null, address: self?.publicUrl ?? route,
    check: route ? "ok" : checked, state: refusal ?? (route ? "ok" : state), canAcceptLinks: ready,
    nextStep: ready ? "This install can accept a link: propose it from the other install with this address."
      : !self?.publicUrl ? "Use a single verified HTTPS origin. If none is available, this machine can still call out. Stop on ambiguous matches."
        : advice ? "Fix the reverse proxy as shown, then check again." : "Open Linked installs on this install: the address check explains what to fix.",
    ...(advice ? { proxy: advice } : {}),
    linked: machines(project), proposals: listProposals().map(({ confirmUrl: _confirmUrl, ...row }: ProposalView) => row) };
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
    // The owner's own session, or the owner's request carried by the relay.
    const relay = source.ownerRelay?.(id);
    const ownerSession = () => source.root(id) || !!relay && source.ownerRelay?.(id)?.requestId === relay.requestId;
    // Authority is resolved again after every wait.
    const authorize = () => {
      const current = source.caller(request);
      if (current.conversationId !== id || !current.project || canonicalProject(current.project) !== own || source.stage(id)
        || memberReach(request) || (!ownerSession() && source.orchestrator(own) !== id)) throw new Refusal("not_permitted", 403);
    };
    authorize();
    const named = (value: string | undefined) => {
      if (value === undefined) return relay?.project ?? own;
      const key = canonicalProject(knownProjects().find((project) => project.name === value)?.key ?? value);
      if (relay ? source.ownerRelay?.(id, key)?.requestId !== relay.requestId : key !== own && !ownerSession()) throw new Refusal("not_permitted", 403);
      return key;
    };
    const respond = (body: object) => NextResponse.json(body, { headers: { "cache-control": "private, no-store" } });
    if (input.action === "check") {
      const body = await check(relay?.project ?? own);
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
          : target.some(row => row.allowedProjects && !row.allowedProjects.includes(project))
            ? "The owner can enable this project for the selected machine in Linked installs."
          : states.every((row) => row.project === "linked") ? "Linked on both sides: seat messages and the board cross now."
            : "The other machine shares it too before it is linked: turn it on there (link_share_project from its seat, or Linked installs). A machine that accepted this one shows here after its next sync." });
    }
    const project = input.project === undefined ? undefined : named(input.project);
    if (input.preview && project) throw new Refusal("invalid_request", 400);
    const nextStep = "The owner reviews the address here, then presses Link there. Do not open a link, answer for the owner or ask for a code.";
    if (input.acceptHere) {
      if (!input.preview || input.address || input.name) throw new Refusal("invalid_request", 400);
      return respond({ linkPreview: prepareLink(id, null), nextStep: "Continue in the home computer’s browser. If navigation fails, ask in Delegatus on that computer." });
    }
    if (!input.address) throw new Refusal("invalid_request", 400);
    const url = linkOrigin(input.address, !!project);
    const seatSource = { kind: "seat" as const, project: own, conversationId: id };
    const name = peerLabel(input.name ?? "") || new URL(url).hostname.slice(0, 100);
    const waiting = !input.preview && readProposals().find(row => row.status === "waiting" && row.expires > Date.now() && row.url === url &&
      row.source.kind === "seat" && row.source.conversationId === id && row.projects.length === (project ? 1 : 0) && row.projects[0]?.key === project);
    if (!waiting && (input.preview || answerOwedHere(url))) {
      return respond({ linkPreview: prepareLink(id, { origin: url, name, ...(project ? { project, seat: seatSource } : {}) }), nextStep });
    }
    const proposal = waiting || await startLinkProposal({ url, name: input.name, projects: project ? [project] : [], source: seatSource,
      validate() {
        authorize();
        if (answerOwedHere(url)) throw new Refusal("not_permitted", 403);
      } });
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
    // The confirmation address stays on the form: the operator opens it, no agent does.
    const { confirmUrl: _confirmUrl, ...view } = proposalView({ ...proposal, reviewId });
    const owed = answerOwedHere(proposal.url);
    const here = owed === "owner" ? " and an owner's answer on the form (this is a team install)"
      : owed === "operator" ? " and the operator allowing it on the form (this install has no link record for that address)" : "";
    return respond({ proposal: view,
      nextStep: `One decision form is in front of the operator. Its link opens the confirmation on the other install; after that press${here}, this install collects the code and links by itself, and you get the outcome as a message. Do not open the link or ask for a code.` });
  } catch (error) {
    if (error instanceof PrototypeError && error.status === 403) error = new Refusal("not_permitted", 403);
    const code = error instanceof Refusal || error instanceof LinkError ? error.code : "links_unavailable";
    return NextResponse.json({ error: MESSAGES[code] ?? "Linked installs are unavailable.", code },
      { status: error instanceof Refusal ? error.status : error instanceof LinkError ? 409 : 503 });
  }
}
