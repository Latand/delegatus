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
import https from "node:https";
import { execFileSync } from "node:child_process";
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
const operator = (base: string) => ({ cookie: fixtures.ownerCookie(base), "sec-fetch-site": "same-origin" });
async function page(base: string, route: string, body?: object, headers: Record<string, string> = operator(base)) {
  const response = await fetch(base + route, { method: body ? "POST" : "GET", headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}
const propose = async (a: string, b: string, projects: string[] = [key]) => {
  const answer = await page(a, "/api/links/connect", { url: b, projects });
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
  // The mixed-version check lends one side a clean checkout of the previous release.
  const a = await install("handoff-A", {}, process.env.LLV_LINK_TEST_CALLER);
  const b = await install("handoff-B", {}, process.env.LLV_LINK_TEST_RECEIVER);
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
  const OPERATOR = operator(b);
  const strangers: Record<string, string>[] = [
    {},
    { cookie: "llv_auth=wrong", "sec-fetch-site": "same-origin" },
    { authorization: "Bearer key" },
    { ...OPERATOR, "sec-fetch-site": "cross-site" },
    { ...OPERATOR, "sec-fetch-dest": "iframe" }, { ...OPERATOR, "x-llv-internal-service": "invalid" },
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
  const burned = String((await request(b, "/api/peer/v1/link/request", "POST", { ...asking, install: randomUUID(), challenge: challengeOf(other) })).body.request);
  for (let n = 0; n < 5; n++) expect((await request(b, "/api/peer/v1/link/claim", "POST", { v: 1, request: burned, verifier: randomBytes(32).toString("base64url") })).status).toBe(401);
  expect((await request(b, "/api/peer/v1/link/claim", "POST", { v: 1, request: burned, verifier: other })).body).toEqual({ state: "refused" });
  expect((await decide(b, burned, "link", [])).body.error).toBe("already-decided");

  // A late confirmation and a late collection both find it expired.
  const late = randomBytes(32).toString("base64url");
  const lateId = String((await request(b, "/api/peer/v1/link/request", "POST", { ...asking, install: randomUUID(), challenge: challengeOf(late) })).body.request);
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
  expect((await page(a, "/api/links/connect", { url: b })).body.error).toBe("rate-limited");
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
  expect((await fetch(`${a}/api/links/connect?id=${second.id}`, { method: "DELETE", headers: operator(a) })).status).toBe(200);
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

async function freshPair(prefix = "") {
  const ca = path.join(root, "fixture.pem"), pem = path.join(root, "private.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-keyout", pem, "-out", ca,
    "-subj", "/CN=board.example.test", "-addext", "subjectAltName=DNS:board.example.test"], { stdio: "ignore" });
  let b = "";
  const calls: string[] = [];
  const fault = { vouch: false, rewrite: false, diagnostic: "", reply: undefined as ((route: string) => Promise<void> | undefined) | undefined, hold: undefined as (() => Promise<void>) | undefined };
  const server = https.createServer({ key: fs.readFileSync(pem), cert: fs.readFileSync(ca) }, (incoming, outgoing) => {
    calls.push(incoming.url!);
    if (fault.diagnostic && incoming.url === "/api/peer/v1/pair") {
      incoming.resume();
      outgoing.writeHead(400, { "content-type": "application/json" });
      outgoing.end(JSON.stringify({ error: fault.diagnostic }));
      return;
    }
    const headers = { ...incoming.headers, ...(fault.rewrite ? { host: new URL(b).host, "x-forwarded-host": incoming.headers.host } : {}), "x-forwarded-proto": "https", ...(fault.vouch ? { authorization: "Bearer key" } : {}) };
    const forward = http.request({ hostname: "127.0.0.1", port: new URL(b).port, path: incoming.url, method: incoming.method, headers },
      async response => {
        await fault.reply?.(incoming.url!);
        outgoing.writeHead(response.statusCode!, response.headers);
        response.pipe(outgoing);
      });
    forward.on("error", () => outgoing.destroy());
    if (fault.hold) void fault.hold().then(() => incoming.pipe(forward));
    else incoming.pipe(forward);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  proxies.push(server);
  const origin = `https://board.example.test:${(server.address() as { port: number }).port}`;
  const site = { origin, ca };
  const start = (name: string) => install(prefix + name, {}, process.cwd(), site);
  b = await start("fresh-B");
  const a = await start("fresh-A");
  const headers = { ...operator(b), host: new URL(origin).host, origin };
  return { a, b, origin, calls, fault, headers, start };
}

test("fresh HTTPS installs verify silently, bind both presses, resume and sync without a save", async () => {
  const { a, b, origin, headers, calls, start, fault } = await freshPair();
  const OPERATOR = operator(a);
  const connect = (body: object, auth: Record<string, string> = OPERATOR) => page(a, "/api/links/connect", body, auth);
  const preview = { action: "preview", origin };
  const seat = await request(a, "/test/seat", "POST", { project: key });
  expect(seat.status).toBe(200);
  const strangers: Record<string, string>[] = [{}, { authorization: "Bearer key" }, { ...OPERATOR, "sec-fetch-site": "cross-site" },
    { ...OPERATOR, origin: "https://other.example.test" },
    { ...OPERATOR, "sec-fetch-dest": "iframe" }, { ...OPERATOR, "x-llv-internal-service": "invalid" },
    { ...OPERATOR, [VIEWER_SPAWN_CAPABILITY_HEADER]: await agentCapability(a) }];
  for (const auth of strangers) {
    for (const body of [preview, { url: origin }]) expect((await connect(body, auth)).status).toBe(403);
    const manual = await page(a, "/api/links/peers", { url: origin, code: "A".repeat(16) }, auth);
    expect(manual.status).toBe(403);
  }
  for (const invalid of [origin.replace("board.", "wrong."), "https://127.0.0.1", "http://board.example.test", origin + "/path"]) {
    expect((await connect({ action: "preview", origin: invalid })).status).toBeGreaterThanOrEqual(400);
  }
  const misleading = "<b>Server</b>\u202e\n" + "X".repeat(220);
  const prepared = await page(a, "/api/links/agent", { action: "propose", preview: true, clientRequestId: "fresh", address: origin, name: misleading },
    { [VIEWER_SPAWN_CAPABILITY_HEADER]: await agentCapability(a) });
  expect(prepared.status).toBe(200);
  expect(JSON.stringify(prepared.body)).not.toMatch(/verifier|confirmUrl|challenge/);
  const first = await connect({ action: "preview", ticket: prepared.body.linkPreview, conversation: seat.body.conversation });
  expect(first).toMatchObject({ status: 200, body: { preview: { origin } } });
  expect(JSON.stringify(first.body)).not.toMatch(/verifier|confirmUrl/);
  const draft = first.body.preview as { id: string; match: string; name: string };
  expect(draft.name).toBe(("<b>Server</b> " + "X".repeat(100)).slice(0, 100));
  const allow = { action: "allow", id: draft.id };
  for (const auth of strangers) expect((await connect(allow, auth)).status).toBe(403);
  expect((await connect({ ...allow, origin, projects: [key] })).status).toBe(400);
  expect(calls).toEqual([]);
  const [yes, duplicate] = (await Promise.all([connect(allow), connect(allow)])).sort((x, y) => x.status - y.status);
  expect([yes.status, duplicate.status]).toEqual([200, 409]);
  const proposal = yes.body.proposal as ProposalView;
  expect(proposal).toMatchObject({ url: origin, match: draft.match, projects: [] });
  expect(calls).toEqual(["/api/peer/v1/link/request"]);
  const reverseSeat = await request(b, "/test/seat", "POST", { project: key });
  const available = await page(b, "/api/links/agent", { action: "check" },
    { [VIEWER_SPAWN_CAPABILITY_HEADER]: await agentCapability(b) });
  expect(available.body).toMatchObject({ address: origin, canAcceptLinks: true, check: "ok", state: "ok" });
  const reverse = await page(b, "/api/links/agent", { action: "propose", preview: true, acceptHere: true, clientRequestId: "return" },
    { [VIEWER_SPAWN_CAPABILITY_HEADER]: await agentCapability(b) });
  const hint = await page(b, "/api/links/connect", { action: "preview", ticket: reverse.body.linkPreview, conversation: reverseSeat.body.conversation }, headers);
  expect(hint.body).toEqual({ acceptHere: origin });
  const id = requestId(proposal);
  expect((await page(b, `/api/links/authorize?request=${id}`)).status).toBe(404);
  expect((await decide(b, id, "link")).status).toBe(404);
  const right = await page(b, `/api/links/authorize?request=${id}`, undefined, headers);
  expect(right.body).toMatchObject({ requestedName: draft.name, match: draft.match, state: "pending", refusal: null });
  const claim = { v: 1, request: id, verifier: JSON.parse(stored("fresh-A", "proposals.json")).proposals[0].verifier };
  expect((await request(b, "/api/peer/v1/link/claim", "POST", claim)).status).toBe(401);
  fault.vouch = true;
  expect((await decide(b, id, "link", [], headers)).body.error).toBe("open-to-internet");
  fault.vouch = false;
  expect((await decide(b, id, "link", [], headers)).body.state).toBe("approved");
  expect((await decide(b, id, "link", [], headers)).status).toBe(409);
  fault.vouch = true;
  expect((await poll(a))[0]).toMatchObject({ status: "waiting", error: "peer-not-ready" });
  fault.vouch = false;
  await stopInstall(a);
  const resumed = await start("fresh-A");
  expect(await poll(resumed)).toMatchObject([{ status: "linked" }]);
  expect(await grants(b)).toHaveLength(1);
  const [peer] = await peers(resumed);
  await sync(resumed, peer.id);
  for (const name of ["fresh-A", "fresh-B"]) expect(JSON.parse(stored(name, "self.json"))).toMatchObject({ publicUrl: null, check: null });
  expect([await sharedKeys(resumed), await sharedKeys(b)]).toEqual([[], []]);
  await request(b, "/test/gate?off");
  expect((await request(resumed, `/api/links/peers/${peer.id}`, "POST")).status).not.toBe(200);
}, 60_000);

test("previews are bounded, cancelled, expired and forgotten across process restart", async () => {
  const { a, origin, calls, start } = await freshPair("bounds-");
  const preview = () => page(a, "/api/links/connect", { action: "preview", origin });
  const ids: { id: string }[] = [];
  for (let i = 0; i < 5; i++) ids.push((await preview()).body.preview as { id: string });
  expect((await preview()).status).toBe(429);
  const allow = (n: number) => page(a, "/api/links/connect", { action: "allow", id: ids[n].id });
  expect((await page(a, "/api/links/connect", { action: "cancel", id: ids[0].id })).status).toBe(200);
  expect((await allow(0)).status).toBe(409);
  await stopInstall(a);
  expect(await start("fresh-A")).toBe(a);
  expect((await allow(1)).status).toBe(409);
  ids.push((await preview()).body.preview as { id: string });
  await request(a, "/test/clock?offset=660000");
  expect((await allow(5)).status).toBe(409);
  ids.push((await preview()).body.preview as { id: string });
  expect((await request(a, "/api/links", "POST", { action: "save", label: "Changed", publicUrl: "" })).status).toBe(200);
  expect((await allow(6)).status).toBe(409);
  expect(calls).toEqual([]);
}, 60_000);

test("a copied name grants nothing and the admitted site follows the code through redemption", async () => {
  const { b, headers, origin } = await freshPair("code-");
  const verifier = "v".repeat(43);
  const asking = { v: 1, install: "1".repeat(36), label: "Copy", requestedName: "Original", challenge: challengeOf(verifier), origin: "https://other.example.test" };
  const filed = await page(b, "/api/peer/v1/link/request", asking, headers);
  const id = String(filed.body.request);
  expect(filed.status).toBe(200);
  expect((await page(b, "/api/links/authorize", undefined, headers)).status).toBe(404);
  expect((await page(b, "/api/peer/v1/link/request", { ...asking, install: "2".repeat(36) }, headers)).status).toBe(409);
  expect((await page(b, "/api/peer/v1/link/request", { ...asking, requestedName: "Swapped" }, headers)).status).toBe(409);
  const second = await page(b, "/api/peer/v1/link/request", { ...asking, challenge: challengeOf("w".repeat(43)), requestedName: "Second" }, headers);
  expect(second.body.request).not.toBe(id);
  expect((await page(b, `/api/links/authorize?request=${id}&requestedName=Other`, undefined, headers)).body.requestedName).toBe("Original");
  expect((await page(b, "/api/peer/v1/link/request", asking)).status).toBe(409);
  const claim = () => page(b, "/api/peer/v1/link/claim", { v: 1, request: id, verifier }, headers);
  expect((await claim()).body.state).toBe("pending");
  expect((await decide(b, id, "link", [], headers)).body.state).toBe("approved");
  const collected = await claim();
  expect(collected.body.state).toBe("approved");
  const pair = { code: collected.body.code, install: asking.install, label: asking.label, origin };
  expect((await page(b, "/api/peer/v1/pair", pair)).status).toBe(401);
  expect(await grants(b)).toEqual([]);
  expect((await page(b, "/api/peer/v1/pair", pair, headers)).status).toBe(200);
  expect((await page(b, "/api/peer/v1/pair", pair, headers)).status).toBe(410);
  expect(await grants(b)).toHaveLength(1);
}, 60_000);

test("the receiving key must still be active after a self-check and at pair", async () => {
  const { b, headers, fault } = await freshPair("key-");
  const verifier = "p".repeat(43), install = "3".repeat(36);
  const input = { v: 1, install, label: "Home", challenge: challengeOf(verifier) };
  const filed = await page(b, "/api/peer/v1/link/request", input, headers);
  const id = String(filed.body.request);
  const pause = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  fault.hold = () => { pause.resolve(); return resume.promise; };
  const decision = decide(b, id, "link", [], headers);
  try {
    await pause.promise;
    await request(b, "/test/gate?off");
  } finally { fault.hold = undefined; resume.resolve(); }
  expect((await decision).status).toBe(403);
  await request(b, "/test/gate");
  expect((await decide(b, id, "link", [], headers)).body.state).toBe("approved");
  const claimed = await page(b, "/api/peer/v1/link/claim", { v: 1, request: id, verifier }, headers);
  expect(claimed.body.state).toBe("approved");
  await request(b, "/test/gate?off");
  expect((await page(b, "/api/peer/v1/pair", { install, label: "Home", code: claimed.body.code }, headers)).status).not.toBe(200);
  expect(await grants(b)).toEqual([]);
}, 60_000);

test("a stale challenge cannot create a second request after collection", async () => {
  const b = await install("spent");
  const verifier = "s".repeat(43), installId = "4".repeat(36);
  const input = { v: 1, install: installId, label: "Home", challenge: challengeOf(verifier) };
  const ask = () => request(b, "/api/peer/v1/link/request", "POST", input);
  const id = String((await ask()).body.request);
  expect((await decide(b, id, "link", [])).body.state).toBe("approved");
  expect((await request(b, "/api/peer/v1/link/claim", "POST", { v: 1, request: id, verifier })).body.state).toBe("approved");
  expect((await ask()).status).toBe(409);
}, 60_000);

test("the perimeter cookie alone cannot start, answer or mint on either install", async () => {
  const a = await install("cookie-A"), b = await install("cookie-B");
  const perimeter = { cookie: "llv_auth=key", "sec-fetch-site": "same-origin" };
  const filed = await page(a, "/api/links/connect", { url: b }, perimeter);
  const mint = await page(b, "/api/links/codes", {}, perimeter);
  const { proposal } = await propose(a, b, []);
  const answer = await decide(b, requestId(proposal), "link", [], perimeter);
  expect([filed.status, mint.status, answer.status]).toEqual([403, 403, 403]);
  expect(JSON.parse(stored("cookie-B", "requests.json")).requests).toHaveLength(1);
  expect((await view(b, requestId(proposal))).state).toBe("pending");
  expect((await request(b, "/api/links/codes")).body.codes).toEqual([]);
  expect(await grants(b)).toEqual([]);
}, 60_000);

test("a manual code survives an independent automatic handoff and each redeems once", async () => {
  const a = await install("manual-A"), b = await install("manual-B");
  const code = (await request(b, "/api/links/codes", "POST")).body.code;
  const { proposal } = await propose(a, b, []);
  await decide(b, requestId(proposal), "link", []);
  expect((await poll(a))[0].status).toBe("linked");
  const redeem = () => request(b, "/api/peer/v1/pair", "POST", { code, install: "8".repeat(36), label: "Manual" });
  expect((await redeem()).status).toBe(200);
  expect((await redeem()).status).toBe(410);
  expect(await grants(b)).toHaveLength(2);
}, 60_000);

test("a changed live proxy blocks both redemption and authenticated use on an unsaved site", async () => {
  const { b, headers, fault } = await freshPair("rewrite-");
  const verifier = "f".repeat(43), install = "7".repeat(36);
  const filed = await page(b, "/api/peer/v1/link/request", { v: 1, install, label: "Home", challenge: challengeOf(verifier) }, headers);
  const id = String(filed.body.request);
  expect((await decide(b, id, "link", [], headers)).status).toBe(200);
  const claimed = await page(b, "/api/peer/v1/link/claim", { v: 1, request: id, verifier }, headers);
  const pair = () => page(b, "/api/peer/v1/pair", { code: claimed.body.code, install, label: "Home" }, headers);
  fault.rewrite = true;
  expect((await pair()).status).toBe(401);
  expect(await grants(b)).toEqual([]);
  fault.rewrite = false;
  const grant = (await pair()).body.grant as { id: string; token: string };
  const use = (route: string) => page(b, "/api/peer/" + route, undefined, { ...headers, "x-delegatus-peer": grant.id + "." + grant.token });
  expect((await use("v1/info")).status).toBe(200);
  fault.rewrite = true;
  for (const route of ["v1/info", "v1/self-check", "v2/info"]) expect((await use(route)).status).toBe(401);
  expect((await request(b, "/api/links")).body.self).toMatchObject({ publicUrl: null });
}, 60_000);

test("peer diagnostics cannot echo the verifier to storage, operator or agent", async () => {
  const { a, b, origin, headers, fault } = await freshPair("echo-");
  await request(a, "/test/seat", "POST", { project: key });
  const { proposal } = await propose(a, origin, []);
  await decide(b, requestId(proposal), "link", [], headers);
  const echoedValue = JSON.parse(stored("echo-fresh-A", "proposals.json")).proposals[0].verifier;
  fault.diagnostic = "unexpected " + echoedValue;
  await poll(a);
  const owner = await page(a, "/api/links/connect");
  const agent = await page(a, "/api/links/agent", { action: "check" }, { [VIEWER_SPAWN_CAPABILITY_HEADER]: await agentCapability(a) });
  expect([owner.status, agent.status]).toEqual([200, 200]);
  for (const data of [owner.body, agent.body]) {
    expect(JSON.stringify(data).includes(echoedValue)).toBe(false);
    expect(data.proposals).toMatchObject([{ status: "failed", error: "not-delegatus" }]);
  }
  expect(JSON.parse(stored("echo-fresh-A", "proposals.json")).proposals[0].error === "not-delegatus").toBe(true);
}, 60_000);

for (const cut of ["link/claim", "pair"]) test("restarting the caller after " + cut + " recovers the original grant", async () => {
  const { a, b, origin, headers, fault, start } = await freshPair("recover-" + cut.replace("/", "-"));
  const { proposal } = await propose(a, origin, []);
  const id = requestId(proposal);
  await decide(b, id, "link", [], headers);
  const pause = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  fault.reply = route => {
    if (route !== "/api/peer/v1/" + cut) return;
    pause.resolve();
    return resume.promise;
  };
  const interrupted = poll(a).catch(() => null);
  try {
    await pause.promise;
    await stopInstall(a);
    await interrupted;
    expect(await grants(b)).toHaveLength(cut === "pair" ? 1 : 0);
    const status = await page(b, "/api/links/authorize?request=" + id, undefined, headers);
    expect(status.body.state).toBe(cut === "pair" ? "linked" : "approved");
  } finally { fault.reply = undefined; resume.resolve(); }
  const resumed = await start("fresh-A");
  await request(resumed, "/test/clock?offset=61000");
  expect(await poll(resumed)).toMatchObject([{ id: proposal.id, status: "linked" }]);
  expect(await peers(resumed)).toHaveLength(1);
  expect(await grants(b)).toHaveLength(1);
  await request(b, "/test/clock?offset=660000");
  await sync(resumed, (await peers(resumed))[0].id);
}, 60_000);

test("two different reviews cannot redeem in parallel even if cleanup fails", async () => {
  const { a, b, origin, headers, fault } = await freshPair("tabs-");
  const preview = async () => (await page(a, "/api/links/connect", { action: "preview", origin })).body.preview as { id: string };
  const first = await preview(), second = await preview();
  const allow = (id: string) => page(a, "/api/links/connect", { action: "allow", id });
  const proposal = (await allow(first.id)).body.proposal as ProposalView;
  await decide(b, requestId(proposal), "link", [], headers);
  await request(b, "/test/fail-grant-delete?on=503");
  const pause = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  fault.reply = route => {
    if (route !== "/api/peer/v1/pair") return;
    pause.resolve();
    return resume.promise;
  };
  const connecting = poll(a);
  let another;
  try {
    await pause.promise;
    another = await allow(second.id);
    if (another.status === 200) await decide(b, requestId(another.body.proposal as ProposalView), "link", [], headers);
  } finally { fault.reply = undefined; resume.resolve(); }
  await connecting;
  await poll(a);
  expect(await grants(b)).toHaveLength(1);
  expect(await peers(a)).toHaveLength(1);
  expect(another.status).toBe(409);
}, 60_000);

test("a second approved request cannot redeem into an existing grant, and abandoned grants expire", async () => {
  const b = await install("parallel-B");
  const installId = "9".repeat(36);
  const collect = async (verifier: string) => {
    const filed = await request(b, "/api/peer/v1/link/request", "POST",
      { v: 1, install: installId, label: "Home", challenge: challengeOf(verifier) });
    const id = String(filed.body.request);
    expect((await decide(b, id, "link", [])).status).toBe(200);
    const claim = await request(b, "/api/peer/v1/link/claim", "POST", { v: 1, request: id, verifier });
    return { code: claim.body.code, install: installId, label: "Home" };
  };
  const first = await collect("a".repeat(43)), second = await collect("b".repeat(43));
  const redeem = (input: object) => request(b, "/api/peer/v1/pair", "POST", input);
  expect((await redeem(first)).status).toBe(200);
  expect((await redeem(second)).status).toBe(409);
  expect((await redeem({ ...first, resume: "b".repeat(43) })).status).toBe(410);
  expect(await grants(b)).toHaveLength(1);
  await request(b, "/test/clock?offset=660000");
  expect(await grants(b)).toEqual([]);
  expect((await redeem({ ...first, resume: "a".repeat(43) })).status).toBe(410);
}, 60_000);
