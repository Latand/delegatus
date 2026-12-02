"use client";

import { useEffect, useRef, useSyncExternalStore } from "react";

/*
 * Where an open decision is answered (docs/design/operator-decision-forms.md,
 * variant 3). On the desktop the seat panel of the project draws the
 * «Рішення» column and registers itself here; asking for a project's
 * decisions then opens that column on the form. Where no panel of the project
 * stands (the phone, a seat folded away on another screen) the page's one
 * sheet answers instead, mounted by the prototype review host.
 */

export interface DecisionRequest { project: string; reviewId?: string }
type Surface = (request: DecisionRequest) => void;

const surfaces = new Map<string, Surface[]>();
let sheet: DecisionRequest | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of [...listeners]) listener();
}
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Open a project's decisions on the form named, wherever they are answered here. */
export function openOperatorDecisions(request: DecisionRequest): void {
  const surface = surfaces.get(request.project)?.at(-1);
  if (surface) { surface(request); return; }
  sheet = { ...request };
  emit();
}

/** A seat panel that draws the column for `project` while `active`. */
export function useDecisionSurface(project: string, active: boolean, open: Surface): void {
  const handler = useRef(open);
  useEffect(() => { handler.current = open; });
  useEffect(() => {
    if (!active) return;
    const surface: Surface = (request) => handler.current(request);
    surfaces.set(project, [...surfaces.get(project) ?? [], surface]);
    return () => {
      const left = (surfaces.get(project) ?? []).filter((entry) => entry !== surface);
      if (left.length) surfaces.set(project, left);
      else surfaces.delete(project);
    };
  }, [project, active]);
}

/** The sheet's request, while one is open. */
export function useDecisionSheet(): DecisionRequest | null {
  return useSyncExternalStore(subscribe, () => sheet, () => null);
}

export function closeDecisionSheet(): void {
  if (!sheet) return;
  sheet = null;
  emit();
}

/** Tests only. */
export function resetDecisionSurfacesForTests(): void {
  surfaces.clear();
  sheet = null;
  needsTaken = needsRequested;
  emit();
}

/*
 * «Needs you» from any screen (docs/design/legatus/build-plan.md, slice 4):
 * the press moves the page to the Legatus screen and leaves one request here;
 * the Legatus column takes it once, when it is drawn, and opens on «Needs you».
 */
let needsRequested = 0;
let needsTaken = 0;
const needsListeners = new Set<() => void>();

export function requestLegatusNeeds(): void {
  needsRequested += 1;
  for (const listener of [...needsListeners]) listener();
}

/** The latest request's number; a surface re-reads it to take a new one. */
export function useLegatusNeedsRequest(): number {
  return useSyncExternalStore((listener) => { needsListeners.add(listener); return () => { needsListeners.delete(listener); }; },
    () => needsRequested, () => 0);
}

/** True once per request: the surface that takes it opens the list. */
export function takeLegatusNeedsRequest(): boolean {
  if (needsTaken === needsRequested) return false;
  needsTaken = needsRequested;
  return true;
}
