import { randomBytes } from "node:crypto";
import { isIP } from "node:net";

import { isStagingMode } from "@/lib/staging";

import { LinkError, verifyLinkSite } from "./client";
import { challengeOf, LINK_REQUEST_TTL_MS, matchCode, peerLabel } from "./handoff";
import { cancelProposal, proposalView, startLinkProposal, type ProposalSource } from "./linkProposals";
import { publishLinkProposalForm } from "./linkProposalSeat";
import { sharedLinkState } from "./runtimeState";
import { ensureSelf, readSelf } from "./self";
import { knownProjects, readPeers } from "./state";

type Hint = { origin: string; name: string; project?: string; seat?: ProposalSource };
type Ticket = { conversation: string; hint: Hint | null; expires: number };
type Preview = Hint & { owner: string; install: string; here: string; verifier: string; expires: number; ready: boolean };
const slots = sharedLinkState("link.preview", () => new Map<string, Ticket | Preview>());
const fresh = () => randomBytes(16).toString("hex");
function prune() {
  for (const [id, row] of slots) if (row.expires <= Date.now()) slots.delete(id);
}
function reserve(row: Ticket | Preview) {
  prune();
  if (slots.size >= 5) throw new LinkError("rate-limited");
  const id = fresh();
  slots.set(id, row);
  return id;
}

/** The existing project proposal also supports a literal loopback listener.
 * External hints and ordinary two-press links always require public HTTPS. */
export function linkOrigin(address: string, project = false) {
  let url: URL;
  try { url = new URL(address); } catch { throw new LinkError("invalid-address"); }
  if (address !== url.origin && address !== url.origin + "/") throw new LinkError("invalid-address");
  if (project && url.protocol === "http:" && url.hostname === "127.0.0.1") return url.origin;
  if (url.protocol !== "https:" || isIP(url.hostname) || !url.hostname.includes(".") || url.hostname.length > 253) throw new LinkError("invalid-address");
  return url.origin;
}

/** An agent can signal its visible conversation. This identifier can only
 * open a review. The browser receives a different, private id after TLS. */
export function prepareLink(conversation: string, hint: Hint | null) {
  return reserve({ conversation, hint, expires: Date.now() + 60_000 });
}

export async function previewLink(input: { ticket: string; conversation: string } | { origin: string }, owner: string, page: string, authorized: () => boolean) {
  prune();
  let hint: Hint;
  if ("ticket" in input) {
    const row = slots.get(input.ticket);
    if (!row || !("conversation" in row) || row.conversation !== input.conversation) throw new LinkError("expired");
    slots.delete(input.ticket);
    if (!row.hint) return { acceptHere: linkOrigin(page) };
    hint = row.hint;
  } else {
    const origin = linkOrigin(input.origin);
    hint = { origin, name: new URL(origin).hostname.slice(0, 100) };
  }
  if (readPeers().peers.some(peer => peer.url === hint.origin && peer.state !== "revoked")) throw new LinkError("already-linked");
  const self = ensureSelf();
  if (!self) throw new LinkError("this-install-unset");
  const row: Preview = { ...hint, owner, install: self.installId, here: self.label, ready: false,
    verifier: randomBytes(32).toString("base64url"), expires: Date.now() + LINK_REQUEST_TTL_MS };
  const id = reserve(row);
  try {
    if (row.origin.startsWith("https:")) await verifyLinkSite(row.origin);
    validate(row, authorized);
    if (slots.get(id) !== row) throw new LinkError("expired");
    row.ready = true;
    const project = row.project && (knownProjects().find(p => p.key === row.project)?.name ?? row.project);
    return { preview: { id, origin: row.origin, here: peerLabel(row.here), name: row.name, project, match: matchCode(challengeOf(row.verifier)) } };
  } catch (error) { slots.delete(id); throw error; }
}

function validate(row: Preview, authorized: () => boolean) {
  const self = readSelf();
  if (!authorized() || isStagingMode() || row.expires <= Date.now() || self?.installId !== row.install || self.label !== row.here) throw new LinkError("expired");
}

export async function consumePreview(id: string, owner: string, cancel: boolean, authorized: () => boolean) {
  prune();
  const row = slots.get(id);
  if (!row || !("owner" in row) || owner !== row.owner || !row.ready) throw new LinkError("expired");
  slots.delete(id);
  if (cancel) return { removed: true };
  const check = () => validate(row, authorized);
  check();
  const proposal = await startLinkProposal({ url: row.origin, source: row.seat ?? { kind: "operator" },
    projects: row.project ? [row.project] : [], prepared: { requestedName: row.name, verifier: row.verifier, publicOnly: row.origin.startsWith("https:") }, validate: check });
  if (row.seat) {
    try {
      proposal.reviewId = await publishLinkProposalForm(proposal, check);
      check();
    } catch { cancelProposal(proposal.id, "form-refused"); throw new LinkError("form-refused"); }
  }
  return { proposal: proposalView(proposal) };
}
