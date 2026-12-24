/**
 * What a seat's proposal needs on the connecting install of a solo setup
 * (docs/design/linked-installs.md M.14): an address with no link record waits
 * for this install's operator to answer the form here, and an address this
 * install was linked to before connects as it always did. The seat calls the
 * real route, the operator answers through the real decisions route, and the
 * accepting install runs in its own process.
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { NextRequest } from "next/server";
import { checkEnvironment } from "../../../scripts/gate-cache";
import { createGateSandbox, isolatedEnvironment } from "../../../scripts/local-gate";

const original = { ...process.env }, root = createGateSandbox();
Object.assign(process.env, isolatedEnvironment(root, checkEnvironment(original)), { LLV_TOKEN: "key" });
delete process.env.LLV_SPAWN_CAPABILITY;

const { agentLinksPOST } = await import("./agentLinksHttp");
const { pollLinkProposals, proposalPorts, readProposals, stopLinkProposalPoller } = await import("./linkProposals");
const { LINK_QUESTION, linkProposalForm } = await import("./linkProposalSeat");
const { createLinkTestInstalls } = await import("./testInstalls");
const { syncPeer } = await import("./client");
const { peerRows } = await import("./protocol");
const { sharedProjects } = await import("./state");
const { shutdownTaskPageWorker } = await import("./taskPageWorker");
const { recordProjectRemote } = await import("@/lib/projects/aliases");
const { projectIdentityFromRemote } = await import("@/lib/projects/identity");
const { decidePrototype } = await import("@/lib/prototypeReview/decision");
const { decisionsPOST } = await import("@/lib/prototypeReview/http");
const { prototypeWorld } = await import("@/lib/prototypeReview/world");
const { findSeatRound } = await import("@/lib/prototypeReview/seatRounds");
const { prototypeQuestionsSchema } = await import("@/lib/prototypeReview/input");

const installs = createLinkTestInstalls();
const project = installs.key;
const SEAT = "conversation_fixture_consent_seat";
let sequence = 0;
beforeEach(() => {
  // This install starts each case with no link record of any address.
  process.env.LLV_STATE_DIR = path.join(root, `consent-${++sequence}`);
  fs.mkdirSync(process.env.LLV_STATE_DIR, { recursive: true });
  recordProjectRemote(projectIdentityFromRemote(`https://${installs.remote}`, root)!);
});
afterEach(async () => { stopLinkProposalPoller(); await installs.stopAll(); });
afterAll(async () => {
  stopLinkProposalPoller();
  await shutdownTaskPageWorker();
  await installs.cleanup();
  for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key];
  Object.assign(process.env, original);
  fs.rmSync(root, { recursive: true, force: true });
});

/** The signed-in browser page of an install's operator. */
const OPERATOR = { cookie: "llv_auth=key", "sec-fetch-site": "same-origin", "content-type": "application/json" };
const HERE = { host: "127.0.0.1:1" };
const seatWorld = { ...prototypeWorld, caller: () => ({ conversationId: SEAT, project }), stage: () => null, orchestrator: () => SEAT, root: () => false };
/** Decisions are recorded for real; nothing is sent to any conversation. */
const quietWorld = { ...prototypeWorld, orchestrator: () => null };
const quietDelivery = { send: async () => ({ state: "sent" as const }), recover: async () => null, retry: async () => ({ state: "sent" as const }), retire: async () => ({ state: "sent" as const }) };

type Proposed = { id: string; status: string; reviewId: string; confirmUrl: string };
let asks = 0;
/** The seat's link_propose call, and where its form sends the operator. */
async function propose(address: string): Promise<Proposed> {
  const answer = await agentLinksPOST(new NextRequest("http://127.0.0.1:1/api/links/agent", { method: "POST", headers: { ...HERE, "content-type": "application/json" },
    body: JSON.stringify({ action: "propose", clientRequestId: `propose-${++asks}`, address, project }) }), seatWorld);
  const body = await answer.json() as { proposal: Proposed };
  expect(answer.status).toBe(200);
  stopLinkProposalPoller();
  return { ...body.proposal, confirmUrl: findSeatRound(body.proposal.reviewId)!.questions![0]!.links![0]!.href };
}
/** The operator of the accepting install presses Link on its page. */
async function confirmThere(there: string, proposal: Proposed): Promise<void> {
  const answer = await fetch(`${there}/api/links/authorize`, { method: "POST", headers: OPERATOR,
    body: JSON.stringify({ request: new URL(proposal.confirmUrl).searchParams.get("request"), decision: "link", share: [project] }) });
  expect([answer.status, (await answer.json() as { state: string }).state]).toEqual([200, "approved"]);
}
/** This install's operator answers the form in the decisions column. */
async function answerHere(proposal: Proposed, answer: { option: number } | { skip: true }): Promise<void> {
  const response = await decisionsPOST(new NextRequest("http://127.0.0.1:1/api/projects/decisions", { method: "POST", headers: { ...OPERATOR, ...HERE },
    body: JSON.stringify({ project, reviewId: proposal.reviewId, chosen: [], comment: "",
      ...("skip" in answer ? { skip: true } : { answers: [{ questionId: LINK_QUESTION, options: [answer.option] }] }) }) }), quietWorld, quietDelivery);
  expect(response.status).toBe(200);
}
const there = async (base: string, file: "grants" | "codes") => ((await installs.request(base, `/api/links/${file}`)).body[file]) as unknown[];
const sharedThere = async (base: string) => ((await installs.request(base, "/api/links/shared")).body.effective as { key: string }[]).map((row) => row.key);
const sharedHere = () => sharedProjects().map((row) => row.key);
const status = () => readProposals().map((row) => [row.status, row.error ?? null]);
async function nothingLinked(base: string): Promise<void> {
  expect(peerRows()).toEqual([]);
  expect(sharedHere()).toEqual([]);
  expect([await there(base, "grants"), await there(base, "codes"), await sharedThere(base)]).toEqual([[], [], []]);
}

test("a never-linked address waits for this install's operator, whatever the other install already confirmed", async () => {
  const work = await installs.install("never-linked");
  const proposal = await propose(work);
  await confirmThere(work, proposal);
  for (let pass = 0; pass < 3; pass++) expect(await pollLinkProposals()).toBe(true);
  expect(status()).toEqual([["waiting", null]]);
  await nothingLinked(work);
  // The seat answering its own form is no answer of the operator.
  decidePrototype({ kind: "autonomous-seat", project, conversationId: SEAT, authorize: () => {} }, null,
    { reviewId: proposal.reviewId, chosen: [], comment: "", answers: [{ questionId: LINK_QUESTION, options: [0] }] }, quietWorld);
  expect(findSeatRound(proposal.reviewId)!.decision).toMatchObject({ decidedBy: { kind: "agent" } });
  await pollLinkProposals();
  expect(status()).toEqual([["waiting", null]]);
  await nothingLinked(work);
  // The operator approves here, and the same proposal links.
  await answerHere(proposal, { option: 0 });
  await pollLinkProposals();
  expect(status()).toEqual([["linked", null]]);
  expect(peerRows()).toMatchObject([{ url: work, state: "active" }]);
  expect([sharedHere(), await sharedThere(work)]).toEqual([[project], [project]]);
  expect(await there(work, "grants")).toHaveLength(1);
}, 60_000);

test("a refused or unanswered local form creates no link and shares nothing", async () => {
  const work = await installs.install("refused");
  // "Do not link", and the review window's Skip, which takes the form's recommendation.
  for (const answer of [{ option: 1 }, { skip: true as const }]) {
    const proposal = await propose(work);
    await confirmThere(work, proposal);
    await answerHere(proposal, answer);
    await pollLinkProposals();
    expect(readProposals().find((row) => row.id === proposal.id)).toMatchObject({ status: "cancelled", error: "declined" });
    await nothingLinked(work);
  }
  // Nobody answers here until the request runs out.
  const unanswered = await propose(work);
  await confirmThere(work, unanswered);
  const expires = readProposals().find((row) => row.id === unanswered.id)!.expires;
  await pollLinkProposals({ ...proposalPorts, now: () => expires - 1 });
  expect(readProposals().find((row) => row.id === unanswered.id)).toMatchObject({ status: "waiting" });
  await pollLinkProposals({ ...proposalPorts, now: () => expires });
  expect(readProposals().find((row) => row.id === unanswered.id)).toMatchObject({ status: "expired" });
  await nothingLinked(work);
}, 60_000);

test("an approval withdrawn while the code travels creates no link", async () => {
  const work = await installs.install("withdrawn");
  const proposal = await propose(work);
  await confirmThere(work, proposal);
  await answerHere(proposal, { option: 0 });
  await pollLinkProposals({ ...proposalPorts, call: async (...args) => {
    const answer = await proposalPorts.call(...args);
    expect(answer.body.state).toBe("approved");
    await answerHere(proposal, { option: 1 });
    return answer;
  } });
  expect(status()).toEqual([["cancelled", "declined"]]);
  expect(peerRows()).toEqual([]);
  expect(sharedHere()).toEqual([]);
  expect([await there(work, "grants"), await sharedThere(work)]).toEqual([[], []]);
}, 60_000);

test("an address this install was linked to before links with no answer here", async () => {
  const name = "linked-before";
  const work = await installs.install(name);
  const first = await propose(work);
  await confirmThere(work, first);
  await answerHere(first, { option: 0 });
  await pollLinkProposals();
  const earlier = peerRows()[0]!;
  expect(earlier).toMatchObject({ url: work, state: "active" });
  // The other machine is installed afresh at the same address; the old link reads revoked here.
  await installs.stopInstall(work);
  fs.rmSync(path.join(installs.root, name), { recursive: true, force: true });
  expect(await installs.install(name)).toBe(work);
  await expect(syncPeer(earlier.id)).rejects.toMatchObject({ code: "revoked" });
  expect(peerRows()).toMatchObject([{ id: earlier.id, state: "revoked" }]);

  const again = await propose(work);
  await confirmThere(work, again);
  await pollLinkProposals();
  expect(readProposals().find((row) => row.id === again.id)).toMatchObject({ status: "linked" });
  expect(peerRows().filter((row) => row.state === "active")).toMatchObject([{ url: work }]);
  expect(await sharedThere(work)).toEqual([project]);
  expect(await there(work, "grants")).toHaveLength(1);
  // The second form recommends what it did before, nobody answered it here, and the link's outcome closed it.
  expect(findSeatRound(again.reviewId)!.questions![0]!.options.findIndex((option) => option.recommended)).toBe(0);
  expect(findSeatRound(again.reviewId)!.decision).toMatchObject({ decidedBy: { kind: "agent" } });
}, 90_000);

test("a solo form in both languages stays within the form limits at its longest, and only an address with no record recommends refusing", () => {
  const view = { id: "longest", url: "https://work.example.test", host: `${"h".repeat(80)}.example.test`, match: "ABCD-EFGH", status: "waiting" as const,
    expiresAt: 0, projects: Array.from({ length: 20 }, (_, index) => `project-${index}`), source: "seat" as const, confirmUrl: "https://work.example.test/links/authorize" };
  for (const language of ["en", "uk"] as const) {
    for (const owed of [null, "operator"] as const) {
      const questions = linkProposalForm(view, "m".repeat(100), language, owed).questions!.map(({ links: _links, ...question }) => question);
      expect(prototypeQuestionsSchema.safeParse(questions).error).toBeUndefined();
      expect(questions[0]!.options.findIndex((option) => option.recommended)).toBe(owed === "operator" ? 1 : 0);
    }
  }
});

test("a replaced seat reads back the proposal it filed and may not file another", async () => {
  const [work, other] = [await installs.install("proposed-before"), await installs.install("never-proposed")];
  const first = await propose(work);
  const ask = async (address: string) => {
    const answer = await agentLinksPOST(new NextRequest("http://127.0.0.1:1/api/links/agent", { method: "POST", headers: { ...HERE, "content-type": "application/json" },
      body: JSON.stringify({ action: "propose", clientRequestId: "repeat", address, project }) }), { ...seatWorld, orchestrator: () => "conversation_fixture_successor" });
    return [answer.status, await answer.json()];
  };
  const [status, body] = await ask(work) as [number, { proposal: Record<string, unknown>; nextStep: string }];
  expect([status, body.proposal.id, body.proposal.confirmUrl]).toEqual([200, first.id, undefined]);
  expect(await ask(other)).toMatchObject([403, { code: "not_permitted" }]);
  expect(readProposals()).toHaveLength(1);
}, 60_000);
