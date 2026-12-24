"use client";

import { useEffect, useLayoutEffect, useRef, type ComponentType } from "react";

import { FeedSkeleton, SKELETON_BAR } from "@/components/skeletons";
import { useAgentCapabilities } from "@/components/useAgentCapabilities";
import { useIsMobile } from "@/hooks/useIsMobile";
import { part, pick } from "@/lib/client/part";
import { useLocale } from "@/lib/i18n";

import { LoadFailure } from "./LoadFailure";
import { FailureToast, onDemand, type Frame } from "./onDemand";

/*
 * The conversation view, downloaded when a conversation is first opened. Its
 * header, banners and menus are in the first load, so an opened conversation
 * has its place at once and the transcript and the composer come into it.
 */
const view = part(() => import("@/components/conversation/view"));
type View = Awaited<ReturnType<typeof view.load>>;
const ofView = <P extends object>(choose: (loaded: View) => ComponentType<P>, frame: NoInfer<Frame<P>>) => onDemand(pick(view, choose), frame);

/** Brings the view in once the browser is idle, so that a board already drawn opens its first conversation without a wait. */
export function useConversationAtIdle(wanted: boolean): void {
  useEffect(() => {
    if (!wanted) return;
    const load = () => { void view.load().catch(() => {}); };
    if (typeof requestIdleCallback !== "function") {
      const timer = setTimeout(load, 1_000);
      return () => clearTimeout(timer);
    }
    const idle = requestIdleCallback(load, { timeout: 5_000 });
    return () => cancelIdleCallback(idle);
  }, [wanted]);
}

/** The transcript's own loading shape, which it goes on showing while it reads. */
export const LogFeed = ofView((loaded) => loaded.LogFeed, function LateFeed({ failure }) {
  return failure ? <div className="flex min-h-0 flex-1 flex-col justify-center px-4"><LoadFailure failure={failure} /></div> : <FeedSkeleton />;
});

/**
 * The composer's box while it downloads. The field takes the keyboard, since
 * opening a conversation can put it here, and hands it to the composer's field.
 * A failed download is told once, in the transcript above.
 */
export const ConversationComposer = ofView((loaded) => loaded.ConversationComposer, function LateComposer({ props, failure }) {
  const { t } = useLocale();
  const phone = useIsMobile();
  const { caps } = useAgentCapabilities(props.file);
  const field = useRef<HTMLTextAreaElement>(null);
  const shown = !failure && caps.controls.send.state !== "hidden";
  useLayoutEffect(() => {
    const waiting = field.current;
    const place = waiting?.parentElement?.parentElement;
    return () => {
      if (!waiting || !place || document.activeElement !== waiting) return;
      /* The composer can be drawn by the page's one composer host, a render later. */
      let tries = 0;
      const hand = () => {
        if (document.activeElement !== document.body) return;
        const arrived = place.querySelector<HTMLElement>("textarea");
        if (arrived) arrived.focus({ preventScroll: true });
        else if ((tries += 1) < 10) requestAnimationFrame(hand);
      };
      requestAnimationFrame(hand);
    };
  }, [shown]);
  if (!shown) return null;
  return (
    <div data-late-composer="" className={`shrink-0 border-t border-border bg-card px-2.5 ${phone ? "py-1.5" : "py-2"}`}>
      <textarea ref={field} readOnly rows={phone ? 3 : 2} aria-busy="true" aria-label={t("common.loadingCap")}
        className="block w-full resize-none rounded-control border border-border bg-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40" />
    </div>
  );
});

/** A call's composer is mounted by a card that already has the view. */
export const ConversationComposerCore = ofView((loaded) => loaded.ConversationComposerCore, () => null);

export const DraftRuntimePill = ofView((loaded) => loaded.DraftRuntimePill,
  ({ failure }) => failure ? <FailureToast failure={failure} /> : <span aria-hidden className={`h-6 w-40 ${SKELETON_BAR}`} />);

/** The first message of an agent being launched: its words, until the feed's own row is here. */
export const FeedMessageRow = ofView((loaded) => loaded.FeedMessageRow,
  ({ props }) => <p className="ml-auto max-w-[85%] whitespace-pre-wrap break-words rounded-[12px] bg-card p-3 text-body text-primary">{props.canonical?.text}</p>);
