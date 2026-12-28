"use client";

import { Component, lazy, Suspense, useState, type ReactNode } from "react";

import { useLocale } from "@/lib/i18n";

import type { ComponentFailure, ComponentLanguage } from "@/lib/visual/componentSpans";
import { VisualButton } from "./controls";
import { RESERVED_HEIGHT } from "./reserved";

export { RESERVED_HEIGHT };

/*
 * The fixed registry: a fence language to a first-party component
 * (docs/investigations/intelligent-ui.md, section 3). It is opt-in on the
 * Markdown renderer and only the assistant's own rows turn it on. Each
 * component loads as its own chunk on first use, and every failure (a chunk
 * that does not load, a body that fails validation, a renderer exception)
 * ends in the fallback the caller passes: the reason in one line, with the
 * source and its copy control behind a press.
 */

const ChartBlock = lazy(() => import("./ChartBlock"));
const Diagram = lazy(() => import("./Diagram").then((module) => ({ default: module.Diagram })));
const Timeline = lazy(() => import("./cards").then((module) => ({ default: module.Timeline })));
const Metrics = lazy(() => import("./cards").then((module) => ({ default: module.Metrics })));
const Compare = lazy(() => import("./cards").then((module) => ({ default: module.Compare })));

class ComponentBoundary extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

function Reserved({ lang }: { lang: ComponentLanguage }) {
  return <div data-feed-component-reserved={lang} className="tl-fig tl-fig-card" style={{ height: RESERVED_HEIGHT[lang] }} />;
}

/**
 * A closed, registered fence, drawn. `raw` is the block as a code block, and
 * `failed` is the line that says why it was not drawn, with that code block
 * behind a press.
 */
export function ComponentBlock({ lang, code, raw, failed }: { lang: ComponentLanguage; code: string; raw: ReactNode; failed: (cause: ComponentFailure) => ReactNode }) {
  return (
    <ComponentBoundary fallback={failed("failed")}>
      <Suspense fallback={<Reserved lang={lang} />}>
        {lang === "chart" ? <ChartBlock source={code} failed={failed} />
          : lang === "mermaid" ? <Diagram source={code} raw={raw} failed={failed} />
            : lang === "timeline" ? <Timeline source={code} fallback={failed("invalid")} />
              : lang === "metrics" ? <Metrics source={code} fallback={failed("invalid")} />
                : <Compare source={code} fallback={failed("invalid")} />}
      </Suspense>
    </ComponentBoundary>
  );
}

/** Why a registered block was not drawn, in one line, with its source behind a press. */
export function ComponentSource({ lang, cause, children }: { lang: ComponentLanguage; cause: ComponentFailure; children: ReactNode }) {
  const { t } = useLocale();
  const [open, setOpen] = useState(false);
  return (
    <div data-feed-component-failed={lang} data-component-failure={cause} className="tl-fig tl-fig-card">
      <div className="tl-fig-head" data-says="">
        <span className="tl-fig-note min-w-0 flex-1" data-component-why="">{`${t(`visual.notDrawn.${lang}`)}: ${t(`visual.cause.${cause}`)}`}</span>
        <VisualButton data-component-text-toggle aria-expanded={open} onClick={() => setOpen(!open)}>{t(open ? "visual.hideText" : "visual.diagram.showText")}</VisualButton>
      </div>
      {open ? children : null}
    </div>
  );
}

/**
 * A registered fence that is still open: one line that says what is being
 * written, in a box of the component's reserved height, so the component that
 * replaces it moves nothing.
 */
export function OpenComponentBox({ lang }: { lang: ComponentLanguage }) {
  const { t } = useLocale();
  return (
    <div data-feed-component-open={lang} className="tl-fig tl-fig-card" style={{ height: RESERVED_HEIGHT[lang] }}>
      <div className="tl-fig-head"><span data-feed-component-writing className="tl-fig-note">{t(`visual.writing.${lang}`)}</span></div>
    </div>
  );
}
