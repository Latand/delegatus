import { cardFace, type FaceWords } from "@/components/kanban/cardFace";
import { cardAnswers, cardState } from "@/components/kanban/cardState";
import { closedCounts, closedWork, lengthText, sameName } from "@/components/kanban/taskWork";
import { pipelineTitle } from "@/components/pipelines/pipelineBlockModel";
import { stageNames } from "@/components/pipelines/pipelineModel";
import type { FilesWorkLinks } from "@/lib/forge/workLinks";
import type { Locale, TFunction } from "@/lib/i18n";
import type { PhoneItem } from "./phoneKanbanModel";

/** Only layout and words cross the worker boundary. The opening links use
    the phone card's own classes, so wrapping follows the available width. */
export interface FirstBox {
  c?: string;
  t?: string;
  b?: FirstBox[];
  d?: Record<`data-${string}`, string>;
  li?: boolean;
}

export function firstPhoneCardRows(t: TFunction, locale: Locale, item: PhoneItem, now: number, workLinks: FilesWorkLinks | undefined) {
  const { card, kind } = item;
  const title = kind === "pipeline" && card.pipelines[0] ? pipelineTitle(t, card.pipelines[0].pipeline) : card.task?.name ?? card.title;
  const words: FaceWords = { t, locale, nowMs: now * 1000, prOf: id => workLinks?.pipelines[id]?.links.find(link => link.kind === "pr")?.number ?? null };
  const state = cardState(card, now);
  const face = cardFace(words, card, state);
  const answers = cardAnswers(state);
  const work = closedWork(words, card, face, { answers, remote: false });
  const button = answers ? [{ c: "bc-answer", t: t("cardState.answer") }] : [];
  const rows: FirstBox[] = [];
  if (!work.told && face.line !== null) rows.push({ c: "bc-plain", b: [
    { c: "bc-marks", b: [{ c: "bc-dot" }] }, { c: "bc-say", t: face.line }, ...button,
  ] });
  for (const lane of work.chains) {
    if (!work.several && !lane.line && lane.places.length < 2) continue;
    const pipeline = lane.summary.pipeline;
    const names = stageNames(t, pipeline);
    const name = pipelineTitle(t, pipeline);
    const past = lane.places.filter(place => place.at === "past");
    const here = lane.places.find(place => place.at === "here");
    const ahead = lane.places.filter(place => place.at === "ahead");
    const label = (place: typeof past[number]) => place.chip ? names.get(place.key) ?? place.key : lane.stand ?? "";
    const steps: FirstBox[] = [];
    if (past.length) steps.push({ li: true, c: "bc-tall", b: [{}, { c: "bc-name", t: !here ? t("boardCard.stages", { count: past.length }) : past.length === 1 ? label(past[0]!) : t("boardCard.passed", { count: past.length }) }] });
    if (here) steps.push({ li: true, d: { "data-at": "here" }, b: [{}, { c: "bc-head", b: [{ c: "bc-name", t: label(here) }] }] });
    const answer = lane === face.lane && face.line === null ? button : [];
    if (!here || lane.line || answer.length) steps.push({ li: true, c: "bc-under", b: [{ c: "bc-say", t: lane.line }, ...answer] });
    if (ahead.length) steps.push({ li: true, c: "bc-tall", b: [{}, { c: "bc-name", t: ahead.map(label).join(", ") }] });
    rows.push({ c: "wk-lane", b: [
      ...(work.several && !sameName(name, title) ? [{ c: "wk-lane-name", t: name }] : []),
      { c: "bc-chain", d: here ? undefined : { "data-ended": "" }, b: steps },
    ] });
  }
  if (work.now.length) rows.push({ c: "wk-now-rows", b: work.now.map(talk => ({
    c: "wk-working", b: [{ c: "bc-dot" }, { c: "wk-who", t: talk.role },
      ...(talk.subject && talk.subject !== title ? [{ c: "wk-about", t: talk.subject }] : []),
      { c: "wk-long", t: lengthText(words, talk) ?? "" }],
  })) });
  const counts = closedCounts(t, work);
  if (counts) rows.push({ c: "bc-others", t: counts });
  return { title, icon: Boolean(card.icon), rows, face: "phone-card" };
}
