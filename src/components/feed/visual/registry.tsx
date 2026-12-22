"use client";

import { Component, lazy, Suspense, type ReactNode } from "react";

import { useLocale } from "@/lib/i18n";

import type { ComponentFailure, ComponentLanguage } from "@/lib/visual/componentSpans";
import { RESERVED_HEIGHT } from "./reserved";

export { RESERVED_HEIGHT };

/*
 * The fixed registry: a fence language to a first-party component
 * (docs/investigations/intelligent-ui.md, section 3). It is opt-in on the
 * Markdown renderer and only the assistant's own rows turn it on. Each
 * component loads as its own chunk on first use, and every failure (a chunk
 * that does not load, a body that fails validation, a renderer exception)
 * ends in the fallback the caller passes: today's code block with its source
 * and copy control.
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
 * `failed` is that code block under a line that says why it was not drawn.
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

/** A registered block shown as its source, under one line that names the component and the reason. */
export function ComponentSource({ lang, cause, children }: { lang: ComponentLanguage; cause: ComponentFailure; children: ReactNode }) {
  const { t } = useLocale();
  return (
    <div data-feed-component-failed={lang} data-component-failure={cause} className="tl-fig">
      <div className="tl-fig-note">{`${t(`visual.notDrawn.${lang}`)}: ${t(`visual.cause.${cause}`)}`}</div>
      {children}
    </div>
  );
}

/**
 * A registered fence that is still open: one line that says what is being
 * written, then its own lines, verbatim, inside a box of the component's
 * reserved height, so the component that replaces it moves nothing. Lines
 * fill the box from the top; once they pass its height the newest stay in view.
 */
export function OpenComponentBox({ lang, children }: { lang: ComponentLanguage; children: ReactNode }) {
  const { t } = useLocale();
  /* Whole lines only, so none is cut at the top: the box less its padding and the line of words. */
  const lines = Math.floor((RESERVED_HEIGHT[lang] - 44) / 18);
  return (
    <div
      data-feed-component-open={lang}
      className="tl-fig tl-fig-card flex flex-col overflow-hidden"
      style={{ height: RESERVED_HEIGHT[lang] }}
    >
      <div data-feed-component-writing className="tl-fig-note shrink-0 pb-1.5">{t(`visual.writing.${lang}`)}</div>
      <div className="flex shrink-0 flex-col justify-end overflow-hidden font-mono text-ui leading-[18px] text-secondary" style={{ height: lines * 18 }}>
        <div className="mb-auto whitespace-pre-wrap [overflow-wrap:anywhere]">{children}</div>
      </div>
    </div>
  );
}
