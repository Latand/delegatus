import { fakeAudioSession } from "@/test-helpers/audioSession";
import { afterAll, afterEach, beforeEach, expect, jest, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OfficialVoiceCompanionAdapter } from "./liveAdapter";
import { INITIAL_COMPANION_STATE, reduceCompanion } from "./reducer";
import type { CompanionEvent } from "./contract";
import type { MediaCallbacks, CompanionMedia } from "./media";
import { FakeLiveProvider } from "./fakeProvider";
import { CompanionBoardReads } from "./boardReads";

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

const root = fs.mkdtempSync(path.join(os.tmpdir(), "voice-adapter-"));
process.env.LLV_STATE_DIR = path.join(root, "state");
process.env.XDG_CONFIG_HOME = path.join(root, "config");
process.env.OPENAI_API_KEY = "";
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

function fixture(extra: ConstructorParameters<typeof OfficialVoiceCompanionAdapter>[0] = {}) {
  let callbacks!: MediaCallbacks;
  let opens = 0, closes = 0, muted = false, interrupts = 0;
  const requests: Record<string, unknown>[] = [];
  let serverEvents: CompanionEvent[] = [];
  let usage: import("./contract").CompanionUsage | undefined;
  let contextFailures = 0;
  let pollsFail = false;
  let pollCount = 0;
  let contextGate: { promise: Promise<Response>; release: (response: Response) => void } | null = null;
  let servedProject: string | null = null;
  let seq = 0;
  const event = (payload: Record<string, unknown>) => ({ ...payload, sessionId: "fixture-session", version: 1, generation: 1, seq: ++seq, eventId: `event-${seq}`, atMs: seq }) as CompanionEvent;
  const media: CompanionMedia = { open: async () => { opens++; return "v=0"; }, answer: async () => { callbacks.connection("connected"); }, mute: value => { muted = value; },
    interrupt: () => { interrupts++; }, close: async () => { closes++; } };
  let clock = 0;
  const adapter = new OfficialVoiceCompanionAdapter({ pollMs: 100_000, now: () => clock, media: cb => { callbacks = cb; return media; }, ...extra,
    fetch: (async (_url, init) => {
      if (!init?.body) pollCount++;
      if (!init?.body && pollsFail) throw new TypeError("Failed to fetch");
      if (!init?.body) return String(_url).includes("view=transcript") ? Response.json({ entries: [], truncated: false, usage }) : Response.json({ events: serverEvents, usage });
      const body = JSON.parse(String(init.body)); requests.push(body);
      if (body.action === "context") {
        if (contextFailures-- > 0) return Response.json({ code: "COMPANION_UNAVAILABLE" }, { status: 503 });
        servedProject = body.project;
        if (contextGate) { const held = contextGate; contextGate = null; return held.promise; }
      }
      if (body.action === "start") { servedProject = body.project; serverEvents = [event({ type: "session.ready", mode: "official-realtime" })]; return Response.json({ sessionId: "fixture-session", sdp: "fake-answer" }); }
      if (body.action === "close") serverEvents.push(event({ type: "session.closed", reason: "operator", incomplete: false }));
      return Response.json({ ok: true });
    }) as typeof fetch });
  return { adapter, requests, media, event, holdContextOnce: () => {
    let release!: (response: Response) => void;
    const promise = new Promise<Response>(resolve => { release = resolve; });
    contextGate = { promise, release };
    return (failed = false) => release(failed ? Response.json({ code: "COMPANION_UNAVAILABLE" }, { status: 503 }) : Response.json({ ok: true }));
  }, failContextOnce: () => { contextFailures = 1; }, failPolls: () => { pollsFail = true; }, healPolls: () => { pollsFail = false; }, get servedProject() { return servedProject; }, usage: (value: import("./contract").CompanionUsage) => { usage = value; }, push: (value: CompanionEvent) => serverEvents.push(value), advance: (ms: number) => { clock += ms; jest.advanceTimersByTime(ms); }, get callbacks() { return callbacks; }, get pollCount() { return pollCount; },
    get opens() { return opens; }, get closes() { return closes; }, get muted() { return muted; }, get interrupts() { return interrupts; } };
}
test("audio session covers the companion Talk tap and releases after failure or close", async () => {
  const { session, changes, restore } = fakeAudioSession();
  const taps: string[] = [];
  const f = fixture({ cues: { ...countingCues().cues, prepare() { taps.push(session.type); } } });
  const open = f.media.open;
  try {
    f.media.open = async () => { throw new Error("MICROPHONE_REFUSED"); };
    await expect(f.adapter.start({ project: "fixture", locale: "uk" })).rejects.toThrow();
    expect(session.type).toBe("ambient");
    f.media.open = open;
    await f.adapter.start({ project: "fixture", locale: "uk" });
    expect(taps).toEqual(["play-and-record", "play-and-record"]);
    expect(session.type).toBe("play-and-record");
    await f.adapter.close();
    expect(changes).toEqual(["auto", "play-and-record", "ambient", "play-and-record", "ambient"]);
  } finally { await f.adapter.dispose(); restore(); }
});

test("media starts on request, mouth follows played output, microphone echo preserves playback, and awaited hangup releases media", async () => {
  const f = fixture();
  let state = INITIAL_COMPANION_STATE;
  const events: CompanionEvent[] = [];
  const unsubscribe = f.adapter.subscribe(event => { events.push(event); state = reduceCompanion(state, event); });
  expect(f.opens).toBe(0);
  await f.adapter.start({ project: "fixture", locale: "uk" });
  expect(state.phase).toBe("idle");
  f.callbacks.playback({ rms: 0.7, playedMs: 80, speaking: true });
  expect(state.mouth).toBe(0.7);
  f.callbacks.input(true);
  expect(state.mouth).toBe(0.7);
  expect(f.interrupts).toBe(0);
  expect(events.some(event => event.type === "playback.stopped" && event.reason === "interrupted")).toBe(false);
  await f.adapter.command({ type: "mute", muted: true });
  expect(f.muted).toBe(true);
  await f.adapter.close();
  expect(f.closes).toBeGreaterThan(0);
  expect(state.closure).toEqual({ reason: "operator", incomplete: false });
  expect(f.requests.filter(row => row.action === "start")).toHaveLength(1);
  // The browser's own zone travels with the start; the server resolves the call's clock from it.
  expect(f.requests.find(row => row.action === "start")?.timeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
  expect(JSON.stringify(f.requests)).not.toContain("api_key");
  unsubscribe();
});

test("a server-admitted Live proposal is displayed with missing input and remains pending during partial duplex speech", async () => {
  const f = fixture();
  let state = INITIAL_COMPANION_STATE;
  f.adapter.subscribe(event => { state = reduceCompanion(state, event); });
  await f.adapter.start({ project: "fixture", locale: "en" });
  const proposal = { proposalId: "proposal", callId: "call", sourceItemId: "delegation", instruction: "Review the plan", authority: "live-model",
    recipient: { project: "fixture", conversationId: "conversation_fixture", seatEpoch: 1, engine: "claude" } };
  f.push(f.event({ type: "delegation.tool.called", callId: "call", sourceItemId: "delegation", instruction: "Review the plan" }));
  f.push(f.event({ type: "delegation.confirmation.required", proposal }));
  await f.adapter.command({ type: "mute", muted: false });
  expect(state.delegation?.stage).toBe("awaiting-confirmation");
  f.push(f.event({ type: "transcript.snapshot", speaker: "operator", itemId: "fragment", text: "and please", final: false }));
  await f.adapter.command({ type: "mute", muted: false });
  expect(state.delegation?.stage).toBe("awaiting-confirmation");
  f.push(f.event({ type: "session.closed", reason: "tool", incomplete: false }));
  await f.adapter.command({ type: "mute", muted: false });
  expect(state.closure).toEqual({ reason: "tool", incomplete: false });
  await f.adapter.close();
});

test("microphone refusal produces a normalized plain error and no mint", async () => {
  const f = fixture();
  f.media.open = async () => { throw new Error("MICROPHONE_REFUSED"); };
  const events: CompanionEvent[] = [];
  f.adapter.subscribe(event => events.push(event));
  await expect(f.adapter.start({ project: "fixture", locale: "en" })).rejects.toThrow("MICROPHONE_REFUSED");
  expect(f.requests.filter(row => row.action === "start")).toHaveLength(0);
  expect(events.at(-1)).toMatchObject({ type: "error", code: "MICROPHONE_REFUSED" });
  await f.adapter.close();
});

test("a confirmed delivery receives its correlated card after hangup without opening more media", async () => {
  const f = fixture();
  const events: CompanionEvent[] = [];
  let state = INITIAL_COMPANION_STATE;
  f.adapter.subscribe(event => { events.push(event); state = reduceCompanion(state, event); });
  await f.adapter.start({ project: "fixture", locale: "en" });
  const delivery = { proposalId: "proposal", callId: "call", clientMessageId: "voice-fixture", operationId: "operation",
    recipient: { project: "fixture", conversationId: "conversation_fixture", seatEpoch: 1, engine: "claude" } };
  for (const row of [delivery, { ...delivery, callId: "call-next", proposalId: "proposal-next", clientMessageId: "voice-next", operationId: "operation-next" }]) {
    f.push(f.event({ type: "delegation.tool.called", callId: row.callId, sourceItemId: "delegation", instruction: "Review the plan" }));
    f.push(f.event({ type: "delegation.confirmation.required", proposal: { ...row, instruction: "Review the plan", sourceItemId: "delegation", authority: "live-model" } }));
    f.push(f.event({ type: "delegation.confirmed", proposalId: row.proposalId, via: "tap" }));
    f.push(f.event({ type: "delegation.tool.result", callId: row.callId, result: { status: "queued", delivery: row } }));
  }
  await f.adapter.command({ type: "mute", muted: false });
  await f.adapter.close();
  f.push(f.event({ type: "orchestrator.answer", delivery, reportId: "report", status: "result", text: "The plan is ready." }));
  await f.adapter.refresh();
  expect(events.at(-1)).toMatchObject({ type: "orchestrator.answer", reportId: "report" });
  expect(state.deliveryCards.find(row => row.delivery?.clientMessageId === delivery.clientMessageId)?.answer?.text).toBe("The plan is ready.");
  expect(state.delegation?.stage).toBe("queued");
  expect(f.opens).toBe(1);
  expect(f.requests.filter(row => row.action === "start")).toHaveLength(1);
  await f.adapter.dispose();
});

test("operator hang-up and audio refusal keep their close semantics during poll failures", async () => {
  const f = fixture({ pollMs: 500 });
  const events: CompanionEvent[] = [];
  f.adapter.subscribe(event => events.push(event));
  await f.adapter.start({ project: "fixture", locale: "en" });
  f.failPolls();
  f.advance(600);
  await f.adapter.close();
  expect(events.some(event => event.type === "error" && event.code === "CONNECTION_LOST")).toBe(false);
  expect(f.requests.filter(row => row.action === "close")).toEqual([{ action: "close", sessionId: "fixture-session" }]);
  /* An operator's own hang-up of the next call carries no reason. */
  f.healPolls();
  await f.adapter.start({ project: "fixture", locale: "en" });
  await f.adapter.close();
  expect(f.requests.filter(row => row.action === "close").at(-1)).toEqual({ action: "close", sessionId: "fixture-session" });
  /* A microphone or audio refusal is no drop. */
  await f.adapter.start({ project: "fixture", locale: "en" });
  f.callbacks.lost("AUDIO_REFUSED");
  await f.adapter.close();
  expect(f.requests.filter(row => row.action === "close").at(-1)).toEqual({ action: "close", sessionId: "fixture-session" });
  await f.adapter.dispose();
});

/** Every cue the adapter asked for, in order. */
function countingCues() {
  const played: string[] = [];
  return { played, cues: { prepare: () => { played.push("prepare"); }, connect: () => { played.push("connect"); }, disconnect: () => { played.push("disconnect"); }, timer: () => { played.push("timer"); }, dispose: () => { played.push("dispose"); } } };
}
const heard = (played: string[]) => played.filter(name => name === "connect" || name === "disconnect");

test("a connected session plays one connect cue and one disconnect cue, whichever way it ends", async () => {
  const endings: Array<[string, (f: ReturnType<typeof fixture>) => Promise<void>]> = [
    ["the operator hangs up", f => f.adapter.close()],
    ["the model ends it", async f => { f.push(f.event({ type: "session.closed", reason: "tool", incomplete: false })); await f.adapter.refresh(); }],
    ["the cap ends it", async f => { f.push(f.event({ type: "session.closed", reason: "cap", incomplete: false })); await f.adapter.refresh(); }],
    ["the provider errors", async f => { f.push(f.event({ type: "session.closed", reason: "error", incomplete: false })); await f.adapter.refresh(); }],
    ["the transport drops", async f => { f.push(f.event({ type: "session.closed", reason: "transport", incomplete: false })); await f.adapter.refresh(); }],
    ["the media is lost", async f => { f.callbacks.lost("PROVIDER_ERROR"); await f.adapter.close(); }],
    ["the server closes it and then the operator hangs up", async f => { f.push(f.event({ type: "session.closed", reason: "tool", incomplete: false })); await f.adapter.refresh(); await f.adapter.close(); }],
    ["the page leaves", f => f.adapter.dispose()],
  ];
  for (const [label, end] of endings) {
    const { played, cues } = countingCues();
    const f = fixture({ cues });
    await f.adapter.start({ project: "fixture", locale: "en" });
    expect(heard(played), `${label}: connected`).toEqual(["connect"]);
    await end(f);
    await f.adapter.close();
    expect(heard(played), label).toEqual(["connect", "disconnect"]);
  }
});

test("a fired timer the server reports plays the timer cue once, however often the poll returns", async () => {
  const { played, cues } = countingCues();
  const f = fixture({ cues });
  await f.adapter.start({ project: "fixture", locale: "en" });
  f.push(f.event({ type: "timer.fired", timerId: "vt_fixture" }));
  await f.adapter.refresh();
  await f.adapter.refresh();
  expect(played.filter(name => name === "timer")).toEqual(["timer"]);
  await f.adapter.close();
});

test("a start that never connects plays no cue, and two sessions in a row play two and two", async () => {
  const refused = countingCues();
  const f = fixture({ cues: refused.cues });
  f.media.open = async () => { throw new Error("MICROPHONE_REFUSED"); };
  await expect(f.adapter.start({ project: "fixture", locale: "en" })).rejects.toThrow("MICROPHONE_REFUSED");
  await f.adapter.close();
  expect(heard(refused.played)).toEqual([]);
  expect(refused.played).toContain("prepare");

  const twice = countingCues();
  const g = fixture({ cues: twice.cues });
  await g.adapter.start({ project: "fixture", locale: "en" });
  await g.adapter.close();
  await g.adapter.start({ project: "fixture", locale: "en" });
  await g.adapter.close();
  expect(heard(twice.played)).toEqual(["connect", "disconnect", "connect", "disconnect"]);
  /* A new Talk while one is live ends the first before the second connects. */
  const over = countingCues();
  const h = fixture({ cues: over.cues });
  await h.adapter.start({ project: "fixture", locale: "en" });
  await h.adapter.start({ project: "fixture", locale: "en" });
  expect(heard(over.played)).toEqual(["connect", "disconnect", "connect"]);
  await h.adapter.close();
  expect(heard(over.played)).toEqual(["connect", "disconnect", "connect", "disconnect"]);
});

/** What the call told the tab's shared audio, in order. */
function recordedAudio() {
  const log: string[] = [];
  return { log, audio: { connected: (on: boolean) => { log.push(on ? "lease" : "release"); }, speaking: (speaker: "operator" | "agent" | null) => { log.push(`speaking:${speaker}`); } } };
}

test("the call takes the voice lease when it connects and releases it once, whichever way it ends", async () => {
  const endings: Array<[string, (f: ReturnType<typeof fixture>) => Promise<void>]> = [
    ["the operator hangs up", f => f.adapter.close()],
    ["the media is lost", async f => { f.callbacks.lost("PROVIDER_ERROR"); await f.adapter.close(); }],
    ["the server closes it", async f => { f.push(f.event({ type: "session.closed", reason: "tool", incomplete: false })); await f.adapter.refresh(); await f.adapter.close(); }],
    ["the page leaves", f => f.adapter.dispose()],
  ];
  for (const [label, end] of endings) {
    const { log, audio } = recordedAudio();
    const f = fixture({ audio });
    expect(log, `${label}: nothing before the call`).toEqual([]);
    await f.adapter.start({ project: "fixture", locale: "en" });
    expect(log, `${label}: connected`).toEqual(["lease"]);
    await end(f);
    await f.adapter.close();
    expect(log, label).toEqual(["lease", "release"]);
  }
  /* A start that never connects holds nothing. */
  const refused = recordedAudio();
  const g = fixture({ audio: refused.audio });
  g.media.open = async () => { throw new Error("MICROPHONE_REFUSED"); };
  await expect(g.adapter.start({ project: "fixture", locale: "en" })).rejects.toThrow("MICROPHONE_REFUSED");
  await g.adapter.close();
  expect(refused.log).toEqual([]);
});

test("the call tells the shared audio when its voice is audible and when the operator speaks, and nothing once it ends", async () => {
  const { log, audio } = recordedAudio();
  const f = fixture({ audio });
  await f.adapter.start({ project: "fixture", locale: "en" });
  log.length = 0;
  f.callbacks.playback({ rms: 0.5, playedMs: 40, speaking: true });
  f.callbacks.playback({ rms: 0.5, playedMs: 80, speaking: true });
  expect(log).toEqual(["speaking:agent"]);
  /* The voice goes quiet while the operator talks: the operator is the one heard. */
  f.callbacks.input(true);
  f.callbacks.playback({ rms: 0, playedMs: 120, speaking: false });
  f.callbacks.input(false);
  expect(log).toEqual(["speaking:agent", "speaking:operator", "speaking:null"]);
  f.callbacks.playback({ rms: 0.4, playedMs: 200, speaking: true });
  log.length = 0;
  await f.adapter.close();
  expect(log).toEqual(["release"]);
  f.callbacks.playback({ rms: 0.4, playedMs: 240, speaking: true });
  expect(log).toEqual(["release"]);
  await f.adapter.dispose();
});

test("the operator speaking reaches the shared audio from the transcript poll, with the real media silent about its microphone", async () => {
  const { log, audio } = recordedAudio();
  const f = fixture({ audio });
  await f.adapter.start({ project: "fixture", locale: "en" });
  log.length = 0;
  /* No `input` callback ever fires: the poll alone says the operator is mid-sentence. */
  f.push(f.event({ type: "transcript.snapshot", speaker: "operator", itemId: "operator-1", text: "please", final: false }));
  await f.adapter.refresh();
  expect(log).toEqual(["speaking:operator"]);
  f.push(f.event({ type: "transcript.final", speaker: "operator", itemId: "operator-1", text: "please deploy" }));
  await f.adapter.refresh();
  expect(log).toEqual(["speaking:operator", "speaking:null"]);
  /* The voice talking over an open operator line is the one heard. */
  f.push(f.event({ type: "transcript.snapshot", speaker: "operator", itemId: "operator-2", text: "and", final: false }));
  await f.adapter.refresh();
  f.callbacks.playback({ rms: 0.5, playedMs: 40, speaking: true });
  expect(log.slice(2)).toEqual(["speaking:operator", "speaking:agent"]);
  await f.adapter.close();
  await f.adapter.dispose();
});

test("on the live-model backend the operator's line ends the hold: the next fragment, or a short quiet, and a held earcon plays 300 ms later", async () => {
  const { createEventLane } = await import("@/lib/audio/eventLane");
  const clock = { now: () => 0 };
  const log: string[] = [];
  const plays: Array<[string, number]> = [];
  const lane = createEventLane({
    timers: { now: () => clock.now(), schedule: (run, ms) => setTimeout(run, ms), cancel: handle => clearTimeout(handle as ReturnType<typeof setTimeout>) },
    lengthMs: () => 400,
    start: sound => { plays.push([sound, clock.now()]); return { cut: () => {} }; },
  });
  const audio = { connected: () => {}, speaking: (speaker: "operator" | "agent" | null) => { log.push(`speaking:${speaker}`); lane.setSpeaking(speaker !== null); } };
  const f = await served(audio);
  clock.now = f.now;
  /* The operator talks, and the voice answers: their line is finalized by the next fragment, as a snapshot, never a `transcript.final`. */
  await f.hears("please deploy it");
  expect(log).toEqual(["speaking:operator"]);
  lane.request({ sound: "released" });
  f.advance(100);
  expect(plays).toEqual([]);
  await f.says("on it");
  /* The operator's line is closed; the voice starts inside the 300 ms tail, which keeps the sound waiting. */
  expect(log).toEqual(["speaking:operator", "speaking:null"]);
  f.advance(100);
  f.callbacks.playback({ rms: 0.5, playedMs: 40, speaking: true });
  f.advance(1_000);
  expect(plays).toEqual([]);
  f.callbacks.playback({ rms: 0, playedMs: 400, speaking: false });
  expect(log).toEqual(["speaking:operator", "speaking:null", "speaking:agent", "speaking:null"]);
  const silent = f.now();
  f.advance(299);
  expect(plays).toEqual([]);
  f.advance(1);
  expect(plays).toEqual([["released", silent + 300]]);
  f.advance(1_000);

  /* An operator line left open by a silent backing turn stops holding after the quiet bound; polls that bring nothing new do not extend it. */
  log.length = 0;
  await f.hears("and then");
  expect(log).toEqual(["speaking:operator"]);
  lane.request({ sound: "reply" });
  f.advance(1_000);
  await f.adapter.refresh();
  expect(log).toEqual(["speaking:operator"]);
  f.advance(500);
  expect(log).toEqual(["speaking:operator", "speaking:null"]);
  const quiet = f.now();
  f.advance(300);
  expect(plays.map(play => play[0])).toEqual(["released", "reply"]);
  expect(plays[1]![1]).toBe(quiet + 300);
  await f.adapter.close();
  await f.adapter.dispose();
});

test("a start that fails after the voice was heard leaves no speaker behind, and a later call starts clean", async () => {
  const { log, audio } = recordedAudio();
  const f = fixture({ audio });
  f.media.answer = async () => { f.callbacks.connection("connected"); f.callbacks.playback({ rms: 0.5, playedMs: 40, speaking: true }); f.callbacks.input(true); };
  f.failPolls();
  await expect(f.adapter.start({ project: "fixture", locale: "en" })).rejects.toThrow();
  await f.adapter.close();
  /* Never connected: no lease, and no speaker for a later call's lease to inherit. */
  expect(log).toEqual([]);
  f.healPolls();
  f.media.answer = async () => { f.callbacks.connection("connected"); };
  await f.adapter.start({ project: "fixture", locale: "en" });
  expect(log).toEqual(["lease"]);
  await f.adapter.close();
  expect(log).toEqual(["lease", "release"]);
  await f.adapter.dispose();
});

/** The production adapter against the production session service, with fake media and a fake provider. */
async function served(audio?: import("./liveAdapter").CallAudio) {
  const { CompanionStorage } = await import("./storage");
  const { CompanionAdmission } = await import("./admission");
  const { CompanionLiveSessions } = await import("./liveSession");
  const storage = new CompanionStorage(); storage.updateSettings({ enabled: true });
  const admission = new CompanionAdmission(storage, { recipient: () => null, send: async () => { throw new Error("unexpected"); }, reports: () => [] });
  const provider = new FakeLiveProvider();
  const service = new CompanionLiveSessions(storage, admission, new CompanionBoardReads({ call: async () => ({}), projectFor: async () => "fixture", recipient: () => "conversation_fixture",
    resolveProject: current => current ?? "fixture", review: () => { throw new Error("REVIEW_NOT_FOUND"); }, frame: async () => { throw new Error("FRAME_NOT_FOUND"); } }),
    provider, { key: () => "synthetic-credential", timers: false, closeTimeoutMs: 20 });
  let callbacks!: MediaCallbacks;
  let clock = 1_000;
  const media: CompanionMedia = { open: async () => "v=0", answer: async () => { callbacks.connection("connected"); }, mute: () => {}, interrupt: () => {}, close: async () => {} };
  const adapter = new OfficialVoiceCompanionAdapter({ pollMs: 100_000, now: () => clock, ...(audio ? { audio } : {}), media: cb => { callbacks = cb; return media; },
    fetch: (async (url: string, init?: RequestInit) => {
      if (!init?.body) {
        const query = new URL(url, "http://127.0.0.1").searchParams;
        return Response.json({ events: await service.events(query.get("sessionId")!, Number(query.get("after"))) });
      }
      const body = JSON.parse(String(init.body));
      if (body.action === "start") return Response.json(await service.start(body), { status: 201 });
      if (body.action === "close") await (body.sessionId ? service.close(body.sessionId, body.reason, body.cause, body.episode) : service.closeRequest(body.requestId));
      if (body.action === "command") await service.command(body.sessionId, body.command);
      return Response.json({ ok: true });
    }) as typeof fetch });
  let state = INITIAL_COMPANION_STATE;
  adapter.subscribe(event => { state = reduceCompanion(state, event); });
  await adapter.start({ project: "fixture", locale: "en" });
  const sessionId = Object.keys(storage.read().sessions)[0];
  const providerId = storage.read().sessions[sessionId].providerId!;
  let at = 0;
  return {
    adapter, get state() { return state; }, get callbacks() { return callbacks; },
    advance(ms: number) { clock += ms; jest.advanceTimersByTime(ms); },
    now: () => clock,
    /** One operator fragment from the provider, then the next poll. */
    async hears(text: string) {
      at += 3_000;
      provider.replay(providerId, { type: "session.input_transcript.delta", event_id: `in-${at}`, delta: text, start_ms: at, end_ms: at + 400 });
      await service.drain(sessionId);
      await adapter.refresh();
    },
    /** One companion line from the provider, then the next poll; each starts after a display pause. */
    async says(text: string) {
      at += 3_000;
      provider.replay(providerId, { type: "session.output_transcript.delta", event_id: `out-${at}`, delta: text, start_ms: at, end_ms: at + 400 });
      await service.drain(sessionId);
      await adapter.refresh();
    },
    lines: () => state.lines.filter(line => line.speaker === "companion").map(line => [line.text, line.playback, line.playedMs]),
  };
}

test("played audio reaches its own line in any order: audio before text, text before audio, text after the audio stopped, the next answer and an explicit interruption", async () => {
  const f = await served();
  // Audio before its words: the mouth moves at once, and the line it belongs to plays when its words arrive.
  f.callbacks.playback({ speaking: true, rms: 0.6, playedMs: 0 });
  expect(f.state.mouth).toBe(0.6);
  await f.says("Hello, I can help with the board.");
  expect(f.lines()).toEqual([["Hello, I can help with the board.", "playing", null]]);
  f.callbacks.playback({ speaking: false, rms: 0, playedMs: 1_000 });
  f.advance(1500);
  expect(f.lines()).toEqual([["Hello, I can help with the board.", "played", null]]);
  expect(f.state.mouth).toBe(0);
  // The next answer, words first: its audio is its own and leaves the first line alone.
  f.advance(2_000);
  await f.says("The plan is ready.");
  expect(f.lines().at(-1)).toEqual(["The plan is ready.", "pending", null]);
  f.callbacks.playback({ speaking: true, rms: 0.4, playedMs: 0 });
  expect(f.lines().map(line => line[1])).toEqual(["played", "playing"]);
  f.callbacks.playback({ speaking: false, rms: 0, playedMs: 700 });
  f.advance(1500);
  expect(f.lines().map(line => line[1])).toEqual(["played", "played"]);
  // Words that arrive after their audio stopped are shown as played.
  f.advance(2_000);
  f.callbacks.playback({ speaking: true, rms: 0.5, playedMs: 0 });
  f.callbacks.playback({ speaking: false, rms: 0, playedMs: 900 });
  f.advance(1500);
  await f.says("Done.");
  expect(f.lines().map(line => line[1])).toEqual(["played", "played", "played"]);
  // An explicit interruption cuts audio whose words have not arrived; they arrive marked cut where it stopped.
  f.advance(2_000);
  f.callbacks.playback({ speaking: true, rms: 0.5, playedMs: 0 });
  f.callbacks.playback({ speaking: true, rms: 0.5, playedMs: 300 });
  await f.adapter.command({ type: "interrupt", responseId: "current" });
  expect(f.state.mouth).toBe(0);
  await f.says("Here is a long answer that was cut.");
  expect(f.lines().at(-1)).toEqual(["Here is a long answer that was cut.", "cut", 300]);
  f.callbacks.input(false);
  // A short pause inside one line continues that line's audio; nothing else takes it.
  f.advance(2_000);
  await f.says("First part. Second part.");
  f.callbacks.playback({ speaking: true, rms: 0.5, playedMs: 0 });
  f.callbacks.playback({ speaking: false, rms: 0, playedMs: 600 });
  f.advance(1_400);
  f.callbacks.playback({ speaking: true, rms: 0.5, playedMs: 0 });
  f.callbacks.playback({ speaking: true, rms: 0.5, playedMs: 200 });
  expect([f.lines().at(-1)![1], f.state.playedMs]).toEqual(["playing", 800]);
  f.callbacks.playback({ speaking: false, rms: 0, playedMs: 300 });
  f.advance(1500);
  expect(f.lines().map(line => line[1])).toEqual(["played", "played", "played", "cut", "played"]);
  // No line without words carries playback.
  expect(f.state.lines.filter(line => line.speaker === "companion" && !line.text)).toEqual([]);
  await f.adapter.dispose();
});

test("late words reach their own audio oldest first: a finished answer keeps its words when the next one is already playing, and an explicit interruption cuts only the next", async () => {
  for (const interrupt of [false, true]) {
    const f = await served();
    // Answer A plays and ends with no words yet; after a pause answer B starts.
    f.callbacks.playback({ speaking: true, rms: 0.5, playedMs: 0 });
    f.callbacks.playback({ speaking: false, rms: 0, playedMs: 900 });
    f.advance(2_000);
    f.callbacks.playback({ speaking: true, rms: 0.5, playedMs: 0 });
    f.callbacks.playback({ speaking: true, rms: 0.5, playedMs: 200 });
    await f.says("First answer.");
    await f.says("Second answer.");
    expect(f.lines()).toEqual([["First answer.", "played", null], ["Second answer.", "playing", null]]);
    expect(f.state.playedMs).toBe(200);
    if (interrupt) {
      await f.adapter.command({ type: "interrupt", responseId: "current" });
      expect(f.lines()).toEqual([["First answer.", "played", null], ["Second answer.", "cut", 200]]);
    } else {
      f.callbacks.playback({ speaking: false, rms: 0, playedMs: 700 });
  f.advance(1500);
      expect(f.lines().map(line => line[1])).toEqual(["played", "played"]);
    }
    await f.adapter.dispose();
  }
});

test("an explicit interruption during the next answer, before either answer's words arrive, leaves the earlier one played and the next one cut", async () => {
  const f = await served();
  f.callbacks.playback({ speaking: true, rms: 0.5, playedMs: 0 });
  f.callbacks.playback({ speaking: false, rms: 0, playedMs: 900 });
  f.advance(2_000);
  f.callbacks.playback({ speaking: true, rms: 0.5, playedMs: 0 });
  f.callbacks.playback({ speaking: true, rms: 0.5, playedMs: 250 });
  await f.adapter.command({ type: "interrupt", responseId: "current" });
  await f.says("First answer.");
  await f.says("Second answer.");
  expect(f.lines()).toEqual([["First answer.", "played", null], ["Second answer.", "cut", 250]]);
  await f.adapter.dispose();
});

test("finals in another order than the lines began change nothing: each line keeps the audio that played it", async () => {
  for (const order of [["a", "b"], ["b", "a"]]) {
    const f = fixture();
    let state = INITIAL_COMPANION_STATE;
    f.adapter.subscribe(event => { state = reduceCompanion(state, event); });
    await f.adapter.start({ project: "fixture", locale: "en" });
    f.callbacks.playback({ speaking: true, rms: 0.5, playedMs: 0 });
    f.callbacks.playback({ speaking: false, rms: 0, playedMs: 900 });
    f.advance(2_000);
    f.callbacks.playback({ speaking: true, rms: 0.5, playedMs: 0 });
    f.callbacks.playback({ speaking: true, rms: 0.5, playedMs: 200 });
    const line = (id: string, text: string, final: boolean, startMs: number) => f.event({ type: "transcript.snapshot", speaker: "companion", itemId: id, text, final, startMs, endMs: startMs + 400 });
    f.push(line("a", "First answer", false, 3_000));
    f.push(line("b", "Second answer", false, 6_000));
    await f.adapter.refresh();
    for (const id of order) f.push(id === "a" ? line("a", "First answer.", true, 3_000) : line("b", "Second answer.", true, 6_000));
    await f.adapter.refresh();
    const rows = () => state.lines.filter(row => row.speaker === "companion").map(row => [row.text, row.playback]);
    expect(rows()).toEqual([["First answer.", "played"], ["Second answer.", "playing"]]);
    await f.adapter.command({ type: "interrupt", responseId: "current" });
    expect(rows()).toEqual([["First answer.", "played"], ["Second answer.", "cut"]]);
    await f.adapter.dispose();
  }
});


test("paced chunk gaps from 600 to 1400 ms keep one played line even with microphone echo", async () => {
  const f = fixture();
  let state = INITIAL_COMPANION_STATE;
  const events: CompanionEvent[] = [];
  f.adapter.subscribe(event => { events.push(event); state = reduceCompanion(state, event); });
  await f.adapter.start({ project: "fixture", locale: "en" });
  let text = "First words.", timeline = 0;
  for (const gap of [600, 800, 1200, 1400]) {
    text += " More words.";
    f.push(f.event({ type: "transcript.snapshot", speaker: "companion", itemId: "paced-line", text, final: false, startMs: 0, endMs: timeline + 400 }));
    await f.adapter.refresh();
    f.callbacks.playback({ speaking: true, rms: 0.5, playedMs: 0 });
    f.callbacks.input(true);
    f.callbacks.playback({ speaking: true, rms: 0.5, playedMs: 400 });
    f.callbacks.playback({ speaking: false, rms: 0, playedMs: 400 });
    f.advance(gap); timeline += 400 + gap;
  }
  expect(state.lines.filter(line => line.speaker === "companion")).toHaveLength(1);
  expect(state.lines[0]).toMatchObject({ itemId: "paced-line", playback: "playing", text });
  f.advance(1500);
  expect(state.lines[0]).toMatchObject({ playback: "played" });
  expect(f.interrupts).toBe(0);
  expect(events.filter(event => event.type === "playback.stopped" && event.reason === "interrupted")).toEqual([]);
  await f.adapter.dispose();
});


test("a 300 ms output pause rests the mouth and keeps one playback until 1500 ms of silence", async () => {
  const f = fixture();
  const events: CompanionEvent[] = [];
  let state = INITIAL_COMPANION_STATE;
  f.adapter.subscribe(event => { events.push(event); state = reduceCompanion(state, event); });
  try {
    await f.adapter.start({ project: "fixture", locale: "en" });
    f.push(f.event({ type: "transcript.snapshot", speaker: "companion", itemId: "line", text: "First phrase. Next phrase.", final: true }));
    await f.adapter.refresh();
    f.callbacks.playback({ speaking: true, rms: 0.6, playedMs: 400 });
    f.callbacks.playback({ speaking: false, rms: 0, playedMs: 400 });
    f.advance(300);
    expect(state.mouth).toBe(0);
    expect(events.filter(event => event.type === "playback.stopped")).toHaveLength(0);
    f.callbacks.playback({ speaking: true, rms: 0.5, playedMs: 0 });
    f.callbacks.playback({ speaking: true, rms: 0.5, playedMs: 200 });
    expect(events.filter(event => event.type === "playback.started")).toHaveLength(1);
    expect(state.playedMs).toBe(600);
    f.callbacks.playback({ speaking: false, rms: 0, playedMs: 300 });
    f.advance(1499);
    expect(events.filter(event => event.type === "playback.stopped")).toHaveLength(0);
    f.advance(101);
    expect(events.filter(event => event.type === "playback.stopped")).toMatchObject([{ reason: "ended", playedMs: 700 }]);
  } finally { await f.adapter.dispose(); }
});


test("context changes during microphone start reach the minted session without another start or hangup", async () => {
  const f = fixture();
  let opened!: (sdp: string) => void;
  f.media.open = () => new Promise(resolve => { opened = resolve; });
  const started = f.adapter.start({ project: "first", locale: "en" });
  await Promise.resolve();
  await f.adapter.setProject("second");
  await f.adapter.setProject(null);
  opened("v=0");
  await started;
  expect(f.requests.filter(row => row.action === "context")).toEqual([{ action: "context", sessionId: "fixture-session", project: null }]);
  await f.adapter.setProject("third");
  expect(f.requests.at(-1)).toEqual({ action: "context", sessionId: "fixture-session", project: "third" });
  expect(f.requests.filter(row => row.action === "start")).toHaveLength(1);
  expect(f.requests.filter(row => row.action === "close")).toHaveLength(0);
  await f.adapter.dispose();
});


test("live and ended usage updates arrive even when no new persisted events were added", async () => {
  const f = fixture();
  let state = INITIAL_COMPANION_STATE;
  f.adapter.subscribe(event => { state = reduceCompanion(state, event); });
  try {
    await f.adapter.start({ project: "fixture", locale: "en" });
    const seen = state.seen;
    const usage = { callUsd: 0.19, callFinal: false, callIncomplete: false, month: "2026-10", monthUsd: 0.51, monthCapUsd: 20 };
    f.usage(usage);
    await f.adapter.refresh();
    expect(state.usage).toEqual(usage);
    expect(state.seen).toBe(seen);
    f.usage({ ...usage, callUsd: 0.4, callFinal: true, monthUsd: 0.72 });
    await f.adapter.close();
    expect(state.usage).toMatchObject({ callUsd: 0.4, callFinal: true, monthUsd: 0.72 });
    expect(state.phase).toBe("offline");
    f.usage({ ...usage, callUsd: 0.41, callFinal: true, monthUsd: 0.73 });
    await f.adapter.transcript();
    expect(state.usage).toMatchObject({ callUsd: 0.41, callFinal: true, monthUsd: 0.73 });
    /* Another retained call opened from the history keeps its usage in its own record. */
    f.usage({ ...usage, callUsd: 3.5, callFinal: true, monthUsd: 0.73 });
    expect(await f.adapter.transcript("earlier-call")).toMatchObject({ usage: { callUsd: 3.5 } });
    expect(state.usage).toMatchObject({ callUsd: 0.41 });
  } finally { await f.adapter.dispose(); }
});


test("a Codex call's usage updates carry its length and plan window, and an unchanged reading renders nothing", async () => {
  const f = fixture();
  let state = INITIAL_COMPANION_STATE;
  f.adapter.subscribe(event => { state = reduceCompanion(state, event); });
  try {
    await f.adapter.start({ project: "fixture", locale: "en" });
    const seen = state.seen;
    const plan = { type: "pro", primary: { usedPercent: 23, resetsAt: 2000000100, windowMinutes: 300 }, secondary: null, limitReached: false, observedAt: 1 };
    const usage = { backend: "codex" as const, callSeconds: 41, callFinal: false, plan, planStartPercent: 21 };
    f.usage(usage);
    await f.adapter.refresh();
    expect(state.usage).toEqual(usage);
    expect(state.seen).toBe(seen);
    const revision = state.revision;
    f.usage(structuredClone(usage));
    await f.adapter.refresh();
    expect(state.revision).toBe(revision);
    f.usage({ ...usage, callSeconds: 96, callFinal: true });
    await f.adapter.close();
    expect(state.usage).toMatchObject({ callSeconds: 96, callFinal: true });
    expect(state.phase).toBe("offline");
    f.usage({ ...usage, callSeconds: 96, callFinal: true, plan: { ...plan, primary: { ...plan.primary, usedPercent: 24 } } });
    await f.adapter.transcript();
    expect(state.usage).toMatchObject({ callSeconds: 96, callFinal: true, plan: { primary: { usedPercent: 24 } } });
  } finally { await f.adapter.dispose(); }
});

test("a start refused at the plan limit names its reset; a call the limit ended says so", async () => {
  let state = INITIAL_COMPANION_STATE;
  const media: CompanionMedia = { open: async () => "v=0", answer: async () => {}, mute: () => {}, interrupt: () => {}, close: async () => {} };
  const refused = new OfficialVoiceCompanionAdapter({ pollMs: 100_000, media: () => media,
    fetch: (async () => Response.json({ code: "CODEX_LIMIT_REACHED", resetsAt: 2000000100 }, { status: 409 })) as unknown as typeof fetch });
  refused.subscribe(event => { state = reduceCompanion(state, event); });
  await expect(refused.start({ project: "fixture", locale: "en" })).rejects.toThrow("CODEX_LIMIT_REACHED");
  expect([state.error, state.errorResetsAt]).toEqual(["CODEX_LIMIT_REACHED", 2000000100]);
  await refused.dispose();
  const f = fixture();
  state = INITIAL_COMPANION_STATE;
  f.adapter.subscribe(event => { state = reduceCompanion(state, event); });
  try {
    await f.adapter.start({ project: "fixture", locale: "en" });
    f.push(f.event({ type: "session.closed", reason: "limit" }));
    await f.adapter.refresh();
    expect([state.phase, state.error, state.closure]).toEqual(["offline", "CODEX_LIMIT_ENDED", { reason: "limit", incomplete: false }]);
  } finally { await f.adapter.dispose(); }
});

test("failed context updates pause input and retry on the same call before another project can receive speech", async () => {
  const f = fixture();
  let state = INITIAL_COMPANION_STATE;
  f.adapter.subscribe(event => { state = reduceCompanion(state, event); });
  try {
    await f.adapter.start({ project: "project-a", locale: "en" });
    for (const project of ["project-b", null]) {
      f.failContextOnce();
      await expect(f.adapter.setProject(project)).rejects.toThrow("COMPANION_UNAVAILABLE");
      expect(f.muted).toBe(true);
      expect(f.servedProject).not.toBe(project);
      expect(state.error).toBe("CONTEXT_UNCONFIRMED");
      await f.adapter.refresh();
      expect(f.servedProject).toBe(project);
      expect(f.muted).toBe(false);
      expect(state.error).toBeNull();
    }
    await f.adapter.command({ type: "mute", muted: true });
    await f.adapter.setProject("project-a");
    expect(f.muted).toBe(true);
    expect(f.requests.filter(row => row.action === "start")).toHaveLength(1);
    expect(f.requests.filter(row => row.action === "close")).toHaveLength(0);
  } finally { await f.adapter.dispose(); }
});

test("healthy event polling keeps the real watchdog alive while a project acknowledgement is held", async () => {
  const { CompanionStorage } = await import("./storage");
  const { CompanionAdmission } = await import("./admission");
  const { CompanionLiveSessions } = await import("./liveSession");
  let now = Date.parse("2026-10-10T00:00:00Z");
  const storage = new CompanionStorage(() => now); storage.updateSettings({ enabled: true });
  const admission = new CompanionAdmission(storage, { recipient: () => null, reports: () => [], send: async () => { throw new Error("unused"); } }, () => now);
  const provider = new FakeLiveProvider();
  const service = new CompanionLiveSessions(storage, admission, new CompanionBoardReads({ call: async () => ({}), projectFor: async () => "first",
    recipient: () => null, resolveProject: current => current!, review: () => { throw new Error("unused"); }, frame: async () => { throw new Error("unused"); } }),
    provider, { now: () => now, key: () => "synthetic-credential", closeTimeoutMs: 20 });
  let muted = false;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let gets = 0;
  const adapter = new OfficialVoiceCompanionAdapter({ pollMs: 1_000, cues: { prepare() {}, connect() {}, disconnect() {}, timer() {}, dispose() {} },
    media: () => ({ open: async () => "v=0", answer: async () => {}, mute: value => { muted = value; }, interrupt() {}, close: async () => {} }),
    fetch: (async (url, init) => {
      if (!init?.body) {
        gets++;
        const query = new URL(String(url), "http://127.0.0.1").searchParams;
        return Response.json({ events: await service.events(query.get("sessionId")!, Number(query.get("after"))) });
      }
      const body = JSON.parse(String(init.body));
      if (body.action === "start") return Response.json(await service.start(body));
      if (body.action === "context") { await service.context(body.sessionId, body.project); await held; }
      if (body.action === "close") await service.close(body.sessionId);
      return Response.json({ ok: true });
    }) as typeof fetch });
  await adapter.start({ project: "first", locale: "en" });
  const session = Object.values(storage.read().sessions).at(-1)!;
  const update = adapter.setProject("second");
  try {
    for (let second = 0; second < 36; second++) {
      now += 1_000; jest.advanceTimersByTime(1_000);
      for (let turn = 0; turn < 20; turn++) await Promise.resolve();
    }
    expect(gets).toBeGreaterThan(30);
    expect(storage.read().sessions[session.id].closed).toBe(false);
    expect(provider.attached).toBe(1);
    expect(provider.commands.some(command => command.type === "session.close")).toBe(false);
    expect(muted).toBe(true);
    release(); await update;
    expect(muted).toBe(false);
    expect(provider.sessions).toHaveLength(1);
  } finally { release(); await update; await adapter.dispose(); }
});

for (const lost of [false, true]) test(`returning to the acknowledged project keeps input paused until reconciliation${lost ? " after a lost response" : ""}`, async () => {
  const f = fixture();
  let releaseB = (_failed = false) => {};
  let releaseA = (_failed = false) => {};
  try {
    await f.adapter.start({ project: "project-a", locale: "en" });
    releaseB = f.holdContextOnce();
    const toB = f.adapter.setProject("project-b").catch(error => error);
    expect(f.servedProject).toBe("project-b");
    expect(f.muted).toBe(true);
    const toA = f.adapter.setProject("project-a").catch(error => error);
    expect(f.muted).toBe(true);
    releaseA = f.holdContextOnce();
    releaseB(lost);
    if (lost) {
      await Promise.all([toB, toA]);
      expect(f.servedProject).toBe("project-b");
      expect(f.muted).toBe(true);
    }
    const refreshing = lost ? f.adapter.refresh() : Promise.all([toB, toA]);
    for (let turn = 0; turn < 12; turn++) await Promise.resolve();
    expect(f.requests.filter(row => row.action === "context").map(row => row.project)).toEqual(["project-b", "project-a"]);
    expect(f.servedProject).toBe("project-a");
    expect(f.muted).toBe(true);
    releaseA();
    await refreshing;
    await f.adapter.setProject("project-a");
    expect(f.muted).toBe(false);
    expect(f.requests.filter(row => row.action === "start")).toHaveLength(1);
    expect(f.requests.filter(row => row.action === "close")).toHaveLength(0);
  } finally { releaseB(); releaseA(); await f.adapter.dispose(); }
});


/** Loss occurs after the real service minted. Other requests, especially close, still reach it. */
async function reconnecting(options: { lostAnswers?: number; failBeforeMint?: number; failFirstPoll?: boolean; audioRefused?: boolean; answerError?: string; holdAnswer?: boolean; holdOffer?: boolean; closeAfterLost?: boolean; loseClose?: boolean; refusal?: string; contentClose?: boolean; backend?: "api" | "codex"; pollMs?: number; operatorSpeaking?: boolean; empty?: boolean } = {}) {
  const { createCompanionStore } = await import("@/hooks/useVoiceCompanion");
  const { CompanionStorage } = await import("./storage");
  const { CompanionAdmission } = await import("./admission");
  const { CompanionLiveSessions } = await import("./liveSession");
  let now = Date.UTC(2026, 10, 4, 12);
  process.env.LLV_STATE_DIR = path.join(root, `reconnect-${++reconnectFixture}`);
  const storage = new CompanionStorage(() => now); storage.updateSettings({ enabled: true, backend: options.backend ?? "api" });
  const reports: import("@/lib/bridge/types").BridgeReportV1[] = [];
  const admission = new CompanionAdmission(storage, { recipient: () => null, reports: () => reports, send: async () => { throw new Error("unexpected send"); } }, () => now);
  const provider = new FakeLiveProvider();
  if (options.backend === "codex") Object.defineProperty(provider, "backend", { value: "codex" });
  const liveAtMint: number[] = [];
  const create = provider.create.bind(provider);
  provider.create = async (...args: Parameters<typeof create>) => { liveAtMint.push(provider.attached); return create(...args); };
  const service = new CompanionLiveSessions(storage, admission, new CompanionBoardReads({ call: async () => ({}), projectFor: async () => "fixture", recipient: () => null,
    resolveProject: current => current!, review: () => { throw new Error("unused"); }, frame: async () => { throw new Error("unused"); } }),
    provider, { now: () => now, key: () => "synthetic-credential", timers: false, closeTimeoutMs: 20 });
  let callbacks!: MediaCallbacks;
  let opens = 0, peers = 0, muted = false, failures = options.lostAnswers ?? 0, preMintFailures = options.failBeforeMint ?? 0, failPoll = false;
  let pollOutage = false, closeOnCut = false, outputReleases = 0;
  let holdPoll = false, holdCutAnswer = false;
  const pollTimes: number[] = [];
  const dropAnswers = new Map<string, number>();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const requests: Record<string, unknown>[] = [];
  const sounds: string[] = [];
  const cues = { prepare() {}, connect() { sounds.push("connect"); }, disconnect() { sounds.push("disconnect"); }, timer() {}, tick() { sounds.push("tick"); }, giveUp() { sounds.push("give-up"); }, dispose() {} };
  const media: CompanionMedia = { open: async () => { opens++; peers++; return "v=0"; }, restart: async cb => { callbacks = cb; peers++; if (options.holdOffer) await held; return "v=0"; },
    answer: async () => {
      callbacks.connection("connected");
      if (peers > 1 && (options.audioRefused || options.answerError)) { const code = options.audioRefused ? "AUDIO_REFUSED" : options.answerError; options.audioRefused = false; options.answerError = undefined; throw new Error(code); }
    }, mute: value => { muted = value; }, interrupt() {}, releaseInterrupt() { outputReleases++; }, close: async () => {} };
  const adapter = new OfficialVoiceCompanionAdapter({ now: () => now, pollMs: options.pollMs ?? 100_000, media: cb => { callbacks = cb; return media; }, cues,
    fetch: (async (url, init) => {
      if (String(url).includes("/resume")) return Response.json({ resumable: service.resumable({ operator: true }) });
      if (!init?.body) {
        pollTimes.push(now);
        if (holdPoll) { holdPoll = false; await held; }
        if (pollOutage) throw new TypeError("poll unavailable");
        if (failPoll) { failPoll = false; throw new TypeError("lost poll"); }
        const query = new URL(String(url), "http://127.0.0.1").searchParams;
        return Response.json({ events: await service.events(query.get("sessionId")!, Number(query.get("after"))) });
      }
      const body = JSON.parse(String(init.body)); requests.push(body);
      try {
        if (body.action === "start") {
          if (body.resume && options.refusal) return Response.json({ code: options.refusal }, { status: 409 });
          if (body.resume && preMintFailures-- > 0) throw new TypeError("start request did not reach service");
          const answer = await service.start(body);
          if (body.resume && options.contentClose) {
            options.contentClose = false;
            provider.replay(answer.providerId, { type: "session.closed", event_id: "content-close", reason: "content", usage: { seconds: 1 } });
            await service.drain(answer.sessionId);
          }
          if (body.resume && options.holdAnswer) await held;
          if (body.resume && failures-- > 0) {
            if (options.closeAfterLost) { options.closeAfterLost = false; await service.close(answer.sessionId, "transport", "watchdog"); }
            throw new TypeError("lost start answer");
          }
          if (body.resume && options.failFirstPoll) { options.failFirstPoll = false; failPoll = true; }
          return Response.json(answer);
        }
        if (body.action === "close") {
          if (options.loseClose && body.sessionId && body.reason === "transport") { options.loseClose = false; throw new TypeError("lost close request"); }
          await (body.sessionId ? service.close(body.sessionId, body.reason, body.cause, body.episode) : service.closeRequest(body.requestId));
        }
        if (body.action === "command") {
          if (body.command.type === "cut" && closeOnCut) await service.close(body.sessionId, "transport", "watchdog");
          await service.command(body.sessionId, body.command);
          if (body.command.type === "cut" && holdCutAnswer) { holdCutAnswer = false; await held; }
          const lost = dropAnswers.get(body.command.type) ?? 0;
          if (lost > 0) { if (lost === 1) dropAnswers.delete(body.command.type); else dropAnswers.set(body.command.type, lost - 1); throw new TypeError("lost command answer"); }
        }
        return Response.json({ ok: true });
      } catch (error) { if (error instanceof TypeError) throw error; return Response.json({ code: (error as Error).message }, { status: 409 }); }
    }) as typeof fetch });
  const store = createCompanionStore(adapter, { now: () => now, random: () => 0.5 });
  const disconnect = store.connect();
  await store.start({ project: "fixture", locale: "en" });
  const first = Object.values(storage.read().sessions).at(-1)!;
  if (!options.empty) {
    provider.replay(first.providerId!, options.operatorSpeaking
      ? { type: "session.input_transcript.delta", event_id: "opener", delta: "Please check the", start_ms: 0, end_ms: 1000 }
      : { type: "session.output_transcript.delta", event_id: "reply", delta: "The build passed.", start_ms: 0, end_ms: 1000 });
    await service.drain(first.id); await adapter.refresh();
    if (!options.operatorSpeaking) callbacks.playback({ speaking: true, rms: 0.5, playedMs: 400 });
  }
  const flush = async () => { for (let i = 0; i < 200; i++) await Promise.resolve(); };
  return { adapter, store, service, provider, storage, requests, sounds, liveAtMint, first, release, pollTimes, reports,
    get outputReleases() { return outputReleases; },
    pollsUnavailable(value: boolean) { pollOutage = value; },
    holdNextPoll() { holdPoll = true; },
    holdNextCutAnswer() { holdCutAnswer = true; },
    loseCommandAnswer(type: string) { dropAnswers.set(type, 1); },
    loseCommandAnswers(type: string, count: number) { dropAnswers.set(type, count); },
    closeBeforeCut() { closeOnCut = true; },
    get callbacks() { return callbacks; }, get opens() { return opens; }, get muted() { return muted; },
    async drop(cause: "ice-failed" | "channel-closed" = "ice-failed") { callbacks.lost("PROVIDER_ERROR", cause); await flush(); },
    async tick(ms: number) { now += ms; jest.advanceTimersByTime(ms); await flush(); },
    async dispose() { release(); await store.stop(); disconnect(); await flush(); },
  };
}
let reconnectFixture = 0;

const recoveryCommands = (f: Awaited<ReturnType<typeof reconnecting>>, type: string) =>
  f.requests.filter(row => row.action === "command" && (row.command as { type: string }).type === type);
const interrupts = (f: Awaited<ReturnType<typeof reconnecting>>) =>
  f.provider.commands.filter(row => row.type === "session.instructions.append" && String(row.content).startsWith("Yield to the operator"));
const resumeLines = (f: Awaited<ReturnType<typeof reconnecting>>) =>
  f.provider.commands.filter(row => row.type === "session.commentary.append" && /Shall I go on\?|ask whether to go on/.test(String(row.content)));

async function recoverUntranscribedPlayback(f: Awaited<ReturnType<typeof reconnecting>>, afterOpeningReply = true) {
  if (afterOpeningReply) {
    f.provider.replay(f.first.providerId!, { type: "session.output_transcript.done", event_id: "opening-done", offset_ms: 1_000 });
    await f.service.drain(f.first.id);
    f.callbacks.playback({ speaking: false, rms: 0, playedMs: 1_000 });
    await f.tick(1_501);
    await f.tick(1_501);
  }
  f.callbacks.playback({ speaking: true, rms: 0.5, playedMs: 600 });
  f.callbacks.connection("disconnected"); await f.tick(3_000);
  f.callbacks.connection("connected"); await f.tick(0);
  f.callbacks.outputUnmuted?.(); await f.tick(0);
}

async function recoveryReply(f: Awaited<ReturnType<typeof reconnecting>>, text: string, startMs = 4_000) {
  f.provider.replay(f.first.providerId!, { type: "session.output_transcript.delta", event_id: `recovery-${startMs}`,
    delta: text, start_ms: startMs, end_ms: startMs + 1_000 });
  await f.service.drain(f.first.id);
  await f.adapter.refresh();
  await f.tick(0);
}

for (const backend of ["api", "codex"] as const) {
  for (const lost of [false, true]) test(`recovery 1: ${backend} keeps a transcript before the cut acknowledgement (${lost ? "lost answer" : "delayed answer"})`, async () => {
    const f = await reconnecting({ backend });
    try {
      f.holdNextCutAnswer();
      if (lost) f.loseCommandAnswer("cut");
      await recoverUntranscribedPlayback(f);
      const originalCut = recoveryCommands(f, "cut")[0];
      expect(originalCut?.command).toMatchObject({ cursor: { uncertain: true } });
      await recoveryReply(f, "The second step is running.");
      expect(recoveryCommands(f, "cut")).toHaveLength(1);
      expect(resumeLines(f)).toHaveLength(0);
      f.release(); await f.tick(0);
      for (let poll = 0; poll < 4; poll++) { await f.adapter.refresh(); await f.tick(0); }
      const cuts = recoveryCommands(f, "cut");
      expect(cuts.slice(0, lost ? 2 : 1)).toEqual(Array(lost ? 2 : 1).fill(originalCut));
      expect(cuts.slice(lost ? 2 : 1)).toEqual([expect.objectContaining({
        command: expect.objectContaining({ cursor: { heard: { itemId: "live-companion-2", playedMs: 600 }, unplayed: [] } }),
      })]);
      expect(resumeLines(f).map(row => String(row.content))).toEqual([expect.stringContaining("The second")]);
      expect(f.provider.sessions).toHaveLength(1);
    } finally { await f.dispose(); }
  });

  test(`recovery 2: ${backend} fallback transcript leaves one cut and one prompt`, async () => {
    const f = await reconnecting({ backend });
    try {
      await recoverUntranscribedPlayback(f);
      await f.tick(1_500); await f.adapter.refresh();
      expect(resumeLines(f)).toHaveLength(1);
      f.callbacks.playback({ speaking: true, rms: 0.5, playedMs: 200 });
      await recoveryReply(f, "The connection dropped at an unknown point. Shall I go on?");
      await f.adapter.refresh();
      expect(recoveryCommands(f, "cut")).toHaveLength(1);
      expect(resumeLines(f)).toHaveLength(1);
      expect(f.store.get().lines.at(-1)).toMatchObject({ playback: "playing" });
    } finally { await f.dispose(); }
  });

  test(`recovery 3: ${backend} asks once at the fallback deadline with no reply rows`, async () => {
    const f = await reconnecting({ backend, empty: true });
    try {
      await recoverUntranscribedPlayback(f, false);
      expect(f.service.admission.transcriptRecord(f.first.id).entries.some(row => row.kind === "reply")).toBe(false);
      await f.tick(1_499); await f.adapter.refresh();
      expect(resumeLines(f)).toHaveLength(0);
      await f.tick(1); await f.adapter.refresh(); await f.adapter.refresh();
      expect(resumeLines(f).map(row => row.content)).toEqual([expect.stringContaining("The connection dropped at an unknown point. Shall I go on?")]);
      expect(f.provider.sessions).toHaveLength(1);
    } finally { await f.dispose(); }
  });

  test(`recovery 4: ${backend} carries a late open operator turn through ICE grace expiry`, async () => {
    const f = await reconnecting({ backend, pollMs: 500, empty: true });
    try {
      f.callbacks.connection("disconnected", true);
      await f.tick(500);
      f.provider.replay(f.first.providerId!, { type: "session.input_transcript.delta", event_id: "late-input",
        delta: "Please finish the audit", start_ms: 300, end_ms: 800 });
      await f.service.drain(f.first.id);
      await f.adapter.refresh();
      await f.tick(4_500);
      await f.tick(150);
      const replacement = Object.values(f.storage.read().sessions).find(row => row.id !== f.first.id)!;
      expect(f.requests.filter(row => row.action === "start").at(-1)).toMatchObject({
        resume: f.first.id, cursor: { operatorOpen: "live-operator-1" }, reconnect: { tier: 2 },
      });
      expect(f.service.admission.transcriptRecord(replacement.id).entries.find(row => row.kind === "session_start")?.data.resumePoint)
        .toMatchObject({ kind: "operator", cut: true, heard: "Please finish the audit" });
      expect(f.provider.commands.filter(row => row.type === "session.commentary.append").map(row => row.content))
        .toEqual([expect.stringContaining("The connection dropped after «Please finish the audit». Go on.")]);
    } finally { await f.dispose(); }
  });

  for (const exact of [false, true]) test(`recovery 5: ${backend} defers an owed report until the ${exact ? "exact" : "fallback"} continuation question`, async () => {
    const f = await reconnecting({ backend });
    try {
      await recoverUntranscribedPlayback(f);
      f.reports.push({ id: "owed-report", seq: 1, project: "fixture", at: new Date(f.first.createdAt).toISOString(),
        class: "completed", body: "Audit complete.", origin: { kind: "manager", conversationId: "conversation_fixture", role: "orchestrator" } });
      const speech = () => f.provider.commands.filter(row => row.type === "session.commentary.append").map(row => row.content);
      await f.adapter.refresh();
      expect(speech()).toEqual([]);
      expect(f.service.admission.reportSpeech(f.first.id).map(entry => entry.handed)).toEqual([0, 0]);
      if (exact) await recoveryReply(f, "The second step is running.");
      else await f.tick(1_500);
      await f.adapter.refresh();
      expect(speech()).toEqual([expect.stringContaining(exact ? "The second" : "The connection dropped at an unknown point.")]);
      await recoveryReply(f, "Shall I go on?", 8_000);
      expect(speech()).toEqual([expect.stringContaining(exact ? "The second" : "The connection dropped at an unknown point."), expect.stringContaining("Audit complete.")]);
    } finally { await f.dispose(); }
  });
}

for (const backend of ["api", "codex"] as const) {
  for (const failedPolls of [false, true]) test(`slice 4: ${backend} stays in the same part through a 3 s ICE gap with ${failedPolls ? "unanswered" : "answered"} polls`, async () => {
    const f = await reconnecting({ backend, pollMs: 500 });
    try {
      f.pollsUnavailable(failedPolls);
      f.callbacks.connection("disconnected"); f.callbacks.connection("disconnected");
      await f.tick(500);
      expect(interrupts(f)).toHaveLength(failedPolls ? 0 : 1);
      expect(f.store.get().connectionUnsteady).toBe(false);
      await f.tick(500);
      expect(f.store.get().connectionUnsteady).toBe(true);
      await f.tick(2_000);
      f.callbacks.connection("connected"); f.callbacks.connection("connected");
      f.pollsUnavailable(false);
      await f.adapter.refresh(); await f.tick(0);
      expect(f.store.get().connectionUnsteady).toBe(false);
      expect(interrupts(f)).toHaveLength(1);
      expect(f.outputReleases).toBe(1);
      expect(recoveryCommands(f, "cut")).toHaveLength(0);
      expect(resumeLines(f)).toHaveLength(0);
      f.callbacks.outputUnmuted?.();
      await f.tick(0); await f.adapter.refresh();
      expect(recoveryCommands(f, "cut")).toHaveLength(1);
      expect(recoveryCommands(f, "cut")[0].command).toMatchObject({ cursor: { heard: { itemId: "live-companion-1", playedMs: 400 } } });
      expect(resumeLines(f)).toHaveLength(1);
      expect(f.provider.sessions).toHaveLength(1);
      expect(f.sounds).toEqual(["connect"]);
      expect(f.service.admission.transcriptRecord(f.first.id).entries.filter(row => row.kind === "connection" && row.data.speaking === "voice"))
        .toMatchObject([{ data: { ms: 3000, speaking: "voice" } }]);
      expect(f.storage.read().sessions[f.first.id].backend ?? "api").toBe(backend);
      expect(f.storage.read().sessions[f.first.id].closed).toBe(false);
    } finally { await f.dispose(); }
  });

  test(`slice 4: ${backend} expires ICE grace and automatically mints with the original cut`, async () => {
    const f = await reconnecting({ backend, pollMs: 500 });
    try {
      f.callbacks.connection("disconnected");
      await f.tick(500); await f.tick(4_499);
      expect(f.provider.sessions).toHaveLength(1);
      await f.tick(1);
      expect(f.store.get().phase).toBe("reconnecting");
      await f.tick(150); await f.tick(850);
      expect(f.provider.sessions).toHaveLength(2);
      expect(f.requests.filter(row => row.action === "start").at(-1)).toMatchObject({
        resume: f.first.id, cursor: { heard: { itemId: "live-companion-1", playedMs: 400 } }, reconnect: { tier: 2 },
      });
      expect(f.service.admission.transcriptRecord(f.first.id).entries.find(row => row.kind === "session_end")?.data)
        .toMatchObject({ cause: "ice-grace", episode: { ms: 5000, speaking: "voice" } });
      expect(recoveryCommands(f, "cut")).toHaveLength(0);
      expect(resumeLines(f)).toHaveLength(1);
    } finally { await f.dispose(); }
  });

  test(`slice 4: ${backend} invites the operator to finish their cut turn as soon as playback is ready`, async () => {
    const f = await reconnecting({ backend, pollMs: 500, operatorSpeaking: true });
    try {
      f.callbacks.connection("disconnected", true);
      await f.tick(500); await f.tick(2_500);
      f.callbacks.connection("connected"); await f.tick(0);
      f.callbacks.outputUnmuted?.(); await f.tick(0);
      await f.adapter.refresh();
      expect(recoveryCommands(f, "cut")[0].command).toMatchObject({ cursor: { operatorOpen: "live-operator-1" } });
      await f.service.events(f.first.id, 0);
      expect(f.provider.commands.filter(row => row.type === "session.commentary.append").map(row => row.content))
        .toEqual([expect.stringContaining("Please check the")]);
      expect(f.provider.sessions).toHaveLength(1);
    } finally { await f.dispose(); }
  });

  test(`slice 4: ${backend} keeps audio live during 20 s of poll failures and retries at the capped backoff`, async () => {
    const f = await reconnecting({ backend, pollMs: 500 });
    try {
      const start = f.pollTimes.length;
      f.pollsUnavailable(true);
      for (const delay of [500, 500, 1000, 2000, 4000, 2499]) await f.tick(delay);
      expect(f.store.get().connectionUnsteady).toBe(false);
      await f.tick(1);
      expect(f.store.get().connectionUnsteady).toBe(true);
      for (const delay of [1500, 4000, 4000, 500]) await f.tick(delay);
      const times = f.pollTimes.slice(start);
      expect(times.map(at => at - times[0])).toEqual([0, 500, 1500, 3500, 7500, 11500, 15500, 19500]);
      f.callbacks.playback({ speaking: true, rms: 0.6, playedMs: 500 });
      expect(f.store.get().mouth).toBe(0.6);
      expect(f.provider.sessions).toHaveLength(1);
      expect(f.sounds).toEqual(["connect"]);
      expect(recoveryCommands(f, "cut")).toHaveLength(0);
      await f.service.close(f.first.id, "transport", "watchdog");
      f.pollsUnavailable(false);
      await f.adapter.refresh();
      expect(f.store.get().phase).toBe("reconnecting");
      await f.tick(150);
      expect(f.provider.sessions).toHaveLength(2);
      expect(f.store.get().connectionUnsteady).toBe(false);
    } finally { await f.dispose(); }
  });

  test(`slice 4: ${backend} detects a 10 s poll deadline and records recovery without a drop`, async () => {
    const f = await reconnecting({ backend, pollMs: 500 });
    try {
      f.holdNextPoll();
      const start = f.pollTimes.length;
      await f.tick(500); await f.tick(9_999);
      expect(f.pollTimes.slice(start)).toHaveLength(1);
      expect(f.store.get().connectionUnsteady).toBe(false);
      await f.tick(1);
      expect(f.store.get().connectionUnsteady).toBe(true);
      await f.tick(499);
      expect(f.pollTimes.slice(start)).toHaveLength(1);
      await f.tick(1);
      expect(f.pollTimes.slice(start)).toHaveLength(2);
      expect(f.store.get().connectionUnsteady).toBe(false);
      f.release(); await f.tick(0);
      expect(f.service.admission.transcriptRecord(f.first.id).entries.filter(row => row.kind === "connection"))
        .toMatchObject([{ data: { leg: "viewer", failures: 1, ms: 10_500 } }]);
      expect(f.provider.sessions).toHaveLength(1);
      expect(recoveryCommands(f, "cut")).toHaveLength(0);
    } finally { await f.dispose(); }
  });

  test(`slice 4: ${backend} reuses interrupt and cut identities after lost answers`, async () => {
    const f = await reconnecting({ backend, pollMs: 500 });
    try {
      f.loseCommandAnswer("interrupt"); f.loseCommandAnswer("cut");
      f.callbacks.connection("disconnected");
      await f.tick(500);
      expect(interrupts(f)).toHaveLength(1);
      await f.tick(500);
      f.callbacks.connection("connected");
      await f.tick(0);
      f.callbacks.outputUnmuted?.();
      await f.tick(0); await f.tick(500); await f.tick(500);
      for (const type of ["interrupt", "cut"]) {
        const requests = recoveryCommands(f, type);
        expect(requests).toHaveLength(2);
        expect(requests[0]).toEqual(requests[1]);
      }
      expect(interrupts(f)).toHaveLength(1);
      expect(resumeLines(f)).toHaveLength(1);
    } finally { await f.dispose(); }
  });

  test(`slice 4: ${backend} sends the ICE cut on the next start when the cut command finds a closed part`, async () => {
    const f = await reconnecting({ backend, pollMs: 500 });
    try {
      f.closeBeforeCut();
      f.callbacks.connection("disconnected");
      await f.tick(500);
      f.callbacks.connection("connected"); await f.tick(0);
      f.callbacks.outputUnmuted?.(); await f.tick(0);
      expect(f.store.get().phase).toBe("reconnecting");
      const cut = recoveryCommands(f, "cut")[0].command as { cursor: unknown };
      await f.tick(150);
      expect(f.requests.filter(row => row.action === "start").at(-1)).toMatchObject({ resume: f.first.id, cursor: cut.cursor });
      expect(resumeLines(f)).toHaveLength(1);
    } finally { await f.dispose(); }
  });

  test(`slice 4 review: ${backend} resumes the newest playback after two lost cut acknowledgements`, async () => {
    const f = await reconnecting({ backend, pollMs: 500 });
    try {
      f.loseCommandAnswers("cut", 2);
      f.callbacks.connection("disconnected"); await f.tick(500);
      f.callbacks.connection("connected"); await f.tick(0);
      f.callbacks.outputUnmuted?.(); await f.tick(0);
      expect(recoveryCommands(f, "cut")).toHaveLength(1);
      await f.tick(500); // Retry the accepted command; lose that acknowledgement too.
      expect(recoveryCommands(f, "cut")).toHaveLength(2);

      f.provider.replay(f.first.providerId!, { type: "session.output_transcript.delta", event_id: "reply-2", delta: "The second step is running.", start_ms: 4000, end_ms: 5000 });
      await f.service.drain(f.first.id); await f.adapter.refresh();
      expect(f.store.get().lines.map(line => line.text)).toContain("The second step is running.");
      f.callbacks.playback({ speaking: true, rms: 0.6, playedMs: 600 });
      expect((f.adapter as unknown as { playing: { itemId: string; playedMs: number; bound: boolean } | null }).playing)
        .toMatchObject({ itemId: "live-companion-2", playedMs: 600, bound: true });
      f.callbacks.connection("disconnected");
      await f.drop(); await f.tick(150);
      expect(f.requests.filter(row => row.action === "start").at(-1)).toMatchObject({
        resume: f.first.id, cursor: { heard: { itemId: "live-companion-2", playedMs: 600 } },
      });
      expect(resumeLines(f).filter(row => String(row.content).includes("second"))).toHaveLength(1);
    } finally { await f.dispose(); }
  });

  test(`slice 4 review: ${backend} waits for the delayed output transcript and records unknown playback at the bound`, async () => {
    const f = await reconnecting({ backend, pollMs: 500 });
    try {
      f.callbacks.playback({ speaking: false, rms: 0, playedMs: 0 });
      await f.tick(1_501);
      f.callbacks.playback({ speaking: true, rms: 0.5, playedMs: 600 });
      f.callbacks.connection("disconnected"); await f.tick(500);
      f.callbacks.connection("connected"); await f.tick(0);
      f.callbacks.outputUnmuted?.(); await f.tick(0);
      expect(recoveryCommands(f, "cut")).toHaveLength(0);
      await f.tick(1_500);
      expect(recoveryCommands(f, "cut")[0].command).toMatchObject({ cursor: { uncertain: true } });
      expect((recoveryCommands(f, "cut")[0].command as { cursor: Record<string, unknown> }).cursor).not.toHaveProperty("heard");
      expect(resumeLines(f)).toHaveLength(0);
      await f.tick(1_500);
      expect(resumeLines(f)).toHaveLength(1);
    } finally { await f.dispose(); }
  });

  test(`slice 4 review: ${backend} replaces an unknown cut when its delayed transcript arrives after the cut post`, async () => {
    const f = await reconnecting({ backend, pollMs: 100_000 });
    try {
      f.provider.replay(f.first.providerId!, { type: "session.output_transcript.done", event_id: "reply-1-done", offset_ms: 1_000 });
      await f.service.drain(f.first.id);
      f.callbacks.playback({ speaking: false, rms: 0, playedMs: 1_000 });
      await f.tick(1_501);
      await f.tick(1_501);
      f.callbacks.playback({ speaking: true, rms: 0.5, playedMs: 600 });
      f.callbacks.connection("disconnected"); await f.tick(3_000);
      f.callbacks.connection("connected"); await f.tick(0);
      f.callbacks.outputUnmuted?.(); await f.tick(0);
      const firstCut = recoveryCommands(f, "cut")[0].command as { cursor: Record<string, unknown> };
      expect(firstCut.cursor).toMatchObject({ uncertain: true });
      expect(f.service.admission.reportSpeech(f.first.id)[0]?.text).toBe("The connection dropped at an unknown point. Shall I go on?");

      f.provider.replay(f.first.providerId!, { type: "session.output_transcript.delta", event_id: "reply-2", delta: "The second step is running.", start_ms: 4_000, end_ms: 5_000 });
      await f.service.drain(f.first.id);
      await f.adapter.refresh(); await f.tick(0);
      const cuts = recoveryCommands(f, "cut");
      expect(cuts).toHaveLength(2);
      expect(cuts[1]!.command).toMatchObject({ cursor: { heard: { itemId: "live-companion-2", playedMs: 600 } } });
      await f.adapter.refresh();
      const lines = resumeLines(f).map(row => String(row.content));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("The second");
      expect(lines[0]).not.toContain("The build passed.");
      expect(f.provider.sessions).toHaveLength(1);
    } finally { await f.dispose(); }
  });

  test(`slice 4 review: ${backend} carries an operator snapshot that arrives during the reconnect gap`, async () => {
    const f = await reconnecting({ backend, pollMs: 500 });
    try {
      f.callbacks.connection("disconnected", true);
      f.provider.replay(f.first.providerId!, { type: "session.input_transcript.delta", event_id: "operator-gap", delta: "Please finish the audit", start_ms: 4000, end_ms: 4800 });
      await f.service.drain(f.first.id);
      expect(f.service.admission.transcriptRecord(f.first.id).entries.map(row => ({ id: row.id, kind: row.kind, text: row.data.text })))
        .toContainEqual({ id: "live-operator-2", kind: "utterance", text: "Please finish the audit" });
      f.callbacks.connection("connected"); await f.tick(0);
      f.callbacks.outputUnmuted?.(); await f.tick(0);
      expect(recoveryCommands(f, "cut")).toHaveLength(0);
      await f.tick(500);
      expect(recoveryCommands(f, "cut")[0].command).toMatchObject({ cursor: { operatorOpen: "live-operator-2" } });
      expect(f.service.admission.transcriptRecord(f.first.id).entries.map(row => ({ id: row.id, kind: row.kind, text: row.data.text })))
        .toContainEqual({ id: "live-operator-2", kind: "utterance", text: "Please finish the audit" });
      expect(f.service.admission.reportSpeech(f.first.id)).toMatchObject([{ kind: "resume", resumeOf: { part: f.first.id, item: "live-operator-2" }, text: expect.stringContaining("Please finish the audit") }]);
    } finally { await f.dispose(); }
  });
}

test("notice-to-request timing includes the replacement offer's preparation", async () => {
  const f = await reconnecting({ holdOffer: true });
  try {
    await f.drop(); await f.tick(150);
    expect(f.requests.filter(row => row.action === "start")).toHaveLength(1);
    await f.tick(2000); f.release(); await f.tick(0);
    expect(f.requests.filter(row => row.action === "start").at(-1)?.reconnect).toMatchObject({ noticedToStartMs: 2150 });
    expect(f.store.get().reconnected).toBe(true);
  } finally { await f.dispose(); }
});

for (const initiallyMuted of [false, true]) for (const heldOffer of [false, true]) test("mute " + (initiallyMuted ? "off" : "on") + " during " + (heldOffer ? "held offer preparation" : "retry backoff") + " is applied to the recovered microphone", async () => {
  const f = await reconnecting(heldOffer ? { holdOffer: true } : { lostAnswers: 2 });
  try {
    if (initiallyMuted) await f.store.command({ type: "mute", muted: true });
    await f.drop(); await f.tick(150);
    if (heldOffer) {
      expect(f.requests.filter(row => row.action === "start")).toHaveLength(1);
      expect(f.muted).toBe(true);
    } else {
      expect(f.requests.filter(row => row.action === "start")).toHaveLength(3);
      expect(f.store.get().reconnected).toBe(false);
      expect(f.muted).toBe(true);
    }
    await f.store.command({ type: "mute", muted: !initiallyMuted });
    /* Recovery keeps the microphone physically muted while the replacement is being prepared. */
    expect(f.muted).toBe(true);
    if (heldOffer) { f.release(); await f.tick(0); }
    else await f.tick(1_000);
    expect(f.store.get(), JSON.stringify(f.store.get())).toMatchObject({ reconnected: true });
    expect(f.muted).toBe(!initiallyMuted);
  } finally { await f.dispose(); }
});

test("a lost browser close carries its cause into the resume that closes the original part", async () => {
  const f = await reconnecting({ loseClose: true });
  try {
    await f.drop();
    expect(f.service.admission.transcriptRecord(f.first.id).entries.some(row => row.kind === "session_end")).toBe(false);
    await f.tick(150);
    expect(f.store.get().reconnected).toBe(true);
    const originalEnd = f.service.admission.transcriptRecord(f.first.id).entries.find(row => row.kind === "session_end");
    expect(originalEnd?.data).toMatchObject({ reason: "transport", cause: "ice-failed" });
    expect(f.requests.filter(row => row.action === "start")).toHaveLength(2);
    expect(f.provider.sessions).toHaveLength(2);
  } finally { await f.dispose(); }
});

test("a failed peer mid-reply resumes within 300ms, keeps mute and one microphone, and sounds one cue each", async () => {
  const f = await reconnecting();
  try {
    await f.store.command({ type: "mute", muted: true });
    await f.drop();
    expect(f.store.get().phase).toBe("reconnecting");
    expect(f.store.get().reconnected).toBe(false);
    await f.tick(150);
    expect(f.provider.sessions).toHaveLength(2);
    expect(f.store.get().reconnected).toBe(true);
    expect(f.opens).toBe(1); expect(f.muted).toBe(true);
    expect(f.sounds).toEqual(["connect", "disconnect", "connect"]);
    expect(f.requests.filter(row => row.action === "start").at(-1)).toMatchObject({ resume: f.first.id, reconnect: { attempts: 1, automatic: true, tier: 2 } });
  } finally { await f.dispose(); }
});

for (const lostAnswers of [1, 4]) test(`${lostAnswers} lost start answers recover with same-key retries and a single unbranched call`, async () => {
  const f = await reconnecting({ lostAnswers });
  try {
    await f.drop(); await f.tick(150);
    if (lostAnswers === 4) {
      expect(f.store.get().reconnected).toBe(false);
      await f.tick(1000); expect(f.store.get().reconnected).toBe(false);
      await f.tick(2000);
    }
    expect(f.store.get().reconnected).toBe(true);
    expect(f.sounds).not.toContain("give-up");
    expect(f.provider.sessions).toHaveLength(lostAnswers === 1 ? 2 : 4);
    expect(f.liveAtMint.every(count => count === 0)).toBe(true);
    const starts = f.requests.filter(row => row.action === "start");
    expect(starts[1].requestId).toBe(starts[2].requestId);
    expect(starts[1].sdp).toBe(starts[2].sdp);
    const parts = Object.values(f.storage.read().sessions);
    for (let i = 1; i < parts.length; i++) {
      const start = f.service.admission.transcriptRecord(parts[i].id).entries.find(row => row.kind === "session_start")!;
      expect(start.data.resumes).toBe(parts[i - 1].id);
      if (i < parts.length - 1) expect(f.service.admission.transcriptRecord(parts[i].id).entries.find(row => row.kind === "session_end")?.data).toMatchObject({ reason: "transport", cause: "answer-lost" });
    }
  } finally { await f.dispose(); }
});

test("End behind an unanswered mint closes it as operator and cancels all later retries", async () => {
  const f = await reconnecting({ holdAnswer: true });
  try {
    await f.drop(); await f.tick(150);
    expect(f.provider.sessions).toHaveLength(2);
    const stopping = f.store.stop(); f.release(); await stopping;
    await f.tick(60_000);
    expect(f.provider.sessions).toHaveLength(2);
    const last = Object.values(f.storage.read().sessions).at(-1)!;
    expect(f.service.admission.transcriptRecord(last.id).entries.find(row => row.kind === "session_end")?.data.reason).toBe("operator");
    expect(f.store.get().phase).toBe("offline");
    expect(f.store.get().resumable).toBeNull();
  } finally { await f.dispose(); }
});

test("End during backoff closes the latest part after both start answers are lost", async () => {
  const f = await reconnecting({ lostAnswers: 2 });
  try {
    await f.drop(); await f.tick(150);
    const unanswered = Object.values(f.storage.read().sessions).at(-1)!;
    expect(unanswered.closed).toBe(false);
    expect(f.requests.filter(row => row.action === "start")).toHaveLength(3);
    await f.store.stop();
    expect(f.service.admission.transcriptRecord(unanswered.id).entries.find(row => row.kind === "session_end")?.data.reason).toBe("operator");
    expect(f.requests.filter(row => row.action === "close" && row.requestId === unanswered.mintRequestId)).toHaveLength(1);
    await f.tick(60_000);
    expect(f.requests.filter(row => row.action === "start")).toHaveLength(3);
    expect(f.service.resumable({ operator: true })).toBeNull();
    expect(f.store.get().resumable).toBeNull();
  } finally { await f.dispose(); }
});

test("a manual reconnect losing both answers sends no close; the next tap follows the unanswered part", async () => {
  const f = await reconnecting({ lostAnswers: 2 });
  try {
    await f.drop(); await f.store.stop();
    await expect(f.store.start({ project: "fixture", locale: "en", resume: f.first.id })).rejects.toThrow("lost start answer");
    const unanswered = Object.values(f.storage.read().sessions).at(-1)!;
    expect(unanswered.closed).toBe(false);
    expect(f.requests.filter(row => row.action === "close" && row.requestId === unanswered.mintRequestId)).toHaveLength(0);
    await f.store.start({ project: "fixture", locale: "en", resume: f.first.id });
    expect(f.store.get().reconnected).toBe(true);
    expect(f.service.admission.transcriptRecord(unanswered.id).entries.find(row => row.kind === "session_end")?.data).toMatchObject({ reason: "transport", cause: "answer-lost" });
    expect(f.provider.attached).toBe(1);
  } finally { await f.dispose(); }
});

test("a same-key replay after its part closed retries from that part", async () => {
  const f = await reconnecting({ lostAnswers: 1, closeAfterLost: true });
  try {
    await f.drop(); await f.tick(150);
    expect(f.store.get().reconnected).toBe(false);
    await f.tick(1000);
    expect(f.store.get().reconnected).toBe(true);
    expect(f.provider.sessions).toHaveLength(3);
  } finally { await f.dispose(); }
});

test("End in backoff with no minted part leaves the drop offered", async () => {
  const stopped = await reconnecting({ failBeforeMint: 2 });
  try {
    await stopped.drop(); await stopped.tick(150); await stopped.store.stop();
    await stopped.tick(60_000);
    expect(stopped.requests.filter(row => row.action === "start")).toHaveLength(3);
    expect(Object.values(stopped.storage.read().sessions)).toHaveLength(1);
    expect(stopped.store.get().resumable?.sessionId).toBe(stopped.first.id);
  } finally { await stopped.dispose(); }
});

for (const code of ["SESSION_UNAVAILABLE", "MINT_UNCERTAIN"]) test(`${code} stops automatic attempts immediately with one give-up cue`, async () => {
  const f = await reconnecting({ refusal: code });
  try {
    await f.drop(); await f.tick(150); await f.tick(60_000);
    expect(f.requests.filter(row => row.action === "start")).toHaveLength(2);
    expect(f.store.get().phase).toBe("offline"); expect(f.store.get().error).toBe(code);
    expect(f.sounds.filter(row => row === "give-up")).toHaveLength(1);
  } finally { await f.dispose(); }
});

for (const manual of [false, true]) test(`a content close during ${manual ? "manual" : "automatic"} resume removes the call's continuation offer`, async () => {
  const f = await reconnecting({ contentClose: true });
  try {
    await f.drop();
    if (manual) {
      await f.store.stop();
      await expect(f.store.start({ project: "fixture", locale: "en", resume: f.first.id })).rejects.toThrow("CONTENT_BLOCKED");
    } else await f.tick(150);
    expect(f.store.get().error).toBe("CONTENT_BLOCKED");
    expect(f.store.get().resumable).toBeNull();
    expect(f.service.resumable({ operator: true })).toBeNull();
    await f.tick(60_000);
    expect(f.provider.sessions).toHaveLength(2);
    expect(f.sounds.filter(sound => sound === "give-up")).toHaveLength(manual ? 0 : 1);
  } finally { await f.dispose(); }
});

test("an uncertain provider mint stops the loop without creating a second replacement", async () => {
  const f = await reconnecting();
  try {
    f.provider.createFailures.push("lost"); await f.drop(); await f.tick(150); await f.tick(1000); await f.tick(60_000);
    expect(f.store.get().error).toBe("MINT_UNCERTAIN"); expect(f.provider.sessions).toHaveLength(2);
    expect(f.sounds.filter(row => row === "give-up")).toHaveLength(1);
  } finally { await f.dispose(); }
});

for (const cause of ["ice-failed", "channel-closed"] as const) test(`six automatic reconnects in ten minutes keep ${cause} at give-up`, async () => {
  const f = await reconnecting();
  try {
    for (let i = 0; i < 6; i++) { await f.drop(); await f.tick(150); expect(f.store.get().reconnected).toBe(true); }
    await f.drop(cause); await f.tick(60_000);
    expect(f.provider.sessions).toHaveLength(7); expect(f.store.get().error).toBe("RECONNECT_GAVE_UP");
    expect(f.sounds.slice(-2)).toEqual(["disconnect", "give-up"]);
    const capped = Object.values(f.storage.read().sessions).at(-1)!;
    expect(f.service.admission.transcriptRecord(capped.id).entries.find(row => row.kind === "session_end")?.data).toMatchObject({ reason: "transport", cause });
    expect(f.sounds.filter(row => row === "give-up")).toHaveLength(1);
    await f.store.start({ project: "fixture", locale: "en" });
    const fresh = Object.values(f.storage.read().sessions).at(-1)!;
    f.provider.replay(fresh.providerId!, { type: "session.output_transcript.delta", event_id: "fresh-reply", delta: "The next check passed.", start_ms: 0, end_ms: 1000 });
    await f.service.drain(fresh.id); await f.adapter.refresh(); await f.drop(); await f.tick(150);
    expect(f.provider.sessions).toHaveLength(9); expect(f.store.get().reconnected).toBe(true);
  } finally { await f.dispose(); }
});

for (const failFirstPoll of [true, false]) test(`resumed ${failFirstPoll ? "first poll fails and retries" : "playback refusal stops with a resumable drop"}`, async () => {
  const f = await reconnecting({ failFirstPoll, audioRefused: !failFirstPoll });
  try {
    await f.drop(); await f.tick(150);
    const failed = Object.values(f.storage.read().sessions).at(-1)!;
    expect(f.service.admission.transcriptRecord(failed.id).entries.find(row => row.kind === "session_end")?.data.reason).toBe("transport");
    expect(f.service.admission.transcriptRecord(failed.id).entries.find(row => row.kind === "session_end")?.data.cause).toBe(failFirstPoll ? "viewer-unreachable" : "audio-refused");
    if (failFirstPoll) { await f.tick(1000); expect(f.store.get().reconnected).toBe(true); }
    else {
      expect(f.store.get().phase).toBe("offline"); expect(f.store.get().resumable?.sessionId).toBe(failed.id); expect(f.sounds.filter(sound => sound === "give-up")).toHaveLength(1);
      await f.store.start({ project: "fixture", locale: "en", resume: failed.id }); expect(f.store.get().reconnected).toBe(true);
      expect(f.requests.filter(row => row.action === "start").at(-1)?.resume).toBe(failed.id);
    }
  } finally { await f.dispose(); }
});

test("a resumed SDP answer that cannot be applied closes as a peer drop and the next attempt continues it", async () => {
  const f = await reconnecting({ answerError: "PROVIDER_ERROR" });
  try {
    await f.drop(); await f.tick(150);
    const failed = Object.values(f.storage.read().sessions).at(-1)!;
    expect(f.service.admission.transcriptRecord(failed.id).entries.find(row => row.kind === "session_end")?.data).toMatchObject({ reason: "transport", cause: "ice-failed" });
    await f.tick(1000); expect(f.store.get().reconnected).toBe(true);
  } finally { await f.dispose(); }
});

for (const connected of [true, false]) test(`slice 2: resume poll waits for ${connected ? "connected" : "five seconds"} and carries the cut before cleanup`, async () => {
  const f = fixture();
  f.media.answer = async () => {};
  const events: CompanionEvent[] = []; f.adapter.subscribe(event => events.push(event));
  await f.adapter.start({ project: "fixture", locale: "en" });
  f.push(f.event({ type: "transcript.snapshot", speaker: "companion", itemId: "live-companion-1", text: "First. Second. Third.", final: true, startMs: 0, endMs: 10_000 }));
  f.push(f.event({ type: "transcript.snapshot", speaker: "companion", itemId: "live-companion-2", text: "Unheard.", final: true }));
  f.push(f.event({ type: "transcript.snapshot", speaker: "operator", itemId: "live-operator-3", text: "And", final: false }));
  await f.adapter.refresh();
  f.callbacks.playback({ speaking: true, rms: 0.5, playedMs: 4250 });
  f.callbacks.playback({ speaking: false, rms: 0, playedMs: 4500 });
  f.advance(1500); // lastPlayed holds the cut after the quiet tail.
  f.callbacks.lost("PROVIDER_ERROR", "ice-failed");
  for (let i = 0; i < 30; i++) await Promise.resolve();
  const before = f.pollCount;
  const start = f.adapter.start({ project: "fixture", locale: "en", resume: "fixture-session" });
  let done = false; void start.then(() => { done = true; });
  for (let i = 0; i < 30; i++) await Promise.resolve();
  const resume = f.requests.filter(row => row.action === "start").at(-1)!;
  expect(resume.cursor).toEqual({ heard: { itemId: "live-companion-1", playedMs: 4250 }, unplayed: ["live-companion-2"], operatorOpen: "live-operator-3" });
  expect(done).toBe(false);
  await f.adapter.refresh();
  await f.adapter.command({ type: "mute", muted: true });
  expect(f.pollCount).toBe(before);
  if (connected) f.callbacks.connection("connected");
  else { f.advance(4999); await Promise.resolve(); expect(done).toBe(false); f.advance(1); }
  await start;
  expect(f.pollCount).toBe(before + 1);
  expect(events.filter(event => event.type === "session.ready")).toHaveLength(2);
  await f.adapter.dispose();
});

for (const serverFinalizes of [true, false]) test(`slice 2: ${serverFinalizes ? "server final snapshot" : "provider completion marker"} preserves operator cut semantics`, async () => {
  const f = fixture();
  await f.adapter.start({ project: "fixture", locale: "en" });
  f.push(f.event({ type: "transcript.snapshot", speaker: "operator", itemId: "live-operator-1", text: "Please finish this", final: false }));
  await f.adapter.refresh();
  if (serverFinalizes) {
    f.push(f.event({ type: "transcript.snapshot", speaker: "operator", itemId: "live-operator-1", text: "Please finish this", final: true }));
  } else {
    f.push(f.event({ type: "transcript.snapshot", speaker: "operator", itemId: "live-operator-1", text: "Please finish this", final: true }));
    f.push(f.event({ type: "transcript.final", speaker: "operator", itemId: "live-operator-1", text: "Please finish this" }));
  }
  f.push(f.event({ type: "session.closed", reason: "transport", incomplete: true }));
  await f.adapter.refresh();
  await f.adapter.start({ project: "fixture", locale: "en", resume: "fixture-session" });
  const request = f.requests.filter(row => row.action === "start").at(-1)!;
  expect(request.cursor).toEqual(serverFinalizes ? { unplayed: [], operatorOpen: "live-operator-1" } : { unplayed: [] });
  await f.adapter.dispose();
});
