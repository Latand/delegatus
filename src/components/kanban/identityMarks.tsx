"use client";

import { Cloud, Laptop } from "lucide-react";

import { effortTierLabel } from "@/components/builderCopy";
import { EffortScale } from "@/components/EffortPills";
import { EngineMark } from "@/components/EngineMark";
import { engineBadgeFor } from "@/components/utils";
import { useLocale, type TFunction } from "@/lib/i18n";

import { modelGlyphKind } from "./modelGlyph";
import { StageGlyph } from "./StageGlyph";
import type { StageIdentityView, StagePlaceView, StageRunValues } from "./stageIdentity";

/*
 * Who runs a stage, drawn (#1743). One unit, four densities, so the same facts
 * read the same on a minimized chip, on a graph node, on a one-line row and in
 * a pane header:
 *
 *   engine → the shared `EngineMark`, in the engine's colour, unless the host
 *            draws the stage's model glyph beside it, which names the engine
 *            by its family (docs/design/model-glyphs.md)
 *   effort → the shared five-step `EffortScale`, identical everywhere
 *   model  → text, wherever there is room for it
 *   place  → a mark and a word for where a cloud stage actually ran, so a stage
 *            that fell back to this machine never reads as cloud-hosted
 *
 * The engine word is printed only in the roomy `header` density — the draft
 * pane's own wrapping meta row — because a pane is 340-440 px wide and its
 * title line also carries the role, the state and the pane's controls: spelling
 * out engine AND effort there squeezed the model to nothing. That line takes
 * the tight `line` density, which draws mark, model and ladder only and leaves
 * the words to the row's own tooltip and `aria-label`; the phone's stage rows
 * take the same one, so a stage says who runs it there too.
 *
 * A stage that has not launched draws its configuration muted, and a
 * configuration that has moved on since the launch adds a dashed "next attempt
 * differs" pill rather than quietly replacing what ran. The pill spells the
 * next values out only in the roomy density; everywhere else it is its arrow,
 * because the expanded form is 150 px wide and was cut mid-pill.
 */

/** Human engine name, from the Viewer's one engine label table. */
export const engineWord = (engine: string) => engineBadgeFor(engine).label;

function valuesTitle(t: TFunction, values: StageRunValues): string {
  return values.effort
    ? t("kanban.identity.title", { engine: engineWord(values.engine), model: values.modelLabel, effort: effortTierLabel(t, values.effort) })
    : t("kanban.identity.titleNoEffort", { engine: engineWord(values.engine), model: values.modelLabel });
}

function placeWord(t: TFunction, place: StagePlaceView): string {
  const cloud = t(place.provider === "claude" ? "kanban.identity.claudeCloud" : "kanban.identity.codexCloud");
  return place.movedLocal ? t("kanban.identity.movedLocal", { cloud, reason: place.reason ?? "" }) : cloud;
}

/** The sentence a host adds to its own `aria-label` and `title`. */
export function identityTitle(t: TFunction, identity: StageIdentityView): string {
  return [
    valuesTitle(t, identity),
    identity.place ? placeWord(t, identity.place) : null,
    identity.source === "configured" ? t("kanban.identity.configured") : null,
    identity.next ? t("kanban.identity.next", { values: valuesTitle(t, identity.next) }) : null,
  ].filter(Boolean).join(" · ");
}

export function StageIdentity({ identity, density, name, showWord = false, words = true, glyph = false, className }: {
  identity: StageIdentityView;
  /** `chip` minimized, `node` on a graph node, `line` on a one-line row that
      has no space for words, `header` on a wrapping meta row that does. */
  density: "chip" | "node" | "line" | "header";
  /** The chip draws the stage name inside the unit, between mark and scale. */
  name?: React.ReactNode;
  /** Print the effort word beside the scale. The node passes this only when the
      layout gave it a wide enough box, so the word never clips. */
  showWord?: boolean;
  /** Draw the words at all. A host that scales the whole graph down (the modal's
      zoom) turns this off below the legible floor: the mark and the ladder, which
      are shapes, survive any scale, and the words move to the hover and the
      expanded stage rather than rendering at 7 px. */
  words?: boolean;
  /** The host draws the stage's model glyph beside this unit
      (docs/design/model-glyphs.md). A model that has one already names its
      engine by its family, so the engine mark is not drawn a second time;
      a model without one keeps the mark. */
  glyph?: boolean;
  className?: string;
}) {
  const { t } = useLocale();
  const title = identityTitle(t, identity);
  const mark = !glyph || modelGlyphKind(identity.engine, identity.model) === null;
  /* A minimized chip has room for the model only when it says something the
     engine mark does not: a model other than the engine's own default. */
  const showModel = words && (density !== "chip" || !identity.modelIsDefault);
  const roomy = words && density === "header";
  return (
    <span className={`pident d-${density}${className ? ` ${className}` : ""}`} data-identity={identity.source} data-engine={identity.engine} title={title}>
      {mark ? <EngineMark engine={identity.engine} size={12} /> : null}
      {roomy ? <span className="iengine">{engineWord(identity.engine)}</span> : null}
      {name}
      {showModel ? <span className="imodel">{identity.modelLabel}</span> : null}
      <EffortScale effort={identity.effort} />
      {words && showWord && identity.effort ? <span className="ieffort">{effortTierLabel(t, identity.effort)}</span> : null}
      {identity.next ? <NextPill next={identity.next} expanded={roomy} /> : null}
      {identity.place ? <StagePlaceMark place={identity.place} word={roomy ? "full" : words && density !== "chip" ? "short" : "none"} /> : null}
    </span>
  );
}

const placeAttributes = (place: StagePlaceView) => ({ "data-stage-place": place.movedLocal ? "moved-local" : "cloud", "data-stage-place-provider": place.provider });

/** Where a cloud stage ran, readable with no hover: the two places differ in
    both the mark and the word. The minimized chip has room for the mark only. */
export function StagePlaceMark({ place, word = "short" }: { place: StagePlaceView; word?: "short" | "full" | "none" }) {
  const { t } = useLocale();
  const Mark = place.movedLocal ? Laptop : Cloud;
  const short = t(place.movedLocal ? "kanban.identity.placeLocal" : "kanban.identity.placeCloud");
  return (
    <span className="iplace" {...placeAttributes(place)}>
      <Mark aria-hidden="true" size={12} />
      {word === "none" ? null : <span className="iplace-word">{word === "full" ? placeWord(t, place) : short}</span>}
    </span>
  );
}

/** The whole sentence, cause included, on a stage's own row or pane. */
export function StagePlaceLine({ place }: { place: StagePlaceView }) {
  const { t } = useLocale();
  const Mark = place.movedLocal ? Laptop : Cloud;
  return (
    <span className="iplace-line" data-stage-place-line="" {...placeAttributes(place)}>
      <Mark aria-hidden="true" size={12} />
      <span>{placeWord(t, place)}</span>
    </span>
  );
}

/** The arrow in front of the next model's mark, stroked so it still reads on a
    1x screen, where the caption-size "→" character draws one faint pixel row. */
function NextArrow() {
  return (
    <svg className="pnext-arrow" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2 6h8M7 3l3 3-3 3" />
    </svg>
  );
}

/** The next attempt runs on other values than the one on the node (#1743). The
    pill is dashed, like every other "configured, not yet run" mark here.
    `glyph` is the card's stage pill, which names the launched model by its
    glyph alone: the arrow then carries the next model's glyph in its waiting
    reading (or its engine mark, for a model with none), so "next: Opus" reads
    without a hover. The pill's own label and tooltip already name the next
    values, so in that form the mark is drawn for the eye alone and adds no
    role of its own to a line that holds none. */
export function NextPill({ next, expanded, glyph = false }: { next: StageRunValues; expanded: boolean; glyph?: boolean }) {
  const { t } = useLocale();
  const title = t("kanban.identity.next", { values: valuesTitle(t, next) });
  const named = glyph ? { "aria-hidden": true } : { role: "img", "aria-label": title, title };
  const marked = glyph && !expanded;
  return (
    <span className={`pnext${expanded ? " wide" : ""}${marked ? " marked" : ""}`} data-next-differs="" data-next-engine={next.engine} data-next-model={next.model} {...named}>
      {marked ? <NextArrow /> : <span aria-hidden="true">→</span>}
      {marked ? (
        modelGlyphKind(next.engine, next.model)
          ? <StageGlyph state="pending" model={next} fallback="dot" badge={false} />
          : <EngineMark engine={next.engine} size={14} />
      ) : null}
      {expanded ? (
        <span className="nvals">
          <EngineMark engine={next.engine} size={12} />
          <span className="imodel">{next.modelLabel}</span>
          <EffortScale effort={next.effort} />
          {next.effort ? <span className="ieffort">{effortTierLabel(t, next.effort)}</span> : null}
        </span>
      ) : null}
    </span>
  );
}

/**
 * The circled number on an arrow, on a loop chip and on a review-loop node: how
 * many times something fired. One vocabulary, so a circled number has exactly
 * one meaning in the Viewer.
 *
 * Fill versus outline carries the verdict without colour: a fail count is
 * filled, a pass count is an outline. An exhausted budget inverts the pill it
 * sits in, which is a luminance cue rather than a hue one; where there is no
 * pill to invert, {@link FiredMark} draws the ring instead.
 */
export function CountCircle({ n, tone, filled, label, className }: {
  n: number | string;
  tone: "pass" | "fail" | "ok" | "open" | "neutral";
  filled?: boolean;
  label?: string;
  className?: string;
}) {
  const aria = label ? { role: "img" as const, "aria-label": label } : { "aria-hidden": true };
  return (
    <span
      className={`ccircle t-${tone}${filled ? " filled" : ""}${className ? ` ${className}` : ""}`}
      data-count={typeof n === "number" ? n : undefined}
      title={label}
      {...aria}
    >
      {n}
    </span>
  );
}

/**
 * A fail count where there is no pill around it to invert: the bare badge on an
 * arrow, the legend row under the graph, and the phone's stage row. The disc is
 * filled in BOTH states — exhaustion closes a ring around it, which is strictly
 * more ink than a live count, never less. An outlined circle is the pass count
 * in this vocabulary, so a fail count may not borrow it (#1743).
 */
export function FiredMark({ count, label, className }: {
  count: { fired: number; exhausted: boolean };
  label?: string;
  className?: string;
}) {
  return (
    <span className={`cfired${count.exhausted ? " spent" : ""}${className ? ` ${className}` : ""}`}>
      <CountCircle n={count.fired} tone="fail" filled label={label} />
    </span>
  );
}
