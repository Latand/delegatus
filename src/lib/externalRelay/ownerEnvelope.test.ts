import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { accountManager } from "@/lib/accounts/manager";
import { assertStructuredTextEnvelope, MAX_STRUCTURED_TEXT_BYTES } from "@/lib/runtime/structuredContent";
import { relayReply, contextRequest } from "./request.fixture";
import { requestSchema, type ExternalRelayCompletion } from "./protocol";
import { ownerTierFor } from "./profile";
import { ownerContinuationPrompt, ownerFailureAnswer, ownerRunPrompt, runOwnerAgent } from "./ownerRun";
import { json } from "./prompt";
import { RelayMandatoryPromptTooLargeError, type RelayPromptCuts } from "./promptBudget";
import * as promptBudget from "./promptBudget";
import { richRequest } from "./rich.fixture";
import { prepareOwnerPrompt } from "./ownerRun";
import { ownerTurnDiagnostic } from "./diagnostic";
import { runClaimedRequest } from "./runner";
import { updateRelayStore, type PairedRelay } from "./store";
import { startTestRelay } from "./testRelay";
import { projectForCwd } from "@/lib/scanner/describe";
import { resetProjectDirectoryCacheForTests } from "@/lib/scanner/projectDirectories";
import { checkEnvironment } from "../../../scripts/gate-cache";
import { ownerRunRoot } from "./runDirectory";
import { relayClock, relayClockSection, relayLocalTime } from "./relayClock";

function measuredCore(compose: () => ReturnType<typeof prepareOwnerPrompt>) {
  const realBudget = promptBudget.boundedRelayPrompt;
  let mandatoryBytes = 0;
  const observed = spyOn(promptBudget, "boundedRelayPrompt").mockImplementation(((...args: Parameters<typeof realBudget>) => {
    try { return realBudget(...args); }
    catch (error) {
      if (error instanceof RelayMandatoryPromptTooLargeError) mandatoryBytes = error.mandatoryBytes;
      throw error;
    }
  }) as typeof realBudget);
  try {
    const prepared = compose();
    expect(mandatoryBytes).toBeGreaterThan(MAX_STRUCTURED_TEXT_BYTES);
    return prepared;
  } finally { observed.mockRestore(); }
}

const at = "2026-11-05T12:00:00.000Z";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "relay-envelope-"));
let caseNumber = 0;
const target = { id: "target_1", name: "Target", answered_by: "install", fallback: "service", enabled: true,
  engine: "codex", model: "gpt-6-sol", effort: "low", project: null, concurrency: 1, hardCapMinutes: 1, ownerTier: true } as const;

function pairedRelay(origin: string): PairedRelay {
  return { id: "relay_envelope", origin: origin, api_base: origin + "/v1", name: "Test", description: "Test",
    credential: "x".repeat(43), owner: { namespace: "telegram", id: "101", display_name: "Owner", handle: null },
    pairedAt: at, paused: false, limits: { max_response_bytes: 1048576, max_wait_s: 25, max_answer_chars: 4000 }, targets: [{ ...target }] };
}
beforeEach(() => { process.env.LLV_STATE_DIR = path.join(root, `case-${++caseNumber}`); });
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
function request(text = "Short parent") {
  return requestSchema.parse({ ...contextRequest, request_id: "rq_envelope", claimed_at: at,
    answer: { max_chars: 4000, progress: "none" }, input: { ...contextRequest.input,
      requester: { ...contextRequest.input.requester, is_owner: true }, short_term_memory: null, tools: [],
      conversation: [
        { ...contextRequest.input.conversation[0], id: "quote", text, author: { key: "assistant", name: "Assistant", self: true } },
        { ...contextRequest.input.conversation[0], text: "Read the beginning and end of my quoted message", reply_to: "quote" },
      ],
    },
  });
}
function section(prompt: string, name: string): unknown {
  return JSON.parse(prompt.match(new RegExp(`<${name}>\\n([^]*?)\\n</${name}>`))![1]!);
}
function toolRows(prompt: string): Array<Record<string, unknown>> {
  const index = section(prompt, "tools") as Array<Record<string, unknown>> | { columns: string[]; rows: unknown[][] };
  return Array.isArray(index) ? index : index.rows.map(row => Object.fromEntries(index.columns.map((key, i) => [key, row[i]])));
}

function incidentClaim(reply: boolean, emptyToolSummaries = false, compactHistory = false) {
  const r = request();
  const trigger = r.input.conversation.at(-1)!;
  const history = Array.from({ length: 39 }, (_, i) => ({
    ...trigger, id: `history-${i}`, sent_at: new Date(Date.parse(at) - (39 - i) * 1000).toISOString(),
    text: i >= 29 || (reply && i === 4) ? `Update ${i}: the group agreed to review the draft on Friday.`
      : "Earlier discussion. ".repeat(compactHistory ? 8 : 65),
    reply_to: null,
  }));
  return requestSchema.parse({ ...r, input: { ...r.input,
    instructions: "s".repeat(6200), owner_instructions: "o".repeat(15000),
    conversation: [...history, { ...trigger, sent_at: at, reply_to: reply ? history[4]!.id : null }],
    short_term_memory: "Remember the agreed review window. ".repeat(73),
    tools: Array.from({ length: 80 }, (_, i) => ({ name: `service_operation_${i}`, summary: emptyToolSummaries ? "" : "<".repeat(100),
      mode: "direct", effect: "read", audience: "owner", parameters: { type: "object", properties: {} } })),
  } });
}

for (const mode of ["fresh", "reply", "continuation"] as const)
test(`incident-sized ${mode} owner claim delivers recent history and memory within the envelope`, () => {
  const r = incidentClaim(mode === "reply", true, true);
  r.input.instructions = "s".repeat(2000);
  // Sized under the fixed owner text, which includes the seat list and the seat-choice and addressing steps.
  r.input.owner_instructions = "o".repeat(7000);
  const owner = ownerTierFor(target, r)!;
  const prior = r.input.conversation.slice(0, -1).map(row => row.id);
  const prepared = mode === "continuation"
    ? ownerContinuationPrompt(r, owner, 1, { seen: prior, staticDigest: prepareOwnerPrompt(r, owner, 1).digest })
    : prepareOwnerPrompt(r, owner, 1);
  const rows = section(prepared.prompt, "conversation") as typeof r.input.conversation;
  console.info("Incident-sized relay", { mode, promptBytes: Buffer.byteLength(prepared.prompt), rows: rows.length,
    sections: [...prepared.prompt.matchAll(/^<([a-z_]+)>$/gm)].map(match => match[1]) });
  expect(r.input.conversation).toHaveLength(40);
  expect(r.input.tools).toHaveLength(80);
  assertStructuredTextEnvelope(prepared.prompt);
  expect(rows.map(row => row.id)).toEqual(mode === "continuation" ? r.input.conversation.slice(-11).map(row => row.id)
    : r.input.conversation.map(row => row.id));
  expect(rows.at(-1)!.reply_to).toBe(mode === "reply" ? "history-4" : null);
  expect(section(prepared.prompt, "short_term_memory")).toBe(r.input.short_term_memory!);
  if (mode !== "continuation") {
    expect(section(prepared.prompt, "relay_context_budget")).toMatchObject({ tool_entries_omitted: 80 });
    expect(prepared.prompt).toContain("Use relay_service_tools with op list");
  } else {
    expect(toolRows(prepared.prompt)).toHaveLength(80);
  }
  if (mode === "reply") {
    expect(section(prepared.prompt, "owner_reply_context")).toMatchObject({ message_id: "history-4" });
    expect(rows.find(row => row.id === "history-4")?.text).toBe(r.input.conversation[4]!.text);
  }
});

test("owner Cloud preview keeps the catalogue with the required context for native fallback", () => {
  const r = incidentClaim(false);
  const owner = ownerTierFor(target, r)!;
  const prepared = prepareOwnerPrompt(r, owner, 1, { requireToolTable: true });
  assertStructuredTextEnvelope(prepared.prompt);
  expect(toolRows(prepared.context!)).toHaveLength(80);
  expect(section(prepared.context!, "short_term_memory")).toBe(r.input.short_term_memory!);
});

test("owner context keeps all 40 rows when shortening tool summaries suffices", () => {
  const r = incidentClaim(false);
  r.input.instructions = "Answer from the chat history.";
  r.input.owner_instructions = null;
  for (const row of r.input.conversation.slice(0, -11)) row.text = row.text.slice(0, 200);
  const prepared = prepareOwnerPrompt(r, ownerTierFor(target, r)!, 1);
  assertStructuredTextEnvelope(prepared.prompt);
  expect((section(prepared.prompt, "conversation") as typeof r.input.conversation).map(row => row.id))
    .toEqual(r.input.conversation.map(row => row.id));
  expect(section(prepared.prompt, "short_term_memory")).toBe(r.input.short_term_memory!);
  expect(toolRows(prepared.prompt).map(tool => tool.name)).toEqual(r.input.tools!.map(tool => tool.name));
  expect(section(prepared.prompt, "relay_context_budget")).toEqual({ tool_summaries_shortened: 80 });
});

test("tool-table reduction is compared against history trimming, and history the clock would displace travels in the context file", () => {
  const r = incidentClaim(false, true, true);
  for (const row of r.input.conversation.slice(0, -1)) row.text = "The group agreed Friday.";
  r.input.instructions = "s".repeat(8000);
  r.input.owner_instructions = "o".repeat(11640);
  const owner = ownerTierFor(target, r)!;
  const realBudget = promptBudget.boundedRelayPrompt;
  const budgets: Array<{ prompt: string; cuts?: RelayPromptCuts }> = [];
  const observed = spyOn(promptBudget, "boundedRelayPrompt").mockImplementation(((...args: Parameters<typeof realBudget>) => {
    const result = realBudget(...args);
    budgets.push(result as { prompt: string; cuts?: RelayPromptCuts });
    return result;
  }) as typeof realBudget);
  let prepared: ReturnType<typeof prepareOwnerPrompt>;
  try { prepared = prepareOwnerPrompt(r, owner, 1, { clock: relayClock(Date.parse(at), "Europe/Kyiv") }); }
  finally { observed.mockRestore(); }
  // The inline budget with the clock, then the same budget without it.
  expect(budgets).toHaveLength(2);
  const [withClock, withoutClock] = budgets.map(budget => ({ rows: section(budget.prompt, "conversation") as typeof r.input.conversation,
    cuts: section(budget.prompt, "relay_context_budget") as RelayPromptCuts, bytes: Buffer.byteLength(budget.prompt) }));
  console.info("Tool table history comparison", { withClock: { bytes: withClock!.bytes, rows: withClock!.rows.length, cuts: withClock!.cuts },
    withoutClock: { bytes: withoutClock!.bytes, rows: withoutClock!.rows.length, cuts: withoutClock!.cuts } });
  for (const { rows, cuts } of [withClock!, withoutClock!]) {
    // Both budgets omit the discoverable tool table before trimming older rows, and keep the trigger and memory.
    expect(cuts).toMatchObject({ tool_entries_omitted: 80 });
    expect(rows.map(row => row.id)).toEqual(r.input.conversation.slice(-rows.length).map(row => row.id));
    expect(rows.at(-1)!.id).toBe(r.input.conversation.at(-1)!.id);
  }
  expect(withClock!.rows.length).toBeLessThan(withoutClock!.rows.length);
  // The clock costs rows the clockless prompt keeps, so the request is delivered through the context file with every row.
  assertStructuredTextEnvelope(prepared.prompt);
  expect(prepared.digest).toBe("external-context");
  expect(prepared.prompt).not.toMatch(/^<conversation>$/m);
  expect(section(prepared.prompt, "owner_request")).toEqual({ message_id: owner.messageId, text: owner.text, request_text: null });
  expect(section(prepared.prompt, "owner_clock")).toMatchObject({ time_zone: "Europe/Kyiv", utc_offset: "UTC+2" });
  const delivered = section(prepared.context!, "conversation") as Array<{ id: string; sent_at: string; sent_at_local?: string }>;
  expect(delivered.map(row => row.id)).toEqual(r.input.conversation.map(row => row.id));
  expect(delivered.length).toBeGreaterThan(withoutClock!.rows.length);
  expect(delivered[0]).toMatchObject({ sent_at: "2026-11-05T11:59:21.000Z", sent_at_local: "2026-11-05T13:59:21.000+02:00" });
  expect(section(prepared.context!, "short_term_memory")).toBe(r.input.short_term_memory!);
});

test("a receiver that cannot read a context file keeps the clockless history inline under the most of the clock that fits", () => {
  const r = incidentClaim(false, true, true);
  for (const row of r.input.conversation.slice(0, -1)) row.text = "The group agreed Friday.";
  r.input.instructions = "s".repeat(8000);
  r.input.owner_instructions = "o".repeat(11640);
  const realBudget = promptBudget.boundedRelayPrompt;
  const budgets: string[] = [];
  const observed = spyOn(promptBudget, "boundedRelayPrompt").mockImplementation(((...args: Parameters<typeof realBudget>) => {
    const result = realBudget(...args);
    budgets.push(result.prompt);
    return result;
  }) as typeof realBudget);
  let prepared: ReturnType<typeof prepareOwnerPrompt>;
  try { prepared = prepareOwnerPrompt(r, ownerTierFor(target, r)!, 1, { clock: relayClock(Date.parse(at), "Europe/Kyiv"), inlineOnly: true }); }
  finally { observed.mockRestore(); }
  // Full clock, then no clock, then the clock section without row times.
  expect(budgets).toHaveLength(3);
  const ids = (prompt: string) => (section(prompt, "conversation") as Array<{ id: string }>).map(row => row.id);
  const [full, clockless, sectionOnly] = budgets;
  expect(ids(full!).length).toBeLessThan(ids(clockless!).length);
  expect(section(sectionOnly!, "owner_clock")).toMatchObject({ time_zone: "Europe/Kyiv" });
  expect((section(sectionOnly!, "conversation") as Array<{ sent_at_local?: string }>).some(row => row.sent_at_local)).toBe(false);
  assertStructuredTextEnvelope(prepared.prompt);
  expect(prepared.context).toBeUndefined();
  // The delivered prompt keeps every row the clockless prompt keeps, in order, ending with the trigger.
  expect(ids(prepared.prompt)).toEqual(ids(clockless!));
  expect(ids(prepared.prompt)).toEqual(r.input.conversation.slice(-ids(clockless!).length).map(row => row.id));
  expect(prepared.prompt).toBe(ids(sectionOnly!).length === ids(clockless!).length ? sectionOnly! : clockless!);
});

test("owner context discloses omitted documents and retains the explicit reply's attachment", () => {
  const r = request();
  r.input.owner_instructions = "o".repeat(15000);
  r.input.short_term_memory = "Remember the discussion.";
  const requiredDocument = { title: "Quoted document", message_id: "quote", text: "The decision was recorded here." };
  r.input.documents = [requiredDocument, { title: "Optional document", text: "x".repeat(16000) }];
  const prepared = prepareOwnerPrompt(r, ownerTierFor(target, r)!, 1);
  assertStructuredTextEnvelope(prepared.prompt);
  expect(section(prepared.prompt, "documents")).toEqual([requiredDocument]);
  expect(section(prepared.prompt, "short_term_memory")).toBe(r.input.short_term_memory!);
  expect(section(prepared.prompt, "relay_context_budget")).toEqual({ documents_omitted: 1 });
});

test("oversized continuation delivers the complete incident window and memory through its context file", async () => {
  const r = incidentClaim(true);
  for (const row of r.input.conversation.slice(-11, -1)) row.text = 'Quoted <data> "я😀" '.repeat(200);
  const owner = ownerTierFor(target, r)!;
  const seen = r.input.conversation.slice(0, -1).map(row => row.id);
  const prepared = ownerContinuationPrompt(r, owner, 1, { seen, staticDigest: null });
  let delivered = false;
  const result = await runOwnerAgent({ request: r, owner, target: { ...target }, accountId: null, hardCapMs: 2000,
    preparedPrompt: prepared, continuation: { conversationId: "conversation_incident", prompt: prepared.prompt },
    onConversation: () => {}, ports: {
      launch: async () => { throw new Error("expected a continuation"); },
      continue: async (turn, prompt, _target, authorize) => {
        authorize();
        assertStructuredTextEnvelope(prompt);
        const file = section(prompt, "relay_context_file") as string;
        const context = fs.readFileSync(file, "utf8");
        const local = (row: (typeof r.input.conversation)[number]) => ({ ...row, sent_at_local: relayLocalTime(row.sent_at, relayClock()) });
        expect(section(context, "conversation")).toEqual([
          ...r.input.conversation.slice(0, -1).map(local), { ...local(r.input.conversation.at(-1)!), text: undefined, text_reference: "owner_request.text" },
        ]);
        expect(section(context, "owner_reply_context")).toMatchObject({ message_id: "history-4" });
        expect(section(context, "short_term_memory")).toBe(r.input.short_term_memory!);
        expect(toolRows(context)).toHaveLength(80);
        delivered = true;
        return { ok: true, structured: true, target: turn.conversationId!, outcome: "delivered", operationId: turn.clientAttemptId,
          receipt: { operationId: turn.clientAttemptId, idempotencyKey: turn.clientAttemptId, conversationId: turn.conversationId!,
            kind: "send", status: "delivered", at, revision: 1 } };
      },
      observe: async () => ({ state: "ended", finalText: relayReply("The review window is Friday.") }), stop: async () => {}, pollMs: 1,
    } }).done;
  expect(result.status).toBe("done");
  expect(delivered).toBe(true);
});

for (const mode of ["fresh", "resumed"] as const)
test(`${mode} prompt reduces escaped tool summaries by rendered size and retains tool contracts`, () => {
  const r = request("A short quoted message");
  r.input.tools = Array.from({ length: 50 }, (_, index) => ({ name: `read_${index}`,
    summary: "😀".repeat(60) + "<".repeat(120), mode: "direct" as const, effect: "read" as const, audience: "owner" as const }));
  const owner = ownerTierFor(target, r)!;
  const prompt = mode === "fresh" ? ownerRunPrompt(r, owner, 1)
    : ownerContinuationPrompt(r, owner, 1, { seen: [], staticDigest: null }).prompt;
  assertStructuredTextEnvelope(prompt);
  const tools = toolRows(prompt);
  expect(tools).toHaveLength(50);
  expect(tools.map(tool => tool.name)).toEqual(r.input.tools.map(tool => tool.name));
  expect(tools.every(tool => tool.mode === "direct" && tool.effect === "read" && tool.audience === "owner")).toBe(true);
  expect(section(prompt, "owner_request")).toMatchObject({ text: owner.text, request_text: owner.requestText });
});

for (const mode of ["fresh", "resumed"] as const)
test(`${mode} prompt carries the requested bridge report and oversized memory in the context file`, () => {
  const r = request("What is MIDDLE_FIELD?");
  r.input.short_term_memory = "unrelated memory ".repeat(1500);
  const owner = ownerTierFor(target, r)!;
  owner.bridgeReport = { project: "project-b", sourceSeat: "seat-b", reportId: "report-b",
    reportText: "L".repeat(1400) + " MIDDLE_FIELD=amber " + "R".repeat(1555) };
  const prepared = mode === "fresh" ? prepareOwnerPrompt(r, owner, 1)
    : ownerContinuationPrompt(r, owner, 1, { seen: [], staticDigest: null });
  assertStructuredTextEnvelope(prepared.prompt);
  expect(section(prepared.context!, "bridge_report")).toEqual(owner.bridgeReport);
  expect(section(prepared.context!, "short_term_memory")).toBe(r.input.short_term_memory!);
});

test("a mandatory-size refusal reaches the completion route and replay after restart does not launch or answer twice", async () => {
  const account = spyOn(accountManager, "resolveHeadlessSpawn").mockReturnValue({ kind: "available", account: {
    engine: "codex", accountId: "fixture", kind: "managed", home: root, transcriptRoot: root, env: { ...process.env },
  } });
  const completions: ExternalRelayCompletion[] = [];
  const service = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/complete")) completions.push(body as ExternalRelayCompletion);
    return { body: { status: "ok" } };
  });
  const paired = pairedRelay(service.origin);
  updateRelayStore(store => ({ ...store, relays: [paired] }));
  const r = request("Short parent");
  r.input.conversation[1]!.text = "Виконай " + "😀".repeat(9000);
  let launches = 0;
  try {
    const runtime = { leaseWorker: false, ownerPorts: {
      launch: async () => { launches++; return { status: 500, body: {} }; },
      observe: async () => ({ state: "failed" as const }), stop: async () => {}, noExecution: async () => true, pollMs: 1,
    } };
    const result = await runClaimedRequest(paired, r, undefined, runtime);
    expect(result).toMatchObject({ outcome: "answered", answer: { reply_to: "m1", text: expect.stringContaining("Скоротіть") } });
    expect(launches).toBe(0); expect(completions).toHaveLength(1);
    expect(JSON.stringify(completions)).not.toContain("StructuredEnvelopeTooLargeError");
    await runClaimedRequest(paired, r, undefined, runtime);
    expect(launches).toBe(0); expect(completions).toHaveLength(1);
    const file = path.join(process.env.LLV_STATE_DIR!, "replay.json");
    fs.writeFileSync(file, JSON.stringify({ relay: paired, request: r, phase: "complete-now", epoch: Date.now(), finalText: "Unexpected second answer" }), { mode: 0o600 });
    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "ownerLifecycle.fixture.ts"), file],
      { env: { ...process.env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const timeout = setTimeout(() => child.kill("SIGTERM"), 15000);
    try {
      const [code, output, errors] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect(code, errors).toBe(0);
      expect(output).not.toContain("fixture-launch:");
      expect(output).toContain("fixture-result:");
      expect(completions).toHaveLength(1);
    } finally { clearTimeout(timeout); }
  } finally { account.mockRestore(); await service.close(); }
});



for (const mode of ["fresh", "resumed"] as const) {
  const compose = (r: ReturnType<typeof request>, owner = ownerTierFor(target, r)!, suffix: string | { mandatory?: string; optional?: string } = "") => mode === "fresh"
    ? prepareOwnerPrompt(r, owner, 1, suffix) : ownerContinuationPrompt(r, owner, 1, { seen: [], staticDigest: null }, suffix);

  for (const kind of ["direct", "report"] as const)
  test(`${mode} ${kind} requested middle fact takes priority over optional inbound suffix`, () => {
    // The terminal review's four-case probe. Full direct quote/report fits
    // without the unrelated suffix, including its middle requested field.
    const text = kind === "report" ? "я".repeat(5800) + " REQUESTED_FIELD=amber " + "ю".repeat(5800)
      : "я".repeat(5400) + " REQUESTED_FIELD=amber " + "ю".repeat(5400);
    const r = request(kind === "direct" ? text : "Short quoted report");
    r.input.conversation[1]!.text = "What is REQUESTED_FIELD?";
    if (kind === "direct") r.input.instructions += "s".repeat(1100);
    const owner = ownerTierFor(target, r)!;
    if (kind === "report") owner.bridgeReport = { project: "project-b", sourceSeat: "seat-b", reportId: "report-b", reportText: text };
    const base = compose(r, owner);
    const suffix = "UNRELATED_INBOUND " + "x".repeat(MAX_STRUCTURED_TEXT_BYTES - Buffer.byteLength(base.prompt) + 1);
    expect(Buffer.byteLength(base.prompt)).toBeLessThanOrEqual(MAX_STRUCTURED_TEXT_BYTES);
    expect(Buffer.byteLength(base.prompt + "\n" + suffix)).toBeGreaterThan(MAX_STRUCTURED_TEXT_BYTES);
    const withSuffix = compose(r, owner, suffix);
    assertStructuredTextEnvelope(withSuffix.prompt);
    expect(withSuffix).toEqual(base);
    expect(withSuffix.prompt).toContain("REQUESTED_FIELD=amber");
    expect(withSuffix.prompt.match(/REQUESTED_FIELD=amber/g)).toHaveLength(1);
  });

  test(`${mode} measures the exact escaped envelope boundary without shortening mandatory text`, () => {
    const r = request(`я😀 <quoted> \\ " details`);
    const owner = ownerTierFor(target, r)!;
    const base = compose(r, owner);
    r.input.instructions += "x".repeat(MAX_STRUCTURED_TEXT_BYTES - Buffer.byteLength(base.prompt));
    const exact = compose(r, owner, "optional");
    expect(Buffer.byteLength(exact.prompt)).toBe(MAX_STRUCTURED_TEXT_BYTES);
    expect(section(exact.prompt, "service_instructions")).toBe(r.input.instructions);
    r.input.instructions += "x";
    const overflow = compose(r, owner);
    expect(section(overflow.context!, "service_instructions")).toBe(r.input.instructions);
    assertStructuredTextEnvelope(overflow.prompt);
  });

  for (const conversationBytes of [47353, 45186])
  test(`${mode} measured ${conversationBytes}-byte history, 80 tools and 15 KB instructions launch within bound`, async () => {
    const r = request("Requested fact: amber. " + "я".repeat(1100));
    r.input.conversation[1]!.text = "Which fact is in the quoted message?";
    const old = Array.from({ length: 38 }, (_, i) => ({ ...r.input.conversation[0]!, id: `old-${i}`, text: "x".repeat(850) }));
    r.input.conversation.unshift(...old);
    const delta = conversationBytes - Buffer.byteLength(json(r.input.conversation));
    expect(delta).toBeGreaterThan(0);
    old[0]!.text += "x".repeat(delta);
    expect(Buffer.byteLength(json(r.input.conversation))).toBe(conversationBytes);
    r.input.instructions = "s".repeat(3025);
    r.input.owner_instructions = "o".repeat(15017);
    const rich = richRequest();
    r.features = rich.features;
    r.input.format = { ...rich.input.format!, guide: "" };
    r.input.format.guide = "g".repeat(1486 - Buffer.byteLength(json(r.input.format)));
    expect(Buffer.byteLength(json(r.input.format))).toBe(1486);
    r.input.short_term_memory = "m".repeat(2544);
    r.input.tools = Array.from({ length: 80 }, (_, i) => ({ name: `read_${i}`, summary: "<".repeat(100),
      mode: "direct" as const, effect: "read" as const, audience: "owner" as const, parameters: { type: "object", properties: {} } }));
    const original = JSON.stringify(r);
    const owner = ownerTierFor(target, r)!;
    const prepared = compose(r, owner);
    const context = prepared.context!;
    const messages = section(context, "conversation") as { id: string; text?: string }[];
    expect(messages.map(message => message.id)).toEqual(r.input.conversation.map(message => message.id));
    expect(context.match(/Requested fact: amber\./g)).toHaveLength(1);
    expect(section(context, "owner_instructions")).toBe(r.input.owner_instructions);
    expect(section(context, "service_instructions")).toBe(r.input.instructions);
    expect(section(context, "short_term_memory")).toBe(r.input.short_term_memory!);
    expect(toolRows(context)).toHaveLength(80);
    expect(prepared.seen).not.toContain("quote");
    expect(prepared.seen).not.toContain("old-0");
    expect(messages.find(m => m.id === "quote")!.text).toBe(r.input.conversation.at(-2)!.text);
    let sent = "", launches = 0, continues = 0;
    const result = await runOwnerAgent({ request: r, owner, target: { ...target }, accountId: null, hardCapMs: 2000,
      preparedPrompt: prepared, ...(mode === "resumed" ? { continuation: { conversationId: "conversation_measured", prompt: prepared.prompt } } : {}),
      onConversation: () => {}, ports: {
        launch: async body => { launches++; sent = String(body.prompt); return { status: 202, body: { conversationId: "conversation_measured", initialMessage: "delivered" } }; },
        continue: async (turn, prompt, _target, authorize) => { authorize(); continues++; sent = prompt;
          return { ok: true, structured: true, target: turn.conversationId!, outcome: "delivered", operationId: turn.clientAttemptId,
            receipt: { operationId: turn.clientAttemptId, idempotencyKey: turn.clientAttemptId, conversationId: turn.conversationId!,
              kind: "send", status: "delivered", at, revision: 1 } }; },
        observe: async () => ({ state: "ended", finalText: relayReply("The requested fact is amber.") }), stop: async () => {}, pollMs: 1,
      } }).done;
    expect(result.status).toBe("done");
    expect(launches).toBe(mode === "fresh" ? 1 : 0); expect(continues).toBe(mode === "resumed" ? 1 : 0);
    expect(section(sent, "relay_context_file")).toEqual(expect.any(String));
    assertStructuredTextEnvelope(sent);
    console.info("measured relay prompt", { mode, conversationBytes, promptBytes: Buffer.byteLength(sent) });
    expect(JSON.stringify(r)).toBe(original);
  });

  for (const kind of ["quote", "report", "intent", "service", "owner", "document", "media"] as const)
  test(`${mode} oversized ${kind} preserves all text in context except an uncarryable instruction`, () => {
    const r = request(); const huge = "<я\\\"".repeat(3500);
    if (kind === "quote") r.input.conversation[0]!.text = huge;
    if (kind === "intent") r.input.conversation[1]!.text = huge;
    if (kind === "service") r.input.instructions = huge;
    if (kind === "owner") r.input.owner_instructions = huge;
    if (kind === "document") r.input.documents = [{ title: "notes", text: huge, message_id: "quote" }];
    const owner = ownerTierFor(target, r)!;
    if (kind === "report") owner.bridgeReport = { project: "project-b", sourceSeat: "seat-b", reportId: "report-b", reportText: huge };
    const original = JSON.stringify({ r, owner });
    if (kind === "intent") expect(() => compose(r, owner)).toThrow(RelayMandatoryPromptTooLargeError);
    else {
      const prepared = compose(r, owner, { mandatory: kind === "media" ? huge.repeat(2) : "" });
      assertStructuredTextEnvelope(prepared.prompt);
      expect(prepared.context).toContain(kind === "media" ? huge.repeat(2) : json(huge));
      expect(prepared.seen).toEqual([owner.messageId]);
    }
    expect(JSON.stringify({ r, owner })).toBe(original);
  });

  test(`${mode} required media manifest survives optional suffix and does not become tool metadata`, () => {
    const r = request("Parent attachment");
    const mandatory = '<inbound_media> [{"ref":"media-fixture","local_path":"./media/notes.txt"}] </inbound_media>';
    const result = compose(r, undefined, { mandatory, optional: "x".repeat(32000) });
    expect(result.prompt).toContain(mandatory); assertStructuredTextEnvelope(result.prompt);
    expect(result.prompt).not.toContain("x".repeat(32000));
  });
}

for (const mode of ["fresh", "resumed"] as const)
for (const shape of ["long-chain", "refusal-reply", "measured-core", "large-parent"] as const)
test(`${mode} ${shape} delivers full Cyrillic context and answers within the envelope`, async () => {
  const r = request("я".repeat(shape === "large-parent" ? 16000 : 4096));
  r.input.conversation[1]!.text = "Поясни потрібний факт";
  if (shape === "long-chain") r.input.conversation[1]!.text += " [Request-local context is attached before dispatch]";
  const ancestors = Array.from({ length: 5 }, (_, i) => ({ ...r.input.conversation[0]!,
    id: `ancestor-${i}`, text: "ю".repeat(4096), reply_to: i ? `ancestor-${i - 1}` : null }));
  r.input.conversation[0]!.reply_to = ancestors.at(-1)!.id;
  r.input.conversation.unshift(...ancestors);
  if (shape === "refusal-reply") {
    r.input.conversation.splice(-1, 0, { ...r.input.conversation.at(-2)!, id: "failure-reply",
      text: "Запит не завершено. Спробуйте знову.", reply_to: "quote" });
    r.input.conversation.at(-1)!.reply_to = "failure-reply";
  }
  if (shape === "measured-core") {
    r.input.conversation = r.input.conversation.slice(-2);
    r.input.conversation[0]!.reply_to = null;
    r.input.conversation[0]!.text = "я".repeat(1178) + ".";
    // Synthetic filler accounts for absent historical hydration/framing while
    // matching the two measured mandatory totals through the real renderer.
    r.input.instructions = "s".repeat(mode === "fresh" ? 3192 : 4690);
    r.input.owner_instructions = "я".repeat(7400) + "<".repeat(100) + "o".repeat(92);
    r.input.short_term_memory = "m".repeat(7500);
    r.features = richRequest().features;
    r.input.format = richRequest().input.format;
    r.input.tools = Array.from({ length: 80 }, (_, i) => ({ name: `read_${String(i).padStart(32, "0")}`,
      mode: "direct" as const, summary: "я".repeat(60), effect: "read" as const, audience: "owner" as const }));
  }
  const owner = ownerTierFor(target, r)!;
  const before = JSON.stringify(r);
  const compose = () => mode === "fresh" ? prepareOwnerPrompt(r, owner, 1, "OPTIONAL_SUFFIX".repeat(5000))
    : ownerContinuationPrompt(r, owner, 1, { seen: [], staticDigest: null }, "OPTIONAL_SUFFIX".repeat(5000));
  const prepared = shape === "measured-core" ? measuredCore(compose) : compose();
  expect(prepared.context).toBeDefined();
  expect(prepared.seen).toEqual([owner.messageId]);
  expect(prepared.context).not.toContain("OPTIONAL_SUFFIX");
  // Keep the caller-owned path/replacement regression alongside default HOME delivery.
  const suppliedDirectory = shape === "large-parent" ? path.join(root, `context-${mode}-${shape}-$&`) : undefined;
  if (suppliedDirectory) fs.mkdirSync(suppliedDirectory, { mode: 0o700 });
  let directory = "";
  let launches = 0, continues = 0, received = "";
  const receive = (prompt: string) => {
    assertStructuredTextEnvelope(prompt);
    expect(section(prompt, "owner_request")).toMatchObject({ text: owner.text, request_text: owner.requestText });
    const file = section(prompt, "relay_context_file") as string;
    directory = path.dirname(file);
    if (suppliedDirectory) expect(directory).toBe(suppliedDirectory);
    else {
      expect(path.dirname(directory)).toBe(ownerRunRoot());
      if (process.platform !== "win32") expect(directory.startsWith(path.join(process.env.HOME!, ".cache") + path.sep)).toBe(true);
    }
    if (process.platform !== "win32") expect(fs.statSync(directory).mode & 0o777).toBe(0o700);
    if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    received = fs.readFileSync(file, "utf8");
    expect(received).toBe(prepared.context!);
    expect(received).toContain(json(r.input.conversation.find(m => m.id === r.input.conversation.at(-1)!.reply_to)!.text));
    expect(received).not.toContain("\uFFFD");
    console.info("Cyrillic context delivery", { mode, shape, envelopeBytes: Buffer.byteLength(prompt), contextBytes: Buffer.byteLength(received) });
  };
  const result = await runOwnerAgent({ request: r, owner, target: { ...target }, accountId: null,
    hardCapMs: 2000, preparedPrompt: prepared,
    ...(suppliedDirectory ? { contextDirectory: suppliedDirectory } : {}),
    ...(mode === "resumed" ? { continuation: { conversationId: "conversation_context", prompt: prepared.prompt } } : {}),
    onConversation: () => {}, ports: {
      launch: async body => { launches++; receive(String(body.prompt)); return { status: 202, body: { conversationId: "conversation_context", initialMessage: "delivered" } }; },
      continue: async (turn, prompt, _target, authorize) => { authorize(); continues++; receive(prompt);
        return { ok: true, structured: true, outcome: "delivered", target: turn.conversationId!, operationId: turn.clientAttemptId,
          receipt: { operationId: turn.clientAttemptId, idempotencyKey: turn.clientAttemptId, conversationId: turn.conversationId!, kind: "send", status: "delivered", at, revision: 1 } }; },
      observe: async () => ({ state: "ended", finalText: relayReply("Пояснення готове.") }), stop: async () => {}, pollMs: 1,
    } }).done;
  expect(result).toMatchObject({ status: "done", answer: { text: "Пояснення готове.", reply_to: "m1" } });
  expect(launches).toBe(mode === "fresh" ? 1 : 0); expect(continues).toBe(mode === "resumed" ? 1 : 0);
  expect(fs.existsSync(directory)).toBe(!!suppliedDirectory);
  expect(JSON.stringify(r)).toBe(before);
});

for (const mode of ["fresh", "resumed"] as const)
test(`${mode} instruction alone over the byte bound refuses before dispatch`, async () => {
  const r = request();
  r.input.conversation[1]!.text = "я".repeat(15999) + "😀";
  expect(Buffer.byteLength(r.input.conversation[1]!.text)).toBe(32002);
  const owner = ownerTierFor(target, r)!;
  let dispatches = 0;
  const result = await runOwnerAgent({ request: r, owner, target: { ...target }, accountId: null, hardCapMs: 2000,
    ...(mode === "resumed" ? { continuation: { conversationId: "conversation_large_instruction", prompt: "unused" } } : {}),
    onConversation: () => {}, ports: {
      launch: async () => { dispatches++; return { status: 500, body: {} }; },
      continue: async () => { dispatches++; return null; },
      observe: async () => ({ state: "failed" }), stop: async () => {}, noExecution: async () => true,
    } }).done;
  expect(result.status).toBe("failed");
  expect(result.diagnostic?.promptBudget?.kind).toBe("mandatory_core_too_large");
  expect(ownerFailureAnswer(r, owner, result.diagnostic!)?.text).toContain("Скоротіть");
  expect(dispatches).toBe(0);
});

for (const mode of ["fresh", "resumed"] as const)
test(`${mode} context fallback budgets the actual escaped run-directory path`, async () => {
  const r = incidentClaim(false);
  r.input.conversation.at(-1)!.text = "x".repeat(30000);
  r.input.instructions = "s".repeat(6200);
  r.input.owner_instructions = "o".repeat(15000);
  for (const row of r.input.conversation.slice(-11, -1)) row.text = "Required context. ".repeat(900);
  const owner = ownerTierFor(target, r)!;
  const prepared = prepareOwnerPrompt(r, owner, 1);
  expect(prepared.context).toBeDefined();
  const directory = path.join(root, ...Array.from({ length: 4 }, () => '"'.repeat(180)), `relay-\\-context-${mode}`);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const placeholder = "<relay_context_file>\n\"\"\n</relay_context_file>";
  const renderedPath = path.join(directory, `owner-context-${"0".repeat(36)}.txt`);
  const substituted = prepared.prompt.replace(placeholder, `<relay_context_file>\n${json(renderedPath)}\n</relay_context_file>`);
  expect(Buffer.byteLength(substituted)).toBeGreaterThan(MAX_STRUCTURED_TEXT_BYTES);
  let deliveredFile = "";
  let dispatchedPrompt = "";
  const done = await runOwnerAgent({ request: r, owner, target: { ...target }, accountId: null, hardCapMs: 2000,
    preparedPrompt: prepared, contextDirectory: directory,
    ...(mode === "resumed" ? { continuation: { conversationId: `context_path_${mode}`, prompt: prepared.prompt } } : {}),
    onConversation: () => {}, ports: {
      launch: async body => { const prompt = String(body.prompt); dispatchedPrompt = prompt; assertStructuredTextEnvelope(prompt);
        deliveredFile = section(prompt, "relay_context_file") as string; return { status: 202,
          body: { conversationId: `conversation_context_path_${mode}`, initialMessage: "delivered" } }; },
      continue: async (turn, prompt, _target, authorize) => { authorize(); dispatchedPrompt = prompt; assertStructuredTextEnvelope(prompt);
        deliveredFile = section(prompt, "relay_context_file") as string;
        return { ok: true, structured: true, target: turn.conversationId!, outcome: "delivered", operationId: turn.clientAttemptId,
          receipt: { operationId: turn.clientAttemptId, idempotencyKey: turn.clientAttemptId, conversationId: turn.conversationId!,
            kind: "send", status: "delivered", at, revision: 1 } }; },
      observe: async () => ({ state: "ended", finalText: relayReply("done") }), stop: async () => {}, pollMs: 1,
    } }).done;
  expect(done.status).toBe("done");
  expect(dispatchedPrompt).toContain("Read the context file for the full framing");
  expect(section(dispatchedPrompt, "owner_request")).toMatchObject({ text: owner.text });
  const preparedContext = prepared.context;
  if (typeof preparedContext !== "string") throw new Error("context fallback did not prepare its full file contents");
  expect(fs.readFileSync(deliveredFile, "utf8")).toBe(preparedContext);
  // The path leaves no room for the owner's clock beside the request, so the clock and its rule travel in the file.
  expect(dispatchedPrompt).not.toContain("<owner_clock>");
  expect(preparedContext).toContain("<owner_clock>");
  expect(preparedContext).toContain("Times for people are stated and computed in");
});

for (const mode of ["fresh", "resumed"] as const)
test(`${mode} near-limit owner request fits the context fallback with its clock`, async () => {
  // A trigger just under the envelope forces the context file; the owner's clock must not push it over.
  const r = request();
  r.input.conversation.at(-1)!.text = "я".repeat(15400);
  r.input.instructions = "s".repeat(4000);
  const owner = ownerTierFor(target, r)!;
  expect(owner.requestText).toBeNull();
  const clock = relayClock(Date.parse("2026-01-20T13:45:10.000Z"), "Europe/Kyiv");
  const prepared = prepareOwnerPrompt(r, owner, 1, { clock });
  expect(prepared.context).toBeDefined();
  const directory = path.join(root, "d".repeat(80), `near-limit-${mode}`);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  // With the full framing and the real file path the envelope is over the limit, so the compact framing carries it.
  const filePath = path.join(directory, `owner-context-${"0".repeat(36)}.txt`);
  expect(Buffer.byteLength(prepared.prompt.replace("<relay_context_file>\n\"\"\n</relay_context_file>",
    `<relay_context_file>\n${json(filePath)}\n</relay_context_file>`))).toBeGreaterThan(MAX_STRUCTURED_TEXT_BYTES);
  let dispatchedPrompt = "";
  const done = await runOwnerAgent({ request: r, owner, target: { ...target }, accountId: null, hardCapMs: 2000,
    preparedPrompt: prepared, contextDirectory: directory,
    ...(mode === "resumed" ? { continuation: { conversationId: `near_limit_${mode}`, prompt: prepared.prompt } } : {}),
    onConversation: () => {}, ports: {
      launch: async body => { dispatchedPrompt = String(body.prompt);
        return { status: 202, body: { conversationId: `conversation_near_limit_${mode}`, initialMessage: "delivered" } }; },
      continue: async (turn, prompt, _target, authorize) => { authorize(); dispatchedPrompt = prompt;
        return { ok: true, structured: true, target: turn.conversationId!, outcome: "delivered", operationId: turn.clientAttemptId,
          receipt: { operationId: turn.clientAttemptId, idempotencyKey: turn.clientAttemptId, conversationId: turn.conversationId!,
            kind: "send", status: "delivered", at, revision: 1 } }; },
      observe: async () => ({ state: "ended", finalText: relayReply("done") }), stop: async () => {}, pollMs: 1,
    } }).done;
  expect(done.status).toBe("done");
  expect(Buffer.byteLength(dispatchedPrompt)).toBeLessThanOrEqual(MAX_STRUCTURED_TEXT_BYTES);
  assertStructuredTextEnvelope(dispatchedPrompt);
  expect(section(dispatchedPrompt, "owner_request")).toEqual({ message_id: owner.messageId, text: owner.text, request_text: null });
  expect(dispatchedPrompt).toContain(relayClockSection(clock));
  expect(section(dispatchedPrompt, "owner_clock")).toMatchObject({ time_zone: "Europe/Kyiv", utc_offset: "UTC+2", now_local: "2026-01-20T15:45:10+02:00" });
  expect(fs.readFileSync(section(dispatchedPrompt, "relay_context_file") as string, "utf8")).toBe(prepared.context!);
});

test("publication records leave the envelope for the context file before they refuse a near-limit request", async () => {
  const r = request();
  r.input.conversation.at(-1)!.text = "я".repeat(15400);
  const publication = { message_id: "form", relation: "replied_to" as const, kind: "decision_form" as const, project: { key: "project-b", name: "Orchard" },
    task_id: "task-orchard", source_seat: null, pipeline_id: null, review_id: "pr_orchard", state: "open" as const,
    pr: { number: 27, url: `https://github.com/example/orchard/pull/27?${"x".repeat(900)}`, state: null }, link: null, checked_revision: null };
  const owner = { ...ownerTierFor(target, r)!, publications: [publication] };
  const prepared = prepareOwnerPrompt(r, owner, 1);
  const directory = path.join(root, "near-limit-publications");
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  let dispatched = "";
  const done = await runOwnerAgent({ request: r, owner, target: { ...target }, accountId: null, hardCapMs: 2000,
    preparedPrompt: prepared, contextDirectory: directory, onConversation: () => {}, ports: {
      launch: async body => { dispatched = String(body.prompt);
        return { status: 202, body: { conversationId: "conversation_near_limit_publications", initialMessage: "delivered" } }; },
      observe: async () => ({ state: "ended", finalText: relayReply("done") }), stop: async () => {}, pollMs: 1,
    } }).done;
  expect(done.status).toBe("done");
  assertStructuredTextEnvelope(dispatched);
  expect(section(dispatched, "owner_request")).toEqual({ message_id: owner.messageId, text: owner.text, request_text: null });
  expect(dispatched).not.toContain("pr_orchard");
  const context = fs.readFileSync(section(dispatched, "relay_context_file") as string, "utf8");
  expect(section(context, "delegatus_publications")).toEqual([publication]);
});

for (const mode of ["fresh", "resumed"] as const)
for (const failure of ["write", "authority"] as const)
test(`${mode} context ${failure} failure prevents dispatch`, async () => {
  const r = request("я".repeat(16000));
  const owner = ownerTierFor(target, r)!;
  const prepared = prepareOwnerPrompt(r, owner, 1);
  const directory = path.join(root, `context-failure-${mode}-${failure}`);
  let dispatches = 0, revoked = false, createdDirectory = "";
  const write = failure === "authority" ? spyOn(fs.promises, "writeFile").mockImplementation(async (...args: Parameters<typeof fs.promises.writeFile>) => {
    // The real write completes, then the request loses authority at its await.
    await originalWrite(...args); createdDirectory = path.dirname(String(args[0])); revoked = true;
  }) : null;
  try {
    const result = await runOwnerAgent({ request: r, owner, target: { ...target }, accountId: null, hardCapMs: 2000,
      preparedPrompt: prepared, ...(failure === "write" ? { contextDirectory: directory } : {}),
      authorize: () => { if (revoked) throw new Error("fixture revoked"); },
      ...(mode === "resumed" ? { continuation: { conversationId: "conversation_context_failure", prompt: prepared.prompt } } : {}),
      onConversation: () => {}, ports: {
        launch: async () => { dispatches++; return { status: 500, body: {} }; },
        continue: async () => { dispatches++; return null; },
        observe: async () => ({ state: "failed" }), stop: async () => {}, noExecution: async () => true,
      } }).done;
    expect(result.status).toBe("failed"); expect(dispatches).toBe(0);
    if (failure === "authority") {
      expect(path.dirname(createdDirectory)).toBe(ownerRunRoot());
      expect(fs.existsSync(createdDirectory)).toBe(false);
    }
  } finally { write?.mockRestore(); }
});
const originalWrite = fs.promises.writeFile.bind(fs.promises);

for (const language of ["en", "uk"] as const)
test(`mandatory refusal has a readable ${language} answer and numeric diagnostic`, () => {
  const r = request(); r.input.conversation[1]!.text = language === "uk" ? "Поясни" : "Explain";
  const owner = ownerTierFor(target, r)!;
  const diagnostic = ownerTurnDiagnostic("launch", new RelayMandatoryPromptTooLargeError(32001));
  expect(diagnostic.promptBudget).toEqual({ kind: "mandatory_core_too_large", mandatoryBytes: 32001, limitBytes: 32000 });
  for (const max of [4000, 20]) {
    r.answer.max_chars = max;
    const answer = ownerFailureAnswer(r, owner, diagnostic)!;
    expect(answer.reply_to).toBe(owner.messageId);
    expect(answer.text).toContain(language === "uk" ? "Скоротіть" : "Shorten");
    expect(answer.text).not.toContain("StructuredEnvelope");
  }
  const shortStatuses = language === "uk" ? ["Виконано", "невідомий", "підтвердження", "минув"]
    : ["Done", "unknown", "Confirm", "expired"];
  for (const [index, priorAction] of (["completed", "unknown", "confirmation_pending", "confirmation_expired"] as const).entries()) {
    const withOutcome = { ...diagnostic, promptBudget: { ...diagnostic.promptBudget!, priorAction } };
    const answer = ownerFailureAnswer(r, owner, withOutcome)!;
    expect(Array.from(answer.text).length).toBeLessThanOrEqual(20);
    expect(answer.text).toContain(shortStatuses[index]!);
  }
});

for (const status of ["ok", "outcome_unknown", "confirmation_pending"] as const)
test(`Cloud settles the ${status} action result before repeating any work`, async () => {
  let cloud = 0, launches = 0;
  const actionIds: string[] = [];
  const service = await startTestRelay((req, body) => {
    if (req.url?.endsWith("/tool-calls")) {
      const call = body as { call_id: string; tool: string };
      actionIds.push(call.call_id);
      return { body: { call_id: call.call_id, tool: call.tool, status, output: "<".repeat(6000), truncated: false,
        effect: "action", delivered: false, replayed: false, calls_remaining: 15,
        ...(status === "confirmation_pending" ? { confirmation_id: "fixture-confirmation", expires_at: "2099-01-01T00:00:00Z" } : {}) } };
    }
    return { body: { status: "ok" } };
  });
  const paired = pairedRelay(service.origin);
  const cwd = path.join(process.env.LLV_STATE_DIR!, "repository");
  fs.mkdirSync(cwd, { recursive: true });
  const gitEnv = checkEnvironment(process.env);
  const gitBinary = Bun.which("git", { PATH: gitEnv.PATH });
  if (!gitBinary) throw new Error("native Git unavailable for repository fixture");
  const git = Bun.spawnSync([gitBinary, "init", "-q", cwd], { env: gitEnv });
  expect(git.exitCode).toBe(0);
  const catalog = path.join(process.env.LLV_STATE_DIR!, "project-catalog.json");
  fs.writeFileSync(catalog, JSON.stringify({ files: { fixture: { cwd } } }));
  resetProjectDirectoryCacheForTests();
  paired.targets[0] = { ...target, engine: "codex-cloud", project: projectForCwd(cwd)!, cloudEnvironmentId: "answer-env" };
  const account = spyOn(accountManager, "resolveHeadlessSpawn").mockReturnValue({ kind: "available", account: {
    engine: "codex", accountId: "fixture", kind: "managed", home: root, transcriptRoot: root, env: { ...process.env },
  } });
  updateRelayStore(store => ({ ...store, relays: [paired] }));
  const r = request(); r.request_id = `size-after-${status}`;
  r.input.conversation[1]!.text = "Write the requested note";
  r.input.tools = [{ name: "write_note", summary: "Write a note", mode: "direct", effect: "action",
    parameters: { type: "object", properties: {} } }];
  let contextFile = "";
  try {
    const result = await runClaimedRequest(paired, r, undefined, { leaseWorker: false,
      cloudTransport: async () => { cloud++; return JSON.stringify({ action: "call", text: "", reply_to: null,
        calls: [{ tool: "write_note", arguments: "{}", cursor: null }] }); },
      ownerPorts: { launch: async body => {
        launches++; const prompt = String(body.prompt); assertStructuredTextEnvelope(prompt);
        contextFile = section(prompt, "relay_context_file") as string;
        expect(path.dirname(path.dirname(contextFile))).toBe(ownerRunRoot());
        const context = fs.readFileSync(contextFile, "utf8");
        expect(context).toContain("<tool_results>"); expect(context).toContain(status);
        return { status: 202, body: { conversationId: "conversation_cloud_context", initialMessage: "delivered" } };
      }, observe: async () => ({ state: "ended", finalText: relayReply(`Prior action: ${status}.`) }), stop: async () => {}, pollMs: 1 },
    });
    expect(cloud).toBe(1);
    expect([...new Set(actionIds)]).toEqual([expect.any(String)]);
    if (status === "ok") {
      expect(result).toMatchObject({ outcome: "answered", answer: { text: "Prior action: ok." } });
      expect(actionIds).toHaveLength(1);
      expect(launches).toBe(1);
      expect(fs.existsSync(path.dirname(contextFile))).toBe(false);
    } else {
      expect(launches).toBe(0);
      expect(result).toMatchObject({ outcome: "answered", answer: { text: status === "outcome_unknown"
        ? "The outcome of write_note remains unknown."
        : "A confirmation for write_note was posted in the chat. Its eventual outcome is not visible to me." } });
    }
  } finally { account.mockRestore(); resetProjectDirectoryCacheForTests(); await service.close(); }
});
