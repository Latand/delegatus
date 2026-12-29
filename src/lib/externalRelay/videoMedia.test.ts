import { relayReply } from "./request.fixture";
import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import http from "node:http";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { accountManager } from "@/lib/accounts/manager";
import type { AccountContext } from "@/lib/accounts/contracts";
import { requestSchema, type ExternalRelayRequest } from "./protocol";
import { LARGE_MEDIA_DISK_RESERVE_BYTES, prepareInboundMedia } from "./mediaInput";
import { reserveDiskSpace } from "./diskBudget";
import { ExternalRelayError } from "./errors";
import { Writable } from "node:stream";
import { MAX_INPUT_MEDIA_FILE_BYTES, MAX_LARGE_MEDIA_FILE_BYTES, RELAY_MEDIA_LARGE, RELAY_MEDIA_VIDEO, validateMediaInput, type MediaRequest } from "./mediaInputValidation";
import { OWNER_MEDIA_LIMIT } from "./ownerMedia";
import { relayClaimCapabilities } from "./poller";
import { runClaimedRequest } from "./runner";
import type { OwnerRunPorts } from "./ownerRun";
import { newTargetSettings, updateRelayStore, type PairedRelay } from "./store";
import { startTestRelay } from "./testRelay";
import { createToolResultMedia } from "./toolResultMedia";
import type { ToolProjection } from "./toolLoop";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "relay-video-media-"));
process.env.LLV_STATE_DIR = path.join(root, "state");
const home = path.join(root, "account"); fs.mkdirSync(home);
const resolve = accountManager.resolveHeadlessSpawn;
accountManager.resolveHeadlessSpawn = ((engine: string) => ({ kind: "available", account: {
  engine, accountId: "fixture", kind: "managed", home, transcriptRoot: home, env: { ...process.env },
} as AccountContext })) as typeof resolve;
beforeEach(() => fs.rmSync(path.join(root, "state"), { recursive: true, force: true }));
afterAll(() => { accountManager.resolveHeadlessSpawn = resolve; fs.rmSync(root, { recursive: true, force: true }); });

// The media features of the recorded owner claims (2026-12-01), plus the
// negotiated video feature this change adds.
const RECORDED_MEDIA_FEATURES = ["requester_context", "relay_media_in", "relay_history_media", "relay_media_any_document"];
const EXPIRES = "2099-01-01T00:00:00Z";
const ids = { photo: "m_00000000000000000000a001", sticker: "m_00000000000000000000a002", link: "m_00000000000000000000a003",
  video: "m_00000000000000000000a004", videoReply: "m_00000000000000000000a005", secondVideo: "m_00000000000000000000a006",
  trigger: "m_00000000000000000000a007" };
const refs = { photo: "media_00000000000000000000000000000001", video: "media_00000000000000000000000000000002",
  large: "media_00000000000000000000000000000003" };
const photo = (size: number) => ({ ref: refs.photo, kind: "photo" as const, availability: "ready" as const, filename: "photo.jpg",
  mime_type: "image/jpeg", byte_size: size, expires_at: EXPIRES });
const video = (size: number, ref = refs.video) => ({ ref, kind: "video" as const, availability: "ready" as const, filename: "video.mp4",
  mime_type: "video/mp4", byte_size: size, expires_at: EXPIRES });
// The service omits byte_size and expiry above its 20 MiB input ceiling.
const largeVideo = () => ({ ref: refs.large, kind: "video" as const, availability: "too_large" as const, filename: "video.mp4", mime_type: "video/mp4" });

/** The recorded owner request: a history photo, a sticker reply, two
 * downloader-bot videos in history, and the owner's trigger replying to the first video. */
function recordedClaim(options: { photoBytes?: number; videoBytes?: number; features?: string[]; videoMedia?: unknown[]; secondVideoMedia?: unknown[] } = {}) {
  const raw = JSON.parse(fs.readFileSync(path.join(import.meta.dir, "fixtures/relay_v1/claimed_guest_owner.json"), "utf8")).request;
  delete raw.delivery;
  raw.request_id = "00000000-0000-0000-0000-000000000d10";
  raw.target_id = "target";
  raw.features = options.features ?? [...RECORDED_MEDIA_FEATURES, RELAY_MEDIA_VIDEO];
  raw.input.tools = [];
  const owner = raw.input.conversation[0].author;
  const other = (key: string, name: string) => ({ key, name, self: false });
  const at = (second: number) => `2026-12-01T15:39:0${second}.000000Z`;
  raw.input.conversation = [
    { id: ids.photo, text: "Photo caption", author: other("u_00000000000000000000b001", "Participant"), sent_at: at(1), reply_to: null,
      media: [photo(options.photoBytes ?? 77)] },
    { id: ids.sticker, kind: "sticker", text: "", author: other("u_00000000000000000000b002", "Participant two"), sent_at: at(2),
      reply_to: ids.photo, sticker_emoji: "x", sticker_format: "webp" },
    { id: ids.video, text: "Downloaded video caption", author: other("u_00000000000000000000b003", "Downloader bot"), sent_at: at(3),
      reply_to: ids.link, ...(options.videoMedia ? { media: options.videoMedia } : { media: [video(options.videoBytes ?? 64)] }) },
    { id: ids.videoReply, text: "Reply to the video", author: other("u_00000000000000000000b002", "Participant two"), sent_at: at(4), reply_to: ids.video },
    { id: ids.secondVideo, text: "Downloaded video caption", author: other("u_00000000000000000000b003", "Downloader bot"), sent_at: at(5),
      reply_to: ids.link, media: options.secondVideoMedia ?? [largeVideo()] },
    { id: ids.trigger, text: "/ai describe it", author: owner, sent_at: at(6), reply_to: ids.video },
  ];
  raw.input.respond_to = ids.trigger;
  raw.input.request_text = "describe it";
  return raw as ExternalRelayRequest;
}
const mediaOf = (request: ExternalRelayRequest, id: string) => request.input.conversation.find(message => message.id === id)?.media;

test("a recorded owner claim keeps the replied-to video, history video and photo with their availability", () => {
  const raw = recordedClaim(), before = structuredClone(raw);
  const parsed = requestSchema.parse(raw);
  expect(raw).toEqual(before);
  expect(mediaOf(parsed, ids.video)).toEqual([video(64)]);
  expect(mediaOf(parsed, ids.secondVideo)).toEqual([largeVideo()]);
  expect(mediaOf(parsed, ids.photo)).toEqual([photo(77)]);
  expect(validateMediaInput(parsed).map(media => [media.ref, media.availability])).toEqual([
    [refs.video, "ready"], [refs.large, "too_large"], [refs.photo, "ready"]]);
  expect(requestSchema.parse(parsed)).toEqual(parsed);
});

test("an oversized or non-video descriptor is kept with its refusal on the anchor and in history", () => {
  const oversized = { ...video(MAX_INPUT_MEDIA_FILE_BYTES + 1), ref: refs.large };
  const notVideo = { ...video(64), ref: refs.large, mime_type: "application/zip" };
  for (const [descriptor, availability] of [[oversized, "too_large"], [notVideo, "unsupported_type"]] as const) {
    // A too_large refusal drops the oversized byte_size; other refusals keep it.
    const expected = { ref: descriptor.ref, kind: descriptor.kind, availability, filename: descriptor.filename, mime_type: descriptor.mime_type,
      ...(availability === "too_large" ? {} : { byte_size: descriptor.byte_size }), expires_at: descriptor.expires_at };
    const anchor = requestSchema.parse(recordedClaim({ videoMedia: [descriptor], secondVideoMedia: [] }));
    expect(mediaOf(anchor, ids.video)).toEqual([expected]);
    const history = requestSchema.parse(recordedClaim({ secondVideoMedia: [descriptor] }));
    expect(mediaOf(history, ids.secondVideo)).toEqual([expected]);
  }
});

test("without the negotiated video feature the claim keeps its existing rules", () => {
  const log = spyOn(console, "info").mockImplementation(() => {});
  try {
    const features = RECORDED_MEDIA_FEATURES;
    // A history video is dropped by index only, as before.
    const history = requestSchema.parse(recordedClaim({ features, videoMedia: [] }));
    expect(mediaOf(history, ids.secondVideo)).toBeUndefined();
    expect(log.mock.calls).toContainEqual(["External relay history media dropped", JSON.stringify({ request: "00000000-0000-0000-0000-000000000d10", entryIndex: 4, count: 1 })]);
    // A video kind on an anchor is not part of the unnegotiated contract.
    expect(requestSchema.safeParse(recordedClaim({ features, secondVideoMedia: [] })).success).toBe(false);
    // A video sent as a document stays unreadable without the feature.
    const document = { ...video(64), kind: "document" as const };
    expect(mediaOf(requestSchema.parse(recordedClaim({ features, videoMedia: [document], secondVideoMedia: [] })), ids.video))
      .toEqual([{ ...document, availability: "unsupported_type" }]);
    expect(mediaOf(requestSchema.parse(recordedClaim({ videoMedia: [document], secondVideoMedia: [] })), ids.video)).toEqual([document]);
  } finally { log.mockRestore(); }
});

test("the install claims video input only when the service offers it with media input", () => {
  const relay = (features: string[]) => ({ features }) as Pick<PairedRelay, "features">;
  expect(relayClaimCapabilities(relay(["relay_media_in", RELAY_MEDIA_VIDEO])).features).toContain(RELAY_MEDIA_VIDEO);
  expect(relayClaimCapabilities(relay([RELAY_MEDIA_VIDEO])).features).not.toContain(RELAY_MEDIA_VIDEO);
  expect(relayClaimCapabilities(relay(["relay_media_in"])).features).not.toContain(RELAY_MEDIA_VIDEO);
});

function paired(origin: string, extra: string[] = []): PairedRelay {
  return { id: "video_fixture", origin, api_base: `${origin}/api/relay/v1`, name: "Fixture", description: "", credential: "x".repeat(43),
    owner: { namespace: "telegram", id: "101", display_name: "Owner", handle: null }, pairedAt: "2026-12-01T12:00:00Z", paused: false,
    features: ["relay_media_in", "relay_history_media", "relay_media_any_document", RELAY_MEDIA_VIDEO, ...extra],
    limits: { max_wait_s: 25, max_response_bytes: 1048576, max_answer_chars: 4000 },
    targets: [{ ...newTargetSettings({ target_id: "target", name: "Fixture", answered_by: "install", fallback: "service" }),
      engine: "claude", model: "fixture", ownerTier: true, memberLimitPerHour: null }] } as PairedRelay;
}

async function ownerRun(videoType = "video/mp4", options: { large?: boolean; clipBytes?: number; preparing?: number; configure?: (raw: ExternalRelayRequest) => void } = {}) {
  const jpeg = await (await import("sharp")).default({ create: { width: 2, height: 2, channels: 3, background: "red" } }).jpeg().toBuffer();
  const clip = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc((options.clipBytes ?? 64) - 12, 7)]);
  const extra = options.large ? [RELAY_MEDIA_LARGE] : [];
  const raw = recordedClaim({ photoBytes: jpeg.length, videoBytes: clip.length, features: [...RECORDED_MEDIA_FEATURES, RELAY_MEDIA_VIDEO, ...extra] });
  const downloads: string[] = [];
  if (options.large) raw.input.tools = [{ name: "get_media", summary: "Read a message attachment", mode: "direct",
    effect: "read", parameters: { type: "object", properties: { message_id: { type: "string" } } } }];
  options.configure?.(raw);
  let preparing = options.preparing ?? 0;
  const server = await startTestRelay(req => {
    if (req.url?.includes("/media/")) {
      expect(req.headers["delegatus-relay-lease"]).toBe(raw.lease_id);
      const ref = req.url.split("/").at(-1)!; downloads.push(ref);
      // The large-media transfer contract: the service may still be preparing the file.
      if (ref === refs.video && preparing > 0) { preparing--; return { status: 202, body: { status: "preparing", retry_after_s: 1 } }; }
      const body = ref === refs.photo ? jpeg : clip;
      return { raw: body, headers: { "content-type": ref === refs.photo ? "image/jpeg" : videoType, "content-length": String(body.length) } };
    }
    return { body: { status: "ok" } };
  });
  updateRelayStore(store => ({ ...store, relays: [paired(server.origin, extra)] }));
  let inbound: { ref: string; kind: string; availability: string; local_path?: string; readable?: boolean; reason?: string }[] = [];
  let conversation: ExternalRelayRequest["input"]["conversation"] = [];
  const contents = new Map<string, Buffer>();
  const ports: OwnerRunPorts = {
    launch: async body => {
      const prompt = String(body.prompt);
      conversation = JSON.parse(prompt.split("<conversation>\n").at(-1)!.split("</conversation>")[0]!);
      inbound = JSON.parse(prompt.split("<inbound_media>")[1]!.split("</inbound_media>")[0]!);
      for (const item of inbound) if (item.local_path) contents.set(item.ref, fs.readFileSync(item.local_path));
      return { status: 202, body: { conversationId: "conversation_video" } };
    },
    observe: async () => ({ state: "ended", finalText: relayReply("Done.") }), stop: async () => {}, pollMs: 1,
  };
  try {
    const result = await runClaimedRequest(paired(server.origin, extra), raw, undefined, { leaseWorker: false, ownerPorts: ports });
    return { result, inbound, conversation, contents, downloads, jpeg, clip };
  } finally { await server.close(); }
}

test("the owner agent receives the replied-to video as a downloaded local file, like the photo", async () => {
  const f = await ownerRun();
  expect(f.result).toMatchObject({ outcome: "answered" });
  // The service is asked only for ready originals; the oversized video is never fetched.
  expect(f.downloads).toEqual([refs.video, refs.photo]);
  expect(f.inbound.map(item => [item.ref, item.kind, item.local_path ? path.extname(item.local_path) : item.reason])).toEqual([
    [refs.video, "video", ".mp4"], [refs.large, "video", "too_large"], [refs.photo, "photo", ".jpg"]]);
  expect(f.inbound.find(item => item.ref === refs.large)).toMatchObject({ readable: false, reason: "too_large" });
  expect(f.contents.get(refs.video)).toEqual(f.clip);
  expect(f.contents.get(refs.photo)).toEqual(f.jpeg);
  for (const item of f.inbound) if (item.local_path) expect(fs.existsSync(item.local_path)).toBe(false);
}, 30_000);

test("a video served with another content type names its refusal and leaves no file", async () => {
  const f = await ownerRun("application/octet-stream");
  expect(f.result).toMatchObject({ outcome: "answered" });
  expect(f.inbound.find(item => item.ref === refs.video)).toMatchObject({ readable: false, reason: "unsupported_media_type" });
  expect(f.contents.has(refs.video)).toBe(false);
  expect(f.contents.get(refs.photo)).toEqual(f.jpeg);
}, 30_000);

test("a get_media video original downloads to a local path; refusals name their reason", async () => {
  const now = Date.parse("2026-12-01T15:40:00Z");
  const clip = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(40, 3)]);
  const result = (media: unknown[]): ToolProjection => ({ round: 1, tool: "get_media", status: "ok", truncated: false,
    output: JSON.stringify({ action_taken: "media_retrieved", media_type: "video", selected_frames: [], media }) });
  const base = (features: string[]): MediaRequest => ({ request_id: "request_video", lease_id: "lease_video_000000000000", features,
    input: { respond_to: "trigger", conversation: [{ id: "trigger", reply_to: null }], documents: [] } });
  for (const [features, descriptor, expected] of [
    [[...RECORDED_MEDIA_FEATURES, RELAY_MEDIA_VIDEO], video(clip.length), "local"],
    [[...RECORDED_MEDIA_FEATURES, RELAY_MEDIA_VIDEO], largeVideo(), "Video unavailable: too_large."],
    [RECORDED_MEDIA_FEATURES, video(clip.length), "Video unavailable: unsupported_media_type."],
  ] as const) {
    const directory = await fsp.mkdtemp(path.join(root, "tool-"));
    const downloads: string[] = [];
    const server = await startTestRelay(req => { downloads.push(req.url!); return { raw: clip, headers: { "content-type": "video/mp4", "content-length": String(clip.length) } }; });
    const media = createToolResultMedia({ api_base: `${server.origin}/v1`, credential: "fixture-credential" }, base([...features]), directory,
      { signal: new AbortController().signal, deadlineAt: now + 600_000, now: () => now, authorize: () => {} });
    try {
      const projection = result([descriptor]);
      await media.collect([projection]);
      const { projections, content } = await media.images([projection]);
      expect(content).toEqual([]);
      expect(projections[0]!.media_images).toEqual([]);
      if (expected === "local") {
        expect(downloads).toEqual([`/v1/requests/request_video/media/${refs.video}`]);
        const note = projection.media_notes!.join(" ");
        const local = JSON.parse(note.match(/local_path=("(?:\\.|[^"\\])*")/)![1]!) as string;
        expect(path.extname(local)).toBe(".mp4");
        expect(fs.readFileSync(local)).toEqual(clip);
        expect(media.attachment(refs.video).path).toBe(local);
        expect(media.seedRefs.has(refs.video)).toBe(false);
        await media.dispose();
        expect(fs.existsSync(local)).toBe(false);
      } else {
        expect(downloads).toEqual([]);
        expect(projection.media_notes).toEqual([expected]);
      }
    } finally { await media.dispose(); await server.close(); await fsp.rm(directory, { recursive: true, force: true }); }
  }
});

// Large media (relay_media_large): video originals use the large-media ceiling
// of the owner media fetch, through the lease-bound route.
const LARGE_VIDEO_BYTES = 55 * 1024 * 1024; // above both the Bot API's 20 MB download and 50 MB upload limits
const LARGE_FEATURES = [...RECORDED_MEDIA_FEATURES, RELAY_MEDIA_VIDEO, RELAY_MEDIA_LARGE];

test("with large media a >50 MB video stays ready on the anchor and in history; photos and >2 GiB keep their refusals", () => {
  expect(MAX_LARGE_MEDIA_FILE_BYTES).toBe(OWNER_MEDIA_LIMIT);
  const big = video(LARGE_VIDEO_BYTES);
  const anchor = requestSchema.parse(recordedClaim({ features: LARGE_FEATURES, videoMedia: [big], secondVideoMedia: [] }));
  expect(mediaOf(anchor, ids.video)).toEqual([big]);
  const history = requestSchema.parse(recordedClaim({ features: LARGE_FEATURES, secondVideoMedia: [{ ...big, ref: refs.large }] }));
  expect(mediaOf(history, ids.secondVideo)).toEqual([{ ...big, ref: refs.large }]);
  expect(validateMediaInput(history).find(media => media.ref === refs.large)).toMatchObject({ availability: "ready", byte_size: LARGE_VIDEO_BYTES });
  // A video sent as a document is a video too.
  const document = { ...big, kind: "document" as const };
  expect(mediaOf(requestSchema.parse(recordedClaim({ features: LARGE_FEATURES, videoMedia: [document], secondVideoMedia: [] })), ids.video)).toEqual([document]);
  // Without large media the same descriptor is refused as too large, as before.
  expect(mediaOf(requestSchema.parse(recordedClaim({ videoMedia: [big], secondVideoMedia: [] })), ids.video))
    .toEqual([{ ref: big.ref, kind: "video", availability: "too_large", filename: big.filename, mime_type: big.mime_type, expires_at: EXPIRES }]);
  // Photos keep the Bot API ceiling, and nothing passes the large-media ceiling.
  const anchorPhoto = requestSchema.parse(recordedClaim({ features: LARGE_FEATURES, videoMedia: [{ ...photo(LARGE_VIDEO_BYTES), ref: refs.video }], secondVideoMedia: [] }));
  expect(mediaOf(anchorPhoto, ids.video)![0]).toMatchObject({ availability: "too_large" });
  const huge = requestSchema.parse(recordedClaim({ features: LARGE_FEATURES, videoMedia: [video(MAX_LARGE_MEDIA_FILE_BYTES + 1)], secondVideoMedia: [] }));
  expect(mediaOf(huge, ids.video)![0]).toMatchObject({ availability: "too_large" });
  expect(mediaOf(huge, ids.video)![0]).not.toHaveProperty("byte_size");
});

test("the install claims large media only with media input and video input", () => {
  const relay = (features: string[]) => ({ features }) as Pick<PairedRelay, "features">;
  expect(relayClaimCapabilities(relay(["relay_media_in", RELAY_MEDIA_VIDEO, RELAY_MEDIA_LARGE])).features).toContain(RELAY_MEDIA_LARGE);
  expect(relayClaimCapabilities(relay(["relay_media_in", RELAY_MEDIA_LARGE])).features).not.toContain(RELAY_MEDIA_LARGE);
  expect(relayClaimCapabilities(relay([RELAY_MEDIA_VIDEO, RELAY_MEDIA_LARGE])).features).not.toContain(RELAY_MEDIA_LARGE);
});

test("the owner agent receives a >50 MB video through the large-media path, after the service prepares it", async () => {
  const f = await ownerRun("video/mp4", { large: true, clipBytes: LARGE_VIDEO_BYTES, preparing: 1 });
  expect(f.result).toMatchObject({ outcome: "answered" });
  // One `202 preparing`, then the original; the photo is unaffected.
  expect(f.downloads).toEqual([refs.video, refs.video, refs.photo]);
  const item = f.inbound.find(entry => entry.ref === refs.video)!;
  expect(item).toMatchObject({ ref: refs.video, kind: "video", availability: "ready" });
  expect(path.extname(item.local_path!)).toBe(".mp4");
  expect(f.contents.get(refs.video)!.length).toBe(LARGE_VIDEO_BYTES);
  expect(f.contents.get(refs.video)!.equals(f.clip)).toBe(true);
  expect(fs.existsSync(item.local_path!)).toBe(false);
}, 60_000);

test("large-media refusals name their reason and never end the request", async () => {
  const now = Date.parse("2026-12-01T15:40:00Z");
  const request = (features: string[]): MediaRequest => ({ request_id: "request_large", lease_id: "lease_large_000000000000", features,
    input: { respond_to: "trigger", conversation: [{ id: "trigger", reply_to: null, media: [video(LARGE_VIDEO_BYTES)] }], documents: [] } });
  const cases = [
    // Not enough free space for the file and the reserve: nothing is requested.
    { name: "space", deadlineAt: now + 600_000, freeBytes: LARGE_VIDEO_BYTES, reason: "insufficient_space", requests: 0 },
    // Less time left than the answer reserve: nothing is requested.
    { name: "deadline", deadlineAt: now + 30_000, freeBytes: Number.MAX_SAFE_INTEGER, reason: "download_deadline", requests: 0 },
  ];
  for (const item of cases) {
    const directory = await fsp.mkdtemp(path.join(root, `large-${item.name}-`));
    let requests = 0;
    const server = await startTestRelay(() => { requests++; return { status: 503, body: { error: { code: "temporarily_unavailable" } } }; });
    try {
      const prepared = await prepareInboundMedia({ api_base: `${server.origin}/v1`, credential: "fixture-credential" }, request(LARGE_FEATURES), directory,
        { signal: new AbortController().signal, deadlineAt: item.deadlineAt, now: () => now, authorize: () => {}, skipRejected: true, freeBytes: async () => item.freeBytes });
      expect(prepared.files).toEqual([]);
      expect(prepared.skipped).toEqual([{ ref: refs.video, reason: item.reason }]);
      expect(JSON.parse(prepared.prompt.split("<inbound_media>")[1]!.split("</inbound_media>")[0]!)[0]).toMatchObject({ ref: refs.video, readable: false, reason: item.reason });
      expect(requests).toBe(item.requests);
      await prepared.dispose();
    } finally { await server.close(); await fsp.rm(directory, { recursive: true, force: true }); }
  }
});

test("without large media a `202 preparing` answer is malformed and a >20 MiB video is never fetched", async () => {
  const now = Date.parse("2026-12-01T15:40:00Z");
  const directory = await fsp.mkdtemp(path.join(root, "no-large-"));
  let requests = 0;
  const server = await startTestRelay(() => { requests++; return { status: 202, body: { status: "preparing", retry_after_s: 1 } }; });
  const features = [...RECORDED_MEDIA_FEATURES, RELAY_MEDIA_VIDEO];
  const request = (media: ReturnType<typeof video>): MediaRequest => ({ request_id: "request_small", lease_id: "lease_small_000000000000", features,
    input: { respond_to: "trigger", conversation: [{ id: "trigger", reply_to: null, media: [media] }], documents: [] } });
  const options = { signal: new AbortController().signal, deadlineAt: now + 600_000, now: () => now, authorize: () => {}, skipRejected: true };
  try {
    await expect(prepareInboundMedia({ api_base: `${server.origin}/v1`, credential: "fixture-credential" }, request(video(64)), directory, options))
      .rejects.toMatchObject({ code: "malformed" });
    expect(requests).toBe(1);
    // validateMediaInput refuses a ready >20 MiB video without large media.
    await expect(prepareInboundMedia({ api_base: `${server.origin}/v1`, credential: "fixture-credential" }, request(video(LARGE_VIDEO_BYTES)), directory, options))
      .rejects.toMatchObject({ code: "too_large" });
    expect(requests).toBe(1);
  } finally { await server.close(); await fsp.rm(directory, { recursive: true, force: true }); }
});

const largeClip = (bytes: number) => Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(bytes - 12, 7)]);
const largeRequest = (requestId: string, media: unknown[]) => ({ request_id: requestId, lease_id: "lease_large_000000000000", features: LARGE_FEATURES,
  input: { respond_to: "trigger", conversation: [{ id: "trigger", reply_to: null, media }], documents: [] } }) as MediaRequest;
const inboundOf = (prompt: string) => JSON.parse(prompt.split("<inbound_media>")[1]!.split("</inbound_media>")[0]!) as { ref: string; readable?: boolean; reason?: string; local_path?: string }[];
const preparingBody = { status: "preparing", retry_after_s: 1 };

test("concurrent large transfers debit one disk budget shared with the owner media fetch", async () => {
  const now = Date.parse("2026-12-01T15:40:00Z");
  const clip = largeClip(LARGE_VIDEO_BYTES);
  const directory = await fsp.mkdtemp(path.join(root, "large-shared-"));
  // Every probe sees room for one large video and the reserve, never two.
  const free = 2 * LARGE_VIDEO_BYTES + LARGE_MEDIA_DISK_RESERVE_BYTES - 1;
  let requests = 0, arrived!: () => void, respond!: () => void;
  const first = new Promise<void>(done => { arrived = done; }), held = new Promise<void>(done => { respond = done; });
  const server = await startTestRelay(async () => {
    requests++; arrived(); await held;
    return { raw: clip, headers: { "content-type": "video/mp4", "content-length": String(clip.length) } };
  });
  const relay = { api_base: `${server.origin}/v1`, credential: "fixture-credential" };
  const options = () => ({ signal: new AbortController().signal, deadlineAt: now + 600_000, now: () => now, authorize: () => {}, skipRejected: true, freeBytes: async () => free });
  try {
    const pending = prepareInboundMedia(relay, largeRequest("request_a", [video(LARGE_VIDEO_BYTES)]), directory, options());
    await first;
    // The first transfer holds its reservation while it downloads.
    const second = await prepareInboundMedia(relay, largeRequest("request_b", [video(LARGE_VIDEO_BYTES)]), directory, options());
    expect(second.files).toEqual([]);
    expect(second.skipped).toEqual([{ ref: refs.video, reason: "insufficient_space" }]);
    expect(inboundOf(second.prompt)[0]).toMatchObject({ ref: refs.video, readable: false, reason: "insufficient_space" });
    expect(requests).toBe(1);
    // The owner media fetch reserves through the same per-filesystem budget.
    const { dev } = await fsp.stat(directory);
    expect(await reserveDiskSpace(dev, LARGE_VIDEO_BYTES, async () => free))
      .toEqual({ granted: false, freeBytes: free, neededBytes: 2 * LARGE_VIDEO_BYTES + LARGE_MEDIA_DISK_RESERVE_BYTES });
    respond();
    const done = await pending;
    expect(done.skipped).toEqual([]);
    expect(done.files.map(file => [file.ref, fs.statSync(file.path).size])).toEqual([[refs.video, LARGE_VIDEO_BYTES]]);
    await done.dispose(); await second.dispose();
    // A settled transfer leaves nothing reserved: a fresh probe with exactly enough room is granted.
    const later = await reserveDiskSpace(dev, LARGE_VIDEO_BYTES, async () => LARGE_VIDEO_BYTES + LARGE_MEDIA_DISK_RESERVE_BYTES);
    expect(later.granted).toBe(true);
    if (later.granted) later.release(false);
  } finally { respond(); await server.close(); await fsp.rm(directory, { recursive: true, force: true }); }
}, 60_000);

for (const operation of ["open", "write"])
for (const [code, reason] of [["ENOSPC", "insufficient_space"], ["EDQUOT", "insufficient_space"], ["EIO", "write_failed"]] as const)
test(`a local ${code} on ${operation} during a large transfer skips only the video as ${reason}`, async () => {
  const now = Date.parse("2026-12-01T15:40:00Z");
  const jpeg = await (await import("sharp")).default({ create: { width: 2, height: 2, channels: 3, background: "red" } }).jpeg().toBuffer();
  const clip = largeClip(LARGE_VIDEO_BYTES);
  const directory = await fsp.mkdtemp(path.join(root, "large-enospc-"));
  const downloads: string[] = [];
  const server = await startTestRelay(req => {
    const ref = req.url!.split("/").at(-1)!; downloads.push(ref);
    const body = ref === refs.photo ? jpeg : clip;
    return { raw: body, headers: { "content-type": ref === refs.photo ? "image/jpeg" : "video/mp4", "content-length": String(body.length) } };
  });
  let videoPath = "";
  const open = fsp.open;
  const fault = operation === "open" ? spyOn(fsp, "open").mockImplementation((...args) => {
    if (typeof args[0] !== "string" || !args[0].endsWith(".mp4")) return open(...args);
    videoPath = args[0];
    return Promise.reject(Object.assign(new Error(code), { code }));
  }) : undefined;
  try {
    const prepared = await prepareInboundMedia({ api_base: `${server.origin}/v1`, credential: "fixture-credential" },
      largeRequest("request_enospc", [video(LARGE_VIDEO_BYTES), photo(jpeg.length)]), directory,
      { signal: new AbortController().signal, deadlineAt: now + 600_000, now: () => now, authorize: () => {}, skipRejected: true,
        freeBytes: async () => Number.MAX_SAFE_INTEGER,
        // Only the video write fails.
        writeStream: (handle, destination) => {
          if (operation !== "write" || !destination.endsWith(".mp4")) return handle.createWriteStream();
          videoPath = destination;
          return new Writable({ write(_chunk, _encoding, done) { done(Object.assign(new Error(code), { code })); } });
        } });
    expect(downloads).toEqual([refs.video, refs.photo]);
    expect(prepared.skipped).toEqual([{ ref: refs.video, reason }]);
    expect(prepared.files.map(file => [file.ref, fs.readFileSync(file.path).equals(jpeg)])).toEqual([[refs.photo, true]]);
    const inbound = inboundOf(prepared.prompt);
    expect(inbound.find(item => item.ref === refs.video)).toMatchObject({ readable: false, reason });
    expect(inbound.find(item => item.ref === refs.photo)!.local_path).toBe(prepared.files[0]!.path);
    expect(videoPath).not.toBe("");
    expect(fs.existsSync(videoPath)).toBe(false);
    await prepared.dispose();
    // The failed write returned its reservation.
    const { dev } = await fsp.stat(directory);
    const after = await reserveDiskSpace(dev, LARGE_VIDEO_BYTES, async () => LARGE_VIDEO_BYTES + LARGE_MEDIA_DISK_RESERVE_BYTES);
    expect(after.granted).toBe(true);
    if (after.granted) after.release(false);
  } finally { fault?.mockRestore(); await server.close(); await fsp.rm(directory, { recursive: true, force: true }); }
}, 60_000);

test("a service still preparing when the file's budget runs out skips the video as download_deadline; the request continues", async () => {
  const now = Date.parse("2026-12-01T15:40:00Z");
  const jpeg = await (await import("sharp")).default({ create: { width: 2, height: 2, channels: 3, background: "red" } }).jpeg().toBuffer();
  const directory = await fsp.mkdtemp(path.join(root, "large-preparing-"));
  const budget = new AbortController(), timers: number[] = [];
  const downloads: string[] = [];
  const server = await startTestRelay(req => {
    const ref = req.url!.split("/").at(-1)!; downloads.push(ref);
    if (ref === refs.photo) return { raw: jpeg, headers: { "content-type": "image/jpeg", "content-length": String(jpeg.length) } };
    // The video's budget runs out while the service answers its second poll.
    if (downloads.filter(item => item === refs.video).length === 2) budget.abort();
    return { status: 202, body: preparingBody };
  });
  try {
    const prepared = await prepareInboundMedia({ api_base: `${server.origin}/v1`, credential: "fixture-credential" },
      largeRequest("request_preparing", [video(LARGE_VIDEO_BYTES), photo(jpeg.length)]), directory,
      { signal: new AbortController().signal, deadlineAt: now + 600_000, now: () => now, authorize: () => {}, skipRejected: true,
        freeBytes: async () => Number.MAX_SAFE_INTEGER,
        timer: ms => { timers.push(ms); return timers.length === 1 ? budget.signal : AbortSignal.timeout(ms); } });
    // The video's budget is the request's deadline less the answer reserve; the photo keeps 30 seconds.
    expect(timers).toEqual([600_000 - 60_000, 30_000]);
    expect(downloads).toEqual([refs.video, refs.video, refs.photo]);
    expect(prepared.skipped).toEqual([{ ref: refs.video, reason: "download_deadline" }]);
    expect(prepared.files.map(file => file.ref)).toEqual([refs.photo]);
    expect(inboundOf(prepared.prompt).find(item => item.ref === refs.video)).toMatchObject({ readable: false, reason: "download_deadline" });
    await prepared.dispose();
  } finally { await server.close(); await fsp.rm(directory, { recursive: true, force: true }); }
}, 30_000);

test("a large transfer whose timer is cut short by the ref's expiry names media_unavailable", async () => {
  const now = Date.now();
  const directory = await fsp.mkdtemp(path.join(root, "large-expiry-"));
  const expiry = new AbortController(), timers: number[] = [];
  let requests = 0;
  const server = await startTestRelay(() => { requests++; expiry.abort(); return { status: 202, body: preparingBody }; });
  try {
    const prepared = await prepareInboundMedia({ api_base: `${server.origin}/v1`, credential: "fixture-credential" },
      largeRequest("request_expiry", [{ ...video(LARGE_VIDEO_BYTES), expires_at: new Date(now + 5_000).toISOString() }]), directory,
      { signal: new AbortController().signal, deadlineAt: now + 600_000, now: () => now, authorize: () => {}, skipRejected: true,
        freeBytes: async () => Number.MAX_SAFE_INTEGER, timer: ms => { timers.push(ms); return expiry.signal; } });
    expect(timers).toEqual([5_000]);
    expect(requests).toBe(1);
    expect(prepared.skipped).toEqual([{ ref: refs.video, reason: "media_unavailable" }]);
    await prepared.dispose();
  } finally { await server.close(); await fsp.rm(directory, { recursive: true, force: true }); }
});

test("under large media a 202 outside the strict preparing shape is malformed and ends the request", async () => {
  const now = Date.parse("2026-12-01T15:40:00Z");
  for (const body of [{ status: "preparing", retry_after_s: 0 }, { status: "preparing", retry_after_s: 31 },
    { status: "preparing", retry_after_s: 1.5 }, { ...preparingBody, phase: "queued" }, { status: "queued", retry_after_s: 1 }]) {
    const directory = await fsp.mkdtemp(path.join(root, "large-malformed-"));
    let requests = 0;
    const server = await startTestRelay(() => { requests++; return { status: 202, body }; });
    try {
      await expect(prepareInboundMedia({ api_base: `${server.origin}/v1`, credential: "fixture-credential" },
        largeRequest("request_malformed", [video(LARGE_VIDEO_BYTES)]), directory,
        { signal: new AbortController().signal, deadlineAt: now + 600_000, now: () => now, authorize: () => {}, skipRejected: true,
          freeBytes: async () => Number.MAX_SAFE_INTEGER })).rejects.toMatchObject({ code: "malformed", status: 202 });
      expect(requests).toBe(1);
      // The request's media directory is gone.
      expect(fs.readdirSync(directory)).toEqual([]);
    } finally { await server.close(); await fsp.rm(directory, { recursive: true, force: true }); }
  }
});

test("a lease lost during the preparing pause stops the request with lease_lost", async () => {
  const now = Date.parse("2026-12-01T15:40:00Z");
  const directory = await fsp.mkdtemp(path.join(root, "large-lease-"));
  let requests = 0, lost = false;
  const server = await startTestRelay(() => { requests++; lost = true; return { status: 202, body: preparingBody }; });
  try {
    await expect(prepareInboundMedia({ api_base: `${server.origin}/v1`, credential: "fixture-credential" },
      largeRequest("request_lease", [video(LARGE_VIDEO_BYTES)]), directory,
      { signal: new AbortController().signal, deadlineAt: now + 600_000, now: () => now, skipRejected: true, freeBytes: async () => Number.MAX_SAFE_INTEGER,
        authorize: () => { if (lost) throw new ExternalRelayError("lease_lost", 409); } })).rejects.toMatchObject({ code: "lease_lost" });
    expect(requests).toBe(1);
    expect(fs.readdirSync(directory)).toEqual([]);
    // The stopped transfer returned its reservation.
    const { dev } = await fsp.stat(directory);
    const after = await reserveDiskSpace(dev, LARGE_VIDEO_BYTES, async () => LARGE_VIDEO_BYTES + LARGE_MEDIA_DISK_RESERVE_BYTES);
    expect(after.granted).toBe(true);
    if (after.granted) after.release(false);
  } finally { await server.close(); await fsp.rm(directory, { recursive: true, force: true }); }
});

test("the claim budgets the trigger first, then its parent and newest history, keeping overflow readable:false", async () => {
  const size = 1536 * 1024 ** 2;
  const raw = recordedClaim({ features: LARGE_FEATURES, videoMedia: [video(size)], secondVideoMedia: [] });
  const trigger = raw.input.conversation.at(-1)!;
  trigger.media = [video(size, refs.large)];
  const parsed = requestSchema.parse(raw);
  expect(mediaOf(parsed, ids.trigger)).toEqual(trigger.media);
  expect(mediaOf(parsed, ids.video)![0]).toMatchObject({ ref: refs.video, availability: "too_large" });
  expect(requestSchema.parse(parsed)).toEqual(parsed);
  expect(() => validateMediaInput(raw)).toThrow("too_large");
  const duplicate = structuredClone(raw);
  duplicate.input.conversation[4]!.media = [video(size)];
  const repeated = requestSchema.parse(duplicate);
  expect(mediaOf(repeated, ids.secondVideo)).toEqual(mediaOf(repeated, ids.video));
  duplicate.input.conversation.at(-1)!.media!.push(video(size - 1));
  expect(requestSchema.safeParse(duplicate).success).toBe(false);

  const directory = await fsp.mkdtemp(path.join(root, "overflow-"));
  try {
    const prepared = await prepareInboundMedia(paired("http://127.0.0.1:1"), parsed, directory, {
      signal: new AbortController().signal, deadlineAt: Date.parse(EXPIRES), authorize: () => {}, skipRejected: true,
      freeBytes: async () => 0, seenMessageIds: new Set([ids.photo]),
    });
    expect(inboundOf(prepared.prompt)[1]).toMatchObject({ ref: refs.video, readable: false, reason: "too_large" });
    await prepared.dispose();
  } finally { await fsp.rm(directory, { recursive: true, force: true }); }

  trigger.media = [];
  raw.input.conversation[4]!.media = [video(size, refs.large)];
  expect(mediaOf(requestSchema.parse(raw), ids.secondVideo)![0]!.availability).toBe("too_large");
  trigger.reply_to = null;
  for (const conversation of [raw.input.conversation, [...raw.input.conversation].reverse()]) {
    const history = requestSchema.parse({ ...raw, input: { ...raw.input, conversation } });
    expect(mediaOf(history, ids.secondVideo)![0]!.availability).toBe("ready");
    expect(mediaOf(history, ids.video)![0]!.availability).toBe("too_large");
    expect(mediaOf(history, ids.photo)![0]!.availability).toBe("ready");
  }
});

test("a mid-stream reset after video headers removes the partial file and still delivers the photo", async () => {
  const now = Date.parse("2026-12-01T15:40:00Z");
  const jpeg = await (await import("sharp")).default({ create: { width: 2, height: 2, channels: 3, background: "red" } }).jpeg().toBuffer();
  const directory = await fsp.mkdtemp(path.join(root, "reset-"));
  let interrupt!: () => void, partial = "";
  const server = http.createServer((req, res) => {
    req.socket.on("error", () => {});
    if (req.url!.endsWith(refs.photo)) {
      res.writeHead(200, { "content-type": "image/jpeg", "content-length": jpeg.length });
      res.end(jpeg);
      return;
    }
    interrupt = () => res.destroy();
    res.writeHead(200, { "content-type": "video/mp4", "content-length": LARGE_VIDEO_BYTES });
    res.write(largeClip(1024));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing port");
    const prepared = await prepareInboundMedia(paired(`http://127.0.0.1:${address.port}`),
      largeRequest("request_reset", [video(LARGE_VIDEO_BYTES), photo(jpeg.length)]), directory,
      { signal: new AbortController().signal, deadlineAt: now + 600_000, now: () => now, authorize: () => {}, skipRejected: true,
        freeBytes: async () => Number.MAX_SAFE_INTEGER,
        writeStream: (handle, destination) => {
          if (!destination.endsWith(".mp4")) return handle.createWriteStream();
          partial = destination;
          return new Writable({ write(chunk, _encoding, done) {
            handle.write(chunk).then(() => { done(); interrupt(); }, done);
          } });
        } });
    expect(partial).not.toBe("");
    expect(fs.existsSync(partial)).toBe(false);
    expect(prepared.skipped).toEqual([{ ref: refs.video, reason: "incomplete" }]);
    expect(prepared.files.map(file => [file.ref, fs.readFileSync(file.path).equals(jpeg)])).toEqual([[refs.photo, true]]);
    await prepared.dispose();
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await fsp.rm(directory, { recursive: true, force: true });
  }
});

test("large history uses no startup transfer budget and get_media downloads the same ref once", async () => {
  const now = Date.parse("2026-12-01T15:40:00Z");
  const jpeg = await (await import("sharp")).default({ create: { width: 2, height: 2, channels: 3, background: "red" } }).jpeg().toBuffer();
  const clip = largeClip(MAX_INPUT_MEDIA_FILE_BYTES + 1), item = video(clip.length, refs.large);
  const request = requestSchema.parse(recordedClaim({ features: LARGE_FEATURES, videoMedia: [], photoBytes: jpeg.length, secondVideoMedia: [item] }));
  const directory = await fsp.mkdtemp(path.join(root, "on-demand-"));
  const downloads: string[] = [], timers: number[] = [];
  const server = await startTestRelay(req => {
    const ref = req.url!.split("/").at(-1)!; downloads.push(ref);
    const raw = ref === refs.photo ? jpeg : clip;
    return { raw, headers: { "content-type": ref === refs.photo ? "image/jpeg" : "video/mp4", "content-length": String(raw.length) } };
  });
  const relay = paired(server.origin);
  const options = { signal: new AbortController().signal, deadlineAt: now + 600_000, now: () => now, authorize: () => {},
    canFetchHistory: true, freeBytes: async () => Number.MAX_SAFE_INTEGER, timer: (ms: number) => { timers.push(ms); return AbortSignal.timeout(ms); } };
  try {
    const prepared = await prepareInboundMedia(relay, request, directory, { ...options, skipRejected: true });
    expect(timers).toEqual([30_000]);
    expect(downloads).toEqual([refs.photo]);
    expect(inboundOf(prepared.prompt)[0]).toMatchObject({ ref: refs.large, message_id: ids.secondVideo, readable: false, reason: "large_on_demand" });
    const tools = createToolResultMedia(relay, request, directory, options, prepared);
    try {
      const result = (): ToolProjection => ({ round: 1, tool: "get_media", status: "ok", truncated: false, output: JSON.stringify({ media: [item] }) });
      const changed = { ...result(), output: JSON.stringify({ media: [{ ...item, byte_size: 1 }] }) };
      const unrelated = { ...result(), tool: "get_profile_photo" };
      const renewed = { ...result(), output: JSON.stringify({ media: [{ ...item, expires_at: "2099-02-01T00:00:00Z" }] }) };
      await tools.collect([changed, renewed, unrelated]);
      expect(renewed.media_notes).toEqual(["Video unavailable: malformed."]);
      expect(changed.media_notes).toEqual(["Video unavailable: malformed."]);
      expect(downloads).toEqual([refs.photo]);
      const first = result(), second = result();
      await tools.collect([first, second]);
      expect(downloads).toEqual([refs.photo, refs.large]);
      expect(first.media_notes).toEqual(second.media_notes);
      expect(fs.readFileSync(tools.attachment(refs.large).path).equals(clip)).toBe(true);
    } finally { await tools.dispose(); }
  } finally { await server.close(); await fsp.rm(directory, { recursive: true, force: true }); }
});

test("the runner keeps a protected parent and the ready ref of a deferred video on their conversation rows", async () => {
  const f = await ownerRun("video/mp4", { large: true, configure(raw) {
    raw.input.conversation[2]!.media = [{ ref: refs.video, kind: "video", availability: "protected" }];
    raw.input.conversation[4]!.media = [video(LARGE_VIDEO_BYTES, refs.large)];
  } });
  expect(f.result?.outcome).toBe("answered");
  expect(f.downloads).toEqual([refs.photo]);
  expect(f.conversation.find(row => row.id === ids.video)?.media?.[0]?.availability).toBe("protected");
  expect(f.conversation.find(row => row.id === ids.secondVideo)?.media).toEqual([video(LARGE_VIDEO_BYTES, refs.large)]);
  expect(f.inbound.find(item => item.ref === refs.large)).toMatchObject({ readable: false, reason: "large_on_demand" });
});

test("a skipped-only video gets an accurate reply without launching an agent", async () => {
  const f = await ownerRun("video/mp4", { large: true, configure(raw) {
    const trigger = raw.input.conversation.at(-1)!;
    raw.input.conversation = [{ ...trigger, text: "", reply_to: null, media: [largeVideo()] }];
    raw.input.request_text = null;
  } });
  expect(f.downloads).toEqual([]);
  expect(f.result).toMatchObject({ outcome: "answered", answer: { text: "Media could not be read: media too large. Send a smaller video or a text request." } });
  expect(f.inbound).toEqual([]);
});

function textlessWithHistory(raw: ExternalRelayRequest) {
  raw.input.request_text = null;
  raw.input.conversation = [
    { ...raw.input.conversation[4]!, reply_to: null, media: [video(20 * 1024 * 1024 + 1, refs.large)] },
    { ...raw.input.conversation.at(-1)!, kind: "voice", text: "", reply_to: null },
  ];
}

test("a textless trigger launches the agent when only a history video is deferred", async () => {
  const f = await ownerRun("video/mp4", { large: true, configure: textlessWithHistory });
  expect(f.downloads).toEqual([]);
  expect(f.inbound).toEqual([expect.objectContaining({ ref: refs.large, readable: false, reason: "large_on_demand" })]);
  expect(f.result).toMatchObject({ outcome: "answered", answer: { text: "Done." } });
});

test("a protected history photo leaves a deferred video available on a textless turn", async () => {
  const f = await ownerRun("video/mp4", { large: true, configure(raw) {
    const photo = raw.input.conversation[0]!;
    textlessWithHistory(raw);
    raw.input.conversation.unshift({ ...photo, reply_to: null,
      media: [{ ref: refs.photo, kind: "photo", availability: "protected" }] });
  } });
  expect(f.downloads).toEqual([]);
  expect(f.result).toMatchObject({ outcome: "answered", answer: { text: "Done." } });
  expect(f.inbound.find(item => item.ref === refs.large)).toMatchObject({ readable: false, reason: "large_on_demand" });
  expect(f.conversation.find(row => row.id === ids.secondVideo)?.media?.[0]?.availability).toBe("ready");
});

for (const large of [true, false]) {
  test(`a protected trigger photo keeps image advice ${large ? "with a deferred video" : "without large media"}`, async () => {
    const f = await ownerRun("video/mp4", { large, configure(raw) {
      textlessWithHistory(raw);
      if (!large) raw.input.conversation.shift();
      const trigger = raw.input.conversation.at(-1)!;
      delete trigger.kind;
      trigger.media = [{ ref: refs.photo, kind: "photo", availability: "protected" }];
    } });
    expect(f.downloads).toEqual([]);
    expect(f.inbound).toEqual([]);
    expect(f.result).toMatchObject({ outcome: "answered", answer: {
      text: "Media could not be read: protected media. Send a JPEG/PNG image or a text request.",
    } });
  });
}
