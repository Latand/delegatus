import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/external-relay/owner-history/route";
import { internalServiceHeaders } from "@/lib/agent/callerClaims";
import { OPERATOR_COOKIE, soloBrowserSession } from "@/lib/agent/operatorSession";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/spawnPolicy";
import { procBackend } from "@/lib/proc";
import { teamMode, MEMBER_COOKIE, mintSession } from "@/lib/team/sessions";
import { resetTeamStoreForTests, teamStore, teamStoreFile } from "@/lib/team/store";
import { ownerChatCaller } from "./ownerChatCaller";
import { ownerChatDouble } from "./ownerChats.fixture";
import { OWNER_RELAY_FENCES, ownerChatProduction } from "./ownerChats";
import { ownerHistoryProduction } from "./ownerHistory";
import { rootConversation } from "./ownerRoot.fixture";
import { relayPrincipalsFile } from "./relayPrincipals";
import { dropRun, externalRelayFile, readRunLedger, updateRunLedger, type RunRecord } from "./store";

/* Who reaches the owner's private chats, Business replies and chat memory
   through the real route: clone-telegram-hands.md §2.1. Real registry, relay
   ledger and principal record; the paired service is a local double. */
const double = await ownerChatDouble();
const at = "2026-12-18T09:00:00.000Z";
let onDescriptor: (() => void) | null = null;
const spies = [spyOn(ownerHistoryProduction, "switches").mockReturnValue({ owner_tools: true }),
  spyOn(ownerHistoryProduction, "relays").mockReturnValue([double.relay]),
  spyOn(ownerHistoryProduction, "timeZone").mockReturnValue("UTC"),
  spyOn(ownerChatProduction, "descriptorFeatures").mockImplementation(async () => { onDescriptor?.(); return Object.values(OWNER_RELAY_FENCES); })];
afterAll(async () => { for (const spy of spies) spy.mockRestore(); resetTeamStoreForTests(); await double.close(); });
const resetRelayRecords = () => { for (const file of [externalRelayFile("runs"), externalRelayFile("relays"), relayPrincipalsFile()]) fs.rmSync(file, { force: true }); };
beforeEach(resetRelayRecords);
afterEach(() => { onDescriptor = null; resetRelayRecords(); });

const headersOf = (token: string) => ({ host: "127.0.0.1", ...internalServiceHeaders("mcp"), [VIEWER_SPAWN_CAPABILITY_HEADER]: token });
type Caller = string | Record<string, string>;
const request = (caller: Caller, body: unknown) => new NextRequest("http://127.0.0.1/api/external-relay/owner-history",
  { method: "POST", headers: typeof caller === "string" ? headersOf(caller) : { host: "127.0.0.1", ...caller }, body: JSON.stringify(body) });
const ask = async (caller: Caller, body: unknown) => (await POST(request(caller, body))).json();
let key = 0;
const reads = [{ op: "private_chats" }, { op: "private_messages", chat: "701" }, { op: "business_chats" }, { op: "chats", kind: "business" },
  { op: "chats", kind: "clone_private" }, { op: "memory_list", chat: "-101" }];
const writes = () => [{ op: "business_reply", chat: "901", clientRequestId: `write-${++key}`, content: "Synthetic" },
  { op: "memory_save", chat: "-101", clientRequestId: `write-${++key}`, kind: "searchable", title: "Synthetic", content: "Synthetic" },
  { op: "memory_delete", chat: "-101", documentId: 5001 }];
async function refusesAll(name: string, token: Caller) {
  const before = double.state.requests;
  for (const body of [...reads, ...writes()])
    expect([name, body.op, await ask(token, body)]).toMatchObject([name, body.op, { available: false, reason: "caller_refused" }]);
  expect([name, double.state.requests]).toEqual([name, before]);
}
function run(conversationId: string, requestId: string, turn: Record<string, unknown>): RunRecord {
  return { requestId, leaseId: `${requestId}-lease`, relayId: double.relay.id, targetId: "first", childPid: null, childIdentity: null, ownerPid: process.pid,
    ownerIdentity: procBackend.processIdentity(process.pid), runDir: "", startedAt: at, conversationId,
    ownerTurn: { clientAttemptId: `relay-${requestId}`, ...turn } } as unknown as RunRecord;
}
const entry = (tier: "owner" | "requester") => ({ id: `${tier}-entry`, kind: tier === "owner" ? "paired-owner" : "requester", tier, project: "fixture-project", label: tier });

test("the operator's own root reads and writes; an external root and a teammate's root are refused before any call", async () => {
  const operator = rootConversation();
  for (const body of reads) expect([body, await ask(operator.token, body)]).toMatchObject([body, { available: true }]);
  const [reply, save] = writes();
  expect(await ask(operator.token, reply)).toMatchObject({ available: true, status: "ready" });
  expect(await ask(operator.token, save)).toMatchObject({ available: true, status: "saved" });
  await refusesAll("external root", rootConversation("external", null).token);
  await refusesAll("teammate's root", rootConversation("operator", "member").token);
});

test("a caller that names no conversation is the operator only with proof of a person, on a solo and on a team install", async () => {
  const bare = internalServiceHeaders("mcp");
  // Shaped like a capability the registry issued, and issued to nobody.
  const unknown = { ...bare, [VIEWER_SPAWN_CAPABILITY_HEADER]: "u".repeat(43) };
  const operatorToken = "synthetic-operator-token", held = process.env.DELEGATUS_OPERATOR_TOKEN;
  const admitted = async (name: string, headers: Record<string, string>) => {
    for (const body of reads) expect([name, body, await ask(headers, body)]).toMatchObject([name, body, { available: true }]);
    const [reply, save] = writes();
    expect([name, await ask(headers, reply)]).toMatchObject([name, { available: true, status: "ready" }]);
    expect([name, await ask(headers, save)]).toMatchObject([name, { available: true, status: "saved" }]);
  };
  try {
    resetTeamStoreForTests();
    for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(teamStoreFile() + suffix, { force: true });
    expect(teamMode()).toBe("solo");
    const solo = { cookie: `${OPERATOR_COOKIE}=${soloBrowserSession()}` };
    await refusesAll("solo service claim", bare);
    await refusesAll("solo unknown capability", unknown);
    await admitted("solo browser", solo);
    // A capability says an agent calls; a session beside it does not make that agent the operator.
    await refusesAll("solo browser with an unknown capability", { ...solo, [VIEWER_SPAWN_CAPABILITY_HEADER]: "u".repeat(43) });
    process.env.DELEGATUS_OPERATOR_TOKEN = operatorToken;
    await admitted("operator token", { "x-llv-operator-token": operatorToken });

    rootConversation(); // seeds the team's owner and a member
    expect(teamMode()).toBe("team");
    const session = (role: string) => ({ cookie: `${MEMBER_COOKIE}=${mintSession(teamStore(), role, "telegram", { surface: "desktop", browser: "chrome" }).value}` });
    await refusesAll("team service claim", bare);
    await refusesAll("team unknown capability", unknown);
    await admitted("owner's browser", session("owner"));
    const before = double.state.requests;
    for (const body of [...reads, ...writes()]) expect((await POST(request(session("member"), body))).status).toBe(403);
    expect(double.state.requests).toBe(before);
  } finally { if (held === undefined) delete process.env.DELEGATUS_OPERATOR_TOKEN; else process.env.DELEGATUS_OPERATOR_TOKEN = held; }
});

test("a designated seat is admitted by the seat check alone", () => {
  const seat = rootConversation("external", null);
  const caller = (isSeat: (conversation: string) => boolean) => ownerChatCaller(request(seat.token, {}), isSeat);
  expect(caller(id => id === seat.conversation).authorized()).toBe(true);
  expect(caller(() => false).authorized()).toBe(false);
  expect(caller(() => true).caller).toBe(seat.conversation);
});

test("a requester's, guest's or owner's relay conversation stays refused after its run settles and leaves the ledger", async () => {
  const rows = [["requester", { entry: entry("requester") }], ["guest", { rawRequest: { delivery: "guest" } }], ["owner", { entry: entry("owner") }]] as const;
  for (const [name, turn] of rows) {
    const root = rootConversation();
    expect(await ask(root.token, { op: "private_chats" })).toMatchObject({ available: true });
    updateRunLedger(ledger => ({ ...ledger, runs: [run(root.conversation, `${name}-run`, turn)] }));
    dropRun(`${name}-run`);
    expect(readRunLedger().runs).toEqual([]);
    await refusesAll(`settled ${name}`, root.token);
  }
});

test("an unreadable custody or principal record refuses every caller until it is readable again", async () => {
  const root = rootConversation();
  updateRunLedger(ledger => ({ ...ledger, runs: [run("conversation_other", "other-run", { entry: entry("owner") })] }));
  dropRun("other-run");
  expect(await ask(root.token, writes()[1])).toMatchObject({ available: true, status: "saved" });
  const runs = fs.readFileSync(externalRelayFile("runs")), principals = fs.readFileSync(relayPrincipalsFile());
  for (const text of ["{not json", JSON.stringify({ v: 2, runs: [] })]) {
    fs.writeFileSync(externalRelayFile("runs"), text);
    await refusesAll("unreadable ledger", root.token);
  }
  fs.writeFileSync(externalRelayFile("runs"), runs);
  fs.writeFileSync(relayPrincipalsFile(), "{not json");
  await refusesAll("unreadable principals", root.token);
  fs.writeFileSync(relayPrincipalsFile(), principals);
  expect(await ask(root.token, writes()[1])).toMatchObject({ available: true, status: "saved" });
});

test("a requester run that binds the conversation while the call waits stops the send", async () => {
  const root = rootConversation();
  fs.mkdirSync(path.dirname(externalRelayFile("runs")), { recursive: true });
  for (const [index, body] of [...reads, ...writes()].entries()) {
    resetRelayRecords();
    onDescriptor = () => updateRunLedger(ledger => ({ ...ledger, runs: [run(root.conversation, `late-${index}`, { entry: entry("requester") })] }));
    const before = double.state.requests;
    expect([body.op, await ask(root.token, body)]).toMatchObject([body.op, { available: false, reason: "caller_refused" }]);
    expect(double.state.requests).toBe(before);
  }
});
