import { afterAll, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/* The durable relay principal record behind D6a and D0
   (docs/design/clone-telegram-hands.md): written through the real ledger
   writers, read back by relayRunPrincipal. Private state per test. */
const previousStateDir = process.env.LLV_STATE_DIR;
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "relay-principals-"));
let state = 0;
beforeEach(() => { process.env.LLV_STATE_DIR = path.join(sandbox, `state-${++state}`); fs.mkdirSync(process.env.LLV_STATE_DIR, { recursive: true }); });
afterAll(() => {
  if (previousStateDir === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previousStateDir;
  fs.rmSync(sandbox, { recursive: true, force: true });
});
const { dropRun, externalRelayFile, updateRunLedger, reserveRunAsync } = await import("./store");
const { recordedRelayPrincipal, relayPrincipalsFile } = await import("./relayPrincipals");
const { relayRunPrincipal } = await import("./ownerAuthority");
type RunRecord = import("./store").RunRecord;

const row = (requestId: string, conversationId: string | undefined, turn: Record<string, unknown>) => ({ requestId, leaseId: `${requestId}-lease`,
  relayId: "paired", targetId: "clone", childPid: null, childIdentity: null, ownerPid: process.pid, ownerIdentity: null, runDir: "",
  startedAt: "2026-12-10T12:00:00.000Z", ...(conversationId ? { conversationId } : {}), ownerTurn: { clientAttemptId: `relay-owner-${requestId}`, ...turn } }) as unknown as RunRecord;
const entry = (tier: "owner" | "requester") => ({ entry: { id: `${tier}-entry`, kind: tier === "owner" ? "paired-owner" : "requester", tier, project: "fixture", label: "Fixture" } });
const record = () => JSON.parse(fs.readFileSync(relayPrincipalsFile(), "utf8"));

test("the first ledger write creates the record from settled chain conversations, and a principal only gets stricter", async () => {
  fs.mkdirSync(path.join(process.env.LLV_STATE_DIR!, "external-relay"), { recursive: true });
  fs.writeFileSync(path.join(process.env.LLV_STATE_DIR!, "external-relay", "conversations.json"), JSON.stringify({ v: 2, conversations: [
    { conversationId: "conversation_chain_owner", authority: "owner-tier" },
    { conversationId: "conversation_chain_requester", authority: "trusted:requester-entry" },
    { conversationId: null, authority: "member" },
  ] }));
  expect(recordedRelayPrincipal("conversation_chain_owner")).toBe("absent");
  updateRunLedger(ledger => ({ ...ledger, runs: [row("owner-1", "conversation_owner", entry("owner"))] }));
  expect(record()).toEqual({ v: 1, conversations: { conversation_chain_owner: "owner", conversation_chain_requester: "requester", conversation_owner: "owner" } });

  // A requester turn in the owner's conversation marks it for good; a later owner turn and the drops do not loosen it.
  expect(await reserveRunAsync(row("requester-1", "conversation_owner", entry("requester")), undefined, Date.now() + 5_000)).toBe("added");
  updateRunLedger(ledger => ({ ...ledger, runs: [row("owner-2", "conversation_owner", entry("owner"))] }));
  dropRun("owner-2");
  expect(record().conversations.conversation_owner).toBe("requester");
  expect(relayRunPrincipal("conversation_owner")).toBe("requester");
  expect(relayRunPrincipal("conversation_chain_requester")).toBe("requester");
  expect(relayRunPrincipal("conversation_chain_owner")).toBe("owner");
  expect(relayRunPrincipal("conversation_never_relayed")).toBeNull();
});

test("until the record exists the chain's conversations answer for settled runs, and an unreadable chain refuses", () => {
  const directory = path.join(process.env.LLV_STATE_DIR!, "external-relay"), chain = path.join(directory, "conversations.json");
  // No relay file at all: the operator's own root is nobody's relay conversation.
  expect(relayRunPrincipal("conversation_operator")).toBeNull();
  fs.mkdirSync(directory, { recursive: true });
  const rows = JSON.stringify({ v: 2, conversations: [{ conversationId: "conversation_settled", authority: "trusted:entry-one" },
    { conversationId: "conversation_settled_owner", authority: "owner-tier" }, { conversationId: null, authority: "member" }] });
  fs.writeFileSync(chain, rows);
  const answers = () => ["conversation_settled", "conversation_settled_owner", "conversation_operator"].map(relayRunPrincipal);
  expect(answers()).toEqual(["requester", "owner", null]);
  fs.writeFileSync(externalRelayFile("runs"), JSON.stringify({ v: 1, runs: [] }));
  expect(answers()).toEqual(["requester", "owner", null]);
  expect(fs.existsSync(relayPrincipalsFile())).toBe(false);

  for (const text of ["{not json", "null", JSON.stringify({ v: 2, conversations: {} })]) {
    fs.writeFileSync(chain, text);
    expect([text, answers()]).toEqual([text, ["unreadable", "unreadable", "unreadable"]]);
    // A ledger write must not settle the question without the chain's rows.
    updateRunLedger(ledger => ({ ...ledger, runs: [] }));
    expect([text, fs.existsSync(relayPrincipalsFile())]).toEqual([text, false]);
    expect([text, answers()]).toEqual([text, ["unreadable", "unreadable", "unreadable"]]);
  }
  fs.writeFileSync(chain, rows);
  updateRunLedger(ledger => ({ ...ledger, runs: [] }));
  expect(record().conversations).toEqual({ conversation_settled: "requester", conversation_settled_owner: "owner" });
  fs.rmSync(chain);
  expect(answers()).toEqual(["requester", "owner", null]);
});

test("prototype rows, rows with no conversation yet and verified guest handoffs record what the live reader decides", () => {
  updateRunLedger(ledger => ({ ...ledger, runs: [
    row("prototype", "conversation_prototype", { ...entry("requester"), prototype: true }),
    row("unbound", undefined, entry("requester")),
    row("legacy", "conversation_legacy", {}),
    row("guest", "conversation_guest", { ...entry("owner"), rawRequest: { delivery: "guest" } }),
    row("handoff", "conversation_handoff", { ...entry("owner"), seatHandoff: true,
      rawRequest: { delivery: "guest", input: { requester: { is_owner: true, is_anonymous_admin: false } } } }),
  ] }));
  expect(record().conversations).toEqual({ conversation_legacy: "requester", conversation_guest: "guest", conversation_handoff: "owner" });
});

test("an unreadable record is left as it is and refuses; a corrupt ledger refuses only while no record exists", () => {
  updateRunLedger(ledger => ({ ...ledger, runs: [row("requester", "conversation_requester", entry("requester"))] }));
  fs.writeFileSync(externalRelayFile("runs"), "{not json");
  expect(relayRunPrincipal("conversation_requester")).toBe("requester");
  expect(relayRunPrincipal("conversation_operator")).toBeNull();
  fs.writeFileSync(externalRelayFile("runs"), JSON.stringify({ v: 1, runs: [] }));

  for (const text of ["{not json", JSON.stringify({ v: 2, conversations: {} }), JSON.stringify({ v: 1, conversations: { conversation_requester: "visitor" } })]) {
    fs.writeFileSync(relayPrincipalsFile(), text);
    updateRunLedger(ledger => ({ ...ledger, runs: [row("owner", "conversation_owner", entry("owner"))] }));
    expect(fs.readFileSync(relayPrincipalsFile(), "utf8")).toBe(text);
    expect(relayRunPrincipal("conversation_operator")).toBe("unreadable");
    expect(relayRunPrincipal("conversation_owner")).toBe("unreadable");
  }

  fs.rmSync(relayPrincipalsFile());
  fs.writeFileSync(externalRelayFile("runs"), "{not json");
  expect(relayRunPrincipal("conversation_operator")).toBe("unreadable");
  fs.rmSync(externalRelayFile("runs"));
  expect(relayRunPrincipal("conversation_operator")).toBeNull();
});
