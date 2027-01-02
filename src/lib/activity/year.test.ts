import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { yearStory } from "@/components/activity/yearStory";
import { translate } from "@/lib/i18n/core";
import { INGEST_CAUGHT_UP_MS } from "./hostSources";
import { ingestTranscripts } from "./ingest";
import { ActivityStore, type TurnOwner } from "./store";
import { commitUsage, DAY, HOUR } from "./tokenStore";
import { claudeUsage, usageRecord } from "./tokenUsage.fixture";
import { readYear, YEAR_TURNS, YEAR_USAGE, type Year } from "./year";

const first = Date.UTC(2024, 0, 1), now = Date.UTC(2024, 11, 31, 12);
const old = process.env.LLV_STATE_DIR;
let store: ActivityStore;
let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "year-"));
  process.env.LLV_STATE_DIR = dir;
  store = ActivityStore.open();
  zone("UTC");
});
afterEach(() => {
  store.close();
  if (old === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = old;
  fs.rmSync(dir, { recursive: true, force: true });
});

function zone(tz: string) {
  fs.writeFileSync(path.join(dir, "activity/settings.json"), JSON.stringify({ v: 1, tz }));
  store.db.query("UPDATE usage_meta SET zone=?").run(tz);
}
const read = (at = now) => readYear(new AbortController().signal, at);
const deck = (data: Year, locale: "en" | "uk" = "en") => yearStory(data, locale, (key, params) => translate(locale, key, params));
const owner: TurnOwner = { conversation: "one", engine: "claude", role: "builder", pipelineId: null, stageId: null, project: null };
function transcript(rows: unknown[]) {
  const file = path.join(dir, "activity.jsonl");
  fs.writeFileSync(file, rows.map(row => JSON.stringify(row) + "\n").join(""));
  const { size, mtimeMs } = fs.statSync(file);
  return async (at: number, complete = true) => {
    const result = await ingestTranscripts([{ path: file, engine: "claude", size, mtimeMs }], {
      store, listedAt: at, now: () => at, complete,
      resolver: () => () => ({ registered: true, launch: "operator", project: null, conversation: "one", agent: owner }),
    });
    expect(result.failures).toEqual([]);
    return result;
  };
}
const prompt = (timestamp: string) => ({
  type: "user", timestamp, uuid: "turn", promptId: "prompt", sessionId: "session", entrypoint: "cli", promptSource: "typed",
  message: { role: "user", content: "start" },
});
function turn(conversation: string, start: number, end: number) {
  const turn = { start, end };
  store.commitFile(conversation, { offset: 1, size: 1, mtimeMs: end, prompted: false,
    facts: { engine: "claude", cwd: null, entrypoint: null, sessionMeta: null, turn } }, [], {}, start,
  { owner: { ...owner, conversation }, turns: [turn] });
}
function usage(id: string, model = "claude-sonnet-5-5", engine: TurnOwner["engine"] = "claude") {
  const rec = usageRecord(id, now - HOUR);
  rec.counts.cacheWrite1h = rec.counts.cacheWrite;
  rec.counts.reasoning = rec.counts.output;
  store.transaction(() => commitUsage(store.db, {
    owner: { ...owner, engine }, now, malformed: 0,
    attribution: () => ({ member: "", account: dir, model: null, tier: null }),
    records: [{ ...rec, engine, model, cumulative: { total: 120, input: 100, cached: 80, cacheWrite: 10, output: 20, reasoning: 20 } }],
  }));
}

test("clips open turns, unions generations and touching endpoints, breaks ties at the earliest instant", async () => {
  expect(deck(await read()).cards).toHaveLength(0);
  turn("a", first - DAY, first + HOUR);
  turn("a", first - DAY, first + 2 * HOUR);
  turn("a", first + HOUR, first + 3 * HOUR);
  turn("b", first + 3 * HOUR, first + 4 * HOUR);
  turn("c", now - 100, now + DAY);
  turn("x", first - 30 * DAY, first);
  const f = (await read()).fleet!;
  expect(f.daily).toHaveLength(366);
  expect(f.total).toBe(4 * HOUR + 100);
  expect(f.peak).toBeNull();
  expect(f.marathon).toEqual({ ms: 2 * HOUR, from: "2024-01-01T00:00:00", to: "2024-01-01T02:00:00", offsets: null });
  expect(f.monthly[1]).toBe(0);
  expect(f.partial).toBe(true);
  for (const id of ["one", "two"]) for (const i of [59, 60, 61, 70, 71, 72]) turn(id, first + i * DAY, first + (i + 1) * DAY);
  const full = (await read()).fleet!;
  expect(full.streak).toEqual({ start: 59, length: 3 });
  expect(full.busiest).toBe(59);
  expect(full.daily[59]).toBe(48 * HOUR);
  expect(full.peak).toEqual({ agents: 2, at: "2024-02-29T00:00:00" });
});

test("tiny positive observations stay distinct from zero and a near-full share from 100%", async () => {
  for (const i of [1, 3, 5]) turn(String(i), first + i * DAY, first + i * DAY + 1);
  usage("first");
  usage("second", "unknown", "codex");
  store.db.exec("UPDATE usage_summaries SET cache_read=cache_read+10000000 WHERE dimension='all' OR key='claude'");
  const story = deck(await read());
  expect(story.cards.find(c => c.kind === "wild")?.hero).toBe("0.0000003");
  expect(story.cards.find(c => c.kind === "cache")?.hero).toBe(">99%");
  expect(story.cards.find(c => c.kind === "derby")?.line).toBe("Claude >99% vs. Codex <1%");
});

test("a single active month is named and both night shares use the same whole percentage", async () => {
  const start = first + 65 * DAY;
  turn("march", start, start + 11 * HOUR);
  const story = deck(await read());
  expect(story.portrait.chart).toMatchObject({ kind: "columns", labels: ["March"], values: [11 * HOUR] });
  expect(story.cards.find(c => c.kind === "night")?.caption).toBe("64% of all agent time");
  expect(story.portrait.award.at(-1)).toStartWith("64%");
  expect(story.cards.find(c => c.kind === "marathon")?.chart)
    .toEqual({ kind: "ruler", minutes: 660, from: "00:00", to: "11:00" });
});

test("a small independent reference counts distinct conversations in each minute", async () => {
  const minutes = Array.from({ length: 240 }, () => new Set<string>());
  for (let i = 0; i < 80; i++) {
    const id = String(i % 7), start = i * 31 % 180, end = start + i * 23 % 58 + 1;
    turn(id, first + start * 60000, first + end * 60000);
    for (let j = start; j < end; j++) minutes[j]!.add(id);
  }
  const f = (await read()).fleet!;
  expect(f.total).toBe(minutes.reduce((sum, m) => sum + m.size * 60000, 0));
  expect(f.peak?.agents).toBe(Math.max(...minutes.map(m => m.size)));
});

test("night ends at local seven on both DST changes, award uses unrounded milliseconds", async () => {
  zone("Europe/Berlin");
  turn("a", Date.UTC(2024, 2, 30, 23), Date.UTC(2024, 2, 31, 22));
  expect((await read()).fleet?.night).toBe(6 * HOUR);
  turn("b", Date.UTC(2024, 9, 26, 22), Date.UTC(2024, 9, 27, 23));
  const result = await read();
  expect(result.fleet?.night).toBe(14 * HOUR);
  expect(result.fleet?.total).toBe(48 * HOUR);
  expect(deck(result).portrait.award).toHaveLength(0);
  zone("UTC");
  turn("a", first, first + 20 * HOUR);
  expect(deck(await read(first + DAY)).portrait.award).toContain("Night Admiral");
  turn("a", first, first + 20 * HOUR + 1);
  expect(deck(await read(first + DAY)).portrait.award).toHaveLength(0);
});

for (const [tz, date, from, to] of [
  ["Europe/Kyiv", "2026-03-29", "02:45 UTC+02:00", "04:15 UTC+03:00"],
  ["Europe/Kyiv", "2026-10-25", "03:45 UTC+03:00", "03:15 UTC+02:00"],
  ["Europe/Berlin", "2026-03-29", "01:45 UTC+01:00", "03:15 UTC+02:00"],
  ["Europe/Berlin", "2026-10-25", "02:45 UTC+02:00", "02:15 UTC+01:00"],
] as const) {
  test(`marathon retains elapsed time and both offsets in ${tz} on ${date}`, async () => {
    zone(tz);
    const at = Date.parse(date + "T12:00:00Z");
    await transcript([prompt(date + "T00:45:00Z"), claudeUsage("done", date + "T01:15:00Z")])(at);
    const data = await read(at);
    expect(data.fleet?.marathon?.ms).toBe(HOUR / 2);
    for (const locale of ["uk", "en"] as const) {
      const card = deck(data, locale).cards.find(c => c.kind === "marathon");
      expect(card?.hero).toBe(locale === "uk" ? "30 хв" : "30 min");
      expect(card?.chart).toEqual({ kind: "ruler", minutes: 30, from: from.replace(" ", "\u00a0"), to: to.replace(" ", "\u00a0") });
    }
  });
}

test("the hour before Santiago skips midnight belongs entirely to the previous evening", async () => {
  zone("America/Santiago");
  const ingest = transcript([prompt("2026-09-06T03:00:00Z"), claudeUsage("done", "2026-09-06T04:00:00Z")]);
  const at = Date.UTC(2026, 8, 6, 5);
  await ingest(at);
  const data = await read(at);
  expect(data.fleet?.total).toBe(HOUR);
  expect(data.fleet?.daily.slice(247)).toEqual([HOUR, 0]);
  expect(data.fleet?.night).toBe(0);
  expect(deck(data).cards.find(c => c.kind === "marathon")?.chart)
    .toEqual({ kind: "ruler", minutes: 60, from: "Sep 5 23:00\u00a0UTC-04:00", to: "Sep 6 01:00\u00a0UTC-03:00" });
  expect(deck(data).cards.some(c => c.kind === "night")).toBe(false);
  expect(deck(data).portrait.award).toEqual([]);
});

test("an unchanged complete token pass expires inside the cache lifetime and recovers on fresh ingest", async () => {
  const ingest = transcript([claudeUsage("before", "2023-12-31T23:59:00Z"), prompt("2024-01-01T10:00:00Z"),
    claudeUsage("after", "2024-01-01T10:01:00Z")]);
  const pass = first + DAY, edge = pass + INGEST_CAUGHT_UP_MS;
  await ingest(pass);
  const check = async (at: number, partial: boolean) => {
    const data = await read(at);
    expect(data.fleet?.total).toBe(60000);
    expect(data.usage).toMatchObject({ total: 120, partial });
    const { cards, portrait } = deck(data);
    expect(cards.map(c => [c.kind, c.partial])).toEqual([["ocean", partial], ["cache", partial]]);
    expect(portrait.partial).toBe(partial ? "Partial records" : "");
  };
  await check(edge, false);
  await check(edge + 1, true);
  expect((await ingest(edge + 2)).filesSkipped).toBe(1);
  await check(edge + 2, false);
  store.setHostState("", { error: "unreadable" });
  await check(edge + 2, true);
});

test("a counted zero-token response without a turn survives as an observation only", async () => {
  expect((await read()).usage?.hasRequests).toBe(false);
  await transcript([claudeUsage("zero", new Date(now - HOUR).toISOString(), 0)])(now, false);
  const data = await read();
  expect(data.fleet?.total).toBe(0);
  expect(data.usage).toMatchObject({ hasRequests: true, total: 0, model: null, partial: true });
  expect(deck(data).cards).toEqual([]);
});

test("nested token counters, unknown leaders, ties, reconciliation, invalid subsets and zone fences", async () => {
  usage("first");
  const one = await read();
  expect(one.usage).toMatchObject({ total: 120, cache: 80, incoming: 100, derby: null, model: { best: 1, requests: 1 } });
  usage("second", dir, "codex");
  expect((await read()).usage?.model).toBeNull();
  usage("third", dir);
  const hidden = await read();
  expect(hidden.usage?.model).toBeNull();
  expect(JSON.stringify(hidden)).not.toContain(dir);
  expect(hidden.usage?.derby).toEqual({ claude: 240, codex: 120 });
  usage("fourth");
  usage("fifth");
  expect((await read()).usage?.model).toEqual({ label: "Claude Sonnet 5.5", best: 3, requests: 5 });
  for (const field of ["zone_since='2024-01-02'", "target_zone='UTC'", "expired_before='2024-01-02'", "zone='Europe/Kyiv'"]) {
    store.db.exec("UPDATE usage_meta SET " + field);
    expect((await read()).usage).toBeNull();
    store.db.exec("UPDATE usage_meta SET zone_since=NULL, target_zone=NULL, expired_before=NULL, zone='UTC'");
  }
  store.db.exec("DELETE FROM usage_summaries WHERE dimension IN ('engine','model'); UPDATE usage_meta SET version=version+1");
  expect((await read()).usage).toMatchObject({ partial: true, derby: null, model: null });
  store.db.exec("UPDATE usage_summaries SET cache_write_1h=cache_write+1; UPDATE usage_meta SET version=version+1");
  await expect(read()).rejects.toThrow("limit");
});

test("one snapshot per key, rollback, rollover, invalidation, last disconnect and deadline clean up", async () => {
  const a = new AbortController();
  const firstReader = readYear(a.signal, now), second = read();
  a.abort();
  await expect(firstReader).rejects.toThrow();
  await expect(read(now + DAY)).rejects.toThrow("busy");
  const original = await second;
  expect(await read(now + 59999)).toBe(original);
  expect(await read(now + 60000)).not.toBe(original);
  expect(await read(now)).not.toBe(original);
  store.setHostState("", { coveredFrom: first, coveredUntil: now });
  expect((await read()).fleet?.partial).toBe(false);
  expect((await read(now + DAY)).through).toBe("2025-01-01");
  const b = new AbortController(), last = readYear(b.signal, now);
  b.abort();
  await expect(last).rejects.toThrow();
  await new Promise(resolve => setImmediate(resolve));
  expect((await read()).through).toBe("2024-12-31");
});

test("the monotonic deadline interrupts a read and releases its snapshot", async () => {
  let ticks = 0;
  await expect(readYear(new AbortController().signal, now, () => ticks++ * 2500)).rejects.toThrow("interrupted");
  expect((await read()).through).toBe("2024-12-31");
});

test("indexed seeks skip history, bounded overlap discards the entire fleet and yields during reads", async () => {
  turn("past", first - DAY, first);
  usage("past");
  store.db.exec("UPDATE usage_summaries SET day='2023-12-31'");
  const plan = (sql: string, ...args: (number | string)[]) =>
    store.db.query<{ detail: string }, (number | string)[]>("EXPLAIN QUERY PLAN " + sql).all(...args).map(r => r.detail).join(" ");
  expect(plan(YEAR_TURNS, first, 500001)).toMatch(/^SEARCH .*activity_turns_time/);
  expect(plan(YEAR_TURNS, first, 500001)).not.toContain("TEMP");
  expect(plan(YEAR_USAGE, "UTC", "all", "2024-01-01", "2024-12-31", 367)).not.toContain("TEMP");
  expect(plan(YEAR_USAGE, "UTC", "all", "2024-01-01", "2024-12-31", 367)).toMatch(/^SEARCH .*PRIMARY KEY/);
  expect(deck(await read()).cards).toHaveLength(0);
  store.db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<16385)
    INSERT INTO activity_turns SELECT '',i,1,i,NULL,'claude','',NULL,NULL,${first},${first + HOUR} FROM n;
    UPDATE activity_meta SET version=version+1`);
  let yielded = false;
  setImmediate(() => { yielded = true; });
  await expect(read()).rejects.toThrow("limit");
  expect(yielded).toBe(true);
  usage("current");
  const data = await read();
  expect(data.fleet).toBeNull();
  expect(data.partial).toBe(true);
  expect(data.usage?.total).toBe(120);
});

test("the last permitted row counts, a surplus row discards the source even with future starts", async () => {
  const count = () => readYear(new AbortController().signal, now, () => 0);
  store.db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<500000)
    INSERT INTO activity_turns SELECT '',i,1,i,NULL,'claude','',NULL,NULL,${first}+i*10000,${first}+i*10000+9000 FROM n`);
  const result = await count();
  expect(result.fleet?.total).toBe(500000 * 9000);
  expect(result.fleet?.peak).toBeNull();
  turn("future", now + DAY, now + 2 * DAY);
  await expect(count()).rejects.toThrow("limit");
}, 30000);

test("aliases, zero input, minute thresholds and a model dimension beyond its cap", async () => {
  turn("short", first, first + 299999);
  expect(deck(await read()).cards).toHaveLength(0);
  usage("alias", "opus");
  store.db.exec("UPDATE usage_summaries SET input=0, cache_read=0, cache_write=0, cache_write_1h=0");
  expect(deck(await read()).cards.map(card => card.kind)).toEqual(["ocean"]);
  turn("short", first, first + 300000);
  store.db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<32768)
    INSERT INTO usage_summaries SELECT '','UTC','2024-01-01','model',i,'','','','',1,0,0,0,0,1,0 FROM n`);
  const result = await read();
  expect(result.partial).toBe(true);
  expect(result.usage).toBeNull();
  expect(deck(result).cards.map(c => c.kind)).toEqual(["marathon"]);
});
