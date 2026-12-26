"use client";

import { createElement, useEffect, useSyncExternalStore, type ComponentType, type ReactNode } from "react";

import { Z } from "@/components/layers";
import { part, type Part, type PartFailure, type PartState } from "@/lib/client/part";

import { LoadFailure } from "./LoadFailure";

/** The part's state, for a caller that asks for it by itself. */
export const usePartState = <T,>(wanted: Part<T>): PartState<T> => useSyncExternalStore(wanted.subscribe, wanted.state, wanted.state);

/** The part's state; mounting this is what asks for it. */
export function usePart<T>(wanted: Part<T>): PartState<T> {
  const state = usePartState(wanted);
  const idle = !state.ready && !state.failure;
  useEffect(() => { if (idle) void wanted.load().catch(() => {}); }, [idle, wanted]);
  return state;
}

/** What stands in a part's place until it is here: the same props, and the failed download if there was one. */
export type FrameProps<P> = { props: P; failure: PartFailure | null };
export type Frame<P> = (frame: FrameProps<P>) => ReactNode;

/** For a part that opens by itself: nothing while it downloads, the failure at the top of the screen. */
export function FailureToast({ failure }: { failure: PartFailure | null }) {
  return failure ? <div className={`fixed inset-x-0 top-16 ${Z.toast} px-4`}><LoadFailure failure={failure} className="shadow-2" /></div> : null;
}

/**
 * A component downloaded when it is first drawn. `Frame` is drawn at once in
 * its place; the part replaces it, and every later mount draws the part itself.
 */
export function onDemand<P extends object>(source: (() => Promise<ComponentType<P>>) | Part<ComponentType<P>>, Frame: NoInfer<Frame<P>>): ComponentType<P> & { part: Part<ComponentType<P>> } {
  const wanted = typeof source === "function" ? part(source) : source;
  function OnDemand(props: P) {
    const state = usePart(wanted);
    return state.ready ? createElement(state.value, props) : <Frame props={props} failure={state.failure} />;
  }
  return Object.assign(OnDemand, { part: wanted });
}
