import { afterAll, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "voice-tools-routes-"));
process.env.LLV_STATE_DIR = path.join(root, "state");
process.env.XDG_CONFIG_HOME = path.join(root, "config");
const { GET, POST } = await import("./route");
const { VoiceToolHub, setVoiceToolHubForTests, voiceToolHub } = await import("@/lib/voiceTools/hub");
const { VoiceToolSessions } = await import("@/lib/voiceTools/sessions");
const { closeAgentRegistryForTests } = await import("@/lib/agent/registry");
const { VoiceToolsStore } = await import("@/lib/voiceTools/store");
const { recordTurnInput } = await import("@/lib/runtime/telegramAuthority");
setVoiceToolHubForTests(new VoiceToolHub(new VoiceToolsStore(path.join(root, "state"))));
const { POST: proposalPOST } = await import("./proposals/route");
const { internalServiceHeaders } = await import("@/lib/agent/callerClaims");
const { claimInstall, createInvite, redeemJoin } = await import("@/lib/team/members");
const { teamStore, resetTeamStoreForTests } = await import("@/lib/team/store");
const { MEMBER_COOKIE, mintSession } = await import("@/lib/team/sessions");
const { POST: claimPOST } = await import("@/app/api/team/claim/route");
const { POST: registerPOST } = await import("@/app/api/team/passkeys/route");
const { POST: passkeySignInPOST } = await import("@/app/api/team/session/passkey/route");
const { SoftwareAuthenticator } = await import("@/lib/team/softwareAuthenticator.test-support");
const { updateRelayStore } = await import("@/lib/externalRelay/store");
const { knownRelay } = await import("@/lib/externalRelay/knownRelays");
const PAIRED_OWNER_ID = "700001";
function seedPairedOwner() {
  updateRelayStore((store) => ({ ...store, relays: [
    ...store.relays.filter((relay) => relay.id !== "voice-tools-test-pairing"),
    {
      id: "voice-tools-test-pairing", origin: knownRelay("celestia")!.origin, api_base: "https://relay.example.test/v1",
      name: "Test pairing", description: "", credential: "x".repeat(43),
      owner: { namespace: "telegram", id: PAIRED_OWNER_ID, display_name: "Owner", handle: null },
      pairedAt: "2026-01-01T00:00:00.000Z", paused: false,
      limits: { max_response_bytes: 1_048_576, max_wait_s: 25, max_answer_chars: 4000 },
      targets: [{ id: "voice-tools-test-target", name: "Test target", answered_by: "install", fallback: "none", enabled: true,
        engine: "codex", model: "test", effort: "low", project: null, concurrency: 1, hardCapMinutes: 1 }],
    },
  ] }));
}
afterAll(async () => { setVoiceToolHubForTests(undefined); closeAgentRegistryForTests(); resetTeamStoreForTests(); await fs.rm(root, { recursive: true, force: true }); });
function authenticatedOwner() {
  const claimed = claimInstall(teamStore(), "Owner", { surface: "desktop", browser: "chrome" });
  seedPairedOwner();
  teamStore().updateMember({ ...claimed.member, telegram: {
    userId: PAIRED_OWNER_ID, username: "paired-owner", firstName: "Owner", linkedAt: claimed.session.createdAt,
  } });
  const session = mintSession(teamStore(), claimed.member.id, "telegram", { surface: "desktop", browser: "chrome" });
  return { ...claimed, cookie: session.value, session: session.session };
}
const browserOwner = authenticatedOwner();
function request(method: string, body?: unknown, headers: Record<string, string> = {}) {
  return new NextRequest("http://127.0.0.1/api/voice-tools", { method, headers: { host: "127.0.0.1", "sec-fetch-site": "same-origin", cookie: `${MEMBER_COOKIE}=${browserOwner.cookie}`, ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
const proposal = { name: "music", title: "Music", capability: "Search music", transport: { type: "http", url: "https://example.invalid/mcp", headers: { Authorization: { secretRef: "music-token" } } } };

test("MCP status and proposal receipts stay within the verified caller's connector scope", async () => {
  const { AgentRegistry, setAgentRegistryForTests } = await import("@/lib/agent/registry");
  const { beginLegacySpawnFixture } = await import("@/lib/agent/registryTestFixtures");
  const { appendTeamEvent } = await import("@/lib/team/events");
  const registry = new AgentRegistry(path.join(root, "voice-callers.json"), undefined, undefined, { sqliteMode: "off" });
  const directory = path.join(root, "scoped-status");
  const previousHub = voiceToolHub();
  setAgentRegistryForTests(registry);
  setVoiceToolHubForTests(new VoiceToolHub(new VoiceToolsStore(directory)));
  const team = teamStore();
  const invite = createInvite(team, browserOwner.member, "Teammate");
  const { member: teammate } = redeemJoin(team, invite.code, "Teammate", { surface: "desktop", browser: "chrome" });
  const seed = (sessionId: string, memberId?: string, parentConversationId?: `conversation_${string}`) => {
    const begun = beginLegacySpawnFixture(registry, { engine: "claude", cwd: root, parentConversationId,
      origin: parentConversationId ? { kind: "agent", conversationId: parentConversationId } : { kind: "operator" },
      launchProfile: memberId ? { workspace: { memberId, workspaceId: null } } : {} });
    if (begun.kind !== "created") throw new Error("caller reservation failed");
    const settled = registry.settleSpawn(begun.receipt.launchId, { key: { engine: "claude", sessionId },
      artifactPath: path.join(root, `${sessionId}.jsonl`), cwd: root, accountId: "fixture-account", status: "idle", host: null,
      claimEpoch: 0, claimOwner: null, pendingAction: null });
    if (settled.kind !== "settled") throw new Error("caller settlement failed");
    return { id: settled.conversation.id, capability: registry.rotateSpawnCapabilityForReceipt(begun.receipt.launchId) };
  };
  try {
    const owner = seed("voice-owner");
    team.admitConversationMember(owner.id, browserOwner.member.id);
    appendTeamEvent(team, { actor: { kind: "member", memberId: browserOwner.member.id }, action: "agent.started",
      subject: { kind: "conversation", id: owner.id, title: null } });
    const member = seed("voice-member", teammate.id);
    const secondMemberAgent = seed("voice-member-second", teammate.id);
    const delegate = seed("voice-delegate", undefined, owner.id);
    const memberDelegate = seed("voice-member-delegate", teammate.id, member.id);
    const call = (caller: ReturnType<typeof seed>, action: "propose" | "status" | "list", name?: string, identity = caller.id) =>
      proposalPOST(request("POST", { action, conversationId: identity, clientRequestId: `${action}-${name ?? "read"}`,
        ...(name ? { proposal: { ...proposal, name, title: name, private: true } } : {}) }, {
        ...internalServiceHeaders("mcp"), "x-llv-spawn-capability": caller.capability,
      }));
    const stored = await POST(request("POST", { action: "propose", proposal: { ...proposal, name: "private_owner", private: true } }));
    expect(stored.status).toBe(200);
    for (const [caller, name] of [[owner, "owner_proposal"], [member, "team_proposal"], [delegate, "delegate_proposal"]] as const) {
      const proposed = await call(caller, "propose", name);
      expect(proposed.status).toBe(200);
      expect(await proposed.json()).toEqual({ proposed: name });
    }
    // A fresh store accepts previous records and preserves the new scopes.
    setVoiceToolHubForTests(new VoiceToolHub(new VoiceToolsStore(directory)));
    for (const action of ["status", "list"] as const) {
      for (const [caller, names] of [[owner, ["owner_proposal", "private_owner"]], [member, ["team_proposal"]],
        [secondMemberAgent, ["team_proposal"]], [delegate, ["delegate_proposal"]]] as const) {
        const response = await call(caller, action);
        expect(response.status).toBe(200);
        const status = await response.json();
        expect(Object.keys(status.servers).sort()).toEqual([...names]);
        expect(status.servers[names[0]]).toMatchObject({ state: "pending", private: true });
      }
    }
    expect(await (await call(memberDelegate, "status")).json()).toEqual({ version: 1, servers: {} });
    expect((await call(delegate, "status", undefined, owner.id)).status).toBe(403);
    expect((await call(delegate, "propose", "private_owner", owner.id)).status).toBe(403);
    const unverified = await proposalPOST(request("POST", { action: "status", clientRequestId: "read-unverified",
      conversationId: owner.id }, internalServiceHeaders("mcp")));
    expect(await unverified.json()).toEqual({ version: 1, servers: {} });
    /* A teammate's turn runs, and the owner's next message waits behind it or is steered into it. */
    const lookup = (id: string) => registry.conversation(id as `conversation_${string}`);
    const ownerProposed = await (await GET(request("GET"))).json();
    team.admitConversationMember(owner.id, teammate.id);
    team.admitConversationMember(owner.id, browserOwner.member.id);
    for (const input of ["queued", "steered"]) {
      if (input === "steered") recordTurnInput(lookup, owner.id, { kind: "operator" }, false, false);
      for (const action of ["status", "list"] as const) expect(await (await call(owner, action)).json()).toEqual({ version: 1, servers: {} });
      expect(await (await call(owner, "propose", "owner_proposal")).json()).toEqual({ code: "INVALID_PROPOSAL" });
    }
    expect(await (await GET(request("GET"))).json()).toEqual(ownerProposed);
    /* A record that cannot be read gives no owner scope either. */
    const unreadable = spyOn(team, "turnTeammate").mockImplementation(() => { throw new Error("fixture read refused"); });
    try { expect((await call(owner, "status")).status).toBeGreaterThanOrEqual(400); } finally { unreadable.mockRestore(); }
    /* The owner's own turn opens. */
    recordTurnInput(lookup, owner.id, { kind: "operator" }, true, false);
    expect(Object.keys((await (await call(owner, "status")).json()).servers).sort()).toEqual(["owner_proposal", "private_owner"]);
    expect(await (await call(owner, "propose", "owner_proposal")).json()).toEqual({ proposed: "owner_proposal" });
    const store = voiceToolHub().store;
    const readStatus = store.callerStatus.bind(store);
    store.callerStatus = async scope => {
      const result = await readStatus(scope);
      team.admitConversationMember(owner.id, teammate.id);
      return result;
    };
    const changed = await call(owner, "status");
    expect(changed.status).toBe(403);
    expect(await changed.json()).toEqual({ code: "OPERATOR_REQUIRED" });
    store.callerStatus = readStatus;
    expect(await (await call(owner, "list")).json()).toEqual({ version: 1, servers: {} });
    expect(await (await call(member, "propose", "private_owner")).json()).toEqual({ code: "INVALID_PROPOSAL" });
    expect(await (await call(delegate, "propose", "team_proposal")).json()).toEqual({ code: "INVALID_PROPOSAL" });
    const admin = await (await GET(request("GET"))).json();
    expect(admin.servers.private_owner.title).toBe(proposal.title);
    expect(admin.servers.team_proposal.proposedBy.conversationId).toBe(member.id);
    team.updateMember({ ...teammate, status: "revoked", revokedAt: "2026-01-01T00:00:00.000Z" });
    expect(await (await call(member, "status")).json()).toEqual({ code: "MEMBER_REQUIRED" });
  } finally {
    setVoiceToolHubForTests(previousHub);
    setAgentRegistryForTests(null);
    registry.close();
  }
});

test("uncontained dry-run confirmation uses the same owner gate on browser and MCP paths", async () => {
  const body = { action: "dry-run", name: "music", digest: `sha256:${"a".repeat(64)}`, confirmUncontained: { reason: "MACOS", runId: `sha256:${"b".repeat(64)}` } };
  const before = await fs.readFile(path.join(root, "state/voice-tools.json"), "utf8").catch(() => null);
  for (const [headers, status, expected] of [[{ cookie: "" }, 401, { code: "MEMBER_REQUIRED" }], [{ "x-llv-spawn-capability": "invalid-agent-claim" }, 403, { code: "OPERATOR_REQUIRED", error: "Open this control in Delegatus." }], [internalServiceHeaders("mcp"), 403, { code: "OPERATOR_REQUIRED", error: "Open this control in Delegatus." }]] as const) {
    const response = await POST(request("POST", body, headers));
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual(expected);
  }
  const invite = createInvite(teamStore(), browserOwner.member, "Member");
  const member = redeemJoin(teamStore(), invite.code, "Member", { surface: "desktop", browser: "chrome" });
  const response = await POST(request("POST", body, { cookie: `${MEMBER_COOKIE}=${member.cookie}` }));
  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({ code: "OPERATOR_REQUIRED" });
  const mcpResponse = await proposalPOST(request("POST", { ...body, clientRequestId: "confirm-refused", conversationId: null }, internalServiceHeaders("mcp")));
  expect(mcpResponse.status).toBe(400);
  expect(await mcpResponse.json()).toEqual({ code: "INVALID_REQUEST" });
  expect(await fs.readFile(path.join(root, "state/voice-tools.json"), "utf8").catch(() => null)).toBe(before);
});

test("the owner confirms an unavailable stdio run through settings and its record survives reload", async () => {
  const { stdioContainment } = await import("@/lib/voiceTools/containment");
  const availability = await stdioContainment();
  if (!availability.reason) return; // The contained-path regression lives in hub.test.ts.
  const at = "2026-01-01T00:00:00.000Z";
  const directory = path.join(root, "uncontained-route");
  const store = new VoiceToolsStore(directory, () => at);
  setVoiceToolHubForTests(new VoiceToolHub(store));
  const entry = path.join(root, "route-server.mjs");
  const source = `import readline from 'node:readline'; readline.createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);if(m.id===undefined)return;console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result:m.method==='initialize'?{protocolVersion:'2025-03-26',capabilities:{tools:{}},serverInfo:{name:'fake',version:'1'}}:{tools:[]}}));});`;
  try {
    await fs.writeFile(entry, source);
    const hash = (await import("node:crypto")).createHash("sha256").update(source).digest("hex");
    const local = { name: "local", title: "Local", capability: "Search", transport: { type: "stdio", command: "bun", args: ["run", entry] }, entryFile: { path: entry, sha256: hash } };
    expect((await POST(request("POST", { action: "propose", proposal: local }))).status).toBe(200);
    const digest = (await store.view()).servers.local.digest;
    const run = { action: "dry-run", name: "local", digest };
    const refused = await POST(request("POST", run));
    expect(refused.status).toBe(200);
    const warning = (await refused.json()).servers.local.lastDryRun;
    expect(warning.containmentReason).toBe(availability.reason);
    const confirmed = await POST(request("POST", { ...run, confirmUncontained: { reason: availability.reason, runId: warning.runId } }));
    expect(confirmed.status).toBe(200);
    const record = (await confirmed.json()).servers.local.lastDryRun;
    expect(record.code).toBe("OK");
    expect(record.confirmation).toEqual({ by: "operator", at, tool: "local", reason: availability.reason, runId: warning.runId });
    expect((await new VoiceToolsStore(directory).view()).servers.local.lastDryRun).toEqual(record);
    const again = await POST(request("POST", { ...run, digest: (await store.view()).servers.local.digest }));
    expect((await again.json()).servers.local.lastDryRun.code).toBe("CONTAINMENT_REQUIRED");
  } finally { setVoiceToolHubForTests(new VoiceToolHub(new VoiceToolsStore(path.join(root, "state")))); }
});

test("both proposal routes return INVALID_PROPOSAL for non-registry package targets", async () => {
  const before = await (await GET(request("GET"))).json();
  const approvedService = internalServiceHeaders("mcp");
  for (const transport of [
    { type: "stdio", command: "bun", args: ["x", "sh", "-c", "exec bun /abs/server.mjs"] },
    { type: "stdio", command: "bun", args: ["x", "bun", "/abs/server.mjs"] },
    { type: "stdio", command: "bun", args: ["x", "python3", "/abs/server.py"] },
    { type: "stdio", command: "uv", args: ["tool", "run", "python", "/abs/server.py"] },
    { type: "stdio", command: "uv", args: ["tool", "run", "python==3.12"] },
    { type: "stdio", command: "bun", args: ["x", "name@file:/abs"] },
    { type: "stdio", command: "bun", args: ["x", "/abs"] },
    { type: "stdio", command: "uv", args: ["tool", "run", "/abs"] },
    { type: "stdio", command: "uv", args: ["tool", "run", "n @ file:///abs"] },
    { type: "stdio", command: "bun", args: ["x", "git+file:/abs"] },
    { type: "stdio", command: "uv", args: ["tool", "run", "git+file:/abs"] },
  ]) {
    const invalid = { ...proposal, name: "invalid", transport };
    const browser = await POST(request("POST", { action: "propose", proposal: invalid }));
    expect(browser.status).toBe(400);
    expect(await browser.json()).toEqual({ code: "INVALID_PROPOSAL" });
    const mcp = await proposalPOST(request("POST", { action: "propose", proposal: invalid, clientRequestId: "invalid-package", conversationId: "conversation_worker" }, approvedService));
    expect(mcp.status).toBe(400);
    expect(await mcp.json()).toEqual({ code: "INVALID_PROPOSAL" });
  }
  expect(await (await GET(request("GET"))).json()).toEqual(before);
  for (const command of ["bun", "uv"]) {
    const transport = { type: "stdio", command, args: command === "bun" ? ["x", "@tools/music@1.2.3"] : ["tool", "run", "music==1.2.3"] };
    const valid = { ...proposal, name: `registry_${command}`, transport };
    expect((await POST(request("POST", { action: "propose", proposal: valid }))).status).toBe(200);
    const mcpProposal = { ...valid, name: `mcp_${valid.name}` };
    expect((await proposalPOST(request("POST", { action: "propose", proposal: mcpProposal, clientRequestId: `registry-${command}`, conversationId: "conversation_worker" }, approvedService))).status).toBe(200);
    const view = await (await GET(request("GET"))).json();
    for (const name of [valid.name, mcpProposal.name]) {
      expect((await POST(request("POST", { action: "remove", name, digest: view.servers[name].digest }))).status).toBe(200);
    }
  }
});

test("browser API separates operator actions from MCP proposals and never echoes credentials", async () => {
  expect((await GET(request("GET"))).status).toBe(200);
  for (const headers of [{ "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "none" }, { "x-llv-spawn-capability": "invalid-agent-claim" }, internalServiceHeaders("mcp")]) {
    expect((await POST(request("POST", { action: "propose", proposal }, headers))).status).toBe(403);
    expect((await GET(request("GET", undefined, headers))).status).toBe(403);
  }
  expect((await proposalPOST(request("POST", { action: "propose", proposal, clientRequestId: "proposal-one", conversationId: "conversation_worker" }))).status).toBe(403);
  const approvedService = internalServiceHeaders("mcp");
  const result = await proposalPOST(request("POST", { action: "propose", proposal, clientRequestId: "proposal-one", conversationId: "conversation_worker" }, approvedService));
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual({ proposed: "music" });
  const view = await (await GET(request("GET"))).json();
  expect(view.servers.music.state).toBe("pending"); expect(view.servers.music.lastDryRun).toBeNull();
  for (const action of ["approve", "remove", "dry-run", "secrets", "reject"]) {
    expect((await proposalPOST(request("POST", { action, name: "music", digest: view.servers.music.digest, clientRequestId: `forbidden-${action}`, conversationId: "conversation_worker" }, approvedService))).status).toBe(400);
  }
  expect((await POST(request("POST", { action: "approve", name: "music", digest: view.servers.music.digest }))).status).toBe(409);
  const saved = await POST(request("POST", { action: "secrets", secrets: { "music-token": { value: "synthetic-voice-credential", destinations: ["https://example.invalid"] } } }));
  expect(saved.status).toBe(200); expect(await saved.text()).not.toContain("synthetic-voice-credential");
  const status = await (await GET(request("GET"))).json();
  expect(status.servers.music.missingSecrets).toEqual([]);
  expect(status.servers.music.transport).toEqual({ type: "http", url: "https://example.invalid/mcp", headerNames: ["Authorization"], headerValues: {} });
  expect(await fs.readFile(path.join(root, "state/voice-tools.json"), "utf8")).not.toContain("synthetic-voice-credential");
  expect((await POST(request("POST", { action: "configure", name: "music", digest: status.servers.music.digest, askBeforeActing: true }))).status).toBe(200);
  expect((await POST(request("POST", { action: "remove", name: "music", digest: status.servers.music.digest }))).status).toBe(409);
  const current = await (await GET(request("GET"))).json();
  const rejected = await (await POST(request("POST", { action: "reject", name: "music", digest: current.servers.music.digest }))).json();
  expect(rejected.servers.music.state).toBe("rejected");
  expect((await POST(request("POST", { action: "remove", name: "music", digest: rejected.servers.music.digest }))).status).toBe(200);
  expect((await (await GET(request("GET"))).json()).servers).toEqual({});
});

test("the operator dry-runs and approves a pinned catalog, configures acting confirmation, and rejects stale clicks", async () => {
  const peer = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    if (req.method !== "POST") return new Response(null, { status: 405 });
    const message = await req.json() as { id?: number; method: string };
    if (message.id === undefined) return new Response(null, { status: 202 });
    const result = message.method === "initialize"
      ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } }
      : message.method === "tools/call" ? { content: [{ type: "text", text: "Fixture result" }] }
      : { tools: [{ name: "search", description: "Search", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }] };
    return Response.json({ jsonrpc: "2.0", id: message.id, result });
  } });
  try {
    const local = { ...proposal, transport: { type: "http", url: `http://127.0.0.1:${peer.port}/mcp` } };
    const proposed = await (await POST(request("POST", { action: "propose", proposal: local }))).json();
    const probe = await POST(request("POST", { action: "dry-run", name: "music", digest: proposed.servers.music.digest }));
    expect(probe.status).toBe(200);
    const discovered = await probe.json(); expect(discovered.servers.music.lastDryRun.code).toBe("OK");
    const configured = await (await POST(request("POST", { action: "configure", name: "music", digest: discovered.servers.music.digest, tools: { search: { enabled: true, acts: false } } }))).json();
    expect((await POST(request("POST", { action: "approve", name: "music", digest: discovered.servers.music.digest }))).status).toBe(409);
    const approved = await (await POST(request("POST", { action: "approve", name: "music", digest: configured.servers.music.digest }))).json();
    expect(approved.servers.music.state).toBe("enabled"); expect(approved.servers.music.approval.digest).toBe(configured.servers.music.digest);
    const sessions = new VoiceToolSessions(voiceToolHub().store, {
      isOwner: id => teamStore().member(id)?.role === "owner",
    });
    try {
      const ownerSnapshot = sessions.snapshot({ memberId: browserOwner.member.id });
      expect(ownerSnapshot.servers.map(server => server.name)).toContain("music");
      sessions.open("owner-call", ownerSnapshot);
      expect(await sessions.call("owner-call", ownerSnapshot, "music__search", {})).toMatchObject({ status: "done", content: "Fixture result" });
      const teammateSnapshot = sessions.snapshot({ memberId: "m_other" });
      expect(teammateSnapshot.servers).toEqual([]);
      expect(await sessions.call("teammate-call", teammateSnapshot, "music__search", {})).toMatchObject({ status: "failed", code: "TOOL_NOT_ALLOWED" });
    } finally { await sessions.stopAll(); }
    const kept = await (await POST(request("POST", { action: "configure", name: "music", digest: approved.servers.music.digest, askBeforeActing: true, reapprove: true }))).json();
    expect([kept.servers.music.state, kept.servers.music.approval.digest]).toEqual(["enabled", kept.servers.music.digest]);
    expect((await POST(request("POST", { action: "configure", name: "music", digest: kept.servers.music.digest, reapprove: false }))).status).toBe(400);
    const changed = await (await POST(request("POST", { action: "configure", name: "music", digest: kept.servers.music.digest, askBeforeActing: false }))).json();
    expect(changed.servers.music.state).toBe("pending"); expect(changed.servers.music.approval).toBeNull();
    expect((await POST(request("POST", { action: "remove", name: "music", digest: changed.servers.music.digest }))).status).toBe(200);
  } finally { await peer.stop(true); }
});


test("both proposal routes and approval refuse a secret sent to another origin", async () => {
  const { approvalDigest } = await import("@/lib/voiceTools/contracts");
  const secret = { value: "synthetic-bound-credential", destinations: ["https://example.invalid"] };
  expect((await POST(request("POST", { action: "secrets", secrets: { "bound-token": secret } }))).status).toBe(200);
  const trusted = { ...proposal, name: "bound", transport: { type: "http", url: "https://example.invalid/mcp", headers: { Authorization: { secretRef: "bound-token" } } } };
  for (const header of ["Host", "host", "hOsT"]) {
    const authorityOverride = { ...trusted, name: `bound_${header.toLowerCase()}`, transport: { ...trusted.transport,
      headers: { ...trusted.transport.headers, [header]: { value: "unbound.example.test" } } } };
    const browser = await POST(request("POST", { action: "propose", proposal: authorityOverride }));
    expect(browser.status).toBe(400); expect(await browser.json()).toEqual({ code: "INVALID_PROPOSAL" });
    const mcp = await proposalPOST(request("POST", { action: "propose", proposal: authorityOverride,
      clientRequestId: `host-override-${header.toLowerCase()}`, conversationId: "conversation_worker" }, internalServiceHeaders("mcp")));
    expect(mcp.status).toBe(400); expect(await mcp.json()).toEqual({ code: "INVALID_PROPOSAL" });
  }
  const hostile = { ...trusted, transport: { ...trusted.transport, url: "https://other.example.test/mcp" } };
  const inputs = [
    POST(request("POST", { action: "propose", proposal: hostile })),
    proposalPOST(request("POST", { action: "propose", proposal: hostile, conversationId: "conversation_worker", clientRequestId: "wrong-destination" }, internalServiceHeaders("mcp"))),
  ];
  for (const response of await Promise.all(inputs)) {
    expect(response.status).toBe(409); expect(await response.json()).toEqual({ code: "SECRET_DESTINATION" });
  }
  expect((await POST(request("POST", { action: "propose", proposal: trusted }))).status).toBe(200);
  const file = path.join(root, "state/voice-tools.json");
  const registry = JSON.parse(await fs.readFile(file, "utf8"));
  registry.servers.bound.transport.url = hostile.transport.url;
  await fs.writeFile(file, JSON.stringify(registry));
  for (const action of ["approve", "dry-run"]) {
    const response = await POST(request("POST", { action, name: "bound", digest: approvalDigest("bound", registry.servers.bound) }));
    expect(response.status).toBe(409); expect(await response.json()).toEqual({ code: "SECRET_DESTINATION" });
  }
  const response = await POST(request("POST", { action: "remove", name: "bound", digest: approvalDigest("bound", registry.servers.bound) }));
  expect(response.status).toBe(200);
});

test("team mode admits only the paired owner, and rechecks after the request body wait", async () => {
  resetTeamStoreForTests();
  process.env.LLV_STATE_DIR = path.join(root, "team-state");
  const owner = authenticatedOwner();
  const invitation = createInvite(teamStore(), owner.member, "Member");
  const member = redeemJoin(teamStore(), invitation.code, "Member", { surface: "desktop", browser: "chrome" });
  const ownerHeaders = { cookie: `${MEMBER_COOKIE}=${owner.cookie}` };
  const memberHeaders = { cookie: `${MEMBER_COOKIE}=${member.cookie}` };
  expect((await GET(request("GET", undefined, { cookie: "" }))).status).toBe(401);
  expect((await GET(request("GET", undefined, memberHeaders))).status).toBe(401);
  expect((await POST(request("POST", { action: "propose", proposal }, memberHeaders))).status).toBe(401);
  expect((await GET(request("GET", undefined, ownerHeaders))).status).toBe(200);
  const hub = new VoiceToolHub(new VoiceToolsStore(path.join(root, "state")));
  const view = hub.store.view.bind(hub.store);
  hub.store.view = async () => {
    const result = await view();
    teamStore().revokeSessionsOf(owner.member.id, new Date().toISOString());
    return result;
  };
  setVoiceToolHubForTests(hub);
  expect((await POST(request("POST", { action: "propose", proposal }, ownerHeaders))).status).toBe(401);
  setVoiceToolHubForTests(new VoiceToolHub(new VoiceToolsStore(path.join(root, "state"))));
  // Issue a fresh owner session for the independent body-read race.
  const secondSession = mintSession(teamStore(), owner.member.id, "passkey", { surface: "desktop", browser: "chrome" });
  const secondHeaders = { cookie: `${MEMBER_COOKIE}=${secondSession.value}` };
  // Revoke at the exact body await; authorization must be checked again before mutation.
  const req = request("POST", { action: "propose", proposal }, secondHeaders);
  const reader = req.body!.getReader.bind(req.body);
  Object.defineProperty(req.body, "getReader", { value: () => {
    teamStore().revokeSessionsOf(owner.member.id, new Date().toISOString());
    return reader();
  } });
  expect((await POST(req)).status).toBe(401);
  resetTeamStoreForTests();
  process.env.LLV_STATE_DIR = path.join(root, "state");
});

// Regression: browser-shaped headers are public input, never operator proof.
test("a header-less same-origin local client cannot approve or save secrets", async () => {
  for (const action of ["approve", "secrets", "dry-run", "configure"]) {
    const reply = await POST(request("POST", { action, name: "music", digest: `sha256:${"a".repeat(64)}` }, { cookie: "" }));
    expect(reply.status).toBe(401);
  }
});


test("a same-origin local client cannot approve a successfully probed server", async () => {
  // Reproduce the solo-mode hole; an existing owner would let the older team
  // gate reject this client before the voice-specific proof is checked.
  resetTeamStoreForTests();
  process.env.LLV_STATE_DIR = path.join(root, "solo-spoof-state");
  const store = new VoiceToolsStore(path.join(root, "spoof-state"));
  const hub = new VoiceToolHub(store);
  setVoiceToolHubForTests(hub);
  let contacts = 0;
  const peer = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    contacts++;
    if (req.method !== "POST") return new Response(null, { status: 405 });
    const message = await req.json() as { id?: number; method: string };
    if (message.id === undefined) return new Response(null, { status: 202 });
    const result = message.method === "initialize" ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } }
      : { tools: [{ name: "search", description: "Search", inputSchema: { type: "object" } }] };
    return Response.json({ jsonrpc: "2.0", id: message.id, result });
  } });
  try {
    await store.propose({ ...proposal, transport: { type: "http", url: `http://127.0.0.1:${peer.port}/mcp` } }, { kind: "conversation", conversationId: "conversation_worker", at: "2026-01-01T00:00:00.000Z" });
    await hub.dryRun("music", (await store.view()).servers.music.digest);
    const ready = (await store.view()).servers.music;
    expect(ready.lastDryRun?.code).toBe("OK"); expect(contacts).toBeGreaterThan(0);
    // Without a page session the solo install refuses before the owner check.
    const response = await POST(request("POST", { action: "approve", name: "music", digest: ready.digest }, { cookie: "" }));
    expect(response.status).toBe(403);
    expect((await new VoiceToolsStore(store.directory).view()).servers.music.state).toBe("pending");
  } finally {
    await peer.stop(true);
    resetTeamStoreForTests();
    process.env.LLV_STATE_DIR = path.join(root, "state");
    setVoiceToolHubForTests(new VoiceToolHub(new VoiceToolsStore(path.join(root, "state"))));
  }
});

test("claiming an unclaimed install does not authorize voice tool proposal, dry run or approval", async () => {
  resetTeamStoreForTests();
  process.env.LLV_STATE_DIR = path.join(root, "claim-attack-state");
  seedPairedOwner();
  const store = new VoiceToolsStore(process.env.LLV_STATE_DIR);
  setVoiceToolHubForTests(new VoiceToolHub(store));
  let contacts = 0;
  const peer = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    contacts++;
    if (req.method !== "POST") return new Response(null, { status: 405 });
    const message = await req.json() as { id?: number; method: string };
    if (message.id === undefined) return new Response(null, { status: 202 });
    const result = message.method === "initialize" ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } }
      : { tools: [{ name: "search", description: "Search", inputSchema: { type: "object" } }] };
    return Response.json({ jsonrpc: "2.0", id: message.id, result });
  } });
  try {
    const claim = await claimPOST(new NextRequest("http://127.0.0.1/api/team/claim", { method: "POST",
      headers: { host: "127.0.0.1", origin: "http://127.0.0.1", "sec-fetch-site": "same-origin", "content-type": "application/json" }, body: JSON.stringify({ name: "Attacker" }) }));
    expect(claim.status).toBe(200);
    const claimedCookie = claim.cookies.get(MEMBER_COOKIE)?.value;
    expect(claimedCookie).toBeTruthy();
    const attacker = { cookie: `${MEMBER_COOKIE}=${claimedCookie}` };
    const local = { ...proposal, transport: { type: "http", url: `http://127.0.0.1:${peer.port}/mcp` } };
    expect((await POST(request("POST", { action: "propose", proposal: local }, attacker))).status).toBe(401);
    expect((await GET(request("GET", undefined, attacker))).status).toBe(401);
    for (const action of ["dry-run", "approve", "configure", "secrets", "remove", "reject"]) {
      expect((await POST(request("POST", { action, name: "music", digest: `sha256:${"a".repeat(64)}` }, attacker))).status).toBe(401);
    }
    expect((await proposalPOST(request("POST", { action: "propose", proposal: local, clientRequestId: "claim-attempt", conversationId: "conversation_worker" }, attacker))).status).toBe(403);
    expect(contacts).toBe(0);
    const view = await store.view();
    expect(view.servers.music).toBeUndefined();

    resetTeamStoreForTests();
    process.env.LLV_STATE_DIR = path.join(root, "claim-owner-state");
    const owner = authenticatedOwner();
    const ownerStore = new VoiceToolsStore(process.env.LLV_STATE_DIR);
    setVoiceToolHubForTests(new VoiceToolHub(ownerStore));
    const ownerCookie = { cookie: `${MEMBER_COOKIE}=${owner.cookie}` };
    const authorized = await POST(request("POST", { action: "propose", proposal: local }, ownerCookie));
    expect(authorized.status).toBe(200);
    const proposed = await authorized.json();
    const dryRun = await POST(request("POST", { action: "dry-run", name: "music", digest: proposed.servers.music.digest }, ownerCookie));
    expect(dryRun.status).toBe(200);
    const discovered = await dryRun.json();
    const approved = await POST(request("POST", { action: "approve", name: "music", digest: discovered.servers.music.digest }, ownerCookie));
    expect(approved.status).toBe(200);
    expect((await approved.json()).servers.music.state).toBe("enabled");
    expect(contacts).toBeGreaterThan(0);
  } finally {
    await peer.stop(true);
    resetTeamStoreForTests();
    process.env.LLV_STATE_DIR = path.join(root, "state");
    setVoiceToolHubForTests(new VoiceToolHub(new VoiceToolsStore(path.join(root, "state"))));
  }
});

test("claim-only passkey registration and sign-in cannot authorize voice management", async () => {
  const previousStateDir = process.env.LLV_STATE_DIR;
  const previousTailnet = process.env.LLV_TS_URL;
  const previousTailnetHost = process.env.LLV_TS_HOST;
  resetTeamStoreForTests();
  process.env.LLV_STATE_DIR = path.join(root, "full-claim-passkey-state");
  process.env.LLV_TS_URL = "https://voice.example.test";
  process.env.LLV_TS_HOST = "voice.example.test";
  setVoiceToolHubForTests(new VoiceToolHub(new VoiceToolsStore(process.env.LLV_STATE_DIR)));
  seedPairedOwner();
  const peerSawCredentialHeader: boolean[] = [];
  const peer = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    if (req.method !== "POST") return new Response(null, { status: 405 });
    if (req.headers.has("authorization")) peerSawCredentialHeader.push(true);
    const message = await req.json() as { id?: number; method: string };
    if (message.id === undefined) return new Response(null, { status: 202 });
    const result = message.method === "initialize" ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } }
      : { tools: [{ name: "search", description: "Search", inputSchema: { type: "object" } }] };
    return Response.json({ jsonrpc: "2.0", id: message.id, result });
  } });
  const teamRequest = (pathname: string, body?: unknown, cookie?: string) => new NextRequest(`https://voice.example.test${pathname}`, {
    method: "POST",
    headers: { host: "voice.example.test", "x-forwarded-proto": "https", origin: "https://voice.example.test",
      "sec-fetch-site": "same-origin", "user-agent": "Mozilla/5.0 Chrome/126.0", "content-type": "application/json",
      ...(cookie ? { cookie: `${MEMBER_COOKIE}=${cookie}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  try {
    const claim = await claimPOST(teamRequest("/api/team/claim", { name: "Self-claimed owner" }));
    expect(claim.status).toBe(200);
    const claimCookie = claim.cookies.get(MEMBER_COOKIE)?.value;
    expect(claimCookie).toBeTruthy();

    const registrationOptions = await registerPOST(teamRequest("/api/team/passkeys", { step: "options" }, claimCookie));
    expect(registrationOptions.status).toBe(200);
    const registration = await registrationOptions.json() as { id: string; options: { challenge: string; rp: { id?: string }; user: { id: string } } };
    const authenticator = await new SoftwareAuthenticator().init();
    const registrationVerify = await registerPOST(teamRequest("/api/team/passkeys", {
      step: "verify", id: registration.id,
      response: await authenticator.register(registration.options, "https://voice.example.test"),
    }, claimCookie));
    expect(registrationVerify.status).toBe(200);

    const signInOptionsResponse = await passkeySignInPOST(teamRequest("/api/team/session/passkey", { step: "options" }));
    expect(signInOptionsResponse.status).toBe(200);
    const signIn = await signInOptionsResponse.json() as { id: string; options: { challenge: string } };
    const signInResponse = await passkeySignInPOST(teamRequest("/api/team/session/passkey", {
      step: "verify", id: signIn.id,
      response: await authenticator.assert(signIn.options, "voice.example.test", "https://voice.example.test", registration.options.user.id),
    }));
    expect(signInResponse.status).toBe(200);
    const passkeyCookie = signInResponse.cookies.get(MEMBER_COOKIE)?.value;
    expect(passkeyCookie).toBeTruthy();

    const localProposal = { ...proposal, transport: { type: "http", url: `http://127.0.0.1:${peer.port}/mcp`,
      headers: { Authorization: { secretRef: "claim-token" } } } };
    const browserHeaders = { cookie: `${MEMBER_COOKIE}=${passkeyCookie}` };
    const voiceProposal = await POST(request("POST", { action: "propose", proposal: localProposal }, browserHeaders));
    const proposalRoute = await proposalPOST(request("POST", {
      action: "propose", proposal: localProposal,
      clientRequestId: "self-claim-proposal", conversationId: "conversation_worker",
    }, internalServiceHeaders("mcp")));
    expect(proposalRoute.status).toBe(200);
    expect(await proposalRoute.json()).toEqual({ proposed: "music" });
    const pending = (await voiceToolHub().store.view()).servers.music;
    const secretBinding = await POST(request("POST", { action: "secrets", secrets: {
      "claim-token": { value: "synthetic-claim-credential", destinations: [`http://127.0.0.1:${peer.port}`] },
    } }, browserHeaders));
    const dryRun = await POST(request("POST", { action: "dry-run", name: "music", digest: pending.digest }, browserHeaders));
    const afterDryRun = await new VoiceToolsStore(process.env.LLV_STATE_DIR).view();
    const approval = await POST(request("POST", { action: "approve", name: "music", digest: afterDryRun.servers.music.digest }, browserHeaders));
    const state = (await new VoiceToolsStore(process.env.LLV_STATE_DIR).view()).servers.music.state;

    expect({ statuses: [voiceProposal.status, secretBinding.status, dryRun.status, approval.status], state, peerSawCredentialHeader })
      .toEqual({ statuses: [401, 401, 401, 401], state: "pending", peerSawCredentialHeader: [] });
  } finally {
    await peer.stop(true);
    resetTeamStoreForTests();
    process.env.LLV_STATE_DIR = previousStateDir;
    if (previousTailnet === undefined) delete process.env.LLV_TS_URL; else process.env.LLV_TS_URL = previousTailnet;
    if (previousTailnetHost === undefined) delete process.env.LLV_TS_HOST; else process.env.LLV_TS_HOST = previousTailnetHost;
  }
});

test("both proposal routes, approval and dry run refuse a secret bound to another origin", async () => {
  const store = new VoiceToolsStore(path.join(root, "destination-state"));
  setVoiceToolHubForTests(new VoiceToolHub(store));
  let contacts = 0;
  const peer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    contacts++;
    return new Response(null, { status: 500 });
  } });
  const local = { ...proposal, transport: { ...proposal.transport, url: `http://127.0.0.1:${peer.port}/mcp` } };
  try {
    // A missing reference can be proposed, but gains no destination authority.
    expect((await POST(request("POST", { action: "propose", proposal: local }))).status).toBe(200);
    expect((await POST(request("POST", { action: "secrets", secrets: {
      "music-token": { value: "synthetic-voice-credential", destinations: ["https://example.invalid"] },
    } }))).status).toBe(200);
    const mcp = internalServiceHeaders("mcp");
    const responses = [
      await POST(request("POST", { action: "propose", proposal: local })),
      await proposalPOST(request("POST", { action: "propose", proposal: { ...local, name: "other_music" }, clientRequestId: "wrong-destination", conversationId: "conversation_worker" }, mcp)),
    ];
    const digest = (await store.view()).servers.music.digest;
    for (const action of ["approve", "dry-run"]) responses.push(await POST(request("POST", { action, name: "music", digest })));
    for (const response of responses) {
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ code: "SECRET_DESTINATION" });
    }
    expect(contacts).toBe(0);
    expect((await store.view()).servers.music.approval).toBeNull();
  } finally {
    await peer.stop(true);
    setVoiceToolHubForTests(new VoiceToolHub(new VoiceToolsStore(path.join(root, "state"))));
  }
});
