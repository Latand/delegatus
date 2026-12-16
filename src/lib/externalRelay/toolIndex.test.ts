import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { INVALID_REQUESTER_DETAIL, requestSchema, type ExternalRelayRequest, type ExternalRelayTool } from "./protocol";
import { ownerTierFor } from "./profile";
import { x1Dir } from "./toolLoop.fixture";
import { destinationRelay } from "./ownerDestination.fixture";
import { startTestRelay } from "./testRelay";
import { answerPrompt, conversationTurnPrompt, toolRoundPrompt } from "./prompt";
import type { RelayConversation } from "./conversations";
import { callableTools } from "./toolLoop";
import * as index from "./toolIndex";
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- hostile edits of raw wire JSON
type Raw = any;
const fixture = (name: string) => JSON.parse(fs.readFileSync(path.join(x1Dir, name + ".json"), "utf8"));

test("on-demand claims preserve spec and hydrate the service's two bounded describe pages", async () => {
  const request = requestSchema.parse(fixture("claimed_tools_on_demand_owner").request);
  expect(request.input.tools!.filter(tool => "spec" in tool)).toHaveLength(78);
  const bodies = fixture("lookup_bodies"), results = fixture("lookup_results");
  const posts: { describe: string[]; call_id: string }[] = [];
  const server = await startTestRelay((_req, body) => {
    const call = body as typeof posts[number]; posts.push(call);
    return { body: { ...results[posts.length === 1 ? "truncated" : "continuation"], call_id: call.call_id } };
  });
  const abort = new AbortController(); let acks = 0;
  try {
    const relay = { ...destinationRelay(), api_base: `${server.origin}/v1` };
    const hydrated = await index.hydrateToolIndex(relay, request, { signal: abort.signal, ack: async () => { acks++; return true; }, lose: () => abort.abort() }, {});
    expect(posts.map(call => call.describe)).toEqual([bodies.truncated.describe, bodies.continuation.describe]);
    expect(acks).toBe(2);
    expect(hydrated.request.input.tools!.filter(tool => tool.mode === "direct" && tool.parameters)).toHaveLength(78);
    expect(hydrated.request.input.tools!.every(tool => !("spec" in tool))).toBe(true);
    expect(new Set(hydrated.guidance.map(block => block.text)).size).toBe(hydrated.guidance.length);
    expect(index.describeToolIndex(hydrated.request, ["get_media"], hydrated.guidance).tools[0]!.parameters).toBeDefined();
  } finally { await server.close(); }
});


for (const scenario of ["missing", "not_permitted", "rate_limit", "malformed", "unavailable", "lease_lost", "no_progress", "revoked_ack"] as const)
  test(`on-demand hydration handles ${scenario} without widening the advertised set`, async () => {
    const request = requestSchema.parse(fixture("claimed_tools_on_demand_owner").request);
    const lookup = fixture("lookup_results");
    let posts = 0, lost = 0, acks = 0;
    const waits: number[] = [];
    const abort = new AbortController();
    const server = await startTestRelay((_req, body) => {
      posts++; const call = body as { call_id: string };
      if (scenario === "rate_limit") return { status: 429, body: { error: { code: "rate_limited" } } };
      if (scenario === "lease_lost") return { status: 409, body: { error: { code: "lease_lost" } } };
      if (scenario === "malformed") return { body: {} };
      const base = { ...lookup.describe, call_id: call.call_id };
      if (scenario === "not_permitted") return { body: { ...base, status: "denied", code: "not_permitted" } };
      if (scenario === "unavailable") return { body: { ...base, status: "denied", code: "unavailable", retry_after_s: 2 } };
      if (scenario === "no_progress") return { body: { ...base, tools: [], truncated: true } };
      return { body: { ...base, tools: [...base.tools, { ...base.tools[0], name: "not_advertised" }], truncated: false } };
    });
    try {
      const work = index.hydrateToolIndex({ ...destinationRelay(), api_base: `${server.origin}/v1` }, request,
        { signal: abort.signal, ack: async () => { acks++; if (scenario === "revoked_ack") abort.abort(); return true; }, lose: () => { lost++; abort.abort(); } },
        { sleep: async ms => { waits.push(ms); } });
      if (scenario === "lease_lost" || scenario === "revoked_ack") await expect(work).rejects.toBeDefined();
      else {
        const result = await work;
        if (scenario === "missing") {
          expect(result.request.input.tools!.filter(tool => tool.mode === "direct").map(tool => tool.name)).toEqual(["get_media"]);
          expect(result.request.input.tools!.some(tool => tool.name === "not_advertised")).toBe(false);
        } else expect(result.request).toEqual(request);
      }
      expect(posts).toBe(scenario === "revoked_ack" ? 0 : scenario === "unavailable" ? 3 : 1);
      expect(lost).toBe(scenario === "lease_lost" ? 1 : 0);
      expect(waits).toEqual(scenario === "unavailable" ? [2000, 2000] : []);
      expect(acks).toBe(posts || 1);
    } finally { await server.close(); }
  });

test("compact and describe respect audiences and truncate at whole tool boundaries", () => {
  const request = requestSchema.parse(fixture("claimed_tools_on_demand_owner").request);
  request.input.requester!.is_admin = false; request.input.requester!.is_owner = false;
  const compact = index.compactToolIndex(request);
  expect(compact.every(tool => !tool.audience)).toBe(true);
  expect(compact.every(tool => !("parameters" in tool) && !("spec" in tool))).toBe(true);
  request.input.tools = Array.from({ length: 16 }, (_, i) => ({ name: `tool_${i}`, summary: "Read", mode: "direct", effect: "read", parameters: { data: "x".repeat(8000) } }));
  const described = index.describeToolIndex(request, request.input.tools.map(tool => tool.name));
  expect(described.truncated).toBe(true);
  expect(described.tools.length).toBeGreaterThan(0);
  expect(described.tools.length).toBeLessThan(16);
  expect(Buffer.byteLength(JSON.stringify(described))).toBeLessThanOrEqual(65_536);
});

test("on-demand hydration keeps the claimed audience when lookup omits it", async () => {
  const request = requestSchema.parse(fixture("claimed_tools_on_demand_owner").request);
  const ownerClaim = request.input.tools!.find(tool => tool.audience === "owner" && tool.mode === "direct" && tool.spec && !tool.parameters)!;
  const resultFixture = fixture("lookup_results");
  const abort = new AbortController();
  const server = await startTestRelay((_req, body) => {
    const call = body as { call_id: string };
    const first = resultFixture.truncated.tools[0];
    return { body: { ...resultFixture.truncated, call_id: call.call_id,
      tools: [{ ...first, name: ownerClaim.name, audience: undefined }], truncated: false } };
  });
  try {
    const hydrated = await index.hydrateToolIndex({ ...destinationRelay(), api_base: `${server.origin}/v1` }, request,
      { signal: abort.signal, ack: async () => true, lose: () => abort.abort() }, {});
    expect(hydrated.request.input.tools!.find(tool => tool.name === ownerClaim.name)?.audience).toBe("owner");
    expect(index.describeToolIndex(hydrated.request, [ownerClaim.name]).tools).toHaveLength(1);
    hydrated.request.input.requester!.is_owner = false;
    expect(index.describeToolIndex(hydrated.request, [ownerClaim.name]).tools).toEqual([]);
  } finally { await server.close(); }
});

const directRead = (name: string, audience?: ExternalRelayTool["audience"]): ExternalRelayTool =>
  ({ name, summary: "Read a record", mode: "direct", effect: "read", parameters: { type: "object" }, audience });
const onDemand = (tool: ExternalRelayTool): ExternalRelayTool =>
  ({ ...tool, parameters: undefined, spec: "a".repeat(16) });

test("lookup guidance in initial and continued member prompts follows admitted direct tools", async () => {
  const request = requestSchema.parse(fixture("claimed_tools_on_demand_owner").request);
  Object.assign(request.input.requester!, { is_owner: false, is_admin: false });
  const publicRead = directRead("public_read");
  const privateRead = directRead("private_read");
  const redirectedRead = directRead("redirected_read");
  request.input.tools = [publicRead, privateRead, redirectedRead].map(onDemand);
  const publicText = "Public reader guidance.";
  const privateText = "Private reader guidance.";
  const handoffText = "Redirected reader guidance.";
  const lookup = fixture("lookup_results").truncated;
  const server = await startTestRelay((_req, body) => ({ body: { ...lookup, call_id: (body as { call_id: string }).call_id,
    truncated: false,
    tools: [publicRead, { ...privateRead, audience: "owner" }, { ...redirectedRead, mode: "handoff", parameters: undefined }],
    guidance: [
      { tools: [privateRead.name], text: privateText },
      { tools: [redirectedRead.name], text: handoffText },
      { tools: [publicRead.name, privateRead.name], text: publicText },
    ],
  } }));
  const abort = new AbortController();
  try {
    const hydrated = await index.hydrateToolIndex({ ...destinationRelay(), api_base: `${server.origin}/v1` }, request,
      { signal: abort.signal, ack: async () => true, lose: () => abort.abort() });
    const first = toolRoundPrompt(hydrated.request, 1, { results: [], callsLeft: 4, final: false });
    const record = { seen: [], staticDigest: null } as unknown as RelayConversation;
    const prior = conversationTurnPrompt(request, record, "[round]");
    const trigger = request.input.conversation.find(message => message.id === request.input.respond_to)!;
    const followup = { ...trigger, id: "member_followup", reply_to: trigger.id };
    const continued = conversationTurnPrompt({ ...hydrated.request, input: { ...hydrated.request.input,
      respond_to: followup.id, conversation: [...hydrated.request.input.conversation, followup] },
    }, { ...record, seen: prior.seen, staticDigest: prior.digest }, "[round]").prompt;
    for (const prompt of [first, continued]) {
      expect(prompt).toContain(publicText);
      expect(prompt).not.toContain(privateText);
      expect(prompt).not.toContain(handoffText);
    }
    expect(callableTools(hydrated.request).map(tool => tool.name)).toEqual([publicRead.name]);
    expect(index.describeToolIndex(hydrated.request, [publicRead.name, privateRead.name], hydrated.guidance)).toMatchObject({
      guidance: [{ tools: [publicRead.name], text: publicText }], missing: [privateRead.name],
    });
  } finally { await server.close(); }
});

for (const claimAudience of ["owner", "admin"] as const) for (const role of [claimAudience, "both"] as const)
  test(`hydration refuses conflicting ${claimAudience} claims for a ${role} requester`, async () => {
    const request = requestSchema.parse(fixture("claimed_tools_on_demand_owner").request);
    Object.assign(request.input.requester!, {
      is_owner: role === "owner" || role === "both",
      is_admin: role === "admin" || role === "both",
    });
    const claim = directRead("conflicting_read", claimAudience);
    const control = directRead("matching_read", claimAudience);
    request.input.tools = [claim, control].map(onDemand);
    const lookup = fixture("lookup_results").truncated;
    const server = await startTestRelay((_req, body) => {
      const call = body as { call_id: string; describe: string[] };
      expect(call.describe).toEqual([claim.name, control.name]);
      return { body: { ...lookup, call_id: call.call_id, truncated: false,
        tools: [{ ...claim, audience: claimAudience === "owner" ? "admin" : "owner" }, control], guidance: [] } };
    });
    const abort = new AbortController();
    try {
      const hydrated = await index.hydrateToolIndex({ ...destinationRelay(), api_base: `${server.origin}/v1` }, request,
        { signal: abort.signal, ack: async () => true, lose: () => abort.abort() });
      expect(index.compactToolIndex(hydrated.request).map(tool => tool.name)).toEqual([control.name]);
      expect(index.describeToolIndex(hydrated.request, [claim.name])).toMatchObject({ tools: [], missing: [claim.name] });
      expect(callableTools(hydrated.request)).toEqual([control]);
    } finally { await server.close(); }
  });

test("a later lookup failure cannot restore an inline descriptor with conflicting audiences", async () => {
  const request = requestSchema.parse(fixture("claimed_tools_on_demand_owner").request);
  Object.assign(request.input.requester!, { is_owner: true, is_admin: true });
  const claim = directRead("conflicting_inline_read", "owner");
  const control = directRead("public_inline_read");
  const pending = onDemand(directRead("paged_read"));
  request.input.tools = [claim, control, pending];
  request.input.tool_guidance = "Inline guidance for the advertised index.";
  const lookup = fixture("lookup_results").truncated;
  const reads: string[][] = [];
  const server = await startTestRelay((_req, body) => {
    const call = body as { call_id: string; describe: string[] };
    reads.push(call.describe);
    return reads.length === 1
      ? { body: { ...lookup, call_id: call.call_id, tools: [{ ...claim, audience: "admin" }], guidance: [] } }
      : { body: { ...lookup, call_id: call.call_id, status: "denied", code: "not_permitted", tools: [], guidance: [] } };
  });
  const abort = new AbortController();
  try {
    const hydrated = await index.hydrateToolIndex({ ...destinationRelay(), api_base: `${server.origin}/v1` }, request,
      { signal: abort.signal, ack: async () => true, lose: () => abort.abort() });
    expect(reads).toEqual([[claim.name, pending.name, control.name], [pending.name, control.name]]);
    expect(callableTools(hydrated.request)).toEqual([control]);
    expect(hydrated.request.input.tool_guidance).toBeNull();
  } finally { await server.close(); }
});

test("a trigger with a cleared owner flag cannot expose owner-only tools", async () => {
  const request = requestSchema.parse(fixture("claimed_tools_on_demand_owner").request);
  request.input.requester!.is_owner = false;
  request.input.tools = request.input.tools!.filter(tool => tool.audience === "owner");
  const names = request.input.tools.map(tool => tool.name);
  expect(names.length).toBeGreaterThan(0);
  expect(index.compactToolIndex(request)).toEqual([]);
  expect(index.describeToolIndex(request, names)).toMatchObject({ tools: [], missing: names });
  expect(callableTools(request)).toEqual([]);
  expect(answerPrompt(request)).not.toContain("<tools>\n");
  const result = await index.hydrateToolIndex(destinationRelay(), request, {
    signal: new AbortController().signal, ack: async () => { throw new Error("unexpected lookup"); },
    lose: () => { throw new Error("unexpected lease loss"); },
  });
  expect(result.guidance).toEqual([]);
});

// Forged or conflicting owner flags: the parser refuses the claim before any
// tool list exists, and every tool-list builder rechecks the same anchor.
const MEMBER = { key: "u_member_fixture", name: "Member", self: false };
const ownerAudience = (request: ExternalRelayRequest) => ({
  callable: callableTools(request).filter(tool => tool.audience === "owner").map(tool => tool.name),
  index: index.compactToolIndex(request).filter(tool => tool.audience === "owner").map(tool => tool.name),
  // Only owner-audience offers count: the guest claim also offers list_my_grids as an audience-free handoff.
  inPrompt: (request.input.tools ?? []).filter(tool => tool.audience === "owner").map(tool => tool.name)
    .filter(name => answerPrompt(request).includes(`"${name}"`)),
});
for (const [name, delivery, alter, outcome] of [
  ["normal owner", "ordinary", () => {}, "owner"],
  ["owner flag false with the owner author", "ordinary", (r: Raw) => { r.input.requester.is_owner = false; }, "member"],
  ["forged owner flag with a member-authored trigger", "ordinary", (r: Raw) => { r.input.conversation[0].author = MEMBER; }, "refused"],
  ["swapped trigger author", "ordinary", (r: Raw) => {
    r.input.conversation.push({ ...r.input.conversation[0], id: "m_member_trigger", author: MEMBER });
    r.input.respond_to = "m_member_trigger";
  }, "refused"],
  ["swapped requester key", "ordinary", (r: Raw) => { r.input.requester.key = MEMBER.key; }, "refused"],
  ["normal guest", "guest", () => {}, "guest"],
  ["guest forged owner flag with a member-authored trigger", "guest", (r: Raw) => { r.input.conversation[0].author = MEMBER; }, "refused"],
  // The key is opaque, so is_owner=false on the owner's own trigger is a non-owner
  // guest. Since #4363 (docs/design/relay.md, `requester` row) that guest is admitted
  // on the restricted path when it claims no admin capability, and still sees no owner tool.
  ["guest owner flag false with the owner author", "guest", (r: Raw) => { r.input.requester.is_owner = false; }, "guest"],
  ...(["is_admin", "can_restrict_members", "can_delete_messages", "is_anonymous_admin"] as const).map(flag =>
    [`guest owner flag false with ${flag}`, "guest", (r: Raw) => { r.input.requester.is_owner = false; r.input.requester[flag] = true; }, "refused"] as const),
] as const) test(`requester validation precedes tool exposure: ${name}`, () => {
  const raw = structuredClone(fixture(delivery === "guest" ? "claimed_guest_owner" : "claimed_tools_owner").request) as Raw;
  // The guest claim offers no owner-audience tool; add one so the guest rows prove it stays hidden.
  if (delivery === "guest") raw.input.tools.push({ name: "owner_private_handoff", summary: "Owner-only handoff", mode: "handoff", audience: "owner" });
  alter(raw);
  const parsed = requestSchema.safeParse(raw);
  if (outcome === "refused") {
    expect(parsed.success).toBe(false);
    expect(parsed.error!.issues.map(issue => issue.message)).toContain(INVALID_REQUESTER_DETAIL);
    return;
  }
  const request = parsed.data!;
  expect(ownerTierFor({ ownerTier: true }, request) !== null).toBe(outcome === "owner");
  const exposed = ownerAudience(request);
  const owned = ["get_clone_detail", "get_grid_status", "list_my_clones", "list_my_grids"];
  expect(exposed).toEqual(outcome === "owner" ? { callable: owned, index: owned, inPrompt: owned }
    : { callable: [], index: [], inPrompt: [] });
  if (outcome === "guest") {
    expect(callableTools(request)).toEqual([]);
    // The guest prompt does list audience-free handoffs, so the empty owner probe is meaningful.
    expect(answerPrompt(request)).toContain(`"list_my_grids"`);
    // The owner-only guest exception (project-seat handoff) stays with the owner flag.
    expect(ownerTierFor({ ownerTier: true }, request, { guestHandoff: true }) !== null).toBe(request.input.requester!.is_owner);
  }
});

test("a parsed owner claim whose trigger is later rewritten exposes no owner tool", () => {
  const request = requestSchema.parse(fixture("claimed_tools_owner").request);
  request.input.conversation[0]!.author = { ...MEMBER };
  expect(ownerTierFor({ ownerTier: true }, request)).toBeNull();
  expect(ownerAudience(request)).toEqual({ callable: [], index: [], inPrompt: [] });
  expect(callableTools(request).some(tool => tool.audience === "admin")).toBe(false);
});
