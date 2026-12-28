import { expect, test } from "bun:test";
import { translate, type TFunction } from "@/lib/i18n";
import { FRAME_ROLES } from "@/lib/roleFrames";
import { summarizePipeline, type KanbanCard } from "./kanbanModel";
import { crew, duration, groupTracks, headline, laneName, titleOf, trackSteps } from "./trackModel";
import { NOW_MS, SHOPS } from "./trackShop.fixture";

const words = (locale: "uk" | "en"): TFunction => (key, params) => translate(locale, key, params);
const en = words("en"), uk = words("uk");
function card(id: string, key: KanbanCard["motion"]["key"] = "working") {
  const { task, lanes } = SHOPS.find(shop => shop.task.id === id)!;
  return { id, title: task.text, task: { ...task }, members: [], working: 0,
    pipelines: lanes.map(l => summarizePipeline(l.pipeline)), motion: { key } } as unknown as KanbanCard;
}

test("today, older work, the opened row and pending questions have distinct places", () => {
  const today = Date.parse("2026-12-24T00:00:00Z");
  const done = card("call", "done");
  const old = card("review", "done");
  old.task!.doneAt = new Date(today - 1).toISOString();
  const question = card("colour");
  question.task!.prototypeReview = { waitingReviewId: "swatch" } as NonNullable<typeof question.task>["prototypeReview"];
  const work = card("search");
  const groups = groupTracks([old, done, question, work, card("wedding")], today, "wedding");
  expect(groups.asks).toEqual([question]);
  expect(groups.done).toEqual([done]);
  expect(groups.later).toEqual([old]);
  expect(groups.work).toEqual([work]);
});

test("optional short names, stale summaries and current activity", () => {
  const row = card("wedding");
  expect(titleOf(row)).toBe("Весільні букети");
  expect(crew(uk, row, NOW_MS).map(a => a.doing)).toEqual(["Закриває зайняті дні"]);
  expect(headline(row)).toBe(row.task!.summary!.headline);
  row.task!.summary = { ...row.task!.summary!, updatedAt: new Date(0).toISOString() };
  expect(headline(row)).toBeNull();
  delete row.task!.name;
  expect(titleOf(row)).toBe(row.title);
  expect(laneName(row, { ...row.pipelines[0]!.pipeline, name: undefined, task: row.title })).toBeNull();
});

test("each attempt has its own place, including the review after a repair", () => {
  const row = card("wedding");
  const steps = trackSteps(uk, row.pipelines[1]!, [], NOW_MS);
  expect(steps.map(s => s.key)).toEqual(["date:plan:1", "date:code:1", "date:review:1", "date:fix:1", "date:review:ahead", "date:merge:ahead"]);
  expect(steps[2]).toMatchObject({ state: "back", name: "Перевірка", age: "21 хв" });
  expect(steps[2]!.findings).toHaveLength(2);
  expect(steps[3]).toMatchObject({ state: "run", name: "Виправлення" });
  const done = trackSteps(en, row.pipelines[0]!, [], NOW_MS);
  expect(done.map(s => s.state)).toEqual(["passed", "passed", "back", "passed", "passed", "passed"]);
  expect(done[4]!.name).toBe("Review");
});

test("role labels and activity in both languages and absent time", () => {
  for (const role of FRAME_ROLES) for (const t of [en, uk]) {
    expect(t(`tracks.role.${role}`)).not.toContain("tracks.");
    expect(t(`tracks.doing.${role}`)).not.toContain("tracks.");
  }
  expect(duration(uk, null, NOW_MS)).toBeNull();
  expect(duration(en, "invalid", NOW_MS)).toBeNull();
  expect(duration(en, new Date(NOW_MS - 3600000).toISOString(), NOW_MS)).toBe("1 h");
});

test("the largest team leads, with active agents in start order and a paused lane last", () => {
  const pay = card("pay");
  pay.pipelines.reverse();
  const work = groupTracks([card("search"), pay], NOW_MS).work;
  expect(work.map(row => row.id)).toEqual(["pay", "search"]);
  const agents = crew(en, pay, NOW_MS);
  expect(agents.map(row => row.key)).toEqual(["deal", "plan", "desk", "no", "bank", "bonus", "mail", "match", "sms"]);
  expect(agents.at(-1)?.idle).toBe(true);
});
