import { expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { createToolResultMedia } from "./toolResultMedia";
import { prepareInboundMedia } from "./mediaInput";
import { toolCallResultSchema } from "./protocol";
import { startTestRelay } from "./testRelay";
import { admittedSeedMedia, MAX_INPUT_MEDIA_FILE_BYTES, MAX_INPUT_MEDIA_TOTAL_BYTES, type MediaRequest } from "./mediaInputValidation";
import type { ToolProjection } from "./toolLoop";

const now = Date.parse("2026-10-19T12:00:00Z");
const fixturePath = path.join(import.meta.dir, "fixtures/relay_v1/tool_result_images.json");
const photo = (ref = "media_00000000000000000000000000000001", size = 77) => ({ ref, kind: "photo" as const, availability: "ready" as const,
  mime_type: "image/png", byte_size: size, filename: "photo.png", expires_at: "2026-10-19T12:10:00Z" });
const projection = (media: unknown[]): ToolProjection => ({ round: 1, tool: "get_profile_photo", status: "ok", truncated: false, output: JSON.stringify({ media }) });
const request = (): MediaRequest => ({ request_id: "request_test", lease_id: "lease_test_000000000000", features: ["requester_context", "relay_media_in"],
  input: { respond_to: "trigger", conversation: [{ id: "trigger", reply_to: null }], documents: [] } });

test("service result images retain their exact wire fixture and decode both locations", async () => {
  const bytes = await fs.readFile(fixturePath);
  expect(bytes.length).toBe(2015);
  expect(createHash("sha256").update(bytes).digest("hex")).toBe("176fdbef0f50b83973a21f998692d7f6df31d1df7da63011309bb5d27a2bd3a6");
  const samples = JSON.parse(bytes.toString());
  for (const sample of Object.values(samples)) expect(toolCallResultSchema.safeParse(sample).success).toBe(true);
  expect(JSON.parse(samples.get_profile_photo.output).media[0]).toMatchObject(photo("media_00000000000000000000000000000001"));
  expect(JSON.parse(samples.get_media.output).selected_frames.map((frame: { file: unknown }) => frame.file)).toHaveLength(3);
});

async function harness(input = request(), response?: Parameters<typeof startTestRelay>[0], authorize = () => {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "relay-tool-images-"));
  const png = await (await import("sharp")).default({ create: { width: 2, height: 3, channels: 3, background: "red" } }).png().toBuffer();
  const downloads: string[] = [];
  const server = await startTestRelay((req, body) => {
    downloads.push(req.url!);
    expect(req.headers["delegatus-relay-lease"]).toBe(input.lease_id);
    return response ? response(req, body) : { raw: png, headers: { "content-type": "image/png", "content-length": String(png.length) } };
  });
  const abort = new AbortController();
  let time = now;
  const media = createToolResultMedia({ api_base: `${server.origin}/v1`, credential: "fixture-credential" }, input, directory,
    { signal: abort.signal, deadlineAt: now + 600_000, now: () => time, authorize });
  return { media, downloads, png, abort, directory,
    advance: (ms: number) => { time += ms; },
    close: async () => { await media.dispose(); await server.close(); await fs.rm(directory, { recursive: true, force: true }); } };
}

test("get_media explains how to request frames when transcription returns only a video document", async () => {
  const f = await harness();
  try {
    const document = { ...photo(), kind: "document", filename: "clip.mp4", mime_type: "video/mp4" };
    const output = { action_taken: "document_retrieved", media: [document] };
    const args = { frame_percentages: [0.5], transcribe: true };
    const result: ToolProjection = { round: 1, tool: "get_media", arguments: args, status: "ok",
      truncated: false, output: JSON.stringify(output) };
    const withMime = (mime_type: string): ToolProjection => ({ ...result,
      output: JSON.stringify({ ...output, media: [{ ...document, mime_type }] }) });
    const paddedVideo = withMime(" video/mp4");
    const missingSubtype = withMime("video/");
    const emptyFrames = { ...result, output: JSON.stringify({ ...output, selected_frames: [] }) };
    const withoutTranscribe = { ...result, arguments: { frame_percentages: [0.5] } };
    const otherTool = { ...result, tool: "get_profile_photo" };
    const imageDocument = { ...result, output: JSON.stringify({ media: [{ ...photo(), kind: "document" }] }) };
    const withFrames = { ...result, output: JSON.stringify({ ...output,
      selected_frames: [{ requested_percentage: 0.5, file: photo("frame", f.png.length) }] }) };

    await f.media.collect([result, paddedVideo, missingSubtype, emptyFrames, withoutTranscribe, otherTool, imageDocument]);
    expect(result.media_notes).toEqual(["Only the file was returned. To request frames, call get_media again with frame_percentages and without transcribe."]);
    expect(paddedVideo.media_notes).toEqual(result.media_notes);
    expect(emptyFrames.media_notes).toEqual(result.media_notes);
    for (const other of [withoutTranscribe, otherTool, imageDocument, missingSubtype])
      expect(other.media_notes).toEqual(["Image unavailable: unsupported_media_type."]);
    expect(f.downloads).toEqual([]);

    await f.media.collect([withFrames]);
    expect(withFrames.media_notes).toEqual(["Image unavailable: unsupported_media_type.", "Image attached."]);
  } finally { await f.close(); }
});

test("downloads once in this request, reuses results, and removes owned files", async () => {
  const f = await harness();
  try {
    const item = photo("media_00000000000000000000000000000001", f.png.length), first = projection([item]), repeat = projection([item]);
    await f.media.collect([first, repeat]);
    await f.media.collect([first, repeat]);
    expect(f.downloads).toEqual(["/v1/requests/request_test/media/media_00000000000000000000000000000001"]);
    expect(f.media.files).toHaveLength(1);
    expect(admittedSeedMedia(request(), { seed_media_refs: [item.ref] }, f.media.seedRefs)).toBe(true);
    expect(admittedSeedMedia(request(), { seed_media_refs: [item.ref] })).toBe(false);
    expect(await fs.readFile(f.media.files[0]!.path)).toEqual(f.png);
    expect(repeat.media_notes).toEqual(first.media_notes);
    await f.media.dispose();
    expect(await fs.readdir(f.directory)).toEqual([]);
  } finally { await f.close(); }
});

for (const [change, reason] of [
  [{ ref: undefined }, "missing media ref"], [{ availability: "protected", ref: undefined }, "protected"],
  [{ availability: "missing", ref: undefined }, "missing"], [{ availability: "too_large", ref: undefined }, "too_large"],
  [{ availability: "unsupported_type", ref: undefined }, "unsupported_type"],
  [{ byte_size: MAX_INPUT_MEDIA_FILE_BYTES + 1 }, "too_large"], [{ mime_type: "image/svg+xml" }, "unsupported_media_type"],
  [{ expires_at: "2026-10-19T11:59:59Z" }, "media_unavailable"], [{ ref: "https://example.invalid/photo" }, "malformed"],
  [{ filename: "../photo.png" }, "malformed"], [{ byte_size: 0 }, "malformed"],
] as const) test(`tool image refusal preserves text and explains ${JSON.stringify(change)}`, async () => {
  const f = await harness();
  try {
    const result = projection([{ ...photo(), ...change }]), original = result.output;
    await f.media.collect([result]);
    expect(result.output).toBe(original);
    expect(result.media_notes!.join(" ")).toContain(reason);
    expect(f.media.files).toEqual([]); expect(f.downloads).toEqual([]);
    expect(admittedSeedMedia(request(), { seed_media_refs: ["media_00000000000000000000000000000001"] }, f.media.seedRefs)).toBe(false);
  } finally { await f.close(); }
});

test.each(["not_found", "protected", "too_large", "unsupported_media_type"])("download refusal %s stays visible and is not retried", async reason => {
  const f = await harness(request(), () => ({ status: reason === "not_found" ? 404 : 422, body: { error: { code: reason } } }));
  try {
    const first = projection([photo()]), second = projection([photo()]);
    await f.media.collect([first, second]);
    expect(first.media_notes!.join(" ")).toContain(reason);
    expect(second.media_notes).toEqual(first.media_notes);
    expect(f.downloads).toHaveLength(1); expect(f.media.files).toEqual([]);
    expect(admittedSeedMedia(request(), { seed_media_refs: ["media_00000000000000000000000000000001"] }, f.media.seedRefs)).toBe(false);
  } finally { await f.close(); }
});

for (const reason of ["too_large", "unsupported_media_type", "media_unavailable"])
  test(`repeated attachment resolution after a late ${reason} refusal`, async () => {
    const input = request(), item = photo();
    input.input.conversation[0]!.media = [item];
    const f = await harness(input, () => reason === "media_unavailable"
      ? { status: 422, body: { error: { code: reason } } }
      : { raw: Buffer.alloc(item.byte_size), headers: { "content-type": "image/png",
        "content-length": String(reason === "too_large" ? MAX_INPUT_MEDIA_FILE_BYTES + 1 : item.byte_size) } });
    try {
      for (let revision = 0; revision < 2; revision++)
        await expect(f.media.prepareAttachments([item.ref], () => {}, () => true)).rejects.toMatchObject({ code: reason });
      expect(f.downloads).toHaveLength(reason === "media_unavailable" ? 2 : 1);
      if (reason !== "media_unavailable") expect(f.media.seedRefusal(item.ref)).toBe(reason);
    } finally { await f.close(); }
  });

test("inbound and attempted tool downloads share the byte limit", async () => {
  const input = request();
  input.input.conversation[0]!.media = Array.from({ length: 10 }, (_, i) =>
    photo(`inbound_${i}`, MAX_INPUT_MEDIA_TOTAL_BYTES / 10 - 1));
  const f = await harness(input, () => ({ status: 404, body: { error: { code: "not_found" } } }));
  try {
    const first = projection([photo("fits", 10)]), next = projection([photo("overflow", 1)]);
    await f.media.collect([first]);
    await f.media.collect([next]);
    expect(first.media_notes).toEqual(["Image unavailable: not_found."]);
    expect(next.media_notes).toEqual(["Image unavailable: too_large."]);
    expect(f.downloads).toHaveLength(1);
  } finally { await f.close(); }
});

test("refusals without refs and repeated refs leave room for ten distinct tool images", async () => {
  const f = await harness();
  try {
    const refused = projection([
      { kind: "photo", availability: "missing", reason: "request_image_limit" },
      { kind: "photo", availability: "too_large" },
      { kind: "photo", availability: "missing" },
      { kind: "photo", availability: "missing", reason: "unknown" },
    ]);
    await f.media.collect([refused]);
    expect(refused.media_notes).toEqual([
      expect.stringContaining("request_image_limit"), "Image unavailable: too_large.",
      "Image unavailable: missing.", "Image unavailable: missing.",
    ]);
    expect(f.downloads).toEqual([]);
    const items = Array.from({ length: 10 }, (_, i) => photo(`returned_${i}`, f.png.length));
    await f.media.collect([projection([items[0]]), projection(items)]);
    const repeat = projection([items[0]]), next = projection([photo("eleventh", f.png.length)]);
    await f.media.collect([repeat, next]);
    expect(repeat.media_notes).toEqual(["Image attached."]);
    expect(f.downloads).toHaveLength(10);
    expect(f.media.files.map(file => file.ref)).toEqual(items.map(item => item.ref));
    expect(next.media_notes).toEqual([refused.media_notes![0]!]);
    expect(next.media_notes![0]).toContain("10");
    expect(next.media_notes![0]).not.toContain("too_large");
    expect(f.media.seedRefs.has("eleventh")).toBe(false);
  } finally { await f.close(); }
});

test("only distinct well-formed ready photos beyond the result cap take a place", async () => {
  const f = await harness();
  try {
    const photos = Array.from({ length: 8 }, (_, i) => photo(`visible_${i}`, f.png.length));
    const deferred = photo("deferred", f.png.length);
    const missing = { kind: "photo", availability: "missing" };
    const first = projection([...photos, missing, missing, null, missing, photos[0],
      { ...photo("invalid"), byte_size: 0 }, { ...photo("absent"), availability: "missing" }, deferred, deferred]);
    await f.media.collect([first]);
    expect(first.media_notes).toEqual([...Array(8).fill("Image attached."), ...Array(2).fill("Image unavailable: missing."), expect.stringContaining("image count")]);
    expect(f.downloads).toHaveLength(8);
    const next = projection([{ ...deferred, filename: "changed.png" }, deferred, photo("tenth", f.png.length), photo("eleventh", f.png.length)]);
    await f.media.collect([next]);
    expect(next.media_notes).toEqual(["Image unavailable: malformed.", "Image attached.", "Image attached.", expect.stringContaining("request_image_limit")]);
    expect(f.downloads.slice(8).map(url => path.basename(url))).toEqual(["deferred", "tenth"]);
  } finally { await f.close(); }
});

test("ready refs that expire in the queue keep their place across repeats and later results", async () => {
  const f: Awaited<ReturnType<typeof harness>> = await harness(request(), () => {
    if (f.downloads.length === 1) f.advance(200);
    return { raw: f.png, headers: { "content-type": "image/png", "content-length": String(f.png.length) } };
  });
  try {
    const items = Array.from({ length: 10 }, (_, i) => photo(`queued_${i}`, f.png.length));
    const expiring = { ...items[1]!, expires_at: new Date(now + 100).toISOString() };
    const first = projection([items[0], expiring]);
    const rest = projection([expiring, ...items.slice(2)]);
    await f.media.collect([first, rest]);
    expect(first.media_notes).toEqual(["Image attached.", "Image unavailable: media_unavailable."]);
    expect(rest.media_notes).toEqual(["Image unavailable: media_unavailable.", ...Array(8).fill("Image attached.")]);
    const next = projection([expiring, photo("eleventh", f.png.length)]);
    await f.media.collect([next]);
    expect(next.media_notes).toEqual(["Image unavailable: media_unavailable.", expect.stringContaining("request_image_limit")]);
    expect(f.downloads.map(url => path.basename(url))).toEqual(items.filter(item => item.ref !== expiring.ref).map(item => item.ref));
    expect(f.media.seedRefs.has(expiring.ref)).toBe(false);
    expect(f.media.seedRefs.has("eleventh")).toBe(false);
  } finally { await f.close(); }
});

test("count takes precedence over local size for a new ready ref, while ref-less size refusals keep their cause", async () => {
  const f = await harness();
  try {
    const large = photo("large", MAX_INPUT_MEDIA_FILE_BYTES + 1);
    const invalid = { ...large, ref: "invalid", expires_at: "invalid" };
    const first = projection([invalid, large, large]);
    await f.media.collect([first]);
    expect(first.media_notes).toEqual(["Image unavailable: malformed.", "Image unavailable: too_large.", "Image unavailable: too_large."]);
    const photos = Array.from({ length: 9 }, (_, i) => photo(`small_${i}`, f.png.length));
    const next = projection([{ ...large, ref: "eleventh" }, { kind: "photo", availability: "too_large" }, large]);
    await f.media.collect([projection(photos), next]);
    expect(next.media_notes).toEqual([expect.stringContaining("request_image_limit"), "Image unavailable: too_large.", "Image unavailable: too_large."]);
    expect(f.downloads).toHaveLength(9);
    expect(f.media.seedRefs.has(large.ref)).toBe(false);
  } finally { await f.close(); }
});

test("a negotiated video original leaves all ten tool image places available", async () => {
  const input = request();
  input.features!.push("relay_media_video");
  const clip = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(40)]);
  const f: Awaited<ReturnType<typeof harness>> = await harness(input, req => {
    const video = req.url!.endsWith("/clip");
    const raw = video ? clip : f.png;
    return { raw, headers: { "content-type": video ? "video/mp4" : "image/png", "content-length": String(raw.length) } };
  });
  try {
    const video = { ...projection([{ ...photo("clip", clip.length), kind: "video", mime_type: "video/mp4", filename: "clip.mp4" }]), tool: "get_media" };
    await f.media.collect([video]);
    expect(video.media_notes).toEqual([expect.stringContaining("Video downloaded")]);
    expect(f.media.seedRefs.has("clip")).toBe(false);
    const photos = Array.from({ length: 10 }, (_, i) => photo(`image_${i}`, f.png.length));
    const next = projection([photo("eleventh", f.png.length)]);
    await f.media.collect([projection(photos), next]);
    expect(f.downloads.map(url => path.basename(url))).toEqual(["clip", ...photos.map(item => item.ref)]);
    expect(admittedSeedMedia(input, { seed_media_refs: photos.map(item => item.ref) }, f.media.seedRefs)).toBe(true);
    expect(next.media_notes).toEqual([expect.stringContaining("request_image_limit")]);
    expect(f.media.seedRefs.has("eleventh")).toBe(false);
  } finally { await f.close(); }
});

test("failed video attempts retain the video cap and reserve bytes shared with photos", async () => {
  const input = request();
  input.features!.push("relay_media_video");
  const f = await harness(input, () => ({ status: 404, body: { error: { code: "not_found" } } }));
  try {
    const video = (i: number) => ({ ...photo(`clip_${i}`, MAX_INPUT_MEDIA_FILE_BYTES), kind: "video", mime_type: "video/mp4", filename: "clip.mp4" });
    const first = projection(Array.from({ length: 10 }, (_, i) => video(i)));
    const next = projection([video(0), video(10), photo("over_budget", 1)]);
    await f.media.collect([first, next]);
    expect(first.media_notes).toEqual(Array(10).fill("Video unavailable: not_found."));
    expect(next.media_notes).toEqual(["Video unavailable: not_found.", expect.stringContaining("maximum 10 tool videos"), "Image unavailable: too_large."]);
    expect(f.downloads).toHaveLength(10);
  } finally { await f.close(); }
});

test("expiry during preview and a failed preview update only their own notes", async () => {
  const f = await harness();
  try {
    const expiring = { ...photo("short", f.png.length), expires_at: new Date(now + 100).toISOString() };
    const result = projection([expiring, { kind: "photo", availability: "too_large" }, photo("removed", f.png.length), expiring]);
    await f.media.collect([result]);
    await fs.unlink(f.media.attachment("removed").path);
    const pending = f.media.images([result]);
    f.advance(200);
    const reply = await pending;
    expect(reply.content).toEqual([]);
    expect(reply.projections[0]!.media_notes).toEqual([
      "Image unavailable: media_unavailable.", "Image unavailable: too_large.",
      "Image unavailable: preview_failed.", "Image unavailable: media_unavailable.",
    ]);
    expect(result.media_notes).toEqual(["Image attached.", "Image unavailable: too_large.", "Image attached.", "Image attached."]);
  } finally { await f.close(); }
});

test("feature, status and effect fences prevent media fetches", async () => {
  const input = request(); input.features = [];
  const f = await harness(input);
  try {
    const result = projection([photo()]);
    await f.media.collect([result, { ...projection([photo()]), status: "denied" }, { ...projection([photo()]), effect: "action" }]);
    expect(result.media_notes!.join(" ")).toContain("not negotiated"); expect(f.downloads).toEqual([]);
  } finally { await f.close(); }
});

test.each(["denied", "action"])("a negotiated %s result cannot supply image seeds", async kind => {
  const f = await harness();
  try {
    const result = { ...projection([photo()]), ...(kind === "denied" ? { status: "denied" } : { effect: "action" as const }) };
    await f.media.collect([result]);
    expect(f.downloads).toEqual([]);
    expect(admittedSeedMedia(request(), { seed_media_refs: ["media_00000000000000000000000000000001"] }, f.media.seedRefs)).toBe(false);
  } finally { await f.close(); }
});

test("an image ref becomes a seed only after its download succeeds", async () => {
  let release!: () => void;
  let started!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { started = resolve; });
  const f: Awaited<ReturnType<typeof harness>> = await harness(request(), async () => {
    started(); await held;
    return { raw: f.png, headers: { "content-type": "image/png", "content-length": String(f.png.length) } };
  });
  const item = photo("pending", f.png.length);
  const pending = f.media.collect([projection([item])]);
  try {
    await entered;
    const repeat = projection([item]);
    const overlapping = f.media.collect([repeat]);
    expect(admittedSeedMedia(request(), { seed_media_refs: [item.ref] }, f.media.seedRefs)).toBe(false);
    release(); await Promise.all([pending, overlapping]);
    expect(repeat.media_notes).toEqual(["Image unavailable: download in progress."]);
    expect(f.downloads).toHaveLength(1);
    expect(admittedSeedMedia(request(), { seed_media_refs: [item.ref] }, f.media.seedRefs)).toBe(true);
  } finally { release(); await pending; await f.close(); }
});

test("a legacy avatar result with no descriptor keeps its text and explains the absent ref", async () => {
  const f = await harness();
  try {
    const result = projection([]); result.output = JSON.stringify({ summary: "Avatar metadata only.", mime_type: "image/png" });
    const original = result.output;
    await f.media.collect([result]);
    expect(result.output).toBe(original);
    expect(result.media_notes!.join(" ")).toContain("no request-local media ref");
    expect(f.downloads).toEqual([]);
  } finally { await f.close(); }
});

test("an inbound ref is reused and extra descriptors receive a bounded refusal", async () => {
  const input = request(); input.input.conversation[0]!.media = [photo()];
  const f = await harness(input);
  try {
    const result = projection(Array.from({ length: 11 }, () => photo()));
    await f.media.collect([result]);
    expect(result.media_notes).toHaveLength(11);
    expect(result.media_notes![0]).toContain("supplied as inbound media");
    expect(result.media_notes!.at(-1)).toContain("image count");
    expect(result.media_notes!.at(-1)).not.toContain("too_large");
    expect(f.downloads).toEqual([]);
  } finally { await f.close(); }
});

test("failed downloads consume count admission across later rounds", async () => {
  const f = await harness(request(), () => ({ status: 404, body: { error: { code: "not_found" } } }));
  try {
    await f.media.collect([projection(Array.from({ length: 10 }, (_, i) => photo(`failed_${i}`)))]);
    const next = projection([photo("eleventh")]); await f.media.collect([next]);
    expect(f.downloads).toHaveLength(10);
    expect(next.media_notes!.join(" ")).toContain("request_image_limit");
  } finally { await f.close(); }
});

test("redirects and mismatched lengths are refused through the existing download path", async () => {
  const responses: Awaited<ReturnType<Parameters<typeof startTestRelay>[0]>>[] = [
    { status: 302, headers: { location: "https://example.invalid/photo" } },
    { raw: Buffer.alloc(78), headers: { "content-type": "image/png", "content-length": "78" } },
    { raw: Buffer.alloc(77), headers: { "content-type": "image/jpeg", "content-length": "77" } },
    { raw: Buffer.alloc(77), headers: { "content-type": "image/png", "content-length": "77", "content-encoding": "gzip" } },
  ];
  for (const response of responses) {
    const f = await harness(request(), () => response);
    try {
      const result = projection([photo()]); await f.media.collect([result]);
      expect(result.media_notes!.join(" ")).toContain("unavailable");
      expect(f.downloads).toHaveLength(1); expect(f.media.files).toEqual([]);
      expect(await fs.readdir(f.directory)).toEqual([]);
    } finally { await f.close(); }
  }
});

test("lease loss remains terminal and stops sibling downloads", async () => {
  const f = await harness(request(), () => ({ status: 409, body: { error: { code: "lease_lost" } } }));
  try {
    await expect(f.media.collect([projection([photo(), photo("sibling")])])).rejects.toMatchObject({ code: "lease_lost" });
    expect(f.downloads).toHaveLength(1); expect(f.media.files).toEqual([]);
  } finally { await f.close(); }
});

test("authorization is checked again after the download response", async () => {
  let revoked = false;
  const f = await harness(request(), () => {
    revoked = true;
    return { raw: Buffer.alloc(77), headers: { "content-type": "image/png", "content-length": "77" } };
  }, () => { if (revoked) throw new Error("authorization revoked"); });
  try {
    await expect(f.media.collect([projection([photo()])])).rejects.toThrow("authorization revoked");
    expect(f.media.files).toEqual([]); expect(await fs.readdir(f.directory)).toEqual([]);
  } finally { await f.close(); }
});

test("changed descriptors fail closed and binary validation refuses a disguised image", async () => {
  const f = await harness(request(), () => ({ raw: Buffer.alloc(77), headers: { "content-type": "image/png", "content-length": "77" } }));
  try {
    const first = projection([photo()]); await f.media.collect([first]);
    expect(first.media_notes!.join(" ")).toContain("unsupported_media_type");
    const changed = projection([{ ...photo(), byte_size: 78 }]); await f.media.collect([changed]);
    expect(changed.media_notes!.join(" ")).toContain("malformed");
    expect(f.downloads).toHaveLength(1); expect(await fs.readdir(f.directory)).toEqual([]);
  } finally { await f.close(); }
});

test("cancellation prevents downloads and image attachment", async () => {
  const f = await harness();
  f.abort.abort(new Error("cancelled"));
  try {
    await expect(f.media.collect([projection([photo()])])).rejects.toThrow("cancelled");
    expect(f.media.files).toEqual([]);
  } finally { await f.close(); }
});

test("cancellation during a download clears its directory and stops siblings", async () => {
  const f: Awaited<ReturnType<typeof harness>> = await harness(request(), () => {
    f.abort.abort(new Error("download cancelled"));
    return { raw: Buffer.alloc(77), headers: { "content-type": "image/png", "content-length": "77" } };
  });
  try {
    await expect(f.media.collect([projection([photo(), photo("sibling")])])).rejects.toThrow("download cancelled");
    expect(f.downloads).toHaveLength(1); expect(f.media.files).toEqual([]);
    expect(await fs.readdir(f.directory)).toEqual([]);
  } finally { await f.close(); }
});


test("collector disposal owns borrowed inbound originals as well as returned files", async () => {
  const f = await harness();
  try {
    const item = photo("media_00000000000000000000000000000001", f.png.length);
    await f.media.collect([projection([item])]);
    const original = f.media.files[0]!.path;
    const input = request(); input.input.conversation[0]!.media = [item];
    const collector = createToolResultMedia({ api_base: "http://127.0.0.1:1/v1", credential: "fixture" }, input, f.directory,
      { signal: new AbortController().signal, deadlineAt: now + 600_000, now: () => now, authorize: () => {} },
      { files: [...f.media.files], dispose: () => f.media.dispose() });
    try {
      const result = projection([item]); await collector.collect([result]);
      expect((await collector.images([result])).content).toEqual([{ type: "image", mimeType: "image/png", data: f.png.toString("base64") }]);
      expect(f.downloads).toHaveLength(1);
      await collector.dispose(); expect(await fs.stat(original).then(() => true, () => false)).toBe(false);
      expect(collector.seedRefs.has(item.ref)).toBe(false);
    } finally { await collector.dispose(); }
  } finally { await f.close(); }
});

test("refreshed inbound files retain returned media and the request-wide budget", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "relay-media-refresh-"));
  const png = await (await import("sharp")).default({ create: { width: 2, height: 3, channels: 3, background: "red" } }).png().toBuffer();
  const input = request(), initial = photo(undefined, png.length);
  input.input.conversation[0]!.media = [initial];
  const downloads: string[] = [];
  const server = await startTestRelay(req => {
    downloads.push(req.url!);
    expect(req.headers["delegatus-relay-lease"]).toBe(input.lease_id);
    return { raw: png, headers: { "content-type": "image/png", "content-length": String(png.length) } };
  });
  const relay = { api_base: `${server.origin}/v1`, credential: "fixture-credential" };
  const options = { signal: new AbortController().signal, deadlineAt: now + 600_000, now: () => now, authorize: () => {} };
  let inbound: Awaited<ReturnType<typeof prepareInboundMedia>> | undefined;
  let media: ReturnType<typeof createToolResultMedia> | undefined;
  try {
    inbound = await prepareInboundMedia(relay, input, directory, options);
    media = createToolResultMedia(relay, input, directory, options, inbound);
    const returned = Array.from({ length: 9 }, (_, i) => photo(`media_${(i + 2).toString(16).padStart(32, "0")}`, png.length));
    await media.collect([projection(returned)]);
    expect(downloads).toHaveLength(10); expect(media.files).toHaveLength(9);
    const previousPath = media.attachment(initial.ref).path;
    await inbound.dispose();
    inbound = await prepareInboundMedia(relay, input, directory, options);
    media.replaceInbound(inbound);
    expect(media.attachment(initial.ref).path).not.toBe(previousPath);
    await expect(fs.stat(previousPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(media.attachment(initial.ref).path)).toEqual(png);
    expect(admittedSeedMedia(input, { seed_media_refs: [initial.ref, returned[0]!.ref] }, media.seedRefs)).toBe(true);
    const tenth = photo("tenth", png.length);
    const album = projection([initial, ...returned]);
    const last = projection([{ kind: "photo", availability: "too_large" }, tenth, initial, tenth]);
    await media.collect([album, last]);
    const full = await media.images([album, last]);
    expect(full.content).toHaveLength(10);
    expect(full.projections[0]!.media_images).toEqual([initial, ...returned].map(({ ref }, image_index) => ({ ref, image_index })));
    expect(full.projections[0]!.media_notes).toEqual(["Image supplied as inbound media.", ...Array(9).fill("Image attached.")]);
    const omitted = "Image preview omitted: maximum 10 previews per answer.";
    expect(full.projections[1]!.media_notes).toEqual(["Image unavailable: too_large.", omitted, "Image supplied as inbound media.", omitted]);
    expect(full.projections[1]!.media_images).toEqual([{ ref: initial.ref, image_index: 0 }]);
    const smaller = await media.images([last]);
    expect(smaller.content).toHaveLength(2);
    expect(smaller.projections[0]!.media_notes).toEqual(["Image unavailable: too_large.", "Image attached.", "Image supplied as inbound media.", "Image attached."]);
    expect(smaller.projections[0]!.media_images).toEqual([tenth, initial, tenth].map(({ ref }, i) => ({ ref, image_index: i % 2 })));
    expect(media.seedRefs.has(tenth.ref)).toBe(true);
    const overflow = projection([photo("eleventh", png.length)]);
    await media.collect([overflow]);
    expect(overflow.media_notes!.join(" ")).toContain("request_image_limit");
    expect(downloads).toHaveLength(12); expect(media.files).toHaveLength(10);
  } finally {
    await media?.dispose(); await inbound?.dispose(); await server.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

for (const revoke of [false, true]) test(`overlapping owner answers share a seen photo with access ${revoke ? "revoked" : "retained"}`, async () => {
  const { richRequest } = await import("./rich.fixture");
  const { openOwnerAnswer, relayAnswerOp } = await import("./ownerAnswer");
  const { destinationRelay, destinationTarget } = await import("./ownerDestination.fixture");
  const { dropRun, reserveRun, updateRelayStore } = await import("./store");
  const { procBackend } = await import("@/lib/proc");
  const input = richRequest(true);
  input.features!.push("requester_context", "relay_media_in", "relay_history_media");
  const png = await (await import("sharp")).default({ create: { width: 3, height: 2, channels: 3, background: "blue" } }).png().toBuffer();
  const item = { ...photo(undefined, png.length), expires_at: new Date(now + 1000).toISOString() };
  const extra = { ...item, ref: item.ref.replace(/1$/, "3") };
  input.input.conversation.unshift({ ...input.input.conversation[0]!, id: "earlier", media: [item, extra] });
  const relay = destinationRelay([destinationTarget(input.target_id, true)]);
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const f = await harness(input, async () => {
    started.resolve();
    await release.promise;
    return { raw: png, headers: { "content-type": "image/png", "content-length": String(png.length) } };
  });
  const conversationId = "conversation_attachment";
  updateRelayStore(store => ({ ...store, relays: [relay] }));
  reserveRun({ requestId: input.request_id, leaseId: input.lease_id, relayId: relay.id, targetId: input.target_id,
    childPid: null, childIdentity: null, ownerPid: process.pid, ownerIdentity: procBackend.processIdentity(process.pid)!,
    runDir: f.directory, startedAt: input.claimed_at, conversationId,
    ownerTurn: { clientAttemptId: "attachment-test", request: { text: "Photo", requestText: null } } }, 1);
  let allowed = true;
  const entry = openOwnerAnswer(relay.id, input, f.directory, [], () => allowed, f.abort.signal, f.media);
  const attach = (text: string, ...refs: string[]) => relayAnswerOp(conversationId, { text, attachments: refs.map(media_ref => ({ media_ref, kind: "photo" })) });
  try {
    await expect(attach("Foreign", item.ref, item.ref.replace(/1$/, "2"))).rejects.toMatchObject({ code: "media_ref_unavailable" });
    expect(f.downloads).toEqual([]);
    const first = attach("First", item.ref, extra.ref);
    await Promise.race([started.promise, first.then(() => { throw new Error("Missing photo GET"); })]);
    const latest = attach("Latest", item.ref);
    allowed = !revoke;
    release.resolve();
    const [older, newer] = await Promise.allSettled([first, latest]);
    expect(f.downloads).toHaveLength(1);
    if (revoke) {
      for (const result of [older, newer]) expect(result).toMatchObject({ status: "rejected", reason: { code: "relay_answer_unavailable" } });
      expect(entry.parts().attachments).toEqual([]);
      expect(f.media.seedRefs.has(item.ref)).toBe(false);
      return;
    }
    expect(newer).toMatchObject({ status: "fulfilled", value: { attachments: [{ kind: "photo" }] } });
    expect(older).toEqual({ status: "fulfilled", value: null });
    expect(entry.parts()).toMatchObject({ text: "Latest", attachments: [{ kind: "photo" }] });
    expect(await attach("Reuse", item.ref)).toMatchObject({ attachments: [{ kind: "photo" }] });
    expect(f.downloads).toHaveLength(1);
    expect(await fs.readFile(f.media.attachment(item.ref).path)).toEqual(png);
    expect(f.media.seedRefs.has(item.ref)).toBe(true);
    f.advance(1000);
    await expect(attach("Expired", item.ref)).rejects.toMatchObject({ code: "media_ref_expired" });
    expect(f.downloads).toHaveLength(1);
  } finally { release.resolve(); await entry.dispose(); dropRun(input.request_id); await f.close(); }
});
