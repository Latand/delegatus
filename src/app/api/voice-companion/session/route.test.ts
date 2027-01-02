import { afterAll, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { soloBrowserSession } from "@/lib/agent/operatorSession";
import { FakeLiveProvider } from "@/lib/voiceCompanion/fakeProvider";
import { fixtureBoardReads } from "@/lib/voiceCompanion/boardReads.fixture";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "voice-session-route-"));
process.env.LLV_STATE_DIR = path.join(root, "state");
process.env.XDG_CONFIG_HOME = path.join(root, "config");
process.env.OPENAI_API_KEY = "";
const { CompanionStorage } = await import("@/lib/voiceCompanion/storage");
const { CompanionAdmission } = await import("@/lib/voiceCompanion/admission");
const { CompanionLiveSessions } = await import("@/lib/voiceCompanion/liveSession");
const { setCompanionSessionsForTests } = await import("@/lib/voiceCompanion/server");
const { GET, POST } = await import("./route");
beforeEach(() => fs.rmSync(path.join(root, "state"), { recursive: true, force: true }));
afterAll(() => { setCompanionSessionsForTests(undefined); fs.rmSync(root, { recursive: true, force: true }); });
function fixture(reports: import("@/lib/bridge/types").BridgeReportV1[] = [], now?: () => number, backend: "api" | "codex" = "api") {
  const storage = new CompanionStorage(now); storage.updateSettings({ enabled: true, backend });
  const provider = new FakeLiveProvider();
  if (backend === "codex") Object.defineProperty(provider, "backend", { value: "codex" });
  const admission = new CompanionAdmission(storage, { recipient: () => null, send: async () => { throw new Error("unexpected send"); }, reports: () => reports }, now);
  const service = new CompanionLiveSessions(storage, admission, fixtureBoardReads({ tasks: () => [], pipelines: () => [], activity: async () => [], messages: async () => [] }),
    provider, { key: () => "synthetic-credential", timers: false, closeTimeoutMs: 20, ...(now ? { now } : {}) });
  setCompanionSessionsForTests(service);
  return { service, admission, provider };
}
function request(body: unknown, headers = {}) {
  return new NextRequest("http://127.0.0.1/api/voice-companion/session", { method: "POST", headers: { cookie: `llv_operator=${soloBrowserSession()}`, host: "127.0.0.1", "sec-fetch-site": "same-origin", ...headers }, body: JSON.stringify(body) });
}

for (const backend of ["api", "codex"] as const) test(`slice 4: ${backend} cut route validates the cursor, enforces browser authority and refuses a closed part`, async () => {
  const f = fixture([], () => Date.UTC(2026, 10, 4, 12), backend);
  const start = await POST(request({ action: "start", project: "fixture", locale: "en", sdp: "v=0", requestId: "cut-start" }));
  expect(start.status).toBe(201);
  const part = await start.json();
  const send = (command: unknown, headers?: Record<string, string>) => POST(request({ action: "command", sessionId: part.sessionId, command }, headers));
  const cut = { type: "cut", cutId: "ice-cut", cursor: { heard: { itemId: "live-companion-1", playedMs: 200 } } };
  for (const invalid of [{ ...cut, cutId: [] }, { ...cut, cutId: "bad/id" }, { ...cut, cursor: null }, { ...cut, cursor: { text: "untrusted words" } },
    { ...cut, cursor: { heard: { ...cut.cursor.heard, playedMs: -1 } } }, { ...cut, cursor: { unplayed: Array(65).fill("live-companion-1") } }]) {
    const answer = await send(invalid);
    expect(answer.status).toBe(400);
    expect(await answer.json()).toMatchObject({ code: "INVALID_REQUEST" });
  }
  expect((await send(cut, { "sec-fetch-site": "cross-site" })).status).toBe(403);
  expect((await send(cut, { "x-llv-spawn-capability": "invalid-agent" })).status).toBe(403);
  f.provider.replay(part.providerId, { type: "session.output_transcript.delta", event_id: "cut-reply", delta: "The build passed.", start_ms: 0, end_ms: 900 });
  await f.service.drain(part.sessionId);
  const foreign = { ...cut, cutId: "foreign-cut", cursor: { heard: { itemId: "other-part", playedMs: 200 } } };
  expect((await send(foreign)).status).toBe(200);
  await f.service.events(part.sessionId, 0);
  expect(f.provider.commands.filter(row => row.type === "session.commentary.append")).toHaveLength(0);
  expect((await send(cut)).status).toBe(200);
  await f.service.events(part.sessionId, 0);
  f.provider.replay(part.providerId, { type: "session.output_transcript.delta", event_id: "cut-spoken", delta: "Shall I go on?", start_ms: 3000, end_ms: 3500 });
  await f.service.drain(part.sessionId);
  expect((await send({ ...cut, cursor: { unplayed: ["live-companion-2"] } })).status).toBe(200);
  await f.service.events(part.sessionId, 0);
  expect(f.provider.commands.filter(row => row.type === "session.commentary.append")).toHaveLength(1);
  await f.service.close(part.sessionId, "transport");
  const closed = await send(cut);
  expect(closed.status).toBe(409);
  expect(await closed.json()).toMatchObject({ code: "SESSION_CLOSED" });
});

test("browser drop causes and ICE episodes are validated and journalled without ending a recovered blip", async () => {
  const f = fixture([], () => Date.UTC(2026, 10, 4, 12));
  const first = await (await POST(request({ action: "start", project: "fixture", locale: "en", sdp: "v=0", requestId: "episode" }))).json();
  for (const command of [{ type: "episode", ms: -1, speaking: "voice" }, { type: "episode", ms: 3000, speaking: "other" }, { type: "episode", ms: "3000", speaking: null }])
    expect((await POST(request({ action: "command", sessionId: first.sessionId, command }))).status).toBe(400);
  expect((await POST(request({ action: "command", sessionId: first.sessionId, command: { type: "episode", ms: 3000, speaking: "voice" } }))).status).toBe(200);
  expect(f.admission.transcriptRecord(first.sessionId).entries.filter(row => row.kind === "connection")).toMatchObject([{ data: { ms: 3000, speaking: "voice" } }]);
  expect(f.admission.session(first.sessionId).closed).toBe(false);
  expect((await POST(request({ action: "close", sessionId: first.sessionId, reason: "transport", cause: "sideband" }))).status).toBe(400);
  for (const cause of ["ice-failed", "ice-grace", "channel-closed", "viewer-unreachable", "audio-refused"]) {
    const part = cause === "ice-failed" ? first : await (await POST(request({ action: "start", project: "fixture", locale: "en", sdp: "v=0", requestId: cause }))).json();
    expect((await POST(request({ action: "close", sessionId: part.sessionId, reason: "transport", cause }))).status).toBe(200);
    expect(f.admission.transcriptRecord(part.sessionId).entries.find(row => row.kind === "session_end")?.data).toMatchObject({ reason: "transport", cause });
  }
});

test("a resume start accepts only browser drop diagnostics and journals them when it closes the named part", async () => {
  const f = fixture([], () => Date.UTC(2026, 10, 4, 12));
  const first = await (await POST(request({ action: "start", project: "fixture", locale: "en", sdp: "v=0", requestId: "resume-diagnostic-original" }))).json();
  f.provider.replay(first.providerId, { type: "session.output_transcript.delta", event_id: "resume-diagnostic-speech", delta: "The check passed.", start_ms: 0, end_ms: 900 });
  await f.service.drain(first.sessionId);
  const resume = { action: "start", project: "fixture", locale: "en", sdp: "v=1", requestId: "resume-diagnostic-next", resume: first.sessionId };
  for (const drop of [{ cause: "watchdog" }, { cause: "ice-failed", episode: { ms: -1, speaking: "voice" } }, { cause: "ice-failed", episode: { ms: 500, speaking: "operator" }, extra: true }])
    expect((await POST(request({ ...resume, drop }))).status).toBe(400);
  const response = await POST(request({ ...resume, drop: { cause: "ice-failed", episode: { ms: 800, speaking: "operator" } } }));
  expect(response.status, JSON.stringify(await response.clone().json())).toBe(201);
  expect(f.admission.transcriptRecord(first.sessionId).entries.find(row => row.kind === "session_end")?.data)
    .toMatchObject({ reason: "transport", cause: "ice-failed", episode: { ms: 800, speaking: "operator" } });
  expect(f.provider.sessions).toHaveLength(2);
  await f.service.close((await response.json()).sessionId);
});

test("resume timing is bounded at the route and survives in the new part's journal", async () => {
  const f = fixture([], () => Date.UTC(2026, 10, 4, 12));
  const p = await (await POST(request({ action: "start", project: "fixture", locale: "en", sdp: "v=0", requestId: "timed-original" }))).json();
  f.provider.replay(p.providerId, { type: "session.output_transcript.delta", event_id: "timed-speech", delta: "The build passed.", start_ms: 0, end_ms: 1000 });
  await f.service.drain(p.sessionId);
  await POST(request({ action: "close", sessionId: p.sessionId, reason: "transport", cause: "ice-failed", episode: { ms: 3000, speaking: "voice" } }));
  const input = { action: "start", project: "fixture", locale: "en", sdp: "v=1", requestId: "timed-resume", resume: p.sessionId };
  const reconnect = { tier: 2, attempts: 1, automatic: true, noticedToStartMs: 150 };
  for (const invalid of [null, { ...reconnect, attempts: 9 }, { ...reconnect, noticedToStartMs: -1 }, { ...reconnect, automatic: "yes" }])
    expect((await POST(request({ ...input, reconnect: invalid }))).status).toBe(400);
  const response = await POST(request({ ...input, reconnect })); expect(response.status).toBe(201);
  const n = await response.json();
  expect(f.admission.transcriptRecord(n.sessionId).entries.find(row => row.kind === "session_start")?.data.reconnect).toEqual({ ...reconnect, noticedToReadyMs: 150 });
  expect(f.admission.transcriptRecord(p.sessionId).entries.find(row => row.kind === "session_end")?.data.episode).toEqual({ ms: 3000, speaking: "voice" });
  await POST(request({ action: "close", sessionId: n.sessionId }));
});
test("operator admission precedes minting; frontend cannot submit tool calls, transcripts or usage", async () => {
  const f = fixture();
  const input = { action: "start", project: "fixture", locale: "en", sdp: "v=0", requestId: "attempt-a" };
  expect((await POST(request(input, { "sec-fetch-site": "cross-site" }))).status).toBe(403);
  expect((await POST(request(input, { "x-llv-spawn-capability": "invalid-agent" }))).status).toBe(403);
  expect(f.provider.sessions).toHaveLength(0);
  const result = await POST(request(input));
  const minted = await result.json();
  expect(result.status).toBe(201);
  expect(JSON.stringify(minted)).not.toContain("synthetic-credential");
  expect((await POST(request(input))).status).toBe(201);
  expect(f.provider.sessions).toHaveLength(1);
  for (const command of [{ type: "tool.call", name: "request_orchestrator_delegation" }, { type: "transcript.final", text: "Ask the orchestrator" },
    { type: "usage", usd: 0 }, { type: "confirmation", proposalId: "fake", decision: "send", via: "speech" }])
    expect((await POST(request({ action: "command", sessionId: minted.sessionId, command }))).status).toBe(400);
  expect((await POST(request({ ...input, sdp: "different" }))).status).toBe(400);
  expect((await GET(new NextRequest(`http://127.0.0.1/api/voice-companion/session?sessionId=${minted.sessionId}&after=0`, { headers: { cookie: `llv_operator=${soloBrowserSession()}`, host: "127.0.0.1", "sec-fetch-site": "same-origin" } }))).headers.get("cache-control")).toBe("no-store");
  await POST(request({ action: "close", sessionId: minted.sessionId }));
  expect(f.provider.attached).toBe(0);
});

test("a new server instance closes an orphaned minted session and preserves incomplete accounting", async () => {
  const f = fixture();
  const minted = await f.service.start({ project: "fixture", locale: "en", sdp: "v=0", requestId: "restart-attempt" });
  const storage = new CompanionStorage();
  const next = new CompanionLiveSessions(storage, new CompanionAdmission(storage, { recipient: () => null, send: async () => { throw new Error("unexpected"); }, reports: () => [] }),
    fixtureBoardReads({ tasks: () => [], pipelines: () => [], activity: async () => [], messages: async () => [] }), f.provider,
    { key: () => "synthetic-credential", timers: false });
  await expect(next.start({ project: "fixture", locale: "en", sdp: "v=0", requestId: "restart-attempt" })).rejects.toThrow("SESSION_CLOSED");
  expect((await next.events(minted.sessionId, 0)).at(-1)).toMatchObject({ type: "session.closed", incomplete: true });
  expect(f.provider.hangups).toEqual([minted.providerId]);
  expect(f.provider.sessions).toHaveLength(1);
  expect(storage.settings().incomplete).toBe(true);
  // Release the original test-owned connection after simulating process loss.
  f.provider.disconnect(minted.providerId);
});

const get = (sessionId: string) => GET(new NextRequest(`http://127.0.0.1/api/voice-companion/session?sessionId=${sessionId}&after=0`, { headers: { cookie: `llv_operator=${soloBrowserSession()}`, host: "127.0.0.1", "sec-fetch-site": "same-origin" } }));

test("reopening a closed transcript ingests fresh standalone reports once without speaking", async () => {
  const reports: import("@/lib/bridge/types").BridgeReportV1[] = [];
  const f = fixture(reports);
  const minted = await (await POST(request({ action: "start", project: "fixture", locale: "en", sdp: "v=0", requestId: "closed-transcript" }))).json();
  await POST(request({ action: "close", sessionId: minted.sessionId }));
  expect(f.admission.session(minted.sessionId)).toMatchObject({ closed: true, proposals: {} });
  const commands = f.provider.commands.length;
  reports.push({ id: "after-hangup", seq: 1, project: "fixture", at: "2026-10-10T12:00:00Z", class: "completed", body: "The independent review is complete.",
    origin: { kind: "manager", conversationId: "conversation_fixture", role: "orchestrator" } });
  for (let visit = 0; visit < 2; visit++) {
    const response = await GET(new NextRequest(`http://127.0.0.1/api/voice-companion/session?sessionId=${minted.sessionId}&view=transcript`,
      { headers: { cookie: `llv_operator=${soloBrowserSession()}`, host: "127.0.0.1", "sec-fetch-site": "same-origin" } }));
    expect(response.status).toBe(200);
    const record = await response.json();
    expect(record.entries.filter((entry: { kind: string }) => entry.kind === "report")).toMatchObject([
      { id: "report-after-hangup", data: { project: "fixture", text: reports[0].body } },
    ]);
  }
  expect(f.provider.commands).toHaveLength(commands);
  expect(f.provider.attached).toBe(0);
});

test("a transcript that repeats the provider key is answered and stored without it", async () => {
  const f = fixture();
  const minted = await (await POST(request({ action: "start", project: "fixture", locale: "en", sdp: "v=0", requestId: "echo" }))).json();
  f.provider.replay(minted.providerId, { type: "session.output_transcript.delta", event_id: "echo", delta: "synthetic-credential", start_ms: 0, end_ms: 100 });
  await f.service.drain(minted.sessionId);
  const answer = await get(minted.sessionId);
  const body = await answer.text();
  expect(answer.status).toBe(200);
  expect(body).toContain("transcript.snapshot");
  expect(body).not.toContain("synthetic-credential");
  expect(fs.readFileSync(path.join(root, "state", "voice-companion.json"), "utf8")).not.toContain("synthetic-credential");
  await POST(request({ action: "close", sessionId: minted.sessionId }));
});

test("after a restart a new Talk with a new request closes the orphan first; its old id is never polled", async () => {
  const f = fixture();
  const old = await f.service.start({ project: "fixture", locale: "en", sdp: "v=0", requestId: "old-tab" });
  const storage = new CompanionStorage();
  const restarted = new CompanionLiveSessions(storage, new CompanionAdmission(storage, { recipient: () => null, send: async () => { throw new Error("unexpected"); }, reports: () => [] }),
    fixtureBoardReads({ tasks: () => [], pipelines: () => [], activity: async () => [], messages: async () => [] }), f.provider, { key: () => "synthetic-credential", timers: false, closeTimeoutMs: 20 });
  setCompanionSessionsForTests(restarted);
  const started = await POST(request({ action: "start", project: "fixture", locale: "en", sdp: "v=0", requestId: "new-tab" }));
  expect(started.status).toBe(201);
  const fresh = await started.json();
  expect(f.provider.hangups).toEqual([old.providerId]);
  const sessions = storage.read().sessions;
  expect(sessions[old.sessionId].closed).toBe(true);
  expect(Object.values(sessions).filter(row => !row.closed).map(row => row.id)).toEqual([fresh.sessionId]);
  expect(storage.read().charges[old.sessionId]).toMatchObject({ reserved: false, incomplete: true });
  await POST(request({ action: "close", sessionId: fresh.sessionId }));
  f.provider.disconnect(old.providerId);
});

test("a mint whose SDP answer or session id echoes the credential is refused, hung up, and stored and answered nowhere", async () => {
  const key = "synthetic-credential";
  // A credential laid out in pieces: a space, a tab, a folded line or an invisible format character between them.
  const spread = (text: string, gap: string) => text.match(/.{1,4}/g)!.join(gap);
  const separated = { space: " ", tab: "\t", fold: "\r\n ", "zero-width": "\u200b", joiner: "\u2060", bom: "\ufeff", soft: "\u00ad" };
  const echoes: Record<string, string> = { sdp: key, piece: key.slice(2, 19),
    ...Object.fromEntries(Object.entries(separated).flatMap(([name, gap]) => [[`${name}-key`, spread(key, gap)], [`${name}-piece`, spread(key.slice(2, 19), gap)]])) };
  const joined = (text: string) => text.replace(/[\s\u00ad\u200b-\u200f\u2028-\u202f\u205f-\u2064\ufeff]/g, "").replace(/\\u[0-9a-f]{4}|\\[rnt]/gi, "");
  for (const echo of ["id", ...Object.keys(echoes)]) {
    fs.rmSync(path.join(root, "state"), { recursive: true, force: true });
    const f = fixture();
    f.provider.answer = () => echo === "id" ? { id: `live_${key}`, sdp: "v=0\r\ns=-\r\n" }
      : { sdp: `v=0\r\ns=fake-answer\r\na=x-note:${echoes[echo]}\r\na=ice-pwd:Xc8fT2vQm9pLr4sWd7yZa1bN\r\n` };
    const answer = await POST(request({ action: "start", project: "fixture", locale: "en", sdp: "v=0", requestId: `echo-${echo}` }));
    const body = await answer.text();
    expect(answer.status, echo).toBeGreaterThanOrEqual(400);
    for (const surface of [body, fs.readFileSync(path.join(root, "state", "voice-companion.json"), "utf8")]) {
      expect(joined(surface), echo).not.toContain(key);
      expect(joined(surface), echo).not.toContain(key.slice(2, 18));
    }
    expect(f.provider.hangups, echo).toHaveLength(1);
    expect(f.provider.attached, echo).toBe(0);
    const retry = await POST(request({ action: "start", project: "fixture", locale: "en", sdp: "v=0", requestId: `echo-${echo}` }));
    expect(retry.status, `${echo} retry`).toBeGreaterThanOrEqual(400);
    expect(joined(await retry.text()), `${echo} retry`).not.toContain(key.slice(2, 18));
    expect(f.provider.sessions, `${echo}: a retry mints nothing more`).toHaveLength(1);
  }
  // A real negotiation answer, its own ICE password included, passes unchanged.
  fs.rmSync(path.join(root, "state"), { recursive: true, force: true });
  const f = fixture();
  const sdp = "v=0\r\no=- 4611731400430051336 2 IN IP4 127.0.0.1\r\ns=-\r\na=ice-ufrag:Kq3L\r\na=ice-pwd:Xc8fT2vQm9pLr4sWd7yZa1bN\r\na=fingerprint:sha-256 7B:8B:F0:65:5F:78:E2:51\r\n";
  f.provider.answer = () => ({ sdp });
  const answer = await POST(request({ action: "start", project: "fixture", locale: "en", sdp: "v=0", requestId: "plain" }));
  expect(answer.status).toBe(201);
  expect((await answer.json()).sdp).toBe(sdp);
  await f.service.close(Object.values(f.service.storage.read().sessions)[0].id);
});

function restartedService(provider: FakeLiveProvider, now: () => number = Date.now) {
  const storage = new CompanionStorage(now);
  const service = new CompanionLiveSessions(storage, new CompanionAdmission(storage, { recipient: () => null, send: async () => { throw new Error("unexpected"); }, reports: () => [] }, now),
    fixtureBoardReads({ tasks: () => [], pipelines: () => [], activity: async () => [], messages: async () => [] }), provider, { key: () => "synthetic-credential", timers: false, closeTimeoutMs: 20, now });
  setCompanionSessionsForTests(service);
  return { storage, service };
}

test("a mint whose answer was lost keeps its reservation and blocks every new paid session, across a restart, until it is reconciled", async () => {
  const f = fixture();
  f.provider.createFailures = ["lost"];
  const first = await POST(request({ action: "start", project: "fixture", locale: "en", sdp: "v=0", requestId: "lost-answer" }));
  expect(first.status).toBeGreaterThanOrEqual(400);
  expect(await first.json()).toEqual({ code: "MINT_UNCERTAIN" });
  // The same service, then a restarted one, mint nothing more while the first may be open.
  expect(await (await POST(request({ action: "start", project: "fixture", locale: "en", sdp: "v=0", requestId: "same-service" }))).json()).toEqual({ code: "MINT_UNCERTAIN" });
  let now = Date.now();
  const restarted = restartedService(f.provider, () => now);
  await restarted.service.recover();
  const second = await POST(request({ action: "start", project: "fixture", locale: "en", sdp: "v=0", requestId: "after-restart" }));
  expect(await second.json()).toEqual({ code: "MINT_UNCERTAIN" });
  expect(f.provider.sessions).toHaveLength(1);
  expect(f.provider.hangups).toHaveLength(0);
  const [row] = Object.values(restarted.storage.read().sessions);
  expect(row).toMatchObject({ closed: true, remoteOpen: true, mintUncertain: true });
  expect(restarted.storage.read().charges[row.id]).toMatchObject({ reserved: false, incomplete: true });
  expect(restarted.storage.read().charges[row.id].usd).toBeGreaterThanOrEqual(0.27);
  expect(restarted.storage.settings().incomplete).toBe(true);
  // The provider documents no way to list sessions or a WebRTC lifetime, so the
  // length of the local reservation proves nothing: after five minutes, and
  // after another restart, the first is still unaccounted for and still charged.
  now += 5 * 60_000 + 1;
  const later = restartedService(f.provider, () => now);
  await later.service.recover();
  const third = await POST(request({ action: "start", project: "fixture", locale: "en", sdp: "v=0", requestId: "after-five-minutes" }));
  expect(await third.json()).toEqual({ code: "MINT_UNCERTAIN" });
  expect([f.provider.sessions.length, f.provider.hangups.length]).toEqual([1, 0]);
  expect(later.storage.read().sessions[row.id]).toMatchObject({ remoteOpen: true, mintUncertain: true });
  expect(later.storage.settings()).toMatchObject({ uncertainSession: true, incomplete: true });
  const heldUsd = later.storage.read().charges[row.id].usd;
  expect(heldUsd).toBeGreaterThanOrEqual(300 * 0.05 / 60);
  // Only the operator, who can see the provider's own usage, releases it; the charge stays as it is, incomplete.
  const { PUT: settingsPUT } = await import("../settings/route");
  const released = await settingsPUT(new NextRequest("http://127.0.0.1/api/voice-companion/settings", { method: "PUT",
    headers: { cookie: `llv_operator=${soloBrowserSession()}`, host: "127.0.0.1", "sec-fetch-site": "same-origin" }, body: JSON.stringify({ releaseUncertainSession: true }) }));
  expect(await released.json()).toMatchObject({ uncertainSession: false, incomplete: true });
  expect(later.storage.read().sessions[row.id]).toMatchObject({ remoteOpen: false });
  expect(later.storage.read().sessions[row.id].mintUncertain).toBeUndefined();
  expect(later.storage.read().charges[row.id]).toMatchObject({ reserved: false, incomplete: true });
  expect(later.storage.read().charges[row.id].usd).toBeGreaterThanOrEqual(heldUsd);
  const fourth = await POST(request({ action: "start", project: "fixture", locale: "en", sdp: "v=0", requestId: "released" }));
  expect(fourth.status).toBe(201);
  expect(f.provider.sessions).toHaveLength(2);
  await POST(request({ action: "close", sessionId: (await fourth.json()).sessionId }));
});

test("a restart between the provider creating a session and its id being recorded mints nothing more", async () => {
  const f = fixture();
  f.provider.createFailures = ["hang"];
  void f.service.start({ project: "fixture", locale: "en", sdp: "v=0", requestId: "never-answered" }).catch(() => undefined);
  for (let waited = 0; waited < 50 && f.provider.sessions.length === 0; waited += 1) await new Promise(resolve => setTimeout(resolve, 2));
  expect(f.provider.sessions).toHaveLength(1);
  restartedService(f.provider);
  const answer = await POST(request({ action: "start", project: "fixture", locale: "en", sdp: "v=0", requestId: "new-tab" }));
  expect(await answer.json()).toEqual({ code: "MINT_UNCERTAIN" });
  expect(f.provider.sessions).toHaveLength(1);
});

test("a mint the provider refused outright leaves no barrier and no charge", async () => {
  const f = fixture();
  f.provider.createFailures = ["refused"];
  const refused = await POST(request({ action: "start", project: "fixture", locale: "en", sdp: "v=0", requestId: "refused" }));
  expect(await refused.json()).toEqual({ code: "PROVIDER_ERROR" });
  const [row] = Object.values(f.service.storage.read().sessions);
  expect(row).toMatchObject({ closed: true, remoteOpen: false });
  expect(f.admission.transcriptRecord(row.id).entries.find(entry => entry.kind === "session_end")?.data.cause).toBe("mint-failed");
  expect(f.service.storage.read().charges[row.id]).toMatchObject({ reserved: false, usd: 0 });
  const next = await POST(request({ action: "start", project: "fixture", locale: "en", sdp: "v=0", requestId: "next" }));
  expect(next.status).toBe(201);
  expect(f.provider.sessions).toHaveLength(1);
  await POST(request({ action: "close", sessionId: (await next.json()).sessionId }));
});


test("the operator can read the complete transcript after close, while foreign and agent callers cannot", async () => {
  // Frozen: speech offsets are stored on the call's timeline, which a running clock moves by however long the start took.
  const at = Date.parse("2026-11-01T09:30:00Z");
  const f = fixture([], () => at);
  const session = await f.service.start({ project: "fixture", locale: "en", sdp: "v=0" });
  f.provider.replay(session.providerId, { type: "session.input_transcript.delta", event_id: "utterance", delta: "Hello", start_ms: 0, end_ms: 400 },
    { type: "session.output_transcript.delta", event_id: "reply", delta: "Hello there", start_ms: 500, end_ms: 900 });
  await f.service.drain(session.sessionId);
  await f.service.close(session.sessionId);
  const read = (headers = {}) => GET(new NextRequest(`http://127.0.0.1/api/voice-companion/session?sessionId=${session.sessionId}&view=transcript`,
    { headers: { cookie: `llv_operator=${soloBrowserSession()}`, host: "127.0.0.1", "sec-fetch-site": "same-origin", ...headers } }));
  expect((await read({ "sec-fetch-site": "cross-site" })).status).toBe(403);
  expect((await read({ "x-llv-spawn-capability": "agent" })).status).toBe(403);
  const response = await read();
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const record = await response.json();
  expect(record.entries.map((entry: { kind: string }) => entry.kind)).toEqual(["session_start", "utterance", "reply", "session_end"]);
  expect(record.entries[1].data).toMatchObject({ text: "Hello", final: true, startMs: 0, endMs: 400 });
  expect(record.truncated).toBe(false);
});

test("session events and transcript return the same usage contract; context changes keep the initial transcript project", async () => {
  const f = fixture();
  const input = { action: "start", project: "fixture", locale: "en", sdp: "v=0", requestId: "context-contract" };
  const minted = await (await POST(request(input))).json();
  expect(f.service.storage.read().sessions[minted.sessionId].startedBy).toEqual({ operator: true });
  const toggle = (enabled: unknown) => POST(request({ action: "command", sessionId: minted.sessionId, command: { type: "hands-free", enabled } }));
  expect((await toggle("true")).status).toBe(400);
  expect((await toggle(true)).status).toBe(200);
  expect((await (await get(minted.sessionId)).json()).events).toContainEqual(expect.objectContaining({ type: "hands-free.updated", enabled: true }));
  for (const project of ["another-project", null]) {
    const answer = await POST(request({ action: "context", sessionId: minted.sessionId, project }));
    expect(answer.status).toBe(200);
    expect(f.service.storage.read().sessions[minted.sessionId]).toMatchObject({ project: "fixture", currentProject: project });
  }
  const events = await (await get(minted.sessionId)).json();
  expect(events.usage).toEqual(f.service.storage.usageFor(minted.sessionId));
  const transcript = await GET(new NextRequest(`http://127.0.0.1/api/voice-companion/session?sessionId=${minted.sessionId}&view=transcript`,
    { headers: { cookie: `llv_operator=${soloBrowserSession()}`, host: "127.0.0.1", "sec-fetch-site": "same-origin" } }));
  expect((await transcript.json()).usage).toEqual(events.usage);
  for (const project of [undefined, 42, ""]) expect((await POST(request({ action: "context", sessionId: minted.sessionId, project }))).status).toBe(400);
  await f.service.close(minted.sessionId);
});

test("a team call is private to its starting human across events, transcripts, commands, context, start retry and closeRequest", async () => {
  const { claimInstall, createInvite, redeemJoin } = await import("@/lib/team/members");
  const { teamStore, resetTeamStoreForTests } = await import("@/lib/team/store");
  const { MEMBER_COOKIE } = await import("@/lib/team/sessions");
  resetTeamStoreForTests();
  const store = teamStore();
  const device = { surface: "desktop" as const, browser: "chrome" as const };
  const owner = claimInstall(store, "Owner", device);
  const starter = redeemJoin(store, createInvite(store, owner.member, null).code, "Starter", device);
  const cookie = (value: string) => ({ cookie: `${MEMBER_COOKIE}=${value}` });
  const f = fixture();
  const input = { action: "start", project: "fixture", locale: "en", sdp: "v=0", requestId: "team-private" };
  expect(await (await POST(request(input))).json()).toEqual({ code: "MEMBER_REQUIRED" });
  expect(f.provider.sessions).toHaveLength(0);
  const created = await POST(request(input, cookie(starter.cookie)));
  expect(created.status).toBe(201);
  const minted = await created.json();
  expect(f.service.storage.read().sessions[minted.sessionId].startedBy).toEqual({ memberId: starter.member.id });
  const read = (view: string, value: string) => GET(new NextRequest(`http://127.0.0.1/api/voice-companion/session?sessionId=${minted.sessionId}&view=${view}`,
    { headers: { host: "127.0.0.1", "sec-fetch-site": "same-origin", ...cookie(value) } }));
  for (const view of ["events", "transcript"]) {
    expect((await read(view, owner.cookie)).status).toBe(401);
    expect((await read(view, starter.cookie)).status).toBe(200);
  }
  for (const body of [input, { action: "close", requestId: input.requestId }, { action: "close", sessionId: minted.sessionId },
    { action: "command", sessionId: minted.sessionId, command: { type: "hands-free", enabled: true } },
    { action: "context", sessionId: minted.sessionId, project: null }, { action: "command", sessionId: minted.sessionId, command: { type: "mute", muted: true } },
    { action: "command", sessionId: minted.sessionId, command: { type: "cut", cutId: "foreign-cut", cursor: {} } }]) {
    expect(await (await POST(request(body, cookie(owner.cookie)))).json()).toEqual({ code: "MEMBER_REQUIRED" });
  }
  expect(f.provider.attached).toBe(1);
  expect(JSON.stringify(f.service.storage.read())).not.toContain(starter.cookie);
  store.updateMember({ ...starter.member, status: "revoked", revokedAt: new Date().toISOString() });
  expect((await read("events", starter.cookie)).status).toBe(401);
  expect((await POST(request({ action: "close", requestId: input.requestId }, cookie(starter.cookie)))).status).toBe(401);
  await f.service.close(minted.sessionId);
  resetTeamStoreForTests();
});

test("a dropped team call is offered and resumed only by its starting human, and only a drop is accepted as a close reason", async () => {
  const { claimInstall, createInvite, redeemJoin } = await import("@/lib/team/members");
  const { teamStore, resetTeamStoreForTests } = await import("@/lib/team/store");
  const { MEMBER_COOKIE } = await import("@/lib/team/sessions");
  const resume = await import("../resume/route");
  resetTeamStoreForTests();
  const store = teamStore();
  const device = { surface: "desktop" as const, browser: "chrome" as const };
  const owner = claimInstall(store, "Owner", device);
  const starter = redeemJoin(store, createInvite(store, owner.member, null).code, "Starter", device);
  const cookie = (value: string) => ({ cookie: `${MEMBER_COOKIE}=${value}` });
  const offered = async (value: string) => (await (await resume.GET(new NextRequest("http://127.0.0.1/api/voice-companion/resume",
    { headers: { host: "127.0.0.1", "sec-fetch-site": "same-origin", ...cookie(value) } }))).json()).resumable;
  const f = fixture();
  const minted = await (await POST(request({ action: "start", project: "fixture", locale: "en", sdp: "v=0", requestId: "team-drop" }, cookie(starter.cookie)))).json();
  const providerId = f.provider.sessions[0].id;
  f.provider.replay(providerId, { type: "session.input_transcript.delta", event_id: "said", delta: "Synthetic question.", start_ms: 0, end_ms: 900 });
  await f.service.drain(minted.sessionId);
  expect((await POST(request({ action: "close", sessionId: minted.sessionId, reason: "operator-gone" }, cookie(starter.cookie)))).status).toBe(400);
  expect((await POST(request({ action: "close", sessionId: minted.sessionId, reason: "transport" }, cookie(starter.cookie)))).status).toBe(200);
  expect(f.service.transcriptRecord(minted.sessionId).entries.find(row => row.kind === "session_end")?.data.reason).toBe("transport");

  expect(await offered(owner.cookie)).toBeNull();
  expect(await offered(starter.cookie)).toMatchObject({ sessionId: minted.sessionId });
  const again = { action: "start", project: "fixture", locale: "en", sdp: "v=0", requestId: "team-drop-again", resume: minted.sessionId };
  expect(await (await POST(request(again, cookie(owner.cookie)))).json()).toEqual({ code: "MEMBER_REQUIRED" });
  expect((await POST(request({ ...again, resume: "../escape" }, cookie(starter.cookie)))).status).toBe(400);
  expect(f.provider.sessions).toHaveLength(1);
  const resumed = await POST(request(again, cookie(starter.cookie)));
  expect(resumed.status).toBe(201);
  expect(f.provider.sessions[1].memory).toContain("operator (unanswered): Synthetic question.");
  await f.service.close((await resumed.json()).sessionId);
  resetTeamStoreForTests();
});

test("the browser's zone reaches the call's clock, and a value that is no zone starts the call anyway", async () => {
  const f = fixture();
  const start = (requestId: string, extra: Record<string, unknown>) => POST(request({ action: "start", project: "fixture", locale: "en", sdp: "v=0", requestId, ...extra }));
  const named = await start("zone-named", { timeZone: "Asia/Tokyo" });
  expect(named.status).toBe(201);
  expect(f.provider.sessions.at(-1)!.clock).toContain("Asia/Tokyo");
  await f.service.close((await named.json()).sessionId);
  for (const [requestId, timeZone] of [["zone-bad", "Not/AZone"], ["zone-number", 7], ["zone-long", "x".repeat(200)]] as const) {
    const answer = await start(requestId, { timeZone });
    expect(answer.status).toBe(201);
    expect(f.provider.sessions.at(-1)!.clock).toContain("not known");
    await f.service.close((await answer.json()).sessionId);
  }
});

test("slice 2: HTTP rejects malformed cursors before effects and passes playback evidence through the owner gate", async () => {
  const f = fixture([], () => Date.UTC(2026, 10, 11, 12));
  const input = { action: "start", project: "fixture", locale: "en", sdp: "v=0", requestId: "cursor-first" };
  expect((await POST(request({ ...input, cursor: {} }))).status).toBe(400);
  expect(f.provider.sessions).toHaveLength(0);
  const p = await (await POST(request(input))).json();
  f.provider.replay(p.providerId, { type: "session.output_transcript.delta", event_id: "cursor-speech", delta: "First. Second.", start_ms: 0, end_ms: 2000 });
  await f.service.drain(p.sessionId);
  const resume = { ...input, requestId: "cursor-next", resume: p.sessionId };
  for (const cursor of [null, [], { heard: { itemId: "live-companion-1", playedMs: -1 } }, { heard: { itemId: "live-companion-1", playedMs: "100" } }, { unplayed: Array(65).fill("item") }, { operatorOpen: "../item" }, { text: "untrusted" }])
    expect((await POST(request({ ...resume, cursor }))).status).toBe(400);
  expect(f.provider.sessions).toHaveLength(1); expect(f.admission.session(p.sessionId).closed).toBe(false);
  const response = await POST(request({ ...resume, cursor: { heard: { itemId: "live-companion-1", playedMs: 1000 } } }));
  expect(response.status).toBe(201); const n = await response.json();
  expect(f.admission.transcriptRecord(n.sessionId).entries.find(row => row.kind === "session_start")?.data.cursor)
    .toEqual({ heard: { itemId: "live-companion-1", playedMs: 1000 } });
  await f.service.close(n.sessionId);
});
