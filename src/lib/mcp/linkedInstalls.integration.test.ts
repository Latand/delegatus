/**
 * The seat links two installs through the MCP tools (docs/design/linked-installs.md
 * M.14): the SDK client, the tool policy and receipts, the exported route and a
 * second install in its own process. The operator allows the new address on the
 * form here and presses once on the accepting install; no code reaches the agent.
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { NextRequest } from "next/server";
import { checkEnvironment } from "../../../scripts/gate-cache";
import { createGateSandbox, isolatedEnvironment } from "../../../scripts/local-gate";

const original = { ...process.env }, root = createGateSandbox();
Object.assign(process.env, isolatedEnvironment(root, checkEnvironment(original)), { LLV_TOKEN: "key" });
delete process.env.LLV_SPAWN_CAPABILITY;
const { POST: mcpPOST } = await import("@/app/api/mcp/route");
const { POST: connect } = await import("@/app/api/links/connect/route");
const { POST: linkPOST } = await import("@/app/api/links/agent/route");
const peerRoute = await import("@/app/api/peer/v1/[...path]/route");
const selfCheck = await import("@/app/api/peer/v1/self-check/route");
const { setMcpHttpDependenciesForTests } = await import("./http");
const { agentRegistry, closeAgentRegistryForTests } = await import("@/lib/agent/registry");
const { spawnCapabilityDigest } = await import("@/lib/agent/callerClaims");
const { emptyLaunchProfile } = await import("@/lib/accounts/migration/contracts");
const { createMcpToolService, MemoryMcpReceiptStore, McpToolRefusal } = await import("./server");
const { viewerMcpBindings, viewerMcpToolPolicy } = await import("./bindings");
const { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent } = await import("@/lib/orchestrator/seats");
const { findSeatRound, loadSeatRounds } = await import("@/lib/prototypeReview/seatRounds");
const { recordProjectRemote } = await import("@/lib/projects/aliases");
const { projectIdentityFromRemote } = await import("@/lib/projects/identity");
const { saveAddress } = await import("@/lib/links/self");
const { patchShared, sharedProjects } = await import("@/lib/links/state");
const { claimInstall } = await import("@/lib/team/members");
const { teamStore, resetTeamStoreForTests } = await import("@/lib/team/store");
const { createWorkspace } = await import("@/lib/team/workspaces");
const { peerRows } = await import("@/lib/links/protocol");
const { pollLinkProposals, readProposals, stopLinkProposalPoller } = await import("@/lib/links/linkProposals");
const { LINK_QUESTION } = await import("@/lib/links/linkProposalSeat");
const { decisionsPOST } = await import("@/lib/prototypeReview/http");
const { prototypeWorld } = await import("@/lib/prototypeReview/world");
const { createLinkTestInstalls } = await import("@/lib/links/testInstalls");
const { shutdownTaskPageWorker } = await import("@/lib/links/taskPageWorker");

const installs = createLinkTestInstalls();
const servers: { stop(force: boolean): void }[] = [];
const clients: Client[] = [];
afterAll(async () => {
  stopLinkProposalPoller();
  for (const client of clients) await client.close();
  for (const server of servers) server.stop(true);
  await shutdownTaskPageWorker();
  setMcpHttpDependenciesForTests(null); closeAgentRegistryForTests(); resetTeamStoreForTests();
  await installs.cleanup();
  for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key];
  Object.assign(process.env, original); fs.rmSync(root, { recursive: true, force: true });
});

const CODE = /\b[0-9A-HJKMNP-TV-Z]{6}-[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}\b/;

test("a seat checks the address, proposes the link, the operator allows it here and presses there, and the shared project links both ways", async () => {
  // The accepting machine is a second install in its own process.
  const work = await installs.install("work");
  const identity = projectIdentityFromRemote(`https://${installs.remote}`, root)!;
  recordProjectRemote(identity);
  const project = identity.project;
  expect(project).toBe(installs.key);
  const registry = agentRegistry();
  const seatId = "conversation_fixture_link_seat", workerId = "conversation_fixture_link_worker";
  const capability = (conversationId: `conversation_${string}`, workspace?: { memberId: string; workspaceId: string }) => {
    const started = registry.beginSpawnRequest({ engine: "codex", cwd: root, explicitProject: project, transport: "structured", conversationId, role: "builder", clientAttemptId: conversationId,
      launchProfile: emptyLaunchProfile({ cwd: root, project, title: "Linking fixture", role: "worker", ...(workspace ? { workspace } : {}) }) });
    if (started.kind !== "created") throw new Error("fixture spawn not created");
    registry.settleSpawn(started.receipt.launchId, { key: { engine: "codex", sessionId: conversationId }, artifactPath: path.join(root, `${conversationId}.jsonl`), cwd: root, accountId: "default", status: "unhosted", host: null,
      claimEpoch: 0, claimOwner: null, pendingAction: null });
    return registry.rotateSpawnCapabilityForReceipt(started.receipt.launchId);
  };
  const seatCapability = capability(seatId), workerCapability = capability(workerId);
  beginOrchestratorSeatIntent({ project, mandate: "Own the fixture project", clientRequestId: "link-seat", mode: "existing", conversationId: seatId });
  completeOrchestratorSeatIntent({ project, clientRequestId: "link-seat", conversationId: seatId, path: null });

  const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (incoming) => {
    const pathname = new URL(incoming.url).pathname;
    const request = new NextRequest(incoming);
    if (pathname === "/api/mcp") return mcpPOST(request);
    if (pathname === "/api/links/agent") return linkPOST(request);
    if (pathname === "/api/peer/v1/self-check") return selfCheck.POST(request);
    if (pathname.startsWith("/api/peer/v1/")) return peerRoute.POST(request, { params: Promise.resolve({ path: pathname.slice("/api/peer/v1/".length).split("/") }) });
    return new Response("not found", { status: 404 });
  } });
  servers.push(listener);
  // A proxy in front of this install that rewrites Host, as the live one did.
  const rewriting = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (incoming) => {
    const url = new URL(incoming.url);
    const headers = new Headers(incoming.headers);
    headers.set("host", `127.0.0.1:${listener.port}`);
    return fetch(`http://127.0.0.1:${listener.port}${url.pathname}${url.search}`, { method: incoming.method, headers, body: incoming.body });
  } });
  servers.push(rewriting);

  const bindings = viewerMcpBindings(undefined, { post: async (pathname, body, headers) => {
    const answer = await fetch(new URL(pathname, listener.url), { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });
    const result = await answer.json() as Record<string, unknown>;
    if (!answer.ok) throw new McpToolRefusal(String(result.error), { code: String(result.code), status: answer.status, retryable: answer.status >= 500 });
    return result;
  } });
  const service = createMcpToolService(bindings, new MemoryMcpReceiptStore(), viewerMcpToolPolicy());
  setMcpHttpDependenciesForTests({ service: async () => service, conversationForCapability: (value) => registry.conversationIdForSpawnCapabilityDigest(spawnCapabilityDigest(value)) });
  const client = async (value: string) => { const made = new Client({ name: "link-fixture", version: "1" }); clients.push(made);
    await made.connect(new StreamableHTTPClientTransport(new URL("/api/mcp", listener.url), { requestInit: { headers: { "x-llv-spawn-capability": value } } })); return made; };
  const seat = await client(seatCapability), worker = await client(workerCapability);
  const call = async (who: Client, name: string, args: Record<string, unknown>) => (await who.callTool({ name, arguments: args })).structuredContent as Record<string, unknown>;

  expect(await call(worker, "link_propose", { clientRequestId: "worker-propose", address: work })).toMatchObject({ ok: false, code: "not_permitted" });
  expect(await call(worker, "link_share_project", { clientRequestId: "worker-share" })).toMatchObject({ ok: false, code: "not_permitted" });
  expect(readProposals()).toEqual([]);

  expect(await call(seat, "link_check_address", {})).toMatchObject({ ok: true, address: null, canAcceptLinks: false, linked: [] });
  // The address is the operator's to save; the check then names the fault and the corrected proxy.
  expect((await saveAddress(`http://127.0.0.1:${rewriting.port}`, "pc")).refusal).toBeUndefined();
  const faulty = await call(seat, "link_check_address", {}) as { check: string; canAcceptLinks: boolean; proxy: { target: string; caddy: string; nginx: string } };
  expect(faulty).toMatchObject({ check: "host-rewritten", canAcceptLinks: false });
  expect(faulty.proxy.caddy).toContain(`127.0.0.1:${rewriting.port} {`);
  expect(faulty.proxy.caddy).toContain(`reverse_proxy ${faulty.proxy.target}`);
  expect(faulty.proxy.nginx).toContain("proxy_set_header Host $http_host;");
  expect((await saveAddress(`http://127.0.0.1:${listener.port}`, "pc")).refusal).toBeUndefined();
  expect(await call(seat, "link_check_address", {})).toMatchObject({ check: "ok", canAcceptLinks: true });

  expect(await call(seat, "link_propose", { clientRequestId: "foreign-project", address: work, project: `repo-${"f".repeat(32)}` })).toMatchObject({ ok: false, code: "not_permitted" });
  const prepare = { preview: true, name: "Server", address: "https://board.example.test" };
  expect(await call(worker, "link_propose", { ...prepare, clientRequestId: "worker-preview" })).toMatchObject({ ok: false, code: "not_permitted" });
  const reply = await call(seat, "link_propose", { ...prepare, clientRequestId: "preview" });
  expect(reply).toMatchObject({ ok: true, linkPreview: expect.any(String) });
  expect(JSON.stringify(reply)).not.toMatch(/verifier|confirmUrl|challenge/);
  expect(await call(seat, "link_propose", { preview: true, acceptHere: true, clientRequestId: "accept" })).toMatchObject({ ok: true, linkPreview: expect.any(String) });
  expect(readProposals()).toEqual([]);
  const prepared = await call(seat, "link_propose", { clientRequestId: "propose", address: work, project }) as { linkPreview: string };
  expect(prepared.linkPreview).toBeString();
  expect(readProposals()).toEqual([]);
  const { soloBrowserSession } = await import("@/lib/agent/operatorSession");
  const ownerCookie = "llv_auth=key; llv_link_owner=" + soloBrowserSession(Date.now(), "link-owner");
  const press = (body: object) => connect(new NextRequest(new URL("/api/links/connect", listener.url), { method: "POST",
    headers: { host: listener.url.host, cookie: ownerCookie, "sec-fetch-site": "same-origin" }, body: JSON.stringify(body) }));
  const shown = await press({ action: "preview", ticket: prepared.linkPreview, conversation: seatId });
  expect(shown.status).toBe(200);
  const started = await press({ action: "allow", id: (await shown.json()).preview.id });
  expect(started.status).toBe(200);
  const proposed = await started.json() as { proposal: { id: string; status: string; reviewId: string; match: string; confirmUrl?: string } };
  expect(proposed).toMatchObject({ proposal: { status: "waiting" } });
  // Neither the confirmation address nor a code reaches the agent.
  expect(JSON.stringify(prepared)).not.toContain("confirmUrl");
  expect(JSON.stringify(proposed)).not.toMatch(CODE);
  const form = findSeatRound(proposed.proposal.reviewId)!;
  expect(form.questions).toHaveLength(1);
  expect(form.questions![0]!.id).toBe(LINK_QUESTION);
  const confirmUrl = form.questions![0]!.links![0]!.href;
  expect(confirmUrl.startsWith(`${work}/links/authorize?request=`)).toBe(true);
  // Asking again answers with the same proposal and form.
  const again = await call(seat, "link_propose", { clientRequestId: "propose-again", address: work, project });
  expect(again).toMatchObject({ proposal: { id: proposed.proposal.id, reviewId: proposed.proposal.reviewId } });
  expect(loadSeatRounds()).toHaveLength(1);
  expect(await pollLinkProposals()).toBe(true);
  expect(peerRows()).toEqual([]);

  // The operator's press, on the accepting install's page.
  const request = new URL(confirmUrl).searchParams.get("request")!;
  const { review } = await fetch(work + "/api/links/authorize?request=" + request, {
    headers: { cookie: installs.ownerCookie(work), "sec-fetch-site": "same-origin" } }).then(r => r.json());
  const pressed = await fetch(`${work}/api/links/authorize`, { method: "POST", headers: { cookie: installs.ownerCookie(work), "sec-fetch-site": "same-origin", "content-type": "application/json" },
    body: JSON.stringify({ request, review, decision: "link", share: [project] }) });
  expect([pressed.status, (await pressed.json() as { state: string }).state]).toEqual([200, "approved"]);
  // This install has no link record of that address, so it waits for the answer here.
  await pollLinkProposals();
  expect([readProposals()[0]!.status, peerRows()]).toEqual(["waiting", []]);
  const allowed = await decisionsPOST(new NextRequest(new URL("/api/projects/decisions", listener.url), { method: "POST",
    headers: { host: `127.0.0.1:${listener.port}`, cookie: "llv_auth=key", "sec-fetch-site": "same-origin", "content-type": "application/json" },
    body: JSON.stringify({ project, reviewId: proposed.proposal.reviewId, chosen: [], comment: "", answers: [{ questionId: LINK_QUESTION, options: [0] }] }) }),
    { ...prototypeWorld, orchestrator: () => null });
  expect(allowed.status).toBe(200);
  await pollLinkProposals();
  expect(readProposals()[0]).toMatchObject({ status: "linked" });
  expect(findSeatRound(proposed.proposal.reviewId)!.decision).toMatchObject({ decidedBy: { kind: "operator" } });
  expect(sharedProjects().map((row) => row.key)).toEqual([project]);
  const linked = await call(seat, "link_share_project", { clientRequestId: "share" }) as { machines: { machine: string; project: string }[] };
  expect(linked).toMatchObject({ ok: true, shared: true, machines: [{ machine: "work", project: "linked" }] });
  expect(await call(seat, "link_share_project", { clientRequestId: "share-unknown", machine: "elsewhere" })).toMatchObject({ ok: false, code: "machine_unknown" });
  expect((await call(seat, "link_check_address", {}) as { linked: { machine: string; project: string }[] }).linked).toMatchObject([{ machine: "work", project: "linked" }]);
  const grants = await (await fetch(`${work}/api/links/grants`)).json() as { grants: { label: string }[] };
  expect(grants.grants).toMatchObject([{ label: "pc" }]);

  // On a team install sharing with linked machines is the owner's, and an agent a member directs manages no link at all.
  const store = teamStore();
  const { member: owner } = claimInstall(store, "Owner", { surface: "desktop", browser: "chrome" });
  const memberId = "m_fixture_member", workspaceId = `w_${"d".repeat(32)}`;
  store.insertMember({ ...owner, id: memberId, name: "Member", role: "member", createdBy: owner.id });
  createWorkspace(store, owner, { id: workspaceId, name: "Fixture", projects: [project] });
  patchShared({ project, enabled: false });
  expect(await call(seat, "link_share_project", { clientRequestId: "team-share" })).toMatchObject({ ok: false, code: "owner_shares" });
  expect(sharedProjects()).toEqual([]);
  expect(await call(seat, "link_check_address", {})).toMatchObject({ ok: true, check: "ok" });
  const { mintSession } = await import("@/lib/team/sessions");
  const { teamPerimeter } = await import("@/lib/team/gate");
  const { safeNextPath } = await import("@/lib/team/contract");
  const { POST: approve } = await import("@/app/api/links/authorize/route");
  const next = "/links/authorize?request=" + request;
  const redirect = teamPerimeter(new NextRequest(new URL(next, listener.url), { headers: { accept: "text/html" } }));
  if (!redirect || redirect === "admit") throw Error("missing sign-in redirect");
  expect(safeNextPath(new URL(redirect.headers.get("location")!).searchParams.get("next"))).toBe(next);
  const memberSession = mintSession(store, memberId, "invite", { surface: "desktop", browser: "chrome" });
  for (const route of [approve, connect]) for (const cookie of ["llv_auth=key", "llv_member=" + memberSession.value]) {
    const refused = await route(new NextRequest(listener.url, { method: "POST", headers: { host: listener.url.host, cookie }, body: "{}" }));
    expect(refused.status).toBe(403);
  }
  const directedId = "conversation_fixture_member_agent" as const;
  const directed = capability(directedId, { memberId, workspaceId });
  // Even named as the operator's own session, it holds only that member's project reach.
  process.env.LLV_ROOT_CONVERSATION_ID = directedId;
  const direct = async (body: object) => {
    const answer = await fetch(new URL("/api/links/agent", listener.url), { method: "POST", headers: { "x-llv-spawn-capability": directed, "content-type": "application/json" }, body: JSON.stringify(body) });
    return [answer.status, (await answer.json() as { code?: string }).code];
  };
  for (const body of [{ action: "check" }, { action: "share", clientRequestId: "directed-share" }, { action: "propose", clientRequestId: "directed-propose", address: work }]) {
    expect(await direct(body)).toEqual([403, "not_permitted"]);
  }
  expect(sharedProjects()).toEqual([]);
  expect(readProposals().filter((row) => row.status === "waiting")).toEqual([]);
}, 90_000);
