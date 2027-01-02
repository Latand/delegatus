import { afterAll, afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { NextRequest } from "next/server";
import { GET, POST } from "@/app/api/external-relay/owner-tools/route";
import { POST as proposal } from "@/app/api/external-relay/owner-tools/proposal/route";
import { internalServiceHeaders } from "@/lib/agent/callerClaims";
import { statePath } from "@/lib/configDir";
import { agentRegistry } from "@/lib/agent/registry";
import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/spawnPolicy";
import { runAsMcpHttpCaller } from "@/lib/mcp/callerContext";
import { viewerMcpBindings } from "@/lib/mcp/bindings";
import { createMcpToolService, MemoryMcpReceiptStore, McpToolRefusal, type McpToolResult } from "@/lib/mcp/server";
import { procBackend } from "@/lib/proc";
import { appendTeamEvent } from "@/lib/team/events";
import { MEMBER_COOKIE, mintSession } from "@/lib/team/sessions";
import { resetTeamStoreForTests, teamStore, teamStoreFile } from "@/lib/team/store";
import { knownRelay } from "./knownRelays";
import { readOwnerHistory } from "./ownerHistory";
import { historyDouble } from "./ownerHistory.fixture";
import { dropRun, externalRelayFile, readRunLedger, updateRelayStore, updateRunLedger, type PairedRelay, type RunRecord } from "./store";
import { relayPrincipalsFile } from "./relayPrincipals";
import { withFileTransactionAsync } from "@/lib/state/fileTransaction";
import { readRelaySwitches, setRelaySwitch } from "./switches";
import { translate } from "@/lib/i18n";
import type { OWNER_RELAY_FENCES } from "./ownerChats";
import { forgetOwnerToolsProposalsForTests, OWNER_TOOLS_CONFIRMATION_PREFIX, ownerToolsAuditFile, ownerToolsProposerAuthority,
  ownerToolsView } from "./ownerToolsSwitch";
import type { RelayRunEntry } from "./trustedRequesters";

/* D0 of docs/design/clone-telegram-hands.md §7: the owner-tools switch
   through an agent's proposal and the owner's browser approval. Private state
   from the test preload; a fixed clock; the real routes and MCP binding. */
const epoch = Date.parse("2026-12-10T12:00:00Z");
const at = new Date(epoch).toISOString();
const base = "http://localhost";
const device = { surface: "desktop", browser: "chrome" } as const;
const double = await historyDouble();
afterAll(() => double.close());
let serial = 0;

function fixture() {
  setSystemTime(epoch);
  const id = `owner-tools-${++serial}`;
  const relay: PairedRelay = { id, origin: knownRelay("celestia")!.origin, name: "Fixture relay", api_base: double.relay.api_base,
    credential: double.credential, description: "", owner: { namespace: "telegram", id: "101", display_name: "Owner", handle: null },
    pairedAt: at, paused: false, limits: { max_response_bytes: 1048576, max_wait_s: 25, max_answer_chars: 4000 },
    targets: [{ id: "first", name: "Fixture clone", answered_by: "install", fallback: "none", enabled: true, engine: "codex",
      model: "auto", effort: null, project: "fixture-project", concurrency: 1, hardCapMinutes: 1, ownerTier: true }] };
  updateRelayStore(store => ({ ...store, relays: [relay] }));
  const team = teamStore();
  for (const role of ["owner", "member"] as const) team.insertMember({
    id: role, name: role, role, status: "active", color: "coral", createdAt: at, createdBy: "fixture", revokedAt: null,
    telegram: { userId: role === "owner" ? "101" : "102", username: null, firstName: null, linkedAt: at },
  });
  const browser = (role: string) => ({ cookie: `${MEMBER_COOKIE}=${mintSession(team, role, "telegram", device).value}` });
  const post = async (_path: string, body: Record<string, unknown>, headers?: Record<string, string>) => {
    const result = await proposal(req("/proposal", body, headers));
    if (!result.ok) throw new McpToolRefusal("proposal refused", { code: (await result.json()).error, retryable: false });
    return result.json();
  };
  const service = createMcpToolService(viewerMcpBindings(undefined, { post }), new MemoryMcpReceiptStore());
  const propose = (token: string, args: Record<string, unknown>) =>
    runAsMcpHttpCaller({ capability: token }, () => service.callTool("relay_owner_history", { action: "owner_tools", ...args }));
  return { relay, owner: browser("owner"), member: browser("member"), propose };
}

function req(route: string, body?: object, headers: Record<string, string> = {}, query = "") {
  return new NextRequest(`${base}/api/external-relay/owner-tools${route}${query}`, {
    method: body ? "POST" : "GET", headers: { host: "localhost", ...headers }, ...(body ? { body: JSON.stringify(body) } : {}),
  });
}
const preview = (id: string, headers: Record<string, string>) => GET(req("", undefined, headers, `?proposal=${id}`));
const approve = (id: string, headers: Record<string, string>) => POST(req("", { confirmed: true, proposalId: id }, headers));

function root(tag: string, kind: "operator" | "external" = "operator", launchedBy: string | null = "owner") {
  const registry = agentRegistry();
  const begun = registry.beginSpawnRequest({ engine: "codex", cwd: "/fixture", origin: { kind },
    launchProfile: emptyLaunchProfile({ cwd: "/fixture", title: "Owner tools fixture" }) });
  if (begun.kind !== "created") throw new Error("expected fresh admission");
  const settled = registry.settleSpawn(begun.receipt.launchId, { key: { engine: "codex", sessionId: `${tag}-${serial}` },
    artifactPath: `/fixture/${tag}-${serial}.jsonl`, cwd: "/fixture", accountId: "fixture", status: "live",
    host: null, claimEpoch: 0, claimOwner: null, pendingAction: null });
  if (settled.kind !== "settled") throw new Error("expected settled root");
  if (launchedBy) appendTeamEvent(teamStore(), { actor: { kind: "member", memberId: launchedBy },
    action: "agent.started", subject: { kind: "conversation", id: settled.conversation.id, title: null } });
  return { token: registry.rotateSpawnCapabilityForReceipt(begun.receipt.launchId), conversation: settled.conversation.id };
}

function run(conversationId: string, requestId: string, turn: Partial<NonNullable<RunRecord["ownerTurn"]>> = {}, settledRun = false): RunRecord {
  return { requestId, leaseId: `${requestId}-lease`, relayId: `owner-tools-${serial}`, targetId: "first", childPid: null, childIdentity: null,
    ownerPid: process.pid, ownerIdentity: procBackend.processIdentity(process.pid), runDir: "", startedAt: at, conversationId,
    ...(settledRun ? { capacityReleased: true } : {}), ownerTurn: { clientAttemptId: `relay-${requestId}`,
      entry: { id: "earlier-switch-first", kind: "paired-owner", tier: "owner", project: "fixture-project", label: "Paired owner" }, ...turn } } as RunRecord;
}
const requester: RelayRunEntry = { id: "requester-entry", kind: "requester", tier: "requester", project: "fixture-project", label: "Fixture requester" };

function confirmationId(result: McpToolResult): string {
  if (!result.ok || typeof result.confirmationPath !== "string" || !result.confirmationPath.startsWith(OWNER_TOOLS_CONFIRMATION_PREFIX))
    throw new Error("expected an owner-tools confirmation link");
  return result.confirmationPath.slice(OWNER_TOOLS_CONFIRMATION_PREFIX.length);
}
const auditRows = () => fs.existsSync(ownerToolsAuditFile())
  ? fs.readFileSync(ownerToolsAuditFile(), "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
const storedSwitch = () => JSON.parse(fs.readFileSync(statePath("external-relay/switches.json"), "utf8"))["relay:owner_tools:enabled"];
const history = (relay: PairedRelay) => readOwnerHistory({ action: "groups" },
  { switches: readRelaySwitches, relays: () => [relay], timeZone: () => "UTC", now: () => double.state.now });

afterEach(() => {
  setSystemTime();
  forgetOwnerToolsProposalsForTests();
  resetTeamStoreForTests();
  for (const file of [teamStoreFile(), teamStoreFile() + "-wal", teamStoreFile() + "-shm", ownerToolsAuditFile(), externalRelayFile("runs")])
    fs.rmSync(file, { force: true });
  fs.rmSync(relayPrincipalsFile(), { force: true });
  setRelaySwitch("relay:owner_tools:enabled", false);
  double.state.admissions = 0;
});

test("a proposal changes nothing until the owner approves; the approval writes switches.json, one audit row, and the next read obeys it", async () => {
  const f = fixture();
  const operator = root("operator");
  setRelaySwitch("relay:owner_tools:enabled", false);
  const proposed = await f.propose(operator.token, { state: "on" });
  expect(proposed).toMatchObject({ ok: true, status: "awaiting_owner", state: "on", expiresAt: new Date(epoch + 600_000).toISOString() });
  const id = confirmationId(proposed);
  expect(confirmationId(await f.propose(operator.token, { state: "on" }))).toBe(id);
  expect(readRelaySwitches().owner_tools).toBe(false);
  expect(ownerToolsView()).toEqual({ enabled: false, pending: { state: "on", expiresAt: new Date(epoch + 600_000).toISOString(), confirmationPath: `${OWNER_TOOLS_CONFIRMATION_PREFIX}${id}` } });
  expect(auditRows()).toEqual([]);
  expect(await history(f.relay)).toMatchObject({ available: false, reason: "switch_off" });

  // Nobody but the signed-in owner approves: not a team member, not an internal service, not an agent's capability.
  for (const headers of [f.member, internalServiceHeaders("mcp"), { ...internalServiceHeaders("mcp"), [VIEWER_SPAWN_CAPABILITY_HEADER]: operator.token }]) {
    expect((await preview(id, headers)).status).toBe(403);
    expect((await approve(id, headers)).status).toBe(403);
  }
  expect(readRelaySwitches().owner_tools).toBe(false);
  expect(auditRows()).toEqual([]);

  const previewed = await preview(id, f.owner);
  expect(previewed.headers.get("Cache-Control")).toBe("no-store");
  expect(await previewed.json()).toEqual({ state: "on", current: "off", proposer: "operator", expiresAt: new Date(epoch + 600_000).toISOString() });
  const applied = await approve(id, f.owner);
  expect(applied.status).toBe(200);
  expect(await applied.json()).toEqual({ state: "on", changed: true });
  expect(storedSwitch()).toBe(true);
  const attempt = expect.stringMatching(/^[a-f0-9]{16}$/);
  expect(auditRows()).toEqual([
    { time: at, action: "owner_tools", outcome: "intent", attempt, state: "on", before: "off", approvedBy: "owner", surface: "mcp",
      proposer: "operator", proposingConversation: operator.conversation, proposal: expect.stringMatching(/^[a-f0-9]{16}$/) },
    { time: at, action: "owner_tools", outcome: "applied", attempt, state: "on" },
  ]);
  expect(auditRows()[0].attempt).toBe(auditRows()[1].attempt);
  expect((await approve(id, f.owner)).status).toBe(410);
  expect(ownerToolsView()).toEqual({ enabled: true, pending: null });
  expect(await history(f.relay)).toMatchObject({ available: true, groups: [{ chat: "-101" }, { chat: "-102" }, { chat: "-103" }] });

  expect(await f.propose(operator.token, { state: "on" })).toMatchObject({ ok: true, status: "unchanged", state: "on" });
  const off = confirmationId(await f.propose(operator.token, { state: "off" }));
  expect(await (await approve(off, f.owner)).json()).toEqual({ state: "off", changed: true });
  expect(storedSwitch()).toBe(false);
  expect(auditRows().map(row => [row.outcome, row.state, row.before])).toEqual([["intent", "on", "off"], ["applied", "on", undefined],
    ["intent", "off", "on"], ["applied", "off", undefined]]);
  expect(await history(f.relay)).toMatchObject({ available: false, reason: "switch_off" });
});

test("a live owner relay run may propose; requester-tier and guest runs may not, live or settled", async () => {
  const f = fixture();
  const conversation = root("relay-run");
  const cases: Array<[string, RunRecord, boolean]> = [
    ["owner run", run(conversation.conversation, "owner_run"), true],
    ["requester without project", run(conversation.conversation, "unassigned_run", { entry: { ...requester, project: null } }), false],
    ["requester custody", run(conversation.conversation, "requester_run", { entry: requester }), false],
    ["settled requester run", run(conversation.conversation, "requester_settled", { entry: requester }, true), false],
    ["guest run", run(conversation.conversation, "guest_run", { rawRequest: { delivery: "guest" } } as never), false],
    ["owner run after a lost lease", run(conversation.conversation, "owner_lease_lost", { leaseLoss: { at: "2026-10-01T00:00:00.000Z", delivery: null } }), false],
  ];
  for (const [name, row, admitted] of cases) {
    updateRunLedger(ledger => ({ ...ledger, runs: [row] }));
    const answer = await f.propose(conversation.token, { state: "on" });
    expect([name, answer.ok]).toEqual([name, admitted]);
    if (admitted) expect(await (await preview(confirmationId(answer), f.owner)).json()).toMatchObject({ proposer: "owner-relay" });
    const direct = await proposal(req("/proposal", { state: "off" }, { ...internalServiceHeaders("mcp"), [VIEWER_SPAWN_CAPABILITY_HEADER]: conversation.token }));
    expect([name, direct.status]).toEqual([name, admitted ? 200 : 403]);
    forgetOwnerToolsProposalsForTests();
  }
  // A settled owner run carries no owner request any more.
  updateRunLedger(ledger => ({ ...ledger, runs: [run(conversation.conversation, "owner_settled", {}, true)] }));
  expect(await f.propose(conversation.token, { state: "on" })).toMatchObject({ ok: false });
  expect(readRelaySwitches().owner_tools).toBe(false);
  expect(auditRows()).toEqual([]);
});

test("a designated seat may propose; an external root, a teammate's root and a bare service claim may not", async () => {
  fixture();
  const external = root("external", "external", null);
  const teammate = root("teammate", "operator", "member");
  const headers = (token: string) => ({ host: "localhost", ...internalServiceHeaders("mcp"), [VIEWER_SPAWN_CAPABILITY_HEADER]: token });
  const request = (token: string) => req("/proposal", { state: "on" }, headers(token));
  expect(ownerToolsProposerAuthority(request(external.token), id => id === external.conversation).check()).toBe("seat");
  for (const token of [external.token, teammate.token])
    expect(() => ownerToolsProposerAuthority(request(token), () => false)).toThrow();
  expect((await proposal(req("/proposal", { state: "on" }, internalServiceHeaders("mcp")))).status).toBe(403);
  expect((await proposal(req("/proposal", { state: "on" }, { [VIEWER_SPAWN_CAPABILITY_HEADER]: teammate.token }))).status).toBe(403);
  expect(ownerToolsView()).toEqual({ enabled: false, pending: null });
});

test("a restart or the ten-minute expiry leaves the link answering confirmation_expired, with no change and no audit row", async () => {
  const f = fixture();
  const operator = root("restart");
  const first = confirmationId(await f.propose(operator.token, { state: "on" }));
  forgetOwnerToolsProposalsForTests();
  expect((await approve(first, f.owner)).status).toBe(410);
  expect((await preview(first, f.owner)).status).toBe(410);
  const second = confirmationId(await f.propose(operator.token, { state: "on" }));
  expect(second).not.toBe(first);
  setSystemTime(epoch + 600_000);
  expect((await approve(second, f.owner)).status).toBe(410);
  expect(ownerToolsView()).toEqual({ enabled: false, pending: null });
  expect(readRelaySwitches().owner_tools).toBe(false);
  expect(auditRows()).toEqual([]);
});

test("owner_tools takes only a state, and state belongs to no other action; refusals make no Viewer call", async () => {
  const seen: unknown[] = [];
  const service = createMcpToolService(viewerMcpBindings(undefined, { post: async (route, body) => { seen.push([route, body]); return { status: "awaiting_owner" }; } }),
    new MemoryMcpReceiptStore());
  for (const args of [{ action: "owner_tools" }, { action: "owner_tools", state: "on", chat: "-101" }, { action: "chats", state: "on" }, { action: "groups", state: "off" }])
    expect(await service.callTool("relay_owner_history", args)).toMatchObject({ ok: false, code: "invalid_arguments", retryable: false });
  expect(seen).toEqual([]);
  expect(await service.callTool("relay_owner_history", { action: "owner_tools", state: "off" })).toMatchObject({ ok: true, status: "awaiting_owner" });
  expect(seen).toEqual([["/api/external-relay/owner-tools/proposal", { state: "off" }]]);
});

test("a settled requester or guest run still cannot propose once the ledger drops its row; unreadable relay records refuse every proposer", async () => {
  const f = fixture();
  const requesterRoot = root("dropped-requester");
  const guestRoot = root("dropped-guest");
  const operator = root("operator-beside-relay");
  updateRunLedger(ledger => ({ ...ledger, runs: [run(requesterRoot.conversation, "requester_dropped", { entry: requester }),
    run(guestRoot.conversation, "guest_dropped", { rawRequest: { delivery: "guest" } } as never)] }));
  dropRun("requester_dropped");
  dropRun("guest_dropped");
  expect(readRunLedger().runs).toEqual([]);
  expect(JSON.parse(fs.readFileSync(relayPrincipalsFile(), "utf8")).conversations).toEqual({
    [requesterRoot.conversation]: "requester", [guestRoot.conversation]: "guest" });
  const direct = (token: string) => proposal(req("/proposal", { state: "on" }, { ...internalServiceHeaders("mcp"), [VIEWER_SPAWN_CAPABILITY_HEADER]: token }));
  for (const [name, caller] of [["requester", requesterRoot], ["guest", guestRoot]] as const) {
    expect([name, await f.propose(caller.token, { state: "on" })]).toMatchObject([name, { ok: false, code: "owner_tools_refused" }]);
    expect([name, (await direct(caller.token)).status]).toEqual([name, 403]);
  }

  // The live custody check also needs a readable ledger, even for an operator root.
  for (const text of ["{not json", JSON.stringify({ v: 2, runs: [] })]) {
    fs.writeFileSync(externalRelayFile("runs"), text);
    for (const caller of [requesterRoot, guestRoot]) expect((await direct(caller.token)).status).toBe(403);
    expect((await direct(operator.token)).status).toBe(403);
    forgetOwnerToolsProposalsForTests();
  }
  fs.writeFileSync(externalRelayFile("runs"), JSON.stringify({ v: 1, runs: [] }));
  expect((await direct(operator.token)).status).toBe(200);
  forgetOwnerToolsProposalsForTests();
  fs.writeFileSync(externalRelayFile("runs"), "{not json");
  // With no record yet, a corrupt ledger proves nothing about anyone.
  fs.rmSync(relayPrincipalsFile());
  expect((await direct(operator.token)).status).toBe(403);
  // An unreadable record refuses everyone, whatever the ledger says.
  fs.writeFileSync(externalRelayFile("runs"), JSON.stringify({ v: 1, runs: [] }));
  fs.writeFileSync(relayPrincipalsFile(), JSON.stringify({ v: 1, conversations: { [requesterRoot.conversation]: "visitor" } }));
  expect((await direct(operator.token)).status).toBe(403);
  expect(readRelaySwitches().owner_tools).toBe(false);
  expect(auditRows()).toEqual([]);
});

test("a switch write that fails leaves an intent and a failed outcome, no applied row, and the link open for another approval", async () => {
  const f = fixture();
  const operator = root("busy-switch");
  const id = confirmationId(await f.propose(operator.token, { state: "on" }));
  // An install transfer holds the switches file.
  const refused = await withFileTransactionAsync(statePath("external-relay/switches.json"), "transfer holds the switches", () => approve(id, f.owner));
  expect(refused.status).not.toBe(200);
  expect(readRelaySwitches().owner_tools).toBe(false);
  expect(auditRows()).toEqual([
    expect.objectContaining({ outcome: "intent", state: "on", before: "off", approvedBy: "owner" }),
    { time: at, action: "owner_tools", outcome: "failed", attempt: auditRows()[0].attempt, reason: "switches_busy" },
  ]);
  expect(auditRows().some(row => row.outcome === "applied")).toBe(false);
  expect(ownerToolsView().pending).toMatchObject({ state: "on", confirmationPath: `${OWNER_TOOLS_CONFIRMATION_PREFIX}${id}` });

  // The same link approved again, once the file is free, moves the switch under a new attempt.
  expect(await (await approve(id, f.owner)).json()).toEqual({ state: "on", changed: true });
  const rows = auditRows();
  expect(rows.map(row => row.outcome)).toEqual(["intent", "failed", "intent", "applied"]);
  expect(rows[2].attempt).not.toBe(rows[0].attempt);
  expect(rows[3].attempt).toBe(rows[2].attempt);
  expect(storedSwitch()).toBe(true);
});

test("an approval checked before expiry is carried through when the clock passes expiry during the audit append", async () => {
  const f = fixture();
  const operator = root("expiry-during-append");
  const id = confirmationId(await f.propose(operator.token, { state: "on" }));
  const open = fsp.open.bind(fsp) as unknown as (...args: unknown[]) => ReturnType<typeof fsp.open>;
  const spy = spyOn(fsp, "open").mockImplementation(((file: unknown, ...rest: unknown[]) => {
    if (String(file) === ownerToolsAuditFile()) setSystemTime(epoch + 600_000);
    return open(file, ...rest);
  }) as unknown as typeof fsp.open);
  try {
    expect(await (await approve(id, f.owner)).json()).toEqual({ state: "on", changed: true });
  } finally { spy.mockRestore(); }
  expect(storedSwitch()).toBe(true);
  expect(auditRows().map(row => [row.outcome, row.state])).toEqual([["intent", "on"], ["applied", "on"]]);
  expect((await approve(id, f.owner)).status).toBe(410);
});

test("what the owner approves names every family of actions the switch opens", () => {
  // Keyed by the fences: a new family the switch opens fails the type check until the texts name it.
  const named: Record<"en" | "uk", Record<"groups" | keyof typeof OWNER_RELAY_FENCES, RegExp>> = {
    en: { groups: /Telegram groups/, private: /clone's private chats/, business: /Business chats[^]*Business repl/, memory: /chat memory/ },
    uk: { groups: /групи в Telegram/, private: /приватні чати клона/, business: /Business-чати[^]*Business-відповід/, memory: /пам’ят[^ ]* чатів/ },
  };
  for (const lang of ["en", "uk"] as const) for (const key of ["hint", "proposal.leadOn", "proposal.leadOff"] as const)
    for (const family of Object.values(named[lang])) expect(translate(lang, `externalRelay.ownerTools.${key}`)).toMatch(family);
});
