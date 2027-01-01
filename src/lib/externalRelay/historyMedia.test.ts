import { relayReply } from "./request.fixture";
import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { accountManager } from "@/lib/accounts/manager";
import type { AccountContext } from "@/lib/accounts/contracts";
import { requestSchema, type ExternalRelayRequest } from "./protocol";
import { validateMediaInput, admittedSeedMedia } from "./mediaInputValidation";
import { ownerTierFor } from "./profile";
import { callableTools } from "./toolLoop";
import { runClaimedRequest } from "./runner";
import type { OwnerRunPorts } from "./ownerRun";
import { newTargetSettings, updateRelayStore, type PairedRelay } from "./store";
import { readConversations, resetConversation } from "./conversations";
import { setRelaySwitch } from "./switches";
import { readAnswerRecord } from "./answers";
import { startTestRelay } from "./testRelay";
import { MAX_STRUCTURED_TEXT_BYTES } from "@/lib/runtime/structuredContent";
import { runPdfWorkerUnscoped, validPdf } from "./pdf.fixture";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "relay-history-media-"));
process.env.LLV_STATE_DIR = path.join(root, "state");
const home = path.join(root, "account"); fs.mkdirSync(home);
fs.writeFileSync(path.join(home, "auth.json"), "{}");
fs.writeFileSync(path.join(home, "models_cache.json"), JSON.stringify({ models: [{ slug: "fixture" }] }));
const restorePdfWorker = runPdfWorkerUnscoped();
const resolve = accountManager.resolveHeadlessSpawn;
accountManager.resolveHeadlessSpawn = ((engine: string) => ({ kind: "available", account: {
  engine, accountId: "fixture", kind: "managed", home, transcriptRoot: home, env: { ...process.env },
} as AccountContext })) as typeof resolve;
beforeEach(() => fs.rmSync(path.join(root, "state"), { recursive: true, force: true }));
afterAll(() => { restorePdfWorker(); accountManager.resolveHeadlessSpawn = resolve; fs.rmSync(root, { recursive: true, force: true }); });
type Role = "owner" | "group" | "guest";
const photo = (ref: string, size = 77) => ({ ref, kind: "photo" as const, availability: "ready" as const,
  mime_type: "image/png", byte_size: size, expires_at: "2099-01-01T00:00:00Z" });
function request(role: Role, size = 77): ExternalRelayRequest {
  const raw = JSON.parse(fs.readFileSync(path.join(import.meta.dir, "fixtures/relay_v1/claimed_guest_owner.json"), "utf8")).request;
  if (role !== "guest") delete raw.delivery;
  raw.features = ["requester_context", "relay_media_in", ...(role === "guest" ? [] : ["relay_history_media"])];
  raw.request_id = `history_${role}`;
  raw.target_id = "target";
  raw.input.requester.is_owner = role !== "group";
  raw.input.tools = [];
  const template = raw.input.conversation[0];
  raw.input.conversation = Array.from({ length: 4 }, (_, i) => ({ ...template, id: `message_${i}`, reply_to: i === 3 ? "message_0" : null,
    sent_at: `2026-10-06T12:00:0${i}Z`, text: `History ${i} [Media attached; description unavailable]`, media: [photo(`photo_${i}`, size)],
    author: i === 3 ? template.author : { key: "other", name: "Participant", self: false },
  }));
  raw.input.respond_to = "message_3";
  return raw;
}
function paired(origin: string, engine = "claude", ownerTier = true): PairedRelay {
  return { id: "history_fixture", origin, api_base: `${origin}/api/relay/v1`, name: "Fixture", description: "", credential: "x".repeat(43),
    owner: { namespace: "telegram", id: "101", display_name: "Owner", handle: null }, pairedAt: "2026-10-06T12:00:00Z", paused: false,
    features: ["relay_media_in", "relay_history_media"], limits: { max_wait_s: 25, max_response_bytes: 1048576, max_answer_chars: 4000 },
    targets: [{ ...newTargetSettings({ target_id: "target", name: "Fixture", answered_by: "install", fallback: "service" }),
      engine, model: "fixture", ownerTier, memberLimitPerHour: null }] } as PairedRelay;
}

for (const role of ["owner", "group", "guest"] as const) {
  test(`${role}: history normalization preserves anchors, markers, budgets and authority`, () => {
    const raw = request(role), before = structuredClone(raw);
    const parsed = requestSchema.parse(raw);
    expect(raw).toEqual(before);
    expect(validateMediaInput(parsed).map(media => media.ref)).toEqual(["photo_3", "photo_0", "photo_2", "photo_1"]);
    expect(requestSchema.parse(parsed)).toEqual(parsed);
    expect(admittedSeedMedia(parsed, { seed_media_refs: ["photo_1"] })).toBe(true);
    expect(ownerTierFor({ ownerTier: true }, parsed) !== null).toBe(role === "owner");
    expect(callableTools(parsed)).toEqual([]);
    const hostile = structuredClone(parsed); hostile.input.conversation[3]!.author.key = "other";
    expect(ownerTierFor({ ownerTier: true }, hostile)).toBeNull();
    const missing = structuredClone(raw); delete missing.input.conversation[1]!.media;
    expect(requestSchema.parse(missing).input.conversation[1]!.text).toBe(raw.input.conversation[1]!.text);
    for (const count of [10, 11]) {
      const album = structuredClone(raw); album.input.conversation[3]!.media = Array.from({ length: count - 3 }, (_, i) => photo(`extra_${i}`));
      expect(requestSchema.safeParse(album).success).toBe(count === 10);
    }
    for (const features of [["requester_context", "relay_history_media"], ["requester_context", "relay_media_in"]]) {
      const unnegotiated = { ...raw, features };
      if (role === "guest" && !features.includes("relay_media_in")) expect(requestSchema.safeParse(unnegotiated).success).toBe(false);
      else {
        const result = requestSchema.parse(unnegotiated);
        expect(result.input.conversation[1]!.media !== undefined).toBe(role === "guest");
        expect(result.input.conversation[1]!.text).toBe(raw.input.conversation[1]!.text);
        expect(admittedSeedMedia(result, { seed_media_refs: ["photo_1"] })).toBe(role === "guest");
      }
    }
  });

  test(`${role}: invalid history descriptors are dropped individually with bounded diagnostics`, () => {
    const log = spyOn(console, "info").mockImplementation(() => {});
    try {
      for (const invalid of [null, {}, "invalid", { ...photo("bad"), ref: "../escape" }, { ...photo("bad"), filename: "../escape" },
        { ...photo("bad"), mime_type: "image/svg+xml" }, { ...photo("bad"), byte_size: 20971521 },
        { ...photo("bad"), expires_at: undefined }, { ...photo("bad"), extra: true },
        { ...photo("bad"), kind: "document" }, { ...photo("photo_3"), byte_size: 12 }]) {
        log.mockClear();
        const raw = request(role);
        Object.assign(raw.input.conversation[1]!, { media: [photo("valid_history"), invalid] });
        const parsed = requestSchema.parse(raw);
        expect(parsed.input.conversation[1]!.media).toEqual([photo("valid_history")]);
        expect(log.mock.calls).toEqual([["External relay history media dropped", JSON.stringify({ request: raw.request_id, entryIndex: 1, count: 1 })]]);
        expect(requestSchema.parse(parsed)).toEqual(parsed);
        const anchor = request(role); Object.assign(anchor.input.conversation[3]!, { media: [invalid] });
        if (invalid && typeof invalid === "object" && ("mime_type" in invalid && invalid.mime_type === "image/svg+xml" || "byte_size" in invalid && invalid.byte_size === 20971521)) {
          const refused = requestSchema.parse(anchor).input.conversation[3]!.media![0]!;
          expect(refused.availability).toBe("mime_type" in invalid && invalid.mime_type === "image/svg+xml" ? "unsupported_type" : "too_large");
        } else if (!(invalid && typeof invalid === "object" && "kind" in invalid && invalid.kind === "document" || invalid && typeof invalid === "object" && "ref" in invalid && invalid.ref === "photo_3"))
          expect(requestSchema.safeParse(anchor).success).toBe(false);
      }
    } finally { log.mockRestore(); }
  });
}

/** A ref the fake service answers with its own bytes and Content-Type. */
type ServedFile = { bytes: Buffer<ArrayBuffer>; type: string };
const isPreviewImage = (mime?: string) => mime === "image/png" || mime === "image/jpeg";
async function runnerCase(role: Role, engine: "claude" | "codex" | "codex-cloud", mode: "valid" | "overflow" | "unnegotiated" | "no_history_feature" | "lease_lost" | "bad_bytes" = "valid", chain = false,
  served: Record<string, ServedFile> = {}) {
  const bytes = await (await import("sharp")).default({ create: { width: 2, height: 2, channels: 3, background: "red" } }).png().toBuffer();
  const raw = request(role, bytes.length);
  const downloads: string[] = [], completions: unknown[] = [], prompts: string[] = [], contexts: (string | undefined)[] = [];
  const sends: unknown[] = [];
  const paths: string[] = [], frames: { media: { ref: string; mime_type?: string; local_path?: string }[]; images: string[]; blocks: number }[] = [];
  const expected = (ref: string) => served[ref]?.bytes ?? bytes;
  const server = await startTestRelay((req, body) => {
    if (req.url?.includes("/media/")) {
      expect(req.method).toBe("GET"); expect(req.headers["delegatus-relay-lease"]).toBe(raw.lease_id);
      expect(req.headers.authorization).toBe(`Bearer ${"x".repeat(43)}`);
      downloads.push(req.url.split("/").at(-1)!);
      if (mode === "lease_lost") return { status: 409, body: { error: { code: "lease_lost", message: "gone" } } };
      const file = served[req.url.split("/").at(-1)!];
      if (file) return { raw: file.bytes, headers: { "content-type": file.type, "content-length": String(file.bytes.length) } };
      return { raw: mode === "bad_bytes" ? Buffer.alloc(bytes.length) : bytes, headers: { "content-type": "image/png", "content-length": String(bytes.length) } };
    }
    if (req.url?.endsWith("/complete")) completions.push(body);
    if (req.url?.endsWith("/send")) sends.push(body);
    return { body: { status: "ok" } };
  });
  const relay = paired(server.origin, engine);
  if (engine === "codex-cloud") Object.assign(relay.targets[0]!, { project: "fixture-project", cloudEnvironmentId: "fixture-environment" });
  updateRelayStore(s => ({ ...s, relays: [relay] })); setRelaySwitch("chain_conversations", chain);
  const capture = path.join(root, "native-capture.json");
  fs.rmSync(capture, { force: true });
  const command = path.join(root, "agent");
  fs.writeFileSync(command, `#!/usr/bin/env bun
const a=process.argv.slice(2), input=await Bun.stdin.text();
const frame=a.includes('--input-format')?JSON.parse(input):null;
const prompt=frame?frame.message.content.filter(x=>x.type==='text').map(x=>x.text).join(''):input;
const media=prompt.includes('<inbound_media>')?JSON.parse(prompt.split('<inbound_media>')[1].split('</inbound_media>')[0]):[];
const expected=${JSON.stringify(Object.fromEntries(Object.entries(served).map(([ref, file]) => [ref, file.bytes.toString("hex")])))};
for(const item of media)if(item.local_path&&Buffer.from(await Bun.file(item.local_path).arrayBuffer()).toString('hex')!==(expected[item.ref]??${JSON.stringify(bytes.toString('hex'))}))process.exit(3);
const images=a.flatMap((v,i)=>v==='--image'?[a[i+1]]:[]);
await Bun.write(${JSON.stringify(capture)},JSON.stringify({prompt,media,images,blocks:frame?.message.content.filter(x=>x.type==='image').length??0}));
const answer={action:'reply',text:'Done.',reply_to:null};
if(a.includes('--output-last-message')) {if(process.env.CODEX_HOME)await Bun.write(process.env.CODEX_HOME+'/sessions/rollout-fixture-fixture-thread.jsonl','fixture');console.log(JSON.stringify({type:'thread.started',thread_id:'fixture-thread'}));await Bun.write(a[a.indexOf('--output-last-message')+1],JSON.stringify(answer));}
else {const sid=a[a.indexOf(a.includes('--resume')?'--resume':'--session-id')+1];if(sid)await Bun.write(${JSON.stringify(home)}+'/'+process.cwd().replace(/[^a-zA-Z0-9]/g,'-')+'/'+sid+'.jsonl','fixture');console.log(JSON.stringify({type:'system',subtype:'init',tools:['StructuredOutput','WebSearch'],mcp_servers:[],session_id:a[a.indexOf(a.includes('--resume')?'--resume':'--session-id')+1]}));console.log(JSON.stringify({type:'result',subtype:'success',structured_output:answer}));}
`); fs.chmodSync(command, 0o700);
  const inspect = (prompt: string, live = true) => {
    prompts.push(prompt);
    const contextFile = prompt.match(/<relay_context_file>\n("(?:\\.|[^"\\])*")\n<\/relay_context_file>/)?.[1];
    contexts.push(contextFile ? fs.readFileSync(JSON.parse(contextFile) as string, "utf8") : undefined);
    if (!prompt.includes("<inbound_media>")) return;
    const media = JSON.parse(prompt.split("<inbound_media>")[1]!.split("</inbound_media>")[0]!) as { ref: string; local_path?: string }[];
    for (const item of media) if (item.local_path) { paths.push(item.local_path); if (live) expect(fs.readFileSync(item.local_path)).toEqual(expected(item.ref)); }
  };
  let ownerLaunches = 0;
  const ports: OwnerRunPorts = {
    launch: async body => {
      ownerLaunches++;
      inspect(String(body.prompt));
      return { status: 202, body: { conversationId: "conversation_history" } };
    },
    continue: async (turn, prompt) => { inspect(prompt); return { ok: true, structured: true, target: turn.conversationId!, outcome: "held", operationId: turn.clientAttemptId }; },
    observe: async () => ({ state: "ended", finalText: relayReply("Done.") }), stop: async () => {}, pollMs: 1,
  };
  let cloudCalls = 0;
  const run = async (input: ExternalRelayRequest) => {
    const result = await runClaimedRequest(relay, input, undefined, { leaseWorker: false, command, ownerPorts: ports,
      cloudTransport: async input => { cloudCalls++; inspect(input.prompt); return JSON.stringify({ action: "reply", text: "Done.", reply_to: null }); } });
    if (fs.existsSync(capture)) {
      const frame = JSON.parse(fs.readFileSync(capture, "utf8")); fs.rmSync(capture);
      inspect(frame.prompt, false); frames.push(frame);
      // Only JPEG/PNG originals reach the model as images; other files are listed by path.
      expect(engine === "claude" ? frame.blocks : frame.images.length).toBe(frame.media.filter((item: { local_path?: string; mime_type?: string }) => item.local_path && isPreviewImage(item.mime_type)).length);
    }
    return result;
  };
  return { raw, relay, downloads, completions, sends, prompts, contexts, paths, frames, run, cloudCalls: () => cloudCalls, ownerLaunches: () => ownerLaunches, close: server.close };
}

for (const role of ["group", "owner"] as const) for (const invocation of ["mention", "reply"] as const)
  test(`${role}: a photo on a group ${invocation} reaches the relay model`, async () => {
    const f = await runnerCase(role, "claude");
    const request = f.raw, parent = request.input.conversation[0]!, trigger = request.input.conversation[3]!;
    request.features = ["requester_context", "relay_media_in", "relay_owner_tools"];
    request.input.request_text = invocation === "mention" ? "@fixturebot" : null;
    trigger.text = request.input.request_text ?? "";
    trigger.reply_to = invocation === "reply" ? parent.id : null;
    request.input.conversation = [trigger];
    if (invocation === "reply") {
      delete parent.media;
      parent.author = { key: "assistant", name: "Fixture", self: true };
      request.input.conversation.unshift(parent);
    }
    if (role === "group") request.input.tools = [{
      name: "owner_history_lookup", summary: "Read owner history", audience: "owner", mode: "direct",
      effect: "read", parameters: { type: "object" },
    }];

    try {
      const result = await f.run(request);
      expect(result).toMatchObject({ outcome: "answered" });
      expect(f.completions).toEqual([result]);
      expect(f.downloads).toEqual(["photo_3"]);
      expect(f.paths).toHaveLength(1);
      expect(f.ownerLaunches()).toBe(role === "owner" ? 1 : 0);
      if (role === "group") expect(f.prompts.join()).not.toContain("owner_history_lookup");
    } finally { await f.close(); }
  }, 30_000);

test("a photo with conflicting owner requester metadata is refused without exposing owner tools", async () => {
  const f = await runnerCase("owner", "claude");
  const request = f.raw;
  request.features = ["requester_context", "relay_media_in", "relay_owner_tools"];
  request.input.request_text = "@fixturebot";
  const trigger = request.input.conversation[3]!;
  trigger.text = "@fixturebot";
  trigger.author.key = "different_sender";
  request.input.conversation = [trigger];
  request.input.tools = [{ name: "owner_history_lookup", summary: "Read owner history", audience: "owner", mode: "direct",
    effect: "read", parameters: { type: "object" } }];
  try {
    expect(callableTools(request)).toEqual([]);
    const result = await f.run(request);
    expect(result).toMatchObject({ outcome: "declined", reason: "invalid_request" });
    expect(f.downloads).toEqual([]);
    expect(f.paths).toEqual([]);
    expect(f.ownerLaunches()).toBe(0);
    expect(f.prompts).toEqual([]);
  } finally { await f.close(); }
}, 30_000);

for (const role of ["owner", "group", "guest"] as const) for (const engine of ["claude", "codex", "codex-cloud"] as const)
  test(`${role}/${engine}: real runner preserves item refs, markers and download authority`, async () => {
    const f = await runnerCase(role, engine);
    Object.assign(f.raw.input.conversation[1]!, { media: [...f.raw.input.conversation[1]!.media!, { ref: "../invalid" }] });
    try {
      const result = await f.run(f.raw);
      expect(result).toMatchObject(engine === "codex-cloud" ? { outcome: "declined", reason: "handoff" } : { outcome: "answered" });
      expect(f.completions).toEqual([result]);
      expect(f.cloudCalls()).toBe(0);
      expect(f.downloads).toEqual(engine === "codex-cloud" ? [] : ["photo_3", "photo_0", "photo_2", "photo_1"]);
      if (engine !== "codex-cloud") {
        expect(f.prompts.join()).toContain("[Media attached; description unavailable]");
        expect(f.prompts.join()).toContain('"id":"message_1"');
        expect(f.prompts.join()).toContain('"ref":"photo_1"');
        for (const file of f.paths) expect(fs.existsSync(file)).toBe(false);
      }
    } finally { await f.close(); }
  }, 30_000);

for (const role of ["owner", "group", "guest"] as const) for (const mode of ["overflow", "unnegotiated", "no_history_feature", "lease_lost", "bad_bytes"] as const)
  test(`${role}: real runner ${mode} never bypasses admission or download validation`, async () => {
    const f = await runnerCase(role, "claude", mode);
    if (mode === "overflow") f.raw.input.conversation[1]!.media = Array.from({ length: 8 }, (_, i) => photo(`extra_${i}`));
    if (mode === "unnegotiated") f.raw.features = ["requester_context", "relay_history_media"];
    if (mode === "no_history_feature") f.raw.features = ["requester_context", "relay_media_in"];
    if (mode === "lease_lost" && role === "owner") {
      f.raw.owner_delivery = { chat_id: -1000000000101, reply_to_message_id: 51, message_thread_id: null };
    }
    try {
      const result = await f.run(f.raw);
      if (mode === "overflow" || mode === "unnegotiated" && role === "guest") expect(result).toMatchObject({ outcome: "declined", reason: "invalid_request" });
      else if (mode === "unnegotiated" || mode === "no_history_feature" || mode === "bad_bytes") expect(result).toMatchObject({ outcome: "answered", answer: { text: "Done." } });
      else if (mode === "lease_lost") {
        expect(result).toBeNull();
        if (role === "owner") {
          const receipt = readAnswerRecord(f.relay.id, f.raw.target_id, f.raw.request_id);
          expect(receipt).toMatchObject({
            state: "finished", outcome: "lease_lost", answer: null, delivery: null, finishedAt: expect.any(String),
          });
          expect(await f.run(f.raw)).toBeNull();
          expect(readAnswerRecord(f.relay.id, f.raw.target_id, f.raw.request_id)).toEqual(receipt);
          expect(f.ownerLaunches()).toBe(0);
        }
        expect(f.completions).toEqual([]);
        expect(f.sends).toEqual([]);
      } else expect(result).toMatchObject({ outcome: "failed" });
      expect(f.downloads.length).toBe(mode === "no_history_feature" ? role === "guest" ? 4 : 2 : mode === "bad_bytes" ? 4 : mode === "lease_lost" ? 1 : 0);
      if (mode === "no_history_feature") {
        expect(f.downloads).toEqual(role === "guest" ? ["photo_3", "photo_0", "photo_2", "photo_1"] : ["photo_3", "photo_0"]);
        expect(f.prompts.join().includes('"ref":"photo_1"')).toBe(role === "guest");
      } else if (mode === "bad_bytes") {
        expect(f.paths).toEqual([]);
        const media = JSON.parse(f.prompts[0]!.split("<inbound_media>")[1]!.split("</inbound_media>")[0]!);
        expect(media).toHaveLength(4);
        expect(media.every((item: { readable: boolean; reason: string }) => item.readable === false && item.reason === "unsupported_media_type")).toBe(true);
      } else if (mode !== "unnegotiated" || role === "guest") expect(f.prompts).toEqual([]);
      else { expect(f.prompts.join()).toContain("[Media attached; description unavailable]"); expect(f.paths).toEqual([]); }
    } finally { await f.close(); }
  }, 30_000);

for (const role of ["owner", "group"] as const) for (const engine of ["claude", "codex"] as const)
  test(`${role}/${engine}: a continued thread downloads only unseen items and refetches after reset`, async () => {
    const f = await runnerCase(role, engine, "valid", true);
    try {
      expect((await f.run(f.raw))?.outcome).toBe("answered");
      expect(f.downloads).toEqual(["photo_3", "photo_0", "photo_2", "photo_1"]);
      expect(readConversations()[0]?.seen).toContain("message_3");
      const next = structuredClone(f.raw); next.request_id = "history_next";
      next.input.conversation.push(...[4, 5].map(i => ({ ...next.input.conversation[3]!, id: `message_${i}`, reply_to: "message_3", media: [photo(`photo_${i}`, next.input.conversation[3]!.media![0]!.byte_size)] })));
      next.input.respond_to = "message_5";
      expect((await f.run(next))?.outcome).toBe("answered");
      expect(f.downloads).toEqual(["photo_3", "photo_0", "photo_2", "photo_1", "photo_5", "photo_4"]);
      expect(f.prompts[1]!.includes('"id":"message_1"')).toBe(role === "owner");
      const inbound = f.prompts[1]!.split("<inbound_media>")[1]!.split("</inbound_media>")[0]!;
      expect(inbound).not.toContain('"ref":"photo_1"');
      const record = readConversations()[0]!; expect(record.seen).toContain("message_5"); resetConversation(record);
      next.request_id = "history_after_reset";
      expect((await f.run(next))?.outcome).toBe("answered");
      expect(f.downloads.slice(6)).toEqual(["photo_5", "photo_3", "photo_4", "photo_2", "photo_1", "photo_0"]);
      next.request_id = "history_after_reset_again";
      expect((await f.run(next))?.outcome).toBe("answered");
      expect(f.downloads).toHaveLength(12);
    } finally { await f.close(); }
  }, 30_000);

for (const role of ["group", "owner", "guest"] as const) for (const refusal of ["protected", "missing", "download", "download_new_refs"] as const)
  test(`${role}/${refusal}: a refused document's text stays out of every turn of the thread`, async () => {
    const pdf = "application/pdf", text = Buffer.from("plain notes");
    const f = await runnerCase(role, "claude", "valid", true, {
      ready_doc: { bytes: text, type: "text/plain" }, ready_doc_again: { bytes: text, type: "text/plain" },
      refused_doc: { bytes: Buffer.from("not a pdf at all"), type: pdf }, refused_doc_again: { bytes: Buffer.from("not a pdf at all"), type: pdf } });
    f.raw.features = [...f.raw.features!, "relay_history_documents"];
    const availability = refusal === "protected" || refusal === "missing" ? refusal : null;
    const list = (input: ExternalRelayRequest, suffix = "") => {
      const expires_at = "2099-01-01T00:00:00Z";
      input.input.conversation[1]!.media = [
        { ref: `refused_doc${suffix}`, kind: "document", filename: "refused.pdf", mime_type: pdf,
          ...(availability ? { availability } : { availability: "ready" as const, byte_size: 16, expires_at }) },
        { ref: `ready_doc${suffix}`, kind: "document", filename: "notes.txt", mime_type: "text/plain", availability: "ready", byte_size: text.length, expires_at }];
      input.input.documents = [
        { title: "refused.pdf", text: "REFUSED-BODY", message_id: "message_1", media_ref: `refused_doc${suffix}`, extraction: "complete" },
        { title: "notes.txt", text: "READY-BODY", message_id: "message_1", media_ref: `ready_doc${suffix}`, extraction: "complete" }];
    };
    const shown = () => f.prompts.map((prompt, i) => { const all = prompt + (f.contexts[i] ?? ""); return [all.includes("REFUSED-BODY"), all.includes("READY-BODY")]; });
    const follow = (id: string, previous: ExternalRelayRequest) => {
      const next = structuredClone(previous), last = next.input.conversation.at(-1)!;
      next.request_id = id;
      next.input.conversation.push({ ...last, id: `${id}_message`, reply_to: last.id, media: undefined, text: "What does it say?" });
      next.input.respond_to = `${id}_message`;
      return next;
    };
    try {
      list(f.raw);
      expect((await f.run(structuredClone(f.raw)))?.outcome).toBe("answered");
      expect(shown()).toEqual([[false, true]]);
      // The continued thread does not fetch the seen message again (a guest turn does).
      const second = follow("history_second", f.raw);
      if (refusal === "download_new_refs") list(second, "_again");
      const fetched = f.downloads.length;
      expect((await f.run(structuredClone(second)))?.outcome).toBe("answered");
      if (role !== "guest") expect(f.downloads).toHaveLength(fetched);
      const third = follow("history_third", second);
      expect((await f.run(structuredClone(third)))?.outcome).toBe("answered");
      expect(f.prompts).toHaveLength(3);
      expect(shown().map(([refused]) => refused)).toEqual([false, false, false]);
      const record = readConversations()[0];
      if (role !== "guest") {
        expect(record!.seen).toContain("message_1");
        expect(record!.withheldDocuments?.length ?? 0).toBe(availability ? 0 : 1);
      }
      if (record) { resetConversation(record); expect(readConversations()[0]!.withheldDocuments).toBeUndefined(); }
      expect((await f.run(follow("history_reset", third)))?.outcome).toBe("answered");
      expect(shown().at(-1)).toEqual([false, true]);
    } finally { await f.close(); }
  }, 30_000);

for (const engine of ["claude", "codex"] as const) for (const contextFile of [false, true])
  test(`owner/${engine}: trimmed ${contextFile ? "file" : "inline"} history retains photo rows and cursor through reset`, async () => {
    const f = await runnerCase("owner", engine, "valid", true);
    f.raw.input.conversation[1]!.text = "A".repeat(15000);
    f.raw.input.conversation[2]!.text = "B".repeat(15000);
    if (contextFile) {
      f.raw.input.instructions = "C".repeat(16000);
      f.raw.input.owner_instructions = "D".repeat(16000);
    } else {
      const older = f.raw.input.conversation[2]!;
      f.raw.input.conversation.splice(3, 0, ...Array.from({ length: 10 }, (_, i) => ({
        ...older, id: `recent_${i}`, sent_at: `2026-10-06T12:00:02.${i + 1}Z`, text: "Recent context", media: undefined,
      })));
    }
    const rows = (prompt: string) => JSON.parse(prompt.split("<conversation>\n")[1]!.split("\n</conversation>")[0]!) as ExternalRelayRequest["input"]["conversation"];
    const assertLinks = (prompt: string, context?: string) => {
      expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(MAX_STRUCTURED_TEXT_BYTES);
      expect(prompt.includes("<relay_context_file>")).toBe(contextFile);
      const sent = rows(contextFile ? context! : prompt);
      for (const message of f.raw.input.conversation) {
        const row = sent.find(row => row.id === message.id)!;
        expect(row).toBeDefined();
        expect(row.media).toEqual(message.media);
        expect(row.author).toEqual(message.author);
        expect(row.sent_at).toBe(message.sent_at);
        expect(row.reply_to).toBe(message.reply_to);
      }
      expect(sent.find(row => row.id === "message_1")!.text).toBe(contextFile
        ? f.raw.input.conversation.find(message => message.id === "message_1")!.text
        : "[Earlier text omitted; attachments retained]");
    };
    try {
      requestSchema.parse(f.raw);
      expect((await f.run(f.raw))?.outcome).toBe("answered");
      const first = [...f.downloads];
      expect(first).toEqual(["photo_3", "photo_0", "photo_2", "photo_1"]);
      const firstSeen = readConversations()[0]!.seen;
      const next = structuredClone(f.raw); next.request_id = "history_trim_next";
      next.input.conversation.push({ ...next.input.conversation.at(-1)!, id: "message_4", reply_to: "message_3", media: undefined, text: "Continue." });
      next.input.respond_to = "message_4";
      expect((await f.run(next))?.outcome).toBe("answered");
      expect(f.downloads.slice(first.length).filter(ref => first.includes(ref))).toEqual([]);
      expect(f.downloads).toEqual(first);
      assertLinks(f.prompts[0]!, f.contexts[0]);
      expect(firstSeen).toEqual(expect.arrayContaining(f.raw.input.conversation.filter(message => !contextFile || message.media?.length).map(message => message.id)));
      next.request_id = "history_trim_third";
      expect((await f.run(next))?.outcome).toBe("answered");
      expect(f.downloads).toEqual(first);
      resetConversation(readConversations()[0]!);
      next.request_id = "history_trim_reset";
      expect((await f.run(next))?.outcome).toBe("answered");
      expect(f.downloads.slice(first.length)).toHaveLength(4);
      expect(new Set(f.downloads.slice(first.length))).toEqual(new Set(first));
      assertLinks(f.prompts[3]!, f.contexts[3]);
      next.request_id = "history_trim_reset_again";
      expect((await f.run(next))?.outcome).toBe("answered");
      expect(f.downloads).toHaveLength(8);
      next.request_id = "history_trim_reset_third";
      expect((await f.run(next))?.outcome).toBe("answered");
      expect(f.downloads).toHaveLength(8);
    } finally { await f.close(); }
  }, 30_000);

for (const role of ["owner", "group", "guest"] as const) for (const mediaOnly of [false, true])
  test(`${role}/codex-cloud: refused media ${mediaOnly ? "gets a reason" : "preserves the text answer"}`, async () => {
    const f = await runnerCase(role, "codex-cloud");
    for (const message of f.raw.input.conversation) {
      message.media = message.media?.map(media => ({ ...media, availability: "unsupported_type", mime_type: "image/gif" }));
      if (message.id === f.raw.input.respond_to) message.text = mediaOnly ? "" : "Answer this text";
    }
    f.raw.input.request_text = null;
    try {
      const result = await f.run(f.raw);
      expect(result).toMatchObject({ outcome: "answered", answer: { text: mediaOnly
        ? "Media could not be read: unsupported media type. Send a JPEG/PNG image or a text request." : "Done." } });
      expect(f.downloads).toEqual([]); expect(f.paths).toEqual([]);
      expect(f.cloudCalls()).toBe(mediaOnly ? 0 : 1);
      if (!mediaOnly) {
        const media = JSON.parse(f.prompts[0]!.split("<inbound_media>")[1]!.split("</inbound_media>")[0]!);
        expect(media.every((item: { readable: boolean }) => item.readable === false)).toBe(true);
      }
    } finally { await f.close(); }
  });

const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const documentPositions = { trigger: "message_3", "replied-to": "message_0", history: "message_2" } as const;
type DocumentListing = { ref: string; mime_type?: string; local_path?: string; readable?: false; reason?: string };
const listing = (prompt: string) => JSON.parse(prompt.split("<inbound_media>")[1]!.split("</inbound_media>")[0]!) as DocumentListing[];
/** A PNG sent as a file, a PDF with extraction, a text file, an oversize file, a GIF and an XLSX, on one message. */
async function documentClaim(role: Role, engine: "claude" | "codex" | "codex-cloud", position: keyof typeof documentPositions, options: { png?: boolean; features?: "negotiated" | "unnegotiated" } = {}) {
  const png = await (await import("sharp")).default({ create: { width: 2, height: 2, channels: 3, background: "blue" } }).png().toBuffer();
  const served: Record<string, ServedFile> = {
    doc_png: { bytes: png, type: "image/png" },
    doc_pdf: { bytes: validPdf(), type: "application/pdf" },
    doc_text: { bytes: Buffer.from("Plain notes\n"), type: "text/plain" },
    // The service serves an opaque original as application/octet-stream.
    doc_xlsx: { bytes: Buffer.from([80, 75, 3, 4, 20, 0]), type: "application/octet-stream" },
  };
  const f = await runnerCase(role, engine, "valid", false, served);
  const ready = (ref: string, mime: string, filename: string) => ({ ref, kind: "document" as const, availability: "ready" as const,
    filename, mime_type: mime, byte_size: served[ref]?.bytes.length ?? 64, expires_at: "2099-01-01T00:00:00Z" });
  const messageId = documentPositions[position];
  for (const message of f.raw.input.conversation) delete message.media;
  f.raw.input.conversation.find(message => message.id === messageId)!.media = [
    ...(options.png === false ? [] : [ready("doc_png", "image/png", "diagram.png")]),
    ready("doc_pdf", "application/pdf", "paper.pdf"),
    ready("doc_text", "text/plain", "notes.txt"),
    { ref: "doc_large", kind: "document", availability: "too_large", filename: "scan.pdf", mime_type: "application/pdf", expires_at: "2099-01-01T00:00:00Z" },
    ready("doc_gif", "image/gif", "animation.gif"),
    ready("doc_xlsx", XLSX, "budget.xlsx"),
  ];
  f.raw.input.documents = [
    { title: "paper.pdf", text: "Quarterly figures", message_id: messageId, media_ref: "doc_pdf", extraction: "complete" },
    { title: "budget.xlsx", text: "", message_id: messageId, media_ref: "doc_xlsx", extraction: "unavailable" },
  ];
  f.raw.features!.push("relay_media_any_document", ...(options.features === "unnegotiated" ? [] : ["relay_history_documents"]));
  return f;
}

for (const role of ["owner", "group", "guest"] as const) for (const position of ["trigger", "replied-to", "history"] as const)
  for (const engine of ["claude", "codex"] as const)
    test(`${role}/${engine}: documents on the ${position} message reach the relay model`, async () => {
      const f = await documentClaim(role, engine, position);
      if (role === "guest") {
        const trigger = f.raw.input.conversation.find(message => message.id === f.raw.input.respond_to)!;
        trigger.author.key = "guest_requester";
        f.raw.input.requester = { key: trigger.author.key, is_owner: false, is_anonymous_admin: false,
          is_admin: false, can_restrict_members: false, can_delete_messages: false };
      }
      const local = role === "owner";
      try {
        const result = await f.run(f.raw);
        expect(result).toMatchObject({ outcome: "answered", answer: { text: "Done." } });
        expect(f.completions).toEqual([result]);
        // Only a local owner run opens a path; restricted runs get images and extracted text.
        expect(f.downloads).toEqual(local ? ["doc_png", "doc_pdf", "doc_text", "doc_xlsx"] : ["doc_png", "doc_pdf"]);
        const prompt = f.prompts.find(text => text.includes("<inbound_media>"))!;
        const items = listing(prompt);
        expect(items.map(item => item.ref)).toEqual(["doc_png", "doc_pdf", "doc_text", "doc_large", "doc_gif", "doc_xlsx"]);
        const reasons = Object.fromEntries(items.map(item => [item.ref, item.local_path ? "local_path" : `${item.readable}:${item.reason}`]));
        expect(reasons).toEqual({ doc_png: "local_path", doc_pdf: "local_path",
          doc_text: local ? "local_path" : "false:no_file_access", doc_large: "false:too_large",
          doc_gif: "false:unsupported_media_type", doc_xlsx: local ? "local_path" : "false:no_file_access" });
        expect(items.find(item => item.ref === "doc_xlsx")!.mime_type).toBe(XLSX);
        expect(items.find(item => item.ref === "doc_png")!.mime_type).toBe("image/png");
        expect(prompt).toContain("Quarterly figures");
        // The image sent as a file reaches a restricted model as one native image.
        if (!local) expect(f.frames.map(frame => engine === "claude" ? frame.blocks : frame.images.length)).toEqual([1]);
        expect(f.paths.length).toBeGreaterThan(0);
        for (const file of f.paths) expect(fs.existsSync(file)).toBe(false);
      } finally { await f.close(); }
    }, 30_000);

for (const role of ["owner", "group", "guest"] as const) for (const position of ["trigger", "replied-to", "history"] as const)
  test(`${role}/codex-cloud: documents on the ${position} message are handed off or listed as unreadable`, async () => {
    const withImage = await documentClaim(role, "codex-cloud", position);
    try {
      // Cloud cannot inspect an image, including one sent as a file.
      expect(await withImage.run(withImage.raw)).toMatchObject({ outcome: "declined", reason: "handoff" });
      expect(withImage.downloads).toEqual([]);
      expect(withImage.cloudCalls()).toBe(0);
    } finally { await withImage.close(); }
    const f = await documentClaim(role, "codex-cloud", position, { png: false });
    f.raw.request_id = `${f.raw.request_id}_without_image`;
    try {
      const result = await f.run(f.raw);
      if (role === "guest") {
        expect(result).toMatchObject({ outcome: "declined", reason: "handoff" });
        expect(f.downloads).toEqual([]);
        return;
      }
      expect(result).toMatchObject({ outcome: "answered", answer: { text: "Done." } });
      expect(f.cloudCalls()).toBe(1);
      expect(f.downloads).toEqual(["doc_pdf"]);
      const items = listing(f.prompts[0]!);
      expect(items.filter(item => item.reason === "no_file_access").map(item => item.ref)).toEqual(["doc_text", "doc_xlsx"]);
      expect(f.prompts[0]).toContain("Quarterly figures");
      for (const file of f.paths) expect(fs.existsSync(file)).toBe(false);
    } finally { await f.close(); }
  }, 30_000);

for (const role of ["owner", "group", "guest"] as const) for (const mode of ["unnegotiated", "unnegotiated_extraction", "malformed"] as const)
  test(`${role}: history documents ${mode} keep the claim's existing admission`, async () => {
    const f = await documentClaim(role, "claude", "history", { features: mode === "malformed" ? "negotiated" : "unnegotiated" });
    if (mode === "unnegotiated") f.raw.input.documents = [];
    if (mode === "malformed") {
      f.raw.input.conversation[2]!.media!.push({ ref: "doc_bad", kind: "document", availability: "ready", filename: "../escape.pdf",
        mime_type: "application/pdf", byte_size: 64, expires_at: "2099-01-01T00:00:00Z" });
      f.raw.input.documents.push({ title: "escape.pdf", text: "Escaped", message_id: "message_2", media_ref: "doc_bad", extraction: "complete" });
    }
    const log = spyOn(console, "info").mockImplementation(() => {});
    try {
      const result = await f.run(f.raw);
      const drops = log.mock.calls.filter(call => call[0] === "External relay history media dropped").map(call => JSON.parse(call[1] as string));
      if (mode === "unnegotiated_extraction") {
        // An older install read a history extraction the same way.
        expect(result).toMatchObject({ outcome: "declined", reason: "invalid_request" });
        expect(f.downloads).toEqual([]);
        expect(f.prompts).toEqual([]);
        return;
      }
      expect(result).toMatchObject({ outcome: "answered", answer: { text: "Done." } });
      if (mode === "unnegotiated") {
        expect(f.downloads).toEqual([]);
        expect(drops.length).toBeGreaterThan(0);
        expect(drops.every(drop => drop.entryIndex === 2 && drop.count === 1 && Object.keys(drop).length === 3)).toBe(true);
        expect(f.prompts.join()).not.toContain("doc_pdf");
      } else {
        expect(f.downloads).toContain("doc_pdf");
        expect(f.downloads).not.toContain("doc_bad");
        expect(drops).toEqual(expect.arrayContaining([{ request: f.raw.request_id, entryIndex: 2, count: 1 }, { request: f.raw.request_id, documentIndex: 2, count: 1 }]));
        expect(f.prompts.join()).not.toContain("doc_bad");
        expect(f.prompts.join()).not.toContain("Escaped");
      }
    } finally { log.mockRestore(); await f.close(); }
  }, 30_000);

for (const role of ["owner", "group"] as const)
  test(`${role}: history documents without relay_history_media stay out of a non-guest claim`, async () => {
    // Guest delivery has history without relay_history_media (the cases above);
    // a non-guest request needs it, so the document feature alone admits nothing.
    const f = await documentClaim(role, "claude", "history");
    f.raw.features = f.raw.features!.filter(feature => feature !== "relay_history_media");
    expect(f.raw.features).toContain("relay_history_documents");
    const refused = structuredClone(f.raw);
    f.raw.request_id = `${f.raw.request_id}_without_extraction`;
    f.raw.input.documents = [];
    const log = spyOn(console, "info").mockImplementation(() => {});
    try {
      // A history extraction is refused as before the feature existed.
      expect(await f.run(refused)).toMatchObject({ outcome: "declined", reason: "invalid_request" });
      expect(f.downloads).toEqual([]);
      expect(f.prompts).toEqual([]);
      const result = await f.run(f.raw);
      expect(result).toMatchObject({ outcome: "answered", answer: { text: "Done." } });
      expect(f.downloads).toEqual([]);
      expect(f.prompts.join()).not.toContain("doc_pdf");
      expect(f.prompts.join()).not.toContain("<inbound_media>");
    } finally { log.mockRestore(); await f.close(); }
  }, 30_000);

for (const role of ["owner", "group", "guest"] as const)
  test(`${role}/claude: twelve history documents on three messages all reach the relay model`, async () => {
    // Two PNGs sent as files and two PDFs with extraction on each of three history messages.
    const png = await (await import("sharp")).default({ create: { width: 2, height: 2, channels: 3, background: "green" } }).png().toBuffer();
    const refs = (message: number) => [0, 1, 2, 3].map(item => `history_${message}_${item}`);
    const served: Record<string, ServedFile> = Object.fromEntries([0, 1, 2].flatMap(refs).map(ref =>
      [ref, Number(ref.at(-1)) < 2 ? { bytes: png, type: "image/png" } : { bytes: validPdf(), type: "application/pdf" }]));
    const f = await runnerCase(role, "claude", "valid", false, served);
    const document = (ref: string) => ({ ref, kind: "document" as const, availability: "ready" as const, filename: `${ref}.${served[ref]!.type === "image/png" ? "png" : "pdf"}`,
      mime_type: served[ref]!.type, byte_size: served[ref]!.bytes.length, expires_at: "2099-01-01T00:00:00Z" });
    for (const message of f.raw.input.conversation) delete message.media;
    f.raw.input.conversation.unshift({ ...f.raw.input.conversation[1]!, id: "message_oldest", sent_at: "2026-10-06T11:59:00Z" });
    const historyIds = ["message_oldest", "message_1", "message_2"];
    historyIds.forEach((id, message) => { f.raw.input.conversation.find(entry => entry.id === id)!.media = refs(message).map(document); });
    f.raw.input.documents = historyIds.flatMap((id, message) => refs(message).slice(2).map(ref =>
      ({ title: `${ref}.pdf`, text: `Extracted ${ref}`, message_id: id, media_ref: ref, extraction: "complete" as const })));
    f.raw.features!.push("relay_history_documents");
    try {
      const result = await f.run(f.raw);
      expect(result).toMatchObject({ outcome: "answered", answer: { text: "Done." } });
      // Newest history message first, every document downloaded once.
      const ordered = [...refs(2), ...refs(1), ...refs(0)];
      expect(f.downloads).toEqual(ordered);
      const prompt = f.prompts.find(text => text.includes("<inbound_media>"))!;
      const items = listing(prompt);
      expect(items.map(item => item.ref)).toEqual(ordered);
      expect(items.every(item => typeof item.local_path === "string" && item.readable === undefined)).toBe(true);
      for (const ref of ordered.filter(ref => served[ref]!.type === "application/pdf")) expect(prompt).toContain(`Extracted ${ref}`);
      // A restricted model sees the six images sent as files natively.
      if (role !== "owner") expect(f.frames.map(frame => frame.blocks)).toEqual([6]);
      for (const file of f.paths) expect(fs.existsSync(file)).toBe(false);
    } finally { await f.close(); }
  }, 60_000);

for (const role of ["owner", "group", "guest"] as const)
  test(`${role}/claude: a history document past the service's text budget arrives without extraction and is still admitted`, async () => {
    // The service lists every document in media[] but sends text in documents[]
    // only within its extraction budget: over_budget.pdf and over_budget.png have none.
    const png = await (await import("sharp")).default({ create: { width: 2, height: 2, channels: 3, background: "white" } }).png().toBuffer();
    const served: Record<string, ServedFile> = { within_pdf: { bytes: validPdf(), type: "application/pdf" },
      over_pdf: { bytes: validPdf(), type: "application/pdf" }, over_png: { bytes: png, type: "image/png" } };
    const f = await runnerCase(role, "claude", "valid", false, served);
    const document = (ref: string, filename: string) => ({ ref, kind: "document" as const, availability: "ready" as const, filename,
      mime_type: served[ref]!.type, byte_size: served[ref]!.bytes.length, expires_at: "2099-01-01T00:00:00Z" });
    for (const message of f.raw.input.conversation) delete message.media;
    f.raw.input.conversation[2]!.media = [document("within_pdf", "within_budget.pdf"), document("over_pdf", "over_budget.pdf")];
    f.raw.input.conversation[1]!.media = [document("over_png", "over_budget.png")];
    f.raw.input.documents = [{ title: "within_budget.pdf", text: "Within the text budget", message_id: "message_2", media_ref: "within_pdf", extraction: "complete" }];
    f.raw.features!.push("relay_history_documents");
    const log = spyOn(console, "info").mockImplementation(() => {});
    try {
      const result = await f.run(f.raw);
      expect(result).toMatchObject({ outcome: "answered", answer: { text: "Done." } });
      expect(log.mock.calls.filter(call => call[0] === "External relay history media dropped")).toEqual([]);
      const local = role === "owner";
      // A local owner run downloads the original under the lease and reads it by path.
      expect(f.downloads).toEqual(local ? ["within_pdf", "over_pdf", "over_png"] : ["within_pdf", "over_png"]);
      const prompt = f.prompts.find(text => text.includes("<inbound_media>"))!;
      const items = Object.fromEntries(listing(prompt).map(item => [item.ref, item.local_path ? "local_path" : `${item.readable}:${item.reason}`]));
      // A restricted run has no file tools: the PDF without text is listed as unreadable, never dropped.
      expect(items).toEqual({ within_pdf: "local_path", over_pdf: local ? "local_path" : "false:no_file_access", over_png: "local_path" });
      expect(prompt).toContain("Within the text budget");
      if (!local) expect(f.frames.map(frame => frame.blocks)).toEqual([1]);
      for (const file of f.paths) expect(fs.existsSync(file)).toBe(false);
    } finally { log.mockRestore(); await f.close(); }
  }, 30_000);
