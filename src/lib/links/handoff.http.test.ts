/**
 * One-click linking between two isolated installs over their real routes
 * (docs/design/linked-installs.md M.14): the connecting install proposes, the
 * accepting install's operator confirms once, and the code crosses between the
 * two installs only. A makes every call; B never calls out to A.
 */
import { afterAll, afterEach, expect, test } from "bun:test";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

import { challengeOf, matchCode } from "./handoff";
import type { LinkRequestView } from "./linkRequests";
import type { ProposalView } from "./linkProposals";
import { createLinkTestInstalls } from "./testInstalls";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/spawnPolicy";

const fixtures = createLinkTestInstalls();
const { root, key, install, stopInstall, request, createOn, taskOn, sync } = fixtures;
const proxies: http.Server[] = [];
afterEach(async () => {
  for (const server of proxies.splice(0)) await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
  await fixtures.stopAll();
});
afterAll(fixtures.cleanup);

/** The signed-in browser page of the accepting install's operator. */
const OPERATOR = { cookie: "llv_auth=key", "sec-fetch-site": "same-origin" };
async function page(base: string, route: string, body?: object, headers: Record<string, string> = OPERATOR) {
  const response = await fetch(base + route, { method: body ? "POST" : "GET", headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}
const propose = async (a: string, b: string, projects: string[] = [key]) => {
  const answer = await request(a, "/api/links/connect", "POST", { url: b, projects });
  return { status: answer.status, error: answer.body.error as string | undefined, proposal: answer.body.proposal as ProposalView };
};
const requestId = (proposal: ProposalView) => new URL(proposal.confirmUrl!).searchParams.get("request")!;
const poll = async (a: string) => (await request(a, "/test/poll-links")).body as unknown as ProposalView[];
const decide = (b: string, id: string, decision: "link" | "refuse", share: string[] = [key], headers?: Record<string, string>) =>
  page(b, "/api/links/authorize", { request: id, decision, share }, headers);
const view = async (b: string, id: string) => (await page(b, `/api/links/authorize?request=${id}`)).body as unknown as LinkRequestView;
const peers = async (base: string) => (await request(base, "/api/links/peers")).body.peers as { id: string; url: string; state: string; error: string | null }[];
const grants = async (base: string) => (await request(base, "/api/links/grants")).body.grants as { id: string; label: string }[];
const sharedKeys = async (base: string) => ((await request(base, "/api/links/shared")).body.effective as { key: string }[]).map((row) => row.key);
const stored = (name: string, file: string) => fs.existsSync(path.join(root, name, "links", file)) ? fs.readFileSync(path.join(root, name, "links", file), "utf8") : "";

/** A reverse proxy in front of `upstream` with one fault. */
async function proxy(upstream: string, fault: "none" | "host" | "vouches", state: { fault: "none" | "host" | "vouches" } = { fault }) {
  const target = new URL(upstream);
  const server = http.createServer((incoming, outgoing) => {
    const headers = { ...incoming.headers };
    if (state.fault === "host") headers.host = target.host;
    if (state.fault === "vouches") headers.authorization = "Bearer key";
    const forward = http.request({ hostname: target.hostname, port: target.port, path: incoming.url, method: incoming.method, headers }, (answer) => {
      outgoing.writeHead(answer.statusCode!, answer.headers); answer.pipe(outgoing);
    });
    forward.on("error", () => outgoing.destroy());
    incoming.pipe(forward);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  proxies.push(server);
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, state };
}

test("one confirmation links two installs and shares the project on both; the code never leaves the two servers", async () => {
  const a = await install("handoff-A"), b = await install("handoff-B");
  const task = await createOn(b, "A task that crosses after one confirmation");
  const { status, proposal } = await propose(a, b);
  expect(status).toBe(200);
  expect(proposal).toMatchObject({ status: "waiting", url: b, projects: ["widget"] });
  const id = requestId(proposal);
  expect(proposal.confirmUrl).toBe(`${b}/links/authorize?request=${id}`);
  // Both sides show the same match code; nothing is granted or shared yet.
  const asked = await view(b, id);
  expect(asked).toMatchObject({ state: "pending", match: proposal.match, peer: "handoff-A", refusal: null, projects: [{ key, here: true, shared: false }] });
  expect((await poll(a))[0]).toMatchObject({ status: "waiting" });
  expect(await grants(b)).toEqual([]);
  expect(await sharedKeys(b)).toEqual([]);

  const confirmed = await decide(b, id, "link");
  expect([confirmed.status, confirmed.body.state]).toEqual([200, "approved"]);
  const done = (await poll(a))[0]!;
  expect(done).toMatchObject({ status: "linked" });
  expect(done.error).toBeUndefined();
  expect(done.confirmUrl).toBeUndefined();
  expect(await peers(a)).toMatchObject([{ id: done.peer, url: b, state: "active", error: null }]);
  expect(await grants(b)).toMatchObject([{ label: "handoff-A" }]);
  expect([await sharedKeys(a), await sharedKeys(b)]).toEqual([[key], [key]]);
  await sync(a, done.peer!);
  expect((await taskOn(a, task.id))?.text).toBe(task.text);

  // The code was spent by the connecting server and is nowhere to be read: B keeps its digest, A keeps neither.
  const codes = JSON.parse(stored("handoff-B", "grants.json")).codes as { used: boolean; install?: string }[];
  expect(codes).toHaveLength(1);
  expect(codes[0]).toMatchObject({ used: true });
  const aFiles = ["proposals.json", "peers.json", "self.json"].map((file) => stored("handoff-A", file)).join("\n");
  expect(aFiles).not.toMatch(/\b[0-9A-HJKMNP-TV-Z]{6}-[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}\b/);
  // A second confirmation or proposal changes nothing.
  expect((await decide(b, id, "link")).body.error).toBe("already-decided");
  expect((await propose(a, b)).error).toBe("already-linked");
  expect(await grants(b)).toHaveLength(1);
}, 60_000);

test("only the accepting install's signed-in operator can confirm", async () => {
  const a = await install("operator-A"), b = await install("operator-B");
  const { proposal } = await propose(a, b);
  const id = requestId(proposal);
  const seat = await request(b, "/test/seat", "POST", { project: key });
  expect(seat.status).toBe(200);
  const strangers: Record<string, string>[] = [
    {},
    { cookie: "llv_auth=wrong", "sec-fetch-site": "same-origin" },
    { authorization: "Bearer key" },
    { ...OPERATOR, "sec-fetch-site": "cross-site" },
    { ...OPERATOR, origin: "https://elsewhere.example.test" },
    // A conversation's own capability names an agent, with or without a cookie beside it.
    { ...OPERATOR, [VIEWER_SPAWN_CAPABILITY_HEADER]: await agentCapability(b) },
  ];
  for (const headers of strangers) {
    expect([(await decide(b, id, "link", [key], headers)).status, (await page(b, `/api/links/authorize?request=${id}`, undefined, headers)).status]).toEqual([403, 403]);
  }
  expect(await view(b, id)).toMatchObject({ state: "pending" });
  expect((await poll(a))[0]).toMatchObject({ status: "waiting" });
  expect(await grants(b)).toEqual([]);
  // The operator refusing ends it on both sides, with nothing granted or shared.
  expect((await decide(b, id, "refuse")).body.state).toBe("refused");
  expect((await poll(a))[0]).toMatchObject({ status: "refused" });
  expect([await grants(b), await peers(a), await sharedKeys(a), await sharedKeys(b)]).toEqual([[], [], [], []]);
}, 60_000);

async function agentCapability(base: string): Promise<string> {
  const answer = await request(base, "/test/capability", "POST", { project: key });
  expect(answer.status).toBe(200);
  return String(answer.body.capability);
}

test("a request expires, its code collects once, and only for the install that asked", async () => {
  const b = await install("collect-B");
  const verifier = randomBytes(32).toString("base64url");
  const asking = { v: 1, install: randomUUID(), label: "fixture asker", challenge: challengeOf(verifier), projects: [] };
  const filed = await request(b, "/api/peer/v1/link/request", "POST", asking);
  expect([filed.status, filed.body.match]).toEqual([200, matchCode(asking.challenge)]);
  const id = String(filed.body.request);
  // The same ask again answers with the same request.
  expect((await request(b, "/api/peer/v1/link/request", "POST", asking)).body.request).toBe(id);
  const claim = (secret = verifier) => request(b, "/api/peer/v1/link/claim", "POST", { v: 1, request: id, verifier: secret });
  expect((await claim()).body).toEqual({ state: "pending" });
  // Someone who saw the confirmation address holds the id and no secret.
  expect((await claim(randomBytes(32).toString("base64url"))).status).toBe(401);
  expect((await decide(b, id, "link", [])).status).toBe(200);
  const collected = await claim();
  expect(collected.body.state).toBe("approved");
  const code = String(collected.body.code);
  const again = await claim();
  expect([again.status, again.body]).toEqual([410, { error: "spent" }]);
  const redeem = (installId: string) => request(b, "/api/peer/v1/pair", "POST", { code, install: installId, label: "fixture asker" });
  expect((await redeem(randomUUID())).status).toBe(401);
  expect(await grants(b)).toEqual([]);
  expect((await redeem(asking.install)).status).toBe(200);
  expect((await redeem(asking.install)).status).toBe(410);
  expect(await grants(b)).toHaveLength(1);

  // Five wrong secrets end a request for good.
  const other = randomBytes(32).toString("base64url");
  const burned = String((await request(b, "/api/peer/v1/link/request", "POST", { ...asking, install: randomUUID(), label: "another asker", challenge: challengeOf(other) })).body.request);
  for (let n = 0; n < 5; n++) expect((await request(b, "/api/peer/v1/link/claim", "POST", { v: 1, request: burned, verifier: randomBytes(32).toString("base64url") })).status).toBe(401);
  expect((await request(b, "/api/peer/v1/link/claim", "POST", { v: 1, request: burned, verifier: other })).body).toEqual({ state: "refused" });
  expect((await decide(b, burned, "link", [])).body.error).toBe("already-decided");

  // A late confirmation and a late collection both find it expired.
  const late = randomBytes(32).toString("base64url");
  const lateId = String((await request(b, "/api/peer/v1/link/request", "POST", { ...asking, install: randomUUID(), label: "late asker", challenge: challengeOf(late) })).body.request);
  await request(b, "/test/clock?offset=660000");
  const refused = await decide(b, lateId, "link", []);
  expect([refused.status, refused.body.error]).toEqual([410, "expired"]);
  const lateClaim = await request(b, "/api/peer/v1/link/claim", "POST", { v: 1, request: lateId, verifier: late });
  expect([lateClaim.status, lateClaim.body]).toEqual([410, { error: "expired" }]);
  expect((await view(b, lateId)).state).toBe("expired");
}, 60_000);

test("a proposal nobody confirms expires on the connecting install, and waiting requests are few", async () => {
  const a = await install("expire-A"), b = await install("expire-B");
  const { proposal } = await propose(a, b, []);
  await request(b, "/test/clock?offset=660000");
  await request(a, "/test/clock?offset=660000");
  expect((await poll(a))[0]).toMatchObject({ id: proposal.id, status: "expired" });
  expect(await grants(b)).toEqual([]);
  await request(b, "/test/clock?offset=1300000");
  const file = () => request(b, "/api/peer/v1/link/request", "POST", { v: 1, install: randomUUID(), label: "fixture asker", challenge: createHash("sha256").update(randomUUID()).digest("hex") });
  for (let n = 0; n < 5; n++) expect((await file()).status).toBe(200);
  expect((await file()).status).toBe(429);
  expect((await request(a, "/api/links/connect", "POST", { url: b })).body.error).toBe("rate-limited");
}, 60_000);

test("an open-to-internet or host-rewriting proxy refuses the link at every step", async () => {
  const a = await install("proxy-A"), b = await install("proxy-B"), c = await install("proxy-C");
  // B behind a proxy that vouches for its callers as the operator: no request is even filed.
  const open = await proxy(b, "vouches");
  expect((await request(b, "/api/links", "POST", { action: "save", publicUrl: open.url })).body.state).toBe("open-to-internet");
  expect((await propose(a, open.url)).error).toBe("peer-not-ready");
  // C behind a proxy that rewrites Host: the confirmation's fresh check refuses it.
  const rewriting = await proxy(c, "host");
  expect((await request(c, "/api/links", "POST", { action: "save", publicUrl: rewriting.url })).body.state).toBe("host-rewritten");
  const { proposal } = await propose(a, rewriting.url);
  const refused = await decide(c, requestId(proposal), "link");
  expect([refused.status, refused.body.error]).toEqual([409, "host-rewritten"]);
  // The proxy is fixed, the operator confirms, and it breaks again before the code is collected: no code.
  rewriting.state.fault = "none";
  expect((await decide(c, requestId(proposal), "link")).body.state).toBe("approved");
  rewriting.state.fault = "host";
  expect((await poll(a))[0]).toMatchObject({ status: "waiting", error: "peer-not-ready" });
  expect(await grants(c)).toEqual([]);
  // Fixed once more, the same confirmation completes.
  rewriting.state.fault = "none";
  expect((await poll(a))[0]).toMatchObject({ status: "linked" });
  expect(await grants(c)).toHaveLength(1);
  expect(await grants(b)).toEqual([]);
}, 60_000);

test("a waiting proposal survives a restart, a withdrawn one never links, and an older install is named", async () => {
  let a = await install("restart-A");
  const b = await install("restart-B"), c = await install("restart-C");
  const first = (await propose(a, b)).proposal;
  const second = (await propose(a, c)).proposal;
  expect((await fetch(`${a}/api/links/connect?id=${second.id}`, { method: "DELETE" })).status).toBe(200);
  await stopInstall(a);
  a = await install("restart-A");
  expect((await decide(b, requestId(first), "link")).status).toBe(200);
  expect((await decide(c, requestId(second), "link")).status).toBe(200);
  const after = await poll(a);
  expect(after.find((row) => row.id === first.id)).toMatchObject({ status: "linked" });
  expect(after.find((row) => row.id === second.id)).toMatchObject({ status: "cancelled" });
  expect([(await grants(b)).length, (await grants(c)).length]).toEqual([1, 0]);

  // An install without the route answers a stranger's POST with 401.
  const old = http.createServer((incoming, outgoing) => { incoming.resume(); outgoing.writeHead(401, { "content-type": "application/json" }); outgoing.end(JSON.stringify({ error: "unauthorized" })); });
  await new Promise<void>((resolve) => old.listen(0, "127.0.0.1", resolve));
  proxies.push(old);
  expect((await propose(a, `http://127.0.0.1:${(old.address() as { port: number }).port}`)).error).toBe("peer-old");
}, 60_000);
