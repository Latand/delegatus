import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resetOperatorSettingsForTests, updateOperatorSettings } from "@/lib/operator/settings";
import { requestSchema, type ExternalRelayRequest } from "./protocol";
import { contextRequest } from "./request.fixture";
import { ownerTierFor } from "./profile";
import { ownerContinuationPrompt, ownerRunPrompt } from "./ownerRun";
import { answerPrompt, conversationRoundPrompt, conversationTurnPrompt, promptConversationMessage, toolRoundPrompt } from "./prompt";
import type { RelayConversation } from "./conversations";
import { relayClock, relayClockSection, relayTimeZone } from "./relayClock";

/* A model that reads a UTC sent_at as the owner's wall clock is off by the zone's offset. Every relay turn carries the
   owner's zone, the local now and each row's local time. The instants below are synthetic. */

const WINTER = "2026-01-20T13:45:10Z"; // Kyiv is UTC+2
const SUMMER = "2026-07-21T13:45:10Z"; // Kyiv is UTC+3

let sandbox = "";
let previous: string | undefined;
beforeEach(() => {
  previous = process.env.LLV_STATE_DIR;
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-relay-clock-"));
  process.env.LLV_STATE_DIR = sandbox;
  resetOperatorSettingsForTests();
  updateOperatorSettings({ timeZone: "Europe/Kyiv" }, "2026-09-25T10:00:00.000Z");
});
afterEach(() => {
  setSystemTime();
  if (previous === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previous;
  resetOperatorSettingsForTests();
  fs.rmSync(sandbox, { recursive: true, force: true });
});

function request(sentAt: string, earlier = "2026-01-19T21:30:00Z"): ExternalRelayRequest {
  const base = contextRequest.input.conversation[0];
  return requestSchema.parse({ ...contextRequest, input: { ...contextRequest.input,
    requester: { ...contextRequest.input.requester, is_owner: true },
    conversation: [
      { ...base, id: "earlier", author: { key: "u2", name: "Member", self: false }, sent_at: earlier, text: "Earlier" },
      { ...base, sent_at: sentAt },
    ],
  } });
}
const clockOf = (prompt: string) => JSON.parse(prompt.match(/<owner_clock>\n([^\n]+)\n<\/owner_clock>/)![1]!);
const rowsOf = (prompt: string) => [...prompt.matchAll(/<conversation>\n([^]*?)\n<\/conversation>/g)].flatMap(match => JSON.parse(match[1]!)) as Record<string, unknown>[];
const RULE = "Times for people are stated and computed in the owner's time zone, Europe/Kyiv.";

test("a winter instant renders UTC+2 and a summer instant renders UTC+3", () => {
  expect(clockOf(relayClockSection(relayClock(Date.parse(WINTER))))).toEqual({ time_zone: "Europe/Kyiv", utc_offset: "UTC+2",
    now_local: "2026-01-20T15:45:10+02:00", weekday: "Tuesday", now_utc: "2026-01-20T13:45:10.000Z" });
  expect(clockOf(relayClockSection(relayClock(Date.parse(SUMMER))))).toEqual({ time_zone: "Europe/Kyiv", utc_offset: "UTC+3",
    now_local: "2026-07-21T16:45:10+03:00", weekday: "Tuesday", now_utc: "2026-07-21T13:45:10.000Z" });
  expect(relayClockSection(relayClock(Date.parse(WINTER)))).toContain(RULE);
});

test("each row keeps its UTC sent_at and gains sent_at_local right after it, at the offset of its own instant", () => {
  const clock = relayClock(Date.parse(WINTER));
  const [earlier, current] = request(WINTER, "2026-07-15T21:30:00Z").input.conversation;
  const row = promptConversationMessage(current!, clock);
  expect(row.sent_at).toBe(WINTER);
  expect(row.sent_at_local).toBe("2026-01-20T15:45:10+02:00");
  expect(Object.keys(row).slice(Object.keys(row).indexOf("sent_at"), Object.keys(row).indexOf("sent_at") + 2)).toEqual(["sent_at", "sent_at_local"]);
  // A row from before the daylight-saving change keeps the summer offset.
  expect(promptConversationMessage(earlier!, clock).sent_at_local).toBe("2026-07-16T00:30:00+03:00");
  // A fraction of a second is kept digit for digit, and both strings name the same instant.
  for (const [utc, local] of [["2026-01-15T11:22:33.123456Z", "2026-01-15T13:22:33.123456+02:00"],
    ["2026-07-21T13:45:10.5Z", "2026-07-21T16:45:10.5+03:00"], ["2026-01-20T15:45:10.250+02:00", "2026-01-20T15:45:10.250+02:00"]] as const) {
    const fractional = promptConversationMessage({ ...current!, sent_at: utc }, clock).sent_at_local;
    expect(fractional).toBe(local);
    expect(Date.parse(fractional!)).toBe(Date.parse(utc));
    expect(fractional!.match(/\.\d+/)?.[0]).toBe(utc.match(/\.\d+/)?.[0]);
  }
  // Without a clock the row is unchanged, so callers that read single fields are untouched.
  expect(promptConversationMessage(current!)).not.toHaveProperty("sent_at_local");
});

test("the owner's first turn and the follow-up turn carry the zone, the local now and local row times", () => {
  for (const [now, offset, local] of [[WINTER, "UTC+2", "2026-01-20T15:45:10+02:00"], [SUMMER, "UTC+3", "2026-07-21T16:45:10+03:00"]] as const) {
    setSystemTime(new Date(now));
    const r = request(now);
    const owner = ownerTierFor({ ownerTier: true }, r)!;
    const first = ownerRunPrompt(r, owner, 30);
    const next = ownerContinuationPrompt(r, owner, 30, { seen: ["earlier"], staticDigest: null }).prompt;
    for (const prompt of [first, next]) {
      expect(clockOf(prompt)).toMatchObject({ time_zone: "Europe/Kyiv", utc_offset: offset, now_local: local });
      expect(prompt).toContain(RULE);
      expect(rowsOf(prompt).find(row => row.id === "m1")).toMatchObject({ sent_at: now, sent_at_local: local });
    }
  }
});

test("a row sent with a numeric offset keeps it in sent_at and shows the same instant locally in every prompt", () => {
  setSystemTime(new Date(WINTER));
  // 08:45:10-05:00 is 13:45:10Z, which is 15:45:10 in the owner's zone.
  const r = request("2026-01-20T08:45:10-05:00");
  const owner = ownerTierFor({ ownerTier: true }, r)!;
  const record = { seen: [], staticDigest: null } as unknown as RelayConversation;
  for (const prompt of [ownerRunPrompt(r, owner, 30), ownerContinuationPrompt(r, owner, 30, { seen: [], staticDigest: null }).prompt,
    answerPrompt(r), conversationTurnPrompt(r, record, "[round]").prompt]) {
    expect(rowsOf(prompt).find(row => row.id === "m1")).toMatchObject({ sent_at: "2026-01-20T08:45:10-05:00", sent_at_local: "2026-01-20T15:45:10+02:00" });
    expect(Date.parse(rowsOf(prompt).find(row => row.id === "m1")!.sent_at_local as string)).toBe(Date.parse(WINTER));
  }
});

test("a follow-up whose static sections are unchanged still reads a fresh clock and keeps its digest", () => {
  setSystemTime(new Date(WINTER));
  const r = request(WINTER);
  const owner = ownerTierFor({ ownerTier: true }, r)!;
  const first = ownerContinuationPrompt(r, owner, 30, { seen: [], staticDigest: null });
  setSystemTime(new Date(Date.parse(WINTER) + 3_600_000));
  const later = ownerContinuationPrompt(r, owner, 30, { seen: [], staticDigest: first.digest });
  expect(later.digest).toBe(first.digest);
  expect(later.prompt).not.toContain("<service_instructions>");
  expect(clockOf(later.prompt).now_local).toBe("2026-01-20T16:45:10+02:00");
});

test("guest and member prompts carry the same clock and local row times", () => {
  setSystemTime(new Date(WINTER));
  const r = request(WINTER);
  const guest = requestSchema.parse({ ...r, delivery: "guest", answer: { ...r.answer, progress: "none" }, input: { ...r.input,
    requester: { ...r.input.requester!, is_owner: false, is_admin: false, can_restrict_members: false },
    tools: r.input.tools!.filter(tool => tool.mode === "handoff") } });
  const record = { seen: [], staticDigest: null } as unknown as RelayConversation;
  for (const prompt of [answerPrompt(r), answerPrompt(guest), conversationTurnPrompt(r, record, "[round]").prompt,
    toolRoundPrompt(r, 1, { results: [], callsLeft: 8, final: false })]) {
    // The clock is trusted framing: it never sits under a frame that calls every section below it other people's data.
    const frame = prompt.indexOf("[You answer one chat turn");
    if (frame >= 0) expect(prompt.indexOf("<owner_clock>")).toBeLessThan(frame);
    expect(clockOf(prompt)).toMatchObject({ time_zone: "Europe/Kyiv", utc_offset: "UTC+2", now_local: "2026-01-20T15:45:10+02:00" });
    expect(prompt).toContain(RULE);
    expect(rowsOf(prompt).find(row => row.id === "m1")).toMatchObject({ sent_at: WINTER, sent_at_local: "2026-01-20T15:45:10+02:00" });
  }
  // A later round of a chained turn sends only its result batch, still under the current clock.
  const round = conversationRoundPrompt([], "[round]");
  expect(clockOf(round)).toMatchObject({ time_zone: "Europe/Kyiv", utc_offset: "UTC+2", now_local: "2026-01-20T15:45:10+02:00" });
  expect(round).toContain(RULE);
});

test("the zone comes from the operator setting, then the host, and is said as unknown only with neither", () => {
  expect(relayTimeZone()).toBe("Europe/Kyiv");
  expect(relayTimeZone(() => "America/New_York")).toBe("America/New_York");
  const host = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  expect(relayTimeZone(() => null)).toBe(host);
  expect(relayTimeZone(() => "Not/AZone")).toBe(host);
  expect(relayTimeZone(() => null, () => undefined)).toBeNull();
  const unknown = relayClockSection(relayClock(Date.parse(WINTER), null));
  expect(clockOf(unknown)).toMatchObject({ time_zone: null, utc_offset: "UTC", now_local: "2026-01-20T13:45:10+00:00" });
  expect(unknown).toContain("Times for people are stated and computed in UTC, because the owner's time zone is unknown");
});
