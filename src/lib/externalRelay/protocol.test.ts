import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { ownerIndex, ownerRequest, x1Claim, x1Request, x1Results } from "./toolLoop.fixture";
import { expect, spyOn, test } from "bun:test";
import { checkedAnswer, checkedRound, lookupResultSchema, toolCallResultSchema, descriptorSchema, requestSchema, targetSchema, targetsSchema, pairingStatusSchema, pairingConfirmedSchema } from "./protocol";
import type { ExternalRelayRequest, ExternalRelayTarget } from "./protocol";
import { contextRequest, sampleRequest, serviceClaims } from "./request.fixture";
import { MAX_INPUT_MEDIA_FILE_BYTES, MAX_REQUEST_MEDIA_REFS, validateMediaInput, type InputMedia, type MediaRequest } from "./mediaInputValidation";

test("paired service windows and late claims parse in requests and descriptors", () => {
  const liveness = { ...sampleRequest.liveness, claim_window_s: 120, stall_window_s: 4, ack_window_s: 600, poll_freshness_s: 1 };
  expect(requestSchema.safeParse({ ...sampleRequest, liveness }).success).toBe(true);
  expect(descriptorSchema.safeParse({ protocol: "delegatus-relay", versions: [1], name: "Test", description: "Test",
    api_base: "https://relay.example/v1", kinds: ["answer"], liveness,
    limits: { max_response_bytes: 1048576, max_wait_s: 25, max_answer_chars: 4000 } }).success).toBe(true);
  for (const field of ["claim_window_s", "ack_window_s", "poll_freshness_s", "stall_window_s"])
    expect(requestSchema.safeParse({ ...sampleRequest, liveness: { ...liveness, [field]: 0 } }).success).toBe(false);
});

test("request limits and additive fields", () => {
  expect(
    requestSchema.safeParse({ ...sampleRequest, x_future: 1 }).success,
  ).toBe(true);
  expect(
    requestSchema.safeParse({
      ...sampleRequest,
      answer: { max_chars: 32001, progress: "notes" },
    }).success,
  ).toBe(false);
  expect(
    requestSchema.safeParse({
      ...sampleRequest,
      input: {
        ...sampleRequest.input,
        documents: Array.from({ length: 21 }, () => ({
          title: "x",
          text: "y",
        })),
      },
    }).success,
  ).toBe(false);
});

test("sticker rows retain optional details within the service limits", () => {
  const row = sampleRequest.input.conversation[0];
  const sticker = { ...row, text: "", kind: "sticker", sticker_emoji: "⭐️", sticker_format: "tgs" } as const;
  const parse = (message: unknown) => requestSchema.safeParse({
    ...sampleRequest, input: { ...sampleRequest.input, conversation: [message] },
  });
  for (const sticker_format of ["webp", "tgs", "webm"] as const) {
    const message = { ...sticker, sticker_format };
    expect(parse(message).data?.input.conversation).toEqual([message]);
  }
  const described = { ...sticker, sticker_emoji: "😀".repeat(128), media_description: "😀".repeat(4000) };
  expect(parse(described).data?.input.conversation).toEqual([described]);
  for (const invalid of [{ sticker_emoji: "😀".repeat(129) }, { media_description: "😀".repeat(4001) }, { sticker_format: "gif" }])
    expect(parse({ ...sticker, ...invalid }).success).toBe(false);
  expect(parse(row).data?.input.conversation).toStrictEqual([row]);
  // A kind this install does not know is kept for the agent to read, never classified away.
  const future = parse({ ...row, kind: "future" });
  expect(future.success).toBe(true);
  expect(future.data?.input.conversation[0]?.kind).toBe("future");
});

test("a service event keeps kind service and its contract fields, one fixture per kind; anything else drops only the field", () => {
  const base = sampleRequest.input.conversation[0];
  const parse = (message: unknown) => requestSchema.safeParse({
    ...sampleRequest, input: { ...sampleRequest.input, conversation: [message, base] },
  });
  const actor = base.author.key;
  // The relay_service_messages contract: the visible sender is the author and the actor, the text a generated label.
  const fixtures = {
    gift: { label: "[Gift event]", raw_type: "gift" },
    unique_gift: { label: "[Unique gift event]", raw_type: "unique_gift" },
    award: { label: "[Giveaway winners]", raw_type: "giveaway_winners" },
    other: { label: "[Member joined]", raw_type: "new_chat_members" },
  } as const;
  for (const kind of Object.keys(fixtures) as Array<keyof typeof fixtures>) {
    const { label, raw_type } = fixtures[kind];
    const row = { ...base, id: `event-${kind}`, text: label, kind: "service", service: { kind, actor, raw_type } };
    const kept = parse(row);
    expect(kept.success).toBe(true);
    expect(kept.data?.input.conversation[0]).toStrictEqual(row);
  }
  // A completed giveaway is an award too.
  expect(parse({ ...base, id: "award-2", text: "[Giveaway completed]", kind: "service",
    service: { kind: "award", actor, raw_type: "giveaway_completed" } }).data?.input.conversation[0]?.service)
    .toEqual({ kind: "award", actor, raw_type: "giveaway_completed" });
  // A row without text keeps its row with empty text.
  const { text: _text, ...bare } = base;
  expect(parse({ ...bare, id: "bare", kind: "service", service: { kind: "gift", actor, raw_type: "gift" } }).data?.input.conversation[0])
    .toMatchObject({ id: "bare", text: "", kind: "service", service: { kind: "gift", actor, raw_type: "gift" } });
  // Outside the contract: dropped fields (the draft's recipient, title, stars), a raw_type of another kind,
  // an unknown kind, a missing field, or an actor who is not the visible sender. Only service goes; the row stays.
  for (const service of [
    { kind: "gift", actor, raw_type: "gift", recipient: "member-b-key", title: "Star", stars: 50 },
    { kind: "gift", actor, raw_type: "unique_gift" },
    { kind: "award", actor, raw_type: "gift" },
    { kind: "boost", actor, raw_type: "boost_added" },
    { kind: "other", actor },
    { kind: "other", actor: "another-member-key", raw_type: "pinned_message" },
    "gift", null,
  ]) {
    const parsed = parse({ ...base, id: "event", text: "[Gift event]", kind: "service", service });
    expect(parsed.success).toBe(true);
    expect(parsed.data?.input.conversation[0]).toEqual({ ...base, id: "event", text: "[Gift event]", kind: "service" });
    expect(parsed.data?.input.conversation[0]?.service).toBeUndefined();
  }
  // An overlong kind drops only the kind.
  const longKind = parse({ ...base, id: "event", kind: "k".repeat(65), service: { kind: "gift", actor, raw_type: "gift" } }).data?.input.conversation[0];
  expect(longKind?.kind).toBeUndefined();
  expect(longKind?.service).toEqual({ kind: "gift", actor, raw_type: "gift" });
});

test("reply metadata is optional and each malformed field is discarded independently", () => {
  const row = sampleRequest.input.conversation[0];
  const parse = (message: unknown) => requestSchema.parse({
    ...sampleRequest, input: { ...sampleRequest.input, conversation: [message] },
  }).input.conversation[0]!;
  const longest = "😀".repeat(12000);
  const quote = { text: longest, position: 0 };
  expect(parse({ ...row, quote, external_reply_context: longest })).toStrictEqual({ ...row, quote, external_reply_context: longest });
  const withoutPosition = { ...row, quote: { text: "Q" }, external_reply_context: "" };
  expect(parse(withoutPosition)).toStrictEqual(withoutPosition);
  const firstAboveSafeInteger = { ...row, quote: { text: "Q", position: 9007199254740992 } };
  expect(parse(firstAboveSafeInteger)).toStrictEqual(firstAboveSafeInteger);
  expect(parse(row)).toStrictEqual(row);

  for (const invalid of [null, "quote", {}, { text: 1 }, { text: "" }, { text: longest + "!" },
    { text: "Q", position: -1 }, { text: "Q", position: 0.5 }, { text: "Q", position: "0" }]) {
    const { quote: parsedQuote, ...message } = parse({ ...row, quote: invalid, external_reply_context: longest });
    expect(parsedQuote).toBeUndefined();
    expect(message).toStrictEqual({ ...row, external_reply_context: longest });
  }
  for (const invalid of [null, 1, {}, longest + "!"]) {
    const { external_reply_context, ...message } = parse({ ...row, quote, external_reply_context: invalid });
    expect(external_reply_context).toBeUndefined();
    expect(message).toStrictEqual({ ...row, quote });
  }
});

test("F4 descriptor features survive parsing and owner I10 schemas survive unchanged", () => {
  const descriptor = { protocol: "delegatus-relay", versions: [1], name: "Test", description: "Test",
    api_base: "https://relay.example/v1", kinds: ["answer"], liveness: sampleRequest.liveness,
    limits: { max_response_bytes: 1048576, max_wait_s: 25, max_answer_chars: 4000 },
    features: ["requester_context", "relay_tool_calls", "relay_tool_actions", "relay_owner_tools"] };
  expect(descriptorSchema.parse(descriptor).features).toEqual(descriptor.features);
  const parsed = requestSchema.parse(ownerRequest());
  expect(parsed.input.tools!.filter((tool) => tool.name.startsWith("owner_"))).toEqual(ownerIndex);
  expect(ownerIndex).toHaveLength(14);
  expect(ownerIndex.filter((tool) => tool.effect === "read")).toHaveLength(6);
  expect(ownerIndex.reduce((bytes, tool) => bytes + Buffer.byteLength(JSON.stringify(tool.parameters)), 0)).toBe(4903);
  expect(ownerIndex.find((tool) => tool.name === "owner_attach_grid_chats")!.parameters).toHaveProperty("$defs.AttachSettingsGridChatsRequest");
  expect(ownerIndex.some((tool) => tool.name === "owner_me")).toBe(false);
});

test("N1 preserves retained pre-amendment fixtures and captures byte for byte", () => {
  const pins = JSON.parse(fs.readFileSync(path.join(import.meta.dir, "fixtures/relay_v1/owner-tools-off-v3-hashes.json"), "utf8"));
  for (const [name, sha] of Object.entries(pins))
    expect(createHash("sha256").update(fs.readFileSync(path.resolve(name))).digest("hex")).toBe(String(sha));
});
test("answer checks", () => {
  const request = requestSchema.parse(sampleRequest);
  expect(
    checkedAnswer({ action: "reply", text: " ", reply_to: null }, request),
  ).toBeNull();
  expect(
    checkedAnswer(
      { action: "reply", text: "x".repeat(21), reply_to: null },
      request,
    ),
  ).toBeNull();
  expect(
    checkedAnswer(
      { action: "reply", text: "hello", reply_to: "foreign" },
      request,
    ),
  ).toEqual({ action: "reply", text: "hello", reply_to: null });
  expect(
    checkedAnswer(
      { action: "ignore", text: "discard", reply_to: "m1" },
      request,
    )?.text,
  ).toBe("");
});

test("requester_context fields are optional and additive", () => {
  const legacy = requestSchema.parse(sampleRequest);
  expect(legacy.input.requester).toBeUndefined();
  expect(legacy.input.tools).toBeUndefined();
  const parsed = requestSchema.parse(contextRequest);
  // Unknown fields inside the new objects are ignored.
  expect(parsed.input.requester).toEqual({
    key: "u1",
    is_admin: true,
    can_restrict_members: true,
    can_delete_messages: false,
    is_owner: false,
    is_anonymous_admin: false,
  });
  expect(parsed.input.tools?.[1]).toEqual({ name: "restrict_member", summary: "Mute a participant", mode: "handoff" });
  expect(parsed.input.short_term_memory).toBe("The meetup moved to Friday.");
  // null means absent, as for the other nullable inputs.
  expect(
    requestSchema.safeParse({ ...sampleRequest, input: { ...sampleRequest.input, requester: null, short_term_memory: null } }).success,
  ).toBe(true);
  const withInput = (input: Record<string, unknown>) =>
    requestSchema.safeParse({ ...sampleRequest, input: { ...sampleRequest.input, ...input } }).success;
  const tool = (name: string) => ({ name, summary: "s", mode: "handoff" });
  expect(withInput({ tools: Array.from({ length: 128 }, (_, i) => tool(`t${i}`)) })).toBe(true);
  expect(withInput({ tools: Array.from({ length: 129 }, (_, i) => tool(`t${i}`)) })).toBe(false);
  expect(withInput({ tools: [tool("x".repeat(65))] })).toBe(false);
  expect(withInput({ tools: [tool("same"), tool("same")] })).toBe(false);
  expect(withInput({ tools: [{ ...tool("t"), summary: "s".repeat(241) }] })).toBe(false);
  expect(withInput({ tools: [{ ...tool("t"), mode: "auto" }] })).toBe(false);
  expect(withInput({ short_term_memory: "m".repeat(16000) })).toBe(true);
  expect(withInput({ short_term_memory: "m".repeat(16001) })).toBe(false);
  expect(withInput({ requester: { ...contextRequest.input.requester, is_admin: "yes" } })).toBe(false);
  expect(withInput({ requester: { ...contextRequest.input.requester, key: "has space" } })).toBe(false);
});
test("handoff is an answer only when the request lists the service's tools", () => {
  const handoff = { action: "handoff", text: "I would mute them", reply_to: "m1" };
  expect(checkedAnswer(handoff, requestSchema.parse(sampleRequest))).toBeNull();
  expect(
    checkedAnswer(handoff, requestSchema.parse({ ...contextRequest, input: { ...contextRequest.input, tools: [] } })),
  ).toBeNull();
  // The model's text and reply target never travel with a hand-off.
  expect(checkedAnswer(handoff, requestSchema.parse(contextRequest))).toEqual({
    action: "handoff",
    text: "",
    reply_to: null,
  });
});
test("a request's chat key is kept when valid and dropped when malformed", () => {
  expect(requestSchema.parse({ ...sampleRequest, chat: { key: "ck_3Rw9TtYqL0pZx7VbN2mD4e" } }).chat).toEqual({ key: "ck_3Rw9TtYqL0pZx7VbN2mD4e" });
  const malformed = requestSchema.safeParse({ ...sampleRequest, chat: { key: "short" } });
  expect(malformed.success).toBe(true);
  expect(malformed.data?.chat).toBeUndefined();
  expect(requestSchema.parse(sampleRequest).chat).toBeUndefined();
});

test("the durable service-wire catalog covers every cross-check case", () => {
  expect(serviceClaims.map(({ name }) => name)).toEqual([
    "claimed_legacy_claim_without_feature.json",
    "claimed_rc_admin.json",
    "claimed_rc_anonymous_admin.json",
    "claimed_rc_byte_bound.json",
    "claimed_rc_emoji_memory_16000.json",
    "claimed_rc_emoji_transcript_12000.json",
    "claimed_rc_member.json",
    "claimed_rc_memory_16000.json",
    "claimed_rc_owner.json",
  ]);
});

for (const { name, body } of serviceClaims)
  test(`service-built wire fixture parses: ${name}`, () => {
    expect(requestSchema.parse(body.request)).toEqual(body.request);
  });

test("the requester requires a key and exactly five boolean flags", () => {
  const requester = requestSchema.parse(contextRequest).input.requester!;
  expect(Object.keys(requester).sort()).toEqual([
    "can_delete_messages", "can_restrict_members", "is_admin", "is_anonymous_admin", "is_owner", "key",
  ]);
  for (const field of Object.keys(requester)) {
    const missing = { ...requester } as Record<string, unknown>;
    delete missing[field];
    expect(requestSchema.safeParse({ ...contextRequest, input: { ...contextRequest.input, requester: missing } }).success).toBe(false);
    expect(requestSchema.safeParse({ ...contextRequest, input: { ...contextRequest.input, requester: { ...requester, [field]: 1 } } }).success).toBe(false);
  }
});

test("input string bounds count Unicode code points", () => {
  const passes = (input: Record<string, unknown>) => requestSchema.safeParse({
    ...sampleRequest, input: { ...sampleRequest.input, ...input },
  }).success;
  const message = (text: string) => [{ ...sampleRequest.input.conversation[0], text }];
  expect(passes({ conversation: message("😀".repeat(12000)) })).toBe(true);
  for (const [max, input] of [
    [16000, (text: string) => ({ conversation: message(text) })],
    [16000, (text: string) => ({ short_term_memory: text })],
    [16000, (text: string) => ({ owner_instructions: text })],
    [32000, (text: string) => ({ instructions: text })],
    [4000, (text: string) => ({ request_text: text })],
    [16000, (text: string) => ({ documents: [{ title: "Test", text }] })],
    [200, (title: string) => ({ documents: [{ title, text: "Test" }] })],
    [128, (name: string) => ({ conversation: [{ ...sampleRequest.input.conversation[0], author: { key: "u1", name, self: false } }] })],
    [64, (name: string) => ({ tools: [{ name, summary: "Test", mode: "handoff" }] })],
    [240, (summary: string) => ({ tools: [{ name: "test", summary, mode: "handoff" }] })],
  ] as const) {
    expect(passes(input("😀".repeat(max)))).toBe(true);
    expect(passes(input("😀".repeat(max + 1)))).toBe(false);
  }
});

test.each([
  `#proto-pr_${"a".repeat(32)}`,
  `\\#proto\\-pr\\_${"a".repeat(32)}`,
  "#proto-20fbd832",
])("a verified owner's addressed prototype reply with %s reaches the parser up to its 20000-character cap", ref => {
  const reply = (length: number) => `${ref} ${"🙂".repeat(length - ref.length - 1)}`;
  const words = reply(20_000);
  const input = { ...contextRequest.input, requester: { ...contextRequest.input.requester!, is_owner: true },
    conversation: [{ ...contextRequest.input.conversation[0]!, text: words }] };
  const passes = (change: Partial<ExternalRelayRequest["input"]> = {}) => requestSchema.safeParse({ ...contextRequest, input: { ...input, ...change } }).success;
  expect(passes({ conversation: [{ ...input.conversation[0]!, text: reply(16_001) }] })).toBe(true);
  expect(passes()).toBe(true);
  expect(passes({ conversation: [{ ...input.conversation[0]!, text: words + "я" }] })).toBe(false);
  expect(passes({ requester: { ...input.requester, is_owner: false } })).toBe(false);
  expect(passes({ requester: { ...input.requester, is_anonymous_admin: true } })).toBe(false);
  expect(passes({ respond_to: "another-message" })).toBe(false);
  expect(passes({ conversation: [{ ...input.conversation[0]!, author: { ...input.conversation[0]!.author, key: "other-owner" } }] })).toBe(false);
  expect(passes({ conversation: [{ ...input.conversation[0]!, author: { ...input.conversation[0]!.author, self: true } }] })).toBe(false);
  expect(passes({ conversation: [{ ...input.conversation[0]!, text: "я".repeat(20_000) }] })).toBe(false);
});

test("a descriptor allows a null or absent icon URL", () => {
  const descriptor = {
    protocol: "delegatus-relay", versions: [1], name: "Test", description: "Test",
    api_base: "https://relay.example/v1", kinds: ["answer"], liveness: sampleRequest.liveness,
    limits: { max_response_bytes: 1048576, max_wait_s: 25, max_answer_chars: 4000 },
  };
  for (const icon_url of [null, undefined, "https://relay.example/icon.png"])
    expect(descriptorSchema.safeParse({ ...descriptor, icon_url }).success).toBe(true);
});

test("X1 tool indexes keep their compact wire bytes and every result parses", () => {
  for (const role of ["member", "admin", "owner", "anonymous_admin", "admin_owner_member", "actions_admin"]) {
    const raw = x1Claim(role);
    const parsed = requestSchema.parse(raw);
    expect(JSON.stringify(parsed.input.tools)).toBe(JSON.stringify(raw.input.tools));
    expect(parsed.input.tool_guidance).toBe(raw.input.tool_guidance);
  }
  expect(Object.keys(x1Results)).toHaveLength(26);
  for (const value of Object.values(x1Results)) expect(toolCallResultSchema.safeParse(value).success).toBe(true);
  for (const change of [{ audience: "everyone" }, { status: "future" }, { calls_remaining: 17 }, { output: "😀".repeat(16001) }])
    expect(toolCallResultSchema.safeParse({ ...x1Results.ok, ...change }).success).toBe(false);
  const request = x1Request("member");
  const call = { action: "call", text: "", reply_to: null, calls: [{ tool: "search_docs", arguments: "{}", cursor: null }] };
  expect(checkedRound(call, request)).toMatchObject({ kind: "calls", calls: call.calls });
  expect(checkedAnswer(call, request)).toBeNull();
  expect(checkedRound({ action: "reply", text: "Done", reply_to: null, calls: [] }, request))
    .toEqual(checkedAnswer({ action: "reply", text: "Done", reply_to: null }, request));
});

test("only settled action errors normalize new service codes", () => {
  const error = x1Results.action_error!;
  expect(toolCallResultSchema.parse(error)).toEqual(error);
  expect(toolCallResultSchema.parse({ ...error, code: "invalid_arguments" }).code).toBe("invalid_arguments");
  for (const code of ["insufficient_balance", "future_error"]) {
    expect(toolCallResultSchema.safeParse({ ...error, code, effect: "read" }).success).toBe(false);
    expect(toolCallResultSchema.safeParse({ ...error, code, status: "ok" }).success).toBe(false);
    expect(lookupResultSchema.safeParse({ ...error, code }).success).toBe(false);
  }
});

test("all earlier fixtures and wire evidence retain their slice 2b hashes; X3 copies match the manifest", () => {
  const pins = JSON.parse(fs.readFileSync(path.join(import.meta.dir, "fixtures/relay_v1/switches-off-2b-hashes.json"), "utf8"));
  for (const [name, sha] of Object.entries(pins)) if (name.startsWith("src/") || name.startsWith("evidence/"))
    expect(createHash("sha256").update(fs.readFileSync(path.resolve(name))).digest("hex")).toBe(String(sha));
  const readme = fs.readFileSync(path.join(import.meta.dir, "fixtures/relay_v1/README.md"), "utf8");
  for (const row of readme.matchAll(/\| `([^`]+\.json)` \| (\d+) \| `([a-f0-9]{64})` \|/g)) {
    const bytes = fs.readFileSync(path.join(import.meta.dir, "fixtures/relay_v1", row[1]!));
    expect(bytes.length).toBe(Number(row[2])); expect(createHash("sha256").update(bytes).digest("hex")).toBe(row[3]);
  }
});


test("rich negotiation fields survive parsing without changing legacy requests", () => {
  const format = { version: "celestia-rich-v1", formats: { plain: 4000, rich_markdown: 32000 }, guide: "Use rich Markdown for tables and long answers.", markdown_subset: ["headings"], max_blocks: 500, max_depth: 16, max_table_columns: 20,
    buttons: { allowed: true, placement: "answer.buttons", kind: "url", max_rows: 2, max_per_row: 3, max_total: 6, item_schema: { type: "object" } }, forbidden: ["raw_html"] };
  const media = { max_items: 4, max_total_bytes: 67108864, kinds: ["photo", "document", "audio", "video"] };
  const raw = { ...sampleRequest, features: ["relay_rich_messages", "relay_media_out"], input: { ...sampleRequest.input, format }, answer: { ...sampleRequest.answer, attachments: media } };
  const parsed = requestSchema.parse(raw);
  expect(parsed).toHaveProperty("features", raw.features);
  expect(parsed.input).toHaveProperty("format", format);
  expect(parsed.answer).toHaveProperty("attachments", media);
  for (const bad of [null, [], { version: "other" }]) {
    const malformed = requestSchema.parse({ ...raw, features: bad === null ? null : {}, input: { ...raw.input, format: bad }, answer: { ...raw.answer, attachments: bad } });
    expect(malformed).toHaveProperty("features", undefined);
    expect(malformed.input).toHaveProperty("format", undefined);
    expect(malformed.answer).toHaveProperty("attachments", undefined);
  }
  expect(requestSchema.parse(sampleRequest) as unknown).toEqual(sampleRequest);
});
test("owner answer URL button labels and filenames use Unicode code point limits", async () => {
  const { relayAnswerSchema } = await import("./protocol");
  expect(relayAnswerSchema.safeParse({ buttons: [[{ text: "😀".repeat(64), url: "https://example.com/" }]] }).success).toBe(true);
  expect(relayAnswerSchema.safeParse({ buttons: [[{ text: "😀".repeat(65), url: "https://example.com/" }]] }).success).toBe(false);
  expect(relayAnswerSchema.safeParse({ attachments: [{ path: "/file", kind: "document", filename: "😀".repeat(124) + ".pdf" }] }).success).toBe(true);
  expect(relayAnswerSchema.safeParse({ attachments: [{ path: "/file", kind: "document", filename: "😀".repeat(125) + ".pdf" }] }).success).toBe(false);
});

test("target ownership survives list and pairing schemas; malformed ownership is refused", () => {
  const target = { target_id: "clone", name: "Clone", answered_by: "service", fallback: "service", answered_elsewhere: true } satisfies ExternalRelayTarget;
  const owner = { namespace: "test", id: "owner", display_name: "Owner", handle: null };
  expect(targetSchema.parse(target)).toEqual(target);
  expect(targetsSchema.parse({ targets: [target] }).targets).toEqual([target]);
  expect(pairingStatusSchema.parse({ status: "awaiting_install", owner, targets: [target] }).targets).toEqual([target]);
  expect(pairingConfirmedSchema.parse({ credential: "x".repeat(43), version: 1, owner, targets: [target] }).targets).toEqual([target]);
  for (const value of ["true", 1, null, {}]) expect(targetSchema.safeParse({ ...target, answered_elsewhere: value }).success).toBe(false);
  expect(targetSchema.parse({ ...target, answered_elsewhere: false }).answered_elsewhere).toBe(false);
  const { answered_elsewhere: _, ...legacy } = target;
  expect(targetSchema.parse(legacy).answered_elsewhere).toBeUndefined();
});

test("a reply link to a message outside the conversation, a quote and an external reply without a quote all parse intact", () => {
  const base = requestSchema.parse(contextRequest);
  const row = { ...base.input.conversation[0]!, id: "outside-reply", reply_to: "m_before_window" };
  const external = { ...row, id: "external-only", reply_to: null, external_reply_context: "A message from another chat" };
  const quoted = { ...row, id: "quoted-outside", quote: { text: "the quoted part", position: 3 }, external_reply_context: "Another chat" };
  const parsed = requestSchema.parse({ ...contextRequest, input: { ...contextRequest.input,
    conversation: [row, external, quoted, ...contextRequest.input.conversation] } });
  expect(parsed.input.conversation.slice(0, 3)).toStrictEqual([row, external, quoted]);
});

const HISTORY_DOCUMENT_FEATURES = ["requester_context", "relay_media_in", "relay_history_media", "relay_history_documents"];
const historyDocument = (ref: string, changes: Record<string, unknown> = {}) => ({ ref, kind: "document", availability: "ready",
  filename: `${ref}.pdf`, mime_type: "application/pdf", byte_size: 64, expires_at: "2099-01-01T00:00:00Z", ...changes });
/** A member trigger replying to a parent document, after one older history document. */
function historyDocumentClaim(features: string[] = HISTORY_DOCUMENT_FEATURES) {
  const raw = JSON.parse(fs.readFileSync(path.join(import.meta.dir, "fixtures/relay_v1/claimed_guest_owner.json"), "utf8")).request;
  delete raw.delivery;
  raw.request_id = "history_documents";
  raw.features = features;
  raw.input.tools = [];
  const template = raw.input.conversation[0];
  raw.input.conversation = ["history", "parent", "trigger"].map((name, index) => ({ ...template, id: `message_${name}`,
    sent_at: `2026-10-06T12:00:0${index}Z`, text: `Message ${name}`, reply_to: name === "trigger" ? "message_parent" : null,
    ...(name === "trigger" ? {} : { author: { key: "other", name: "Participant", self: false } }) }));
  raw.input.conversation[0].media = [historyDocument("history_pdf")];
  raw.input.conversation[1].media = [historyDocument("parent_pdf")];
  raw.input.respond_to = "message_trigger";
  raw.input.documents = [
    { title: "parent.pdf", text: "Parent text", message_id: "message_parent", media_ref: "parent_pdf", extraction: "complete" },
    { title: "history.pdf", text: "History text", message_id: "message_history", media_ref: "history_pdf", extraction: "complete" },
  ];
  return raw;
}
const historyDrop = (index: Record<string, number>) => ["External relay history media dropped", JSON.stringify({ request: "history_documents", ...index, count: 1 })];

test("negotiated history documents keep refused items and their extraction", () => {
  const log = spyOn(console, "info").mockImplementation(() => {});
  try {
    const raw = historyDocumentClaim();
    raw.input.conversation[0].media.push(
      historyDocument("history_large", { byte_size: 20 * 1024 * 1024 + 1 }),
      historyDocument("history_gif", { mime_type: "image/gif", filename: "animation.gif" }),
      historyDocument("history_svg", { mime_type: "image/svg+xml", filename: "drawing.svg" }));
    const before = structuredClone(raw);
    const parsed = requestSchema.parse(raw);
    expect(raw).toEqual(before);
    const media = parsed.input.conversation[0]!.media!;
    expect(media.map(item => [item.ref, item.availability])).toEqual([
      ["history_pdf", "ready"], ["history_large", "too_large"], ["history_gif", "unsupported_type"], ["history_svg", "unsupported_type"]]);
    expect(media[1]).not.toHaveProperty("byte_size");
    expect(parsed.input.documents).toEqual(raw.input.documents);
    // Anchors first, then history newest first, as for history photos.
    expect(validateMediaInput(parsed).map(item => item.ref)).toEqual(["parent_pdf", "history_pdf", "history_large", "history_gif", "history_svg"]);
    expect(requestSchema.parse(parsed)).toEqual(parsed);
    expect(log).not.toHaveBeenCalled();
  } finally { log.mockRestore(); }
});

test("a malformed history document and orphaned history extractions are dropped with index-only diagnostics", () => {
  const log = spyOn(console, "info").mockImplementation(() => {});
  try {
    const raw = historyDocumentClaim();
    raw.input.conversation[0].media.push(historyDocument("history_bad", { filename: "../escape.pdf" }));
    raw.input.documents.push(
      { title: "bad.pdf", text: "Bad", message_id: "message_history", media_ref: "history_bad", extraction: "complete" },
      { title: "gone.pdf", text: "Gone", message_id: "message_removed", media_ref: "history_pdf", extraction: "complete" });
    const parsed = requestSchema.parse(raw);
    expect(parsed.input.conversation[0]!.media!.map(item => item.ref)).toEqual(["history_pdf"]);
    expect(parsed.input.documents.map(document => document.title)).toEqual(["parent.pdf", "history.pdf"]);
    expect(log.mock.calls).toEqual([historyDrop({ entryIndex: 0 }), historyDrop({ documentIndex: 2 }), historyDrop({ documentIndex: 3 })]);
    log.mockClear();
    expect(requestSchema.parse(parsed)).toEqual(parsed);
    expect(log).not.toHaveBeenCalled();
    // Anchor items stay fail-closed with the feature negotiated.
    const foreignAnchor = historyDocumentClaim(); foreignAnchor.input.documents[0].media_ref = "history_pdf";
    expect(requestSchema.safeParse(foreignAnchor).success).toBe(false);
    const malformedAnchor = historyDocumentClaim(); malformedAnchor.input.conversation[1].media[0].filename = "../escape.pdf";
    expect(requestSchema.safeParse(malformedAnchor).success).toBe(false);
  } finally { log.mockRestore(); }
});

test("history documents are admitted only when the request negotiates them", () => {
  const log = spyOn(console, "info").mockImplementation(() => {});
  try {
    for (const features of [["requester_context", "relay_media_in", "relay_history_media"], ["requester_context", "relay_media_in", "relay_history_documents"]]) {
      // A history extraction without the feature refuses the claim, as before.
      const raw = historyDocumentClaim(features);
      expect(requestSchema.safeParse(raw).success).toBe(false);
      raw.input.documents = raw.input.documents.slice(0, 1);
      log.mockClear();
      const parsed = requestSchema.parse(raw);
      expect(parsed.input.conversation[0]).not.toHaveProperty("media");
      expect(parsed.input.conversation[1]!.media!.map(item => item.ref)).toEqual(["parent_pdf"]);
      expect(log.mock.calls).toEqual([historyDrop({ entryIndex: 0 })]);
    }
    // Guest delivery has history eligibility without relay_history_media.
    const guest = { ...historyDocumentClaim(["requester_context", "relay_media_in", "relay_history_documents"]), delivery: "guest" };
    const parsed = requestSchema.parse(guest);
    expect(parsed.input.conversation[0]!.media!.map(item => item.ref)).toEqual(["history_pdf"]);
    expect(parsed.input.documents).toHaveLength(2);
  } finally { log.mockRestore(); }
});

const GUEST_DOCUMENT_FEATURES = ["requester_context", "relay_media_in", "relay_history_documents"];
/** The claim above with its history message replaced by `messages` history
 * messages of `perMessage` documents each; only the parent extraction stays. */
function historyDocumentBatch(messages: number, perMessage: number, features = GUEST_DOCUMENT_FEATURES, changes: Record<string, unknown> = {}) {
  const raw = historyDocumentClaim(features);
  const template = raw.input.conversation[0];
  raw.input.conversation = [...Array.from({ length: messages }, (_, message) => ({ ...template, id: `message_batch_${message}`,
    sent_at: `2026-10-06T11:00:0${message}Z`, media: Array.from({ length: perMessage }, (_, item) => historyDocument(`batch_${message}_${item}`, changes)) })),
  ...raw.input.conversation.slice(1)];
  raw.input.documents = raw.input.documents.slice(0, 1);
  return raw;
}
/** A bare media request for the final validator: history messages, then the trigger. */
const limitRequest = (features: string[], messages: Record<string, unknown>[][], delivery?: "guest"): MediaRequest => ({
  request_id: "limits", lease_id: "lease", features, ...(delivery ? { delivery } : {}), input: { respond_to: "message_trigger", documents: [],
    conversation: [...messages.map((media, index) => ({ id: `message_${index}`, reply_to: null, sent_at: `2026-10-06T11:00:0${index}Z`,
      media: media as InputMedia[] })), { id: "message_trigger", reply_to: null }] } });
const refusal = (request: MediaRequest) => { try { validateMediaInput(request); return null; } catch (error) { return { ...(error as object) }; } };
const documents = (prefix: string, count: number, changes: Record<string, unknown> = {}) =>
  Array.from({ length: count }, (_, item) => historyDocument(`${prefix}_${item}`, changes));

test("history documents count ten per message, not ten per request", () => {
  const batch = (message: number) => Array.from({ length: 4 }, (_, item) => `batch_${message}_${item}`);
  const expected = ["parent_pdf", ...batch(2), ...batch(1), ...batch(0)];
  // Three history messages with four documents each: twelve history refs, all admitted.
  const guest = requestSchema.parse({ ...historyDocumentBatch(3, 4), delivery: "guest" });
  expect(validateMediaInput(guest).map(item => item.ref)).toEqual(expected);
  expect(validateMediaInput(guest).every(item => item.availability === "ready")).toBe(true);
  // Owner and group requests admit them the same way with relay_history_media.
  const member = requestSchema.parse(historyDocumentBatch(3, 4, HISTORY_DOCUMENT_FEATURES));
  expect(validateMediaInput(member).map(item => item.ref)).toEqual(expected);
  // The request-wide bound: 40 unique refs pass, 41 refuse with 413.
  const full = historyDocumentBatch(4, 10, HISTORY_DOCUMENT_FEATURES);
  full.input.conversation[0].media.pop();
  expect(validateMediaInput(requestSchema.parse(full))).toHaveLength(MAX_REQUEST_MEDIA_REFS);
  expect(requestSchema.safeParse(historyDocumentBatch(4, 10, HISTORY_DOCUMENT_FEATURES)).success).toBe(false);
  expect(refusal(limitRequest(GUEST_DOCUMENT_FEATURES, [documents("a", 10), documents("b", 10), documents("c", 10), documents("d", 10), documents("e", 1)], "guest")))
    .toMatchObject({ code: "too_large", status: 413 });
  // A ref repeated on several messages counts once against the request bound.
  expect(refusal(limitRequest(GUEST_DOCUMENT_FEATURES, [documents("a", 10), documents("b", 10), documents("c", 10), documents("d", 10), documents("a", 1)], "guest"))).toBeNull();
});

test("one message over ten refs, or a request over its byte total, still refuses with 413", () => {
  for (const delivery of ["guest", undefined] as const) {
    const features = delivery ? GUEST_DOCUMENT_FEATURES : HISTORY_DOCUMENT_FEATURES;
    expect(refusal(limitRequest(features, [documents("a", 11)], delivery))).toMatchObject({ code: "too_large", status: 413 });
    expect(refusal(limitRequest(features, [documents("a", 10)], delivery))).toBeNull();
    // Twelve files at the per-file maximum exceed the 200 MiB request total.
    const heavy = { byte_size: MAX_INPUT_MEDIA_FILE_BYTES };
    expect(refusal(limitRequest(features, [documents("a", 4, heavy), documents("b", 4, heavy), documents("c", 4, heavy)], delivery)))
      .toMatchObject({ code: "too_large", status: 413 });
    expect(refusal(limitRequest(features, [documents("a", 4, heavy), documents("b", 4, heavy), documents("c", 2, heavy)], delivery))).toBeNull();
  }
  // The claim schema refuses eleven descriptors on one history message.
  expect(requestSchema.safeParse({ ...historyDocumentBatch(1, 11), delivery: "guest" }).success).toBe(false);
});

for (const delivery of ["guest", undefined] as const) for (const mixed of [false, true])
test(`${delivery ?? "member"}: video negotiation preserves the ordinary subtotal (mixed=${mixed})`, () => {
  const features = [...(delivery ? GUEST_DOCUMENT_FEATURES : HISTORY_DOCUMENT_FEATURES), "relay_media_video", "relay_media_large"];
  const raw = historyDocumentBatch(2, 5, features, { byte_size: MAX_INPUT_MEDIA_FILE_BYTES });
  if (delivery) raw.delivery = delivery;
  const [history, , parent] = raw.input.conversation;
  history.media[0].byte_size -= parent.media[0].byte_size;
  if (mixed) history.media.push(historyDocument("video", { kind: "video", mime_type: "video/mp4",
    filename: "video.mp4", byte_size: MAX_INPUT_MEDIA_FILE_BYTES + 1 }));
  expect(validateMediaInput(requestSchema.parse(raw))).toHaveLength(mixed ? 12 : 11);
  history.media[0].byte_size++;
  expect(refusal(raw)).toMatchObject({ code: "too_large", status: 413 });
  expect(requestSchema.safeParse(raw).success).toBe(false);
});

test("without relay_history_documents the request keeps one count of ten", () => {
  const photos = (prefix: string, count: number) => Array.from({ length: count }, (_, item) => ({ ...historyDocument(`${prefix}_${item}`),
    kind: "photo", mime_type: "image/png", filename: undefined }));
  const cases: [string[], "guest" | undefined][] = [[["requester_context", "relay_media_in", "relay_history_media"], undefined],
    [["requester_context", "relay_media_in"], "guest"],
    // Non-guest without relay_history_media: the feature alone enables nothing.
    [["requester_context", "relay_media_in", "relay_history_documents"], undefined]];
  for (const [features, delivery] of cases) {
    const request = (messages: Record<string, unknown>[][]) => limitRequest(features, messages, delivery);
    if (delivery || features.includes("relay_history_media")) {
      expect(refusal(request([photos("a", 6), photos("b", 6)]))).toMatchObject({ code: "too_large", status: 413 });
      expect(refusal(request([photos("a", 5), photos("b", 5)]))).toBeNull();
    } else {
      // History media is not admitted at all, so a history photo is malformed as before.
      expect(refusal(request([photos("a", 1)]))).toMatchObject({ code: "malformed", status: 400 });
    }
  }
  // Anchors alone keep the same count: eleven on the trigger and its parent refuse.
  const anchors: MediaRequest = { ...limitRequest(["requester_context", "relay_media_in"], []), input: { respond_to: "message_trigger", documents: [],
    conversation: [{ id: "message_parent", reply_to: null, media: documents("p", 6) as InputMedia[] },
      { id: "message_trigger", reply_to: "message_parent", media: documents("t", 5) as InputMedia[] }] } };
  expect(refusal(anchors)).toMatchObject({ code: "too_large", status: 413 });
  anchors.input.conversation[1]!.media!.pop();
  expect(refusal(anchors)).toBeNull();
});
