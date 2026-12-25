import { cloudEnvironment, runCloudRelay } from "./cloud";
import { prepareOwnerPrompt } from "./ownerRun";
import { expect, test } from "bun:test";
import { actionOutcomeAnswer } from "./actionOutcome";
import { clonePairing } from "./clone.fixture";
import { results, tools } from "./fixtures/relay_v1/chat_rights.json";
import { openOwnerServiceTools } from "./ownerServiceTools";
import { CLAIM_FEATURES, relayClaimBody } from "./poller";
import { elevatedRequesterFor, ownerTierFor } from "./profile";
import { directToolRules, toolRoundPrompt } from "./prompt";
import { checkedRound, requestSchema, roundSchema, toolCallResultSchema } from "./protocol";
import { relayClock } from "./relayClock";
import { readRelayStore, updateRelayStore } from "./store";
import { startTestRelay } from "./testRelay";
import { hydrateToolIndex } from "./toolIndex";
import { callBody, createToolLoop, UNKNOWN_OUTCOME_READS } from "./toolLoop";
import { x1Request, x1Results } from "./toolLoop.fixture";

const read = "get_chat_rights", change = "change_chat_rights";
const target_user_id = "u_111111111111111111111111", target_message_id = "m_222222222222222222222222";
const member = { scope: "member", target_user_id };
const promote = { action: "promote", target_user_id, rights: { can_pin_messages: true, can_delete_messages: false } };
const call = (tool: string, args: object) => ({ tool, arguments: JSON.stringify(args), cursor: null });
const lease = () => ({ signal: new AbortController().signal, ack: async () => true, lose: () => { throw Error("lease lost"); } });
const clock = relayClock(Date.parse("2026-10-07T12:00:00Z"), "UTC");
const runtime = { now: () => clock.now, sleep: async () => {} };

function group(owner = true, listed = true) {
  const request = x1Request(owner ? "owner" : "member");
  return requestSchema.parse({ ...request, chat: { ...request.chat, type: "group" },
    features: ["requester_context", "relay_tool_calls", "relay_tool_actions", "chat_rights"],
    input: { ...request.input, tool_guidance: null, tools: tools.filter(tool => listed || tool.name === read) } });
}

test("chat rights claim preserves legacy bytes and requires both prerequisites", async () => {
  const server = await startTestRelay(() => ({ status: 500 }));
  const relay = clonePairing(server.origin);
  const previous = readRelayStore();
  const base = [...CLAIM_FEATURES];
  try {
    const offer = (features: string[]) => updateRelayStore(store => ({ ...store, relays: [{ ...relay, features }] }));
    offer(["relay_tool_calls"]);
    expect(JSON.stringify(relayClaimBody(relay))).toBe('{"wait_s":25,"kinds":["answer"],"features":["requester_context","relay_tool_calls","relay_tool_actions","request_deadline","relay_guest_answers"],"slots":[{"target_id":"fixture-clone","free":1}]}');
    offer(["relay_tool_calls", "chat_rights"]);
    expect(relayClaimBody(relay).features).toEqual([...base, "chat_rights"]);
    for (const missing of ["relay_tool_calls", "requester_context"]) {
      CLAIM_FEATURES.splice(0, CLAIM_FEATURES.length, ...base.filter(feature => feature !== missing));
      expect(relayClaimBody(relay).features).not.toContain("chat_rights");
    }
  } finally {
    CLAIM_FEATURES.splice(0, CLAIM_FEATURES.length, ...base);
    updateRelayStore(() => previous);
    await server.close();
  }
});

for (const [tier, listed] of [["owner", true], ["trusted", true], ["trusted", false], ["guest", false]] as const)
test(`group rights index for ${tier}, change listed=${listed}`, async () => {
  const request = group(tier === "owner", listed);
  const offered = request.input.tools!;
  const posts: string[] = [];
  const server = await startTestRelay((_, raw) => {
    const body = raw as { call_id: string; tool: string; describe?: string[] };
    // A description response cannot add a tool withheld from the claim.
    if (body.describe) return { body: { ...results.member, tool: "", call_id: body.call_id, tools, output: "" } };
    posts.push(body.tool);
    return { body: { ...(body.tool === read ? results.member : results.completed), call_id: body.call_id } };
  });
  const relay = clonePairing(server.origin), target = relay.targets[0]!;
  request.target_id = target.id;
  target.ownerTier = true;
  if (tier === "trusted") {
    target.project = "fixture";
    target.requesters = { revision: 1, entries: [{ kind: "requester", id: "grant", key: request.input.requester!.key,
      label: "Member", source: "board", project: target.project, addedAt: request.claimed_at }] };
  }
  try {
    const elevated = elevatedRequesterFor(relay, target, request, [relay]);
    expect(elevated?.entry.tier ?? "guest").toBe(tier === "trusted" ? "requester" : tier);
    request.input.tools = offered.map(tool => ({ ...tool, parameters: undefined, spec: "0123456789abcdef" }));
    const hydrated = await hydrateToolIndex(relay, request, lease());
    const bridge = openOwnerServiceTools(relay, target, hydrated.request, [], lease(), runtime, () => true);
    try {
      expect(bridge.loop.tools).toEqual(offered);
      expect(roundSchema(bridge.loop.tools).properties.calls.items.properties.tool.enum).toEqual(listed ? [change, read] : [read]);
      if (elevated) {
        expect(await bridge.op({ op: "describe", names: [change, read] }, 1000)).toMatchObject({
          tools: offered, guidance: tier === "trusted" && listed ? [{ tools: [change] }] : [],
        });
        expect(await bridge.op({ op: "call", calls: [{ tool: read, arguments: member }, { tool: change, arguments: promote }] }, 1000))
          .toMatchObject({ results: [{ output: results.member.output }, { status: listed ? "ok" : "denied" }] });
      } else {
        await bridge.loop.runCalls([call(read, member), call(change, promote)], 1);
        expect(bridge.loop.results).toMatchObject([{ output: results.member.output }, { code: "not_permitted" }]);
      }
      expect(posts).toEqual(listed ? [read, change] : [read]);
      expect(bridge.actionSent).toBe(listed);
    } finally { await bridge.dispose(); }
  } finally { await server.close(); }
});

test("rights guidance follows executable tools and guest delivery stays closed", () => {
  const request = group(false, false);
  const readOnly = directToolRules(request);
  expect(readOnly.length).toBeGreaterThan(0);
  expect(directToolRules(group())).not.toBe(readOnly);
  expect(requestSchema.safeParse({ ...request, delivery: "guest", answer: { ...request.answer, progress: "none" } }).success).toBe(false);
  request.input.tools = [{ ...request.input.tools![0]!, audience: "owner" }];
  expect(directToolRules(request)).toBe("");
  request.input.tools = [{ name: change, mode: "handoff", summary: "" }];
  expect(directToolRules(request)).toBe("");
});

test("group rights forwards every scope, action and argument", async () => {
  const request = group();
  const posts: unknown[] = [];
  const server = await startTestRelay((_, raw) => {
    const body = raw as { tool: string; call_id: string; arguments: { scope?: string } };
    posts.push({ tool: body.tool, arguments: body.arguments });
    const scope = body.arguments.scope ?? "administrators";
    const data = scope === "administrators" ? { administrators: [] } : scope === "chat_defaults"
      ? { chat_defaults: { can_send_messages: true } }
      : { member: { user_id: target_user_id, name: "Bot", is_bot: true, username: null, status: "administrator",
        rights: ["can_pin_messages"], all_rights: { can_pin_messages: true }, custom_title: null, can_be_edited: false } };
    const result = body.tool === change ? results.completed : scope === "member" ? results.member
      : { ...results.member, output: JSON.stringify({ status: "ok", scope, ...data }) };
    return { body: { ...result, call_id: body.call_id, calls_remaining: 16 - posts.length } };
  });
  try {
    const loop = createToolLoop(clonePairing(server.origin), request, lease(), runtime);
    const reads = [{}, { scope: "administrators" }, member, { scope: "member", target_message_id }, { scope: "bot" }, { scope: "chat_defaults" }];
    const changes = [promote, { action: "demote", target_message_id }, { action: "set_title", target_user_id, custom_title: "Moderator", target_is_this_bot: true },
      { action: "restrict", target_user_id, permissions: { can_send_messages: false }, duration_minutes: 527040 },
      { action: "unrestrict", target_user_id }, { action: "set_chat_defaults", permissions: { can_send_photos: true } },
      { action: "trusted_access", enabled: false }];
    for (const [index, args] of changes.entries()) {
      const calls = reads[index] ? [call(read, reads[index])] : [];
      await loop.runCalls([...calls, call(change, args)], index + 1);
    }
    expect(posts).toEqual(changes.flatMap((args, index) => [
      ...(reads[index] ? [{ tool: read, arguments: reads[index] }] : []),
      { tool: change, arguments: args },
    ]));
    expect(loop.results.every(result => result.status === "ok")).toBe(true);
    const outputs = loop.results.filter(row => row.tool === read).map(row => JSON.parse(row.output));
    expect(outputs.map(row => row.scope)).toEqual(["administrators", "administrators", "member", "member", "bot", "chat_defaults"]);
    expect(outputs[4].member.all_rights).toEqual({ can_pin_messages: true });
    expect(outputs[5].chat_defaults).toEqual({ can_send_messages: true });
  } finally { await server.close(); }
});

const samples = { ...results, confirmation: { ...x1Results.confirmation_pending!, tool: change, audience: undefined } };
for (const [name, sample] of Object.entries(samples)) test(`group rights result and finality for ${name}`, async () => {
  const request = group();
  request.chat!.key = "rights_sample_" + name.padEnd(12, "_");
  const result = toolCallResultSchema.parse(sample);
  expect<unknown>(result).toEqual(sample);
  const posts: unknown[] = [];
  const server = await startTestRelay((_, raw) => {
    const body = raw as { tool: string; call_id: string };
    posts.push(body);
    return { body: { ...result, call_id: body.call_id, replayed: posts.length > 1 } };
  });
  try {
    const loop = createToolLoop(clonePairing(server.origin), request, lease(), runtime);
    const args = result.tool === read ? member : name === "admin" ? { action: "unrestrict", target_user_id } : promote;
    await loop.runCalls([call(result.tool, args)], 1);
    const final = ["unknown", "confirmation", "denied"].includes(name);
    expect(loop.callsLeft()).toBe(final ? 0 : 15);
    expect(loop.sawUnknown).toBe(name === "unknown");
    const prompt = toolRoundPrompt(request, 2, { results: loop.results, callsLeft: loop.callsLeft(), final, actionSent: loop.actionSent }, "", clock);
    const [row] = JSON.parse(prompt.split("<tool_results>\n")[1]!.split("\n</tool_results>")[0]!);
    expect(row).toMatchObject({ tool: result.tool, arguments: args, status: result.status, output: result.output });
    for (const field of ["reason_code", "reason_text", "code", "summary"] as const) expect(row[field]).toBe(result[field]);
    if (name === "denied") expect(row.refused_before_execution).toBe(true);
    if (name === "failed") expect(JSON.parse(row.output).missing_rights).toEqual(["can_restrict_members"]);
    const answer = actionOutcomeAnswer(request, loop.results);
    if (name === "unknown") {
      expect(row.execution_unknown).toBe(true);
      expect(answer?.text).toBe("The outcome of change_chat_rights remains unknown.");
      await loop.runCalls([call(change, promote), call(change, { ...promote, target_message_id })], 2);
    } else if (name === "confirmation") {
      expect(row.expires_in_s).toBe(600);
      expect(answer?.action).toBe("reply");
    } else expect(answer).toBeNull();
    expect(posts).toEqual(Array(name === "unknown" ? 1 + UNKNOWN_OUTCOME_READS : 1)
      .fill(callBody(request, { tool: result.tool, arguments: args })));
  } finally { await server.close(); }
});

for (const reason of [true, false]) test(`rights denial closes calls, proven refusal=${reason}`, async () => {
  const request = group();
  request.chat!.key = "rights_refusal_" + reason;
  const server = await startTestRelay((_, raw) => ({ body: { ...results.denied, call_id: (raw as { call_id: string }).call_id,
    reason_code: reason ? "owner_required" : undefined } }));
  const relay = clonePairing(server.origin);
  const bridge = openOwnerServiceTools(relay, relay.targets[0]!, request, [], lease(), runtime, () => true);
  try {
    await bridge.op({ op: "describe", names: [change] }, 1000);
    const reply = await bridge.op({ op: "call", calls: [{ tool: change, arguments: promote }] }, 1000);
    expect(reply).toMatchObject({ callsLeft: 0, results: [{ status: "denied", code: "not_permitted" }] });
    const row = (reply as { results: { note?: string; refused_before_execution?: boolean }[] }).results[0]!;
    expect(row.refused_before_execution).toBe(reason || undefined);
    expect(!!row.note).toBe(!reason);
  } finally { await bridge.dispose(); await server.close(); }
});

test("a fresh request must see current member rights before repeating an unresolved restriction", async () => {
  const restrict = { action: "restrict", target_user_id, duration_minutes: 60, permissions: { can_send_messages: false } };
  const writes: string[] = [];
  let readResult = results.failed;
  const server = await startTestRelay((_, raw) => {
    const body = raw as { call_id: string; tool: string };
    if (body.tool === read) return { body: { ...readResult, call_id: body.call_id } };
    writes.push(body.call_id);
    return { body: { ...(writes.length <= 1 + UNKNOWN_OUTCOME_READS ? results.unknown : results.completed), call_id: body.call_id } };
  });
  const relay = clonePairing(server.origin);
  const next = (id: string) => createToolLoop(relay, { ...group(), request_id: id, lease_id: "lease_" + id }, lease(), runtime);
  try {
    const child = Bun.spawn([process.execPath, import.meta.dir + "/actionOutcome.client.fixture.ts",
      server.origin, "rights_original", "next", change, JSON.stringify(restrict)], { stdout: "pipe", stderr: "inherit" });
    expect(await child.exited).toBe(0);
    expect(JSON.parse(await new Response(child.stdout).text())[0]).toMatchObject({ execution_unknown: true });
    expect(writes).toEqual(Array(1 + UNKNOWN_OUTCOME_READS).fill(writes[0]));
    const blocked = next("direct");
    await blocked.runCalls([call(change, restrict)], 1);
    expect(blocked.actionSent).toBe(false);
    expect(blocked.results[0]?.code).toBe("rights_read_required");
    await blocked.runCalls([call(read, member)], 2);
    await blocked.runCalls([call(change, restrict)], 3);
    expect(blocked.actionSent).toBe(false);
    readResult = results.member;
    const retry = next("later");
    await retry.runCalls([call(read, member), call(change, restrict)], 1);
    expect(retry.results[0]?.output).toBe(results.member.output);
    expect(retry.actionSent).toBe(false);
    expect(new Set(writes).size).toBe(1);
    await retry.runCalls([call(change, restrict)], 2);
    expect(retry.results.at(-1)?.status).toBe("ok");
    expect(new Set(writes).size).toBe(2);
    expect(writes).toHaveLength(2 + UNKNOWN_OUTCOME_READS);
  } finally { await server.close(); }
});

test("only a fresh, visible read of the unresolved target unlocks a later native call", async () => {
  const request = group();
  request.chat!.key = "rights_native_retry";
  request.input.conversation.push({ ...request.input.conversation[0]!, id: target_message_id,
    author: { key: target_user_id, self: false, name: "Member" } });
  let writes = 0;
  let sample: object = results.member;
  const server = await startTestRelay((_, raw) => {
    const body = raw as { tool: string; call_id: string };
    const result = body.tool === read ? sample : ++writes === 1 ? results.unknown : writes === 2 ? results.denied : results.completed;
    return { body: { ...result, call_id: body.call_id } };
  });
  const relay = clonePairing(server.origin);
  const first = createToolLoop(relay, request, lease(), runtime);
  const followup = (id: string) => ({ ...request, request_id: id, lease_id: "lease_" + id });
  try {
    await first.runCalls([call(change, { ...promote, target_user_id: null, target_message_id })], 1);
    expect(first.results[0]).toMatchObject({ execution_unknown: true, status: "outcome_unknown" });
    expect(first.results[0]).not.toHaveProperty("refused_before_execution");
    for (const [id, patch] of Object.entries({
      stale: { replayed: true }, partial: { truncated: true }, wrong: { output: results.member.output.replace(target_user_id, "u_" + "3".repeat(24)) },
    })) {
      sample = { ...results.member, ...patch };
      const loop = createToolLoop(relay, followup(id), lease(), runtime);
      await loop.runCalls([call(read, member)], 1);
      await loop.runCalls([call(change, promote)], 2);
      expect(loop.actionSent).toBe(false);
    }
    sample = results.member;
    const bridge = openOwnerServiceTools(relay, relay.targets[0]!, followup("native"), [], lease(), runtime, () => true);
    try {
      const write = () => bridge.op({ op: "call", calls: [{ tool: change, arguments: promote }] }, 1000);
      await bridge.op({ op: "describe", names: [change] }, 1000);
      expect(await write()).toMatchObject({ results: [{ code: "rights_read_required" }] });
      expect(await bridge.op({ op: "call", calls: [{ tool: read, arguments: member }] }, 1000))
        .toMatchObject({ results: [{ output: results.member.output }] });
      expect(writes).toBe(2);
      expect(await write()).toMatchObject({ results: [{ status: "ok" }] });
      expect(writes).toBe(3);
    } finally { await bridge.dispose(); }
  } finally { await server.close(); }
});

test("Cloud owner can disable trusted access using the advertised schemas", async () => {
  const request = group();
  request.input.request_text = "Disable trusted access.";
  const posts: unknown[] = [];
  const server = await startTestRelay((_, raw) => {
    posts.push(raw);
    return { body: { ...results.completed, call_id: (raw as { call_id: string }).call_id } };
  });
  const relay = clonePairing(server.origin);
  const target = { ...relay.targets[0]!, ownerTier: true, project: "fixture", cloudEnvironmentId: "repo-env" };
  const bridge = openOwnerServiceTools(relay, target, request, [], lease(), runtime, () => true);
  try {
    const round = toolRoundPrompt(request, 1, { results: [], callsLeft: 16, final: false }, "codex-cloud", clock);
    const { prompt } = prepareOwnerPrompt(request, ownerTierFor(target, request)!, 1, {
      structuredAnswer: true, requireToolTable: true, inlineOnly: true, seatProjects: [], clock,
      mandatory: round.slice(round.lastIndexOf("[Answer with one JSON object")),
    });
    const run = runCloudRelay({ prompt, schema: roundSchema(bridge.loop.tools), environmentId: cloudEnvironment(target, true)!,
      fullAccess: true, timeoutMs: 1000, local: async () => { throw Error("unexpected fallback"); },
      transport: async input => {
        const index = JSON.parse(input.prompt.split("<tools>\n")[1]!.split("\n</tools>")[0]!);
        expect(index).toEqual(tools);
        const action = index[0].parameters.properties.action.enum.find((value: string) => value === "trusted_access");
        return JSON.stringify({ action: "call", text: "", reply_to: null, calls: [call(index[0].name, { action, enabled: false })] });
      } });
    const decision = checkedRound((await run.done).answer, request);
    if (!decision || !("kind" in decision)) throw Error("missing Cloud call");
    await bridge.loop.runCalls(decision.calls, 1);
    expect(posts).toEqual([callBody(request, { tool: change, arguments: { action: "trusted_access", enabled: false } })]);
  } finally { await bridge.dispose(); await server.close(); }
});
