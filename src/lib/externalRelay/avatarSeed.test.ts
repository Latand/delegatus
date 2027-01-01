import { expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import fixture from "./fixtures/relay_v1/avatar_seed.json";
import { prepareInboundMedia } from "./mediaInput";
import { admittedSeedMedia } from "./mediaInputValidation";
import { requestSchema } from "./protocol";
import { createToolResultMedia } from "./toolResultMedia";
import { createToolLoop } from "./toolLoop";
import { toolRoundPrompt } from "./prompt";
import { openOwnerServiceTools } from "./ownerServiceTools";
import { destinationRelay, destinationTarget } from "./ownerDestination.fixture";
import { x1Results, x1Request } from "./toolLoop.fixture";
import { startTestRelay } from "./testRelay";
import type { PairedRelay } from "./store";

const ref = (index: number) => `media_${index.toString(16).padStart(32, "0")}`;
const photo = (index: number) => ({ ...fixture.examples.reference_only.avatar_result.media[0]!,
  ref: ref(index), kind: "photo" as const, availability: "ready" as const });
function request() {
  const input = x1Request("member");
  input.features = [...fixture.negotiated_features];
  return input;
}

test("avatar seed fixture retains the reviewed service bytes and negotiated feature pair", async () => {
  const bytes = await fs.readFile(path.join(import.meta.dir, "fixtures/relay_v1/avatar_seed.json"));
  expect(createHash("sha256").update(bytes).digest("hex")).toBe("def8750ba2ce52f604c4a3e519b01502736b2b15c6bdb4ed5cb9f58c4dd02ba7");
  expect(fixture.negotiated_features).toEqual(["requester_context", "relay_media_in"]);
});

test("seed admission accepts ten inbound, returned or mixed images and refuses eleven", () => {
  for (const inboundCount of [0, 4, 10]) {
    const input = request();
    input.input.conversation[0]!.media = Array.from({ length: inboundCount }, (_, index) => photo(index + 1));
    const returned = new Set(Array.from({ length: 10 }, (_, index) => ref(index + 1)));
    for (let count = 1; count <= 10; count++) {
      expect(admittedSeedMedia(input, { seed_media_refs: Array.from({ length: count }, (_, index) => ref(index + 1)) }, returned)).toBe(true);
    }
    expect(admittedSeedMedia(input, { seed_media_refs: Array.from({ length: 11 }, (_, index) => ref(index + 1)) }, new Set([...returned, ref(11)]))).toBe(false);
  }
});

test("seed admission preserves optional arguments, feature, type, readiness and uniqueness fences", () => {
  const input = request();
  input.input.conversation[0]!.media = [photo(1), { ...photo(2), availability: "missing" },
    { ...photo(3), kind: "document", mime_type: "text/plain" }];
  const returned = new Set([ref(4)]);
  expect(admittedSeedMedia(input, {})).toBe(true);
  for (const seed_media_refs of [[], null, ref(1), [123], ["../file"], [ref(5)], [ref(2)], [ref(3)], [ref(4), ref(4)]]) {
    expect(admittedSeedMedia(input, { seed_media_refs }, returned)).toBe(false);
  }
  for (const features of [[], ["relay_media_in"], ["requester_context"]]) {
    input.features = features;
    expect(admittedSeedMedia(input, { seed_media_refs: [ref(1)] }, returned)).toBe(false);
    expect(admittedSeedMedia(input, { seed_media_refs: [ref(4)] }, returned)).toBe(false);
    expect(admittedSeedMedia(input, {})).toBe(true);
  }
});

test("ten declared photos leave room for two avatar downloads and generate_image seeds", async () => {
  const input = request();
  const example = fixture.examples.edit_image;
  input.input.tools = [
    { name: "get_profile_photo", summary: "Read an avatar", mode: "direct", effect: "read", parameters: { type: "object" } },
    { name: "generate_image", summary: "Generate an image", mode: "direct", effect: "action", parameters: example.parameters },
  ];
  const png = await (await import("sharp")).default({ create: { width: 640, height: 640, channels: 3, background: "red" } }).png().toBuffer();
  const image = (index: number) => ({ ref: ref(index), kind: "photo" as const, availability: "ready" as const,
    mime_type: "image/png", byte_size: png.length, expires_at: "2026-10-19T12:10:00Z" });
  const album = Array.from({ length: 10 }, (_, i) => image(i + 1));
  input.input.conversation[0]!.media = [...album, image(11)];
  expect(requestSchema.safeParse(input).success).toBe(false);
  input.input.conversation[0]!.media = album;
  expect(requestSchema.safeParse(input).success).toBe(true);
  const avatars = [11, 12].map(index => ({ ...image(index), width: 640, height: 640 }));
  const downloads: string[] = [], actions: unknown[] = [];
  const server = await startTestRelay((req, body) => {
    if (req.url?.includes("/media/")) {
      downloads.push(req.url.split("/").at(-1)!);
      return { raw: png, headers: { "content-type": "image/png", "content-length": String(png.length) } };
    }
    const call = body as { call_id: string; tool: string; arguments: { index: number } };
    if (call.tool === "get_profile_photo") return { body: {
      call_id: call.call_id, tool: call.tool, status: "ok", effect: "read", truncated: false,
      replayed: false, delivered: false, calls_remaining: 14,
      output: JSON.stringify({ media: [avatars[call.arguments.index]] }),
    } };
    actions.push(body);
    return { body: { ...example.result, call_id: call.call_id } };
  });
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "relay-avatar-album-"));
  const relay = { api_base: `${server.origin}/v1`, credential: "fixture-credential" } as PairedRelay;
  const signal = new AbortController().signal;
  const now = () => Date.parse("2026-10-19T12:00:00Z");
  const options = { signal, now, deadlineAt: now() + 600_000, authorize: () => {} };
  let media: ReturnType<typeof createToolResultMedia> | undefined;
  try {
    const inbound = await prepareInboundMedia(relay, input, directory, options);
    media = createToolResultMedia(relay, input, directory, options, inbound);
    const loop = createToolLoop(relay, input, { signal, ack: async () => true, lose: () => {} }, { now, seedMediaRefs: media.seedRefs });
    await loop.runCalls(avatars.map((_, index) => ({ tool: "get_profile_photo", arguments: JSON.stringify({ index }), cursor: null })), 1);
    await media.collect(loop.results);
    const args = { prompt: "Combine both avatars", seed_media_refs: avatars.map(item => item.ref) };
    expect(downloads.slice(10)).toEqual(args.seed_media_refs);
    for (const avatar of avatars) expect(media.seedRefs.has(avatar.ref)).toBe(true);
    expect(admittedSeedMedia(input, args, media.seedRefs, now())).toBe(true);
    await loop.runCalls([{ tool: "generate_image", arguments: JSON.stringify(args), cursor: null }], 2);
    expect(actions).toEqual([expect.objectContaining({ tool: "generate_image", arguments: args })]);
  } finally { await media?.dispose(); await server.close(); await fs.rm(directory, { recursive: true, force: true }); }
});

for (const [name, example] of Object.entries(fixture.examples)) test(`service avatar seed example reaches the real loop: ${name}`, async () => {
  const input = request();
  input.input.tools = [
    { name: "get_profile_photo", summary: "Read the requested avatar", mode: "direct", effect: "read", parameters: { type: "object" } },
    { name: example.call.tool, summary: "Generate the requested image", mode: "direct", effect: "action", parameters: example.parameters },
  ];
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "relay-avatar-seed-"));
  const png = await (await import("sharp")).default({ create: { width: 2, height: 3, channels: 3, background: "red" } }).png().toBuffer();
  const posts: { tool: string; arguments: Record<string, unknown> }[] = [];
  const server = await startTestRelay((req, body) => {
    if (req.url?.includes("/media/")) return { raw: png, headers: { "content-type": "image/png", "content-length": String(png.length) } };
    const call = body as { call_id: string; tool: string; arguments: Record<string, unknown> };
    posts.push(call);
    if (call.tool === "get_profile_photo") return { body: {
      call_id: call.call_id, tool: call.tool, status: "ok", effect: "read", truncated: false,
      replayed: false, delivered: false, calls_remaining: 16 - posts.length,
      output: JSON.stringify({ ...example.avatar_result, media: [{ ...example.avatar_result.media[0],
        ref: call.arguments.ref, byte_size: png.length }] }),
    } };
    return { body: { ...example.result, call_id: call.call_id } };
  });
  const relay = { api_base: `${server.origin}/v1`, credential: "fixture-credential" } as PairedRelay;
  const signal = new AbortController().signal;
  const now = Date.parse("2026-10-19T12:00:00Z");
  const media = createToolResultMedia(relay, input, directory, { signal, now: () => now, deadlineAt: now + 600_000, authorize: () => {} });
  const loop = createToolLoop(relay, input, { signal, ack: async () => true, lose: () => {} }, { seedMediaRefs: media.seedRefs });
  try {
    // The service fixture records only the last read in its ten-avatar case.
    // Replay its earlier reads with deterministic refs; the unknown ref is never returned.
    const refs = name.includes("references") ? Array.from({ length: 10 }, (_, index) => ref(index + 1)) : [example.avatar_result.media[0]!.ref];
    for (let index = 0; index < refs.length; index += 4) {
      await loop.runCalls(refs.slice(index, index + 4).map(imageRef => ({
        tool: "get_profile_photo", arguments: JSON.stringify({ ref: imageRef }), cursor: null,
      })), index / 4 + 1);
      await media.collect(loop.results);
    }
    const target = name === "another_request"
      ? createToolLoop(relay, { ...input, request_id: "other_request" }, { signal, ack: async () => true, lose: () => {} }) : loop;
    await target.runCalls([{ tool: example.call.tool, arguments: JSON.stringify(example.call.arguments), cursor: null }], 4);
    const local = ["eleven_references_refused", "unknown_reference", "another_request"].includes(name);
    const actions = posts.filter(call => call.tool !== "get_profile_photo");
    expect(actions).toHaveLength(local ? 0 : 1);
    expect(target.results.at(-1)).toMatchObject(local
      ? { status: "denied", code: "invalid_arguments", output: expect.stringContaining("media_ref_unavailable_or_expired") }
      : { status: example.result.status, output: example.result.output,
        ...("code" in example.result ? { code: example.result.code } : {}) });
    if (!local) expect(actions[0]).toMatchObject({ tool: example.call.tool, arguments: example.call.arguments });
    if (!local) {
      const prompt = toolRoundPrompt(input, 5, { results: target.results, callsLeft: target.callsLeft(), final: true, actionSent: target.actionSent });
      const modelResults = JSON.parse(prompt.split("<tool_results>\n")[1]!.split("\n</tool_results>")[0]!);
      expect(modelResults.at(-1)).toMatchObject({ status: example.result.status, output: example.result.output,
        ...("code" in example.result ? { code: example.result.code } : {}) });
    }
  } finally { await media.dispose(); await server.close(); await fs.rm(directory, { recursive: true, force: true }); }
});

async function continued(options: {
  availability?: "too_large" | "unsupported_type"; expired?: boolean; corrupt?: boolean; document?: boolean;
  deny?: boolean; expireOnDownload?: boolean; expireBeforeSend?: "photo" | "request";
  stop?: "ack" | "lease" | "before download" | "adapter revocation" | "during download";
} = {}) {
  let input = request();
  input.features!.push("relay_history_media");
  input.input.tools = [{ name: "generate_image", summary: "Edit an image", mode: "direct", effect: "action",
    parameters: fixture.examples.edit_image.parameters }];
  const png = await (await import("sharp")).default({ create: { width: 3, height: 2, channels: 3, background: "blue" } }).png().toBuffer();
  let time = Date.parse("2026-10-19T12:00:00Z");
  const now = () => time;
  const image = (index: number) => ({ ref: ref(index), kind: "photo" as const, availability: "ready" as const, mime_type: "image/png", byte_size: png.length,
    expires_at: new Date(time + 60_000).toISOString() });
  const first = { ...input.input.conversation[0]!, id: "first", media: [
    { ...image(1), availability: options.availability ?? "ready" as const }, image(2),
  ] };
  const last = input.input.conversation[0]!;
  input.input.conversation = [first, { ...last, id: "middle" }, last];
  if (options.document) {
    input.features!.push("relay_media_any_document");
    last.reply_to = first.id;
    input.input.conversation[0]!.media = [{ ...image(1), kind: "document", mime_type: "Image/PNG" }];
    input = requestSchema.parse(input);
  }
  let allowed = true, mediaAllowed = true, adapterAllowed = true;
  const downloads: string[] = [], actions: unknown[] = [];
  const server = await startTestRelay((req, body) => {
    if (req.url?.includes("/media/")) {
      downloads.push(req.url.split("/").at(-1)!);
      expect(req.headers["delegatus-relay-lease"]).toBe(input.lease_id);
      if (options.expireOnDownload) time += 60_000;
      if (options.stop === "during download") mediaAllowed = false;
      return { raw: options.corrupt ? Buffer.alloc(png.length) : png, headers: { "content-type": "image/png", "content-length": String(png.length) } };
    }
    actions.push(body);
    return { body: { ...(options.deny ? x1Results.action_denied : x1Results.action_delivered), call_id: (body as { call_id: string }).call_id } };
  });
  const target = destinationTarget(input.target_id, true);
  const relay = { ...destinationRelay([target]), api_base: `${server.origin}/v1` };
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "relay-continued-"));
  const signal = new AbortController().signal;
  const settings = { signal, now, deadlineAt: time + (options.expireBeforeSend === "request" ? 30_000 : 600_000),
    authorize: () => { if (!allowed) throw new Error("revoked"); },
    authorizeInbound: () => { if (!mediaAllowed) throw new Error("revoked"); },
    timer: (ms: number) => {
      // The download timer starts after opening scratch and before resolving the destination.
      if (options.stop === "before download") mediaAllowed = false;
      if (options.stop === "adapter revocation") adapterAllowed = false;
      return AbortSignal.timeout(ms);
    } };
  const inbound = await prepareInboundMedia(relay, input, directory, { ...settings, seenMessageIds: new Set(["first", "middle"]) });
  const media = createToolResultMedia(relay, input, directory, settings, inbound);
  const adapter = openOwnerServiceTools(relay, target, input, [], { signal, lose: () => {},
    ack: async () => {
      if (options.stop === "ack") allowed = false;
      return options.stop !== "lease";
    },
    verificationBudget: async (_, deadlineAt) => {
      if (options.expireBeforeSend) time += options.expireBeforeSend === "request" ? 30_000 : 60_000;
      return { deadlineAt, allowed: true, reads: 0 };
    },
  }, { now }, async () => allowed && adapterAllowed, media);
  await adapter.op({ op: "describe", names: ["generate_image"] }, 1000);
  if (options.expired) time += 60_000;
  return { downloads, actions, media, inbound, input, now,
    avatar: () => media.collect([{ tool: "get_profile_photo", round: 1, status: "ok", truncated: false, output: JSON.stringify({ media: [image(3)] }) }]),
    call: (seed_media_refs: string[]) => adapter.op({ op: "call", calls: [{ tool: "generate_image", arguments: { seed_media_refs } }] }, 5000),
    close: async () => { await adapter.dispose(); await server.close(); await fs.rm(directory, { recursive: true, force: true }); } };
}

test("turn three downloads only the named turn-one photo and sends it with the current avatar", async () => {
  const f = await continued();
  try {
    expect(f.inbound.files).toEqual([]);
    await f.avatar();
    expect(f.downloads).toEqual([ref(3)]);
    const seeds = [ref(3), ref(1)];
    const reply = await f.call(seeds);
    expect(reply).toMatchObject({ actionSent: true, results: [{ status: "ok" }] });
    expect(f.actions).toEqual([expect.objectContaining({ tool: "generate_image", arguments: { seed_media_refs: seeds } })]);
    expect(f.downloads).toEqual(seeds);
    expect(f.media.attachment(ref(1)).snapshot).toBeDefined();
  } finally { await f.close(); }
});

for (const use of ["seed", "attachment"]) test(`a seen reply-to Image/PNG document supports ${use} use`, async () => {
  const f = await continued({ document: true });
  try {
    expect(f.downloads).toEqual([]);
    if (use === "seed") {
      expect(await f.call([ref(1)])).toMatchObject({ actionSent: true, results: [{ status: "ok" }] });
      expect(f.actions).toHaveLength(1);
    } else {
      await f.media.prepareAttachments([ref(1)], () => {}, () => true);
    }
    expect(f.media.attachment(ref(1))).toMatchObject({ mime_type: "image/png", kind: "document" });
    expect(f.downloads).toEqual([ref(1)]);
    expect(admittedSeedMedia(f.input, { seed_media_refs: [ref(1)] }, undefined, f.now())).toBe(true);
  } finally { await f.close(); }
});

test("a continued turn with no image tool leaves seen photos on the service", async () => {
  const f = await continued();
  try { expect(f.downloads).toEqual([]); expect(f.actions).toEqual([]); } finally { await f.close(); }
});

for (const [reason, options, downloads] of [
  ["media_ref_expired", { expired: true }, 0],
  ["too_large", { availability: "too_large" }, 0],
  ["unsupported_media_type", { availability: "unsupported_type" }, 0],
  ["unsupported_media_type", { corrupt: true }, 1],
  ["media_ref_expired", { expireOnDownload: true }, 1],
] as const) test(`continued photo reports ${reason} after ${downloads} downloads`, async () => {
  const f = await continued(options);
  try {
    const reply = await f.call([ref(1)]);
    expect(reply).toMatchObject({ actionSent: false, callsLeft: 16, results: [{ status: "denied", output: reason, refused_before_execution: true }] });
    expect(JSON.stringify(reply)).not.toContain("may hide");
    expect(f.actions).toEqual([]); expect(f.downloads).toHaveLength(downloads);
    expect(f.media.seedRefs.has(ref(1))).toBe(false);
  } finally { await f.close(); }
});

test("a foreign seed blocks the entire call locally and only a service denial carries the warning", async () => {
  const f = await continued({ deny: true });
  try {
    const local = await f.call([ref(1), ref(99)]);
    expect(f.downloads).toEqual([]); expect(f.actions).toEqual([]);
    expect(JSON.stringify(local)).not.toContain("may hide");
    expect(local).toMatchObject({ actionSent: false, results: [{ status: "denied", refused_before_execution: true }] });
    const denied = await f.call([ref(1)]);
    expect(denied).toMatchObject({ actionSent: true, results: [{ status: "denied", note: expect.stringContaining("may hide") }] });
    expect(f.actions).toHaveLength(1);
  } finally { await f.close(); }
});

for (const expiry of ["request", "photo"] as const)
  test(`${expiry} expiry after downloading stops the action before the service POST`, async () => {
    const f = await continued({ expireBeforeSend: expiry });
    try {
      const reply = await f.call([ref(1)]);
      expect(f.downloads).toEqual([ref(1)]); expect(f.actions).toEqual([]);
      expect(JSON.stringify(reply)).not.toContain("may hide");
      expect(reply).toMatchObject(expiry === "request"
        ? { status: "relay_tools_unavailable", actionSent: false, results: [] }
        : { actionSent: false, callsLeft: 16, results: [{ status: "denied", output: "media_ref_expired", refused_before_execution: true }] });
    } finally { await f.close(); }
  });

for (const stop of ["ack", "lease", "before download", "adapter revocation", "during download"] as const)
  test(`continued photo stops on authorization or lease loss at ${stop}`, async () => {
    const f = await continued({ stop });
    try {
      expect(await f.call([ref(1), ref(2)])).toMatchObject({ status: "relay_tools_unavailable", actionSent: false });
      expect(f.downloads).toEqual(stop === "during download" ? [ref(1)] : []);
      expect(f.actions).toEqual([]);
      expect(f.media.seedRefs.has(ref(1))).toBe(false);
    } finally { await f.close(); }
  });
