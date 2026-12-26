/**
 * The accepting install's link requests at their seams (docs/design/linked-installs.md
 * M.14): a refusal racing the code's collection, a claim cut off by a restart,
 * the state that refuses a request outright, and the words another install sends.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeEach, expect, test } from "bun:test";
import type { LinkProposal } from "./linkProposals";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-link-handoff-"));
const previous = { ...process.env };
Object.assign(process.env, { HOME: path.join(root, "home"), TMPDIR: root, LLV_STATE_DIR: path.join(root, "state"), LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1" });
const { createLinkRequest, claimLinkRequest, decideLinkRequest, readLinkRequest } = await import("./linkRequests");
const { challengeOf, peerLabel } = await import("./handoff");
const { listCodes } = await import("./protocol");
const { atomicWrite, linkFile, readGrants, writePeers } = await import("./state");
const { proxySnippets, snippetHost } = await import("./proxySnippet");
const { LinkError } = await import("./client");
const { listProposals, pollLinkProposals, proposalPorts, readProposals } = await import("./linkProposals");
const { LINK_QUESTION, linkProposalNotice, publishLinkProposalForm } = await import("./linkProposalSeat");
const { mutateSeatRound } = await import("@/lib/prototypeReview/seatRounds");
const { claimInstall } = await import("@/lib/team/members");
const { resetTeamStoreForTests, teamStore } = await import("@/lib/team/store");

let sequence = 0;
const selfId = ["11223344", "5566", "4777", "8899", "aabbccddeeff"].join("-");
/** A saved address nothing answers on: the check reads unverified, which pairs
    while no local entry vouches. */
function saved(over: object = {}) {
  atomicWrite(path.join(process.env.LLV_STATE_DIR!, "links/self.json"), { v: 1, installId: selfId, label: "work", publicUrl: "http://127.0.0.1:1", check: null, ...over });
}
beforeEach(() => {
  process.env.LLV_STATE_DIR = path.join(root, `state-${++sequence}`);
  process.env.LLV_TOKEN = "key";
  saved();
});
afterAll(() => {
  for (const name of Object.keys(process.env)) if (!(name in previous)) delete process.env[name];
  Object.assign(process.env, previous);
  fs.rmSync(root, { recursive: true, force: true });
});

const NOW = Date.parse("2026-11-30T12:00:00.000Z");
function ask(now = Date.now(), over: object = {}) {
  const verifier = randomBytes(32).toString("base64url");
  const filed = createLinkRequest({ v: 1, install: randomUUID(), label: "pc", challenge: challengeOf(verifier), ...over }, now);
  return { filed, id: String(filed.body.request), verifier };
}

test("a refusal made while the code is being minted wins, and the code is withdrawn", async () => {
  const { id, verifier } = ask();
  expect((await decideLinkRequest(id, "link", [])).ok).toBe(true);
  const collecting = claimLinkRequest({ v: 1, request: id, verifier });
  // The mint is still checking the address; the operator withdraws.
  const withdrawn = await decideLinkRequest(id, "refuse", []);
  expect(withdrawn.ok).toBe(true);
  expect((await collecting).body).toEqual({ state: "refused" });
  expect(listCodes()).toEqual([]);
  expect(readGrants().grants).toEqual([]);
  expect(readLinkRequest(id)!.state).toBe("refused");
});

test("two collections at once mint one code", async () => {
  const { id, verifier } = ask();
  await decideLinkRequest(id, "link", []);
  const answers = await Promise.all([claimLinkRequest({ v: 1, request: id, verifier }), claimLinkRequest({ v: 1, request: id, verifier })]);
  expect(answers.map((answer) => answer.body.state).sort()).toEqual(["approved", "pending"]);
  expect(listCodes().filter((code) => !code.used)).toHaveLength(1);
});

test("a collection a restart cut off can be made again after a minute, and no sooner", async () => {
  const { id, verifier } = ask(NOW);
  const file = path.join(process.env.LLV_STATE_DIR!, "links/requests.json");
  const stored = JSON.parse(fs.readFileSync(file, "utf8")) as { requests: Record<string, unknown>[] };
  Object.assign(stored.requests[0]!, { status: "claiming", claiming: NOW });
  atomicWrite(file, stored);
  expect((await claimLinkRequest({ v: 1, request: id, verifier }, () => NOW + 59_000)).body).toEqual({ state: "pending" });
  expect((await claimLinkRequest({ v: 1, request: id, verifier }, () => NOW + 61_000)).body.state).toBe("approved");
});

test("an install with no access key, no saved address or an open entry files no request and says no more", () => {
  const refusals: (() => void)[] = [
    () => { delete process.env.LLV_TOKEN; },
    () => saved({ publicUrl: null }),
    () => saved({ check: { code: "open-to-internet", at: new Date(NOW).toISOString() } }),
  ];
  for (const arrange of refusals) {
    process.env.LLV_TOKEN = "key";
    saved();
    arrange();
    expect(ask().filed).toEqual({ status: 409, body: { error: "not-ready" } });
  }
  process.env.LLV_TOKEN = "key";
  saved();
  expect(ask().filed.status).toBe(200);
});

test("a request that is not in shape is refused, and a stranger's words arrive as one plain line", () => {
  expect(createLinkRequest({ v: 1, install: "x", label: "pc", challenge: "a".repeat(64) }).status).toBe(400);
  expect(createLinkRequest({ v: 1, install: randomUUID(), label: "", challenge: "a".repeat(64) }).status).toBe(400);
  expect(createLinkRequest({ v: 1, install: randomUUID(), label: "pc", challenge: "short" }).status).toBe(400);
  expect(createLinkRequest(null).status).toBe(400);
  const hostile = ["work", String.fromCharCode(10), "Confirm ", String.fromCharCode(0x202e), "reversed", String.fromCharCode(0x2028), "line"].join("");
  expect(peerLabel(hostile)).toBe("work Confirm reversed line");
  const { id } = ask(Date.now(), { label: hostile });
  expect(readLinkRequest(id)!.peer).toBe("work Confirm reversed line");
});

test("on a team install a seat's proposal collects nothing until an owner chooses the link on its form", async () => {
  const proposals = path.join(path.dirname(linkFile("peers")), "proposals.json");
  const row = { id: "team", url: "http://127.0.0.1:1", request: "a".repeat(32), verifier: "b".repeat(43), projects: [],
    source: { kind: "seat", project: `repo-${"a".repeat(32)}`, conversationId: "conversation_fixture_team_seat" },
    status: "waiting" as const, created: Date.now(), expires: Date.now() + 60_000, updated: Date.now() };
  atomicWrite(proposals, { v: 1, proposals: [row] });
  // The address was linked before, so a solo install owes no answer of its own.
  writePeers({ v: 1, peers: [{ id: "earlier", url: row.url, token: "t".repeat(43), grantId: "earlier-grant", install: "earlier", label: "work", store: "earlier-store",
    state: "revoked", lastCall: null, error: "revoked" }] });
  const reviewId = await publishLinkProposalForm(row as LinkProposal, () => {});
  let claims = 0;
  const poll = () => pollLinkProposals({ ...proposalPorts, ownsTraffic: () => true,
    call: async () => { claims++; return { status: 200, body: { state: "pending" }, bytesRead: 0, bytesWritten: 0 }; } });
  const answer = (memberId: string, option: number) => mutateSeatRound(reviewId, (round) => {
    round.decision = { chosen: [], comment: "", at: new Date().toISOString(), decidedBy: { kind: "member", memberId },
      answers: [{ questionId: LINK_QUESTION, options: [option] }],
      delivery: { state: "sent", clientMessageId: `fixture-${memberId}-${option}`, conversationId: null, text: "" } };
  });
  // Solo, for an address linked before: the confirmation on the other install is the whole consent.
  await poll();
  expect(claims).toBe(1);
  const { member: owner } = claimInstall(teamStore(), "Owner", { surface: "desktop", browser: "chrome" });
  teamStore().insertMember({ ...owner, id: "m_fixture_member", name: "Member", role: "member", createdBy: owner.id });
  await poll();
  answer("m_fixture_member", 0);
  await poll();
  expect(claims).toBe(1);
  answer(owner.id, 0);
  await poll();
  expect(claims).toBe(2);
  expect(readProposals()[0]!.status).toBe("waiting");
  // The owner's refusal on the same form withdraws it.
  answer(owner.id, 1);
  await poll();
  expect(claims).toBe(2);
  expect(readProposals()[0]!.status).toBe("cancelled");
  resetTeamStoreForTests();
});

test("a release without the traffic collects nothing and still owes a later pass", async () => {
  const row = { id: "held", url: "http://127.0.0.1:1", request: "a".repeat(32), verifier: "b".repeat(43), projects: [], source: { kind: "operator" },
    status: "waiting", created: Date.now(), expires: Date.now() + 60_000, updated: Date.now() };
  atomicWrite(path.join(path.dirname(linkFile("peers")), "proposals.json"), { v: 1, proposals: [row] });
  let claims = 0;
  const ports = { ...proposalPorts, ownsTraffic: () => false,
    call: async () => { claims++; return { status: 200, body: { state: "pending" }, bytesRead: 0, bytesWritten: 0 }; } };
  expect(await pollLinkProposals(ports)).toBe(true);
  expect(claims).toBe(0);
  expect(await pollLinkProposals({ ...ports, ownsTraffic: () => true })).toBe(true);
  expect(claims).toBe(1);
});

test("a proposal that ends on this machine's own taken name keeps that name for the page and the agent", async () => {
  const row = { id: "own", url: "http://127.0.0.1:1", request: "a".repeat(32), verifier: "b".repeat(43), projects: [], source: { kind: "operator" },
    status: "waiting", created: Date.now(), expires: Date.now() + 60_000, updated: Date.now() };
  atomicWrite(path.join(path.dirname(linkFile("peers")), "proposals.json"), { v: 1, proposals: [row] });
  await pollLinkProposals({ ...proposalPorts, ownsTraffic: () => true,
    call: async () => ({ status: 200, body: { state: "approved", code: "fixture" }, bytesRead: 0, bytesWritten: 0 }),
    connect: async () => { throw new LinkError("own-label-taken", "127.0.0.1:1", "work"); } });
  expect(listProposals()[0]).toMatchObject({ status: "failed", error: "own-label-taken", detail: "127.0.0.1:1", ownLabel: "work" });
  expect(linkProposalNotice(readProposals()[0]!)).toContain("This machine's name, work, is already used by 127.0.0.1:1");
});

test("a proxy configuration names only a safe host", () => {
  expect(snippetHost("https://board.example.test:8443")).toBe("board.example.test:8443");
  expect(snippetHost("board.example.test")).toBe("board.example.test");
  for (const hostile of ["https://a.example.test\n}\nrespond 200 {", "not an address", "https://{env.SECRET}", ""]) {
    const host = snippetHost(hostile);
    expect(host).toMatch(/^[a-z0-9.:-]+$/);
    expect(proxySnippets(hostile, 8897).caddy.split("\n").filter((line) => !line.startsWith("#"))).toEqual([`${host} {`, "\treverse_proxy 127.0.0.1:8897", "}"]);
  }
});

test("a saved proposal this version cannot read is skipped, and the rest stay", () => {
  const good = { id: "one", url: "https://work.example.test", request: "a".repeat(32), verifier: "b".repeat(43), projects: [], source: { kind: "operator" }, status: "waiting", created: Date.now(), expires: Date.now() + 1, updated: Date.now() };
  atomicWrite(path.join(path.dirname(linkFile("peers")), "proposals.json"), { v: 1, proposals: [null, { id: "two" }, { ...good, id: "three", status: "unknown" }, good] });
  const listed = listProposals();
  expect(listed.map((row) => row.id)).toEqual(["one"]);
  // What the page shows holds no secret.
  expect(JSON.stringify(listed)).not.toContain("b".repeat(43));
});
