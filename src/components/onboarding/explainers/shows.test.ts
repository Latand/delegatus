import { describe, expect, test } from "bun:test";

import { translate, type Locale } from "@/lib/i18n";

import { LEGATUS_MOVEMENT, legatusScene } from "./legatusShow";
import { ORCHESTRATOR_MOVEMENT, ORCHESTRATOR_PARTS, orchestratorScene } from "./orchestratorShow";
import type { Scene, StageContext } from "./scene";
import { joinShortWords, showWords } from "./words";

/*
 * The two storyboards as data (docs/design/onboarding-explainers §5, §6): what
 * each slide leaves standing once its movement has ended.
 */

const CONTEXTS = (["en", "uk"] as Locale[]).flatMap((lang) => ([["wide", 646], ["wide", 608], ["narrow", 334]] as const).map(([layout, W]): StageContext & { at: string } => ({
  at: `${lang} ${layout} ${W}`, L: showWords(lang, (key, vars) => translate(lang, key, vars)), layout, W, image: `/brand/schemes/${lang}/02-tasks.svg`,
})));

/** A slide's final picture: its transients have gone. */
const standing = (scene: Scene) => [...scene.items, ...scene.arrows].filter((thing) => thing.until === undefined);
const parts = (scene: Scene) => new Set(standing(scene).map((thing) => thing.part).filter((part): part is string => part !== undefined && part !== "token"));
const slides = (count: number) => Array.from({ length: count }, (_, i) => i + 1);

for (const ctx of CONTEXTS) describe(`the storyboards, ${ctx.at}`, () => {
  test("the closing map is the sum of the parts the slides before it added, and nothing else stands on it", () => {
    const seen = new Map<string, number>();
    for (const n of slides(ORCHESTRATOR_MOVEMENT.length - 1)) for (const part of parts(orchestratorScene(n, ctx))) if (!seen.has(part)) seen.set(part, n);
    expect(Object.fromEntries(seen)).toEqual(ORCHESTRATOR_PARTS);
    const map = orchestratorScene(ORCHESTRATOR_MOVEMENT.length, ctx);
    expect([...parts(map)].sort()).toEqual(Object.keys(ORCHESTRATOR_PARTS).sort());
    /* The two words on the request's and the report's lines belong to those parts. */
    expect(standing(map).filter((thing) => thing.part === undefined).map((thing) => thing.id).sort()).toEqual(["report-label", "request-label"]);
    expect(map.items.filter((item) => item.quiet)).toEqual([]);
  });

  test("the deploy slide shows the message, the orchestrator's line and the served change, on parts the map does not have", () => {
    const scene = orchestratorScene(7, ctx);
    const extra = standing(scene).filter((thing) => thing.part === undefined).map((thing) => thing.id);
    expect(extra.sort()).toEqual(["deploy-ask", "report-label", "request-label", "server", "to-server"]);
    /* The line to the server draws after the message has been typed and has reached the orchestrator. */
    const ask = scene.items.find((item) => item.id === "deploy-ask")!;
    const typed = ask.kind === "bubble" ? ask.typeAt! + ask.text.length * 35 : Infinity;
    const sent = scene.pulses!.find((pulse) => pulse.id === "deploy-request")!;
    const line = scene.arrows.find((arrow) => arrow.id === "to-server")!;
    expect(sent.at).toBeGreaterThanOrEqual(typed);
    expect(line.at!).toBeGreaterThanOrEqual(sent.at + sent.dur);
    expect(scene.items.find((item) => item.id === "merged-ride")!.at!).toBeGreaterThanOrEqual(line.at!);
  });

  test("the person is called only while a question waits: the chip leaves with the answer and is on no later slide", () => {
    const called = (scene: Scene) => scene.items.filter((item) => item.kind === "chip" && item.text === ctx.L.needsYou);
    const answered = (scene: Scene) => scene.items.flatMap((item) => (item.kind === "paper" && item.body.kind === "question" && item.body.pickAt !== undefined ? [item.body.pickAt] : []));
    for (const [draw, at, waits] of [[orchestratorScene, 2, []], [legatusScene, 3, [1, 2]]] as const) {
      const count = draw === orchestratorScene ? ORCHESTRATOR_MOVEMENT.length : LEGATUS_MOVEMENT.length;
      for (const n of slides(count)) expect([n, standing(draw(n, ctx)).some((thing) => thing.id === "needs")]).toEqual([n, (waits as readonly number[]).includes(n)]);
      const scene = draw(at, ctx);
      expect(called(scene).map((item) => item.until)).toEqual(answered(scene));
    }
  });

  test("the deploy slide names the change in the words of the request, with no number a newcomer cannot read", () => {
    const words = orchestratorScene(7, ctx).items.filter((item) => !item.id.endsWith("-fold")).map((item) => JSON.stringify(item));
    expect(words.filter((text) => /#\d/.test(text))).toEqual([]);
  });

  test("on the wide stage the crew's lines leave with the builder under the log and the report, and are back whole on the deploy slide", () => {
    const crew = ["board-builder", "builder-reviewer", "reviewer-board"];
    const lines = (n: number) => standing(orchestratorScene(n, ctx)).map((thing) => thing.id).filter((id) => crew.includes(id));
    for (const n of [4, 7, 8]) expect(lines(n)).toEqual(crew);
    for (const n of [5, 6]) expect(lines(n)).toEqual(ctx.layout === "wide" ? [] : crew);
    if (ctx.layout === "wide") for (const line of orchestratorScene(7, ctx).arrows.filter((arrow) => crew.includes(arrow.id))) expect(line.enter).toBe("fade");
  });

  test("no slide starts a movement after the time the position line fills for it, and no two things on a slide share an id", () => {
    for (const [movement, draw] of [[ORCHESTRATOR_MOVEMENT, orchestratorScene], [LEGATUS_MOVEMENT, legatusScene]] as const) for (const n of slides(movement.length)) {
      const scene = draw(n, ctx);
      expect(scene.dur).toBe(movement[n - 1]!);
      for (const thing of [...scene.items, ...scene.arrows, ...(scene.pulses ?? [])]) expect(thing.at ?? 0).toBeLessThan(scene.dur);
      for (const list of [scene.items, scene.arrows]) expect(new Set(list.map((thing) => thing.id)).size).toBe(list.length);
    }
  });
});

test("Ukrainian lines end neither on a one-letter word nor on a dash; English is left as written", () => {
  expect(joinShortWords("шукати чи й в описах")).toBe("шукати чи й в описах");
  expect(joinShortWords("Легат — помічник")).toBe("Легат — помічник");
  const en = showWords("en", (key, vars) => translate("en", key, vars));
  expect(en.w("orchestrator.1")).toBe(translate("en", "onboarding.show.orchestrator.1"));
});
