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
